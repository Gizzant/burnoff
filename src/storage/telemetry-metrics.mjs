/**
 * @file src/storage/telemetry-metrics.mjs
 * Read-only TTFT, tokens/sec (`tok/s`), Antigravity SQLite step-metadata protobuf,
 * and `gen_ai.usage.*` OpenTelemetry span extraction for `burnoff audit` and statusline.
 * Strictly read-only: zero network calls, zero binary patching, zero fabricated timings.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getHomeDir } from '../config/paths.mjs';
import { getDatabaseSyncClass } from './sqlite-client.mjs';
import { noteSuppressed } from './diagnostics.mjs';

function readVarintBigInt(buf, startOffset, endOffset) {
  let result = 0n;
  let shift = 0n;
  let offset = startOffset;
  while (offset < endOffset) {
    const byte = buf[offset++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: offset, ok: true };
    }
    shift += 7n;
    if (shift > 63n) {
      return { value: 0n, nextOffset: endOffset, ok: false };
    }
  }
  return { value: 0n, nextOffset: endOffset, ok: false };
}

function iterateProtobufFields(buf, startOffset = 0, endOffset = buf?.length ?? 0, onField) {
  if (!buf || typeof buf.length !== 'number') return;
  let offset = Math.max(0, startOffset);
  const limit = Math.min(buf.length, endOffset);

  while (offset < limit) {
    const tagRes = readVarintBigInt(buf, offset, limit);
    if (!tagRes.ok || tagRes.value <= 0n) break;
    offset = tagRes.nextOffset;
    const fieldNumber = Number(tagRes.value >> 3n);
    const wireType = Number(tagRes.value & 7n);

    if (wireType === 0) {
      const valRes = readVarintBigInt(buf, offset, limit);
      if (!valRes.ok) break;
      offset = valRes.nextOffset;
      onField(fieldNumber, wireType, valRes.value, null);
    } else if (wireType === 1) {
      if (offset + 8 > limit) break;
      offset += 8;
    } else if (wireType === 2) {
      const lenRes = readVarintBigInt(buf, offset, limit);
      if (!lenRes.ok) break;
      const len = Number(lenRes.value);
      offset = lenRes.nextOffset;
      if (!Number.isFinite(len) || len < 0 || offset + len > limit) break;
      const sliceEnd = offset + len;
      onField(fieldNumber, wireType, null, { buf, start: offset, end: sliceEnd });
      offset = sliceEnd;
    } else if (wireType === 5) {
      if (offset + 4 > limit) break;
      offset += 4;
    } else {
      break;
    }
  }
}

function decodeProtoTimestampMs(buf, start, end) {
  let seconds = null;
  let nanos = 0;
  iterateProtobufFields(buf, start, end, (fieldNumber, wireType, varintVal) => {
    if (wireType !== 0) return;
    if (fieldNumber === 1) seconds = Number(varintVal);
    else if (fieldNumber === 2) nanos = Number(varintVal);
  });
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;
  const safeNanos = Number.isFinite(nanos) && nanos >= 0 ? nanos : 0;
  return Number((seconds * 1000 + safeNanos / 1_000_000).toFixed(3));
}

function toUint8View(blob) {
  if (!blob) return null;
  if (Buffer.isBuffer(blob)) return blob;
  if (blob instanceof Uint8Array) return blob;
  if (ArrayBuffer.isView(blob)) return new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength);
  if (blob instanceof ArrayBuffer) return new Uint8Array(blob);
  return null;
}

/**
 * Decodes Antigravity `steps.metadata` protobuf BLOB:
 * - field `1`: created timestamp (`1.1` sec, `1.2` ns)
 * - field `5`: optional first-token timestamp (`5.1` sec, `5.2` ns)
 * - field `6`: finished timestamp (`6.1` sec, `6.2` ns)
 * - field `20.3`: `gen_metadata.idx`
 * Never fabricates timings; returns `null` when timestamps are absent.
 */
export function decodeAntigravityStepMetadata(blob) {
  const bytes = toUint8View(blob);
  if (!bytes || bytes.length === 0) {
    return {
      createdMs: null,
      firstTokenMs: null,
      finishedMs: null,
      durationMs: null,
      ttftMs: null,
      genMetadataIdx: null
    };
  }

  let createdMs = null;
  let firstTokenMs = null;
  let finishedMs = null;
  let genMetadataIdx = null;

  iterateProtobufFields(bytes, 0, bytes.length, (fieldNumber, wireType, _varint, span) => {
    if (wireType !== 2 || !span) return;
    if (fieldNumber === 1) {
      createdMs = decodeProtoTimestampMs(span.buf, span.start, span.end);
    } else if (fieldNumber === 5) {
      firstTokenMs = decodeProtoTimestampMs(span.buf, span.start, span.end);
    } else if (fieldNumber === 6) {
      finishedMs = decodeProtoTimestampMs(span.buf, span.start, span.end);
    } else if (fieldNumber === 20) {
      iterateProtobufFields(span.buf, span.start, span.end, (subField, subWire, subVarint) => {
        if (subField === 3 && subWire === 0) {
          genMetadataIdx = Number(subVarint);
        }
      });
    }
  });

  const durationMs =
    createdMs !== null && finishedMs !== null && finishedMs > createdMs
      ? Number((finishedMs - createdMs).toFixed(2))
      : null;

  const ttftMs =
    createdMs !== null &&
    firstTokenMs !== null &&
    firstTokenMs >= createdMs &&
    (finishedMs === null || firstTokenMs <= finishedMs)
      ? Number((firstTokenMs - createdMs).toFixed(2))
      : null;

  return {
    createdMs,
    firstTokenMs,
    finishedMs,
    durationMs,
    ttftMs,
    genMetadataIdx
  };
}

/**
 * Decodes Antigravity `gen_metadata.data` protobuf BLOB:
 * - `1.4.2`: uncached input tokens
 * - `1.4.3`: output tokens
 * - `1.4.5`: cache-read input tokens
 */
export function decodeAntigravityGenMetadata(blob) {
  const bytes = toUint8View(blob);
  const out = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0
  };
  if (!bytes || bytes.length === 0) return out;

  iterateProtobufFields(bytes, 0, bytes.length, (f1, w1, _v1, span1) => {
    if (f1 !== 1 || w1 !== 2 || !span1) return;
    iterateProtobufFields(span1.buf, span1.start, span1.end, (f2, w2, _v2, span2) => {
      if (f2 !== 4 || w2 !== 2 || !span2) return;
      iterateProtobufFields(span2.buf, span2.start, span2.end, (f3, w3, v3) => {
        if (w3 !== 0) return;
        const n = Number(v3);
        if (!Number.isFinite(n) || n < 0) return;
        if (f3 === 2) out.inputTokens = n;
        else if (f3 === 3) out.outputTokens = n;
        else if (f3 === 5) out.cacheReadTokens = n;
      });
    });
  });

  return out;
}

/**
 * Discovers local Antigravity conversation `.db` files strictly read-only.
 */
export function discoverAntigravityConversationDbs({
  homeDir = getHomeDir(),
  conversationDirs = null,
  maxDbs = 50
} = {}) {
  const dirs = Array.isArray(conversationDirs)
    ? conversationDirs
    : [
        path.join(homeDir, '.gemini', 'antigravity', 'conversations'),
        path.join(homeDir, '.gemini', 'antigravity-cli', 'conversations'),
        path.join(homeDir, '.gemini', 'antigravity-ide', 'conversations')
      ];

  const found = [];
  const seen = new Set();

  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      noteSuppressed('telemetry-metrics:readdirConv', err);
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !/\.db$/i.test(ent.name)) continue;
      const fullPath = path.resolve(dir, ent.name);
      if (seen.has(fullPath)) continue;
      seen.add(fullPath);
      try {
        const st = fs.statSync(fullPath);
        if (!st.isFile() || st.size === 0) continue;
        found.push({ dbPath: fullPath, mtimeMs: st.mtimeMs });
      } catch (err) {
        noteSuppressed('telemetry-metrics:statConvDb', err);
      }
    }
  }

  found.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  const cap = Math.max(1, Number(maxDbs) || 50);
  return found.slice(0, cap).map((x) => x.dbPath);
}

function decodeErrorDetailsText(blob) {
  const bytes = toUint8View(blob);
  if (!bytes || bytes.length === 0) return null;
  const text = Buffer.from(bytes)
    .toString('utf8')
    .replace(/[^\x20-\x7e\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text ? text.slice(0, 500) : null;
}

/** @param {any} db @param {string} defaultSessionId */
function readAntigravityDbMetaAndGenMap(db, defaultSessionId) {
  let sessionId = defaultSessionId;
  let trajectoryType = null;
  try {
    const metaRow = db
      .prepare('SELECT trajectory_id, cascade_id, trajectory_type, source FROM trajectory_meta LIMIT 1')
      .get();
    if (metaRow) {
      if (metaRow.cascade_id) sessionId = String(metaRow.cascade_id);
      if (metaRow.trajectory_type !== undefined && metaRow.trajectory_type !== null) {
        const tt = Number(metaRow.trajectory_type);
        if (Number.isFinite(tt)) trajectoryType = tt;
      }
    }
  } catch (err) {
    noteSuppressed('telemetry-metrics:readTrajectoryMeta', err);
  }
  const genMap = new Map();
  try {
    const genRows = db.prepare('SELECT idx, data FROM gen_metadata WHERE data IS NOT NULL').all();
    for (const row of genRows) {
      genMap.set(Number(row.idx), decodeAntigravityGenMetadata(row.data));
    }
  } catch (err) {
    noteSuppressed('telemetry-metrics:readGenMetadata', err);
  }
  return { sessionId, trajectoryType, genMap };
}

/** @param {any} db */
function inspectAntigravityStepsSchema(db) {
  const colNames = new Set();
  try {
    const cols = db.prepare('PRAGMA table_info(steps)').all();
    for (const col of cols) {
      if (col?.name) colNames.add(String(col.name));
    }
  } catch (err) {
    noteSuppressed('telemetry-metrics:pragmaTableInfo', err);
  }
  return {
    colNames,
    hasIdx: colNames.has('idx'),
    hasMetadata: colNames.has('metadata'),
    hasStepType: colNames.has('step_type'),
    hasStatus: colNames.has('status'),
    hasErrorDetails: colNames.has('error_details')
  };
}

/** @param {any[]} stepRows @param {any} schema @param {Map<number, any>} genMap @param {number|null} trajectoryType */
function decodeAntigravityStepRows(stepRows, schema, genMap, trajectoryType) {
  const steps = [];
  const seenGenIdx = new Set();
  const compactionStepIndices = [];
  const errorSteps = [];
  let pendingCompaction = false;

  for (const row of stepRows) {
    const rowIdx = Number(row.idx);
    const meta = decodeAntigravityStepMetadata(row.metadata);
    const stepType =
      schema.hasStepType && row.step_type !== undefined && row.step_type !== null ? Number(row.step_type) : null;
    const status = schema.hasStatus && row.status !== undefined && row.status !== null ? Number(row.status) : null;
    const errorDetailsText = schema.hasErrorDetails ? decodeErrorDetailsText(row.error_details) : null;

    if (stepType === 23) {
      compactionStepIndices.push(rowIdx);
      pendingCompaction = true;
      continue;
    }
    const isModelStep = schema.hasStepType ? stepType === 15 : meta.genMetadataIdx !== null;
    if (!isModelStep) {
      if (errorDetailsText) errorSteps.push({ idx: rowIdx, stepType, status, errorDetailsText });
      continue;
    }

    let gen = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
    if (meta.genMetadataIdx !== null && !seenGenIdx.has(meta.genMetadataIdx)) {
      seenGenIdx.add(meta.genMetadataIdx);
      gen = genMap.get(meta.genMetadataIdx) || gen;
    }
    const tokensPerSec =
      meta.durationMs !== null && meta.durationMs > 0 && gen.outputTokens > 0
        ? Number((gen.outputTokens / (meta.durationMs / 1000)).toFixed(2))
        : null;
    steps.push({
      idx: rowIdx,
      stepIndex: rowIdx,
      stepType,
      status,
      errorDetailsText,
      trajectoryType,
      hadCompactionBefore: pendingCompaction,
      genMetadataIdx: meta.genMetadataIdx,
      createdMs: meta.createdMs,
      firstTokenMs: meta.firstTokenMs,
      finishedMs: meta.finishedMs,
      durationMs: meta.durationMs,
      ttftMs: meta.ttftMs,
      inputTokens: gen.inputTokens,
      outputTokens: gen.outputTokens,
      cacheReadTokens: gen.cacheReadTokens,
      tokensPerSec
    });
    pendingCompaction = false;
  }
  return { steps, compactionStepIndices, errorSteps };
}

/** @param {string} resolved @param {any} DbCtor */
function openReadOnlyAntigravityDb(resolved, DbCtor) {
  const db = new DbCtor(resolved, { readOnly: true });
  try {
    db.exec?.('PRAGMA busy_timeout = 3000;');
  } catch (err) {
    noteSuppressed('telemetry-metrics:pragmaBusyTimeout', err);
  }
  return db;
}

/**
 * Reads an Antigravity conversation SQLite `.db` strictly read-only to extract
 * step `durationMs`, `ttftMs`, token counts, and `tokensPerSec`.
 */
export function readAntigravityConversationDbMetrics(dbPath, options = {}) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { ok: false, reason: 'missing_db', dbPath: dbPath || '', stepCount: 0, steps: [] };
  }
  const resolved = path.resolve(dbPath);
  const DbCtor = options.DatabaseSyncClass !== undefined ? options.DatabaseSyncClass : getDatabaseSyncClass();
  if (!DbCtor) {
    return { ok: false, reason: 'sqlite_unavailable', dbPath: resolved, stepCount: 0, steps: [] };
  }

  let db = null;
  try {
    db = openReadOnlyAntigravityDb(resolved, DbCtor);
    const { sessionId, trajectoryType, genMap } = readAntigravityDbMetaAndGenMap(db, path.basename(resolved, '.db'));
    const schema = inspectAntigravityStepsSchema(db);
    if (schema.colNames.size === 0 || !schema.hasIdx || !schema.hasMetadata) {
      return {
        ok: false,
        reason: 'schema_changed_fallback',
        telemetryStatus: 'schema_changed_fallback',
        dbPath: resolved,
        sessionId,
        stepCount: 0,
        steps: []
      };
    }

    const selectCols = ['idx', 'metadata'];
    if (schema.hasStepType) selectCols.push('step_type');
    if (schema.hasStatus) selectCols.push('status');
    if (schema.hasErrorDetails) selectCols.push('error_details');
    const stepRows = db
      .prepare(`SELECT ${selectCols.join(', ')} FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC`)
      .all();
    const { steps, compactionStepIndices, errorSteps } = decodeAntigravityStepRows(
      stepRows,
      schema,
      genMap,
      trajectoryType
    );

    const hasNoDecodedRows = steps.length === 0 && compactionStepIndices.length === 0 && errorSteps.length === 0;
    if (stepRows.length > 0 && hasNoDecodedRows && schema.hasStepType) {
      return {
        ok: false,
        reason: 'schema_changed_fallback',
        telemetryStatus: 'schema_changed_fallback',
        dbPath: resolved,
        sessionId,
        trajectoryType,
        stepCount: 0,
        steps: []
      };
    }

    return {
      ok: true,
      telemetryStatus: 'ok',
      dbPath: resolved,
      sessionId,
      trajectoryType,
      hasStepType: schema.hasStepType,
      totalRawStepRows: stepRows.length,
      compactionStepIndices,
      errorSteps,
      stepCount: steps.length,
      steps
    };
  } catch (err) {
    return { ok: false, reason: err?.message || 'sqlite_read_error', dbPath: resolved, stepCount: 0, steps: [] };
  } finally {
    if (db && typeof db.close === 'function') {
      try {
        db.close();
      } catch (closeErr) {
        noteSuppressed('telemetry-metrics:closeDb', closeErr);
      }
    }
  }
}

const MAX_SANITY_STEP_TOKENS = 50_000_000;

/**
 * Validates Antigravity SQLite decoded counters against non-negative bounds and the
 * warm-cache invariant (`cacheReadTokens <= prevPromptPlusOutput * 1.05 + 512`).
 */
export function validateAntigravityDbCounters(dbResult) {
  if (!dbResult || !dbResult.ok) {
    return { valid: false, reason: dbResult?.reason || 'sqlite_unreadable' };
  }
  const steps = Array.isArray(dbResult.steps) ? dbResult.steps : [];
  if (steps.length === 0) {
    return { valid: false, reason: 'empty_db_steps' };
  }

  let totalNonZero = 0;
  for (let i = 0; i < steps.length; i += 1) {
    const st = steps[i] || {};
    for (const field of ['inputTokens', 'cacheReadTokens', 'outputTokens']) {
      const val = Number(st[field]);
      if (!Number.isFinite(val) || !Number.isInteger(val) || val < 0 || val > MAX_SANITY_STEP_TOKENS) {
        return { valid: false, reason: `invalid_${field}`, stepIndex: st.idx ?? i, value: st[field] };
      }
      totalNonZero += val;
    }
    if (i > 0 && st.cacheReadTokens > 0) {
      const prev = steps[i - 1];
      const prevPromptPlusOutput =
        Number(prev.inputTokens || 0) + Number(prev.cacheReadTokens || 0) + Number(prev.outputTokens || 0);
      const maxAllowed = prevPromptPlusOutput * 1.05 + 512;
      if (prevPromptPlusOutput > 0 && st.cacheReadTokens > maxAllowed) {
        return {
          valid: false,
          reason: 'warm_cache_invariant_violated',
          stepIndex: st.idx ?? i,
          cacheReadTokens: st.cacheReadTokens,
          maxAllowed: Math.round(maxAllowed)
        };
      }
    }
  }

  if (totalNonZero === 0) {
    return { valid: false, reason: 'all_zero_db_counters' };
  }

  return { valid: true, reason: null };
}

/**
 * Safely merges Antigravity `<uuid>.db` counters/timings with `transcript.jsonl` metadata
 * using field-level single-source authority (never sums `.db` and `.jsonl` counters).
 */
export function mergeAntigravitySessionSources({
  sessionId = 'antigravity-session',
  dbResult = null,
  transcriptParsed = null
} = {}) {
  const transcriptSteps = Array.isArray(transcriptParsed?.steps) ? transcriptParsed.steps : [];

  if (!dbResult || dbResult.reason === 'missing_db') {
    return {
      counterSource: 'transcript_jsonl',
      trajectoryType: null,
      notices: [],
      steps: transcriptSteps.map((s) => ({ ...s, stepSource: 'transcript_jsonl' }))
    };
  }

  const sanity = validateAntigravityDbCounters(dbResult);
  if (!sanity.valid) {
    const reason = sanity.reason || dbResult.reason || 'sqlite_unreadable';
    return {
      counterSource: 'transcript_fallback',
      trajectoryType: dbResult?.trajectoryType ?? null,
      notices: [
        {
          code: 'SQLITE_SANITY_FALLBACK',
          sessionId,
          reason,
          message: `Antigravity SQLite counters failed sanity check (${reason}) for session ${sessionId}; fell back to transcript.jsonl.`
        }
      ],
      steps: transcriptSteps.map((s) => ({ ...s, stepSource: 'transcript_jsonl' }))
    };
  }

  const transcriptByIdx = new Map();
  for (const ts of transcriptSteps) {
    if (ts && Number.isFinite(Number(ts.stepIndex))) {
      transcriptByIdx.set(Number(ts.stepIndex), ts);
    }
  }
  const consumed = new Set();
  const mergedSteps = [];

  for (const dbStep of dbResult.steps) {
    const stepIdx = Number(dbStep.idx);
    const tStep = transcriptByIdx.get(stepIdx) || null;
    if (tStep) consumed.add(stepIdx);

    const thinkingTokens = Number(tStep?.thinkingTokens || 0);
    const createdAt = dbStep.createdMs != null ? new Date(dbStep.createdMs).toISOString() : (tStep?.createdAt ?? null);
    const finishedAt =
      dbStep.finishedMs != null ? new Date(dbStep.finishedMs).toISOString() : (tStep?.finishedAt ?? null);

    mergedSteps.push({
      ...(tStep || {}),
      stepIndex: stepIdx,
      type: tStep?.type || 'assistant',
      rawType: tStep?.rawType || 'PLANNER_RESPONSE',
      client: 'antigravity',
      entrypoint: tStep?.entrypoint || 'antigravity',
      createdAt,
      finishedAt,
      createdMs: dbStep.createdMs,
      firstTokenMs: dbStep.firstTokenMs,
      finishedMs: dbStep.finishedMs,
      durationMs: dbStep.durationMs,
      ttftMs: dbStep.ttftMs,
      tokensPerSec: dbStep.tokensPerSec,
      stepType: dbStep.stepType,
      status: dbStep.status,
      trajectoryType: dbStep.trajectoryType,
      hadCompactionBefore: Boolean(dbStep.hadCompactionBefore || tStep?.hadCompactionBefore),
      model: tStep?.model || null,
      label: tStep?.label || null,
      toolCalls: Array.isArray(tStep?.toolCalls) ? tStep.toolCalls : [],
      errorText: tStep?.errorText || dbStep.errorDetailsText || null,
      freshInputTokens: dbStep.inputTokens,
      inputTokens: dbStep.inputTokens,
      cacheReadTokens: dbStep.cacheReadTokens,
      cacheCreationTokens: 0,
      outputTokens: dbStep.outputTokens,
      thinkingTokens,
      totalPromptTokens: dbStep.inputTokens + dbStep.cacheReadTokens,
      tokenUsage: {
        freshInputTokens: dbStep.inputTokens,
        inputTokens: dbStep.inputTokens,
        cacheReadTokens: dbStep.cacheReadTokens,
        cacheCreationTokens: 0,
        outputTokens: dbStep.outputTokens,
        thinkingTokens
      },
      stepSource: tStep ? 'merged' : 'sqlite_db'
    });
  }

  for (const ts of transcriptSteps) {
    const idx = Number(ts?.stepIndex);
    if (!Number.isFinite(idx) || !consumed.has(idx)) {
      mergedSteps.push({ ...ts, stepSource: 'transcript_jsonl' });
    }
  }

  mergedSteps.sort((a, b) => Number(a.stepIndex ?? 0) - Number(b.stepIndex ?? 0));

  return {
    counterSource: 'sqlite_db',
    trajectoryType: dbResult.trajectoryType ?? null,
    notices: [],
    steps: mergedSteps
  };
}

function readAttrValue(val) {
  if (val === null || val === undefined) return undefined;
  if (typeof val !== 'object') return val;
  if (val.intValue !== undefined) return Number(val.intValue);
  if (val.doubleValue !== undefined) return Number(val.doubleValue);
  if (val.stringValue !== undefined) return val.stringValue;
  if (val.boolValue !== undefined) return Boolean(val.boolValue);
  return undefined;
}

function extractSpanAttributes(span = {}) {
  const map = {};
  if (Array.isArray(span.attributes)) {
    for (const entry of span.attributes) {
      if (entry && typeof entry.key === 'string') {
        const parsed = readAttrValue(entry.value);
        if (parsed !== undefined) map[entry.key] = parsed;
      }
    }
  } else if (span.attributes && typeof span.attributes === 'object') {
    for (const [k, v] of Object.entries(span.attributes)) {
      map[k] = readAttrValue(v) ?? v;
    }
  }
  for (const [k, v] of Object.entries(span)) {
    if (k.startsWith('gen_ai.')) {
      map[k] = v;
    }
  }
  return map;
}

function collectRawOtelSpans(parsed) {
  const out = [];
  if (!parsed || typeof parsed !== 'object') return out;
  if (Array.isArray(parsed)) {
    for (const item of parsed) out.push(...collectRawOtelSpans(item));
    return out;
  }
  if (Array.isArray(parsed.resourceSpans)) {
    for (const rs of parsed.resourceSpans) {
      const scopeLists = rs?.scopeSpans || rs?.instrumentationLibrarySpans || [];
      for (const ss of scopeLists) {
        if (Array.isArray(ss?.spans)) {
          out.push(...ss.spans);
        }
      }
    }
  }
  if (Array.isArray(parsed.spans)) {
    out.push(...parsed.spans);
  }
  if (parsed.attributes || Object.keys(parsed).some((k) => k.startsWith('gen_ai.'))) {
    out.push(parsed);
  }
  return out;
}

function parseFiniteNonNeg(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parseFinitePos(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function normalizeOtelGenAiSpan(rawSpan) {
  const attrs = extractSpanAttributes(rawSpan);
  const hasGenAiAttr = Object.keys(attrs).some(
    (k) =>
      k.startsWith('gen_ai.usage.') ||
      k === 'gen_ai.server.time_to_first_token' ||
      k === 'gen_ai.client.time_to_first_token' ||
      k === 'gen_ai.server.time_to_first_token_ms' ||
      k === 'gen_ai.client.operation.duration'
  );
  if (!hasGenAiAttr) return null;

  const inputTokens = parseFiniteNonNeg(attrs['gen_ai.usage.input_tokens']) ?? 0;
  const outputTokens = parseFiniteNonNeg(attrs['gen_ai.usage.output_tokens']) ?? 0;
  const cacheReadTokens =
    parseFiniteNonNeg(attrs['gen_ai.usage.cache_read.input_tokens'] ?? attrs['gen_ai.usage.cache_read_input_tokens']) ??
    0;
  const cacheCreationTokens =
    parseFiniteNonNeg(
      attrs['gen_ai.usage.cache_creation.input_tokens'] ?? attrs['gen_ai.usage.cache_creation_input_tokens']
    ) ?? 0;
  const model = attrs['gen_ai.response.model'] || attrs['gen_ai.request.model'] || null;

  let durationMs = null;
  if (rawSpan.startTimeUnixNano !== undefined && rawSpan.endTimeUnixNano !== undefined) {
    try {
      const startNs = BigInt(String(rawSpan.startTimeUnixNano));
      const endNs = BigInt(String(rawSpan.endTimeUnixNano));
      if (endNs > startNs) {
        durationMs = Number((Number(endNs - startNs) / 1_000_000).toFixed(2));
      }
    } catch (err) {
      noteSuppressed('telemetry-metrics:parseNanoBigInt', err);
    }
  }
  if (durationMs === null) {
    const opSec = parseFinitePos(attrs['gen_ai.client.operation.duration']);
    if (opSec !== null) {
      durationMs = Number((opSec * 1000).toFixed(2));
    } else {
      durationMs = parseFinitePos(rawSpan.durationMs ?? rawSpan.duration_ms);
    }
  }

  let ttftMs;
  const ttftSec = parseFinitePos(
    attrs['gen_ai.server.time_to_first_token'] ?? attrs['gen_ai.client.time_to_first_token']
  );
  if (ttftSec !== null) {
    ttftMs = Number((ttftSec * 1000).toFixed(2));
  } else {
    ttftMs = parseFinitePos(attrs['gen_ai.server.time_to_first_token_ms'] ?? rawSpan.ttftMs ?? rawSpan.ttft_ms);
  }

  const tokensPerSec =
    durationMs !== null && durationMs > 0 && outputTokens > 0
      ? Number((outputTokens / (durationMs / 1000)).toFixed(2))
      : null;

  const costUsd = parseFinitePos(
    attrs['gen_ai.usage.cost'] ?? attrs['gen_ai.usage.cost_usd'] ?? attrs['cost_usd'] ?? rawSpan.costUsd
  );

  return {
    name: rawSpan.name ? String(rawSpan.name) : null,
    model: model ? String(model) : null,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    costUsd,
    durationMs,
    ttftMs,
    tokensPerSec
  };
}

/**
 * Parses local OTLP JSON or JSONL OpenTelemetry span exports for `gen_ai.usage.*` metrics.
 */
export function parseOtelGenAiSpans(filePathOrContent = '') {
  let raw;
  if (typeof filePathOrContent === 'string' && !filePathOrContent.includes('\n') && fs.existsSync(filePathOrContent)) {
    try {
      raw = fs.readFileSync(path.resolve(filePathOrContent), 'utf8');
    } catch {
      raw = ''; // ignore: unreadable OTel export file
    }
  } else {
    raw = String(filePathOrContent || '');
  }

  const trimmed = raw.trim();
  const rawSpans = [];
  if (trimmed) {
    let parsedWhole = false;
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const obj = JSON.parse(trimmed);
        rawSpans.push(...collectRawOtelSpans(obj));
        parsedWhole = true;
      } catch (err) {
        noteSuppressed('telemetry-metrics:parseWholeOtelJson', err);
      }
    }
    if (!parsedWhole) {
      for (const line of trimmed.split(/\r?\n/)) {
        const clean = line.trim();
        if (!clean) continue;
        try {
          rawSpans.push(...collectRawOtelSpans(JSON.parse(clean)));
        } catch (err) {
          noteSuppressed('telemetry-metrics:parseOtelJsonlLine', err);
        }
      }
    }
  }

  const spans = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  const models = new Set();

  for (const rs of rawSpans) {
    const norm = normalizeOtelGenAiSpan(rs);
    if (!norm) continue;
    spans.push(norm);
    inputTokens += norm.inputTokens;
    outputTokens += norm.outputTokens;
    cacheReadTokens += norm.cacheReadTokens;
    cacheCreationTokens += norm.cacheCreationTokens;
    if (norm.model) models.add(norm.model);
  }

  return {
    spans,
    summary: {
      spanCount: spans.length,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      models: Array.from(models)
    }
  };
}

/**
 * Discovers local OTel span export files from `--otel <path>` or standard local telemetry folders.
 */
export function discoverLocalOtelFiles({ homeDir = getHomeDir(), otelPath = null, maxFiles = 20 } = {}) {
  const cap = Math.max(1, Number(maxFiles) || 20);
  if (otelPath && typeof otelPath === 'string') {
    const resolved = path.resolve(otelPath);
    if (!fs.existsSync(resolved)) return [];
    try {
      const st = fs.statSync(resolved);
      if (st.isFile()) return [resolved];
      if (!st.isDirectory()) return [];
      return fs
        .readdirSync(resolved, { withFileTypes: true })
        .filter((e) => e.isFile() && /\.(?:json|jsonl)$/i.test(e.name))
        .map((e) => {
          const fp = path.join(resolved, e.name);
          return { fp, mtimeMs: fs.statSync(fp).mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, cap)
        .map((x) => x.fp);
    } catch (err) {
      noteSuppressed('telemetry-metrics:discoverOtelExplicitPath', err);
      return [];
    }
  }

  const dirs = [path.join(homeDir, '.claude', 'otel'), path.join(homeDir, '.burnoff', 'otel')];
  const entries = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!e.isFile() || !/\.(?:json|jsonl)$/i.test(e.name)) continue;
        const fp = path.join(dir, e.name);
        entries.push({ fp, mtimeMs: fs.statSync(fp).mtimeMs });
      }
    } catch (err) {
      noteSuppressed('telemetry-metrics:discoverOtelDir', err);
    }
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return entries.slice(0, cap).map((x) => x.fp);
}

/**
 * Computes observed timing metrics (`durationMs`, `ttftMs`, `tokensPerSec`) for a single step
 * without ever fabricating values when timestamps or durations are absent.
 * @param {Record<string, any>} [step]
 */
export function extractStepTimingMetrics(step = {}) {
  if (!step || typeof step !== 'object') {
    return { durationMs: null, ttftMs: null, tokensPerSec: null };
  }

  let durationMs = parseFinitePos(step.durationMs ?? step.duration_ms ?? step.streamDurationMs);
  if (durationMs === null && step.createdAt && step.finishedAt) {
    const startMs = Date.parse(step.createdAt);
    const endMs = Date.parse(step.finishedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      durationMs = Number((endMs - startMs).toFixed(2));
    }
  }

  let ttftMs = parseFinitePos(step.ttftMs ?? step.ttft_ms);
  if (ttftMs === null && step.createdAt && step.firstTokenAt) {
    const startMs = Date.parse(step.createdAt);
    const firstMs = Date.parse(step.firstTokenAt);
    if (Number.isFinite(startMs) && Number.isFinite(firstMs) && firstMs >= startMs) {
      ttftMs = Number((firstMs - startMs).toFixed(2));
    }
  }

  const outTokens = parseFinitePos(step.outputTokens ?? step.tokenUsage?.outputTokens);
  const tokensPerSec =
    durationMs !== null && durationMs > 0 && outTokens !== null && outTokens > 0
      ? Number((outTokens / (durationMs / 1000)).toFixed(2))
      : null;

  return { durationMs, ttftMs, tokensPerSec };
}

function computeMedian(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const med = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Number(med.toFixed(2));
}

function computePercentile(values, pct) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function computeMean(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sum = values.reduce((acc, v) => acc + v, 0);
  return Number((sum / values.length).toFixed(2));
}

/**
 * Aggregates TTFT (`ms`), generation throughput (`tok/s`), Antigravity DB timings,
 * and OTel `gen_ai.usage.*` spans. Returns `null` for any unmeasured timing series.
 */
export function aggregateTelemetryMetrics({
  stepTimings = [],
  otelSpans = [],
  antigravityDbSteps = [],
  otelFilesScanned = 0,
  antigravityDbsScanned = 0
} = {}) {
  const ttftSamples = [];
  const tpsSamples = [];
  let dbDurationSamples = 0;

  const pushSample = (item, fromDb = false) => {
    if (!item || typeof item !== 'object') return;
    const ttft = parseFinitePos(item.ttftMs);
    const tps = parseFinitePos(item.tokensPerSec);
    if (ttft !== null) ttftSamples.push(ttft);
    if (tps !== null) tpsSamples.push(tps);
    if (fromDb && parseFinitePos(item.durationMs) !== null) dbDurationSamples += 1;
  };

  for (const s of stepTimings) pushSample(s, false);
  for (const span of otelSpans) pushSample(span, false);
  for (const dbStep of antigravityDbSteps) pushSample(dbStep, true);

  let otelInputTokens = 0;
  let otelOutputTokens = 0;
  let otelCacheReadTokens = 0;
  let otelCacheCreationTokens = 0;
  let otelCostUsd = 0;
  const otelModels = new Set();

  for (const span of otelSpans) {
    otelInputTokens += Number(span.inputTokens || 0);
    otelOutputTokens += Number(span.outputTokens || 0);
    otelCacheReadTokens += Number(span.cacheReadTokens || 0);
    otelCacheCreationTokens += Number(span.cacheCreationTokens || 0);
    if (Number.isFinite(Number(span.costUsd)) && Number(span.costUsd) > 0) {
      otelCostUsd += Number(span.costUsd);
    }
    if (span.model) otelModels.add(span.model);
  }

  return {
    ttftSampleCount: ttftSamples.length,
    tpsSampleCount: tpsSamples.length,
    medianTtftMs: computeMedian(ttftSamples),
    p95TtftMs: computePercentile(ttftSamples, 95),
    medianTokensPerSec: computeMedian(tpsSamples),
    meanTokensPerSec: computeMean(tpsSamples),
    otel: {
      filesScanned: Number(otelFilesScanned || 0),
      spanCount: otelSpans.length,
      inputTokens: otelInputTokens,
      outputTokens: otelOutputTokens,
      cacheReadTokens: otelCacheReadTokens,
      cacheCreationTokens: otelCacheCreationTokens,
      costUsd: otelCostUsd > 0 ? Number(otelCostUsd.toFixed(4)) : null,
      models: Array.from(otelModels)
    },
    antigravityDb: {
      dbsScanned: Number(antigravityDbsScanned || 0),
      stepCount: antigravityDbSteps.length,
      durationSamples: dbDurationSamples
    }
  };
}

export default {
  decodeAntigravityStepMetadata,
  decodeAntigravityGenMetadata,
  discoverAntigravityConversationDbs,
  readAntigravityConversationDbMetrics,
  validateAntigravityDbCounters,
  mergeAntigravitySessionSources,
  parseOtelGenAiSpans,
  discoverLocalOtelFiles,
  extractStepTimingMetrics,
  aggregateTelemetryMetrics
};
