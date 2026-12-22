import test from 'node:test';
import assert from 'node:assert/strict';
import { fastestOf } from './timing-budget.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  decodeAntigravityStepMetadata,
  decodeAntigravityGenMetadata,
  discoverAntigravityConversationDbs,
  readAntigravityConversationDbMetrics,
  parseOtelGenAiSpans,
  aggregateTelemetryMetrics
} from '../src/storage/telemetry-metrics.mjs';
import { getDatabaseSyncClass } from '../src/storage/sqlite-client.mjs';
import { auditClaudeSessions, formatAuditReport } from '../src/cli/audit.mjs';
import { renderBurnoffStatusLine } from '../scripts/burnoff-statusline.mjs';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function encodeVarint(num) {
  let n = BigInt(num);
  const bytes = [];
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function encodeFieldVarint(fieldNum, value) {
  return Buffer.concat([encodeVarint((BigInt(fieldNum) << 3n) | 0n), encodeVarint(value)]);
}

function encodeFieldBytes(fieldNum, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  return Buffer.concat([encodeVarint((BigInt(fieldNum) << 3n) | 2n), encodeVarint(buf.length), buf]);
}

function encodeTimestamp(sec, ns = 0) {
  return Buffer.concat([encodeFieldVarint(1, sec), encodeFieldVarint(2, ns)]);
}

function buildStepMetadataBlob({
  createdSec,
  createdNs = 0,
  firstTokenSec = null,
  firstTokenNs = 0,
  finishedSec = null,
  finishedNs = 0,
  genIdx = null
}) {
  const parts = [];
  if (createdSec != null) {
    parts.push(encodeFieldBytes(1, encodeTimestamp(createdSec, createdNs)));
  }
  if (firstTokenSec != null) {
    parts.push(encodeFieldBytes(5, encodeTimestamp(firstTokenSec, firstTokenNs)));
  }
  if (finishedSec != null) {
    parts.push(encodeFieldBytes(6, encodeTimestamp(finishedSec, finishedNs)));
  }
  if (genIdx != null) {
    parts.push(encodeFieldBytes(20, encodeFieldVarint(3, genIdx)));
  }
  return Buffer.concat(parts);
}

function buildGenMetadataBlob({ inputTokens = 0, outputTokens = 0, cacheReadTokens = 0 }) {
  const inner = Buffer.concat([
    encodeFieldVarint(2, inputTokens),
    encodeFieldVarint(3, outputTokens),
    encodeFieldVarint(5, cacheReadTokens)
  ]);
  return encodeFieldBytes(1, encodeFieldBytes(4, inner));
}

test('Rank 6 protobuf decoder: extracts real TTFT/duration and returns null when finish timestamps are absent', () => {
  const fullBlob = buildStepMetadataBlob({
    createdSec: 1795800000,
    createdNs: 100_000_000,
    firstTokenSec: 1795800000,
    firstTokenNs: 520_000_000,
    finishedSec: 1795800002,
    finishedNs: 600_000_000,
    genIdx: 7
  });
  const decoded = decodeAntigravityStepMetadata(fullBlob);
  assert.equal(decoded.genMetadataIdx, 7);
  assert.equal(decoded.ttftMs, 420);
  assert.equal(decoded.durationMs, 2500);

  const missingFinishBlob = buildStepMetadataBlob({
    createdSec: 1795800000,
    createdNs: 0,
    genIdx: 3
  });
  const missingDecoded = decodeAntigravityStepMetadata(missingFinishBlob);
  assert.equal(missingDecoded.genMetadataIdx, 3);
  assert.equal(missingDecoded.durationMs, null);
  assert.equal(missingDecoded.ttftMs, null);

  const genDecoded = decodeAntigravityGenMetadata(
    buildGenMetadataBlob({ inputTokens: 1200, outputTokens: 250, cacheReadTokens: 18000 })
  );
  assert.deepEqual(genDecoded, {
    inputTokens: 1200,
    outputTokens: 250,
    cacheReadTokens: 18000
  });
});

test('Rank 6 OTel ingestion: parses OTLP and flat gen_ai.usage.* spans into burnoff audit cleanly', () => {
  const tmpDir = makeTmpDir('burnoff-rank6-otel-');
  const homeDir = path.join(tmpDir, 'home');
  const projectsDir = path.join(homeDir, '.claude', 'projects', 'demo');
  fs.mkdirSync(projectsDir, { recursive: true });

  fs.writeFileSync(
    path.join(projectsDir, 'sess-otel.jsonl'),
    [
      JSON.stringify({
        type: 'user',
        uuid: 'u1',
        message: { role: 'user', content: 'Analyze telemetry' }
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        timestamp: '2026-11-27T12:00:00.000Z',
        firstTokenAt: '2026-11-27T12:00:00.400Z',
        finishedAt: '2026-11-27T12:00:02.400Z',
        message: {
          id: 'msg-1',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'Done' }],
          usage: {
            input_tokens: 500,
            cache_read_input_tokens: 10000,
            output_tokens: 240
          }
        }
      })
    ].join('\n') + '\n',
    'utf8'
  );

  const otelPath = path.join(tmpDir, 'otel-spans.json');
  fs.writeFileSync(
    otelPath,
    JSON.stringify({
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  name: 'gen_ai.chat',
                  startTimeUnixNano: '1795800000000000000',
                  endTimeUnixNano: '1795800002000000000',
                  attributes: [
                    { key: 'gen_ai.usage.input_tokens', value: { intValue: '800' } },
                    { key: 'gen_ai.usage.output_tokens', value: { intValue: '160' } },
                    { key: 'gen_ai.usage.cache_read.input_tokens', value: { intValue: '12000' } },
                    { key: 'gen_ai.usage.cache_creation.input_tokens', value: { intValue: '400' } },
                    { key: 'gen_ai.server.time_to_first_token', value: { doubleValue: 0.44 } },
                    { key: 'gen_ai.response.model', value: { stringValue: 'claude-sonnet-5-5' } }
                  ]
                }
              ]
            }
          ]
        }
      ]
    }),
    'utf8'
  );

  const parsedOtel = parseOtelGenAiSpans(otelPath);
  assert.equal(parsedOtel.summary.spanCount, 1);
  assert.equal(parsedOtel.spans[0].durationMs, 2000);
  assert.equal(parsedOtel.spans[0].ttftMs, 440);
  assert.equal(parsedOtel.spans[0].tokensPerSec, 80);

  const report = auditClaudeSessions({ homeDir, client: 'claude', otelPath });
  assert.equal(report.telemetry.otel.spanCount, 1);
  assert.equal(report.telemetry.otel.inputTokens, 800);
  assert.equal(report.telemetry.otel.outputTokens, 160);
  assert.equal(report.telemetry.medianTtftMs, 420);
  assert.equal(report.telemetry.medianTokensPerSec, 90);

  const formatted = formatAuditReport(report);
  assert.match(formatted, /Performance\s+: TTFT p50=420ms \| 90\.0 tok\/s \(p50\) \| OTel gen_ai spans=1/);
  const perfLine = formatted.split(/\r?\n/).find((l) => l.includes('Performance')) || '';
  assert.ok(!perfLine.includes('\u2014'));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Rank 6 zero fabrication: omits Performance metrics when step timestamps are absent', () => {
  const tmpDir = makeTmpDir('burnoff-rank6-nofab-');
  const homeDir = path.join(tmpDir, 'home');
  const projectsDir = path.join(homeDir, '.claude', 'projects', 'demo');
  fs.mkdirSync(projectsDir, { recursive: true });

  fs.writeFileSync(
    path.join(projectsDir, 'sess-notime.jsonl'),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a1',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'Ok' }],
        usage: { input_tokens: 100, output_tokens: 50 }
      }
    }) + '\n',
    'utf8'
  );

  const report = auditClaudeSessions({ homeDir, client: 'claude' });
  assert.equal(report.telemetry.medianTtftMs, null);
  assert.equal(report.telemetry.medianTokensPerSec, null);
  assert.equal(report.telemetry.otel.spanCount, 0);
  const formatted = formatAuditReport(report);
  assert.ok(!formatted.includes('Performance'));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Rank 6 statusline: preserves exact baseline format and renders live TTFT and tok/s when supplied', () => {
  const tmpDir = makeTmpDir('burnoff-rank6-status-');
  const baseline = renderBurnoffStatusLine({}, { cwd: tmpDir, homeDir: tmpDir });
  assert.equal(baseline, '[COACH] burnoff | 7d saved: 0 tok | guards: 0');

  const withMetrics = renderBurnoffStatusLine(
    {
      telemetry: { ttft_ms: 420, tokens_per_sec: 68.4 }
    },
    { cwd: tmpDir, homeDir: tmpDir }
  );
  assert.equal(withMetrics, '[COACH] burnoff | 7d saved: 0 tok | guards: 0 | ttft: 420ms | 68.4 tok/s');

  const withNullMetrics = renderBurnoffStatusLine(
    {
      telemetry: { ttft_ms: null, tokens_per_sec: null }
    },
    { cwd: tmpDir, homeDir: tmpDir }
  );
  assert.equal(withNullMetrics, baseline);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Rank 6 benchmark: reads 50 Antigravity conversation DBs cleanly and stays fast on decode/aggregation', () => {
  const tmpDir = makeTmpDir('burnoff-rank6-bench50-');
  const stepBlob = buildStepMetadataBlob({
    createdSec: 1795800000,
    createdNs: 0,
    firstTokenSec: 1795800000,
    firstTokenNs: 350_000_000,
    finishedSec: 1795800002,
    finishedNs: 0,
    genIdx: 1
  });
  const genBlob = buildGenMetadataBlob({ inputTokens: 1000, outputTokens: 200, cacheReadTokens: 8000 });

  const { elapsedMs: decodeElapsedMs, result: aggBench } = fastestOf(() => {
    const syntheticDbSteps = [];
    for (let i = 0; i < 50; i += 1) {
      const s = decodeAntigravityStepMetadata(stepBlob);
      const g = decodeAntigravityGenMetadata(genBlob);
      syntheticDbSteps.push({
        durationMs: s.durationMs,
        ttftMs: s.ttftMs,
        tokensPerSec: Number((g.outputTokens / (s.durationMs / 1000)).toFixed(2))
      });
    }
    return aggregateTelemetryMetrics({ antigravityDbSteps: syntheticDbSteps, antigravityDbsScanned: 50 });
  }, 15);
  assert.equal(aggBench.medianTtftMs, 350);
  assert.equal(aggBench.medianTokensPerSec, 100);
  assert.ok(
    decodeElapsedMs < 15,
    `Expected 50-DB decode+aggregate overhead < 15ms, got ${decodeElapsedMs.toFixed(2)}ms`
  );

  const DbCtor = getDatabaseSyncClass();
  if (DbCtor) {
    const convDir = path.join(tmpDir, '.gemini', 'antigravity', 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    for (let i = 0; i < 50; i += 1) {
      const dbPath = path.join(convDir, `conv-${String(i).padStart(2, '0')}.db`);
      const db = new DbCtor(dbPath);
      db.exec(
        'CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);'
      );
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(1, genBlob);
      db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(1, stepBlob);
      db.close();
    }

    const dbFiles = discoverAntigravityConversationDbs({ homeDir: tmpDir, maxDbs: 50 });
    assert.equal(dbFiles.length, 50);

    const dbSteps = [];
    for (const dbFile of dbFiles) {
      const res = readAntigravityConversationDbMetrics(dbFile);
      assert.equal(res.ok, true);
      dbSteps.push(...res.steps);
    }
    assert.equal(dbSteps.length, 50);
    assert.equal(dbSteps[0].ttftMs, 350);
    assert.equal(dbSteps[0].tokensPerSec, 100);
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
