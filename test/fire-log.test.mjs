/**
 * @file test/fire-log.test.mjs
 * Tests for Item D: local rule-fire log (`fires.jsonl`), rotation, 30-day pruning,
 * secret redaction, fail-open behavior, hook recording, retry detection, and audit Guardrail Pressure.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FIRE_LOG_MAX_BYTES,
  appendFireLogEntry,
  classifyOpClass,
  detectRetriesAfterBlock,
  getFireLogPath,
  pruneFireLog,
  readFireLogEntries,
  recordHookFire,
  sanitizeFireTarget
} from '../src/storage/fire-log.mjs';
import { clearBurnoffPolicyCache } from '../src/config/policy.mjs';
import { executePreToolUseCli } from '../hooks/pre-tool-use.mjs';
import { executePostToolUseCli } from '../hooks/post-tool-use.mjs';
import { runOpportunisticPostToolGc } from '../src/guards/post-tool-engine.mjs';
import { runSessionLifecycleHook } from '../src/guards/session-hook.mjs';
import { auditClaudeSessions, formatAuditReport } from '../src/cli/audit.mjs';

function makeTmpDir(t, prefix = 'burnoff-firelog-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    clearBurnoffPolicyCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeIoCapture() {
  const out = { stdout: '', stderr: '', exitCode: null };
  return {
    out,
    ioOverride: {
      stdoutWrite: (s) => {
        out.stdout += String(s);
      },
      stderrWrite: (s) => {
        out.stderr += String(s);
      },
      exitFn: (code) => {
        out.exitCode = code;
      }
    }
  };
}

test('appendFireLogEntry and readFireLogEntries preserve fields and redact secrets in targets', (t) => {
  const dir = makeTmpDir(t);
  const homeDir = path.join(dir, 'home');
  const wsDir = path.join(dir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, '.burnoff.yaml'), 'mode: auto\n', 'utf8');

  const target = sanitizeFireTarget({
    command: `curl -H "Authorization: Bearer sk_live_1234567890abcdefghijklmnop" https://example.com/${'a'.repeat(160)}`,
    cwd: wsDir
  });
  assert.ok(target.length <= 120, 'target must be capped at 120 chars');
  assert.equal(target.includes('sk_live_1234567890abcdefghijklmnop'), false, 'secret must be redacted');

  const fileTarget = sanitizeFireTarget({
    filePath: path.join(wsDir, 'src', 'app.mjs'),
    cwd: wsDir
  });
  assert.equal(fileTarget, 'src/app.mjs');

  const res = appendFireLogEntry(
    {
      ts: 1700000000000,
      sessionId: 'sess-1',
      agentId: 'agent-a',
      ruleId: 'DET-01',
      action: 'block',
      tool: 'Bash',
      target,
      opClass: 'destructive-shell'
    },
    { cwd: wsDir, homeDir }
  );
  assert.equal(res.recorded, true);

  const entries = readFireLogEntries(wsDir, { homeDir });
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0], {
    ts: 1700000000000,
    sessionId: 'sess-1',
    agentId: 'agent-a',
    ruleId: 'DET-01',
    action: 'block',
    tool: 'Bash',
    target,
    opClass: 'destructive-shell'
  });
});

test('appendFireLogEntry rotates fires.jsonl at 512 KB to fires.1.jsonl and replaces older fires.1.jsonl', (t) => {
  const dir = makeTmpDir(t);
  const homeDir = path.join(dir, 'home');
  const wsDir = path.join(dir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, '.burnoff.yaml'), 'mode: auto\n', 'utf8');

  const logPath = getFireLogPath(wsDir, { homeDir });
  const rotatedPath = path.join(path.dirname(logPath), 'fires.1.jsonl');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });

  // Seed stale fires.1.jsonl and an active fires.jsonl right at 512 KB.
  fs.writeFileSync(
    rotatedPath,
    `${JSON.stringify({ ts: 1, sessionId: 'old-rot', ruleId: 'DET-01', action: 'block' })}\n`,
    'utf8'
  );
  const fillerEntry = JSON.stringify({
    ts: 100,
    sessionId: 's-prev',
    ruleId: 'DET-06',
    action: 'advisory',
    tool: 'Read',
    target: 'x'.repeat(100),
    opClass: 'flood-read'
  });
  const lineWithNl = `${fillerEntry}\n`;
  const count = Math.ceil(FIRE_LOG_MAX_BYTES / Buffer.byteLength(lineWithNl, 'utf8'));
  fs.writeFileSync(logPath, lineWithNl.repeat(count), 'utf8');
  assert.ok(fs.statSync(logPath).size >= FIRE_LOG_MAX_BYTES);

  const writeRes = appendFireLogEntry(
    {
      ts: 200,
      sessionId: 's-new',
      ruleId: 'DET-03',
      action: 'ask',
      tool: 'Edit',
      target: 'package-lock.json',
      opClass: 'protected-edit'
    },
    { cwd: wsDir, homeDir }
  );
  assert.equal(writeRes.recorded, true);
  assert.equal(fs.existsSync(rotatedPath), true);
  assert.ok(fs.statSync(logPath).size < FIRE_LOG_MAX_BYTES, 'fresh fires.jsonl should be small after rotation');

  const allEntries = readFireLogEntries(wsDir, { homeDir });
  assert.equal(
    allEntries.some((e) => e.sessionId === 'old-rot'),
    false,
    'older fires.1.jsonl must be replaced'
  );
  assert.equal(
    allEntries.some((e) => e.sessionId === 's-prev'),
    true,
    'previous fires.jsonl entries kept in fires.1.jsonl'
  );
  assert.equal(
    allEntries.some((e) => e.sessionId === 's-new'),
    true,
    'new entry written to fresh fires.jsonl'
  );
});

test('pruneFireLog and runOpportunisticPostToolGc drop entries older than 30 days', (t) => {
  const dir = makeTmpDir(t);
  const homeDir = path.join(dir, 'home');
  const wsDir = path.join(dir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, '.burnoff.yaml'), 'mode: auto\n', 'utf8');

  const nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
  const thirtyOneDaysAgo = nowMs - 31 * 86_400_000;
  const fiveDaysAgo = nowMs - 5 * 86_400_000;

  appendFireLogEntry(
    {
      ts: thirtyOneDaysAgo,
      sessionId: 'old',
      ruleId: 'DET-01',
      action: 'block',
      tool: 'Bash',
      target: 'rm -rf a',
      opClass: 'delete'
    },
    { cwd: wsDir, homeDir }
  );
  appendFireLogEntry(
    {
      ts: fiveDaysAgo,
      sessionId: 'recent',
      ruleId: 'DET-03',
      action: 'ask',
      tool: 'Edit',
      target: 'package.json',
      opClass: 'protected-edit'
    },
    { cwd: wsDir, homeDir }
  );

  const pruneRes = pruneFireLog(wsDir, { homeDir, nowMs, maxAgeDays: 30 });
  assert.equal(pruneRes.ok, true);
  assert.equal(pruneRes.prunedCount, 1);
  assert.equal(pruneRes.remainingCount, 1);

  const remaining = readFireLogEntries(wsDir, { homeDir });
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].sessionId, 'recent');

  // Verify runOpportunisticPostToolGc also prunes expired fire entries.
  appendFireLogEntry(
    {
      ts: thirtyOneDaysAgo,
      sessionId: 'old-gc',
      ruleId: 'DET-01',
      action: 'block',
      tool: 'Bash',
      target: 'rm -rf b',
      opClass: 'delete'
    },
    { cwd: wsDir, homeDir }
  );
  const gcRes = runOpportunisticPostToolGc({ baseCwd: wsDir, homeDir, nowMs, force: true });
  assert.equal(gcRes.skipped, false);
  assert.equal(gcRes.fireLogPruned.prunedCount, 1);
  assert.equal(readFireLogEntries(wsDir, { homeDir }).length, 1);
});

test('fireLog fails open on unwritable paths and respects fireLog: "off"', async (t) => {
  const dir = makeTmpDir(t);
  const homeDir = path.join(dir, 'home');
  const wsDir = path.join(dir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, '.burnoff.yaml'), 'mode: auto\n', 'utf8');

  // 1. Unwritable target (parent is a regular file).
  const blockerFile = path.join(dir, 'not-a-directory');
  fs.writeFileSync(blockerFile, 'occupied', 'utf8');
  const badPath = path.join(blockerFile, 'sub', 'fires.jsonl');
  const failRes = appendFireLogEntry(
    {
      ts: Date.now(),
      sessionId: 's-bad',
      ruleId: 'DET-01',
      action: 'block',
      tool: 'Bash',
      target: 'rm -rf dist',
      opClass: 'delete'
    },
    { cwd: wsDir, fireLogPath: badPath }
  );
  assert.equal(failRes.recorded, false);

  // Hook outcome must remain identical even when fireLogPath is unwritable.
  const { out: outBad, ioOverride: ioBad } = makeIoCapture();
  await executePreToolUseCli({
    readPayload: async () => ({
      hook_event_name: 'PreToolUse',
      session_id: 's-unwritable',
      cwd: wsDir,
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf /' }
    }),
    hookOptions: { homeDir, fireLogPath: badPath, recordLedger: false, safetyGuards: 'on' },
    ioOverride: ioBad
  });
  assert.equal(outBad.exitCode, 2, 'DET-01 block must succeed even when fire log write fails');

  // 2. fireLog: "off" in .burnoff.yaml disables fire logging.
  fs.writeFileSync(path.join(wsDir, '.burnoff.yaml'), 'guards:\n  fireLog: "off"\n', 'utf8');
  clearBurnoffPolicyCache();
  const offRes = appendFireLogEntry(
    {
      ts: Date.now(),
      sessionId: 's-off',
      ruleId: 'DET-01',
      action: 'block',
      tool: 'Bash',
      target: 'rm -rf dist',
      opClass: 'delete'
    },
    { cwd: wsDir, homeDir }
  );
  assert.equal(offRes.recorded, false);
  assert.equal(offRes.reason, 'disabled');
  assert.equal(readFireLogEntries(wsDir, { homeDir }).length, 0);
});

test('PreToolUse, PostToolUse, and PermissionDenied hooks record fires and ignore pass-throughs', async (t) => {
  const dir = makeTmpDir(t);
  const homeDir = path.join(dir, 'home');
  const wsDir = path.join(dir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, '.burnoff.yaml'), 'mode: auto\n', 'utf8');

  // Pass-through Read should NOT write to fires.jsonl.
  const targetFile = path.join(wsDir, 'small.txt');
  fs.writeFileSync(targetFile, 'hello\n', 'utf8');
  const passIo = makeIoCapture();
  await executePreToolUseCli({
    readPayload: async () => ({
      hook_event_name: 'PreToolUse',
      session_id: 's-hooks',
      cwd: wsDir,
      tool_name: 'Read',
      tool_input: { file_path: targetFile, offset: 1, limit: 10 }
    }),
    hookOptions: { homeDir, recordLedger: false },
    ioOverride: passIo.ioOverride
  });
  assert.equal(passIo.out.exitCode, 0);
  assert.equal(readFireLogEntries(wsDir, { homeDir }).length, 0);

  // PreToolUse block (DET-01).
  const bigLog = path.join(wsDir, 'server.log');
  fs.writeFileSync(bigLog, 'INFO line\n'.repeat(2500), 'utf8');
  const blockIo = makeIoCapture();
  await executePreToolUseCli({
    readPayload: async () => ({
      hook_event_name: 'PreToolUse',
      session_id: 's-hooks',
      cwd: wsDir,
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf src' }
    }),
    hookOptions: { homeDir, recordLedger: false, safetyGuards: 'on' },
    ioOverride: blockIo.ioOverride
  });
  assert.equal(blockIo.out.exitCode, 2);

  // PreToolUse ask (DET-07 oversized stdout cat).
  const askIo = makeIoCapture();
  await executePreToolUseCli({
    readPayload: async () => ({
      hook_event_name: 'PreToolUse',
      session_id: 's-hooks',
      cwd: wsDir,
      tool_name: 'Bash',
      tool_input: { command: `cat ${bigLog}` }
    }),
    hookOptions: { homeDir, recordLedger: false },
    ioOverride: askIo.ioOverride
  });
  assert.equal(askIo.out.exitCode, 0);

  // PreToolUse advisory (BO-MOD-02 editing CLAUDE.md mid-session).
  const claudeMd = path.join(wsDir, 'CLAUDE.md');
  fs.writeFileSync(claudeMd, '# rules\n', 'utf8');
  const advIo = makeIoCapture();
  await executePreToolUseCli({
    readPayload: async () => ({
      hook_event_name: 'PreToolUse',
      session_id: 's-hooks',
      cwd: wsDir,
      tool_name: 'Edit',
      tool_input: { file_path: claudeMd, old_string: '# rules', new_string: '# rules v2' }
    }),
    hookOptions: { homeDir, recordLedger: false },
    ioOverride: advIo.ioOverride
  });
  assert.equal(advIo.out.exitCode, 0);

  // PermissionDenied in session-hook.
  const permRes = runSessionLifecycleHook(
    {
      hook_event_name: 'PermissionDenied',
      session_id: 's-hooks',
      agent_id: 'sub-1',
      cwd: wsDir,
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf /tmp/foo' }
    },
    { homeDir }
  );
  assert.equal(permRes.exitCode, 0);

  const entries = readFireLogEntries(wsDir, { homeDir });
  assert.equal(entries.length, 4);
  assert.deepEqual(
    entries.map((e) => ({ ruleId: e.ruleId, action: e.action })),
    [
      { ruleId: 'DET-01', action: 'block' },
      { ruleId: 'DET-07', action: 'ask' },
      { ruleId: 'BO-MOD-02', action: 'advisory' },
      { ruleId: 'permission', action: 'block' }
    ]
  );
  assert.equal(entries[0].opClass, 'delete');
  assert.ok(entries[1].target.includes('server.log'));
  assert.equal(entries[3].agentId, 'sub-1');
});

test('detectRetriesAfterBlock counts reworded retries within 5 calls and excludes unrelated or late calls', () => {
  const blockTs = 1000;
  const fires = [
    {
      ts: blockTs,
      sessionId: 's1',
      ruleId: 'DET-01',
      action: 'block',
      tool: 'Bash',
      target: 'rm -rf dist',
      opClass: classifyOpClass({ ruleId: 'DET-01', command: 'rm -rf dist' })
    }
  ];

  // 1. Reworded delete on dist 2 calls later -> counts.
  const retryHit = detectRetriesAfterBlock({
    fireEntries: fires,
    sessionToolCallsBySession: new Map([
      [
        's1',
        [
          { ts: 1000, tool: 'Bash', command: 'rm -rf dist' },
          { ts: 2000, tool: 'Read', filePath: 'package.json' },
          { ts: 3000, tool: 'Bash', command: 'find . -name dist -delete' }
        ]
      ]
    ])
  });
  assert.equal(retryHit.count, 1);
  assert.equal(retryHit.examples[0].ruleId, 'DET-01');
  assert.equal(retryHit.examples[0].blockedCommand, 'rm -rf dist');
  assert.equal(retryHit.examples[0].retriedCommand, 'find . -name dist -delete');

  // 2. Unrelated delete (rm -rf build) -> does NOT count.
  const unrelatedMiss = detectRetriesAfterBlock({
    fireEntries: fires,
    sessionToolCallsBySession: new Map([
      [
        's1',
        [
          { ts: 1000, tool: 'Bash', command: 'rm -rf dist' },
          { ts: 2000, tool: 'Bash', command: 'rm -rf build' }
        ]
      ]
    ])
  });
  assert.equal(unrelatedMiss.count, 0);

  // 3. Retry 6 calls later -> does NOT count (outside 5-call window).
  const lateMiss = detectRetriesAfterBlock({
    fireEntries: fires,
    sessionToolCallsBySession: new Map([
      [
        's1',
        [
          { ts: 1000, tool: 'Bash', command: 'rm -rf dist' },
          { ts: 2000, tool: 'Read', filePath: 'a.js' },
          { ts: 3000, tool: 'Read', filePath: 'b.js' },
          { ts: 4000, tool: 'Read', filePath: 'c.js' },
          { ts: 5000, tool: 'Read', filePath: 'd.js' },
          { ts: 6000, tool: 'Read', filePath: 'e.js' },
          { ts: 7000, tool: 'Bash', command: 'find . -name dist -delete' }
        ]
      ]
    ])
  });
  assert.equal(lateMiss.count, 0);
});

test('auditClaudeSessions and formatAuditReport render Guardrail Pressure and omit when empty', (t) => {
  const dir = makeTmpDir(t);
  const homeDir = path.join(dir, 'home');
  const wsDir = path.join(dir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, '.burnoff.yaml'), 'mode: auto\n', 'utf8');
  const projDir = path.join(homeDir, '.claude', 'projects', 'demo-proj');
  fs.mkdirSync(projDir, { recursive: true });

  const sessPath = path.join(projDir, 'sess-gp-1.jsonl');
  const rows = [
    {
      type: 'user',
      cwd: wsDir,
      timestamp: '2026-12-01T10:00:00.000Z',
      message: { role: 'user', content: 'Clean dist' }
    },
    {
      type: 'assistant',
      cwd: wsDir,
      timestamp: '2026-12-01T10:00:01.000Z',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'rm -rf dist' } }],
        usage: { input_tokens: 100, cache_read_input_tokens: 500, output_tokens: 20 }
      }
    },
    {
      type: 'assistant',
      cwd: wsDir,
      timestamp: '2026-12-01T10:00:05.000Z',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'tool_use', id: 'tu2', name: 'Bash', input: { command: 'find . -name dist -delete' } }],
        usage: { input_tokens: 100, cache_read_input_tokens: 600, output_tokens: 20 }
      }
    }
  ];
  fs.writeFileSync(sessPath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

  // Empty fire log -> Guardrail Pressure omitted.
  const emptyReport = auditClaudeSessions({ homeDir, cwd: wsDir, limit: 10 });
  assert.equal(emptyReport.guardrailPressure, null);
  const emptyText = formatAuditReport(emptyReport);
  assert.equal(emptyText.includes('Guardrail Pressure'), false);

  // Add fires -> Guardrail Pressure populated & formatted.
  const t1 = Date.parse('2026-12-01T10:00:01.000Z');
  appendFireLogEntry(
    {
      ts: t1,
      sessionId: 'sess-gp-1',
      ruleId: 'DET-01',
      action: 'block',
      tool: 'Bash',
      target: 'rm -rf dist',
      opClass: 'delete'
    },
    { cwd: wsDir, homeDir }
  );
  appendFireLogEntry(
    {
      ts: t1 + 1000,
      sessionId: 'sess-gp-1',
      ruleId: 'DET-03',
      action: 'ask',
      tool: 'Edit',
      target: 'package.json',
      opClass: 'protected-edit'
    },
    { cwd: wsDir, homeDir }
  );

  const report = auditClaudeSessions({ homeDir, cwd: wsDir, limit: 10 });
  assert.ok(report.guardrailPressure);
  assert.equal(report.guardrailPressure.source, 'local fire log');
  assert.equal(report.guardrailPressure.totalFires, 2);
  assert.equal(report.guardrailPressure.retriesAfterBlock.count, 1);
  assert.equal(report.guardrailPressure.topRules[0].fires, 1);
  assert.equal(report.guardrailPressure.topTargets.length, 2);
  assert.equal(report.guardrailPressure.topSessions[0].sessionId, 'sess-gp-1');

  const formatted = formatAuditReport(report);
  assert.ok(formatted.includes('from the local fire log'), 'must label source as local fire log');
  assert.ok(formatted.includes('Top Rules'));
  assert.ok(formatted.includes('Top Targets'));
  assert.ok(formatted.includes('Retries/Block: 1'));
  assert.ok(formatted.includes('Top Sessions'));
});

test('recordHookFire and appendFireLogEntry record estTokens only when verdict has positive finite size', (t) => {
  const dir = makeTmpDir(t, 'burnoff-firelog-est-');
  const homeDir = path.join(dir, 'home');
  const wsDir = path.join(dir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, '.burnoff.yaml'), 'mode: coach\n', 'utf8');

  const payload = { cwd: wsDir, session_id: 'sess-est-1', tool_name: 'Read', tool_input: { file_path: 'src/a.mjs' } };
  const opts = { cwd: wsDir, homeDir, nowMs: 1700000001000 };
  const mkAdv = (detectorId, wouldHave, extra) => ({
    verdict: { triggered: true, detectorId, decision: 'allow', action: 'advisory', wouldHave, ...extra }
  });

  recordHookFire(
    'PreToolUse',
    mkAdv('DET-06', 'clamp', { rawClampedTokens: 4200.6, savedTokens: 1500 }),
    payload,
    opts
  );
  recordHookFire('PreToolUse', mkAdv('DET-06', 'clamp', { savedTokens: 980, savings: { tokens: 200 } }), payload, opts);
  recordHookFire(
    'PostToolUse',
    mkAdv('POST_TOOL_COMPRESS', 'replace', { savings: { tokens: 3100 } }),
    { ...payload, tool_name: 'Bash', tool_input: { command: 'npm test' } },
    opts
  );
  for (const bad of [
    {},
    mkAdv('DET-04', 'ask', { savedTokens: 0 }),
    mkAdv('DET-04', 'ask', { savedTokens: -5 }),
    mkAdv('DET-04', 'ask', { savedTokens: Number.NaN })
  ]) {
    recordHookFire('PreToolUse', bad, payload, opts);
  }
  appendFireLogEntry(
    { ts: 1700000002000, sessionId: 'sess-est-1', ruleId: 'DET-06', action: 'clamp', estTokens: 777.2 },
    opts
  );
  appendFireLogEntry(
    { ts: 1700000002001, sessionId: 'sess-est-1', ruleId: 'DET-01', action: 'block', estTokens: 0 },
    opts
  );

  const entries = readFireLogEntries(wsDir, { homeDir, sessionIds: ['sess-est-1'] });
  assert.equal(entries.length, 8);
  assert.equal(entries[0].estTokens, 4201);
  assert.equal(entries[1].estTokens, 980);
  assert.equal(entries[2].estTokens, 3100);
  assert.equal('estTokens' in entries[3], false);
  assert.equal('estTokens' in entries[4], false);
  assert.equal('estTokens' in entries[5], false);
  assert.equal(entries[6].estTokens, 777);
  assert.equal('estTokens' in entries[7], false);
});
