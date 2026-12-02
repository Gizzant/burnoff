import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { clearExternalGuardDetectCache, detectExternalSafetyGuards } from '../src/guards/external-guard-detect.mjs';
import { clearBurnoffPolicyCache, loadBurnoffPolicy } from '../src/config/policy.mjs';
import { initBurnoff } from '../src/cli/init.mjs';
import { runDoctor, formatDoctorReport } from '../src/cli/doctor.mjs';

test('Safety default is off, never auto-toggles at runtime, and honors explicit guards.safety: on', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-w2-safety-'));
  const homeDir = path.join(tmpDir, 'home');
  try {
    fs.mkdirSync(path.join(tmpDir, '.claude'), { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    // Default guards.safety is off even if no external guard is installed
    clearExternalGuardDetectCache();
    clearBurnoffPolicyCache();
    assert.equal(loadBurnoffPolicy(tmpDir).guards.safety, 'off');

    const det01DefaultOff = runPreToolUseHook(
      { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'rm -rf .git' }, cwd: tmpDir },
      { cwd: tmpDir, homeDir, persistState: false, recordLedger: false, noCache: true }
    );
    assert.equal(det01DefaultOff.exitCode, 0);
    assert.equal(det01DefaultOff.verdict?.triggered, false);

    // Installing/removing dcg does NOT silently alter runtime behavior when safety is off/deprecated auto
    fs.writeFileSync(
      path.join(tmpDir, '.claude', 'settings.local.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'dcg hook' }] }]
        }
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'guards:\n  safety: auto\n', 'utf8');
    clearExternalGuardDetectCache();
    clearBurnoffPolicyCache();

    const policyAuto = loadBurnoffPolicy(tmpDir);
    assert.equal(policyAuto.guards.safety, 'off');
    assert.equal(policyAuto.safetyAutoDeprecated, true);

    const detected = detectExternalSafetyGuards({ cwd: tmpDir, homeDir, client: 'claude', noCache: true });
    assert.equal(detected.detected, true);
    assert.deepEqual(detected.guards, ['dcg']);

    // Explicit guards.safety: on -> enforces exit 2 regardless of dcg
    fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'guards:\n  safety: on\n', 'utf8');
    clearBurnoffPolicyCache();
    const det01On = runPreToolUseHook(
      { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'rm -rf .git' }, cwd: tmpDir },
      { cwd: tmpDir, homeDir, persistState: false, recordLedger: false, noCache: true }
    );
    assert.equal(det01On.exitCode, 2);

    const det02On = runPreToolUseHook(
      { session_id: 's1', tool_name: 'Read', tool_input: { file_path: '.env' }, cwd: tmpDir },
      { cwd: tmpDir, homeDir, persistState: false, recordLedger: false, noCache: true }
    );
    assert.equal(det02On.exitCode, 2);
  } finally {
    clearExternalGuardDetectCache();
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('init and doctor use external-guard-detect only for advice when safety is off', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-w2-advice-'));
  const homeDir = path.join(tmpDir, 'home');
  try {
    fs.mkdirSync(homeDir, { recursive: true });
    const initNoGuard = initBurnoff({ cwd: tmpDir, homeDir, client: 'claude' });
    assert.equal(initNoGuard.ok, true);
    assert.ok(initNoGuard.warnings.some((w) => /No destructive-command guard found/i.test(w)));

    const report = await runDoctor({ cwd: tmpDir, homeDir, skipDaemonCheck: true, skipHookHealth: true });
    assert.equal(report.safetyBackstop?.mode, 'off');
    assert.match(report.safetyBackstop?.advisoryNudge || '', /dcg or cc-safety-net/i);
    assert.match(report.safetyBackstop?.summary || '', /is not a sandbox/i);
    const formatted = formatDoctorReport(report);
    assert.match(formatted, /Safety Backstop:/);
    assert.match(formatted, /Safety Advice :/);

    // init --safety persists guards.safety: on and suppresses the advice nudge
    const initWithSafety = initBurnoff({ cwd: tmpDir, homeDir, client: 'claude', safety: 'on', force: true });
    assert.equal(initWithSafety.ok, true);
    clearBurnoffPolicyCache();
    assert.equal(loadBurnoffPolicy(tmpDir).guards.safety, 'on');
    assert.equal(
      initWithSafety.warnings.some((w) => /No destructive-command guard found/i.test(w)),
      false
    );
  } finally {
    clearExternalGuardDetectCache();
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
