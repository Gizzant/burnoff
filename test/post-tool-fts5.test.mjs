import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildReplacementToolOutput,
  didToolExecutionFail,
  isHostTruncatedShellOutput,
  resolveHostShellOutputCap,
  enforceArtifactDirCap,
  runOpportunisticPostToolGc,
  runPostToolUseHook
} from '../src/guards/post-tool-engine.mjs';
import { getBurnoffCacheDir, getBurnoffLedgerDir } from '../src/config/paths.mjs';
import { pruneExpiredFts5LogsSync, searchToolLogsFts5 } from '../src/storage/fts5-archive.mjs';
import { getDatabaseSyncClass, openBurnoffDb } from '../src/storage/sqlite-client.mjs';
import { readLedgerEntries } from '../src/storage/ledger.mjs';
import { runDoctor, formatDoctorReport } from '../src/cli/doctor.mjs';

test('buildReplacementToolOutput preserves native shapes and rejects unknown object shapes', () => {
  const strRes = buildReplacementToolOutput({ tool_response: 'raw text' }, 'clean text');
  assert.deepEqual(strRes, { ok: true, value: 'clean text' });

  const bashRes = buildReplacementToolOutput(
    { tool_response: { stdout: 'raw out', stderr: 'warn', exit_code: 1 } },
    'compact out'
  );
  assert.equal(bashRes.ok, true);
  assert.deepEqual(bashRes.value, { stdout: 'compact out', stderr: '', exit_code: 1 });

  const grepRes = buildReplacementToolOutput({ tool_response: { content: 'a\nb\nc', numLines: 3 } }, 'a\nb');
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
    {
      tool_response: {
        content: [
          { type: 'text', text: 'hello' },
          { type: 'image', data: 'xyz' }
        ]
      }
    },
    'compact'
  );
  assert.deepEqual(unknownRes, { ok: false });

  const mcpTextRes = buildReplacementToolOutput(
    {
      tool_response: {
        content: [
          { type: 'text', text: 'long block 1' },
          { type: 'text', text: 'long block 2' }
        ]
      }
    },
    'compact block'
  );
  assert.deepEqual(mcpTextRes, { ok: true, value: { content: [{ type: 'text', text: 'compact block' }] } });

  const bashFullShapeRes = buildReplacementToolOutput(
    { tool_response: { stdout: 'verbose stdout', stderr: 'noisy stderr', interrupted: false, isImage: false } },
    'compact stdout'
  );
  assert.deepEqual(bashFullShapeRes, {
    ok: true,
    value: { stdout: 'compact stdout', stderr: '', interrupted: false, isImage: false }
  });
});

test('PostToolUse FTS5 compression preserves 100% critical errors and indexes searchable logs', async (t) => {
  if (!getDatabaseSyncClass()) {
    t.skip('requires node:sqlite (Node >= 22.13)');
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-fts5-'));
  fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'mode: auto\n', 'utf8');
  const prevMode = process.env.BURNOFF_POST_OUTPUT_MODE;
  delete process.env.BURNOFF_POST_OUTPUT_MODE;
  try {
    const turnId = 'turn-fts5-001';
    const fillerLines = Array.from(
      { length: 120 },
      (_, i) =>
        `tests/unit/test_suite_${i}.py::test_case_${i} PASSED [ ${Math.min(100, i)}% ] verbose telemetry diagnostic payload padding ${'x'.repeat(30)}`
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
        tool_response: { stdout: rawStdout, stderr: '', interrupted: false, isImage: false, exit_code: 1 }
      },
      { persistState: true, recordLedger: true, homeDir: tmpDir }
    );

    assert.equal(res.exitCode, 0);
    // In default replace mode, built-in Bash replaces tool output in host shape with no additionalContext
    const defaultParsed = JSON.parse(res.stdout);
    assert.equal(typeof defaultParsed.hookSpecificOutput?.updatedToolOutput?.stdout, 'string');
    assert.equal(defaultParsed.hookSpecificOutput.updatedToolOutput.interrupted, false);
    assert.equal(defaultParsed.hookSpecificOutput.updatedToolOutput.isImage, false);
    assert.equal(defaultParsed.hookSpecificOutput?.additionalContext, undefined);
    assert.equal(res.sanitized?.sanitized, true);
    assert.equal(res.sanitized?.turnId, turnId);
    assert.ok(!defaultParsed.hookSpecificOutput.updatedToolOutput.stdout.includes('.claude/cache/artifacts'));

    process.env.BURNOFF_POST_OUTPUT_MODE = 'auto';
    const autoRes = runPostToolUseHook(
      {
        session_id: 'fts5-sess',
        cwd: tmpDir,
        tool_name: 'Bash',
        tool_use_id: `${turnId}-auto`,
        exit_code: 1,
        tool_input: { command: 'pytest -v tests/' },
        tool_response: { stdout: rawStdout, stderr: '', exit_code: 1 }
      },
      { persistState: true, recordLedger: true, homeDir: tmpDir }
    );
    assert.equal(autoRes.exitCode, 0);
    assert.equal(autoRes.stdout, '');
    assert.equal(autoRes.hookSpecificOutput?.updatedToolOutput, undefined);

    process.env.BURNOFF_POST_OUTPUT_MODE = 'additionalContext';
    try {
      const ctxRes = runPostToolUseHook(
        {
          session_id: 'fts5-sess',
          cwd: tmpDir,
          tool_name: 'Bash',
          tool_use_id: `${turnId}-ctx`,
          exit_code: 1,
          tool_input: { command: 'pytest -v tests/' },
          tool_response: { stdout: rawStdout, stderr: '', exit_code: 1 }
        },
        { persistState: true, recordLedger: false, homeDir: tmpDir }
      );
      const ctxParsed = JSON.parse(ctxRes.stdout);
      assert.equal(ctxParsed.hookSpecificOutput?.updatedToolOutput, undefined);
      const contextText = ctxParsed.hookSpecificOutput?.additionalContext;
      assert.equal(typeof contextText, 'string');
      assert.ok(contextText.length < rawStdout.length, 'Compressed summary must be shorter than raw');
      assert.match(contextText, new RegExp(`npx burnoff search ${turnId}-ctx`));
      assert.ok(contextText.includes(errLine1), 'Critical FAILED line must survive verbatim');
      assert.ok(contextText.includes(errLine2), 'Critical AssertionError line must survive verbatim');

      process.env.BURNOFF_POST_OUTPUT_MODE = 'updatedToolOutput';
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
        { persistState: true, recordLedger: false, homeDir: tmpDir }
      );
      const replaceParsed = JSON.parse(replaceRes.stdout);
      assert.equal(typeof replaceParsed.hookSpecificOutput?.updatedToolOutput?.stdout, 'string');
    } finally {
      if (prevMode === undefined) delete process.env.BURNOFF_POST_OUTPUT_MODE;
      else process.env.BURNOFF_POST_OUTPUT_MODE = prevMode;
    }

    const dbPath = path.join(tmpDir, '.burnoff', 'cache', 'tool_logs_fts5.db');
    if (getDatabaseSyncClass()) {
      assert.equal(fs.existsSync(dbPath), true);
      assert.equal(fs.existsSync(path.join(tmpDir, '.claude', 'cache', 'tool_logs_fts5.db')), false);
      const searchRes = await searchToolLogsFts5(dbPath, {
        turnId,
        keyword: 'test_token_rotation'
      });
      assert.ok(searchRes.matchedLines.length >= 1, 'FTS5 search must find archived error line');
      assert.ok(searchRes.matchedLines.some((m) => m.text.includes('test_token_rotation')));
    }
  } finally {
    if (prevMode === undefined) delete process.env.BURNOFF_POST_OUTPUT_MODE;
    else process.env.BURNOFF_POST_OUTPUT_MODE = prevMode;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-07: doctor reports active postOutputMode from policy or env', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-doc-mode-'));
  const prevMode = process.env.BURNOFF_POST_OUTPUT_MODE;
  delete process.env.BURNOFF_POST_OUTPUT_MODE;
  try {
    const docDefault = await runDoctor({ cwd: tmpDir, homeDir: tmpDir, skipDaemonCheck: true, skipHookHealth: true });
    assert.equal(docDefault.policy.postOutputMode, 'replace');
    assert.match(formatDoctorReport(docDefault), /postOutputMode=replace/);

    process.env.BURNOFF_POST_OUTPUT_MODE = 'context';
    const docCtx = await runDoctor({ cwd: tmpDir, homeDir: tmpDir, skipDaemonCheck: true, skipHookHealth: true });
    assert.equal(docCtx.policy.postOutputMode, 'context');
    assert.match(formatDoctorReport(docCtx), /postOutputMode=context/);
  } finally {
    if (prevMode === undefined) delete process.env.BURNOFF_POST_OUTPUT_MODE;
    else process.env.BURNOFF_POST_OUTPUT_MODE = prevMode;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pruneExpiredFts5LogsSync deletes >30-day rows and runs VACUUM when >=500 rows deleted', (t) => {
  if (!getDatabaseSyncClass()) {
    t.skip('requires node:sqlite (Node >= 22.13)');
    return;
  }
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
      { persistState: false, recordLedger: true, ledgerPath, effectiveMode: 'auto' }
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
        policy: { exists: true, mode: 'auto', postTool: { outputMode: 'context', fts5Enabled: false } }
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

test('isHostTruncatedShellOutput: modern hosts never skip on length alone; legacy opt-in preserves skip', () => {
  const full30k = 'a'.repeat(30_000);
  assert.equal(isHostTruncatedShellOutput('Bash', full30k), false);
  assert.equal(
    isHostTruncatedShellOutput('Bash', 'x'.repeat(128_000), { env: { BASH_MAX_OUTPUT_LENGTH: '128000' } }),
    false
  );
  assert.equal(isHostTruncatedShellOutput('Bash', 'short output'), false);
  assert.equal(isHostTruncatedShellOutput('Bash', full30k, { claudeCodeVersion: '2.1.0' }), true);
  assert.equal(isHostTruncatedShellOutput('Bash', full30k, { legacyInlineTruncation: true }), true);
  assert.equal(isHostTruncatedShellOutput('Bash', full30k, { claudeCodeVersion: '99.0.0' }), false);
  // Cutoff is 2.1.2 (changelog: large Bash output saved to disk instead of truncated), not 2.1.261.
  assert.equal(isHostTruncatedShellOutput('Bash', full30k, { claudeCodeVersion: '2.1.1' }), true);
  assert.equal(isHostTruncatedShellOutput('Bash', full30k, { claudeCodeVersion: '2.1.2' }), false);
  assert.equal(isHostTruncatedShellOutput('Bash', full30k, { claudeCodeVersion: '2.1.100' }), false);
  assert.equal(isHostTruncatedShellOutput('Bash', full30k, { claudeCodeVersion: '2.1.260' }), false);

  const legacy = runPostToolUseHook(
    {
      session_id: 'host-trunc',
      tool_name: 'Bash',
      tool_input: { command: 'cat big.log' },
      tool_response: { stdout: full30k }
    },
    { persistState: false, recordLedger: false, legacyInlineTruncation: true }
  );
  assert.equal(legacy.exitCode, 0);
  assert.equal(legacy.hostTruncated, true);
  assert.equal(legacy.stdout, '');
});

test('modern path sanitizes complete 30K and 128K inline Bash output instead of skipping', () => {
  for (const size of [30_000, 128_000]) {
    let noisy = '';
    for (let i = 0; noisy.length < size; i += 1)
      noisy += `[INFO] 2026-01-01T00:00:00Z worker=${i % 7} status=ok duplicate noisy progress line\n`;
    const res = runPostToolUseHook(
      {
        session_id: `modern-${size}`,
        tool_name: 'Bash',
        tool_input: { command: 'cat big.log' },
        tool_response: { stdout: noisy }
      },
      { persistState: false, recordLedger: false }
    );
    assert.equal(res.exitCode, 0);
    assert.notEqual(res.hostTruncated, true, `modern host must not skip ${size}-char output`);
  }
});

test('resolveHostShellOutputCap: bashOutputMaxChars beats BASH_MAX_OUTPUT_LENGTH, clamps, and falls back', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-cap-'));
  try {
    const env = { BASH_MAX_OUTPUT_LENGTH: '50000' };
    assert.equal(resolveHostShellOutputCap({ cwd: dir, homeDir: dir, env }), 50_000);
    assert.equal(resolveHostShellOutputCap({ cwd: dir, homeDir: dir, env: {} }), 30_000);

    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({ bashOutputMaxChars: 90_000 }));
    assert.equal(resolveHostShellOutputCap({ cwd: dir, homeDir: dir, env }), 90_000);

    fs.writeFileSync(path.join(dir, '.claude', 'settings.local.json'), JSON.stringify({ bashOutputMaxChars: 64_000 }));
    assert.equal(resolveHostShellOutputCap({ cwd: dir, homeDir: dir, env }), 64_000);

    assert.equal(resolveHostShellOutputCap({ settings: { bashOutputMaxChars: 999_999 }, env }), 128_000);
    assert.equal(resolveHostShellOutputCap({ settings: { bashOutputMaxChars: 10 }, env }), 4_000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BUG-12: opportunistic GC runs <=1x/24h, enforces artifact cap, and rotates prior-month ledger', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-bug12-home-'));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-bug12-ws-'));
  try {
    const nowMs = Date.UTC(2026, 10, 27, 17, 0, 0);
    const cacheDir = getBurnoffCacheDir(homeDir);
    const artifactsDir = path.join(wsDir, '.claude', 'cache', 'artifacts');
    const ledgerDir = getBurnoffLedgerDir(homeDir);
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(artifactsDir, { recursive: true });
    fs.mkdirSync(ledgerDir, { recursive: true });

    const staleCacheFile = path.join(cacheDir, 'stale_item.json');
    fs.writeFileSync(staleCacheFile, '{"stale":true}\n', 'utf8');
    const oldTime = new Date(nowMs - 45 * 86_400_000);
    fs.utimesSync(staleCacheFile, oldTime, oldTime);

    for (let i = 0; i < 5; i += 1) {
      const af = path.join(artifactsDir, `burnoff_${i}.txt`);
      fs.writeFileSync(af, `artifact ${i}\n`, 'utf8');
      const t = new Date(nowMs - (10 - i) * 1000);
      fs.utimesSync(af, t, t);
    }

    const ledgerFile = path.join(ledgerDir, 'burnoff_ledger.jsonl');
    fs.writeFileSync(
      ledgerFile,
      JSON.stringify({
        timestamp: Date.UTC(2026, 9, 15, 12, 0, 0),
        sessionId: 'old-sess',
        savedTokens: 100,
        savedUSD: 0.001
      }) + '\n',
      'utf8'
    );

    const first = runOpportunisticPostToolGc({
      baseCwd: wsDir,
      homeDir,
      nowMs,
      maxCacheAgeDays: 14,
      artifactMaxFiles: 3
    });
    assert.equal(first.skipped, false);
    assert.equal(fs.existsSync(staleCacheFile), false);
    assert.equal(first.cappedArtifacts.removedFiles, 2);
    assert.equal(fs.readdirSync(artifactsDir).length, 3);
    assert.equal(first.ledgerRotation.rotatedCount, 1);
    assert.equal(fs.existsSync(path.join(ledgerDir, 'burnoff_ledger.2026-10.jsonl')), true);

    const within24h = runOpportunisticPostToolGc({
      baseCwd: wsDir,
      homeDir,
      nowMs: nowMs + 60 * 60 * 1000,
      artifactMaxFiles: 1
    });
    assert.equal(within24h.skipped, true);
    assert.equal(within24h.reason, 'throttled_24h');
    assert.equal(fs.readdirSync(artifactsDir).length, 3);

    const after24h = runOpportunisticPostToolGc({
      baseCwd: wsDir,
      homeDir,
      nowMs: nowMs + 25 * 60 * 60 * 1000,
      artifactMaxFiles: 1
    });
    assert.equal(after24h.skipped, false);
    assert.equal(after24h.cappedArtifacts.removedFiles, 2);
    assert.equal(fs.readdirSync(artifactsDir).length, 1);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('didToolExecutionFail detects secondary shell exit-code markers without false-positiving Read/exit 0 (BUG-04)', () => {
  assert.equal(
    didToolExecutionFail({
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_response: 'FAIL src/app.test.mjs\nExit code: 1\n'
    }),
    true
  );
  assert.equal(
    didToolExecutionFail({
      hook_event_name: 'PostToolUse',
      tool_name: 'PowerShell',
      tool_response: { stdout: 'Done', stderr: 'Command exited with status 2' }
    }),
    true
  );
  assert.equal(
    didToolExecutionFail({
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_response: 'All checks green\nExit code: 0\n'
    }),
    false
  );
  assert.equal(
    didToolExecutionFail({
      hook_event_name: 'PostToolUse',
      tool_name: 'Read',
      tool_response: 'Documentation note:\nExit code: 1 means failure.\n'
    }),
    false
  );
});

test('BUG-16 & BUG-17: FTS5 skips SQLite insert when minTokensSaved is unmet and WebFetch enforces LRU artifact cap', async () => {
  const { compressCliOutputFts5Sync } = await import('../src/storage/fts5-archive.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-bug1617-'));
  try {
    const dbPath = path.join(tmpDir, 'tool_logs_fts5.db');
    const tinyOutput = 'line 1\nline 2\n'.repeat(10);
    const skipped = compressCliOutputFts5Sync({
      sessionId: 'b16',
      turnId: 't1',
      command: 'npm test',
      exitCode: 0,
      rawOutput: tinyOutput,
      dbPath,
      minBytes: 10,
      minTokensSaved: 5000
    });
    assert.equal(skipped.compressed, false);
    assert.equal(fs.existsSync(dbPath), false, 'SQLite DB must not be created/written when minTokensSaved fails');

    // BUG-17: pre-populate 202 dummy artifacts, then trigger WebFetch digest -> cap enforces <= 200 files
    const artifactsDir = path.join(tmpDir, '.claude', 'cache', 'artifacts');
    fs.mkdirSync(artifactsDir, { recursive: true });
    for (let i = 0; i < 202; i += 1) {
      const f = path.join(artifactsDir, `burnoff_old_${String(i).padStart(3, '0')}.txt`);
      fs.writeFileSync(f, 'old artifact payload\n', 'utf8');
      const mtime = new Date(1_700_000_000_000 + i * 1000);
      fs.utimesSync(f, mtime, mtime);
    }
    const bigHtml = Array.from(
      { length: 120 },
      (_, i) => `## Heading ${i}\nParagraph content padding ${'x'.repeat(80)}`
    ).join('\n');
    const wfRes = runPostToolUseHook(
      {
        session_id: 'b17',
        cwd: tmpDir,
        tool_name: 'WebFetch',
        tool_input: { url: 'https://example.com' },
        tool_response: bigHtml
      },
      { persistState: false, recordLedger: false, webFetchMaxTokens: 500, effectiveMode: 'auto' }
    );
    assert.equal(wfRes.exitCode, 0);
    assert.ok(fs.readdirSync(artifactsDir).length <= 200, 'WebFetch digest must enforce 200-file artifact LRU cap');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
