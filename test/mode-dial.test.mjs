import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveEffectiveMode } from '../src/config/mode.mjs';
import { clearBurnoffPolicyCache, loadBurnoffPolicy } from '../src/config/policy.mjs';
import { evaluateCiBudgetGate } from '../src/ci/ci-gate.mjs';
import {
  clearWorkspaceModeOverrideAtomicSync,
  readWorkspaceControlState,
  setWorkspaceModeOverrideAtomicSync,
  setWorkspacePauseAtomicSync
} from '../src/guards/snooze.mjs';
import { formatDoctorReport, runDoctor } from '../src/cli/doctor.mjs';
import { initBurnoff } from '../src/cli/init.mjs';
import { renderBurnoffStatusLine } from '../scripts/burnoff-statusline.mjs';
import { runCli } from '../bin/burnoff.mjs';

function makeIo() {
  let out = '';
  let err = '';
  return {
    stdout: { write: (s) => (out += s) },
    stderr: { write: (s) => (err += s) },
    getOut: () => out,
    getErr: () => err
  };
}

function withTempWorkspace(namePrefix, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), namePrefix));
  const cwd = path.join(root, 'work space dir');
  const homeDir = path.join(root, 'home dir');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  try {
    return fn({ root, cwd, homeDir });
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

test('resolveEffectiveMode: enforces 4-level precedence and D1 defaults', () => {
  assert.deepEqual(resolveEffectiveMode({ policy: { exists: false }, snoozeDoc: null, env: {} }), {
    mode: 'coach',
    source: 'default',
    invalid: []
  });
  assert.deepEqual(resolveEffectiveMode({ policy: { exists: true, mode: null }, snoozeDoc: null, env: {} }), {
    mode: 'auto',
    source: 'default_legacy_policy',
    invalid: []
  });
  assert.equal(resolveEffectiveMode({ policy: { exists: true, mode: 'off' }, snoozeDoc: null, env: {} }).mode, 'off');
  assert.deepEqual(
    resolveEffectiveMode({
      policy: { exists: true, mode: 'off' },
      snoozeDoc: { modeOverride: { mode: 'coach' } },
      env: {}
    }),
    { mode: 'coach', source: 'workspace_override', invalid: [] }
  );
  assert.deepEqual(
    resolveEffectiveMode({
      policy: { exists: true, mode: 'off' },
      snoozeDoc: { modeOverride: { mode: 'coach' } },
      env: { BURNOFF_MODE: 'AUTO' }
    }),
    { mode: 'auto', source: 'env', invalid: [] }
  );
});

test('resolveEffectiveMode: ignores invalid values at each level and records diagnostics', () => {
  const res = resolveEffectiveMode({
    policy: { exists: true, invalidModeValue: 'turbo' },
    snoozeDoc: { modeOverride: { mode: 'bogus_ov' } },
    env: { BURNOFF_MODE: 'invalid_env' }
  });
  assert.equal(res.mode, 'auto');
  assert.equal(res.source, 'default_legacy_policy');
  assert.deepEqual(res.invalid, [
    { source: 'env', value: 'invalid_env' },
    { source: 'workspace_override', value: 'bogus_ov' },
    { source: 'policy', value: 'turbo' }
  ]);
});

test('policy + ciBudgetGate fail closed with INVALID_POLICY on invalid top-level mode', () => {
  withTempWorkspace('burnoff-mode-policy-', ({ cwd }) => {
    fs.writeFileSync(path.join(cwd, '.burnoff.yaml'), 'mode: turbo\npreset: core\n', 'utf8');
    clearBurnoffPolicyCache();
    const policy = loadBurnoffPolicy(cwd);
    assert.equal(policy.mode, null);
    assert.equal(policy.invalidModeValue, 'turbo');
    const gate = evaluateCiBudgetGate({
      cwd,
      attribution: { summary: { estimatedCostUsd: 1, totalTokens: 1000 } }
    });
    assert.equal(gate.verdict, 'FAIL');
    assert.equal(gate.exitCode, 1);
    assert.ok(gate.violations.some((v) => v.ruleId === 'INVALID_POLICY' && v.message.includes('turbo')));
  });
});

test('snooze control state preserves softPause when setting or clearing modeOverride', () => {
  withTempWorkspace('burnoff-mode-snooze-', ({ cwd, homeDir }) => {
    const opts = { cwd, homeDir, client: 'claude-code' };
    setWorkspacePauseAtomicSync({ durationMs: 60_000, nowMs: 1_000 }, opts);
    setWorkspaceModeOverrideAtomicSync({ mode: 'off', nowMs: 2_000 }, opts);
    const s1 = readWorkspaceControlState({ nowMs: 2_500 }, opts);
    assert.equal(s1.softPause.active, true);
    assert.equal(s1.modeOverride?.mode, 'off');
    clearWorkspaceModeOverrideAtomicSync(opts);
    const s2 = readWorkspaceControlState({ nowMs: 2_500 }, opts);
    assert.equal(s2.softPause.active, true);
    assert.equal(s2.modeOverride, null);
  });
});

test('burnoff mode CLI round-trips on paths with spaces and rejects invalid values', async () => {
  await withTempWorkspace('burnoff-mode-cli-', async ({ cwd, homeDir }) => {
    const io1 = makeIo();
    assert.equal(await runCli(['mode', 'status', '--cwd', cwd, '--home', homeDir, '--json'], io1), 0);
    assert.equal(JSON.parse(io1.getOut()).mode, 'coach');

    const io2 = makeIo();
    assert.equal(await runCli(['mode', 'off', '--cwd', cwd, '--home', homeDir], io2), 0);
    assert.match(io2.getOut(), /set to off/i);

    const io3 = makeIo();
    assert.equal(await runCli(['mode', 'status', '--cwd', cwd, '--home', homeDir], io3), 0);
    assert.match(io3.getOut(), /Burnoff mode: off \(source: workspace_override\)/);

    const io4 = makeIo();
    assert.equal(await runCli(['mode', '--clear', '--cwd', cwd, '--home', homeDir], io4), 0);
    assert.match(io4.getOut(), /cleared/i);

    const io5 = makeIo();
    assert.equal(await runCli(['mode', 'bogus', '--cwd', cwd, '--home', homeDir], io5), 1);
    assert.match(io5.getErr(), /Invalid mode "bogus"/);
  });
});

test('doctor reports effective mode/source, legacy migration note, and guards.mode deprecation', async () => {
  await withTempWorkspace('burnoff-mode-doc-', async ({ cwd, homeDir }) => {
    fs.writeFileSync(path.join(cwd, '.burnoff.yaml'), 'preset: core\nguards:\n  mode: guard\n', 'utf8');
    clearBurnoffPolicyCache();
    const rep = await runDoctor({
      cwd,
      homeDir,
      skipDaemonCheck: true,
      skipHookHealth: true,
      skipFormatCoverage: true
    });
    assert.equal(rep.policy.mode, 'auto');
    assert.equal(rep.policy.modeSource, 'default_legacy_policy');
    assert.equal(rep.policy.guardsModeDeprecated, true);
    const formatted = formatDoctorReport(rep);
    assert.match(formatted, /mode=auto \(default_legacy_policy\)/);
    assert.match(formatted, /`guards\.mode` is deprecated/);
    assert.match(formatted, /Mode Note/);
  });
});

test('initBurnoff defaults to coach without writing .burnoff.yaml and writes mode when passed', () => {
  withTempWorkspace('burnoff-mode-init-', ({ cwd, homeDir }) => {
    const resDefault = initBurnoff({ cwd, homeDir, client: 'claude', dryRun: true });
    assert.equal(resDefault.ok, true);
    assert.equal(resDefault.mode, 'coach');
    assert.equal(resDefault.policyPath, undefined);
    const resWrite = initBurnoff({ cwd, homeDir, client: 'claude', mode: 'coach' });
    assert.equal(resWrite.ok, true);
    assert.equal(loadBurnoffPolicy(cwd).mode, 'coach');
  });
});

test('statusline prefixes mode badge, renders 10-cell context bar, and honors NO_COLOR', () => {
  withTempWorkspace('burnoff-mode-sl-', ({ cwd, homeDir }) => {
    const offLine = renderBurnoffStatusLine({}, { cwd, homeDir, env: { BURNOFF_MODE: 'off' } });
    assert.match(offLine, /^\[OFF\] burnoff \|/);

    setWorkspaceModeOverrideAtomicSync({ mode: 'auto', nowMs: 1_000 }, { cwd, homeDir });
    const autoLine = renderBurnoffStatusLine({}, { cwd, homeDir, nowMs: 1_500 });
    assert.match(autoLine, /^\[AUTO\] burnoff \|/);

    clearWorkspaceModeOverrideAtomicSync({ cwd, homeDir });
    const ctxLine = renderBurnoffStatusLine(
      {
        model: 'claude-sonnet-4-5',
        context_window: { current_usage: { cache_read_input_tokens: 120_000, input_tokens: 32_000 } }
      },
      { cwd, homeDir }
    );
    assert.match(ctxLine, /^\[COACH\] ▓▓▓▓▓▓▒▒░░ 152k \| burnoff \|/);

    const pctLine = renderBurnoffStatusLine(
      { model: 'claude-sonnet-4-5', context_window: { used_percentage: 40 } },
      { cwd, homeDir }
    );
    assert.match(pctLine, /^\[COACH\] ▓▓▓▓░░░░░░ 40% \| burnoff \|/);

    const colored = renderBurnoffStatusLine({}, { cwd, homeDir, color: true, env: {} });
    assert.equal(colored.includes('\x1b['), true);

    const noColor = renderBurnoffStatusLine({}, { cwd, homeDir, color: true, env: { NO_COLOR: '1' } });
    assert.equal(noColor.includes('\x1b['), false);
    assert.match(noColor, /^\[COACH\] burnoff \|/);
  });
});
