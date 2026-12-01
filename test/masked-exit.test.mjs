/**
 * @file test/masked-exit.test.mjs
 * Regression tests for BO-EXIT-01 (masked verification exit codes) and BO-CMD-01 coaching update.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  evaluateMaskedExitGuard,
  evaluateRepeatedCommandFilter
} from '../src/guards/round-trip-detectors.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { readBreakerStateSnapshot } from '../src/guards/loop-breaker.mjs';
import { getRuleMeta } from '../src/config/rule-registry.mjs';

function getAdvisoryText(res) {
  if (res?.stdout) {
    try {
      const parsed = JSON.parse(res.stdout);
      if (parsed?.hookSpecificOutput?.additionalContext) {
        return String(parsed.hookSpecificOutput.additionalContext);
      }
    } catch {
      // ignore: fall back to verdict fields
    }
  }
  return String(
    res?.verdict?.additionalContext ||
      res?.verdict?.reason ||
      res?.hookSpecificOutput?.additionalContext ||
      ''
  );
}

test('BO-EXIT-01 is registered in rule-registry', () => {
  const meta = getRuleMeta('BO-EXIT-01');
  assert.ok(meta);
  assert.equal(meta.id, 'BO-EXIT-01');
  assert.equal(meta.defaultAction, 'advisory');
});

test('BO-EXIT-01 flags Bash verification commands masked by pipes, forced success, or trailing commands', () => {
  const flaggedCases = [
    { command: 'npm test | tail -20', maskKind: 'pipe' },
    { command: 'pytest | grep FAIL', maskKind: 'pipe' },
    { command: 'npm test || true', maskKind: 'forced-success' },
    { command: 'npm test 2>/dev/null || :', maskKind: 'forced-success' },
    { command: 'npm test || exit 0', maskKind: 'forced-success' },
    { command: 'npm test; exit 0', maskKind: 'forced-success' },
    { command: 'npm test; true', maskKind: 'forced-success' },
    { command: 'npm test > build.log 2>&1; tail -40 build.log', maskKind: 'trailing-command' },
    { command: 'npm test\necho done', maskKind: 'trailing-command' },
    { command: 'npm test && echo ok; exit 0', maskKind: 'forced-success' }
  ];

  for (const { command, maskKind } of flaggedCases) {
    const res = evaluateMaskedExitGuard({ toolName: 'Bash', command });
    assert.ok(res, `Expected BO-EXIT-01 finding for: ${command}`);
    assert.equal(res.detectorId, 'BO-EXIT-01');
    assert.equal(res.decision, 'allow');
    assert.equal(res.subType, 'MASKED_EXIT_CODE');
    assert.equal(res.maskKind, maskKind, `Unexpected maskKind for: ${command}`);
    assert.match(res.reason, /\[Burnoff BO-EXIT-01 Masked Exit Code\]/);
    assert.match(res.reason, /echo "exit=\$\?"/);
  }
});

test('BO-EXIT-01 flags PowerShell forced-success and trailing commands while allowing PowerShell pipes per P1', () => {
  const psFlagged = [
    { command: 'npm test; exit 0', maskKind: 'forced-success' },
    { command: 'npm test; Write-Output done', maskKind: 'trailing-command' },
    { command: 'npm test > build.log 2>&1; Get-Content build.log -Tail 40', maskKind: 'trailing-command' }
  ];

  for (const { command, maskKind } of psFlagged) {
    const res = evaluateMaskedExitGuard({ toolName: 'PowerShell', command });
    assert.ok(res, `Expected PowerShell BO-EXIT-01 finding for: ${command}`);
    assert.equal(res.detectorId, 'BO-EXIT-01');
    assert.equal(res.maskKind, maskKind, `Unexpected PowerShell maskKind for: ${command}`);
    assert.equal(res.isPowerShell, true);
    assert.match(res.reason, /\$LASTEXITCODE/);
  }

  // P1 verified that PowerShell 5.1 preserves $LASTEXITCODE across cmdlet pipes.
  assert.equal(
    evaluateMaskedExitGuard({ toolName: 'PowerShell', command: 'cmd /c exit 1 | Select-Object -Last 1' }),
    null
  );
  assert.equal(
    evaluateMaskedExitGuard({ toolName: 'PowerShell', command: 'npm test | Out-String' }),
    null
  );
  assert.equal(
    evaluateMaskedExitGuard({
      toolName: 'PowerShell',
      command: 'npm test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }'
    }),
    null
  );
});

test('BO-EXIT-01 excludes safe chains, exit captures, pipefail, quoted pipes, and non-verification commands', () => {
  const allowedCases = [
    'npm test',
    'npm test && echo ok',
    'npm test > build.log 2>&1; echo "exit=$?"; tail -40 build.log',
    'set -o pipefail; npm test 2>&1 | tail -40',
    'set -euo pipefail; pytest | grep FAIL',
    'npm test | tail -20; exit ${PIPESTATUS[0]}',
    'git status | tail -5',
    'cat pytest.log | tail -20',
    'npm test -- --grep "a|b"',
    "npm test -- --grep 'a;b'",
    'npm test || npm run test:retry'
  ];

  for (const command of allowedCases) {
    const res = evaluateMaskedExitGuard({ toolName: 'Bash', command });
    assert.equal(res, null, `Expected no BO-EXIT-01 finding for: ${command}`);
  }
});

test('BO-CMD-01 coaching message includes exit-code capture', () => {
  let state = {};
  let finding = null;
  for (let i = 0; i < 3; i += 1) {
    const res = evaluateRepeatedCommandFilter({
      command: `npm test | tail -${10 + i}`,
      priorState: state
    });
    state = { cmdRerunTracker: res.nextTracker };
    finding = res.finding;
  }
  assert.ok(finding);
  assert.equal(finding.detectorId, 'BO-CMD-01');
  assert.match(finding.reason, /echo "exit=\$\?"/);
});

test('PreToolUse emits BO-EXIT-01 advisory and updates lastVerification.masked in breaker state', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-exit01-'));
  try {
    const sessionId = 'sess-exit01';
    const hookOpts = { cwd: tmp, homeDir: tmp, sessionId, nowMs: 1_700_000_001_000 };

    const maskedRes = runPreToolUseHook(
      {
        tool_name: 'Bash',
        tool_input: { command: 'npm test | tail -20' },
        session_id: sessionId,
        cwd: tmp
      },
      hookOpts
    );
    assert.equal(maskedRes.exitCode, 0);
    assert.match(getAdvisoryText(maskedRes), /BO-EXIT-01/);

    const snapAfterMasked = readBreakerStateSnapshot(sessionId, { cwd: tmp, homeDir: tmp });
    assert.equal(snapAfterMasked?.lastVerification?.masked, true);
    assert.equal(snapAfterMasked?.lastVerification?.command, 'npm test | tail -20');

    const cleanRes = runPreToolUseHook(
      {
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        session_id: sessionId,
        cwd: tmp
      },
      { ...hookOpts, nowMs: 1_700_000_005_000 }
    );
    assert.equal(cleanRes.exitCode, 0);
    assert.doesNotMatch(getAdvisoryText(cleanRes), /BO-EXIT-01/);

    const snapAfterClean = readBreakerStateSnapshot(sessionId, { cwd: tmp, homeDir: tmp });
    assert.equal(snapAfterClean?.lastVerification?.masked, false);
    assert.equal(snapAfterClean?.lastVerification?.command, 'npm test');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
