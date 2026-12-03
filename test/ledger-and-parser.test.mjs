import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readLedgerEntries, rotateMonthlyLedger } from '../src/storage/ledger.mjs';
import { SCHEMA_REV, parseTranscriptIncremental, stitchClaudeCodeDag } from '../src/storage/jsonl-parser.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const LEDGER_MODULE_URL = pathToFileURL(path.join(REPO_ROOT, 'src', 'storage', 'ledger.mjs')).href;

function runLedgerWorker(ledgerPath, dedupeId, idx) {
  return new Promise((resolve, reject) => {
    const script = `
      import { recordInterventionSavings } from ${JSON.stringify(LEDGER_MODULE_URL)};
      const res = recordInterventionSavings({
        sessionId: 'conc-dedupe',
        category: 'BOUNDED_READ_ENFORCED',
        modelId: 'claude-sonnet-4-6',
        savedTokens: 1500,
        savedUSD: 0.0045,
        dedupeId: ${JSON.stringify(dedupeId)},
        detail: 'worker-${idx}'
      }, { ledgerPath: ${JSON.stringify(ledgerPath)} });
      process.stdout.write(JSON.stringify({ recorded: res.recorded, deduplicated: res.deduplicated }));
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`Worker ${idx} exited ${code}: ${stderr}`));
      else resolve(JSON.parse(stdout));
    });
  });
}

test('cross-process .dedupe.json + file lock records identical intervention exactly once across 6 processes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ledger-dedupe-'));
  try {
    const ledgerPath = path.join(tmpDir, 'burnoff_ledger.jsonl');
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => runLedgerWorker(ledgerPath, 'shared-clamp-id-42', i))
    );

    const recordedCount = results.filter((r) => r.recorded === true).length;
    assert.equal(recordedCount, 1, `Expected exactly 1 recorded worker, got ${recordedCount}`);
    assert.equal(fs.existsSync(`${ledgerPath}.dedupe.json`), true);

    const entries = readLedgerEntries({ ledgerPath, includePrevMonthShard: false });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].savedTokens, 1500);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('rotateMonthlyLedger shards prior months into YYYY-MM.jsonl and updates rollup.json', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ledger-rotate-'));
  try {
    const ledgerPath = path.join(tmpDir, 'burnoff_ledger.jsonl');
    const octEntry1 = {
      timestamp: Date.parse('2026-10-10T10:00:00Z'),
      sessionId: 's-oct',
      turnId: 't-oct-1',
      category: 'BOUNDED_READ_ENFORCED',
      ledgerBucket: 'avoided_write',
      modelId: 'claude-sonnet-4-6',
      savedTokens: 1200,
      savedUSD: 0.0036
    };
    const octEntry2 = {
      timestamp: Date.parse('2026-10-18T14:00:00Z'),
      sessionId: 's-oct',
      turnId: 't-oct-2',
      category: 'CACHE_READ_DISCOUNT',
      ledgerBucket: 'platform_cache_discount',
      modelId: 'claude-sonnet-4-6',
      savedTokens: 5000,
      savedUSD: 0.0135
    };
    const novEntry = {
      timestamp: Date.parse('2026-11-26T10:00:00Z'),
      sessionId: 's-nov',
      turnId: 't-nov-1',
      category: 'CLI_FTS5_COMPRESSED',
      ledgerBucket: 'avoided_write',
      modelId: 'claude-sonnet-4-6',
      savedTokens: 3000,
      savedUSD: 0.009
    };

    fs.writeFileSync(
      ledgerPath,
      [octEntry1, octEntry2, novEntry].map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8'
    );

    const nowMs = Date.parse('2026-11-26T18:00:00Z');
    const rot = rotateMonthlyLedger({ ledgerPath, nowMs });
    assert.deepEqual(rot.closedMonths, ['2026-10']);
    assert.equal(rot.rotatedCount, 2);
    assert.equal(rot.currentCount, 1);

    const octShard = path.join(tmpDir, 'burnoff_ledger.2026-10.jsonl');
    const rollupPath = path.join(tmpDir, 'burnoff_ledger.rollup.json');
    assert.equal(fs.existsSync(octShard), true);
    assert.equal(fs.existsSync(rollupPath), true);

    const rollup = JSON.parse(fs.readFileSync(rollupPath, 'utf8'));
    assert.equal(rollup.months['2026-10'].entryCount, 2);
    assert.equal(rollup.months['2026-10'].avoidedWriteTokens, 1200);
    assert.equal(rollup.months['2026-10'].platformCacheTokens, 5000);

    const allEntries = readLedgerEntries({ ledgerPath, nowMs, includeAllShards: true });
    assert.equal(allEntries.length, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('jsonl-parser schemaRev 5 incremental append seeks in <20 ms and detects prefix rewrite rewind', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-parser-'));
  try {
    const transcriptPath = path.join(tmpDir, 'session-abc.jsonl');
    const cacheDir = path.join(tmpDir, 'cache');
    const lines = [];
    let prevUuid = null;
    for (let i = 0; i < 30; i += 1) {
      const uuid = `u-${i}`;
      const isUser = i % 2 === 0;
      const entry = {
        uuid,
        parentUuid: prevUuid,
        cwd: tmpDir,
        timestamp: new Date(Date.parse('2026-11-26T10:00:00Z') + i * 1000).toISOString(),
        type: isUser ? 'user' : 'assistant',
        message: isUser
          ? { role: 'user', content: `Prompt step ${i}: ${'context '.repeat(25)}` }
          : {
              id: `msg-${i}`,
              role: 'assistant',
              model: 'claude-sonnet-4-6',
              content: [{ type: 'text', text: `Reply step ${i}: ${'analysis '.repeat(25)}` }],
              usage: { input_tokens: 1000, cache_read_input_tokens: 4000, output_tokens: 120 }
            }
      };
      lines.push(JSON.stringify(entry));
      prevUuid = uuid;
    }
    fs.writeFileSync(transcriptPath, lines.join('\n') + '\n', 'utf8');
    assert.ok(fs.statSync(transcriptPath).size > 4096, 'Transcript must exceed 4 KB prefix window');

    const initial = parseTranscriptIncremental(transcriptPath, cacheDir);
    assert.equal(initial.schemaRev, SCHEMA_REV);
    assert.equal(SCHEMA_REV, 5);
    assert.match(initial.prefixSha256, /^[0-9a-f]{64}$/);
    assert.equal(initial.steps.length, 30);
    assert.equal(initial.rewindDetected, false);

    const appendLines = [
      JSON.stringify({
        uuid: 'u-30',
        parentUuid: 'u-29',
        type: 'user',
        timestamp: '2026-11-26T10:05:00Z',
        message: { role: 'user', content: 'Follow-up question' }
      }),
      JSON.stringify({
        uuid: 'u-31',
        parentUuid: 'u-30',
        type: 'assistant',
        timestamp: '2026-11-26T10:05:05Z',
        message: {
          id: 'msg-31',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Follow-up answer' }],
          usage: { input_tokens: 200, cache_read_input_tokens: 5000, output_tokens: 80 }
        }
      })
    ];
    fs.appendFileSync(transcriptPath, appendLines.join('\n') + '\n', 'utf8');

    const t0 = performance.now();
    const incremental = parseTranscriptIncremental(transcriptPath, cacheDir);
    const elapsedMs = performance.now() - t0;
    t.diagnostic(`Incremental JSONL append parse: ${elapsedMs.toFixed(2)} ms`);

    assert.equal(incremental.steps.length, 32);
    assert.equal(incremental.rewindDetected, false);
    const maxIncrementalMs = process.env.CI || process.env.GITHUB_ACTIONS ? 100 : 20;
    assert.ok(
      elapsedMs < maxIncrementalMs,
      `Expected incremental append <${maxIncrementalMs} ms, took ${elapsedMs.toFixed(2)} ms`
    );

    // Rewrite first line inside the 4 KB prefix to simulate transcript rewind/truncation
    lines[0] = JSON.stringify({
      uuid: 'u-0-rewound',
      parentUuid: null,
      cwd: tmpDir,
      type: 'user',
      message: { role: 'user', content: `Rewound prompt: ${'context '.repeat(25)}` }
    });
    fs.writeFileSync(transcriptPath, lines.join('\n') + '\n', 'utf8');

    const rewound = parseTranscriptIncremental(transcriptPath, cacheDir);
    assert.equal(rewound.rewindDetected, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('stitchClaudeCodeDag consolidates streaming message chunks and detects /rewind branches', () => {
  const dag = stitchClaudeCodeDag([
    { uuid: 'root', parentUuid: null, type: 'user', message: { role: 'user', content: 'Start' } },
    {
      uuid: 'dead-1',
      parentUuid: 'root',
      type: 'assistant',
      message: { id: 'msg-dead', role: 'assistant', content: [{ type: 'text', text: 'Wrong branch' }] },
      output_tokens: 250
    },
    {
      uuid: 'live-1a',
      parentUuid: 'root',
      type: 'assistant',
      message: { id: 'msg-live', role: 'assistant', content: [{ type: 'text', text: 'Part 1' }] }
    },
    {
      uuid: 'live-1b',
      parentUuid: 'live-1a',
      type: 'assistant',
      message: {
        id: 'msg-live',
        role: 'assistant',
        content: [{ type: 'text', text: 'Part 1 + Part 2' }],
        usage: { input_tokens: 100, output_tokens: 45 }
      }
    },
    { leafUuid: 'live-1b', uuid: 'snap-1', parentUuid: null, type: 'file-history-snapshot', files: {} }
  ]);

  assert.equal(dag.rewindBranches.length, 1);
  assert.equal(dag.rewindBranches[0].abandonedTipUuid, 'dead-1');
  assert.equal(dag.rewindBranches[0].abandonedTokens, 250);
  const assistantSteps = dag.activeBranchSteps.filter((s) => s.message?.role === 'assistant');
  assert.equal(assistantSteps.length, 1);
  assert.equal(assistantSteps[0].message.content[0].text, 'Part 1 + Part 2');
});
