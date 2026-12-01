/**
 * @file src/storage/ledger.mjs
 * Append-only `.jsonl` Saved-Quota Receipt Ledger (`burnoff_ledger.jsonl`).
 *
 * Strict Invariant:
 * - Initialized strictly at `0` tokens and `$0.00` USD.
 * - Cross-process `.dedupe.json` protected by `withFileLockSync`.
 * - Monthly `YYYY-MM.jsonl` rotation + `.rollup.json`.
 * - 3 orthogonal buckets (`avoided_write`, `realized_prompt_bill`, `platform_cache_discount`).
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteFileSync, atomicWriteJsonSync } from './atomic-io.mjs';
import { withFileLockSync } from './file-lock.mjs';
import { noteSuppressed } from './diagnostics.mjs';
import { getBurnoffLedgerDir, getHomeDir, ensureDirSync } from '../config/paths.mjs';
import { valuateCall } from '../config/pricing.mjs';

export const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
export const CONSERVATIVE_OUTPUT_TOKENS_PER_SEC = 65;

export const LEDGER_BUCKETS = Object.freeze({
  AVOIDED_WRITE: 'avoided_write',
  REALIZED_PROMPT_BILL: 'realized_prompt_bill',
  PLATFORM_CACHE_DISCOUNT: 'platform_cache_discount'
});

const VALID_LEDGER_BUCKETS = new Set(Object.values(LEDGER_BUCKETS));

export const SAVINGS_EVENT_TYPES = Object.freeze({
  COLD_PREFILL_AVOIDED: 'COLD_PREFILL_AVOIDED',
  CLI_DUMP_COMPRESSED: 'CLI_DUMP_COMPRESSED',
  LOOP_TURN_PREVENTED: 'LOOP_TURN_PREVENTED',
  BOUNDED_READ_ENFORCED: 'BOUNDED_READ_ENFORCED',
  SCOPE_QUOTA_BRAKE: 'SCOPE_QUOTA_BRAKE',
  CACHE_READ_DISCOUNT: 'CACHE_READ_DISCOUNT',
  CACHE_HIT_PRESERVED: 'CACHE_HIT_PRESERVED',
  REALIZED_PROMPT_BILL_SAVINGS: 'REALIZED_PROMPT_BILL_SAVINGS'
});

export const SAVINGS_BUCKETS = Object.freeze({
  cacheReadDiscount: Object.freeze({
    id: 'cacheReadDiscount',
    label: 'Prompt Cache Read Discounts (0.10x)',
    shortLabel: 'Cache Read Discounts',
    rawCategories: Object.freeze(['CACHE_READ_DISCOUNT', 'CACHE_HIT_PRESERVED'])
  }),
  prefixBustAvoided: Object.freeze({
    id: 'prefixBustAvoided',
    label: 'Warm-Prefix Busts Avoided',
    shortLabel: 'Prefix Busts Avoided',
    rawCategories: Object.freeze(['COLD_PREFILL_AVOIDED', 'PREFIX_MUTATION_DEFERRED'])
  }),
  toolOutputCompressed: Object.freeze({
    id: 'toolOutputCompressed',
    label: 'CLI Output FTS5 Compression & Artifact Offloads',
    shortLabel: 'Tool Output Compressed',
    rawCategories: Object.freeze([
      'LOSSLESS_POST_SANITIZER',
      'ARTIFACT_OFFLOAD_4K',
      'TOOL_OUTPUT_COMPRESSED',
      'CLI_FTS5_COMPRESSED',
      'CLI_DUMP_COMPRESSED'
    ])
  }),
  loopAndReadGuarded: Object.freeze({
    id: 'loopAndReadGuarded',
    label: 'Loop Breaker & Bounded-Read Interventions',
    shortLabel: 'Loop & Read Guards',
    rawCategories: Object.freeze([
      'LOOP_TURN_PREVENTED',
      'BOUNDED_READ_ENFORCED',
      'SCOPE_QUOTA_BRAKE',
      'DET_04_LOOP_BREAKER',
      'READ_CLAMPED'
    ])
  })
});

function safeReadText(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    noteSuppressed('ledger:safeReadText', err);
    return null;
  }
}

function safeReadJson(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    noteSuppressed('ledger:safeReadJson', err);
    return fallback;
  }
}

function safeReaddir(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) return [];
    return fs.readdirSync(dirPath);
  } catch (err) {
    noteSuppressed('ledger:safeReaddir', err);
    return [];
  }
}

function safeAppendJsonl(filePath, entry, options = {}) {
  try {
    ensureDirSync(path.dirname(filePath));
    const line = `${JSON.stringify(entry)}\n`;
    const locked = withFileLockSync(
      filePath,
      () => {
        fs.appendFileSync(filePath, line, 'utf8');
        return true;
      },
      options
    );
    return locked === true;
  } catch (err) {
    noteSuppressed('ledger:safeAppendJsonl', err);
    return false;
  }
}

/**
 * Resolves the Burnoff ledger file path (`options.ledgerPath`, or `~/.burnoff/ledger/burnoff_ledger.jsonl`).
 */
export function getLedgerFilePath(options = {}) {
  if (typeof options.ledgerPath === 'string' && options.ledgerPath.trim()) {
    return options.ledgerPath.trim();
  }
  const explicitHomeDir = typeof options.homeDir === 'string' && options.homeDir.trim() ? options.homeDir.trim() : null;
  return path.join(getBurnoffLedgerDir(explicitHomeDir), 'burnoff_ledger.jsonl');
}

/**
 * @param {number | string} [tsMs]
 */
export function getLedgerMonthKey(tsMs = Date.now()) {
  const n = typeof tsMs === 'string' && !/^\d+(?:\.\d+)?$/.test(tsMs.trim()) ? Date.parse(tsMs) : Number(tsMs);
  const d = new Date(Number.isFinite(n) && n > 0 ? n : Date.now());
  return d.toISOString().slice(0, 7);
}

function getPreviousMonthKey(monthKey) {
  const m = String(monthKey || '').match(/^(\d{4})-(\d{2})$/);
  if (!m) return null;
  let y = Number(m[1]);
  let mo = Number(m[2]) - 1;
  if (mo < 1) {
    y -= 1;
    mo = 12;
  }
  return `${y}-${String(mo).padStart(2, '0')}`;
}

function getLedgerShardPaths(basePath) {
  const dir = path.dirname(basePath);
  const baseName = path.basename(basePath);
  const dotIdx = baseName.lastIndexOf('.');
  const stem = dotIdx > 0 ? baseName.slice(0, dotIdx) : baseName;
  const ext = dotIdx > 0 ? baseName.slice(dotIdx) : '.jsonl';
  return {
    dir,
    stem,
    ext,
    rollupPath: path.join(dir, `${stem}.rollup.json`),
    forMonth: (ym) => path.join(dir, `${stem}.${ym}${ext}`)
  };
}

export function computeDedupeKey({
  sessionId = 'default',
  category = 'CACHE_READ_DISCOUNT',
  dedupeId = '',
  turnId = '',
  detail = ''
} = {}) {
  const token = String(dedupeId || turnId || '').trim();
  if (token) {
    return `${String(sessionId || 'default')}::${String(category)}::${token}`;
  }
  const digest = crypto.createHash('sha1').update(`${sessionId}|${category}|${detail}`).digest('hex').slice(0, 12);
  return `${String(sessionId || 'default')}::${String(category)}::${digest}`;
}

export function normalizeSavingsBucketId(rawCategory = '') {
  const upper = String(rawCategory || '')
    .trim()
    .toUpperCase();
  for (const [bucketId, spec] of Object.entries(SAVINGS_BUCKETS)) {
    if (spec.rawCategories.includes(upper) || bucketId.toUpperCase() === upper) {
      return bucketId;
    }
  }
  if (upper.includes('CACHE')) return 'cacheReadDiscount';
  if (upper.includes('PREFIX')) return 'prefixBustAvoided';
  if (upper.includes('SANITIZ') || upper.includes('OFFLOAD') || upper.includes('COMPRESS') || upper.includes('FTS5')) {
    return 'toolOutputCompressed';
  }
  return 'loopAndReadGuarded';
}

/**
 * @param {string | Record<string, any>} [entryOrCategory]
 * @returns {string}
 */
export function classifyLedgerBucket(entryOrCategory = '') {
  if (entryOrCategory && typeof entryOrCategory === 'object') {
    const explicit = String(entryOrCategory.ledgerBucket || '').trim();
    if (VALID_LEDGER_BUCKETS.has(/** @type {any} */ (explicit))) {
      return explicit;
    }
    return classifyLedgerBucket(entryOrCategory.category || '');
  }
  const upper = String(entryOrCategory || '')
    .trim()
    .toUpperCase();
  if (upper === 'REALIZED_PROMPT_BILL_SAVINGS' || upper.includes('REALIZED_PROMPT_BILL')) {
    return LEDGER_BUCKETS.REALIZED_PROMPT_BILL;
  }
  if (normalizeSavingsBucketId(upper) === 'cacheReadDiscount') {
    return LEDGER_BUCKETS.PLATFORM_CACHE_DISCOUNT;
  }
  return LEDGER_BUCKETS.AVOIDED_WRITE;
}

function parseLedgerJsonlText(raw) {
  if (!raw) return [];
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const entries = [];
  const seenTurnKeys = new Set();
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.turnId === 'string' && parsed.turnId.trim()) {
          const key = `${parsed.sessionId || 'default'}::${parsed.category || 'CACHE_READ_DISCOUNT'}::${parsed.turnId.trim()}`;
          if (seenTurnKeys.has(key)) continue;
          seenTurnKeys.add(key);
        }
        entries.push(parsed);
      }
    } catch (err) {
      noteSuppressed('ledger:parseLine', err);
    }
  }
  return entries;
}

/**
 * Rotates prior-month entries into `burnoff_ledger.YYYY-MM.jsonl` and updates `.rollup.json`.
 */
export function rotateMonthlyLedger(options = {}) {
  const filePath = getLedgerFilePath(options);
  const shards = getLedgerShardPaths(filePath);
  const nowMs = Number(options.nowMs || Date.now());
  const currentMonth = getLedgerMonthKey(nowMs);

  let result = { rotatedCount: 0, closedMonths: [], currentCount: 0, rollupPath: shards.rollupPath };
  withFileLockSync(
    filePath,
    (lockCtx) => {
      const raw = safeReadText(filePath);
      const entries = parseLedgerJsonlText(raw);
      const currentEntries = [];
      const closedByMonth = new Map();

      for (const entry of entries) {
        const ym = getLedgerMonthKey(entry.timestamp || nowMs);
        if (ym !== currentMonth) {
          if (!closedByMonth.has(ym)) closedByMonth.set(ym, []);
          closedByMonth.get(ym).push(entry);
        } else {
          currentEntries.push(entry);
        }
      }

      if (closedByMonth.size === 0) {
        result = {
          rotatedCount: 0,
          closedMonths: [],
          currentCount: currentEntries.length,
          rollupPath: shards.rollupPath
        };
        return;
      }

      const rollup = safeReadJson(shards.rollupPath, { schemaRev: 1, months: {} }) || {
        schemaRev: 1,
        months: {}
      };
      if (!rollup.months || typeof rollup.months !== 'object') rollup.months = {};

      let rotatedCount = 0;
      const closedMonths = [];
      for (const [ym, movedEntries] of closedByMonth.entries()) {
        lockCtx?.refreshLock?.();
        const shardPath = shards.forMonth(ym);
        const existingShard = parseLedgerJsonlText(safeReadText(shardPath));
        const combined = [...existingShard];
        const seen = new Set(
          existingShard
            .filter((e) => typeof e.turnId === 'string' && e.turnId.trim())
            .map((e) => `${e.sessionId || 'default'}::${e.category || 'CACHE_READ_DISCOUNT'}::${e.turnId.trim()}`)
        );
        for (const e of movedEntries) {
          const tk =
            typeof e.turnId === 'string' && e.turnId.trim()
              ? `${e.sessionId || 'default'}::${e.category || 'CACHE_READ_DISCOUNT'}::${e.turnId.trim()}`
              : null;
          if (tk && seen.has(tk)) continue;
          if (tk) seen.add(tk);
          combined.push(e);
          rotatedCount += 1;
        }
        atomicWriteFileSync(
          shardPath,
          combined.map((e) => JSON.stringify(e)).join('\n') + (combined.length > 0 ? '\n' : ''),
          { encoding: 'utf8' }
        );

        const monthSummary = {
          avoidedWriteTokens: 0,
          avoidedWriteUSD: 0,
          platformCacheTokens: 0,
          platformCacheUSD: 0,
          realizedPromptBillTokens: 0,
          realizedPromptBillUSD: 0,
          entryCount: combined.length
        };
        for (const e of combined) {
          const b = classifyLedgerBucket(e);
          const tok = Number(e.savedTokens || 0);
          const usd = Number(e.savedUSD || 0);
          if (b === LEDGER_BUCKETS.REALIZED_PROMPT_BILL) {
            monthSummary.realizedPromptBillTokens += Math.round(tok);
            monthSummary.realizedPromptBillUSD = Number((monthSummary.realizedPromptBillUSD + usd).toFixed(6));
          } else if (b === LEDGER_BUCKETS.PLATFORM_CACHE_DISCOUNT) {
            monthSummary.platformCacheTokens += Math.max(0, tok);
            monthSummary.platformCacheUSD = Number((monthSummary.platformCacheUSD + usd).toFixed(6));
          } else {
            monthSummary.avoidedWriteTokens += Math.max(0, tok);
            monthSummary.avoidedWriteUSD = Number((monthSummary.avoidedWriteUSD + usd).toFixed(6));
          }
        }
        rollup.months[ym] = monthSummary;
        closedMonths.push(ym);
      }

      rollup.lastRotatedAt = new Date(nowMs).toISOString();
      atomicWriteJsonSync(shards.rollupPath, rollup);
      atomicWriteFileSync(
        filePath,
        currentEntries.map((e) => JSON.stringify(e)).join('\n') + (currentEntries.length > 0 ? '\n' : ''),
        { encoding: 'utf8' }
      );

      result = {
        rotatedCount,
        closedMonths: closedMonths.sort(),
        currentCount: currentEntries.length,
        rollupPath: shards.rollupPath
      };
    },
    { onTimeout: 'throw', ...options }
  );
  return result;
}

export function readLedgerEntries(options = {}) {
  const filePath = getLedgerFilePath(options);
  try {
    const shards = getLedgerShardPaths(filePath);
    const nowMs = Number(options.nowMs || Date.now());
    const currentMonth = getLedgerMonthKey(nowMs);
    const prevMonth = getPreviousMonthKey(currentMonth);
    const pathsToRead = [];

    if (options.includeAllShards === true) {
      const files = safeReaddir(shards.dir).filter(
        (n) =>
          n.startsWith(`${shards.stem}.`) &&
          n.endsWith(shards.ext) &&
          /^\d{4}-\d{2}$/.test(n.slice(shards.stem.length + 1, -shards.ext.length))
      );
      files.sort();
      for (const f of files) {
        pathsToRead.push(path.join(shards.dir, f));
      }
    } else if (prevMonth && options.includePrevMonthShard !== false) {
      pathsToRead.push(shards.forMonth(prevMonth));
    }
    pathsToRead.push(filePath);

    const combinedRaw = pathsToRead
      .map((p) => safeReadText(p))
      .filter(Boolean)
      .join('\n');
    if (!combinedRaw) return [];
    return parseLedgerJsonlText(combinedRaw);
  } catch (err) {
    noteSuppressed('ledger:readEntries', err);
    return [];
  }
}

export function readLedgerEvents(options = {}) {
  return readLedgerEntries(options);
}

const WALL_CLOCK_SPIKE_CATEGORIES = new Set(['RETRY_CHURN', 'LOOP_HALTED', 'LOOP_TURN_PREVENTED']);

export function estimateSavedWallClockSeconds(params = {}) {
  const category = String(params.category || '');
  const ledgerBucket = classifyLedgerBucket({ ledgerBucket: params.ledgerBucket, category });
  if (ledgerBucket === LEDGER_BUCKETS.REALIZED_PROMPT_BILL) {
    return { seconds: 0, provenance: null };
  }

  const explicitSec = Number(params.savedWallClockSeconds);
  if (Number.isFinite(explicitSec) && explicitSec > 0) {
    return {
      seconds: Number(Math.max(0, explicitSec).toFixed(2)),
      provenance: params.wallClockProvenance || 'measured_latency'
    };
  }

  const elapsedMs = Number(params.elapsedMs);
  if (Number.isFinite(elapsedMs) && elapsedMs > 0) {
    return { seconds: Number((elapsedMs / 1000).toFixed(2)), provenance: 'measured_latency' };
  }

  const avgTtftMs = Number(params.avgTtftMs);
  if (Number.isFinite(avgTtftMs) && avgTtftMs > 0) {
    return { seconds: Number((avgTtftMs / 1000).toFixed(2)), provenance: 'measured_latency' };
  }

  if (ledgerBucket === LEDGER_BUCKETS.PLATFORM_CACHE_DISCOUNT) {
    return { seconds: 0, provenance: null };
  }

  const savedOutputOrThinking = Number(params.savedOutputOrThinkingTokens || 0);
  const candidateTokens =
    Number.isFinite(savedOutputOrThinking) && savedOutputOrThinking > 0
      ? savedOutputOrThinking
      : WALL_CLOCK_SPIKE_CATEGORIES.has(category.toUpperCase())
        ? Number(params.savedTokens || 0)
        : 0;
  if (Number.isFinite(candidateTokens) && candidateTokens > 0) {
    const rawTps = Number(params.modelTokensPerSec);
    const tps = Number.isFinite(rawTps) && rawTps > 0 ? rawTps : CONSERVATIVE_OUTPUT_TOKENS_PER_SEC;
    return { seconds: Number((candidateTokens / tps).toFixed(2)), provenance: 'conservative_throughput_floor' };
  }

  return { seconds: 0, provenance: null };
}

export function recordSavingsReceipt(receipt = {}, options = {}) {
  const filePath = getLedgerFilePath(options);
  const category = String(receipt.category || 'CACHE_READ_DISCOUNT');
  const ledgerBucket = classifyLedgerBucket({ ledgerBucket: receipt.ledgerBucket, category });
  const isRealizedBucket = ledgerBucket === LEDGER_BUCKETS.REALIZED_PROMPT_BILL;
  const rawTokens = Number(receipt.savedTokens || 0);
  const rawUsd = Number(receipt.savedUSD || 0);
  const savedTokens = isRealizedBucket
    ? Number.isFinite(rawTokens)
      ? Math.round(rawTokens)
      : 0
    : Math.max(0, Math.round(Number.isFinite(rawTokens) ? rawTokens : 0));
  const savedUSD = isRealizedBucket
    ? Number.isFinite(rawUsd)
      ? Number(rawUsd.toFixed(6))
      : 0
    : Math.max(0, Number((Number.isFinite(rawUsd) ? rawUsd : 0).toFixed(6)));
  const hasWriteRate =
    typeof receipt.writeRateUSD === 'number' && Number.isFinite(receipt.writeRateUSD) && receipt.writeRateUSD >= 0;
  const wallClock = estimateSavedWallClockSeconds({
    ...receipt,
    category,
    ledgerBucket,
    savedTokens
  });

  const entry = {
    timestamp: receipt.timestamp || options.nowMs || Date.now(),
    sessionId: String(receipt.sessionId || 'default'),
    category,
    ledgerBucket,
    modelId: String(receipt.modelId || 'claude-sonnet-5-5'),
    savedTokens,
    savedUSD,
    detail: String(receipt.detail || ''),
    ...(receipt.cwd || options.cwd ? { cwd: String(receipt.cwd || options.cwd) } : {}),
    ...(wallClock.seconds > 0
      ? {
          savedWallClockSeconds: wallClock.seconds,
          ...(wallClock.provenance ? { wallClockProvenance: wallClock.provenance } : {})
        }
      : {}),
    ...(hasWriteRate ? { writeRateUSD: Number(receipt.writeRateUSD.toFixed(6)) } : {}),
    ...(receipt.exPost && typeof receipt.exPost === 'object' ? { exPost: receipt.exPost } : {}),
    ...(receipt.rawClampedTokens !== undefined ? { rawClampedTokens: receipt.rawClampedTokens } : {}),
    ...(receipt.rereadDiscountApplied !== undefined ? { rereadDiscountApplied: receipt.rereadDiscountApplied } : {}),
    ...(receipt.detectorId ? { detectorId: String(receipt.detectorId) } : {}),
    ...(receipt.ring0Violation ? { ring0Violation: true } : {}),
    ...(receipt.turnId ? { turnId: String(receipt.turnId) } : {})
  };

  const ok = safeAppendJsonl(filePath, entry, options);
  return { ok, entry, filePath };
}

export function recordSavedQuotaEvent(receipt = {}, options = {}) {
  return recordSavingsReceipt(receipt, options);
}

const recordedTurnSavingsKeys = new Set();
const recordedInterventionKeys = new Set();

export function recordInterventionSavings(params = {}, options = {}) {
  const sessionId = String(params.sessionId || options.sessionId || 'default');
  const category = String(params.category || 'COLD_PREFILL_AVOIDED');
  const modelId = String(params.modelId || 'claude-sonnet-5-5');
  const savedTokens = Math.max(0, Math.round(Number(params.savedTokens || 0)));
  let savedUSD = Math.max(0, Number(params.savedUSD || 0));
  const precomputedWallClock = estimateSavedWallClockSeconds({
    ...params,
    category,
    ledgerBucket: LEDGER_BUCKETS.AVOIDED_WRITE,
    savedTokens
  });

  if (savedTokens <= 0 && savedUSD <= 0 && precomputedWallClock.seconds <= 0) {
    return { recorded: false, deduplicated: false, receipt: null };
  }

  if (savedUSD <= 0 && savedTokens > 0) {
    const val = valuateCall({
      model: modelId,
      inputTokens: savedTokens,
      cwd: options.cwd ?? null,
      homeDir: options.homeDir ?? null,
      timestampMs: options.nowMs ?? null
    });
    savedUSD = Math.max(0, Number(val.totalEstimatedUsd || 0));
  }

  const ledgerPath = getLedgerFilePath(options);
  const dedupeToken = params.dedupeId || params.turnId || '';
  const dedupeShortKey = dedupeToken ? `${sessionId}::${category}::${dedupeToken}` : null;
  const dedupeMemKey = dedupeShortKey ? `${ledgerPath}::${dedupeShortKey}` : null;
  if (dedupeMemKey && recordedInterventionKeys.has(dedupeMemKey)) {
    return { recorded: false, deduplicated: true, receipt: null };
  }

  const dedupeIndexPath = `${ledgerPath}.dedupe.json`;
  const nowMs = Number(options.nowMs ?? Date.now());
  const writeUnderLock = () => {
    let prunedEntries = null;
    if (dedupeShortKey) {
      if (recordedInterventionKeys.has(dedupeMemKey)) {
        return { recorded: false, deduplicated: true, receipt: null };
      }
      const existing = safeReadJson(dedupeIndexPath, null);
      const rawKeys =
        existing && typeof existing.keys === 'object' && !Array.isArray(existing.keys) ? existing.keys : {};
      if (Object.prototype.hasOwnProperty.call(rawKeys, dedupeShortKey)) {
        recordedInterventionKeys.add(dedupeMemKey);
        return { recorded: false, deduplicated: true, receipt: null };
      }

      prunedEntries = Object.entries(rawKeys).filter(
        ([, ts]) => Number.isFinite(Number(ts)) && nowMs - Number(ts) <= THIRTY_DAYS_MS
      );
      prunedEntries.push([dedupeShortKey, nowMs]);
      if (prunedEntries.length > 10_000) {
        prunedEntries.sort((a, b) => Number(b[1]) - Number(a[1]));
        prunedEntries.length = 10_000;
      }
    }

    const res = recordSavingsReceipt(
      {
        sessionId,
        turnId: dedupeToken || undefined,
        ...(params.cwd || options.cwd ? { cwd: String(params.cwd || options.cwd) } : {}),
        category,
        ledgerBucket: LEDGER_BUCKETS.AVOIDED_WRITE,
        modelId,
        savedTokens,
        savedUSD,
        ...(params.rawClampedTokens !== undefined ? { rawClampedTokens: params.rawClampedTokens } : {}),
        ...(params.rereadDiscountApplied !== undefined ? { rereadDiscountApplied: params.rereadDiscountApplied } : {}),
        ...(params.savedWallClockSeconds !== undefined ? { savedWallClockSeconds: params.savedWallClockSeconds } : {}),
        ...(params.elapsedMs !== undefined ? { elapsedMs: params.elapsedMs } : {}),
        ...(params.avgTtftMs !== undefined ? { avgTtftMs: params.avgTtftMs } : {}),
        ...(params.savedOutputOrThinkingTokens !== undefined
          ? { savedOutputOrThinkingTokens: params.savedOutputOrThinkingTokens }
          : {}),
        ...(params.modelTokensPerSec !== undefined ? { modelTokensPerSec: params.modelTokensPerSec } : {}),
        ...(params.wallClockProvenance ? { wallClockProvenance: params.wallClockProvenance } : {}),
        ...(typeof params.writeRateUSD === 'number' && Number.isFinite(params.writeRateUSD)
          ? { writeRateUSD: params.writeRateUSD }
          : {}),
        detail: String(params.detail || '')
      },
      options
    );

    if (res.ok && dedupeShortKey && prunedEntries) {
      atomicWriteJsonSync(dedupeIndexPath, { schemaRev: 1, keys: Object.fromEntries(prunedEntries) });
      recordedInterventionKeys.add(dedupeMemKey);
    }

    return { recorded: res.ok, deduplicated: false, receipt: res.entry };
  };

  return dedupeShortKey
    ? withFileLockSync(dedupeIndexPath, writeUnderLock, {
        ...options,
        fallbackValue: { recorded: false, deduplicated: false, skippedByLockTimeout: true, receipt: null }
      })
    : writeUnderLock();
}

export function computeExPostRealizedSavings(params = {}) {
  const baselinePromptBillTokens = Math.round(Number(params.baselinePromptBillTokens || 0));
  const actualPromptBillTokens = Math.round(Number(params.actualPromptBillTokens || 0));
  const baselineCostUSD = Number(Number(params.baselineCostUSD || 0).toFixed(6));
  const actualCostUSD = Number(Number(params.actualCostUSD || 0).toFixed(6));
  const realizedPromptBillTokens = baselinePromptBillTokens - actualPromptBillTokens;
  const realizedCostUSD = Number((baselineCostUSD - actualCostUSD).toFixed(6));
  const avoidedWriteTokens = Math.max(0, Math.round(Number(params.avoidedWriteTokens || 0)));
  const tolerancePct = Math.max(0, Number(params.tolerancePct ?? 25));

  const hasEstTok =
    params.estimatedRealizedTokens !== null &&
    params.estimatedRealizedTokens !== undefined &&
    Number.isFinite(Number(params.estimatedRealizedTokens));
  const estimatedRealizedTokens = hasEstTok ? Math.round(Number(params.estimatedRealizedTokens)) : null;

  let tokenErrorPct = null;
  let withinTokenTolerance = null;
  if (hasEstTok && realizedPromptBillTokens !== 0) {
    tokenErrorPct = Number(
      (
        (Math.abs(estimatedRealizedTokens - realizedPromptBillTokens) / Math.abs(realizedPromptBillTokens)) *
        100
      ).toFixed(2)
    );
    withinTokenTolerance = tokenErrorPct <= tolerancePct;
  }

  const hasEstUsd =
    params.estimatedRealizedUSD !== null &&
    params.estimatedRealizedUSD !== undefined &&
    Number.isFinite(Number(params.estimatedRealizedUSD));
  const estimatedRealizedUSD = hasEstUsd ? Number(Number(params.estimatedRealizedUSD).toFixed(6)) : null;

  let usdErrorPct = null;
  let withinUsdTolerance = null;
  if (hasEstUsd && realizedCostUSD !== 0) {
    usdErrorPct = Number(
      ((Math.abs(estimatedRealizedUSD - realizedCostUSD) / Math.abs(realizedCostUSD)) * 100).toFixed(2)
    );
    withinUsdTolerance = usdErrorPct <= tolerancePct;
  }

  return {
    bucket: LEDGER_BUCKETS.REALIZED_PROMPT_BILL,
    provenance: 'ex_post_realized_prompt_bill',
    baselinePromptBillTokens,
    actualPromptBillTokens,
    realizedPromptBillTokens,
    baselineCostUSD,
    actualCostUSD,
    realizedCostUSD,
    avoidedWriteTokens,
    estimatedRealizedTokens,
    estimatedRealizedUSD,
    tolerancePct,
    tokenErrorPct,
    withinTokenTolerance,
    usdErrorPct,
    withinUsdTolerance
  };
}

export function recordRealizedPromptBillSavings(params = {}, options = {}) {
  const sessionId = String(params.sessionId || options.sessionId || 'default');
  const modelId = String(params.modelId || 'claude-sonnet-5-5');
  const exPost = computeExPostRealizedSavings({
    baselinePromptBillTokens:
      params.baselinePromptBillTokens ?? params.realizedPromptBillTokens ?? params.savedTokens ?? 0,
    actualPromptBillTokens: params.actualPromptBillTokens ?? 0,
    baselineCostUSD: params.baselineCostUSD ?? params.realizedCostUSD ?? params.savedUSD ?? 0,
    actualCostUSD: params.actualCostUSD ?? 0,
    avoidedWriteTokens: params.avoidedWriteTokens ?? 0,
    estimatedRealizedTokens: params.estimatedRealizedTokens ?? null,
    estimatedRealizedUSD: params.estimatedRealizedUSD ?? null,
    tolerancePct: params.tolerancePct ?? 25
  });

  const dedupeToken = params.dedupeId || params.turnId || '';
  const dedupeKey = dedupeToken
    ? `${getLedgerFilePath(options)}::${sessionId}::REALIZED_PROMPT_BILL_SAVINGS::${dedupeToken}`
    : null;
  if (dedupeKey && recordedInterventionKeys.has(dedupeKey)) {
    return { recorded: false, deduplicated: true, exPost, receipt: null };
  }

  const signTok = exPost.realizedPromptBillTokens >= 0 ? '+' : '';
  const res = recordSavingsReceipt(
    {
      sessionId,
      turnId: dedupeToken || undefined,
      category: 'REALIZED_PROMPT_BILL_SAVINGS',
      ledgerBucket: LEDGER_BUCKETS.REALIZED_PROMPT_BILL,
      modelId,
      savedTokens: exPost.realizedPromptBillTokens,
      savedUSD: exPost.realizedCostUSD,
      exPost,
      detail: String(
        params.detail ||
          `Ex-post realized prompt-bill delta (${signTok}${exPost.realizedPromptBillTokens} tok, $${exPost.realizedCostUSD.toFixed(4)})`
      )
    },
    options
  );

  if (dedupeKey && res.ok) {
    recordedInterventionKeys.add(dedupeKey);
  }

  return { recorded: res.ok, deduplicated: false, exPost, receipt: res.entry };
}

/**
 * Evaluates a single turn usage payload via `valuateCall` and exposes the ledger turnCost view.
 * @param {Record<string, any>} usage
 * @param {Record<string, any>} [options]
 */
function valuateTurnForLedger(usage = {}, options = {}) {
  const val = valuateCall({
    ...usage,
    cwd: options.cwd ?? usage.cwd ?? null,
    homeDir: options.homeDir ?? usage.homeDir ?? null,
    timestampMs: options.timestampMs ?? options.nowMs ?? usage.timestampMs ?? null,
    serviceTier: options.serviceTier ?? usage.serviceTier ?? 'standard'
  });
  return {
    modelId: val.card.modelId,
    unknownModel: val.card.unmappedModel,
    tokens: {
      cacheRead: val.cachedTokens,
      totalPrompt: val.promptTokens,
      output: val.outputTokens,
      thinking: val.thinkingTokens
    },
    costsUSD: {
      totalActualSpendUSD: val.totalEstimatedUsd === null ? null : Number(val.totalEstimatedUsd.toFixed(6)),
      netCacheSavingsUSD: val.netCacheSavingsUsd === null ? null : Number(val.netCacheSavingsUsd.toFixed(6))
    },
    cliffTriggered: val.card.cliffTriggered
  };
}

export function recordTurnCacheSavings(usage = {}, options = {}) {
  const sessionId = String(usage.sessionId || options.sessionId || 'default');
  const turnId =
    usage.turnId || usage.turn_id || usage.messageId || usage.message_id || usage.message?.id || options.turnId || null;

  const dedupeKey = turnId ? `${getLedgerFilePath(options)}::${sessionId}::${turnId}` : null;
  if (dedupeKey) {
    if (recordedTurnSavingsKeys.has(dedupeKey)) {
      const turnCost = valuateTurnForLedger(usage, options);
      return { recorded: false, deduplicated: true, turnCost, receipt: null };
    }
    const existing = readLedgerEntries(options);
    if (existing.some((e) => e.sessionId === sessionId && e.turnId === String(turnId))) {
      recordedTurnSavingsKeys.add(dedupeKey);
      const turnCost = valuateTurnForLedger(usage, options);
      return { recorded: false, deduplicated: true, turnCost, receipt: null };
    }
  }

  const turnCost = valuateTurnForLedger(usage, options);
  const savedUSD = Math.max(0, Number(turnCost.costsUSD.netCacheSavingsUSD || 0));
  const savedTokens = Math.max(0, Number(turnCost.tokens.cacheRead || 0));

  if (savedUSD <= 0 && savedTokens <= 0) {
    return { recorded: false, turnCost, receipt: null };
  }

  const receipt = recordSavingsReceipt(
    {
      sessionId,
      turnId,
      category: 'CACHE_READ_DISCOUNT',
      ledgerBucket: LEDGER_BUCKETS.PLATFORM_CACHE_DISCOUNT,
      modelId: turnCost.modelId,
      savedTokens,
      savedUSD,
      detail: `Warm cache read (${savedTokens.toLocaleString()} tok, total prompt ${turnCost.tokens.totalPrompt.toLocaleString()} tok)`
    },
    options
  );

  if (dedupeKey && receipt.ok) {
    recordedTurnSavingsKeys.add(dedupeKey);
  }

  return { recorded: receipt.ok, turnCost, receipt: receipt.entry };
}

export function getSavedQuotaReceiptSummary(options = {}) {
  const nowMs = Number(options.nowMs || Date.now());
  const cutoff30d = nowMs - THIRTY_DAYS_MS;
  const allEntries = readLedgerEntries(options);
  const filtered = options.sessionId ? allEntries.filter((e) => e.sessionId === options.sessionId) : allEntries;

  const targetSessionId =
    options.sessionId ||
    options.activeSessionId ||
    (allEntries.length > 0 ? allEntries[allEntries.length - 1].sessionId : 'default');

  let totalSavedTokens = 0;
  let totalSavedUSD = 0;
  let totalSavedWallClockSeconds = 0;
  let legacyEntryCount = 0;
  const byCategory = {};

  const categories = {};
  for (const [bucketId, spec] of Object.entries(SAVINGS_BUCKETS)) {
    categories[bucketId] = {
      id: bucketId,
      label: spec.label,
      shortLabel: spec.shortLabel,
      savedTokens: 0,
      savedUSD: 0,
      sessionSavedTokens: 0,
      sessionSavedUSD: 0,
      count: 0
    };
  }

  const buckets = {
    avoidedWrites: {
      id: LEDGER_BUCKETS.AVOIDED_WRITE,
      label: 'Real-Time Avoided Writes (Burnoff Hooks & Guards)',
      provenance: 'realtime_avoided_write',
      tokens: 0,
      usd: 0,
      writeRateUSD: 0,
      savedWallClockSeconds: 0,
      sessionTokens: 0,
      sessionUSD: 0,
      sessionSavedWallClockSeconds: 0,
      workspace30dTokens: 0,
      workspace30dUSD: 0,
      workspace30dWallClockSeconds: 0,
      count: 0,
      byCategory: {}
    },
    realizedPromptBill: {
      id: LEDGER_BUCKETS.REALIZED_PROMPT_BILL,
      label: 'Ex-Post Realized Prompt-Bill Savings',
      provenance: 'ex_post_realized_prompt_bill',
      tokens: 0,
      usd: 0,
      sessionTokens: 0,
      sessionUSD: 0,
      workspace30dTokens: 0,
      workspace30dUSD: 0,
      count: 0,
      withinToleranceCount: 0,
      checkedToleranceCount: 0
    },
    platformCacheDiscount: {
      id: LEDGER_BUCKETS.PLATFORM_CACHE_DISCOUNT,
      label: 'Platform KV-Cache Read Discount (Native Provider)',
      provenance: 'platform_kv_cache_discount',
      tokens: 0,
      usd: 0,
      sessionTokens: 0,
      sessionUSD: 0,
      workspace30dTokens: 0,
      workspace30dUSD: 0,
      count: 0,
      byCategory: {}
    }
  };

  for (const entry of filtered) {
    const ledgerBucket = classifyLedgerBucket(entry);
    const cat = entry.category || 'OTHER';

    if (ledgerBucket === LEDGER_BUCKETS.REALIZED_PROMPT_BILL) {
      const signedTokens = Number.isFinite(Number(entry.savedTokens)) ? Math.round(Number(entry.savedTokens)) : 0;
      const signedUsd = Number.isFinite(Number(entry.savedUSD)) ? Number(entry.savedUSD) : 0;
      buckets.realizedPromptBill.tokens += signedTokens;
      buckets.realizedPromptBill.usd = Number((buckets.realizedPromptBill.usd + signedUsd).toFixed(6));
      buckets.realizedPromptBill.count += 1;

      if (entry.exPost && typeof entry.exPost === 'object') {
        const hasUsdTol = entry.exPost.withinUsdTolerance !== null && entry.exPost.withinUsdTolerance !== undefined;
        const hasTokTol = entry.exPost.withinTokenTolerance !== null && entry.exPost.withinTokenTolerance !== undefined;
        if (hasUsdTol) {
          buckets.realizedPromptBill.checkedToleranceCount += 1;
          if (entry.exPost.withinUsdTolerance) buckets.realizedPromptBill.withinToleranceCount += 1;
        } else if (hasTokTol) {
          buckets.realizedPromptBill.checkedToleranceCount += 1;
          if (entry.exPost.withinTokenTolerance) buckets.realizedPromptBill.withinToleranceCount += 1;
        }
      }
      continue;
    }

    const tokens = Math.max(0, Number(entry.savedTokens || 0));
    const usd = Math.max(0, Number(entry.savedUSD || 0));
    const rawEntryWallClock = Number(entry.savedWallClockSeconds || 0);
    const entryWallClock =
      ledgerBucket === LEDGER_BUCKETS.AVOIDED_WRITE && Number.isFinite(rawEntryWallClock) && rawEntryWallClock > 0
        ? rawEntryWallClock
        : 0;
    totalSavedTokens += tokens;
    totalSavedUSD += usd;
    totalSavedWallClockSeconds += entryWallClock;
    legacyEntryCount += 1;

    if (!byCategory[cat]) {
      byCategory[cat] = { savedTokens: 0, savedUSD: 0, count: 0 };
    }
    byCategory[cat].savedTokens += tokens;
    byCategory[cat].savedUSD = Number((byCategory[cat].savedUSD + usd).toFixed(6));
    byCategory[cat].count += 1;

    const bucketId = normalizeSavingsBucketId(cat);
    const bucket = categories[bucketId];
    if (bucket) {
      bucket.savedTokens += tokens;
      bucket.savedUSD = Number((bucket.savedUSD + usd).toFixed(6));
      bucket.count += 1;
    }

    if (ledgerBucket === LEDGER_BUCKETS.PLATFORM_CACHE_DISCOUNT) {
      buckets.platformCacheDiscount.tokens += tokens;
      buckets.platformCacheDiscount.usd = Number((buckets.platformCacheDiscount.usd + usd).toFixed(6));
      buckets.platformCacheDiscount.count += 1;
      if (!buckets.platformCacheDiscount.byCategory[cat]) {
        buckets.platformCacheDiscount.byCategory[cat] = { savedTokens: 0, savedUSD: 0, count: 0 };
      }
      buckets.platformCacheDiscount.byCategory[cat].savedTokens += tokens;
      buckets.platformCacheDiscount.byCategory[cat].savedUSD = Number(
        (buckets.platformCacheDiscount.byCategory[cat].savedUSD + usd).toFixed(6)
      );
      buckets.platformCacheDiscount.byCategory[cat].count += 1;
    } else {
      const writeUsd =
        typeof entry.writeRateUSD === 'number' && Number.isFinite(entry.writeRateUSD) && entry.writeRateUSD >= 0
          ? Number(entry.writeRateUSD)
          : usd;
      buckets.avoidedWrites.tokens += tokens;
      buckets.avoidedWrites.usd = Number((buckets.avoidedWrites.usd + usd).toFixed(6));
      buckets.avoidedWrites.writeRateUSD = Number((buckets.avoidedWrites.writeRateUSD + writeUsd).toFixed(6));
      buckets.avoidedWrites.savedWallClockSeconds = Number(
        (buckets.avoidedWrites.savedWallClockSeconds + entryWallClock).toFixed(2)
      );
      buckets.avoidedWrites.count += 1;
      if (!buckets.avoidedWrites.byCategory[cat]) {
        buckets.avoidedWrites.byCategory[cat] = { savedTokens: 0, savedUSD: 0, count: 0 };
      }
      buckets.avoidedWrites.byCategory[cat].savedTokens += tokens;
      buckets.avoidedWrites.byCategory[cat].savedUSD = Number(
        (buckets.avoidedWrites.byCategory[cat].savedUSD + usd).toFixed(6)
      );
      buckets.avoidedWrites.byCategory[cat].count += 1;
    }
  }

  let sessionSavedTokens = 0;
  let sessionSavedUSD = 0;
  let sessionSavedWallClockSeconds = 0;
  let sessionEntryCount = 0;
  let workspace30dSavedTokens = 0;
  let workspace30dSavedUSD = 0;
  let workspace30dWallClockSeconds = 0;
  let workspace30dEntryCount = 0;

  for (const entry of allEntries) {
    const ledgerBucket = classifyLedgerBucket(entry);
    const ts = Number(entry.timestamp || nowMs);
    const isTargetSession =
      (!options.sessionId || entry.sessionId === targetSessionId) &&
      (entry.sessionId === targetSessionId || !options.activeSessionId);

    if (ledgerBucket === LEDGER_BUCKETS.REALIZED_PROMPT_BILL) {
      const signedTokens = Number.isFinite(Number(entry.savedTokens)) ? Math.round(Number(entry.savedTokens)) : 0;
      const signedUsd = Number.isFinite(Number(entry.savedUSD)) ? Number(entry.savedUSD) : 0;
      if (isTargetSession) {
        buckets.realizedPromptBill.sessionTokens += signedTokens;
        buckets.realizedPromptBill.sessionUSD = Number((buckets.realizedPromptBill.sessionUSD + signedUsd).toFixed(6));
      }
      if (ts >= cutoff30d) {
        buckets.realizedPromptBill.workspace30dTokens += signedTokens;
        buckets.realizedPromptBill.workspace30dUSD = Number(
          (buckets.realizedPromptBill.workspace30dUSD + signedUsd).toFixed(6)
        );
      }
      continue;
    }

    const tokens = Math.max(0, Number(entry.savedTokens || 0));
    const usd = Math.max(0, Number(entry.savedUSD || 0));
    const rawEntryWallClock = Number(entry.savedWallClockSeconds || 0);
    const entryWallClock =
      ledgerBucket === LEDGER_BUCKETS.AVOIDED_WRITE && Number.isFinite(rawEntryWallClock) && rawEntryWallClock > 0
        ? rawEntryWallClock
        : 0;
    const bucketId = normalizeSavingsBucketId(entry.category || 'OTHER');

    if (isTargetSession) {
      sessionSavedTokens += tokens;
      sessionSavedUSD += usd;
      sessionSavedWallClockSeconds += entryWallClock;
      sessionEntryCount += 1;
      if (categories[bucketId]) {
        categories[bucketId].sessionSavedTokens += tokens;
        categories[bucketId].sessionSavedUSD = Number((categories[bucketId].sessionSavedUSD + usd).toFixed(6));
      }
      if (ledgerBucket === LEDGER_BUCKETS.PLATFORM_CACHE_DISCOUNT) {
        buckets.platformCacheDiscount.sessionTokens += tokens;
        buckets.platformCacheDiscount.sessionUSD = Number((buckets.platformCacheDiscount.sessionUSD + usd).toFixed(6));
      } else {
        buckets.avoidedWrites.sessionTokens += tokens;
        buckets.avoidedWrites.sessionUSD = Number((buckets.avoidedWrites.sessionUSD + usd).toFixed(6));
        buckets.avoidedWrites.sessionSavedWallClockSeconds = Number(
          (buckets.avoidedWrites.sessionSavedWallClockSeconds + entryWallClock).toFixed(2)
        );
      }
    }

    if (ts >= cutoff30d) {
      workspace30dSavedTokens += tokens;
      workspace30dSavedUSD += usd;
      workspace30dWallClockSeconds += entryWallClock;
      workspace30dEntryCount += 1;
      if (ledgerBucket === LEDGER_BUCKETS.PLATFORM_CACHE_DISCOUNT) {
        buckets.platformCacheDiscount.workspace30dTokens += tokens;
        buckets.platformCacheDiscount.workspace30dUSD = Number(
          (buckets.platformCacheDiscount.workspace30dUSD + usd).toFixed(6)
        );
      } else {
        buckets.avoidedWrites.workspace30dTokens += tokens;
        buckets.avoidedWrites.workspace30dUSD = Number((buckets.avoidedWrites.workspace30dUSD + usd).toFixed(6));
        buckets.avoidedWrites.workspace30dWallClockSeconds = Number(
          (buckets.avoidedWrites.workspace30dWallClockSeconds + entryWallClock).toFixed(2)
        );
      }
    }
  }

  workspace30dSavedTokens = Math.max(workspace30dSavedTokens, sessionSavedTokens, totalSavedTokens);
  workspace30dSavedUSD = Math.max(workspace30dSavedUSD, sessionSavedUSD, totalSavedUSD);
  workspace30dWallClockSeconds = Number(
    Math.max(workspace30dWallClockSeconds, sessionSavedWallClockSeconds, totalSavedWallClockSeconds).toFixed(2)
  );
  buckets.avoidedWrites.workspace30dTokens = Math.max(
    buckets.avoidedWrites.workspace30dTokens,
    buckets.avoidedWrites.sessionTokens,
    buckets.avoidedWrites.tokens
  );
  buckets.avoidedWrites.workspace30dUSD = Number(
    Math.max(
      buckets.avoidedWrites.workspace30dUSD,
      buckets.avoidedWrites.sessionUSD,
      buckets.avoidedWrites.usd
    ).toFixed(6)
  );
  buckets.avoidedWrites.workspace30dWallClockSeconds = Number(
    Math.max(
      buckets.avoidedWrites.workspace30dWallClockSeconds,
      buckets.avoidedWrites.sessionSavedWallClockSeconds,
      buckets.avoidedWrites.savedWallClockSeconds
    ).toFixed(2)
  );
  buckets.platformCacheDiscount.workspace30dTokens = Math.max(
    buckets.platformCacheDiscount.workspace30dTokens,
    buckets.platformCacheDiscount.sessionTokens,
    buckets.platformCacheDiscount.tokens
  );
  buckets.platformCacheDiscount.workspace30dUSD = Number(
    Math.max(
      buckets.platformCacheDiscount.workspace30dUSD,
      buckets.platformCacheDiscount.sessionUSD,
      buckets.platformCacheDiscount.usd
    ).toFixed(6)
  );

  const categoryList = Object.values(categories);
  let topDriver = {
    id: 'cacheReadDiscount',
    label: SAVINGS_BUCKETS.cacheReadDiscount.label,
    shortLabel: SAVINGS_BUCKETS.cacheReadDiscount.shortLabel,
    savedTokens: 0,
    savedUSD: 0
  };
  let topBurnoffDriver = {
    id: 'loopAndReadGuarded',
    label: SAVINGS_BUCKETS.loopAndReadGuarded.label,
    shortLabel: SAVINGS_BUCKETS.loopAndReadGuarded.shortLabel,
    savedTokens: 0,
    savedUSD: 0
  };
  for (const bucket of categoryList) {
    if (
      bucket.savedTokens > topDriver.savedTokens ||
      (bucket.savedTokens === topDriver.savedTokens && bucket.savedUSD > topDriver.savedUSD)
    ) {
      topDriver = {
        id: bucket.id,
        label: bucket.label,
        shortLabel: bucket.shortLabel,
        savedTokens: bucket.savedTokens,
        savedUSD: bucket.savedUSD
      };
    }
    if (
      bucket.id !== 'cacheReadDiscount' &&
      (bucket.savedTokens > topBurnoffDriver.savedTokens ||
        (bucket.savedTokens === topBurnoffDriver.savedTokens && bucket.savedUSD > topBurnoffDriver.savedUSD))
    ) {
      topBurnoffDriver = {
        id: bucket.id,
        label: bucket.label,
        shortLabel: bucket.shortLabel,
        savedTokens: bucket.savedTokens,
        savedUSD: bucket.savedUSD
      };
    }
  }

  return {
    totalSavedTokens: Math.round(totalSavedTokens),
    totalSavedUSD: Number(totalSavedUSD.toFixed(6)),
    totalSavedWallClockSeconds: Number(totalSavedWallClockSeconds.toFixed(2)),
    entryCount: legacyEntryCount,
    sessionSavedTokens: Math.round(sessionSavedTokens),
    sessionSavedUSD: Number(sessionSavedUSD.toFixed(6)),
    sessionSavedWallClockSeconds: Number(sessionSavedWallClockSeconds.toFixed(2)),
    sessionEntryCount,
    workspace30dSavedTokens: Math.round(workspace30dSavedTokens),
    workspace30dSavedUSD: Number(workspace30dSavedUSD.toFixed(6)),
    workspace30dWallClockSeconds: Number(workspace30dWallClockSeconds.toFixed(2)),
    workspace30dEntryCount,
    buckets,
    burnoffAvoidedWriteTokens: Math.round(buckets.avoidedWrites.tokens),
    burnoffAvoidedWriteUSD: Number(buckets.avoidedWrites.usd.toFixed(6)),
    burnoffSessionAvoidedWriteTokens: Math.round(buckets.avoidedWrites.sessionTokens),
    burnoffSessionAvoidedWriteUSD: Number(buckets.avoidedWrites.sessionUSD.toFixed(6)),
    realizedPromptBillTokens: Math.round(buckets.realizedPromptBill.tokens),
    realizedPromptBillUSD: Number(buckets.realizedPromptBill.usd.toFixed(6)),
    realizedPromptBillEntryCount: buckets.realizedPromptBill.count,
    platformCacheDiscountTokens: Math.round(buckets.platformCacheDiscount.tokens),
    platformCacheDiscountUSD: Number(buckets.platformCacheDiscount.usd.toFixed(6)),
    byCategory,
    categories,
    categoryList,
    topDriver,
    topBurnoffDriver,
    entries: filtered
  };
}

export function readLedgerSummary(options = {}) {
  return getSavedQuotaReceiptSummary(options);
}

export class SavedQuotaReceiptLedger {
  constructor(options = {}) {
    this.options = options;
  }

  record(receipt = {}) {
    return recordSavingsReceipt(receipt, this.options);
  }

  getSummary(filterOptions = {}) {
    return getSavedQuotaReceiptSummary({ ...this.options, ...filterOptions });
  }
}

export default {
  LEDGER_BUCKETS,
  SAVINGS_BUCKETS,
  SAVINGS_EVENT_TYPES,
  CONSERVATIVE_OUTPUT_TOKENS_PER_SEC,
  THIRTY_DAYS_MS,
  computeDedupeKey,
  normalizeSavingsBucketId,
  classifyLedgerBucket,
  estimateSavedWallClockSeconds,
  getLedgerFilePath,
  getLedgerMonthKey,
  rotateMonthlyLedger,
  readLedgerEntries,
  readLedgerEvents,
  recordSavingsReceipt,
  recordSavedQuotaEvent,
  recordTurnCacheSavings,
  recordInterventionSavings,
  computeExPostRealizedSavings,
  recordRealizedPromptBillSavings,
  getSavedQuotaReceiptSummary,
  readLedgerSummary,
  SavedQuotaReceiptLedger
};
