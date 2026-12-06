/**
 * @file src/guards/spend-tracker.mjs
 * Real-time incremental session transcript tailer and file-locked daily spend ledger
 * backing the `DET-20` spend & token circuit breaker. Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getBurnoffHomeDir, getWorkspaceStateDir } from '../config/paths.mjs';
import { valuateCall } from '../config/pricing.mjs';
import { atomicWriteJsonSync } from '../storage/atomic-io.mjs';
import { withFileLockSync } from '../storage/file-lock.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';

const PREFIX_HASH_BYTES = 4096;
const MAX_SEEN_IDS = 512;
const STREAM_CHUNK_BYTES = 65_536;
const NUMERIC_TS_RE = /^-?\d+(?:\.\d+)?$/;
const AG_TOK_KEYS = [
  'input_tokens',
  'inputTokens',
  'promptTokens',
  'prompt_tokens',
  'output_tokens',
  'outputTokens',
  'completion_tokens',
  'cache_read_input_tokens',
  'cache_read_tokens',
  'cached_tokens',
  'cache_creation_input_tokens',
  'cache_creation_tokens'
];
const writeSecureJson = (p, data) => atomicWriteJsonSync(p, data, { skipFsync: true, mode: 0o600 });

/** @param {Record<string, any>} [budget] */
export function hasActiveBudgetCap(budget = {}) {
  if (!budget || typeof budget !== 'object') return false;
  const caps = [
    budget.maxSessionUsd,
    budget.maxSessionTokens,
    budget.maxDailyUsd ?? budget.perUserDailyUsd,
    budget.maxDailyTokens ?? budget.perUserDailyTokens
  ];
  return caps.some((v) => Number.isFinite(Number(v)) && Number(v) > 0);
}

/** @param {Record<string, any>} [budget] */
function resolveBudgetCaps(budget = {}) {
  const numOrNull = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const rawWarn = Number(budget?.warnAtRatio);
  const warnAtRatio = Number.isFinite(rawWarn) && rawWarn > 0 && rawWarn < 1 ? rawWarn : 0.8;
  return {
    maxSessionUsd: numOrNull(budget?.maxSessionUsd),
    maxSessionTokens: numOrNull(budget?.maxSessionTokens),
    maxDailyUsd: numOrNull(budget?.maxDailyUsd ?? budget?.perUserDailyUsd),
    maxDailyTokens: numOrNull(budget?.maxDailyTokens ?? budget?.perUserDailyTokens),
    warnAtRatio
  };
}

const readJsonSafe = (filePath) => {
  try {
    const p = filePath && fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : null;
    return p && typeof p === 'object' ? p : null;
  } catch (err) {
    noteSuppressed('guards:spend_tracker_read_json', err);
    return null;
  }
};

function computeFilePrefixHash(fd, totalSize) {
  const len = Math.min(PREFIX_HASH_BYTES, totalSize);
  if (len <= 0) return '';
  const buf = Buffer.allocUnsafe(len);
  const bytesRead = fs.readSync(fd, buf, 0, len, 0);
  return crypto.createHash('sha256').update(buf.subarray(0, bytesRead)).digest('hex');
}

function resolveEntryDateKey(timestamp, fallbackNowMs) {
  if (timestamp !== undefined && timestamp !== null && timestamp !== '') {
    const raw = String(timestamp).trim();
    let ms = typeof timestamp === 'number' || NUMERIC_TS_RE.test(raw) ? Number(timestamp) : Date.parse(raw);
    if (Number.isFinite(ms)) {
      if (ms > 0 && ms < 1e11) ms *= 1000;
      return new Date(ms).toISOString().slice(0, 10);
    }
  }
  return new Date(Number(fallbackNowMs || Date.now())).toISOString().slice(0, 10);
}

const resolveLockOptions = (o = {}) =>
  Number.isFinite(Number(o?.lockMaxWaitMs)) && Number(o?.lockMaxWaitMs) > 0
    ? { maxWaitMs: Number(o.lockMaxWaitMs) }
    : {};
const firstNonEmpty = (...vals) => vals.find((v) => typeof v === 'string' && v.trim())?.trim() || '';

function extractClaudeAssistantUsage(entry, cwd, homeDir) {
  if (entry.type !== 'assistant' || !entry.message || typeof entry.message !== 'object') return null;
  const usage = entry.message.usage;
  if (!usage || typeof usage !== 'object') return null;
  const msgId = firstNonEmpty(entry.message.id);
  const reqId = firstNonEmpty(entry.requestId, entry.request_id, entry.message.requestId, entry.message.request_id);
  const uuid = firstNonEmpty(entry.uuid);
  const dedupeKey = msgId ? `msg:${msgId}` : reqId ? `req:${reqId}` : uuid ? `uuid:${uuid}` : null;
  return {
    dedupeKey,
    call: {
      ...usage,
      model: entry.message.model || entry.model || '',
      timestamp: entry.timestamp || entry.createdAt || null,
      cwd,
      homeDir
    }
  };
}

function extractAntigravityUsage(entry, cwd, homeDir, fileScope) {
  if (entry.type !== 'PLANNER_RESPONSE' && !entry.usage && !entry.token_usage) return null;
  const u = entry.usage || entry.token_usage || entry;
  if (!u || typeof u !== 'object' || !AG_TOK_KEYS.some((k) => Number(u[k] || 0) > 0)) return null;
  const stepKey = entry.step_index ?? null;
  const agKey = fileScope ? `ag:${fileScope}:${stepKey}` : `ag:${stepKey}`;
  const dedupeKey = stepKey !== null ? agKey : entry.uuid ? `uuid:${entry.uuid}` : null;
  return {
    dedupeKey,
    call: {
      ...u,
      model: entry.model || entry.modelName || u.model || '',
      timestamp: entry.timestamp || entry.createdAt || null,
      cwd,
      homeDir
    }
  };
}

/**
 * @param {Record<string, any>} [entry]
 * @param {string | null} [cwd]
 * @param {string | null} [homeDir]
 * @param {string} [fileScope]
 */
function extractEntryBillingUsage(entry = {}, cwd = null, homeDir = null, fileScope = '') {
  if (!entry || typeof entry !== 'object') return null;
  return extractClaudeAssistantUsage(entry, cwd, homeDir) || extractAntigravityUsage(entry, cwd, homeDir, fileScope);
}

function collectRelatedTranscriptPaths(primaryPath) {
  const absPrimary = path.resolve(primaryPath);
  const paths = [absPrimary];
  try {
    const stem = path.basename(absPrimary, path.extname(absPrimary));
    const subagentsDir = path.join(path.dirname(absPrimary), stem, 'subagents');
    if (fs.existsSync(subagentsDir)) {
      const entries = fs
        .readdirSync(subagentsDir, { withFileTypes: true })
        .filter((d) => d.isFile() && d.name.toLowerCase().endsWith('.jsonl'))
        .map((d) => path.resolve(subagentsDir, d.name))
        .sort();
      paths.push(...entries);
    }
  } catch (err) {
    noteSuppressed('guards:spend_tracker_subagents', err);
  }
  return paths;
}

function mapObjEntries(obj, fn) {
  /** @type {Record<string, any>} */
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === 'object') out[k] = fn(v);
  }
  return out;
}

function initSeenUsageMap(prev, todayKey) {
  if (prev?.seenUsage && typeof prev.seenUsage === 'object') {
    return mapObjEntries(prev.seenUsage, (v) => ({
      usd: Math.max(0, Number(v.usd || 0)),
      tokens: Math.max(0, Number(v.tokens || 0)),
      dateKey: typeof v.dateKey === 'string' && v.dateKey ? v.dateKey : todayKey,
      ...(v.legacy === true ? { legacy: true } : {})
    }));
  }
  /** @type {Record<string, { usd: number, tokens: number, dateKey: string, legacy?: boolean }>} */
  const seenUsage = {};
  for (const k of Array.isArray(prev?.seenIds) ? prev.seenIds.slice(-MAX_SEEN_IDS) : []) {
    if (typeof k === 'string' && k) seenUsage[k] = { usd: 0, tokens: 0, dateKey: todayKey, legacy: true };
  }
  return seenUsage;
}

function initTrackedFilesMap(prev, primaryPath) {
  if (prev?.files && typeof prev.files === 'object') {
    return mapObjEntries(prev.files, (m) => ({
      offset: Math.max(0, Number(m.offset || 0)),
      prefixHash: String(m.prefixHash || '')
    }));
  }
  if (primaryPath && (prev?.offset || prev?.prefixHash)) {
    return {
      [path.resolve(primaryPath)]: {
        offset: Math.max(0, Number(prev.offset || 0)),
        prefixHash: String(prev.prefixHash || '')
      }
    };
  }
  return {};
}

function initSpendCursorState(prev, primaryPath, nowMs) {
  const todayKey = new Date(Number(nowMs || Date.now())).toISOString().slice(0, 10);
  return {
    sessionUsd: Math.max(0, Number(prev?.sessionUsd || 0)),
    sessionTokens: Math.max(0, Number(prev?.sessionTokens || 0)),
    seenUsage: initSeenUsageMap(prev, todayKey),
    files: initTrackedFilesMap(prev, primaryPath),
    dailyBuckets: mapObjEntries(prev?.dailyBuckets, (b) => ({
      usd: Math.max(0, Number(b.usd || 0)),
      tokens: Math.max(0, Number(b.tokens || 0))
    })),
    unmappedModels: Array.isArray(prev?.unmappedModels) ? prev.unmappedModels.filter((m) => typeof m === 'string') : []
  };
}

function addDailyBucketDelta(dailyBuckets, dateKey, deltaUsd, deltaTokens) {
  if (!dailyBuckets[dateKey]) dailyBuckets[dateKey] = { usd: 0, tokens: 0 };
  dailyBuckets[dateKey].usd = Math.max(0, dailyBuckets[dateKey].usd + deltaUsd);
  dailyBuckets[dateKey].tokens = Math.max(0, dailyBuckets[dateKey].tokens + deltaTokens);
}

function setSeenUsageEntry(seenUsage, key, entry) {
  if (key in seenUsage) delete seenUsage[key];
  seenUsage[key] = entry;
  const keys = Object.keys(seenUsage);
  while (keys.length > MAX_SEEN_IDS) {
    const oldest = keys.shift();
    if (oldest) delete seenUsage[oldest];
  }
}

function recordSeenUsageDelta(state, key, billedUsd, billedTokens, entryDateKey) {
  const prior = key ? state.seenUsage[key] : null;
  if (prior) {
    if (prior.legacy === true) {
      setSeenUsageEntry(state.seenUsage, key, prior);
      return;
    }
    const nextTokens = Math.max(prior.tokens, billedTokens);
    const nextUsd = Math.max(prior.usd, billedUsd);
    const dTokens = nextTokens - prior.tokens;
    const dUsd = nextUsd - prior.usd;
    const bucketKey = prior.dateKey || entryDateKey;
    if (dTokens > 0 || dUsd > 0) {
      state.sessionTokens += dTokens;
      state.sessionUsd += dUsd;
      addDailyBucketDelta(state.dailyBuckets, bucketKey, dUsd, dTokens);
    }
    setSeenUsageEntry(state.seenUsage, key, { usd: nextUsd, tokens: nextTokens, dateKey: bucketKey });
    return;
  }

  if (key) {
    setSeenUsageEntry(state.seenUsage, key, { usd: billedUsd, tokens: billedTokens, dateKey: entryDateKey });
  }
  state.sessionTokens += billedTokens;
  state.sessionUsd += billedUsd;
  addDailyBucketDelta(state.dailyBuckets, entryDateKey, billedUsd, billedTokens);
}

function valuateBilledCall(call, unmappedModels) {
  const val = valuateCall(call);
  const tokens = Math.max(0, Number(val.promptTokens || 0)) + Math.max(0, Number(val.outputTokens || 0));
  const rawUsd = val.totalEstimatedUsd;
  const hasUsd = rawUsd !== null && rawUsd !== undefined && Number.isFinite(Number(rawUsd));
  const usd = hasUsd && val.card?.unmappedModel !== true ? Math.max(0, Number(rawUsd)) : 0;
  if (tokens > 0 && (val.card?.unmappedModel === true || !hasUsd)) {
    const label = String(call.model || '').trim() || '(unknown)';
    if (!unmappedModels.includes(label)) unmappedModels.push(label);
  }
  return { tokens, usd, hasUsd: hasUsd && val.card?.unmappedModel !== true };
}

function applyParsedLineToState(line, state, { cwd, homeDir, nowMs, fileScope }) {
  const trimmed = line.trim();
  if (
    !trimmed ||
    (!trimmed.includes('"usage"') && !trimmed.includes('"token_usage"') && !trimmed.includes('PLANNER_RESPONSE'))
  )
    return;
  let entry;
  try {
    entry = JSON.parse(trimmed);
  } catch (err) {
    noteSuppressed('guards:spend_tracker_parse_line', err);
    return;
  }
  const extracted = extractEntryBillingUsage(entry, cwd, homeDir, fileScope);
  if (!extracted) return;
  const { tokens, usd } = valuateBilledCall(extracted.call, state.unmappedModels);
  recordSeenUsageDelta(state, extracted.dedupeKey, usd, tokens, resolveEntryDateKey(extracted.call.timestamp, nowMs));
}

function resetSpendStateOnPrimaryRewind(state, curPrefixHash, primaryAbs) {
  const files = { [primaryAbs]: { offset: 0, prefixHash: curPrefixHash } };
  Object.assign(state, { sessionUsd: 0, sessionTokens: 0, seenUsage: {}, dailyBuckets: {}, unmappedModels: [], files });
}

function streamFdLines(fd, fileSize, startOffset, state, lineCtx) {
  let fileOffset = startOffset;
  let dirty = false;
  let readPos = startOffset;
  /** @type {Buffer[]} */
  let carryChunks = [];
  let carryBytes = 0;
  const chunkBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);

  while (readPos < fileSize) {
    const toRead = Math.min(STREAM_CHUNK_BYTES, fileSize - readPos);
    const bytesRead = fs.readSync(fd, chunkBuf, 0, toRead, readPos);
    if (bytesRead <= 0) break;
    readPos += bytesRead;

    const chunkSlice = chunkBuf.subarray(0, bytesRead);
    const lastNl = chunkSlice.lastIndexOf(0x0a);
    if (lastNl >= 0) {
      const head = chunkSlice.subarray(0, lastNl + 1);
      const completed = carryChunks.length > 0 ? Buffer.concat([...carryChunks, head]) : head;
      fileOffset += carryBytes + lastNl + 1;
      dirty = true;
      for (const line of completed.toString('utf8').split(/\r?\n/)) applyParsedLineToState(line, state, lineCtx);
      const trailing = chunkSlice.subarray(lastNl + 1);
      carryChunks = trailing.length > 0 ? [Buffer.from(trailing)] : [];
      carryBytes = trailing.length;
    } else {
      carryChunks.push(Buffer.from(chunkSlice));
      carryBytes += bytesRead;
    }
  }
  return { fileOffset, dirty };
}

function tailSingleTranscriptFile(filePath, isPrimary, state, ctx) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  const absPath = path.resolve(filePath);
  const fileScope = isPrimary ? '' : crypto.createHash('sha256').update(absPath).digest('hex').slice(0, 8);
  let fd = null;
  let dirty = false;
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) return false;
    fd = fs.openSync(absPath, 'r');
    const curPrefixHash = computeFilePrefixHash(fd, stat.size);
    const prevMeta = state.files[absPath] || { offset: 0, prefixHash: '' };
    let fileOffset = prevMeta.offset;
    const rewound =
      stat.size < fileOffset || (prevMeta.prefixHash && curPrefixHash && prevMeta.prefixHash !== curPrefixHash);

    if (rewound) {
      fileOffset = 0;
      dirty = true;
      if (isPrimary) resetSpendStateOnPrimaryRewind(state, curPrefixHash, absPath);
    }
    state.files[absPath] = { offset: fileOffset, prefixHash: curPrefixHash };

    if (stat.size > fileOffset) {
      const streamed = streamFdLines(fd, stat.size, fileOffset, state, { ...ctx, fileScope });
      state.files[absPath].offset = streamed.fileOffset;
      if (streamed.dirty) dirty = true;
    }
  } catch (err) {
    noteSuppressed('guards:spend_tracker_tail', err);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (err) {
        noteSuppressed('guards:spend_tracker_close', err);
      }
    }
  }
  return dirty;
}

function buildCursorWritePayload(sessionId, primaryPath, state) {
  const primaryMeta = primaryPath ? state.files[path.resolve(primaryPath)] : null;
  return {
    schemaVersion: '1.1.0',
    sessionId,
    offset: primaryMeta?.offset ?? 0,
    prefixHash: primaryMeta?.prefixHash ?? '',
    sessionUsd: Number(state.sessionUsd.toFixed(6)),
    sessionTokens: state.sessionTokens,
    seenIds: Object.keys(state.seenUsage).slice(-MAX_SEEN_IDS),
    seenUsage: state.seenUsage,
    dailyBuckets: state.dailyBuckets,
    files: state.files,
    unmappedModels: state.unmappedModels
  };
}

function buildTailResult(state, todayKey, cursorPath) {
  const today = state.dailyBuckets[todayKey];
  const hasBuckets = Object.keys(state.dailyBuckets).length > 0;
  return {
    sessionUsd: state.sessionUsd,
    sessionTokens: state.sessionTokens,
    todayUsd: hasBuckets ? Number((today?.usd || 0).toFixed(6)) : state.sessionUsd,
    todayTokens: hasBuckets ? Number(today?.tokens || 0) : state.sessionTokens,
    unmappedModels: state.unmappedModels,
    cursorPath
  };
}

/**
 * Incrementally tails a session JSONL transcript (and any `<sid>/subagents/*.jsonl`)
 * from saved byte offsets and returns `{ sessionUsd, sessionTokens, todayUsd, todayTokens, unmappedModels, cursorPath }`.
 */
export function updateSessionSpendFromTranscript(
  { sessionId = 'default', transcriptPath = '', cwd = process.cwd(), homeDir = null } = {},
  options = {}
) {
  const safeSid =
    String(sessionId || 'default')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .slice(0, 80) || 'default';
  const stateDir = options.stateDir || getWorkspaceStateDir(cwd, homeDir);
  const cursorPath = options.spendCursorPath || path.join(stateDir, `spend_cursor_${safeSid}.json`);
  const persistState = options.persistState !== false;
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const todayKey = new Date(nowMs).toISOString().slice(0, 10);

  const runTail = (allowWrite) => {
    const prev = persistState ? readJsonSafe(cursorPath) : null;
    const state = initSpendCursorState(prev, transcriptPath, nowMs);
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return buildTailResult(state, todayKey, cursorPath);

    const targets = collectRelatedTranscriptPaths(transcriptPath);
    let dirty = false;
    targets.forEach((t, idx) => {
      if (tailSingleTranscriptFile(t, idx === 0, state, { cwd, homeDir, nowMs })) dirty = true;
    });

    if (dirty && persistState && allowWrite) {
      try {
        fs.mkdirSync(path.dirname(cursorPath), { recursive: true });
        writeSecureJson(cursorPath, buildCursorWritePayload(sessionId, transcriptPath, state));
      } catch (err) {
        noteSuppressed('guards:spend_tracker_write_cursor', err);
      }
    }
    return buildTailResult(state, todayKey, cursorPath);
  };

  if (!persistState) return runTail(false);
  try {
    fs.mkdirSync(path.dirname(cursorPath), { recursive: true });
    const locked = withFileLockSync(cursorPath, () => runTail(true), resolveLockOptions(options));
    return locked && typeof locked === 'object' ? locked : runTail(false);
  } catch (err) {
    noteSuppressed('guards:spend_tracker_lock_cursor', err);
    return runTail(false);
  }
}

function mergeDailySessionsSnapshot(existing, sessionId, sessionUsd, sessionTokens) {
  const sessions = existing?.sessions && typeof existing.sessions === 'object' ? { ...existing.sessions } : {};
  const prevSess = sessions[sessionId] || { usd: 0, tokens: 0 };
  sessions[sessionId] = {
    usd: Number(Math.max(Number(prevSess.usd || 0), Number(sessionUsd || 0)).toFixed(6)),
    tokens: Math.max(Number(prevSess.tokens || 0), Number(sessionTokens || 0))
  };
  const vals = Object.values(sessions);
  return {
    sessions,
    dailyUsd: vals.reduce((s, v) => s + Number(v?.usd || 0), 0),
    dailyTokens: vals.reduce((s, v) => s + Number(v?.tokens || 0), 0)
  };
}

/**
 * Syncs the session spend snapshot into the file-locked daily spend ledger and
 * returns cumulative `{ dailyUsd, dailyTokens, dailySpendPath }`.
 */
export function syncDailySpendLedger(
  { sessionId = 'default', sessionUsd = 0, sessionTokens = 0, nowMs = Date.now(), homeDir = null } = {},
  options = {}
) {
  const dateKey = new Date(Number(nowMs || Date.now())).toISOString().slice(0, 10);
  const ledgerFile =
    options.dailySpendPath ||
    path.join(options.stateDir || path.join(getBurnoffHomeDir(homeDir), 'state'), `daily-spend-${dateKey}.json`);

  const mergeLedger = () => mergeDailySessionsSnapshot(readJsonSafe(ledgerFile), sessionId, sessionUsd, sessionTokens);
  if (options.persistState !== false) {
    try {
      fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
      const res = withFileLockSync(
        ledgerFile,
        () => {
          const merged = mergeLedger();
          const { dailyUsd, dailyTokens, sessions } = merged;
          writeSecureJson(ledgerFile, {
            schemaVersion: '1.0.0',
            date: dateKey,
            updatedAt: nowMs,
            totalUsd: Number(dailyUsd.toFixed(6)),
            totalTokens: dailyTokens,
            sessions
          });
          return { dailyUsd, dailyTokens, dailySpendPath: ledgerFile };
        },
        resolveLockOptions(options)
      );
      if (res && typeof res === 'object') return res;
    } catch (err) {
      noteSuppressed('guards:spend_tracker_daily_ledger', err);
    }
  }
  const merged = mergeLedger();
  return { dailyUsd: merged.dailyUsd, dailyTokens: merged.dailyTokens, dailySpendPath: ledgerFile };
}

/**
 * Read-only, fail-open snapshot of today's tracked daily and session token spend from
 * `daily-spend-YYYY-MM-DD.json`. Performs zero transcript parsing.
 */
export function readTrackedSpendSnapshot({
  sessionId = 'default',
  cwd = process.cwd(),
  homeDir = null,
  nowMs = Date.now(),
  stateDir = null,
  dailySpendPath = null
} = {}) {
  const dateKey = new Date(Number(nowMs || Date.now())).toISOString().slice(0, 10);
  const ledgerFile =
    dailySpendPath ||
    path.join(stateDir || path.join(getBurnoffHomeDir(homeDir), 'state'), `daily-spend-${dateKey}.json`);
  try {
    const doc = readJsonSafe(ledgerFile);
    if (!doc) {
      return { ok: false, dateKey, dailyTokens: 0, sessionTokens: 0, dailySpendPath: ledgerFile };
    }
    const sid = String(sessionId || 'default');
    const scopedSid =
      sid === 'default'
        ? `default:${crypto
            .createHash('sha256')
            .update(path.resolve(String(cwd || process.cwd())))
            .digest('hex')
            .slice(0, 12)}`
        : sid;
    const sess = doc.sessions?.[scopedSid] || doc.sessions?.[sid] || null;
    const dailyTokens = Math.max(0, Number(doc.totalTokens ?? 0) || 0);
    const sessionTokens = Math.max(0, Number(sess?.tokens ?? 0) || 0);
    return { ok: true, dateKey, dailyTokens, sessionTokens, dailySpendPath: ledgerFile };
  } catch (err) {
    noteSuppressed('guards:spend_tracker_read_snapshot', err);
    return { ok: false, dateKey, dailyTokens: 0, sessionTokens: 0, dailySpendPath: ledgerFile };
  }
}

function buildSpendBreakerVerdict(caps, summary) {
  const fmtUsd = (n) => `$${n.toFixed(2)}`;
  const fmtTok = (n) => `${Math.round(n).toLocaleString('en-US')} tok`;
  const checks = [
    ['SESSION_USD', 'Session USD spend', summary.sessionUsd, caps.maxSessionUsd, fmtUsd],
    ['SESSION_TOKENS', 'Session tokens', summary.sessionTokens, caps.maxSessionTokens, fmtTok],
    ['DAILY_USD', 'Daily USD spend', summary.dailyUsd, caps.maxDailyUsd, fmtUsd],
    ['DAILY_TOKENS', 'Daily tokens', summary.dailyTokens, caps.maxDailyTokens, fmtTok]
  ].map(([key, label, cur, cap, fmt]) => ({ key, label, cur, cap, fmt }));
  const base = { detectorId: 'DET-20', ...summary };
  const adv = (subType, reason) => ({
    ...base,
    triggered: true,
    decision: 'allow',
    action: 'advisory',
    subType,
    reason
  });
  for (const c of checks) {
    if (c.cap !== null && c.cur >= c.cap) {
      return {
        ...base,
        triggered: true,
        decision: 'deny',
        action: 'deny',
        subType: `SPEND_CAP_${c.key}_EXCEEDED`,
        reason: `[Burnoff DET-20 Spend Circuit Breaker] ${c.label} reached ${c.fmt(c.cur)} (limit ${c.fmt(c.cap)}). Halting tool execution to stop runaway spend.`
      };
    }
  }
  const warnings = checks
    .filter((c) => c.cap !== null && c.cur >= c.cap * caps.warnAtRatio)
    .map((c) => `${c.label} at ${c.fmt(c.cur)} / ${c.fmt(c.cap)} (${Math.round((c.cur / c.cap) * 100)}%)`);
  if (warnings.length > 0) {
    return adv(
      'SPEND_CAP_WARNING',
      `[Burnoff DET-20 Spend Budget Warning] ${warnings.join('; ')}. Wrap up or raise budget limits in .burnoff.yaml.`
    );
  }
  if ((caps.maxSessionUsd !== null || caps.maxDailyUsd !== null) && summary.unmappedModels.length > 0) {
    return adv(
      'SPEND_CAP_UNPRICED_MODEL',
      `[Burnoff DET-20 Spend Budget Warning] Unmapped model(s) (${summary.unmappedModels.join(', ')}) billed as $0; USD spend caps cannot enforce until rates are added in pricing.overrides or maxSessionTokens is set.`
    );
  }
  return { ...base, triggered: false, decision: 'allow', action: 'allow' };
}

function mergeInlineUsageSnapshot(params, { cwd, homeDir }, state) {
  const inlineUsage = params.inlineUsage;
  if (!inlineUsage || typeof inlineUsage !== 'object' || params.transcriptPath) return;
  const { tokens, usd, hasUsd } = valuateBilledCall(
    { ...inlineUsage, model: params.model || inlineUsage.model || '', cwd, homeDir },
    state.unmappedModels
  );
  state.sessionTokens = Math.max(state.sessionTokens, tokens);
  state.todayTokens = Math.max(state.todayTokens, tokens);
  if (hasUsd) {
    state.sessionUsd = Math.max(state.sessionUsd, usd);
    state.todayUsd = Math.max(state.todayUsd, usd);
  }
}

/**
 * Evaluates configured session and daily USD/token budget circuit breakers.
 */
export function evaluateSpendCircuitBreaker(params = {}, options = {}) {
  const caps = resolveBudgetCaps(params.budget || options.budget || {});
  if (!hasActiveBudgetCap(caps)) return null;

  const cwd = params.cwd || options.cwd || process.cwd();
  const homeDir = options.homeDir ?? null;
  const sessionId = String(params.sessionId || 'default');
  const nowMs = Number.isFinite(Number(options.nowMs ?? params.nowMs))
    ? Number(options.nowMs ?? params.nowMs)
    : Date.now();
  const useSnap = options.sessionSpend && typeof options.sessionSpend === 'object';
  const snapUsd = useSnap ? Math.max(0, Number(options.sessionSpend.usd ?? options.sessionSpend.sessionUsd ?? 0)) : 0;
  const snapTok = useSnap
    ? Math.max(0, Number(options.sessionSpend.tokens ?? options.sessionSpend.sessionTokens ?? 0))
    : 0;
  const spend = useSnap
    ? {
        sessionUsd: snapUsd,
        sessionTokens: snapTok,
        todayUsd: snapUsd,
        todayTokens: snapTok,
        unmappedModels: /** @type {string[]} */ ([])
      }
    : {
        ...updateSessionSpendFromTranscript(
          { sessionId, transcriptPath: params.transcriptPath || '', cwd, homeDir },
          { ...options, nowMs }
        )
      };
  if (!useSnap) mergeInlineUsageSnapshot(params, { cwd, homeDir }, spend);

  const scopedSessionId =
    sessionId === 'default'
      ? `default:${crypto.createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 12)}`
      : sessionId;
  const { dailyUsd, dailyTokens } = syncDailySpendLedger(
    { sessionId: scopedSessionId, sessionUsd: spend.todayUsd, sessionTokens: spend.todayTokens, nowMs, homeDir },
    options
  );
  return buildSpendBreakerVerdict(caps, {
    sessionUsd: spend.sessionUsd,
    sessionTokens: spend.sessionTokens,
    dailyUsd,
    dailyTokens,
    unmappedModels: spend.unmappedModels
  });
}

export default {
  hasActiveBudgetCap,
  updateSessionSpendFromTranscript,
  syncDailySpendLedger,
  readTrackedSpendSnapshot,
  evaluateSpendCircuitBreaker
};
