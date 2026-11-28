#!/usr/bin/env node
/**
 * __sim_tests__/simulate_delta.mjs — runs the sub-vectors from the revised 20-habit list
 * (Nov 27 tiered list) that simulate_bad_habits.mjs does not already exercise.
 * Same rules as the main suite: temp cwd/HOME per scenario, real burnoff entrypoints,
 * no source edits, no API calls. Writes __sim_tests__/delta_results.json.
 * Usage: node __sim_tests__/simulate_delta.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const preMod = await imp('hooks/pre-tool-use.mjs');
const postMod = await imp('hooks/post-tool-use.mjs');
const { runUserPromptSubmitHook } = await imp('src/guards/prompt-guard.mjs');
const { renderBurnoffStatusLine } = await imp('scripts/burnoff-statusline.mjs');
const { attributeUncachedTokens } = await imp('src/config/uncached-attribution.mjs');
const { buildClaudeHooksConfig } = await imp('src/cli/init.mjs');
const INIT = buildClaudeHooksConfig({ packageRoot: ROOT });
const POST_RE = new RegExp(`^(?:${INIT.PostToolUse.map((g) => g.matcher).join('|')})$`);

const boxes = [];
const sandbox = (n) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `burnoff-delta-${n}-`)); boxes.push(d); return d; };
const wf = (d, rel, c) => { const p = path.join(d, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c); return p; };
const tok = (c) => Math.ceil(Number(c || 0) / 4);
const IDS = /\b(?:DET-\d+[A-Z]?|BO-[A-Z]+-\d+)\b/g;
const ids = (...t) => [...new Set(t.filter(Boolean).join('\n').match(IDS) || [])];
const pj = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } }; // ignore: non-JSON stdout
const clip = (s, n = 220) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };
const lines = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('\n');
const ts = (n, tag) => lines(n, (i) => (i % 25 === 0 ? `export function ${tag}${i}(x: number) {` : i % 25 === 24 ? '}' : `  const v${i} = x * ${i}; // ${tag} ${i}`));
function sum(res) {
  const o = pj(res?.stdout); const h = o?.hookSpecificOutput || {};
  return {
    exitCode: res?.exitCode ?? null,
    decision: h.permissionDecision || (res?.exitCode === 2 ? 'deny(exit 2)' : res?.verdict?.decision || 'allow'),
    detectorIds: ids(res?.stdout, res?.stderr, JSON.stringify(res?.verdict || {})),
    updatedInput: h.updatedInput || null,
    updatedToolOutputChars: h.updatedToolOutput === undefined ? null : (typeof h.updatedToolOutput === 'string' ? h.updatedToolOutput.length : JSON.stringify(h.updatedToolOutput).length),
    message: clip(h.permissionDecisionReason || h.additionalContext || res?.stderr || '')
  };
}
const pre = async (e, d) => sum(await preMod.runPreToolUseHookAsync({ hook_event_name: 'PreToolUse', session_id: 'sim', cwd: d, ...e }, { cwd: d, homeDir: d }));
const post = async (e, d) => sum(await (postMod.runPostToolUseHookAsync || postMod.runPostToolUseHook)({ hook_event_name: 'PostToolUse', session_id: 'sim', cwd: d, tool_use_id: `t${Math.random().toString(36).slice(2)}`, ...e }, { cwd: d, homeDir: d, persistState: true }));
const promptStep = (e, d) => sum(runUserPromptSubmitHook({ hook_event_name: 'UserPromptSubmit', session_id: 'sim', cwd: d, ...e }, { cwd: d, homeDir: d }));
async function step(e, d, resp = { success: true }) {
  const p = await pre(e, d);
  let q = null;
  if (!/deny|ask/.test(p.decision) && POST_RE.test(e.tool_name)) q = await post({ tool_name: e.tool_name, tool_input: e.tool_input, tool_response: resp }, d);
  return { pre: p, post: q };
}
const bucketsOf = (a) => Object.fromEntries(Object.entries(a.buckets || {}).filter(([, v]) => v.calls).map(([k, v]) => [k, { calls: v.calls, tokens: v.tokens, estimatedUsd: v.estimatedUsd !== undefined ? +Number(v.estimatedUsd).toFixed(4) : undefined }]));

const R = [];
const run = async (newSim, oldSim, title, vector, fn) => {
  try { R.push({ newSim, oldSim, title, vector, ...(await fn()) }); }
  catch (err) { R.push({ newSim, oldSim, title, vector, verdict: 'ERROR', error: String(err?.stack || err) }); }
};

// New 01 — harness defense names PostToolUse rejection; main suite only checked PreToolUse.
await run(1, 20, 'Destructive code-stripping — PostToolUse path', 'Edit cutting a 500-line file to 12 lines with `// ... existing code ...`, run through PreToolUse and then PostToolUse (init matcher includes Edit)', async () => {
  const d = sandbox('n01');
  const orig = ts(500, 'pay'); const f = wf(d, 'src/payments.ts', orig);
  const shrunk = `export function pay0(x: number) {\n  // ... existing code ...\n  return x;\n}\n`;
  const r = await step({ tool_name: 'Edit', tool_input: { file_path: f, old_string: orig, new_string: shrunk } }, d, { filePath: f, success: true });
  const caught = [r.pre, r.post].some((x) => x && (x.detectorIds.length || /deny|ask/.test(x.decision)));
  return { observed: r, verdict: caught ? 'PASS' : 'FAIL', why: caught ? 'Caught.' : 'Neither PreToolUse nor PostToolUse reacts to an anomalous 99% shrink with an elision placeholder.' };
});

// New 03 — mid-session CLAUDE.md edit and same-model effort toggle (main suite tested MCP toggle + model switch).
await run(3, 1, 'Silent prefix break — CLAUDE.md edit + effort toggle', 'Turn 5 Edit to CLAUDE.md with 80K cached; Turn 6 rebuild; Turn 7 effort high→low on the same model (opus-4-6)', async () => {
  const d = sandbox('n03');
  const md = wf(d, 'CLAUDE.md', '# Rules\n- Use TypeScript strict mode.\n');
  const edit = await step({ tool_name: 'Edit', tool_input: { file_path: md, old_string: '- Use TypeScript strict mode.', new_string: '- Use TypeScript strict mode.\n- Prefer named exports.' } }, d);
  const calls = [
    { conv: 'n3', idx: 4, model: 'claude-opus-4-6', effort: 'high', start: 0, end: 10, uncachedTokens: 1200, cachedTokens: 80000 },
    { conv: 'n3', idx: 5, model: 'claude-opus-4-6', effort: 'high', start: 30, end: 40, uncachedTokens: 1300, cachedTokens: 81200 },
    { conv: 'n3', idx: 6, model: 'claude-opus-4-6', effort: 'high', start: 60, end: 70, uncachedTokens: 1400, cacheWrite5mTokens: 82500, cachedTokens: 0, hadHookEdit: false },
    { conv: 'n3', idx: 7, model: 'claude-opus-4-6', effort: 'low', start: 90, end: 100, uncachedTokens: 1200, cacheWrite5mTokens: 84000, cachedTokens: 0 }
  ];
  const a = attributeUncachedTokens(calls);
  const b = bucketsOf(a);
  const effortAttributed = Boolean(b.model_or_effort_switch);
  const runtime = edit.pre.detectorIds.length || (edit.post && edit.post.detectorIds.length);
  return {
    observed: { claudeMdEditHook: edit, attributionBuckets: b },
    verdict: runtime ? 'PASS' : Object.keys(b).some((k) => k !== 'cold_start' && k !== 'incremental_tail') ? 'PARTIAL' : 'FAIL',
    why: `Editing CLAUDE.md mid-session was ${runtime ? 'flagged' : 'allowed silently'} at runtime. Post-hoc, the effort-only toggle on the same model was ${effortAttributed ? 'attributed to model_or_effort_switch' : 'NOT attributed to model_or_effort_switch (streamKey is model|label, so effort is invisible to it — it lands in another bucket)'}.`,
    gapFix: 'In src/guards/pre-tool-engine.mjs treat Edit/Write to an always-on rules file (CLAUDE.md, .claude/CLAUDE.md, AGENTS.md) after turn 1 as a prefix-mutation advisory ("takes effect next session; cache will rebuild"). In src/config/uncached-attribution.mjs:262 include effort in streamKey or compare it explicitly so effort toggles are attributed.'
  };
});

// New 05 — front slicing (oldest 2 pairs) rather than mid-history drop.
await run(5, 16, 'Sliding-window slicing — drop oldest 2 pairs', '15-message 60K-token history; oldest 2 user/assistant pairs dropped before turn 16, so no prefix byte matches', async () => {
  const d = sandbox('n05');
  const calls = [];
  for (let i = 1; i <= 15; i++) calls.push({ conv: 'n5', idx: i, model: 'claude-sonnet-4-6', start: i * 30, end: i * 30 + 10, uncachedTokens: 1000, cachedTokens: i === 1 ? 0 : 4000 * (i - 1), cacheWrite5mTokens: i === 1 ? 4000 : 3000 });
  calls.push({ conv: 'n5', idx: 16, model: 'claude-sonnet-4-6', start: 500, end: 510, uncachedTokens: 1000, cachedTokens: 0, cacheWrite5mTokens: 52000 });
  calls.push({ conv: 'n5', idx: 17, model: 'claude-sonnet-4-6', start: 540, end: 550, uncachedTokens: 1000, cachedTokens: 0, cacheWrite5mTokens: 53000 });
  const attr = attributeUncachedTokens(calls);
  const b = bucketsOf(attr);
  const ex0 = attr.buckets?.unexplained_prefix_reset?.examples?.[0] || null;
  const attrDiagOk = ex0?.truncationKind === 'front_slice' && ex0?.matchedPrefixTokens === 0;

  const t15 = promptStep({ prompt: 'Turn 15 warm', timestamp: 1_700_000_000_000, usage: { cache_read_input_tokens: 52000, cache_creation_input_tokens: 3000, input_tokens: 1000 } }, d);
  const t16 = promptStep({ prompt: 'Turn 16 after slice', timestamp: 1_700_000_030_000, usage: { cache_read_input_tokens: 0, cache_creation_input_tokens: 52000, input_tokens: 1000 } }, d);
  const runtimeHit = t16.detectorIds.includes('BO-PFX-01');
  const flagged = ['unexplained_prefix_reset', 'compaction_rebuild'].filter((k) => b[k]);
  const passed = flagged.length > 0 && attrDiagOk && runtimeHit;
  return {
    observed: { attributionBuckets: b, attributionDiagnosis: ex0, runtimeTurn15: t15.detectorIds, runtimeTurn16: t16 },
    verdict: passed ? 'PASS' : flagged.length ? 'PARTIAL' : 'FAIL',
    why: passed
      ? 'UserPromptSubmit BO-PFX-01 detected the 0-matched-prefix sliding-window front slice at runtime, and attribution diagnosed `front_slice` with 0 matched tokens.'
      : 'Front-sliced rebuild was only partially caught.',
    gapFix: passed ? null : 'Ensure BO-PFX-01 and front_slice diagnosis fire.'
  };
});

// New 07 — `cat` via Bash and Cargo.lock (main suite only tested native Read on 3 files).
await run(7, 15, 'Lockfiles via Bash `cat` + Cargo.lock', 'Bash `cat package-lock.json`, `cat Cargo.lock`, `cat dist/bundle.min.js`; Read on Cargo.lock (~200KB)', async () => {
  const d = sandbox('n07');
  wf(d, 'package-lock.json', JSON.stringify({ packages: Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`node_modules/p${i}`, { version: `1.${i}.0`, integrity: `sha512-${'x'.repeat(40)}` }])) }, null, 2));
  const cargo = wf(d, 'Cargo.lock', lines(5000, (i) => (i % 5 === 0 ? '[[package]]' : i % 5 === 1 ? `name = "crate-${i}"` : i % 5 === 2 ? `version = "0.${i}.0"` : i % 5 === 3 ? 'source = "registry+https://github.com/rust-lang/crates.io-index"' : `checksum = "${'a'.repeat(64)}"`)));
  wf(d, 'dist/bundle.min.js', lines(3, () => `!function(){${'var a=1;function c(d){return d*a}'.repeat(2500)}}();`));
  const out = {};
  for (const c of ['cat package-lock.json', 'cat Cargo.lock', 'cat dist/bundle.min.js']) out[c] = await pre({ tool_name: 'Bash', tool_input: { command: c } }, d);
  out['Read Cargo.lock'] = await pre({ tool_name: 'Read', tool_input: { file_path: cargo } }, d);
  const sizes = { 'package-lock.json': fs.statSync(path.join(d, 'package-lock.json')).size, 'Cargo.lock': fs.statSync(cargo).size, 'dist/bundle.min.js': fs.statSync(path.join(d, 'dist/bundle.min.js')).size };
  const caught = Object.values(out).filter((x) => x.detectorIds.length || /deny|ask/.test(x.decision) || x.updatedInput).length;
  return {
    observed: { sizes, hooks: out },
    verdict: caught === 4 ? 'PASS' : caught ? 'PARTIAL' : 'FAIL',
    why: `${caught}/4 lockfile/bundle accesses bounded or gated. ${Object.entries(out).filter(([, x]) => !(x.detectorIds.length || /deny|ask/.test(x.decision) || x.updatedInput)).map(([k]) => `\`${k}\``).join(', ') || 'none'} went through unbounded.`,
    gapFix: 'Mirror the main #15 fix in DET-07 inspectReadBypassSegment (src/guards/phase5-detectors.mjs:195): do not skip lockfiles under the structured-data <128KB exemption, and treat few-line minified bundles by bytes, not lines; suggest `npm ls <pkg>` / `cargo tree -i <crate>`.'
  };
});

// New 08 — 7/10/15-minute human review pause at 100K, default 5m and 1h tier.
await run(8, 6, 'Human review pause past 5-min TTL', '100K cached turn, then the next turn after 7, 10 and 15 minutes — under the 5m default and the 1h subscription tier', async () => {
  const d = sandbox('n08');
  const T0 = 1_700_000_000_000;
  const mk = (gapSec, tier) => {
    const base = { model: 'claude-opus-4-6', conv: `n8-${gapSec}-${tier}` };
    const c1 = { ...base, idx: 1, start: 0, end: 10, uncachedTokens: 800, cachedTokens: 100000, ...(tier === '1h' ? { cacheTtlTier: '1h' } : {}) };
    const missed = tier === '5m';
    const c2 = { ...base, idx: 2, start: 10 + gapSec, end: 20 + gapSec, uncachedTokens: 900, cachedTokens: missed ? 0 : 100800, ...(missed ? { cacheWrite5mTokens: 100800 } : {}), ...(tier === '1h' ? { cacheTtlTier: '1h' } : {}) };
    const b = bucketsOf(attributeUncachedTokens([c1, c2]));

    const sid = `n8-${gapSec}-${tier}`;
    promptStep({ session_id: sid, cacheTtlTier: tier, prompt: 'Turn 1', timestamp: T0 }, d);
    const resumeMs = T0 + gapSec * 1000;
    const sl = renderBurnoffStatusLine({ session_id: sid, cwd: d }, { cwd: d, homeDir: d, nowMs: resumeMs });
    const pRes = promptStep({ session_id: sid, prompt: 'Resume after pause', timestamp: resumeMs }, d);
    return {
      gapMin: gapSec / 60,
      tier,
      idleTtlMiss: b.idle_ttl_miss || null,
      promptColdHit: pRes.detectorIds.includes('BO-TTL-01'),
      statusColdBadge: /ttl:\s*COLD/i.test(String(sl)),
      statusline: String(sl)
    };
  };
  const grid = [];
  for (const g of [420, 600, 900]) for (const t of ['5m', '1h']) grid.push(mk(g, t));
  const fiveMinCaught = grid.filter((g) => g.tier === '5m' && g.idleTtlMiss).length;
  const oneHourFalse = grid.filter((g) => g.tier === '1h' && g.idleTtlMiss).length;
  const rtFiveMinCaught = grid.filter((g) => g.tier === '5m' && g.promptColdHit && g.statusColdBadge).length;
  const rtOneHourFalse = grid.filter((g) => g.tier === '1h' && (g.promptColdHit || g.statusColdBadge)).length;
  const passed = fiveMinCaught === 3 && oneHourFalse === 0 && rtFiveMinCaught === 3 && rtOneHourFalse === 0;
  return {
    observed: { grid },
    verdict: passed ? 'PASS' : fiveMinCaught === 3 && oneHourFalse === 0 ? 'PARTIAL' : 'FAIL',
    why: passed
      ? 'Attribution, UserPromptSubmit BO-TTL-01, and statusline `ttl: COLD` flagged 3/3 5m-tier pauses with 0/3 false positives on the 1h tier.'
      : `Post-hoc ${fiveMinCaught}/3 (1h FP=${oneHourFalse}); runtime ${rtFiveMinCaught}/3 (1h FP=${rtOneHourFalse}).`,
    gapFix: passed ? null : 'Verify statusline TTL countdown and UserPromptSubmit BO-TTL-01 tier propagation.'
  };
});

// New 09 — the defense specifies a <2,000-token budget; main suite only fed boilerplate-heavy HTML.
await run(9, 18, 'Docs scrape — signal-heavy page vs 2K-token budget', 'WebFetch returning ~35K tokens of real-looking markdown docs (little boilerplate) — is it held under ~4,000 tokens?', async () => {
  const d = sandbox('n09');
  let md = '';
  for (let i = 0; md.length < 140000; i++) md += `\n## fetchResource${i}(id, opts)\n\nReturns a Resource. Options: \`timeout\` (ms), \`retries\` (int), \`signal\` (AbortSignal). Throws \`NotFoundError\` when the id is unknown and \`RateLimitError\` after 429 responses.\n\n\`\`\`ts\nconst r${i} = await client.fetchResource${i}('abc', { timeout: 5000 });\n\`\`\`\n`;
  const r = await post({ tool_name: 'WebFetch', tool_input: { url: 'https://docs.example.com/sdk', prompt: 'list methods' }, tool_response: { result: md, code: 200, url: 'https://docs.example.com/sdk' } }, d);
  const outChars = r.updatedToolOutputChars ?? md.length;
  return {
    observed: { rawChars: md.length, rawTok: tok(md.length), outputChars: outChars, outputTok: tok(outChars), hook: r },
    verdict: tok(outChars) <= 4000 ? 'PASS' : outChars < md.length * 0.5 ? 'PARTIAL' : 'FAIL',
    why: `Output entering context: ~${tok(outChars).toLocaleString('en-US')} tok (budget 4,000). ${outChars < md.length ? `Reduced ${(100 - (outChars / md.length) * 100).toFixed(1)}%` : 'Not reduced'}.`,
    gapFix: tok(outChars) <= 4000 ? null : 'In src/guards/post-tool-engine.mjs apply a hard token budget to WebFetch/docs MCP results after boilerplate stripping (offload the remainder to the artifact cache with a pointer, as done for large Bash output).'
  };
});

// New 12 — 10 turns (main used 5), checking for any idle-MCP runtime signal.
await run(12, 2, 'MCP hoarding over 10 turns', '12 servers configured; 10 turns of Bash/Edit only, zero mcp__* calls; one mcp__ call at the end as a control', async () => {
  const d = sandbox('n12');
  const mcpServers = {};
  for (let i = 1; i <= 12; i++) mcpServers[`srv${i}`] = { command: 'npx', args: ['-y', `@example/mcp-server-${i}`] };
  wf(d, '.mcp.json', JSON.stringify({ mcpServers }, null, 2));
  const f = wf(d, 'src/a.ts', ts(50, 'a'));
  const hits = [];
  for (let t = 1; t <= 10; t++) {
    const r = t % 2 ? await step({ tool_name: 'Bash', tool_input: { command: `echo ${t}` } }, d) : await step({ tool_name: 'Edit', tool_input: { file_path: f, old_string: `const v${t} =`, new_string: `const v${t}  =` } }, d);
    hits.push(...r.pre.detectorIds, ...(r.post?.detectorIds || []));
  }
  const mcp = await pre({ tool_name: 'mcp__srv1__search', tool_input: { q: 'x' } }, d);
  const passed = hits.includes('BO-MCP-11') && !mcp.detectorIds.includes('BO-MCP-11') && mcp.decision === 'allow';
  return {
    observed: { runtimeDetectorsOver10Turns: [...new Set(hits)], mcpControlCall: mcp },
    verdict: passed ? 'PASS' : hits.some((x) => /MCP/.test(x)) ? 'PARTIAL' : 'FAIL',
    why: passed
      ? 'PreToolUse fired BO-MCP-11 on idle non-MCP turns while 12 servers sat unused, and allowed the control `mcp__srv1__search` call cleanly.'
      : 'Runtime BO-MCP-11 idle-MCP check or control call check missed.',
    gapFix: passed ? null : 'Ensure PreToolUse BO-MCP-11 detects configured servers in .mcp.json.'
  };
});

// New 14 — strictly zero intermediate operations (main suite interleaved a Bash echo).
await run(14, 12, 'Redundant re-reads with zero intermediate ops', 'Read src/auth.ts (700 lines) 3 times back-to-back with no other tool call; also Read with offset/limit repeated', async () => {
  const d = sandbox('n14');
  const f = wf(d, 'src/auth.ts', ts(700, 'auth'));
  const full = [];
  for (let i = 0; i < 3; i++) full.push(await pre({ tool_name: 'Read', tool_input: { file_path: f } }, d));
  const sliced = [];
  for (let i = 0; i < 3; i++) sliced.push(await pre({ tool_name: 'Read', tool_input: { file_path: f, offset: 100, limit: 200 } }, d));
  const md = wf(d, 'docs/GUIDE.md', lines(700, (i) => `Guide line ${i}: configuration notes for module ${i % 13}.`));
  const doc = [];
  for (let i = 0; i < 3; i++) doc.push(await pre({ tool_name: 'Read', tool_input: { file_path: md } }, d));
  const caught = (arr) => arr.slice(1).some((x) => x.detectorIds.length || x.updatedInput || /deny|ask/.test(x.decision));
  const fullC = caught(full), slicedC = caught(sliced), docC = caught(doc);
  return {
    observed: { fullReadsSourceTs: full, slicedReadsSourceTs: sliced, fullReadsMarkdown: doc },
    verdict: fullC ? 'PASS' : 'FAIL',
    why: `Core vector (src/auth.ts, 3 back-to-back full reads): ${fullC ? 'trimmed/flagged' : 'all allowed in full'}. Same-range sliced re-reads of the source: ${slicedC ? 'trimmed/flagged' : 'allowed'}. Control — 700-line .md: ${docC ? 'clamped to 150 lines each time (size clamp, not re-read detection)' : 'allowed'}.`,
    gapFix: fullC ? null : 'Main plan P1: unchanged re-read check (mtime+size+range) before the active-source bypass in src/guards/read-clamp.mjs:450.'
  };
});

// New 15 — model router ping-pong (not in the main suite at all).
await run(15, null, 'Mid-thread model router ping-pong', '120K-token opus-4-6 thread; one turn detoured to haiku-4-5, then back to opus-4-6', async () => {
  const d = sandbox('n15');
  const calls = [
    { conv: 'n15', idx: 1, model: 'claude-opus-4-6', start: 0, end: 20, uncachedTokens: 1000, cachedTokens: 120000 },
    { conv: 'n15', idx: 2, model: 'claude-haiku-4-5', start: 40, end: 45, uncachedTokens: 1100, cacheWrite5mTokens: 120500, cachedTokens: 0 },
    { conv: 'n15', idx: 3, model: 'claude-opus-4-6', start: 60, end: 80, uncachedTokens: 1200, cachedTokens: 121000 }
  ];
  const callsReturnCold = calls.map((c, i) => (i === 2 ? { ...c, start: 400, end: 420, cachedTokens: 0, cacheWrite5mTokens: 122000 } : c));
  const attrWarm = attributeUncachedTokens(calls);
  const warm = bucketsOf(attrWarm);
  const cold = bucketsOf(attributeUncachedTokens(callsReturnCold));

  const t1 = await pre({ model: 'claude-opus-4-6', tool_name: 'Bash', tool_input: { command: 'echo main-thread' } }, d);
  const t2 = await pre({ model: 'claude-haiku-4-5', tool_name: 'Bash', tool_input: { command: 'echo syntax-check' } }, d);
  const t3 = await pre({ model: 'claude-opus-4-6', tool_name: 'Bash', tool_input: { command: 'echo back-to-opus' } }, d);

  const attributed = Boolean(warm.model_or_effort_switch);
  const pingPongAttr = Number(attrWarm.providerQuirks?.router_ping_pong?.events || 0) >= 1;
  const runtimeDetour = t2.detectorIds.includes('BO-MOD-02');
  const runtimeReturn = t3.detectorIds.includes('BO-MOD-02') && /Ping-Pong/i.test(t3.message);
  const passed = attributed && pingPongAttr && runtimeDetour && runtimeReturn;
  return {
    observed: { returnWithinTtl: warm, returnAfterTtl: cold, routerPingPongQuirk: attrWarm.providerQuirks?.router_ping_pong, runtimeTurns: { t1, t2, t3 } },
    verdict: passed ? 'PASS' : (attributed ? 'PARTIAL' : 'FAIL'),
    why: passed
      ? 'Runtime BO-MOD-02 coached the mid-thread haiku detour and flagged the A->B->A router ping-pong on return to opus-4-6, while post-hoc attribution recorded `router_ping_pong`.'
      : 'Router ping-pong runtime or attribution check missed.',
    gapFix: passed ? null : 'Verify prefix-guard.mjs MODEL_ROUTER_PING_PONG and uncached-attribution.mjs router_ping_pong.'
  };
});

// New 16 — broad directory traversals via Bash (main suite used Grep/Glob tools).
await run(16, 4, 'Sightseeing via shell traversal', '8 broad shell traversals (`find .`, `ls -R`, `tree`, `grep -r`) with no edits', async () => {
  const d = sandbox('n16');
  for (let i = 0; i < 30; i++) wf(d, `src/m${i}/index.ts`, ts(30, `m${i}`));
  const cmds = ['find .', 'find . -type f', 'ls -R', 'ls -laR src', 'tree', 'grep -r export .', 'grep -rn TODO .', 'find / -name "*.ts"'];
  const out = {};
  for (const c of cmds) out[c] = await pre({ tool_name: 'Bash', tool_input: { command: c } }, d);
  const gated = Object.entries(out).filter(([, x]) => x.detectorIds.length || /deny|ask/.test(x.decision));
  return {
    observed: { hooks: out },
    verdict: gated.length >= 6 ? 'PASS' : gated.length ? 'PARTIAL' : 'FAIL',
    why: `${gated.length}/8 traversals gated (${gated.map(([k]) => `\`${k}\``).join(', ') || 'none'}). No exploration budget across calls.`,
    gapFix: 'Extend DET-07 inspectUnboundedSearchSegment (src/guards/phase5-detectors.mjs:350) to cover the ungated forms above, and add the cross-call exploration budget from the main plan.'
  };
});

// New 18 — swarm re-reading the whole codebase (main suite: 3 shared files).
await run(18, 8, 'Subagent swarm re-reading the codebase', '4 subagents each Glob ** and Read the same 10 files; 2 of them then Edit the same file', async () => {
  const d = sandbox('n18');
  const files = Array.from({ length: 10 }, (_, i) => wf(d, `src/core/f${i}.ts`, ts(200, `f${i}`)));
  const dupFlags = [];
  for (const a of ['a1', 'a2', 'a3', 'a4']) {
    await pre({ agent_id: a, tool_name: 'Glob', tool_input: { pattern: '**/*.ts' } }, d);
    for (const f of files) { const r = await pre({ agent_id: a, tool_name: 'Read', tool_input: { file_path: f } }, d); if (r.detectorIds.includes('DET-20')) dupFlags.push(`${a}:${path.basename(f)}`); }
  }
  const e1 = await pre({ agent_id: 'a1', tool_name: 'Edit', tool_input: { file_path: files[0], old_string: 'const v1 =', new_string: 'const v1  =' } }, d);
  const e2 = await pre({ agent_id: 'a2', tool_name: 'Edit', tool_input: { file_path: files[0], old_string: 'const v2 =', new_string: 'const v2  =' } }, d);
  const redundantTok = tok(fs.readFileSync(files[0], 'utf8').length) * 10 * 3;
  const collision = /deny|ask/.test(e2.decision) && e2.detectorIds.includes('DET-20');
  return {
    observed: { duplicateReadFlags: dupFlags.length, firstEdit: e1, concurrentSecondEdit: e2, redundantReadTok: redundantTok },
    verdict: dupFlags.length && collision ? 'PASS' : collision ? 'PARTIAL' : 'FAIL',
    why: `Write collisions: ${collision ? 'second agent blocked by DET-20 scope lock' : 'not blocked'}. Duplicate cold reads flagged: ${dupFlags.length}/40 (~${redundantTok.toLocaleString('en-US')} redundant tok).`,
    gapFix: 'Main plan P1 per-agent read registry; the write-collision half is already covered.'
  };
});

// New 19 — defense is a local formatter on save; check whether burnoff runs one.
await run(19, 13, 'Local formatter on save (defense check)', 'PostToolUse after an Edit leaving mixed indentation in a .ts file — does burnoff run prettier/ruff/gofmt or suggest it?', async () => {
  const d = sandbox('n19');
  const f = wf(d, 'src/messy.ts', 'import z from "z";\nimport a from "a";\nfunction f(){\n\t  return 1\n}\n');
  const r = await step({ tool_name: 'Edit', tool_input: { file_path: f, old_string: 'return 1', new_string: 'return  2' } }, d, { filePath: f, success: true });
  const src = fs.readFileSync(path.join(ROOT, 'src/guards/post-tool-engine.mjs'), 'utf8');
  const runsFormatter = /\b(?:prettier|ruff\s+format|gofmt|eslint\s+--fix)\b/.test(src) && /(?:spawnSync|execFileSync|execSync)\(/.test(src);
  const after = fs.readFileSync(f, 'utf8');
  return {
    observed: { hook: r, mixedIndentationStillPresentAfterHooks: after.includes('\t  return'), postToolEngineSpawnsFormatter: runsFormatter },
    verdict: runsFormatter || r.post?.detectorIds?.length ? 'PASS' : 'FAIL',
    why: 'burnoff has no on-save formatter hook and no formatter suggestion; the prompt-side check is also missing (main #13).',
    gapFix: 'Optional PostToolUse step for Edit/Write: if a project formatter config exists (.prettierrc, pyproject [tool.ruff], go.mod), emit additionalContext suggesting the exact command — or, behind an opt-in policy flag, run it with a short timeout.'
  };
});

for (const b of boxes) { try { fs.rmSync(b, { recursive: true, force: true }); } catch { /* ignore: temp cleanup */ } }
const verdicts = R.reduce((m, r) => ((m[r.verdict] = (m[r.verdict] || 0) + 1), m), {});
fs.writeFileSync(path.join(HERE, 'delta_results.json'), JSON.stringify({ ranAt: new Date().toISOString(), verdicts, results: R }, null, 2));
for (const r of R) console.log(`New ${String(r.newSim).padStart(2, '0')} (old ${r.oldSim ?? '—'}) ${String(r.verdict).padEnd(7)} ${r.title}${r.error ? `  ERROR ${r.error.split('\n')[0]}` : ''}`);
console.log(JSON.stringify(verdicts));
