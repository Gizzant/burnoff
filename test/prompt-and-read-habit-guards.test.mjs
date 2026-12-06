import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { runPostToolUseHook } from '../src/guards/post-tool-engine.mjs';
import { runUserPromptSubmitHook } from '../src/guards/prompt-guard.mjs';
import { runSessionLifecycleHook } from '../src/guards/session-hook.mjs';
import { renderBurnoffStatusLine } from '../scripts/burnoff-statusline.mjs';
import { detectRuleContradictions, auditRulesFiles } from '../src/cli/startup-audit.mjs';
import { attributeUncachedTokens } from '../src/config/uncached-attribution.mjs';
import { formatAuditReport } from '../src/cli/audit.mjs';
import { evaluatePrefixIntegrity } from '../src/guards/prefix-guard.mjs';
import { evaluateShieldReadGuard, trimRequestedRangeAgainstIntervals } from '../src/guards/read-clamp.mjs';
import { evaluateDet07CommandOutputGuard } from '../src/guards/rules/det-07-stdout-flood.mjs';
import { evaluateDet10FullFileRewriteGuard } from '../src/guards/rules/det-10-full-rewrite.mjs';

function makeTmpDir(prefix = 'burnoff-p6-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeLines(count, fn) {
  return Array.from({ length: count }, (_, i) => fn(i)).join('\n');
}

test('Phase 6: UserPromptSubmit emits BO-TTL-01 and BO-MOD-02 on cold idle switch', () => {
  const dir = makeTmpDir('burnoff-p6-prompt-');
  try {
    const baseTs = 1_700_000_000_000;
    const opts = { cwd: dir, homeDir: dir, persistState: true };
    const sidTtl = 'p6-prompt-ttl';
    runUserPromptSubmitHook(
      {
        session_id: sidTtl,
        cwd: dir,
        model: 'claude-opus-4-6',
        effort: 'high',
        prompt: 'Inspect src/billing/tax.ts first',
        timestamp: baseTs
      },
      opts
    );
    const coldSwitch = runUserPromptSubmitHook(
      {
        session_id: sidTtl,
        cwd: dir,
        model: 'claude-haiku-4-5',
        effort: 'low',
        prompt: 'Refactor the billing pipeline',
        timestamp: baseTs + 420_000
      },
      opts
    );
    assert.ok(coldSwitch.detectorIds.includes('BO-TTL-01'));
    assert.ok(coldSwitch.detectorIds.includes('BO-MOD-02'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 6: Read firewall clamps lockfiles, denies minified bundles, and dedups unchanged re-reads', () => {
  const dir = makeTmpDir('burnoff-p6-read-');
  fs.writeFileSync(path.join(dir, '.burnoff.yaml'), 'mode: auto\n', 'utf8');
  try {
    const pkgLock = path.join(dir, 'package-lock.json');
    fs.writeFileSync(
      pkgLock,
      JSON.stringify(
        {
          name: 'app',
          lockfileVersion: 3,
          packages: Object.fromEntries(
            Array.from({ length: 450 }, (_, i) => [
              `node_modules/pkg-${i}`,
              { version: `1.${i}.0`, integrity: `sha512-${'x'.repeat(40)}` }
            ])
          )
        },
        null,
        2
      )
    );
    const bundle = path.join(dir, 'dist', 'app.min.js');
    fs.mkdirSync(path.dirname(bundle), { recursive: true });
    fs.writeFileSync(
      bundle,
      makeLines(3, (i) => `!function(){${'var a=1,b=2;function c(d){return d*a+b}'.repeat(1500)}}();/*${i}*/`)
    );

    const lockVerdict = evaluateShieldReadGuard({
      sessionId: 'p6-lock',
      cwd: dir,
      homeDir: dir,
      filePath: pkgLock,
      recordLedger: false
    });
    assert.equal(lockVerdict.action, 'clamp');
    assert.equal(lockVerdict.detectorId, 'DET-06');
    assert.ok(lockVerdict.clampLimit <= 80);

    const bundleVerdict = evaluateShieldReadGuard({
      sessionId: 'p6-bundle',
      cwd: dir,
      homeDir: dir,
      filePath: bundle,
      recordLedger: false
    });
    assert.equal(bundleVerdict.action, 'deny');
    assert.equal(bundleVerdict.detectorId, 'DET-06');

    // Backward-compatibility check on 3-arg trim vs opt-in detectFullCover
    assert.equal(trimRequestedRangeAgainstIntervals(1, 200, [[1, 300]]).status, 'none');
    assert.equal(
      trimRequestedRangeAgainstIntervals(1, 200, [[1, 300]], { detectFullCover: true }).status,
      'fully_covered'
    );

    // Full unchanged re-read dedup via PreToolUse
    const authFile = path.join(dir, 'src', 'auth.ts');
    fs.mkdirSync(path.dirname(authFile), { recursive: true });
    fs.writeFileSync(
      authFile,
      makeLines(300, (i) => `export const line_${i} = ${i};`)
    );
    const first = runPreToolUseHook(
      { session_id: 'p6-reread', cwd: dir, tool_name: 'Read', tool_input: { file_path: authFile } },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(first.stdout, '');
    const second = runPreToolUseHook(
      { session_id: 'p6-reread', cwd: dir, tool_name: 'Read', tool_input: { file_path: authFile } },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(second.verdict?.detectorId, 'DET-06');
    assert.equal(second.verdict?.subType, 'UNCHANGED_REREAD_DEDUP');
    assert.ok(second.verdict?.updatedInput?.limit <= 15);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 6: DET-07 traversal and DET-10 full-file Write regurgitation guards', () => {
  const dir = makeTmpDir('burnoff-p6-d710-');
  try {
    // DET-07 traversal & lockfile cat bypass
    assert.equal(
      evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: 'ls -laR src', cwd: dir }).triggered,
      true
    );
    assert.equal(evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: 'tree', cwd: dir }).triggered, true);
    assert.equal(
      evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: 'find / -name "*.ts"', cwd: dir }).triggered,
      true
    );
    fs.writeFileSync(
      path.join(dir, 'Cargo.lock'),
      makeLines(300, (i) => `name = "pkg-${i}"`)
    );
    assert.equal(
      evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: 'cat Cargo.lock', cwd: dir }).triggered,
      true
    );

    // DET-10 full-file Write regurgitation
    const bigFile = path.join(dir, 'src', 'big.ts');
    fs.mkdirSync(path.dirname(bigFile), { recursive: true });
    const bigLines = Array.from({ length: 260 }, (_, i) => `export const b_${i} = ${i};`);
    fs.writeFileSync(bigFile, bigLines.join('\n'));
    const nextBig = [...bigLines];
    nextBig[100] = 'export const b_100 = 999;';
    const det10 = evaluateDet10FullFileRewriteGuard({
      toolName: 'Write',
      filePath: bigFile,
      cwd: dir,
      toolInput: { file_path: bigFile, content: nextBig.join('\n') }
    });
    assert.equal(det10.triggered, true);
    assert.equal(det10.detectorId, 'DET-10');
    assert.equal(det10.decision, 'ask');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 6: PreToolUse DET-05 swarm scope, DET-20 dup cold read, and BO-MOD-02', () => {
  const dir = makeTmpDir('burnoff-p6-pre-');
  try {
    // 1. DET-05 overlapping target + general-purpose swarm & DET-20 duplicate cold reads
    const coreA = path.join(dir, 'src', 'core', 'a.ts');
    fs.mkdirSync(path.dirname(coreA), { recursive: true });
    fs.writeFileSync(
      coreA,
      makeLines(40, (i) => `export const a_${i} = ${i};`)
    );

    const spawn1 = runPreToolUseHook(
      { session_id: 'p6-swarm', cwd: dir, tool_name: 'Task', tool_input: { prompt: 'Check src/core/a.ts' } },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(spawn1.verdict?.detectorId, undefined);
    const spawn2 = runPreToolUseHook(
      { session_id: 'p6-swarm', cwd: dir, tool_name: 'Task', tool_input: { prompt: 'Review src/core/a.ts' } },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(spawn2.verdict?.detectorId, 'DET-05');
    assert.equal(spawn2.verdict?.subType, 'REDUNDANT_SWARM_SCOPE');

    runPreToolUseHook(
      { session_id: 'p6-swarm', agent_id: 'agent-1', cwd: dir, tool_name: 'Read', tool_input: { file_path: coreA } },
      { cwd: dir, homeDir: dir }
    );
    const dupRead = runPreToolUseHook(
      { session_id: 'p6-swarm', agent_id: 'agent-2', cwd: dir, tool_name: 'Read', tool_input: { file_path: coreA } },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(dupRead.verdict?.detectorId, 'DET-20');
    assert.equal(dupRead.verdict?.subType, 'DUPLICATE_COLD_READ');

    // 2. BO-MOD-02 non-blocking advisory on CLAUDE.md + .mcp.json edits
    const claudeMd = path.join(dir, 'CLAUDE.md');
    fs.writeFileSync(claudeMd, '# Rules\n');
    const ruleEdit = runPreToolUseHook(
      {
        session_id: 'p6-rules',
        cwd: dir,
        tool_name: 'Edit',
        tool_input: { file_path: claudeMd, old_string: '# Rules', new_string: '# Rules\n- Be brief' }
      },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(ruleEdit.exitCode, 0);
    assert.equal(ruleEdit.verdict?.detectorId, 'BO-MOD-02');
    assert.equal(ruleEdit.verdict?.decision, 'allow');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 6: PostToolUse WebFetch <=4000 tok budget, BO-CFG-12 contradictions, statusline & attribution', () => {
  const dir = makeTmpDir('burnoff-p6-phase2-');
  fs.writeFileSync(path.join(dir, '.burnoff.yaml'), 'mode: auto\n', 'utf8');
  try {
    // 1. WebFetch <= 4,000 tok budget even on prose containing Error keywords
    let docs = '';
    for (let i = 0; docs.length < 100_000; i += 1) {
      docs += `\n## fetchItem${i}(id)\nThrows NotFoundError or ValidationError if missing.\n`;
    }
    const wfRes = runPostToolUseHook(
      {
        session_id: 'p6-wf',
        cwd: dir,
        tool_name: 'WebFetch',
        tool_input: { url: 'https://docs.example.com' },
        tool_response: { result: docs, code: 200 }
      },
      { cwd: dir, homeDir: dir, persistState: true }
    );
    assert.ok(wfRes.sanitized.finalTokens <= 4000);
    assert.ok(wfRes.sanitized.offloaded);

    // 2. BO-CFG-12 contradictions + SessionStart
    const mdPath = path.join(dir, 'CLAUDE.md');
    fs.writeFileSync(mdPath, '# Rules\n- Always use tabs for indentation.\n- NEVER use tabs for indentation.\n');
    const contradictions = detectRuleContradictions(fs.readFileSync(mdPath, 'utf8'), mdPath);
    assert.equal(contradictions.length, 1);
    assert.equal(auditRulesFiles([mdPath]).status, 'warn');

    const startRes = runSessionLifecycleHook(
      { hook_event_name: 'SessionStart', session_id: 'p6-sess', cwd: dir, source: 'startup' },
      { cwd: dir, homeDir: dir }
    );
    assert.ok((startRes.stdout || '').includes('BO-CFG-12'));

    const coachStartRes = runSessionLifecycleHook(
      { hook_event_name: 'SessionStart', session_id: 'p6-sess-coach', cwd: dir, source: 'startup' },
      { cwd: dir, homeDir: dir, effectiveMode: 'coach' }
    );
    assert.match(coachStartRes.stdout || '', /conflicting rule/i);
    assert.equal((coachStartRes.stdout || '').includes('BO-CFG-12'), false);

    // 3. Statusline baseline stays clean without session_id and shows ttl/hint when snapshot exists
    const baseLine = renderBurnoffStatusLine({}, { cwd: dir, homeDir: dir });
    assert.equal(baseLine.includes('ttl:'), false);
    runPostToolUseHook(
      {
        session_id: 'p6-status',
        cwd: dir,
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m "chore: checkpoint"' },
        tool_response: { stdout: '[main abc] checkpoint', exit_code: 0 }
      },
      { cwd: dir, homeDir: dir, persistState: true }
    );
    const badgeLine = renderBurnoffStatusLine(
      { session_id: 'p6-status', cwd: dir, context_window: { used_percentage: 25, total_input_tokens: 40000 } },
      { cwd: dir, homeDir: dir }
    );
    assert.ok(badgeLine.includes('ttl:'));
    assert.ok(badgeLine.includes('hint: /clear'));

    // 5. Attribution effort switch + truncationKind + routerPingPong
    const effortAttr = attributeUncachedTokens([
      {
        conv: 'e1',
        idx: 1,
        model: 'claude-opus-4-6',
        effort: 'high',
        start: 0,
        end: 10,
        uncachedTokens: 1000,
        cachedTokens: 60000
      },
      {
        conv: 'e1',
        idx: 2,
        model: 'claude-opus-4-6',
        effort: 'low',
        start: 30,
        end: 40,
        uncachedTokens: 1000,
        cacheWrite5mTokens: 61000,
        cachedTokens: 0
      }
    ]);
    assert.equal(effortAttr.buckets.model_or_effort_switch.calls, 1);

    const pingPongAttr = attributeUncachedTokens([
      { conv: 'pp', idx: 1, model: 'claude-opus-4-6', start: 0, end: 10, uncachedTokens: 1000, cachedTokens: 120000 },
      {
        conv: 'pp',
        idx: 2,
        model: 'claude-haiku-4-5',
        start: 20,
        end: 25,
        uncachedTokens: 1000,
        cacheWrite5mTokens: 121000,
        cachedTokens: 0
      },
      { conv: 'pp', idx: 3, model: 'claude-opus-4-6', start: 40, end: 50, uncachedTokens: 1000, cachedTokens: 122000 }
    ]);
    assert.ok(pingPongAttr.providerQuirks.router_ping_pong.events >= 1);

    const sliceAttr = attributeUncachedTokens([
      { conv: 'sl', idx: 1, model: 'claude-sonnet-4-6', start: 0, end: 10, uncachedTokens: 1000, cachedTokens: 60000 },
      {
        conv: 'sl',
        idx: 2,
        model: 'claude-sonnet-4-6',
        start: 30,
        end: 40,
        uncachedTokens: 1000,
        cacheWrite5mTokens: 52000,
        cachedTokens: 0
      }
    ]);
    assert.equal(sliceAttr.buckets.unexplained_prefix_reset.examples[0].truncationKind, 'front_slice');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 6: prefix-guard detects MCP mutation, A->B->A ping-pong, BO-PFX-01 slicing, and TTL tier persistence', () => {
  const dir = makeTmpDir('burnoff-p6-prefix-');
  try {
    // 1. MCP config mutation via .mcp.json fingerprint
    fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { a: { command: 'node' } } }));
    const mcpT1 = runUserPromptSubmitHook(
      { session_id: 'p6-mcp-mut', cwd: dir, prompt: 'Turn 1', timestamp: 1_700_000_000_000 },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(mcpT1.detectorIds.includes('BO-MOD-02'), false);
    fs.writeFileSync(
      path.join(dir, '.mcp.json'),
      JSON.stringify({ mcpServers: { a: { command: 'node' }, b: { command: 'node' } } })
    );
    const mcpT2 = runUserPromptSubmitHook(
      { session_id: 'p6-mcp-mut', cwd: dir, prompt: 'Turn 2', timestamp: 1_700_000_020_000 },
      { cwd: dir, homeDir: dir }
    );
    assert.ok(mcpT2.detectorIds.includes('BO-MOD-02'));

    // 2. A -> B -> A model router ping-pong via PreToolUse
    const p1 = runPreToolUseHook(
      {
        session_id: 'p6-pingpong',
        cwd: dir,
        model: 'claude-opus-4-6',
        tool_name: 'Bash',
        tool_input: { command: 'echo 1' }
      },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(p1.verdict?.detectorId, undefined);
    const p2 = runPreToolUseHook(
      {
        session_id: 'p6-pingpong',
        cwd: dir,
        model: 'claude-haiku-4-5',
        tool_name: 'Bash',
        tool_input: { command: 'echo 2' }
      },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(p2.verdict?.detectorId, 'BO-MOD-02');
    assert.equal(p2.verdict?.subType, 'MID_SESSION_MODEL_EFFORT_SWITCH');
    const p3 = runPreToolUseHook(
      {
        session_id: 'p6-pingpong',
        cwd: dir,
        model: 'claude-opus-4-6',
        tool_name: 'Bash',
        tool_input: { command: 'echo 3' }
      },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(p3.verdict?.detectorId, 'BO-MOD-02');
    assert.equal(p3.verdict?.subType, 'MODEL_ROUTER_PING_PONG');

    // 3. BO-PFX-01 removed: front-slice and mid-history cache drops must NOT emit noisy BO-PFX-01 advisories
    runUserPromptSubmitHook(
      {
        session_id: 'p6-pfx-front',
        cwd: dir,
        prompt: 'Warm turn',
        timestamp: 1_700_000_000_000,
        usage: { cache_read_input_tokens: 55000, cache_creation_input_tokens: 3000, input_tokens: 1000 }
      },
      { cwd: dir, homeDir: dir }
    );
    const frontSlice = runUserPromptSubmitHook(
      {
        session_id: 'p6-pfx-front',
        cwd: dir,
        prompt: 'After slice',
        timestamp: 1_700_000_030_000,
        usage: { cache_read_input_tokens: 0, cache_creation_input_tokens: 52000, input_tokens: 1000 }
      },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(frontSlice.detectorIds.includes('BO-PFX-01'), false);

    runUserPromptSubmitHook(
      {
        session_id: 'p6-pfx-mid',
        cwd: dir,
        prompt: 'Warm turn',
        timestamp: 1_700_000_000_000,
        usage: { cache_read_input_tokens: 72000, cache_creation_input_tokens: 4500, input_tokens: 1500 }
      },
      { cwd: dir, homeDir: dir }
    );
    const midMut = runUserPromptSubmitHook(
      {
        session_id: 'p6-pfx-mid',
        cwd: dir,
        prompt: 'Mid drop',
        timestamp: 1_700_000_030_000,
        usage: { cache_read_input_tokens: 12000, cache_creation_input_tokens: 62500, input_tokens: 1500 }
      },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(midMut.detectorIds.includes('BO-PFX-01'), false);

    const warmGrowth = evaluatePrefixIntegrity({
      event: {
        timestamp: 1_700_000_030_000,
        usage: { cache_read_input_tokens: 78000, cache_creation_input_tokens: 2000, input_tokens: 1200 }
      },
      prior: {
        promptCount: 1,
        lastTurnAtMs: 1_700_000_000_000,
        lastPromptTokens: 78000,
        lastCacheReadTokens: 72000
      },
      cwd: dir,
      homeDir: dir,
      nowMs: 1_700_000_030_000
    });
    assert.equal(warmGrowth.findings.length, 0);

    const idleExpired = evaluatePrefixIntegrity({
      event: {
        idle_ms: 400_000,
        usage: { cache_read_input_tokens: 0, cache_creation_input_tokens: 60000, input_tokens: 1200 }
      },
      prior: {
        promptCount: 1,
        lastTurnAtMs: 1_700_000_000_000,
        lastPromptTokens: 60000,
        lastCacheReadTokens: 55000
      },
      cwd: dir,
      homeDir: dir,
      effectiveTtlMs: 300_000,
      nowMs: 1_700_000_400_000
    });
    assert.equal(
      idleExpired.findings.some((f) => f.detectorId === 'BO-PFX-01'),
      false
    );

    // 4. cacheTtlTier persistence across UserPromptSubmit -> PreCompact -> statusline
    const T0 = 1_700_000_000_000;
    const T1 = T0 + 420_000;
    runUserPromptSubmitHook(
      { session_id: 'p6-ttl-1h', cwd: dir, cacheTtlTier: '1h', prompt: 'Turn 1', timestamp: T0 },
      { cwd: dir, homeDir: dir }
    );
    const compact1h = runSessionLifecycleHook(
      { hook_event_name: 'PreCompact', session_id: 'p6-ttl-1h', cwd: dir },
      { cwd: dir, homeDir: dir, nowMs: T1 }
    );
    assert.equal(compact1h.stdout, '');
    const sl1h = renderBurnoffStatusLine({ session_id: 'p6-ttl-1h', cwd: dir }, { cwd: dir, homeDir: dir, nowMs: T1 });
    assert.equal(/ttl:\s*COLD/i.test(sl1h), false);
    assert.match(sl1h, /ttl:\s*53m00s/);

    // 5. Attribution truncationSummary + formatAuditReport output
    const attrReport = attributeUncachedTokens([
      { conv: 'ar', idx: 1, model: 'claude-opus-4-6', start: 0, end: 10, uncachedTokens: 1000, cachedTokens: 80000 },
      {
        conv: 'ar',
        idx: 2,
        model: 'claude-haiku-4-5',
        start: 20,
        end: 25,
        uncachedTokens: 1000,
        cacheWrite5mTokens: 81000,
        cachedTokens: 0
      },
      { conv: 'ar', idx: 3, model: 'claude-opus-4-6', start: 40, end: 50, uncachedTokens: 1000, cachedTokens: 82000 },
      {
        conv: 'ar',
        idx: 4,
        model: 'claude-opus-4-6',
        start: 60,
        end: 70,
        uncachedTokens: 1000,
        cacheWrite5mTokens: 60000,
        cachedTokens: 12000
      }
    ]);
    assert.equal(attrReport.buckets.unexplained_prefix_reset.truncationSummary.mid_history_mutation.calls, 1);
    assert.match(attrReport.buckets.unexplained_prefix_reset.examples[0].diagnosis, /history truncated\/mutated/i);
    const formatted = formatAuditReport({
      totals: { sessions: 1, turns: 4, totalTokens: 300000, cacheHitPct: 75, estimatedCostUsd: 1.5 },
      ledger: { avoidedWriteUSD: 0, avoidedWriteTokens: 0 },
      uncachedAttribution: attrReport
    });
    assert.match(formatted, /router_ping_pong:/);
    assert.match(formatted, /history truncated\/mutated/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
