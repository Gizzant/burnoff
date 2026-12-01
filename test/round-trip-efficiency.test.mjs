/**
 * @file test/round-trip-efficiency.test.mjs
 * Regression tests for BO-CMD-01, BO-POL-01, BO-TTL-05, and `burnoff audit` round-trip summary.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  splitPipelineStagesQuoteAware,
  normalizeBaseShellCommand,
  isBashWorkspaceEditCommand,
  evaluateRepeatedCommandFilter,
  parseSleepPollCommand,
  evaluateSleepAndPoll
} from '../src/guards/round-trip-detectors.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { runPostToolUseHook } from '../src/guards/post-tool-engine.mjs';
import { auditClaudeSessions, formatAuditReport } from '../src/cli/audit.mjs';
import { getDatabaseSyncClass } from '../src/storage/sqlite-client.mjs';

function makeTmpDir(prefix = 'burnoff-rt-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function getAdvisoryText(res) {
  if (res?.stdout) {
    try {
      const parsed = JSON.parse(res.stdout);
      if (parsed?.hookSpecificOutput?.additionalContext) {
        return String(parsed.hookSpecificOutput.additionalContext);
      }
    } catch {
      // fall through
    }
  }
  return String(
    res?.verdict?.additionalContext || res?.verdict?.reason || res?.hookSpecificOutput?.additionalContext || ''
  );
}

// ============================================================================
// 1. BO-CMD-01: Repeated Heavy-Command Re-Filtering
// ============================================================================

test('BO-CMD-01 normalizes quote-aware pipelines, ||, $(...), leading cd/env, and 2>&1', () => {
  assert.deepEqual(splitPipelineStagesQuoteAware('npm test | rg "a|b" || echo failed | tail -20'), [
    'npm test',
    'rg "a|b" || echo failed',
    'tail -20'
  ]);

  const subshell = splitPipelineStagesQuoteAware('echo "$(cat a.txt | grep x)" | head -5');
  assert.deepEqual(subshell, ['echo "$(cat a.txt | grep x)"', 'head -5']);

  const a = normalizeBaseShellCommand('cd packages/app && NODE_ENV=test npm test 2>&1 | grep FAIL');
  const b = normalizeBaseShellCommand('npm test | tail -n 30');
  const c = normalizeBaseShellCommand('FOO="1 2" npm test | rg "err|warn"');
  assert.equal(a.baseCommand, 'npm test');
  assert.equal(b.baseCommand, 'npm test');
  assert.equal(c.baseCommand, 'npm test');
  assert.equal(a.isHeavyVerification, true);
});

test('BO-CMD-01 ignores cheap inspection commands and static log reads', () => {
  const gitLog = normalizeBaseShellCommand('git log -n 20 | grep feat');
  assert.equal(gitLog.isHeavyVerification, false);
  const catLog = normalizeBaseShellCommand('cat /tmp/build.log | grep ERROR');
  assert.equal(catLog.isStaticFileRead, true);
  assert.equal(catLog.isHeavyVerification, false);

  let state = {};
  for (const cmd of ['git log | grep a', 'git log | grep b', 'git log | grep c']) {
    const res = evaluateRepeatedCommandFilter({ command: cmd, priorState: state });
    assert.equal(res.finding, null);
    state = { cmdRerunTracker: res.nextTracker };
  }

  for (const cmd of ['cat /tmp/build.log | grep a', 'cat /tmp/build.log | grep b', 'cat /tmp/build.log | grep c']) {
    const res = evaluateRepeatedCommandFilter({
      command: cmd,
      priorState: { ...state, archivedCommandKeys: { 'cat /tmp/build.log': 'turn-1' } }
    });
    assert.equal(res.finding, null);
  }
});

test('BO-CMD-01 Bash edit detection resets on sed -i but NOT on > build.log 2>&1 or > /dev/null', () => {
  assert.equal(isBashWorkspaceEditCommand('npm test > build.log 2>&1'), false);
  assert.equal(isBashWorkspaceEditCommand('npm test > /tmp/out.txt 2>&1'), false);
  assert.equal(isBashWorkspaceEditCommand('npm test > /dev/null'), false);
  assert.equal(isBashWorkspaceEditCommand('sed -i "s/a/b/" src/app.js'), true);
  assert.equal(isBashWorkspaceEditCommand('echo "fixed" >> src/app.js'), true);
});

test('BO-CMD-01 trips at 3 re-filtered runs in PreToolUse, ignores > build.log, and resets on Edit or sed -i', () => {
  const tmp = makeTmpDir('burnoff-cmd01-');
  try {
    const hookOpts = { cwd: tmp, homeDir: tmp, sessionId: 'sess-cmd01' };

    const r1 = runPreToolUseHook(
      { tool_name: 'Bash', tool_input: { command: 'npm test | grep Alpha' }, session_id: 'sess-cmd01', cwd: tmp },
      hookOpts
    );
    assert.doesNotMatch(getAdvisoryText(r1), /BO-CMD-01/);

    // Log redirection does not reset the rerun counter
    const rLog = runPreToolUseHook(
      {
        tool_name: 'Bash',
        tool_input: { command: 'echo "checkpoint" > build.log 2>&1' },
        session_id: 'sess-cmd01',
        cwd: tmp
      },
      hookOpts
    );
    assert.doesNotMatch(getAdvisoryText(rLog), /BO-CMD-01/);

    const r2 = runPreToolUseHook(
      { tool_name: 'Bash', tool_input: { command: 'npm test | grep Beta' }, session_id: 'sess-cmd01', cwd: tmp },
      hookOpts
    );
    assert.doesNotMatch(getAdvisoryText(r2), /BO-CMD-01/);

    const r3 = runPreToolUseHook(
      { tool_name: 'Bash', tool_input: { command: 'cd . && npm test | tail -20' }, session_id: 'sess-cmd01', cwd: tmp },
      hookOpts
    );
    assert.match(getAdvisoryText(r3), /BO-CMD-01/);
    assert.match(getAdvisoryText(r3), /ran 3 times with no workspace edits/i);

    // Edit tool resets the counter
    runPreToolUseHook(
      {
        tool_name: 'Edit',
        tool_input: { file_path: path.join(tmp, 'a.js'), old_string: 'a', new_string: 'b' },
        session_id: 'sess-cmd01',
        cwd: tmp
      },
      hookOpts
    );

    const r4 = runPreToolUseHook(
      { tool_name: 'Bash', tool_input: { command: 'npm test | grep Alpha' }, session_id: 'sess-cmd01', cwd: tmp },
      hookOpts
    );
    assert.doesNotMatch(getAdvisoryText(r4), /BO-CMD-01/);

    // Bash sed -i also resets the counter
    runPreToolUseHook(
      { tool_name: 'Bash', tool_input: { command: 'npm test | grep Beta' }, session_id: 'sess-cmd01', cwd: tmp },
      hookOpts
    );
    runPreToolUseHook(
      { tool_name: 'Bash', tool_input: { command: 'sed -i "s/x/y/" a.js' }, session_id: 'sess-cmd01', cwd: tmp },
      hookOpts
    );
    const r5 = runPreToolUseHook(
      { tool_name: 'Bash', tool_input: { command: 'npm test | grep Gamma' }, session_id: 'sess-cmd01', cwd: tmp },
      hookOpts
    );
    assert.doesNotMatch(getAdvisoryText(r5), /BO-CMD-01/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BO-CMD-01 catches previously archived non-verification commands and points to burnoff search', (t) => {
  if (!getDatabaseSyncClass()) {
    t.skip('requires node:sqlite (Node >= 22.13)');
    return;
  }
  const tmp = makeTmpDir('burnoff-cmd01-arch-');
  try {
    const dbPath = path.join(tmp, 'tool_logs.db');
    const hugeLines = Array.from(
      { length: 220 },
      (_, i) => `2026-11-30 line=${i} worker processing payload=${'x'.repeat(30)}`
    ).join('\n');
    const postRes = runPostToolUseHook(
      {
        tool_name: 'Bash',
        tool_use_id: 'tu-arch-123',
        tool_input: { command: 'gh run view 12345 --log' },
        tool_response: { stdout: hugeLines, stderr: '', exit_code: 0 },
        session_id: 'sess-arch',
        cwd: tmp
      },
      { cwd: tmp, homeDir: tmp, dbPath, minBytes: 1024, minTokensSaved: 100 }
    );
    assert.equal(postRes.exitCode, 0);

    const hookOpts = { cwd: tmp, homeDir: tmp, sessionId: 'sess-arch' };
    runPreToolUseHook(
      {
        tool_name: 'Bash',
        tool_input: { command: 'gh run view 12345 --log | grep worker' },
        session_id: 'sess-arch',
        cwd: tmp
      },
      hookOpts
    );
    runPreToolUseHook(
      {
        tool_name: 'Bash',
        tool_input: { command: 'gh run view 12345 --log | tail -10' },
        session_id: 'sess-arch',
        cwd: tmp
      },
      hookOpts
    );
    const r3 = runPreToolUseHook(
      {
        tool_name: 'Bash',
        tool_input: { command: 'gh run view 12345 --log | head -5' },
        session_id: 'sess-arch',
        cwd: tmp
      },
      hookOpts
    );
    const msg = getAdvisoryText(r3);
    assert.match(msg, /BO-CMD-01/);
    assert.match(msg, /npx burnoff search tu-arch-123/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. BO-POL-01 & BO-TTL-05: Sleep-and-Check Loops & Cache-Expiry Sleeps
// ============================================================================

test('parseSleepPollCommand detects POSIX and Windows/PowerShell sleeps while ignoring GNU timeout wrappers', () => {
  assert.deepEqual(parseSleepPollCommand('sleep 30 && curl localhost/health'), {
    hasSleep: true,
    maxSleepSeconds: 30,
    isLoopInCommand: false
  });
  assert.deepEqual(parseSleepPollCommand('Start-Sleep -Seconds 45; Get-Process'), {
    hasSleep: true,
    maxSleepSeconds: 45,
    isLoopInCommand: false
  });
  assert.deepEqual(parseSleepPollCommand('powershell -c "Start-Sleep 20"'), {
    hasSleep: true,
    maxSleepSeconds: 20,
    isLoopInCommand: false
  });
  assert.deepEqual(parseSleepPollCommand('timeout /t 15 /nobreak'), {
    hasSleep: true,
    maxSleepSeconds: 15,
    isLoopInCommand: false
  });
  assert.deepEqual(parseSleepPollCommand('ping -n 31 127.0.0.1 > NUL'), {
    hasSleep: true,
    maxSleepSeconds: 30,
    isLoopInCommand: false
  });
  assert.deepEqual(parseSleepPollCommand('while ! test -f done; do sleep 5; done'), {
    hasSleep: true,
    maxSleepSeconds: 5,
    isLoopInCommand: true
  });
  assert.equal(parseSleepPollCommand('timeout 180 npm test').hasSleep, false);
});

test('BO-POL-01 fires at 3 poll loops and BO-TTL-05 gates on active TTL tier', () => {
  const tmp = makeTmpDir('burnoff-pol01-');
  try {
    const hookOpts = { cwd: tmp, homeDir: tmp, sessionId: 'sess-pol01' };

    const p1 = runPreToolUseHook(
      { tool_name: 'Bash', tool_input: { command: 'sleep 20 && gh run view 1' }, session_id: 'sess-pol01', cwd: tmp },
      hookOpts
    );
    assert.doesNotMatch(getAdvisoryText(p1), /BO-POL-01|BO-TTL-05/);

    const p2 = runPreToolUseHook(
      {
        tool_name: 'PowerShell',
        tool_input: { command: 'Start-Sleep -Seconds 20; gh run view 1' },
        session_id: 'sess-pol01',
        cwd: tmp
      },
      hookOpts
    );
    assert.doesNotMatch(getAdvisoryText(p2), /BO-POL-01|BO-TTL-05/);

    const p3 = runPreToolUseHook(
      {
        tool_name: 'Bash',
        tool_input: { command: 'timeout /t 20 && gh run view 1' },
        session_id: 'sess-pol01',
        cwd: tmp
      },
      hookOpts
    );
    const msg3 = getAdvisoryText(p3);
    assert.match(msg3, /BO-POL-01/);
    assert.match(msg3, /re-sends the entire conversation context/i);
    assert.match(msg3, /run_in_background: true/i);

    // 5m TTL tier: sleep 300 triggers BO-TTL-05
    const ttl5m = evaluateSleepAndPoll({
      command: 'Start-Sleep -Seconds 300',
      effectiveTtlMs: 5 * 60 * 1000
    });
    assert.equal(
      ttl5m.findings.some((f) => f.detectorId === 'BO-TTL-05'),
      true
    );

    // 1h TTL tier: sleep 300 does NOT trigger BO-TTL-05, sleep 3600 DOES trigger BO-TTL-05
    const ttl1hShort = evaluateSleepAndPoll({
      command: 'sleep 300',
      effectiveTtlMs: 60 * 60 * 1000
    });
    assert.equal(
      ttl1hShort.findings.some((f) => f.detectorId === 'BO-TTL-05'),
      false
    );

    const ttl1hLong = evaluateSleepAndPoll({
      command: 'sleep 3600',
      effectiveTtlMs: 60 * 60 * 1000
    });
    assert.equal(
      ttl1hLong.findings.some((f) => f.detectorId === 'BO-TTL-05'),
      true
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. burnoff audit Round-Trip Summary
// ============================================================================

test('burnoff audit summarizes round trips, distinct edited files, intermediate narration turns, and 0-edit sessions', () => {
  const tmp = makeTmpDir('burnoff-audit-rt-');
  try {
    const claudeDir = path.join(tmp, '.claude', 'projects', 'proj-rt');
    fs.mkdirSync(claudeDir, { recursive: true });

    // Session A: 6 API calls, 2 distinct edited files (3 edit calls on 2 files),
    // 1 intermediate narration turn, 1 final answer turn (excluded from no-tool turns).
    const sessionA = path.join(claudeDir, 'sess-edited-a.jsonl');
    const rowsA = [
      { type: 'user', timestamp: '2026-11-30T10:00:00Z', message: { role: 'user', content: 'Fix CSS and test' } },
      {
        type: 'assistant',
        timestamp: '2026-11-30T10:00:02Z',
        message: {
          id: 'a1',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'Let me inspect the styles first.' }],
          usage: { input_tokens: 1000, cache_read_input_tokens: 90000, output_tokens: 40 }
        }
      },
      {
        type: 'assistant',
        timestamp: '2026-11-30T10:00:04Z',
        message: {
          id: 'a2',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'src/a.css' } }],
          usage: { input_tokens: 1000, cache_read_input_tokens: 91000, output_tokens: 50 }
        }
      },
      {
        type: 'assistant',
        timestamp: '2026-11-30T10:00:06Z',
        message: {
          id: 'a3',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: 'src/a.css' } }],
          usage: { input_tokens: 1000, cache_read_input_tokens: 92000, output_tokens: 60 }
        }
      },
      {
        type: 'assistant',
        timestamp: '2026-11-30T10:00:08Z',
        message: {
          id: 'a4',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'tool_use', id: 't3', name: 'Edit', input: { file_path: 'src/a.css' } }],
          usage: { input_tokens: 1000, cache_read_input_tokens: 93000, output_tokens: 60 }
        }
      },
      {
        type: 'assistant',
        timestamp: '2026-11-30T10:00:10Z',
        message: {
          id: 'a5',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'tool_use', id: 't4', name: 'Write', input: { file_path: 'src/b.css' } }],
          usage: { input_tokens: 1000, cache_read_input_tokens: 94000, output_tokens: 60 }
        }
      },
      {
        type: 'assistant',
        timestamp: '2026-11-30T10:00:12Z',
        message: {
          id: 'a6',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'Done updating both files.' }],
          usage: { input_tokens: 1000, cache_read_input_tokens: 95000, output_tokens: 40 }
        }
      }
    ];
    fs.writeFileSync(sessionA, rowsA.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    // Session B: 0-edit research session with higher total spend
    const sessionB = path.join(claudeDir, 'sess-readonly-b.jsonl');
    const rowsB = [
      { type: 'user', timestamp: '2026-11-30T11:00:00Z', message: { role: 'user', content: 'Explain architecture' } },
      {
        type: 'assistant',
        timestamp: '2026-11-30T11:00:03Z',
        message: {
          id: 'b1',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'tool_use', id: 'tb1', name: 'Read', input: { file_path: 'README.md' } }],
          usage: { input_tokens: 2000, cache_read_input_tokens: 180000, output_tokens: 100 }
        }
      },
      {
        type: 'assistant',
        timestamp: '2026-11-30T11:00:06Z',
        message: {
          id: 'b2',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'Here is how the architecture works.' }],
          usage: { input_tokens: 2000, cache_read_input_tokens: 185000, output_tokens: 200 }
        }
      }
    ];
    fs.writeFileSync(sessionB, rowsB.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const report = auditClaudeSessions({ homeDir: tmp, days: 30 });
    assert.equal(report.ok, true);

    const sA = report.sessions.find((s) => s.sessionId === 'sess-edited-a');
    const sB = report.sessions.find((s) => s.sessionId === 'sess-readonly-b');
    assert.ok(sA && sB);

    assert.equal(sA.apiCalls, 6);
    assert.equal(sA.toolCalls, 4);
    assert.equal(sA.editedFilesCount, 2);
    assert.equal(sA.callsPerEditedFile, 3);
    assert.equal(sA.intermediateNoToolTurns, 1);

    assert.equal(sB.apiCalls, 2);
    assert.equal(sB.editedFilesCount, 0);
    assert.equal(sB.callsPerEditedFile, null);
    assert.equal(sB.callsPerEditedFileLabel, 'n/a (no edits)');
    assert.equal(sB.intermediateNoToolTurns, 0);

    assert.equal(report.roundTripSummary.apiCalls, 8);
    assert.equal(report.roundTripSummary.editedFiles, 2);
    assert.equal(report.roundTripSummary.worstEditedSessions.length, 1);
    assert.equal(report.roundTripSummary.worstEditedSessions[0].sessionId, 'sess-edited-a');
    assert.equal(report.roundTripSummary.worstReadOnlySessions.length, 1);
    assert.equal(report.roundTripSummary.worstReadOnlySessions[0].sessionId, 'sess-readonly-b');

    const formatted = formatAuditReport(report);
    assert.match(formatted, /Round Trips\s*:/);
    assert.match(formatted, /n\/a \(no edits\)/);
    assert.match(formatted, /Bash edits may be undercounted/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
