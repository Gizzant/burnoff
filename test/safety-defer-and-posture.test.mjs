import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { clearExternalGuardDetectCache } from '../src/guards/external-guard-detect.mjs';
import { clearBurnoffPolicyCache } from '../src/config/policy.mjs';
import {
  runClaudeStartupAudit,
  runAntigravityStartupAudit,
  evaluateStartupAuditCi
} from '../src/cli/startup-audit.mjs';
import { runDoctor, formatDoctorReport } from '../src/cli/doctor.mjs';

test('W2: DET-01 and DET-02 defer to advisory when dcg or cc-safety-net is present in auto mode, respect on/off', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-w2-defer-'));
  const homeDir = path.join(tmpDir, 'home');
  try {
    fs.mkdirSync(path.join(tmpDir, '.claude'), { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    // Install dcg hook in .claude/settings.local.json
    fs.writeFileSync(
      path.join(tmpDir, '.claude', 'settings.local.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'dcg hook' }] }]
        }
      }),
      'utf8'
    );
    clearExternalGuardDetectCache();
    clearBurnoffPolicyCache();

    // Auto mode -> DET-01 and DET-02 drop to advisory (exit 0, no double deny)
    const det01Auto = runPreToolUseHook(
      { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'rm -rf .git' }, cwd: tmpDir },
      { cwd: tmpDir, homeDir, persistState: false, recordLedger: false, noCache: true }
    );
    assert.equal(det01Auto.exitCode, 0);
    assert.equal(det01Auto.verdict?.deferredToExternalGuard, 'dcg');
    assert.match(det01Auto.verdict?.reason || '', /Deferred to dcg/);

    const det02Auto = runPreToolUseHook(
      { session_id: 's1', tool_name: 'Read', tool_input: { file_path: '.env' }, cwd: tmpDir },
      { cwd: tmpDir, homeDir, persistState: false, recordLedger: false, noCache: true }
    );
    assert.equal(det02Auto.exitCode, 0);
    assert.equal(det02Auto.verdict?.deferredToExternalGuard, 'dcg');

    // guards.safety: on -> enforces exit 2 even with dcg present
    fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'guards:\n  safety: on\n', 'utf8');
    clearBurnoffPolicyCache();
    const det01On = runPreToolUseHook(
      { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'rm -rf .git' }, cwd: tmpDir },
      { cwd: tmpDir, homeDir, persistState: false, recordLedger: false, noCache: true }
    );
    assert.equal(det01On.exitCode, 2);

    // guards.safety: off -> disabled cleanly
    fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'guards:\n  safety: off\n', 'utf8');
    clearBurnoffPolicyCache();
    const det02Off = runPreToolUseHook(
      { session_id: 's1', tool_name: 'Read', tool_input: { file_path: '.env' }, cwd: tmpDir },
      { cwd: tmpDir, homeDir, persistState: false, recordLedger: false, noCache: true }
    );
    assert.equal(det02Off.exitCode, 0);
    assert.equal(det02Off.verdict?.triggered, false);

    // Antigravity hooks.json with cc-safety-net also triggers auto deferral
    fs.rmSync(path.join(tmpDir, '.claude', 'settings.local.json'));
    fs.rmSync(path.join(tmpDir, '.burnoff.yaml'));
    fs.mkdirSync(path.join(tmpDir, '.agents'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.agents', 'hooks.json'),
      JSON.stringify({
        'cc-safety-net': { enabled: true, PreToolUse: [{ command: 'npx cc-safety-net' }] }
      }),
      'utf8'
    );
    clearExternalGuardDetectCache();
    clearBurnoffPolicyCache();

    const agDefer = runPreToolUseHook(
      { session_id: 's2', tool_name: 'Bash', tool_input: { command: 'git push --force origin main' }, cwd: tmpDir },
      { cwd: tmpDir, homeDir, persistState: false, recordLedger: false, noCache: true }
    );
    assert.equal(agDefer.exitCode, 0);
    assert.equal(agDefer.verdict?.deferredToExternalGuard, 'cc-safety-net');
  } finally {
    clearExternalGuardDetectCache();
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('W2: BO-CFG-28 posture check reports Windows/POSIX/Antigravity sandbox & .env deny rule non-blockingly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-w2-posture-'));
  const homeDir = path.join(tmpDir, 'home');
  try {
    fs.mkdirSync(path.join(tmpDir, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.agents'), { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.claude', 'settings.json'), JSON.stringify({}), 'utf8');
    fs.writeFileSync(path.join(tmpDir, '.agents', 'settings.json'), JSON.stringify({}), 'utf8');

    // Windows Claude Code -> reports native Windows has no OS sandbox + missing .env deny rule
    const winClaude = runClaudeStartupAudit({ cwd: tmpDir, homeDir, hostPlatform: 'win32', repoOnly: true });
    const winLints = winClaude.lints.filter((l) => l.ruleId === 'BO-CFG-28');
    assert.equal(winLints.length, 2);
    assert.ok(winLints.every((l) => l.severity === 'info' && l.blocking === false));
    assert.ok(winLints.some((l) => /Windows OS sandbox/i.test(l.message)));
    assert.ok(winLints.some((l) => /\.env/i.test(l.message)));

    // Strict CI check must remain PASS because BO-CFG-28 is non-blocking info
    const ciRes = evaluateStartupAuditCi(winClaude, { strict: true, cwd: tmpDir });
    assert.equal(ciRes.verdict, 'PASS');
    assert.equal(ciRes.exitCode, 0);

    // Linux Claude Code with sandbox + .env deny rule -> BO-CFG-28 passes cleanly
    fs.writeFileSync(
      path.join(tmpDir, '.claude', 'settings.json'),
      JSON.stringify({ sandbox: { enabled: true }, permissions: { deny: ['Read(.env*)'] } }),
      'utf8'
    );
    const linuxClaudeOk = runClaudeStartupAudit({ cwd: tmpDir, homeDir, hostPlatform: 'linux', repoOnly: true });
    assert.equal(linuxClaudeOk.lints.filter((l) => l.ruleId === 'BO-CFG-28').length, 0);

    // Antigravity with enableTerminalSandbox unset -> reports BO-CFG-28 info
    const agAudit = runAntigravityStartupAudit({ cwd: tmpDir, homeDir, hostPlatform: 'win32', repoOnly: true });
    const agPosture = agAudit.lints.filter((l) => l.ruleId === 'BO-CFG-28');
    assert.equal(agPosture.length, 1);
    assert.equal(agPosture[0].severity, 'info');
    assert.match(agPosture[0].message, /enableTerminalSandbox/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('W2: burnoff doctor includes concise Safety Backstop summary', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-w2-doctor-'));
  const homeDir = path.join(tmpDir, 'home');
  try {
    fs.mkdirSync(homeDir, { recursive: true });
    const report = await runDoctor({ cwd: tmpDir, homeDir, skipDaemonCheck: true, skipHookHealth: true });
    assert.equal(report.safetyBackstop?.mode, 'auto');
    assert.match(report.safetyBackstop?.summary || '', /is not a sandbox/i);
    const formatted = formatDoctorReport(report);
    assert.match(formatted, /Safety Backstop:/);
    assert.match(formatted, /is not a sandbox/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
