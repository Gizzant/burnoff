import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isBurnoffHookCommand,
  scanClaudeTranscriptHooks,
  scanBurnoffHookTrace,
  mergeHookRunStats,
  scanAntigravityHookFailures,
  checkHookHealth,
  formatHookHealthLines
} from '../src/cli/hook-health.mjs';
import { initBurnoff } from '../src/cli/init.mjs';
import { runDoctor, formatDoctorReport } from '../src/cli/doctor.mjs';
import { hasNativeNodeSqlite } from '../src/config/paths.mjs';
import { getDatabaseSyncClass } from '../src/storage/sqlite-client.mjs';

test('scanClaudeTranscriptHooks counts Burnoff hook runs, durations, errors, and ignores unrelated hooks', () => {
  assert.equal(isBurnoffHookCommand('node "/repo/hooks/pre-tool-use.mjs"'), true);
  assert.equal(isBurnoffHookCommand('node .claude/burnoff-hook-shim.mjs post'), true);
  assert.equal(isBurnoffHookCommand('echo unrelated-hook'), false);

  const lines = [
    JSON.stringify({
      type: 'attachment',
      attachment: {
        type: 'hook_success',
        hookName: 'PreToolUse',
        command: 'node "/repo/hooks/pre-tool-use.mjs"',
        durationMs: 14,
        exitCode: 0
      }
    }),
    JSON.stringify({
      type: 'attachment',
      attachment: {
        type: 'hook_additional_context',
        hookName: 'PostToolUse',
        command: 'node "/repo/hooks/post-tool-use.mjs"'
      }
    }),
    JSON.stringify({
      type: 'attachment',
      attachment: {
        type: 'hook_success',
        hookName: 'PostToolUseFailure',
        command: 'node "/repo/.claude/burnoff-hook-shim.mjs" post',
        durationMs: 22,
        exitCode: 0
      }
    }),
    JSON.stringify({
      type: 'attachment',
      attachment: {
        type: 'hook_error',
        hookName: 'PostToolUse',
        command: 'node "/repo/hooks/post-tool-use.mjs"',
        stderr: 'SyntaxError in malformed hook wrapper',
        exitCode: 1
      }
    }),
    JSON.stringify({
      type: 'attachment',
      attachment: {
        type: 'hook_error',
        hookName: 'PreToolUse',
        command: 'echo external-user-hook',
        exitCode: 1
      }
    })
  ];

  const stats = scanClaudeTranscriptHooks(lines);
  assert.equal(stats.runs, 3);
  assert.equal(stats.errors, 1);
  assert.deepEqual(stats.byEvent, { PreToolUse: 1, PostToolUseFailure: 1, PostToolUse: 1 });
  assert.deepEqual(stats.durationsMs, [14, 22]);
  assert.equal(stats.errorSamples.length, 1);
  assert.match(stats.errorSamples[0], /PostToolUse: SyntaxError in malformed hook wrapper/);
});

test('scanBurnoffHookTrace and mergeHookRunStats deduplicate overlapping events cleanly', () => {
  const trace = scanBurnoffHookTrace([
    JSON.stringify({ event: 'PreToolUse', outcome: 'pass_through', exitCode: 0 }),
    JSON.stringify({ event: 'PreToolUse', outcome: 'stdout_json', exitCode: 0 }),
    JSON.stringify({ event: 'PostToolUse', outcome: 'error', exitCode: 1, error: 'trace fault' })
  ]);
  assert.equal(trace.runs, 3);
  assert.equal(trace.passThroughs, 1);
  assert.equal(trace.active, 1);
  assert.equal(trace.errors, 1);

  const merged = mergeHookRunStats(
    { runs: 1, errors: 0, byEvent: { PreToolUse: 1 }, errorSamples: [] },
    trace
  );
  assert.equal(merged.runs, 3);
  assert.equal(merged.errors, 1);
  assert.equal(merged.byEvent.PreToolUse, 2);
  assert.equal(merged.byEvent.PostToolUse, 1);
});

test('checkHookHealth flags PostToolUseFailure missing warning vs present OK, and surfaces errors in doctor', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-hook-health-'));
  const wsDir = path.join(tmpDir, 'ws');
  const homeMissingFail = path.join(tmpDir, 'home-missing-fail');
  const homeWithFail = path.join(tmpDir, 'home-with-fail');
  const homeClean = path.join(tmpDir, 'home-clean');

  try {
    fs.mkdirSync(wsDir, { recursive: true });
    initBurnoff({ cwd: wsDir, client: 'claude' });

    // 1. Empty machine -> NO_DATA (must keep doctor status OK)
    fs.mkdirSync(homeClean, { recursive: true });
    const cleanDoc = await runDoctor({
      cwd: wsDir,
      homeDir: homeClean,
      skipDaemonCheck: true
    });
    assert.equal(cleanDoc.hookHealth.claudeCode.status, 'NO_DATA');
    assert.equal(cleanDoc.hookHealth.antigravity.status, 'NO_DATA');
    assert.equal(cleanDoc.hookHealth.claudeCode.postToolFailureWarning, false);
    assert.equal(cleanDoc.status, hasNativeNodeSqlite(process.versions.node) ? 'OK' : 'WARN');

    // 2. Runs exist WITHOUT PostToolUseFailure -> postToolFailureWarning = true, error sample surfaced -> WARN
    const projMissingDir = path.join(homeMissingFail, '.claude', 'projects', 'demo');
    fs.mkdirSync(projMissingDir, { recursive: true });
    fs.writeFileSync(
      path.join(projMissingDir, 'sess-1.jsonl'),
      [
        JSON.stringify({
          type: 'attachment',
          attachment: {
            type: 'hook_success',
            hookName: 'PreToolUse',
            command: 'node "/repo/hooks/pre-tool-use.mjs"',
            durationMs: 11,
            exitCode: 0
          }
        }),
        JSON.stringify({
          type: 'attachment',
          attachment: {
            type: 'hook_error',
            hookName: 'PostToolUse',
            command: 'node "/repo/hooks/post-tool-use.mjs"',
            stderr: 'boom post error',
            exitCode: 1
          }
        })
      ].join('\n') + '\n',
      'utf8'
    );

    const warnDoc = await runDoctor({
      cwd: wsDir,
      homeDir: homeMissingFail,
      skipDaemonCheck: true
    });
    assert.equal(warnDoc.hookHealth.claudeCode.runs, 2);
    assert.equal(warnDoc.hookHealth.claudeCode.errors, 1);
    assert.equal(warnDoc.hookHealth.claudeCode.postToolFailureSeen, false);
    assert.equal(warnDoc.hookHealth.claudeCode.postToolFailureWarning, true);
    assert.equal(warnDoc.status, 'WARN');

    const warnText = formatDoctorReport(warnDoc);
    assert.match(warnText, /Hook Audit CC\s*: \[WARN\] 2 hook run\(s\).*1 error\(s\)/);
    assert.match(warnText, /PostToolUseFailure not seen/);
    assert.match(warnText, /PostToolUse: boom post error/);

    // 3. Runs exist WITH PostToolUseFailure and 0 errors -> postToolFailureWarning = false, OK
    const projOkDir = path.join(homeWithFail, '.claude', 'projects', 'demo');
    fs.mkdirSync(projOkDir, { recursive: true });
    fs.writeFileSync(
      path.join(projOkDir, 'sess-2.jsonl'),
      [
        JSON.stringify({
          type: 'attachment',
          attachment: {
            type: 'hook_success',
            hookName: 'PreToolUse',
            command: 'node "/repo/hooks/pre-tool-use.mjs"',
            durationMs: 9,
            exitCode: 0
          }
        }),
        JSON.stringify({
          type: 'attachment',
          attachment: {
            type: 'hook_success',
            hookName: 'PostToolUseFailure',
            command: 'node "/repo/hooks/post-tool-use.mjs"',
            durationMs: 12,
            exitCode: 0
          }
        })
      ].join('\n') + '\n',
      'utf8'
    );

    const okHealth = checkHookHealth({ homeDir: homeWithFail, days: 7 });
    assert.equal(okHealth.claudeCode.status, 'OK');
    assert.equal(okHealth.claudeCode.postToolFailureSeen, true);
    assert.equal(okHealth.claudeCode.postToolFailureWarning, false);
    const okLines = formatHookHealthLines(okHealth).join('\n');
    assert.match(okLines, /Hook Audit CC\s*: \[PASS\]/);
    assert.match(okLines, /PostToolUseFailure=1/);
    assert.equal(/PostToolUseFailure not seen/.test(okLines), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('scanAntigravityHookFailures decodes protobuf field-2 hook errors read-only and ignores policy denials', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ag-health-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'conv-1.db'), 'stub', 'utf8');

    const encodeField2 = (str) => {
      const payload = Buffer.from(str, 'utf8');
      return Buffer.concat([Buffer.from([0x12, payload.length]), payload]);
    };

    class MockDb {
      constructor(filePath, opts) {
        assert.equal(opts?.readOnly, true);
        this.filePath = filePath;
      }
      prepare() {
        return {
          all: () => [
            { error_details: encodeField2('hook failed running node /repo/hooks/pre-tool-use.mjs') },
            { error_details: encodeField2('Tool call denied by a pre-tool hook (/repo/hooks/pre-tool-use.mjs)') }
          ]
        };
      }
      close() {}
    }

    const res = scanAntigravityHookFailures({
      dir: tmpDir,
      sinceMs: 0,
      DatabaseSyncClass: MockDb
    });
    assert.equal(res.databases, 1);
    assert.equal(res.failures, 1);
    assert.match(res.errorSamples[0], /hook failed running node/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readAntigravityConversationDbMetrics returns schema_changed_fallback when upstream steps schema diverges', async () => {
  const { readAntigravityConversationDbMetrics } = await import('../src/storage/telemetry-metrics.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ag-schema-'));
  try {
    const fakeDb = path.join(tmpDir, 'schema-drift.db');
    fs.writeFileSync(fakeDb, 'stub', 'utf8');
    // Verify missing/corrupt DB returns clean fail-open response
    const missing = readAntigravityConversationDbMetrics(path.join(tmpDir, 'nonexistent.db'));
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'missing_db');

    const noSqlite = readAntigravityConversationDbMetrics(fakeDb, { DatabaseSyncClass: null });
    assert.equal(noSqlite.ok, false);
    assert.equal(noSqlite.reason, 'sqlite_unavailable');

    class MockDriftedDb {
      prepare(sql) {
        return {
          get: () => null,
          all: () => (String(sql).includes('table_info(steps)') ? [{ name: 'id' }, { name: 'payload' }] : [])
        };
      }
      close() {}
    }
    const mockDrifted = readAntigravityConversationDbMetrics(fakeDb, {
      DatabaseSyncClass: MockDriftedDb
    });
    assert.equal(mockDrifted.ok, false);
    assert.equal(mockDrifted.telemetryStatus, 'schema_changed_fallback');

    const NativeDbCtor = getDatabaseSyncClass();
    if (NativeDbCtor) {
      const realDbPath = path.join(tmpDir, 'drifted-schema.db');
      const db = new NativeDbCtor(realDbPath);
      db.exec('CREATE TABLE steps (id INTEGER PRIMARY KEY, payload BLOB);');
      db.prepare('INSERT INTO steps (id, payload) VALUES (1, ?)').run(Buffer.from('abc'));
      db.close();
      const drifted = readAntigravityConversationDbMetrics(realDbPath);
      assert.equal(drifted.ok, false);
      assert.equal(drifted.telemetryStatus, 'schema_changed_fallback');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
