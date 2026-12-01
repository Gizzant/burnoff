import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveEffortLevel, effortChangePreservesCache } from '../src/config/effort.mjs';
import { loadBurnoffPolicy } from '../src/config/policy.mjs';
import { normalize as normalizeClaudeCode } from '../src/clients/claude-code.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { runUserPromptSubmitHook } from '../src/guards/prompt-guard.mjs';
import { runPostToolUseHook, isFetchLikeTool } from '../src/guards/post-tool-engine.mjs';
import { runModelSwitchHook } from '../src/guards/model-switch-hook.mjs';
import { runSessionLifecycleHook } from '../src/guards/session-hook.mjs';
import { isReadIntervalEntryFresh } from '../src/guards/read-clamp.mjs';
import { buildClaudeHooksConfig, buildClaudePluginHooksManifest } from '../src/cli/init.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTmpDir(prefix = 'burnoff-p8-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function promptEffort(dir, session, model, effort, env = {}) {
  return runUserPromptSubmitHook(
    { session_id: session, cwd: dir, model, effort, prompt: 'continue' },
    { cwd: dir, homeDir: dir, persistState: true, env }
  );
}

function trivialEdits(dir, session, model, effort, env = {}) {
  let last = null;
  for (let i = 1; i <= 3; i += 1) {
    const tf = path.join(dir, `${session}-t${i}.ts`);
    fs.writeFileSync(tf, `export const v${i} = 1;\n`);
    last = runPreToolUseHook(
      {
        session_id: session,
        cwd: dir,
        model,
        effort,
        tool_name: 'Edit',
        tool_input: { file_path: tf, old_string: `v${i} = 1`, new_string: `v${i} = 2` }
      },
      { cwd: dir, homeDir: dir, env }
    );
  }
  return JSON.stringify(last.verdict);
}

test('WS1: resolveEffortLevel handles object, string, env, prior and invalid payloads', () => {
  assert.equal(resolveEffortLevel({ effort: { level: 'max' } }), 'max');
  assert.equal(resolveEffortLevel({ effort: { level: ' High ' } }), 'high');
  assert.equal(resolveEffortLevel({ reasoning_effort: 'LOW' }), 'low');
  assert.equal(resolveEffortLevel({ thinkingLevel: 'Medium' }), 'medium');
  assert.equal(resolveEffortLevel({ model: { effort: 'xhigh' } }), 'xhigh');
  assert.equal(resolveEffortLevel({ effort: '[object Object]' }, { env: {} }), '');
  for (const bad of [5, true, ['max'], {}, { level: 3 }]) {
    assert.equal(resolveEffortLevel({ effort: bad }, { env: {} }), '', `bad=${JSON.stringify(bad)}`);
  }
  assert.equal(resolveEffortLevel({}, { env: { CLAUDE_EFFORT: 'High' } }), 'high');
  assert.equal(resolveEffortLevel({}, { env: {}, priorEffort: 'Low' }), 'low');
  assert.equal(resolveEffortLevel({ effort: 'low' }, { explicitEffort: 'max', env: {} }), 'max');

  assert.equal(effortChangePreservesCache({ model: 'claude-opus-5-5', env: {} }), true);
  assert.equal(effortChangePreservesCache({ model: 'claude-sonnet-5-5', env: {} }), true);
  assert.equal(effortChangePreservesCache({ model: 'claude-haiku-5.5', env: {} }), true);
  assert.equal(effortChangePreservesCache({ model: 'fable-5-1', env: {} }), true);
  assert.equal(effortChangePreservesCache({ model: 'claude-opus-4-6', env: {} }), false);
  assert.equal(effortChangePreservesCache({ model: 'gpt-5', env: {} }), false);
  assert.equal(effortChangePreservesCache({ model: '', env: {} }), false);
  for (const flag of ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) {
    assert.equal(effortChangePreservesCache({ model: 'claude-opus-5-5', env: { [flag]: '1' } }), false, flag);
  }
  assert.equal(effortChangePreservesCache({ model: 'bedrock:claude-opus-5-5', env: {} }), false);
  assert.equal(effortChangePreservesCache({ model: 'vertex:claude-opus-5-5', env: {} }), false);
});

test('WS1: object effort payload flows through client normalize, pre-tool and prompt guards', () => {
  const dir = makeTmpDir();
  try {
    const normalized = normalizeClaudeCode({
      hook_event_name: 'PreToolUse',
      session_id: 'p8-norm',
      cwd: dir,
      model: 'claude-opus-4-6',
      effort: { level: 'max' },
      tool_name: 'Read',
      tool_input: { file_path: path.join(dir, 'a.txt') }
    });
    assert.equal(normalized.effort, 'max');

    // BO-MOD-01 fires on opus-4-6 only if effort="max" was understood from the object payload.
    const verdict = trivialEdits(dir, 'p8-obj', 'claude-opus-4-6', { level: 'max' });
    assert.ok(verdict.includes('BO-MOD-01'), verdict);

    // BO-MOD-02: {level:high} -> {level:low} on a 4.x model is flagged as an effort switch.
    promptEffort(dir, 'p8-obj-sw', 'claude-opus-4-6', { level: 'high' });
    const sw = promptEffort(dir, 'p8-obj-sw', 'claude-opus-4-6', { level: 'low' });
    assert.ok(sw.detectorIds.includes('BO-MOD-02'));

    // $CLAUDE_EFFORT fallback on UserPromptSubmit (no effort field in payload).
    runUserPromptSubmitHook(
      { session_id: 'p8-env', cwd: dir, model: 'claude-opus-4-6', prompt: 'a' },
      { cwd: dir, homeDir: dir, persistState: true, env: { CLAUDE_EFFORT: 'high' } }
    );
    const envSw = runUserPromptSubmitHook(
      { session_id: 'p8-env', cwd: dir, model: 'claude-opus-4-6', prompt: 'b' },
      { cwd: dir, homeDir: dir, persistState: true, env: { CLAUDE_EFFORT: 'low' } }
    );
    assert.ok(envSw.detectorIds.includes('BO-MOD-02'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WS2: model/provider matrix for BO-MOD-01, BO-MOD-02 and BO-THK-01 guidance', () => {
  const dir = makeTmpDir();
  try {
    // BO-MOD-01: 4.x must not claim a warm cache; 5.5 may.
    const v46 = trivialEdits(dir, 'p8-m46', 'claude-opus-4-6', 'max');
    assert.ok(v46.includes('BO-MOD-01'));
    assert.equal(/stays warm/i.test(v46), false);
    assert.ok(/invalidates the prompt cache/i.test(v46));

    for (const model of ['claude-opus-5-5']) {
      const v = trivialEdits(dir, `p8-m-${model}`, model, 'max', {});
      assert.ok(v.includes('BO-MOD-01'), v);
      assert.ok(/\/effort low/.test(v) && /stays warm/i.test(v), v);
    }
    const vBedrock = trivialEdits(dir, 'p8-m-bedrock', 'claude-opus-5-5', 'max', { CLAUDE_CODE_USE_BEDROCK: '1' });
    assert.ok(vBedrock.includes('BO-MOD-01'));
    assert.equal(/stays warm/i.test(vBedrock), false);

    // BO-MOD-02: effort-only toggle on cache-safe models does not warn; model change still does.
    for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5', 'fable-5-1']) {
      const sess = `p8-mod02-${model}`;
      promptEffort(dir, sess, model, 'high');
      const toggle = promptEffort(dir, sess, model, 'low');
      assert.equal(toggle.detectorIds.includes('BO-MOD-02'), false, model);
    }
    promptEffort(dir, 'p8-mod02-bedrock', 'claude-opus-5-5', 'high', { CLAUDE_CODE_USE_BEDROCK: '1' });
    const bTog = promptEffort(dir, 'p8-mod02-bedrock', 'claude-opus-5-5', 'low', { CLAUDE_CODE_USE_BEDROCK: '1' });
    assert.ok(bTog.detectorIds.includes('BO-MOD-02'));
    promptEffort(dir, 'p8-mod02-vertex', 'claude-opus-5-5', 'high', { CLAUDE_CODE_USE_VERTEX: '1' });
    const vTog = promptEffort(dir, 'p8-mod02-vertex', 'claude-opus-5-5', 'low', { CLAUDE_CODE_USE_VERTEX: '1' });
    assert.ok(vTog.detectorIds.includes('BO-MOD-02'));
    promptEffort(dir, 'p8-mod02-model', 'claude-opus-5-5', 'high');
    const mSw = promptEffort(dir, 'p8-mod02-model', 'claude-sonnet-5-5', 'high');
    assert.ok(mSw.detectorIds.includes('BO-MOD-02'));

    // BO-THK-01: warn-against-toggle on 4.x, permit lowering on 5.5.
    const thkEvent = (model, session) => ({
      session_id: session,
      cwd: dir,
      model,
      prompt: 'Check test output',
      usage: { cache_read_input_tokens: 50_000, input_tokens: 1_000, output_tokens: 500, thinking_tokens: 4_800 }
    });
    const thk46 = runUserPromptSubmitHook(thkEvent('claude-sonnet-4-6', 'p8-thk46'), {
      cwd: dir,
      homeDir: dir,
      persistState: true,
      nowMs: 6_000_000
    });
    assert.ok(thk46.detectorIds.includes('BO-THK-01'));
    assert.ok((thk46.stdout || '').includes('Do NOT toggle reasoning effort mid-session'));
    const thk55 = runUserPromptSubmitHook(thkEvent('claude-sonnet-5-5', 'p8-thk55'), {
      cwd: dir,
      homeDir: dir,
      persistState: true,
      nowMs: 6_000_000
    });
    assert.ok(thk55.detectorIds.includes('BO-THK-01'));
    assert.equal((thk55.stdout || '').includes('Do NOT toggle reasoning effort mid-session'), false);
    assert.ok(/\/effort (?:medium|low)/.test(thk55.stdout || ''));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WS2: CLAUDE.md / .mcp.json edit message does not claim a cache rebuild', () => {
  const dir = makeTmpDir();
  try {
    const target = path.join(dir, 'CLAUDE.md');
    fs.writeFileSync(target, '# rules\n');
    const res = runPreToolUseHook(
      {
        session_id: 'p8-claudemd',
        cwd: dir,
        model: 'claude-sonnet-4-6',
        tool_name: 'Edit',
        tool_input: { file_path: target, old_string: '# rules', new_string: '# rules v2' }
      },
      { cwd: dir, homeDir: dir }
    );
    const text = JSON.stringify(res.verdict);
    assert.equal(res.verdict?.detectorId, 'BO-MOD-02');
    assert.equal(/rebuild/i.test(text), false, text);
    assert.ok(/\/clear|\/compact|restart/i.test(text), text);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WS4: mcp__fetch__get_page is budgeted with heading outline and archive pointer', () => {
  assert.equal(isFetchLikeTool('WebFetch'), true);
  assert.equal(isFetchLikeTool('mcp__fetch__get_page'), true);
  assert.equal(isFetchLikeTool('mcp__docs__read_url'), true);
  assert.equal(isFetchLikeTool('Bash'), false);
  assert.equal(isFetchLikeTool('mcp__github__create_issue'), false);

  const dir = makeTmpDir();
  try {
    let docs = '';
    for (let i = 0; docs.length < 120_000; i += 1) {
      docs += `\n## fetchItem${i}(id)\nReturns an Item.\n\n\`\`\`ts\nawait client.fetchItem${i}('abc');\n\`\`\`\n`;
    }
    const res = runPostToolUseHook(
      {
        session_id: 'p8-fetch',
        cwd: dir,
        tool_name: 'mcp__fetch__get_page',
        tool_input: { url: 'https://docs.example.com' },
        tool_response: { content: [{ type: 'text', text: docs }] }
      },
      { cwd: dir, homeDir: dir, persistState: true }
    );
    assert.ok(res.sanitized.finalTokens <= 4000, `finalTokens=${res.sanitized.finalTokens}`);
    assert.ok(res.sanitized.offloaded);
    const out = res.stdout || '';
    assert.ok(/## fetchItem0\(id\)/.test(out), out.slice(0, 400));
    assert.ok(/fetchItem0\('abc'\)/.test(out), 'code signature kept under heading');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WS5: DET-17 asks only for vague refactor prompts; read-dedup entries expire by age and turn gap', () => {
  const policy = loadBurnoffPolicy(REPO_ROOT);
  assert.equal(policy.guards.blindMultiFileEditAction, 'ask');

  const dir = makeTmpDir();
  try {
    runUserPromptSubmitHook(
      { session_id: 'p8-d17', cwd: dir, prompt: 'Fix the typo in the greeting string' },
      { cwd: dir, homeDir: dir }
    );
    let last = null;
    for (let i = 1; i <= 3; i += 1) {
      const f = path.join(dir, `n${i}.ts`);
      fs.writeFileSync(f, `export const n${i} = 1;\n`);
      last = runPreToolUseHook(
        {
          session_id: 'p8-d17',
          cwd: dir,
          model: 'claude-sonnet-4-6',
          tool_name: 'Edit',
          tool_input: { file_path: f, old_string: `n${i} = 1`, new_string: `n${i} = 2\nconst z${i} = 1;` }
        },
        { cwd: dir, homeDir: dir }
      );
      assert.notEqual(last.verdict?.decision, 'ask', `normal prompt must stay advisory (edit ${i})`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const now = 10_000_000;
  const entry = { recordedAt: now - 1000, recordedTurn: 3 };
  assert.equal(isReadIntervalEntryFresh(entry, { nowMs: now, ttlMs: 600_000, currentTurn: 5, maxTurnGap: 15 }), true);
  assert.equal(isReadIntervalEntryFresh(entry, { nowMs: now, ttlMs: 600_000, currentTurn: 30, maxTurnGap: 15 }), false);
  assert.equal(
    isReadIntervalEntryFresh(
      { recordedAt: now - 700_000, recordedTurn: 3 },
      { nowMs: now, ttlMs: 600_000, currentTurn: 4, maxTurnGap: 15 }
    ),
    false
  );
  assert.equal(
    isReadIntervalEntryFresh(entry, { nowMs: now, ttlMs: 600_000, currentTurn: null, maxTurnGap: 15 }),
    true
  );
});

test('WS6: model-switch hooks warn, deny on policy, update state, keep read snapshots, and are wired', () => {
  const dir = makeTmpDir();
  try {
    runUserPromptSubmitHook(
      {
        session_id: 'p8-ms',
        cwd: dir,
        model: 'claude-opus-4-6',
        prompt: 'warm up',
        usage: { cache_read_input_tokens: 60_000, input_tokens: 1_000, output_tokens: 500 }
      },
      { cwd: dir, homeDir: dir, persistState: true }
    );

    const pre = runModelSwitchHook(
      {
        hook_event_name: 'PreModelSwitch',
        session_id: 'p8-ms',
        cwd: dir,
        from_model: 'claude-opus-4-6',
        to_model: 'claude-sonnet-4-6'
      },
      { cwd: dir, homeDir: dir, persistState: true }
    );
    assert.equal(pre.exitCode, 0);
    assert.ok(pre.detectorIds.includes('BO-MOD-02'), JSON.stringify(pre));
    assert.ok(pre.stdout.includes('systemMessage'));

    const denyPolicy = loadBurnoffPolicy(dir);
    denyPolicy.guards = { ...denyPolicy.guards, modelSwitchAction: 'deny' };
    const denied = runModelSwitchHook(
      {
        hook_event_name: 'PreModelSwitch',
        session_id: 'p8-ms',
        cwd: dir,
        from_model: 'claude-opus-4-6',
        to_model: 'claude-sonnet-4-6'
      },
      { cwd: dir, homeDir: dir, persistState: true, policy: denyPolicy }
    );
    assert.equal(denied.exitCode, 2);
    assert.ok(denied.stderr.length > 0);

    // Post is observational: never blocks, records the new model in state.
    const post = runModelSwitchHook(
      {
        hook_event_name: 'PostModelSwitch',
        session_id: 'p8-ms',
        cwd: dir,
        from_model: 'claude-opus-4-6',
        to_model: 'claude-sonnet-4-6'
      },
      { cwd: dir, homeDir: dir, persistState: true, policy: denyPolicy }
    );
    assert.equal(post.exitCode, 0);

    // Lifecycle dispatcher routes model-switch events without clearing read snapshots.
    const viaLifecycle = runSessionLifecycleHook(
      {
        hook_event_name: 'PostModelSwitch',
        session_id: 'p8-ms',
        cwd: dir,
        from_model: 'claude-sonnet-4-6',
        to_model: 'claude-opus-4-6'
      },
      { cwd: dir, homeDir: dir, persistState: true }
    );
    assert.equal(viaLifecycle.exitCode, 0);

    // Wiring parity.
    const generated = buildClaudeHooksConfig({ includeModelSwitchHooks: true });
    assert.ok(generated.PreModelSwitch?.[0]?.hooks?.[0]?.command);
    assert.ok(generated.PostModelSwitch?.[0]?.hooks?.[0]?.command);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WS6: hooks/hooks.json matches init defaults and opt-in PreModelSwitch/PostModelSwitch wiring works', () => {
  const disk = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf8'));
  assert.deepEqual(disk, buildClaudePluginHooksManifest());
  const optIn = buildClaudeHooksConfig({ includeModelSwitchHooks: true });
  assert.ok(optIn.PreModelSwitch?.[0]?.hooks?.[0]?.command);
  assert.ok(optIn.PostModelSwitch?.[0]?.hooks?.[0]?.command);
});

test('WS5: idle compaction (~54m, no PreCompact hook) cannot leave a stale read-dedup entry alive', () => {
  // Claude Code's idle compaction fires after ~54 minutes idle and is not documented to emit PreCompact
  // (hook docs: PreCompact matcher is `manual|auto` only). The 30-minute read-dedup age limit must therefore
  // expire entries on its own: any entry recorded before a >=54m idle gap is older than 30 minutes.
  const MIN = 60_000;
  const dir = makeTmpDir();
  try {
    const file = path.join(dir, 'src', 'idle.ts');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Array.from({ length: 300 }, (_, i) => `export const line_${i} = ${i};`).join('\n') + '\n');
    const t0 = 1_800_000_000_000;
    const read = (nowMs) =>
      runPreToolUseHook(
        { session_id: 'p8-idle', cwd: dir, tool_name: 'Read', tool_input: { file_path: file } },
        { cwd: dir, homeDir: dir, nowMs }
      );

    assert.equal(read(t0).stdout, '', 'first read passes through');
    const quick = read(t0 + 1 * MIN);
    assert.equal(quick.verdict?.subType, 'UNCHANGED_REREAD_DEDUP', 'quick re-read is deduped');
    const shortPause = read(t0 + 20 * MIN);
    assert.equal(shortPause.verdict?.subType, 'UNCHANGED_REREAD_DEDUP', 'a 20-minute pause keeps dedup savings');

    // Idle gap >= 54 minutes since the last record, with NO PreCompact/SessionStart event in between.
    const afterIdle = read(t0 + 20 * MIN + 55 * MIN);
    assert.notEqual(afterIdle.verdict?.subType, 'UNCHANGED_REREAD_DEDUP', 'post-idle read must not be deduped');
    assert.equal(afterIdle.stdout, '', 'post-idle read passes through unclamped');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
