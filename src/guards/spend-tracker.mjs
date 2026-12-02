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

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    noteSuppressed('guards:spend_tracker_read_json', err);
    return null;
  }
}

function computeFilePrefixHash(fd, totalSize) {
  const len = Math.min(PREFIX_HASH_BYTES, totalSize);
  if (len <= 0) return '';
  const buf = Buffer.allocUnsafe(len);
  const bytesRead = fs.readSync(fd, buf, 0, len, 0);
  return crypto.createHash('sha256').update(buf.subarray(0, bytesRead)).digest('hex');
}

/**
 * @param {Record<string, any>} [entry]
 * @param {string | null} [cwd]
 * @param {string | null} [homeDir]
 */
function extractEntryBillingUsage(entry = {}, cwd = null, homeDir = null) {
  if (!entry || typeof entry !== 'object') return null;

  // Claude Code assistant message entry
  if (entry.type === 'assistant' && entry.message && typeof entry.message === 'object') {
    const usage = entry.message.usage;
    if (!usage || typeof usage !== 'object') return null;
    const call = {
      ...usage,
      model: entry.message.model || entry.model || '',
      timestamp: entry.timestamp || entry.createdAt || null,
      cwd,
      homeDir
    };
    return {
      dedupeKey: entry.message.id ? `msg:${entry.message.id}` : entry.uuid ? `uuid:${entry.uuid}` : null,
      call
    };
  }

  // Antigravity PLANNER_RESPONSE entry
  if (entry.type === 'PLANNER_RESPONSE' || entry.usage || entry.token_usage) {
    const u = entry.usage || entry.token_usage || entry;
    const hasTok =
      Number(u.input_tokens ?? u.inputTokens ?? u.promptTokens ?? u.prompt_tokens ?? 0) > 0 ||
      Number(u.output_tokens ?? u.outputTokens ?? u.completion_tokens ?? 0) > 0 ||
      Number(u.cache_read_input_tokens ?? u.cache_read_tokens ?? u.cached_tokens ?? 0) > 0;
    if (!hasTok) return null;
    const call = {
      ...u,
      model: entry.model || entry.modelName || u.model || '',
      timestamp: entry.timestamp || entry.createdAt || null,
      cwd,
      homeDir
    };
    return {
      dedupeKey:
        entry.step_index !== undefined && entry.step_index !== null
          ? `ag:${entry.step_index}`
          : entry.uuid
            ? `uuid:${entry.uuid}`
            : null,
      call
    };
  }

  return null;
}

/**
 * Incrementally tails a session JSONL transcript from its saved byte offset and
 * returns updated `{ sessionUsd, sessionTokens, cursorPath }`.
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

  const prev = persistState ? readJsonSafe(cursorPath) : null;
  let offset = Math.max(0, Number(prev?.offset || 0));
  let prefixHash = String(prev?.prefixHash || '');
  let sessionUsd = Math.max(0, Number(prev?.sessionUsd || 0));
  let sessionTokens = Math.max(0, Number(prev?.sessionTokens || 0));
  let seenIds = Array.isArray(prev?.seenIds) ? prev.seenIds.slice(-MAX_SEEN_IDS) : [];
  let seenSet = new Set(seenIds);

  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { sessionUsd, sessionTokens, cursorPath };
  }

  let fd = null;
  let dirty = false;
  try {
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile()) return { sessionUsd, sessionTokens, cursorPath };
    fd = fs.openSync(transcriptPath, 'r');
    const curPrefixHash = computeFilePrefixHash(fd, stat.size);

    if (stat.size < offset || (prefixHash && curPrefixHash && prefixHash !== curPrefixHash)) {
      offset = 0;
      sessionUsd = 0;
      sessionTokens = 0;
      seenIds = [];
      seenSet = new Set();
      dirty = true;
    }
    prefixHash = curPrefixHash;

    if (stat.size > offset) {
      const byteCount = stat.size - offset;
      const buf = Buffer.allocUnsafe(byteCount);
      const readLen = fs.readSync(fd, buf, 0, byteCount, offset);
      const sliceBuf = buf.subarray(0, readLen);
      const lastNewline = sliceBuf.lastIndexOf(0x0a);
      if (lastNewline >= 0) {
        const chunk = sliceBuf.subarray(0, lastNewline + 1).toString('utf8');
        offset += lastNewline + 1;
        dirty = true;

        for (const rawLine of chunk.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          let entry;
          try {
            entry = JSON.parse(line);
          } catch (err) {
            noteSuppressed('guards:spend_tracker_parse_line', err);
            continue;
          }
          const extracted = extractEntryBillingUsage(entry, cwd, homeDir);
          if (!extracted) continue;
          if (extracted.dedupeKey && seenSet.has(extracted.dedupeKey)) continue;
          if (extracted.dedupeKey) {
            seenSet.add(extracted.dedupeKey);
            seenIds.push(extracted.dedupeKey);
            if (seenIds.length > MAX_SEEN_IDS) {
              const evicted = seenIds.shift();
              if (evicted) seenSet.delete(evicted);
            }
          }
          const val = valuateCall(extracted.call);
          const billedTokens = Math.max(0, Number(val.promptTokens || 0)) + Math.max(0, Number(val.outputTokens || 0));
          const billedUsd = Number.isFinite(Number(val.totalEstimatedUsd))
            ? Math.max(0, Number(val.totalEstimatedUsd))
            : 0;
          sessionTokens += billedTokens;
          sessionUsd += billedUsd;
        }
      }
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

  if (dirty && persistState) {
    try {
      fs.mkdirSync(path.dirname(cursorPath), { recursive: true });
      atomicWriteJsonSync(
        cursorPath,
        {
          schemaVersion: '1.0.0',
          sessionId,
          offset,
          prefixHash,
          sessionUsd: Number(sessionUsd.toFixed(6)),
          sessionTokens,
          seenIds
        },
        { skipFsync: true }
      );
    } catch (err) {
      noteSuppressed('guards:spend_tracker_write_cursor', err);
    }
  }

  return { sessionUsd, sessionTokens, cursorPath };
}

function resolveDailySpendPath({ dateKey, homeDir = null, stateDir = null, dailySpendPath = null }) {
  if (dailySpendPath) return dailySpendPath;
  const rootDir = stateDir || path.join(getBurnoffHomeDir(homeDir), 'state');
  return path.join(rootDir, `daily-spend-${dateKey}.json`);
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
  const ledgerFile = resolveDailySpendPath({
    dateKey,
    homeDir,
    stateDir: options.stateDir,
    dailySpendPath: options.dailySpendPath
  });

  if (options.persistState === false) {
    const existing = readJsonSafe(ledgerFile);
    const sessions = existing?.sessions && typeof existing.sessions === 'object' ? { ...existing.sessions } : {};
    const prevSess = sessions[sessionId] || { usd: 0, tokens: 0 };
    sessions[sessionId] = {
      usd: Math.max(Number(prevSess.usd || 0), Number(sessionUsd || 0)),
      tokens: Math.max(Number(prevSess.tokens || 0), Number(sessionTokens || 0))
    };
    const vals = Object.values(sessions);
    return {
      dailyUsd: vals.reduce((s, v) => s + Number(v?.usd || 0), 0),
      dailyTokens: vals.reduce((s, v) => s + Number(v?.tokens || 0), 0),
      dailySpendPath: ledgerFile
    };
  }

  let dailyUsd = Number(sessionUsd || 0);
  let dailyTokens = Number(sessionTokens || 0);
  try {
    withFileLockSync(ledgerFile, () => {
      const existing = readJsonSafe(ledgerFile);
      const sessions = existing?.sessions && typeof existing.sessions === 'object' ? { ...existing.sessions } : {};
      const prevSess = sessions[sessionId] || { usd: 0, tokens: 0 };
      sessions[sessionId] = {
        usd: Number(Math.max(Number(prevSess.usd || 0), Number(sessionUsd || 0)).toFixed(6)),
        tokens: Math.max(Number(prevSess.tokens || 0), Number(sessionTokens || 0))
      };
      const vals = Object.values(sessions);
      dailyUsd = vals.reduce((s, v) => s + Number(v?.usd || 0), 0);
      dailyTokens = vals.reduce((s, v) => s + Number(v?.tokens || 0), 0);
      fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
      atomicWriteJsonSync(
        ledgerFile,
        {
          schemaVersion: '1.0.0',
          date: dateKey,
          updatedAt: nowMs,
          totalUsd: Number(dailyUsd.toFixed(6)),
          totalTokens: dailyTokens,
          sessions
        },
        { skipFsync: true }
      );
    });
  } catch (err) {
    noteSuppressed('guards:spend_tracker_daily_ledger', err);
  }

  return { dailyUsd, dailyTokens, dailySpendPath: ledgerFile };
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

  let sessionUsd;
  let sessionTokens;

  if (options.sessionSpend && typeof options.sessionSpend === 'object') {
    sessionUsd = Math.max(0, Number(options.sessionSpend.usd ?? options.sessionSpend.sessionUsd ?? 0));
    sessionTokens = Math.max(0, Number(options.sessionSpend.tokens ?? options.sessionSpend.sessionTokens ?? 0));
  } else {
    const tailed = updateSessionSpendFromTranscript(
      { sessionId, transcriptPath: params.transcriptPath || '', cwd, homeDir },
      options
    );
    sessionUsd = tailed.sessionUsd;
    sessionTokens = tailed.sessionTokens;
  }

  const inlineUsage = params.inlineUsage;
  if (inlineUsage && typeof inlineUsage === 'object' && !params.transcriptPath && !options.sessionSpend) {
    const val = valuateCall({ ...inlineUsage, model: params.model || inlineUsage.model || '', cwd, homeDir });
    sessionTokens = Math.max(sessionTokens, Number(val.promptTokens || 0) + Number(val.outputTokens || 0));
    if (Number.isFinite(Number(val.totalEstimatedUsd))) {
      sessionUsd = Math.max(sessionUsd, Number(val.totalEstimatedUsd));
    }
  }

  const { dailyUsd, dailyTokens } = syncDailySpendLedger(
    { sessionId, sessionUsd, sessionTokens, nowMs, homeDir },
    options
  );

  const checks = [
    {
      key: 'SESSION_USD',
      label: 'Session USD spend',
      cur: sessionUsd,
      cap: caps.maxSessionUsd,
      fmt: (n) => `$${n.toFixed(2)}`
    },
    {
      key: 'SESSION_TOKENS',
      label: 'Session tokens',
      cur: sessionTokens,
      cap: caps.maxSessionTokens,
      fmt: (n) => `${Math.round(n).toLocaleString('en-US')} tok`
    },
    {
      key: 'DAILY_USD',
      label: 'Daily USD spend',
      cur: dailyUsd,
      cap: caps.maxDailyUsd,
      fmt: (n) => `$${n.toFixed(2)}`
    },
    {
      key: 'DAILY_TOKENS',
      label: 'Daily tokens',
      cur: dailyTokens,
      cap: caps.maxDailyTokens,
      fmt: (n) => `${Math.round(n).toLocaleString('en-US')} tok`
    }
  ];

  for (const c of checks) {
    if (c.cap !== null && c.cur >= c.cap) {
      return {
        detectorId: 'DET-20',
        triggered: true,
        decision: 'deny',
        action: 'deny',
        subType: `SPEND_CAP_${c.key}_EXCEEDED`,
        sessionUsd,
        sessionTokens,
        dailyUsd,
        dailyTokens,
        reason: `[Burnoff DET-20 Spend Circuit Breaker] ${c.label} reached ${c.fmt(c.cur)} (limit ${c.fmt(c.cap)}). Halting tool execution to stop runaway spend.`
      };
    }
  }

  const warnings = [];
  for (const c of checks) {
    if (c.cap !== null && c.cur >= c.cap * caps.warnAtRatio) {
      const pct = Math.round((c.cur / c.cap) * 100);
      warnings.push(`${c.label} at ${c.fmt(c.cur)} / ${c.fmt(c.cap)} (${pct}%)`);
    }
  }
  if (warnings.length > 0) {
    return {
      detectorId: 'DET-20',
      triggered: true,
      decision: 'allow',
      action: 'advisory',
      subType: 'SPEND_CAP_WARNING',
      sessionUsd,
      sessionTokens,
      dailyUsd,
      dailyTokens,
      reason: `[Burnoff DET-20 Spend Budget Warning] ${warnings.join('; ')}. Wrap up or raise budget limits in .burnoff.yaml.`
    };
  }

  return {
    detectorId: 'DET-20',
    triggered: false,
    decision: 'allow',
    action: 'allow',
    sessionUsd,
    sessionTokens,
    dailyUsd,
    dailyTokens
  };
}

export default {
  hasActiveBudgetCap,
  updateSessionSpendFromTranscript,
  syncDailySpendLedger,
  evaluateSpendCircuitBreaker
};
