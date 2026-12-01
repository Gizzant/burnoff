import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDatabaseSyncClass } from '../src/storage/sqlite-client.mjs';
import {
  readAntigravityConversationDbMetrics,
  validateAntigravityDbCounters,
  mergeAntigravitySessionSources
} from '../src/storage/telemetry-metrics.mjs';
import { auditClaudeSessions, formatAuditReport } from '../src/cli/audit.mjs';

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

function buildStepMetadataBlob({ createdSec, firstTokenSec = null, finishedSec = null, genIdx = null }) {
  const parts = [];
  if (createdSec != null) parts.push(encodeFieldBytes(1, encodeTimestamp(createdSec, 0)));
  if (firstTokenSec != null) parts.push(encodeFieldBytes(5, encodeTimestamp(firstTokenSec, 0)));
  if (finishedSec != null) parts.push(encodeFieldBytes(6, encodeTimestamp(finishedSec, 0)));
  if (genIdx != null) parts.push(encodeFieldBytes(20, encodeFieldVarint(3, genIdx)));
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

test('P1 Q3: readAntigravityConversationDbMetrics eliminates row.idx misjoins and 4x tool sub-step duplication', () => {
  const DbCtor = getDatabaseSyncClass();
  if (!DbCtor) return;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-p1-dbbug-'));
  try {
    const dbPath = path.join(tmpDir, '11111111-2222-3333-4444-555555555555.db');
    const db = new DbCtor(dbPath);
    db.exec(`
      CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER, PRIMARY KEY (trajectory_id));
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0, metadata BLOB, error_details BLOB);
    `);

    db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, ?, ?)').run(
      'traj-1',
      '11111111-2222-3333-4444-555555555555',
      4,
      19
    );

    // gen_metadata 0, 1, 2
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      buildGenMetadataBlob({ inputTokens: 10_000, outputTokens: 200, cacheReadTokens: 0 })
    );
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      1,
      buildGenMetadataBlob({ inputTokens: 1_200, outputTokens: 300, cacheReadTokens: 10_000 })
    );
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      2,
      buildGenMetadataBlob({ inputTokens: 800, outputTokens: 2_218, cacheReadTokens: 11_400 })
    );

    // idx 0: user prompt (step_type 14), no genIdx
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
      0,
      14,
      1,
      buildStepMetadataBlob({ createdSec: 1795800000, finishedSec: 1795800001 }),
      null
    );
    // idx 1: model turn 0 (step_type 15, genIdx 0, 4s -> 50 tok/s)
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
      1,
      15,
      1,
      buildStepMetadataBlob({ createdSec: 1795800002, firstTokenSec: 1795800003, finishedSec: 1795800006, genIdx: 0 }),
      null
    );
    // idx 2: tool step (step_type 132) with NO genIdx — old code fell back to row.idx=2 and misjoined gen_metadata[2]!
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
      2,
      132,
      1,
      buildStepMetadataBlob({ createdSec: 1795800007, finishedSec: 1795800008 }),
      null
    );
    // idx 4: model turn 1 (step_type 15, genIdx 1, 5s -> 60 tok/s)
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
      4,
      15,
      1,
      buildStepMetadataBlob({ createdSec: 1795800010, firstTokenSec: 1795800011, finishedSec: 1795800015, genIdx: 1 }),
      null
    );
    // idx 5, 6, 7: tool sub-steps (step_type 132) inheriting genIdx=1 — old code counted gen_metadata[1] 4x!
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
      5,
      132,
      1,
      buildStepMetadataBlob({ createdSec: 1795800016, finishedSec: 1795800017, genIdx: 1 }),
      null
    );
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
      6,
      132,
      1,
      buildStepMetadataBlob({ createdSec: 1795800017, finishedSec: 1795800018, genIdx: 1 }),
      null
    );
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
      7,
      132,
      1,
      buildStepMetadataBlob({ createdSec: 1795800018, finishedSec: 1795800019, genIdx: 1 }),
      null
    );
    // idx 8: compaction step (step_type 23)
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
      8,
      23,
      1,
      buildStepMetadataBlob({ createdSec: 1795800020, finishedSec: 1795800021 }),
      null
    );
    // idx 9: model turn 2 (step_type 15, genIdx 2, 22.18s -> 100 tok/s)
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
      9,
      15,
      1,
      buildStepMetadataBlob({ createdSec: 1795800022, firstTokenSec: 1795800023, finishedSec: 1795800044, genIdx: 2 }),
      null
    );
    db.close();

    const dbRes = readAntigravityConversationDbMetrics(dbPath);
    assert.equal(dbRes.ok, true);
    assert.equal(dbRes.trajectoryType, 4);
    assert.equal(dbRes.stepCount, 3);
    assert.deepEqual(
      dbRes.steps.map((s) => s.idx),
      [1, 4, 9]
    );
    assert.equal(dbRes.steps[0].inputTokens, 10_000);
    assert.equal(dbRes.steps[0].tokensPerSec, 50);
    assert.equal(dbRes.steps[1].inputTokens, 1_200);
    assert.equal(dbRes.steps[1].tokensPerSec, 60);
    assert.equal(dbRes.steps[2].hadCompactionBefore, true);
    assert.equal(dbRes.steps[2].outputTokens, 2_218);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1 Q3: merges <uuid>.db + transcript.jsonl 1:1 without summing and falls back on warm-cache sanity failure', () => {
  const DbCtor = getDatabaseSyncClass();
  if (!DbCtor) return;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-p1-merge-'));
  try {
    const homeDir = path.join(tmpDir, 'home');
    const uuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const convDir = path.join(homeDir, '.gemini', 'antigravity', 'conversations');
    const logDir = path.join(homeDir, '.gemini', 'antigravity', 'brain', uuid, '.system_generated', 'logs');
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });

    const dbPath = path.join(convDir, `${uuid}.db`);
    const db = new DbCtor(dbPath);
    db.exec(`
      CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER, PRIMARY KEY (trajectory_id));
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0, metadata BLOB, error_details BLOB);
    `);
    db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, ?, ?)').run('t1', uuid, 4, 19);
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      buildGenMetadataBlob({ inputTokens: 15_000, outputTokens: 200, cacheReadTokens: 0 })
    );
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      1,
      buildGenMetadataBlob({ inputTokens: 1_500, outputTokens: 300, cacheReadTokens: 15_000 })
    );
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
      1,
      15,
      1,
      buildStepMetadataBlob({ createdSec: 1795800000, firstTokenSec: 1795800001, finishedSec: 1795800003, genIdx: 0 }),
      null
    );
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
      4,
      15,
      1,
      buildStepMetadataBlob({ createdSec: 1795800010, firstTokenSec: 1795800011, finishedSec: 1795800014, genIdx: 1 }),
      null
    );
    db.close();

    // Transcript has different fallback counters so we can verify .db wins WITHOUT summing
    const transcriptPath = path.join(logDir, 'transcript.jsonl');
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ type: 'USER_INPUT', step_index: 0, content: 'Fix bug' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          model: 'gemini-4-neon',
          input_tokens: 9_999,
          cache_read_tokens: 0,
          output_tokens: 99,
          tool_calls: [{ name: 'read_file', args: { Path: 'src/a.mjs' } }]
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 4,
          model: 'gemini-4-neon',
          input_tokens: 999,
          cache_read_tokens: 9_999,
          output_tokens: 99
        })
      ].join('\n') + '\n',
      'utf8'
    );

    const audit = auditClaudeSessions({ homeDir, client: 'antigravity', limit: 10 });
    assert.equal(audit.ok, true);
    assert.equal(audit.sessions.length, 1);
    assert.equal(audit.sessions[0].counterSource, 'sqlite_db');
    assert.equal(audit.counterSources.sqlite_db, 1);
    // Exact .db totals (15000 + 1500 = 16500 input, 15000 cacheRead, 500 output) — never summed with transcript!
    assert.equal(audit.totals.inputTokens, 16_500);
    assert.equal(audit.totals.cacheReadTokens, 15_000);
    assert.equal(audit.totals.outputTokens, 500);
    // Timing samples from merged .db are NOT double-counted across session + unmerged DB pass
    assert.equal(audit.telemetry.tpsSampleCount, 2);

    const formatted = formatAuditReport(audit);
    assert.match(formatted, /^Burnoff Session Audit \(1 sessions, 2 steps\)/m);
    assert.match(formatted, /Data Sources\s+: sqlite_db=1, transcript_jsonl=0, transcript_fallback=0/);
    assert.match(formatted, /provider_append_floor \(attributed to upstream\): 1 calls, 1,500 tok/);

    // Sanity check fallback: warm cacheReadTokens exceeding prevPromptPlusOutput * 1.05 + 512
    const badDbRes = {
      ok: true,
      trajectoryType: 4,
      steps: [
        { idx: 1, inputTokens: 1_000, cacheReadTokens: 0, outputTokens: 100 },
        { idx: 4, inputTokens: 500, cacheReadTokens: 50_000, outputTokens: 100 }
      ]
    };
    const sanity = validateAntigravityDbCounters(badDbRes);
    assert.equal(sanity.valid, false);
    assert.equal(sanity.reason, 'warm_cache_invariant_violated');

    const fallback = mergeAntigravitySessionSources({
      sessionId: uuid,
      dbResult: badDbRes,
      transcriptParsed: {
        steps: [
          { stepIndex: 1, freshInputTokens: 1_000, cacheReadTokens: 0, outputTokens: 100 },
          { stepIndex: 4, freshInputTokens: 500, cacheReadTokens: 1_000, outputTokens: 100 }
        ]
      }
    });
    assert.equal(fallback.counterSource, 'transcript_fallback');
    assert.equal(fallback.notices[0].code, 'SQLITE_SANITY_FALLBACK');
    assert.equal(fallback.steps[1].cacheReadTokens, 1_000);
    assert.equal(fallback.steps[1].stepSource, 'transcript_jsonl');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
