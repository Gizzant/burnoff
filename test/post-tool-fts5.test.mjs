import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildReplacementToolOutput,
  isHostTruncatedShellOutput,
  runPostToolUseHook
} from '../src/guards/post-tool-engine.mjs';
import {
  pruneExpiredFts5LogsSync,
  searchToolLogsFts5
} from '../src/storage/fts5-archive.mjs';
import { openBurnoffDb, resolveFallbackDbPath } from '../src/storage/sqlite-client.mjs';
import { readLedgerEntries } from '../src/storage/ledger.mjs';

test('buildReplacementToolOutput preserves native shapes and rejects unknown object shapes', () => {
  const strRes = buildReplacementToolOutput({ tool_response: 'raw text' }, 'clean text');
  assert.deepEqual(strRes, { ok: true, value: 'clean text' });

  const bashRes = buildReplacementToolOutput(
    { tool_response: { stdout: 'raw out', stderr: 'warn', exit_code: 1 } },
    'compact out'
  );
  assert.equal(bashRes.ok, true);
  assert.deepEqual(bashRes.value, { stdout: 'compact out', stderr: '', exit_code: 1 });

  const grepRes = buildReplacementToolOutput(
    { tool_response: { content: 'a\nb\nc', numLines: 3 } },
    'a\nb'
  );
  assert.equal(grepRes.ok, true);
  assert.equal(grepRes.value.content, 'a\nb');
  assert.equal(grepRes.value.numLines, 2);

  const globRes = buildReplacementToolOutput(
    { tool_response: { filenames: ['a.mjs', 'b.mjs', 'c.mjs'], numFiles: 3, truncated: false } },
    'a.mjs\nb.mjs'
  );
  assert.equal(globRes.ok, true);
  assert.deepEqual(globRes.value.filenames, ['a.mjs', 'b.mjs']);
  assert.equal(globRes.value.numFiles, 2);
  assert.equal(globRes.value.truncated, true);

  const unknownRes = buildReplacementToolOutput(
    { tool_response: { content: [{ type: 'text', text: 'hello' }, { type: 'image', data: 'xyz' }] } },
    'compact'
  );
  assert.deepEqual(unknownRes, { ok: false });
});

test('PostToolUse FTS5 compression preserves 100% critical errors and indexes searchable logs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-fts5-'));
  try {
    const turnId = 'turn-fts5-001';
    const fillerLines = Array.from(
      { length: 120 },
      (_, i) => `tests/unit/test_suite_${i}.py::test_case_${i} PASSED [ ${Math.min(100, i)}% ] verbose telemetry diagnostic payload padding ${'x'.repeat(30)}`
    );
    const errLine1 = 'FAILED tests/unit/test_auth.py::test_token_rotation - AssertionError: expected 200 got 401';
    const errLine2 = 'AssertionError: token signature mismatch at src/auth/jwt.py:84';
    const rawStdout = [...fillerLines.slice(0, 60), errLine1, errLine2, ...fillerLines.slice(60)].join('\n');

    const res = runPostToolUseHook(
      {
        session_id: 'fts5-sess',
        cwd: tmpDir,
        tool_name: 'Bash',
        tool_use_id: turnId,
        exit_code: 1,
        tool_input: { command: 'pytest -v tests/' },
        tool_response: { stdout: rawStdout, stderr: '', exit_code: 1 }
      },
      { persistState: true, recordLedger: true, homeDir: tmpDir }
    );

    assert.equal(res.exitCode, 0);
    assert.ok(res.stdout, 'Expected structured hookSpecificOutput stdout');
    const parsed = JSON.parse(res.stdout);
    // In default auto mode, built-in Bash emits additionalContext (never unsupported updatedToolOutput)
    assert.equal(parsed.hookSpecificOutput?.updatedToolOutput, undefined);
    const contextText = parsed.hookSpecificOutput?.additionalContext;
    assert.equal(typeof contextText, 'string');
    assert.ok(contextText.length < rawStdout.length, 'Compressed summary must be shorter than raw');
    assert.match(contextText, new RegExp(`npx burnoff search ${turnId}`));
    assert.ok(contextText.includes(errLine1), 'Critical FAILED line must survive verbatim');
    assert.ok(contextText.includes(errLine2), 'Critical AssertionError line must survive verbatim');

    const prevMode = process.env.BURNOFF_POST_OUTPUT_MODE;
    process.env.BURNOFF_POST_OUTPUT_MODE = 'updatedToolOutput';
    try {
      const replaceRes = runPostToolUseHook(
        {
          session_id: 'fts5-sess',
          cwd: tmpDir,
          tool_name: 'Bash',
          tool_use_id: `${turnId}-replace`,
          exit_code: 1,
          tool_input: { command: 'pytest -v tests/' },
          tool_response: { stdout: rawStdout, stderr: '', exit_code: 1 }
        },
        { persistState: true, recordLedger: false }
      );
      const replaceParsed = JSON.parse(replaceRes.stdout);
      assert.equal(typeof replaceParsed.hookSpecificOutput?.updatedToolOutput?.stdout, 'string');
    } finally {
      if (prevMode === undefined) delete process.env.BURNOFF_POST_OUTPUT_MODE;
      else process.env.BURNOFF_POST_OUTPUT_MODE = prevMode;
    }

    const dbPath = path.join(tmpDir, '.burnoff', 'cache', 'tool_logs_fts5.db');
    assert.equal(fs.existsSync(dbPath) || fs.existsSync(resolveFallbackDbPath(dbPath)), true);
    assert.equal(fs.existsSync(path.join(tmpDir, '.claude', 'cache', 'tool_logs_fts5.db')), false);
    assert.equal(
      fs.existsSync(resolveFallbackDbPath(path.join(tmpDir, '.claude', 'cache', 'tool_logs_fts5.db'))),
      false
    );
    const searchRes = await searchToolLogsFts5(dbPath, {
      turnId,
      keyword: 'test_token_rotation'
    });
    assert.ok(searchRes.matchedLines.length >= 1, 'FTS5 search must find archived error line');
    assert.ok(searchRes.matchedLines.some((m) => m.text.includes('test_token_rotation')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pruneExpiredFts5LogsSync deletes >30-day rows and runs VACUUM when >=500 rows deleted', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-prune-'));
  try {
    const dbPath = path.join(tmpDir, 'tool_logs_fts5.db');
    const db = openBurnoffDb(dbPath, { readOnly: false });
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS tool_logs USING fts5(
          session_id, turn_id, command, exit_code, raw_output, created_at
        );
      `);
      const nowMs = Date.parse('2026-11-26T12:00:00Z');
      const oldIso = new Date(nowMs - 45 * 86_400_000).toISOString();
      const freshIso = new Date(nowMs - 2 * 86_400_000).toISOString();
      const insertStmt = db.prepare(
        'INSERT INTO tool_logs (session_id, turn_id, command, exit_code, raw_output, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      );
      for (let i = 0; i < 505; i += 1) {
        insertStmt.run('s1', `old-${i}`, 'npm test', '0', `old log payload ${i}`, oldIso);
      }
      insertStmt.run('s1', 'fresh-1', 'npm test', '0', 'fresh log payload 1', freshIso);
      insertStmt.run('s1', 'fresh-2', 'npm test', '0', 'fresh log payload 2', freshIso);

      const pruneRes = pruneExpiredFts5LogsSync(db, nowMs, 30, { force: true });
      assert.equal(pruneRes.skipped, false);
      assert.equal(pruneRes.deletedRows, 505);
      assert.equal(pruneRes.vacuumed, true);

      const remaining = db.prepare('SELECT count(*) AS cnt FROM tool_logs').get();
      assert.equal(Number(remaining.cnt), 2);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('unknown tool_response shape falls back cleanly without recording phantom ledger savings', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-unknown-shape-'));
  try {
    const ledgerPath = path.join(tmpDir, 'ledger.jsonl');
    const noisyText = Array.from({ length: 20 }, (_, i) => `✔ passing test line ${i + 1}`).join('\n');
    const mixedContent = [
      { type: 'text', text: `\x1b[32m${noisyText}\x1b[0m` },
      { type: 'image', data: 'base64-binary-payload' }
    ];

    const replaceModeRes = runPostToolUseHook(
      {
        session_id: 'unknown-shape',
        cwd: tmpDir,
        tool_name: 'Grep',
        tool_response: { content: mixedContent }
      },
      { persistState: false, recordLedger: true, ledgerPath }
    );
    assert.equal(replaceModeRes.exitCode, 0);
    assert.equal(replaceModeRes.stdout, '');
    assert.equal(readLedgerEntries({ ledgerPath }).length, 0);

    const contextModeRes = runPostToolUseHook(
      {
        session_id: 'unknown-shape',
        cwd: tmpDir,
        tool_name: 'Grep',
        tool_response: { content: mixedContent }
      },
      {
        persistState: false,
        recordLedger: true,
        ledgerPath,
        policy: { postTool: { outputMode: 'context', fts5Enabled: false } }
      }
    );
    assert.equal(contextModeRes.exitCode, 0);
    const parsed = JSON.parse(contextModeRes.stdout);
    assert.equal(typeof parsed.hookSpecificOutput?.additionalContext, 'string');
    assert.equal(parsed.hookSpecificOutput?.updatedToolOutput, undefined);
    assert.equal(readLedgerEntries({ ledgerPath }).length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('isHostTruncatedShellOutput passes through 30k-char host-truncated Bash output', () => {
  const truncated = 'a'.repeat(30_000);
  assert.equal(isHostTruncatedShellOutput('Bash', truncated), true);
  assert.equal(isHostTruncatedShellOutput('Bash', 'short output'), false);

  const res = runPostToolUseHook(
    {
      session_id: 'host-trunc',
      tool_name: 'Bash',
      tool_input: { command: 'cat big.log' },
      tool_response: { stdout: truncated }
    },
    { persistState: false, recordLedger: false }
  );
  assert.equal(res.exitCode, 0);
  assert.equal(res.hostTruncated, true);
  assert.equal(res.stdout, '');
});
