import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exportReplayCorpusMetrics, replayTranscriptSession } from '../src/cli/replay.mjs';
import { buildEvidenceExport } from '../src/cli/evidence.mjs';
import { appendFireLogEntry } from '../src/storage/fire-log.mjs';
import { recordSavingsReceipt, LEDGER_BUCKETS } from '../src/storage/ledger.mjs';
import { runCli } from '../bin/burnoff.mjs';

test('Replay v2 isolates state completely and replays PostToolUseFailure + DET-04 loop break', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-replay-iso-'));
  const wsDir = path.join(tmpRoot, 'ws');
  const fakeHome = path.join(tmpRoot, 'home');
  const origHome = process.env.USERPROFILE;
  const origHomeUnix = process.env.HOME;
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  const sessPath = path.join(tmpRoot, 'loop-sess.jsonl');
  const t0 = '2026-11-15T12:00:00.000Z';
  const rows = [
    {
      type: 'user',
      uuid: 'u0',
      cwd: wsDir,
      timestamp: t0,
      message: { role: 'user', content: 'Run tests until passing' }
    }
  ];
  for (let i = 1; i <= 4; i++) {
    const tuId = `tu-${i}`;
    rows.push({
      type: 'assistant',
      uuid: `a-${i}`,
      parentUuid: i === 1 ? 'u0' : `r-${i - 1}`,
      cwd: wsDir,
      timestamp: new Date(Date.parse(t0) + i * 2000).toISOString(),
      message: {
        id: `msg-${i}`,
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'tool_use', id: tuId, name: 'Bash', input: { command: 'npm test' } }],
        usage: {
          input_tokens: 1200,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 8000,
          output_tokens: 300
        }
      }
    });
    rows.push({
      type: 'user',
      uuid: `r-${i}`,
      parentUuid: `a-${i}`,
      cwd: wsDir,
      timestamp: new Date(Date.parse(t0) + i * 2000 + 500).toISOString(),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: tuId, is_error: true, content: 'Error: assertion failed' }]
      }
    });
  }
  fs.writeFileSync(sessPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  try {
    process.env.USERPROFILE = fakeHome;
    process.env.HOME = fakeHome;
    const rep = replayTranscriptSession(sessPath, { cwd: wsDir, preset: 'core' });
    assert.equal(rep.ok, true);
    assert.equal(rep.format, 'burnoff-replay/v2');
    assert.equal(rep.toolCallsReplayed, 4);
    assert.equal(rep.postToolEventsReplayed, 4);
    assert.equal(rep.postToolFailuresReplayed, 4);
    assert.ok(rep.firesByRule['DET-04']?.fires >= 1);
    assert.ok(rep.billedUsage.totalBilledTokens === 4 * (1200 + 8000 + 300));
    assert.ok(rep.billedUsage.estimatedBilledUsd > 0);
    assert.ok(rep.savings.loopBreakTokens >= 1500);
    assert.equal(fs.existsSync(path.join(wsDir, '.claude')), false);
    assert.equal(fs.existsSync(path.join(fakeHome, '.burnoff')), false);
  } finally {
    process.env.USERPROFILE = origHome;
    process.env.HOME = origHomeUnix;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Replay --corpus-export refuses git repos and succeeds externally without leaking transcripts', async () => {
  const fixture = path.resolve(process.cwd(), 'test/fixtures/transcripts/claude-sample.jsonl');
  const inRepoDir = path.resolve(process.cwd(), 'scratch-should-fail-corpus');
  const refused = exportReplayCorpusMetrics({ outDir: inRepoDir, transcriptPaths: [fixture] });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /inside a git repository/i);
  assert.equal(fs.existsSync(inRepoDir), false);

  let stderr = '';
  const codeErr = await runCli(['replay', fixture, '--corpus-export', inRepoDir], {
    stdout: { write: () => true },
    stderr: { write: (s) => ((stderr += String(s)), true) }
  });
  assert.equal(codeErr, 1);
  assert.match(stderr, /git repository/i);

  const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-corpus-ext-'));
  try {
    const outRes = exportReplayCorpusMetrics({ outDir: extDir, transcriptPaths: [fixture], preset: 'core' });
    assert.equal(outRes.ok, true);
    assert.equal(outRes.sessionCount, 1);
    assert.equal(fs.existsSync(path.join(extDir, 'corpus-summary.json')), true);
    const summaryText = fs.readFileSync(path.join(extDir, 'corpus-summary.json'), 'utf8');
    assert.equal(summaryText.includes('claude-sample.jsonl'), false);
    assert.equal(summaryText.includes(process.cwd()), false);
  } finally {
    fs.rmSync(extDir, { recursive: true, force: true });
  }
});

test('evidence export fixes timestamp windowing, cwd/category ledger scoping, client inference, and extraRoundTrips', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ev-fixes-'));
  const wsA = path.join(tmpRoot, 'ws-a');
  const wsB = path.join(tmpRoot, 'ws-b');
  const homeDir = path.join(tmpRoot, 'home');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  const nowMs = Date.parse('2026-11-20T12:00:00.000Z');
  try {
    // 1. In-window DET-06 clamp on wsA with explicit Read tool call + immediate re-read in session
    appendFireLogEntry(
      {
        ts: nowMs - 10_000,
        sessionId: 'sess-a',
        ruleId: 'DET-06',
        action: 'clamp',
        tool: 'Read',
        target: 'src/big.js',
        opClass: 'flood-read'
      },
      { cwd: wsA, homeDir }
    );
    // 2. Old fire (> 30d) + corrupt timestamp entry (no ts) should both be excluded
    appendFireLogEntry(
      {
        ts: nowMs - 45 * 86_400_000,
        sessionId: 'sess-old',
        ruleId: 'DET-04',
        action: 'ask',
        tool: 'Bash',
        target: 'npm test',
        opClass: 'loop-repeat'
      },
      { cwd: wsA, homeDir }
    );

    // Ledger receipts: wsA bounded read vs wsA CLI FTS5 vs wsB bounded read
    recordSavingsReceipt(
      {
        timestamp: nowMs - 5000,
        sessionId: 'sess-a',
        cwd: wsA,
        modelId: 'claude-sonnet-5-5',
        ledgerBucket: LEDGER_BUCKETS.AVOIDED_WRITE,
        category: 'BOUNDED_READ_ENFORCED',
        savedTokens: 1400,
        savedUSD: 0.0042,
        turnId: 't-read-a'
      },
      { homeDir }
    );
    recordSavingsReceipt(
      {
        timestamp: nowMs - 5000,
        sessionId: 'sess-a',
        cwd: wsA,
        modelId: 'claude-sonnet-5-5',
        ledgerBucket: LEDGER_BUCKETS.AVOIDED_WRITE,
        category: 'CLI_FTS5_COMPRESSED',
        savedTokens: 9000,
        savedUSD: 0.027,
        turnId: 't-cli-a'
      },
      { homeDir }
    );
    recordSavingsReceipt(
      {
        timestamp: nowMs - 5000,
        sessionId: 'sess-b',
        cwd: wsB,
        modelId: 'claude-sonnet-5-5',
        ledgerBucket: LEDGER_BUCKETS.AVOIDED_WRITE,
        category: 'BOUNDED_READ_ENFORCED',
        savedTokens: 7777,
        savedUSD: 0.02,
        turnId: 't-read-b'
      },
      { homeDir }
    );

    const callsMap = new Map([
      [
        'sess-a',
        [
          { ts: nowMs - 10_000, tool: 'Read', filePath: 'src/big.js', command: '' },
          { ts: nowMs - 8_000, tool: 'Read', filePath: 'src/big.js', command: '' }
        ]
      ]
    ]);

    const ev = buildEvidenceExport({
      cwd: wsA,
      homeDir,
      days: 7,
      nowMs,
      sessionToolCallsBySession: callsMap
    });
    assert.equal(ev.client, 'claude-code');
    assert.equal(ev.sessionsEvaluated, 1);
    assert.equal(ev.totalFires, 1);
    assert.equal(ev.readClamp.clamps, 1);
    assert.equal(ev.readClamp.extraRoundTrips, 1);
    assert.equal(ev.readClamp.tokensClamped, 1400);
    assert.equal(ev.readClamp.avoidedWriteTokens, 10_400);
    assert.equal(ev.rules[0].actions.clamp, 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
