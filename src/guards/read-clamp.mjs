/**
 * @file src/guards/read-clamp.mjs
 * Bounded `Read` Firewall (`updatedInput` clamping), 8 MB OOM Head-Probe Guard,
 * and Atomic Per-File Read-Interval Cache (`DET-11`/`DET-12`).
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { resolveModelRateCard } from '../config/pricing.mjs';
import { loadBurnoffPolicy } from '../config/policy.mjs';
import { countFileLinesCached } from '../config/mtime-cache.mjs';
import { getWorkspaceStateDir } from '../config/paths.mjs';
import { withFileLockSync } from '../storage/file-lock.mjs';
import { atomicWriteFileSync } from '../storage/atomic-io.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';
import { recordInterventionSavings } from '../storage/ledger.mjs';
import { chooseStructuralClampEndLine } from './structural-boundaries.mjs';

export const DEFAULT_MAX_UNSLICED_LINES = 250;
export const DEFAULT_MAX_UNSLICED_BYTES = 16_384;
export const DEFAULT_MAX_SLICE_LINES = 400;
export const DEFAULT_MAX_SLICE_BYTES = 24_576;
export const DEFAULT_PROSE_DOC_MAX_UNSLICED_LINES = 500;
export const DEFAULT_PROSE_DOC_MAX_UNSLICED_BYTES = 49_152; // 48 KB
export const DEFAULT_PROSE_DOC_MAX_SLICE_LINES = 600;
export const DEFAULT_PROSE_DOC_MAX_SLICE_BYTES = 49_152; // 48 KB
export const CLIFF_SHIELD_MAX_UNSLICED_LINES = 150;
export const CLIFF_SHIELD_MAX_UNSLICED_BYTES = 6_144;
export const CLIFF_SHIELD_MAX_SLICE_LINES = 150;
export const CLIFF_SHIELD_MAX_SLICE_BYTES = 8_192;
export const CLAMP_TARGET_BYTES = 16_384;
export const CLAMP_TARGET_LINES = 250;
export const NEVER_TRIM_CODE_HARD_CEILING_BYTES = 131_072; // 128 KB
export const OOM_HEAD_PROBE_BYTES = 8 * 1024 * 1024; // 8 MB OOM guard threshold
export const HUGE_FILE_HEAD_PROBE_BYTES = 32_768; // 32 KB bounded head probe
export const MAX_READ_INTERVAL_ENTRIES = 24;
export const MAX_READ_SNAPSHOT_ENTRIES = 64;
export const ASSUMED_INDUCED_OUTPUT_TOKENS = 600;
export const ASSUMED_REMAINING_CACHE_READS = 4;
export const MEASURED_REREAD_P_CODE = 0.73; // 0.27 realization factor (1 - 0.73)
export const MEASURED_REREAD_P_DOC = 0.15;
export const MEASURED_SOLO_TURN_P_GIVEN_REREAD = 0.19;
export const ASSUMED_MIN_PROMPT_TOKENS = 20_000;
export const DEFAULT_READ_INTERVAL_TTL_MS = 30 * 60 * 1000;
/** Identical-read dedup coaching expires after this many `UserPromptSubmit` turns (or the age TTL, whichever is first). */
export const DEFAULT_READ_INTERVAL_MAX_TURN_GAP = 15;

/**
 * True when a recorded read-interval entry is still fresh enough to justify unchanged-re-read
 * dedup coaching: younger than `ttlMs` and, when both turn counters are known, within `maxTurnGap`
 * turns. Long sessions therefore stop nagging about legitimately forgotten files.
 */
export function isReadIntervalEntryFresh(
  entry,
  {
    nowMs = Date.now(),
    ttlMs = DEFAULT_READ_INTERVAL_TTL_MS,
    currentTurn = null,
    maxTurnGap = DEFAULT_READ_INTERVAL_MAX_TURN_GAP
  } = {}
) {
  const recordedAt = Number(entry?.recordedAt || 0);
  if (!(recordedAt > 0) || nowMs - recordedAt > ttlMs) return false;
  const recordedTurn = entry?.recordedTurn;
  if (
    recordedTurn !== undefined &&
    recordedTurn !== null &&
    Number.isFinite(Number(recordedTurn)) &&
    currentTurn !== null &&
    currentTurn !== undefined &&
    Number.isFinite(Number(currentTurn)) &&
    Number(currentTurn) - Number(recordedTurn) > maxTurnGap
  ) {
    return false;
  }
  return true;
}

const BURNOFF_CACHE_ARTIFACT_PATH_RE = /(?:^|\/)(?:\.claude\/cache\/artifacts|\.burnoff\/cache)(?:\/|$)/i;
const GENERATED_OR_MINIFIED_CODE_RE =
  /(?:\.min|\.bundle|\.chunk)\.(?:m?js|cjs|css)$|(?:^|\/)(?:node_modules|dist|build|vendor|\.next|coverage)(?:\/|$)/i;
const LOCKFILE_BASENAME_RE =
  /^(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock|go\.sum|bun\.lock|bun\.lockb)$/i;
const ACTIVE_SOURCE_CODE_EXT_RE =
  /\.(?:mjs|cjs|js|jsx|ts|tsx|py|go|rs|java|kt|kts|cs|cpp|cc|cxx|c|h|hpp|rb|php|swift|scala|vue|svelte|sql|sh|bash|zsh|ps1)$/i;
export const STRUCTURED_DATA_EXT_RE = /\.(?:json|yaml|yml|toml|xml|csv)$/i;
export const PROSE_DOC_EXT_RE = /\.(?:md|mdx|markdown|txt)$/i;

export function isBurnoffArtifactPath(filePath = '') {
  const norm = String(filePath || '')
    .replace(/\\/g, '/')
    .trim();
  return BURNOFF_CACHE_ARTIFACT_PATH_RE.test(norm);
}

export function isLockfilePath(filePath = '') {
  const norm = String(filePath || '')
    .replace(/\\/g, '/')
    .trim();
  if (!norm) return false;
  return LOCKFILE_BASENAME_RE.test(path.posix.basename(norm));
}

export function isGeneratedOrMinifiedCodePath(filePath = '') {
  const norm = String(filePath || '')
    .replace(/\\/g, '/')
    .trim();
  return GENERATED_OR_MINIFIED_CODE_RE.test(norm);
}

export function isMinifiedBundleArtifact(filePath = '', rawLines = [], targetBytes = 0) {
  if (isGeneratedOrMinifiedCodePath(filePath)) return true;
  if (targetBytes > 16_384 && Array.isArray(rawLines) && rawLines.length > 0) {
    return targetBytes / rawLines.length > 1_000;
  }
  return false;
}

export function isActiveSourceCodePath(filePath = '') {
  const raw = String(filePath || '').trim();
  if (!raw || isGeneratedOrMinifiedCodePath(raw)) return false;
  return ACTIVE_SOURCE_CODE_EXT_RE.test(raw);
}

export function isStructuredDataPath(filePath = '') {
  const raw = String(filePath || '').trim();
  if (!raw || isGeneratedOrMinifiedCodePath(raw)) return false;
  return STRUCTURED_DATA_EXT_RE.test(raw);
}

/**
 * Returns true for prose documentation files (`.md`, `.mdx`, `.markdown`, `.txt`),
 * excluding generated/minified trees and lockfiles. Intentionally excludes `.log`.
 */
export function isProseDocPath(filePath = '') {
  const raw = String(filePath || '').trim();
  if (!raw || isGeneratedOrMinifiedCodePath(raw) || isLockfilePath(raw)) return false;
  return PROSE_DOC_EXT_RE.test(raw);
}

export function matchesNeverClampExt(filePath = '', neverClampExt = []) {
  if (!Array.isArray(neverClampExt) || neverClampExt.length === 0) return false;
  const ext = path.extname(String(filePath || '').trim()).toLowerCase();
  if (!ext) return false;
  for (const item of neverClampExt) {
    const norm = String(item || '')
      .trim()
      .toLowerCase();
    if (!norm) continue;
    const dotted = norm.startsWith('.') ? norm : `.${norm}`;
    if (dotted === ext) return true;
  }
  return false;
}

export function computeByteBoundedSliceWindow(
  lines = [],
  targetBytes = CLAMP_TARGET_BYTES,
  maxClampLines = CLAMP_TARGET_LINES
) {
  let accBytes = 0;
  let accLines = 0;
  const ceiling = Math.max(15, Math.min(maxClampLines, lines.length));
  for (let i = 0; i < lines.length && accLines < ceiling; i += 1) {
    const lineBytes = Buffer.byteLength(lines[i], 'utf8') + 1;
    if (accLines > 0 && accBytes + lineBytes > targetBytes) break;
    accBytes += lineBytes;
    accLines += 1;
  }
  const clampLimit = Math.max(15, Math.min(ceiling, accLines));
  const clampedBytes = Buffer.byteLength(lines.slice(0, clampLimit).join('\n'), 'utf8');
  return { clampLimit, clampedBytes };
}

/**
 * Builds lightweight structural landmarks (markdown headings and top-level symbols)
 * for unread ranges without requiring an external index generator.
 */
export function buildCompactClampLandmarks(rawLines = [], clampStart = 1, clampEnd = 1, maxChars = 900) {
  const landmarks = [];
  const headingOrSymbolRe =
    /^(?:#{1,4}\s+\S|(?:export\s+(?:async\s+)?(?:function|class|const|interface|type)|async\s+function|function\s+\w+|class\s+\w+|def\s+\w+|func\s+\w+|(?:pub\s+)?(?:fn|struct|enum|impl)\s+\w+))/;

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const lineNum = idx + 1;
    if (lineNum >= clampStart && lineNum <= clampEnd) continue;
    const trimmed = String(rawLines[idx] || '').trim();
    if (!trimmed) continue;
    if (headingOrSymbolRe.test(trimmed)) {
      landmarks.push(`  L${lineNum}: ${trimmed.slice(0, 100)}`);
      if (landmarks.length >= 12) break;
    }
  }

  if (landmarks.length === 0) return '';
  const block = `Landmarks outside L${clampStart}..L${clampEnd}:\n${landmarks.join('\n')}`;
  return block.length <= maxChars ? block : `${block.slice(0, Math.max(0, maxChars - 4))}\n...`;
}

/**
 * Evaluates whether a `clamp` is expected-value net positive once induced-turn cost is weighed
 * against avoided cache write + future cache reads.
 * @param {{ clampSavedTokens?: number, filePath?: string, nearCliff?: boolean, promptTokens?: number, rates?: Record<string, any> }} [opts]
 */
export function evaluateClampExpectedValue({
  clampSavedTokens = 0,
  filePath = '',
  nearCliff = false,
  promptTokens = 0,
  rates = {}
} = {}) {
  const savedTok = Math.max(0, Number(clampSavedTokens) || 0);
  const isCode = isActiveSourceCodePath(filePath);
  if (nearCliff) {
    return {
      netPositive: savedTok > 200,
      minBreakEvenTokens: 201,
      evUSD: 0,
      pReread: 0,
      realizationFactor: 1,
      expectedSavedTokens: savedTok,
      isCode
    };
  }
  const writeRate = Number(rates.write5mPer1M || rates.inputPer1M || 3.75);
  const readRate = Number(rates.readPer1M ?? rates.cachedReadPer1M ?? 0.3);
  const outRate = Number(rates.outputPer1M || 15.0);
  const effPromptTok = Math.max(ASSUMED_MIN_PROMPT_TOKENS, Number(promptTokens) || 0);
  const effectivePer1M = writeRate + ASSUMED_REMAINING_CACHE_READS * readRate;
  const avoidedValueUSD = (savedTok / 1_000_000) * effectivePer1M;
  const inducedTurnUSD = (ASSUMED_INDUCED_OUTPUT_TOKENS / 1_000_000) * outRate + (effPromptTok / 1_000_000) * readRate;
  const pReread = isCode ? MEASURED_REREAD_P_CODE : MEASURED_REREAD_P_DOC;
  const realizationFactor = Number((1 - pReread).toFixed(2));
  const expectedSavedTokens = Math.round(savedTok * realizationFactor);
  const pInducedTurn = pReread * MEASURED_SOLO_TURN_P_GIVEN_REREAD;
  const evUSD = (1 - pReread) * avoidedValueUSD - pInducedTurn * inducedTurnUSD;
  const minBreakEvenTokens = Math.max(
    200,
    effectivePer1M > 0
      ? Math.ceil(((pInducedTurn / Math.max(0.05, 1 - pReread)) * inducedTurnUSD * 1_000_000) / effectivePer1M)
      : 2000
  );
  return {
    netPositive: savedTok > minBreakEvenTokens && evUSD > 0,
    minBreakEvenTokens,
    evUSD: Number(evUSD.toFixed(6)),
    avoidedValueUSD: Number(avoidedValueUSD.toFixed(6)),
    inducedTurnUSD: Number(inducedTurnUSD.toFixed(6)),
    pReread,
    pInducedTurn: Number(pInducedTurn.toFixed(4)),
    realizationFactor,
    expectedSavedTokens,
    isCode
  };
}

function pickDefined(...vals) {
  for (const v of vals) {
    if (v !== undefined) return v;
  }
  return undefined;
}

function resolveShieldReadPolicy(baseCwd, absFile, providedPolicy, shieldConfig, forceActive) {
  const sc = shieldConfig || {};
  const policy = providedPolicy || loadBurnoffPolicy(baseCwd);
  const rc = policy.readClamp || {};
  const cfgMaxLines = Number(pickDefined(sc.maxUnslicedLines, sc.maxLines, rc.maxLines, DEFAULT_MAX_UNSLICED_LINES));
  const cfgMaxBytes = Number(pickDefined(sc.maxUnslicedBytes, sc.maxBytes, rc.maxBytes, DEFAULT_MAX_UNSLICED_BYTES));
  const cfgDocMaxLines = Number(
    pickDefined(
      sc.markdownMaxLines,
      sc.maxUnslicedLines,
      sc.maxLines,
      rc.markdownMaxLines,
      DEFAULT_PROSE_DOC_MAX_UNSLICED_LINES
    )
  );
  const cfgDocMaxBytes = Number(
    pickDefined(
      sc.markdownMaxBytes,
      sc.maxUnslicedBytes,
      sc.maxBytes,
      rc.markdownMaxBytes,
      DEFAULT_PROSE_DOC_MAX_UNSLICED_BYTES
    )
  );

  return {
    enabled: forceActive || (sc.enabled !== undefined ? Boolean(sc.enabled) : rc.enabled !== false),
    headProbeMaxBytes: Math.max(
      65_536,
      Number(pickDefined(sc.headProbeMaxBytes, rc.headProbeMaxBytes, OOM_HEAD_PROBE_BYTES))
    ),
    neverClampCodeOffCliff:
      sc.neverClampCodeOffCliff !== undefined
        ? Boolean(sc.neverClampCodeOffCliff)
        : rc.neverClampCodeOffCliff !== false,
    neverClampExt: Array.isArray(sc.neverClampExt)
      ? sc.neverClampExt
      : Array.isArray(rc.neverClampExt)
        ? rc.neverClampExt
        : [],
    codeCeilingBytes: Math.max(
      16_384,
      Number(pickDefined(sc.codeNeverClampCeilingBytes, NEVER_TRIM_CODE_HARD_CEILING_BYTES))
    ),
    codeRealizationFactor: Math.min(
      1,
      Math.max(
        0.05,
        Number(pickDefined(sc.codeRealizationDiscount, rc.codeRealizationDiscount, 1 - MEASURED_REREAD_P_CODE))
      )
    ),
    isProseDoc: isProseDocPath(absFile),
    cfgMaxLines,
    cfgMaxBytes,
    cfgSliceLines: Number(pickDefined(sc.maxSliceLines, DEFAULT_MAX_SLICE_LINES)),
    cfgSliceBytes: Number(pickDefined(sc.maxSliceBytes, DEFAULT_MAX_SLICE_BYTES)),
    cfgDocMaxLines,
    cfgDocMaxBytes,
    cfgDocSliceLines: Number(
      pickDefined(
        sc.markdownMaxSliceLines,
        sc.maxSliceLines,
        Math.max(cfgDocMaxLines, DEFAULT_PROSE_DOC_MAX_SLICE_LINES)
      )
    ),
    cfgDocSliceBytes: Number(
      pickDefined(
        sc.markdownMaxSliceBytes,
        sc.maxSliceBytes,
        Math.max(cfgDocMaxBytes, DEFAULT_PROSE_DOC_MAX_SLICE_BYTES)
      )
    )
  };
}

function resolveSliceCaps(isSlicedCheck, nearCliff, shieldConfig, cfg) {
  const sc = shieldConfig || {};
  if (nearCliff) {
    return {
      maxLines: Number(
        isSlicedCheck
          ? sc.cliffMaxSliceLines || CLIFF_SHIELD_MAX_SLICE_LINES
          : sc.cliffMaxUnslicedLines || CLIFF_SHIELD_MAX_UNSLICED_LINES
      ),
      maxBytes: Number(
        isSlicedCheck
          ? sc.cliffMaxSliceBytes || CLIFF_SHIELD_MAX_SLICE_BYTES
          : sc.cliffMaxUnslicedBytes || CLIFF_SHIELD_MAX_UNSLICED_BYTES
      )
    };
  }
  if (isSlicedCheck) {
    return {
      maxLines: cfg.isProseDoc ? cfg.cfgDocSliceLines : cfg.cfgSliceLines,
      maxBytes: cfg.isProseDoc ? cfg.cfgDocSliceBytes : cfg.cfgSliceBytes
    };
  }
  return {
    maxLines: cfg.isProseDoc ? cfg.cfgDocMaxLines : cfg.cfgMaxLines,
    maxBytes: cfg.isProseDoc ? cfg.cfgDocMaxBytes : cfg.cfgMaxBytes
  };
}

function formatDisplayFile(relFile, absFile) {
  return !relFile.startsWith('..') && !path.isAbsolute(relFile) ? relFile : path.basename(absFile);
}

function recordReadClampSavings({
  recordLedger,
  sessionId,
  baseCwd,
  homeDir,
  ledgerPath,
  modelId,
  promptTok,
  baseRates,
  providedRates = null,
  savedTokens,
  rawClampedTokens,
  rereadDiscountApplied = undefined,
  dedupeKey,
  dedupePrefix,
  detail
}) {
  const rates =
    providedRates ||
    (recordLedger
      ? baseRates || resolveModelRateCard({ model: modelId, promptTokens: promptTok, cwd: baseCwd, homeDir })
      : null);
  const savedUSD =
    rates && !rates.unmappedModel && Number.isFinite(rates.inputPer1M)
      ? Number(((savedTokens / 1_000_000) * rates.inputPer1M).toFixed(6))
      : 0;
  if (recordLedger) {
    const hash = crypto.createHash('sha256').update(dedupeKey).digest('hex').slice(0, 16);
    recordInterventionSavings(
      {
        sessionId,
        cwd: baseCwd,
        category: 'BOUNDED_READ_ENFORCED',
        modelId,
        savedTokens,
        rawClampedTokens,
        ...(rereadDiscountApplied !== undefined ? { rereadDiscountApplied } : {}),
        savedUSD,
        dedupeId: `${dedupePrefix}:${hash}`,
        detail
      },
      { cwd: baseCwd, skipFsync: true, ...(homeDir ? { homeDir } : {}), ...(ledgerPath ? { ledgerPath } : {}) }
    );
  }
  return savedUSD;
}

function readHeadProbeSlice(absFile) {
  const probeBuf = Buffer.allocUnsafe(HUGE_FILE_HEAD_PROBE_BYTES);
  const fd = fs.openSync(absFile, 'r');
  let bytesRead;
  try {
    bytesRead = fs.readSync(fd, probeBuf, 0, HUGE_FILE_HEAD_PROBE_BYTES, 0);
  } finally {
    fs.closeSync(fd);
  }
  return probeBuf.subarray(0, bytesRead);
}

function evaluateHugeFileHeadProbe({
  absFile,
  relFile,
  stat,
  isSlicedCheck,
  reqOffset,
  reqLimit,
  maxLines,
  maxBytes,
  nearCliff,
  cfg,
  sharedLedgerArgs
}) {
  const usedProbe = readHeadProbeSlice(absFile);
  if (usedProbe.includes(0x00)) return { action: 'allow' };

  const bytesRead = usedProbe.length;
  const probeText = usedProbe.toString('utf8');
  const headLines = probeText.length === 0 ? [] : probeText.replace(/\r\n/g, '\n').split('\n');
  const avgBytesPerLine = Math.max(1, bytesRead / Math.max(1, headLines.length));
  const totalLinesEstimate = Math.max(headLines.length, Math.round(stat.size / avgBytesPerLine));

  if (
    isSlicedCheck &&
    reqLimit !== null &&
    reqLimit <= maxLines &&
    reqOffset > 1 &&
    reqLimit * avgBytesPerLine <= maxBytes
  ) {
    return { action: 'allow' };
  }

  const targetClampBytes = nearCliff
    ? isSlicedCheck
      ? CLIFF_SHIELD_MAX_SLICE_BYTES
      : CLIFF_SHIELD_MAX_UNSLICED_BYTES
    : Math.min(CLAMP_TARGET_BYTES, cfg.cfgMaxBytes);
  const targetClampLines = nearCliff
    ? isSlicedCheck
      ? CLIFF_SHIELD_MAX_SLICE_LINES
      : CLIFF_SHIELD_MAX_UNSLICED_LINES
    : Math.min(CLAMP_TARGET_LINES, cfg.cfgMaxLines);
  const { clampLimit, clampedBytes } = computeByteBoundedSliceWindow(headLines, targetClampBytes, targetClampLines);

  const displayFile = formatDisplayFile(relFile, absFile);
  const clampSavedTokens = Math.max(0, Math.ceil((stat.size - clampedBytes) / 4));
  const realizedFactor = isActiveSourceCodePath(absFile) ? cfg.codeRealizationFactor : 1 - MEASURED_REREAD_P_DOC;
  const realizedClampSavedTokens = Math.max(0, Math.round(clampSavedTokens * realizedFactor));
  const clampSavedUSD = recordReadClampSavings({
    ...sharedLedgerArgs,
    savedTokens: realizedClampSavedTokens,
    rawClampedTokens: clampSavedTokens,
    rereadDiscountApplied: Number((1 - realizedFactor).toFixed(2)),
    dedupePrefix: 'huge_clamp',
    dedupeKey: `${absFile}:${reqOffset}:${clampLimit}:${stat.mtimeMs}`,
    detail: `Fast-clamped huge file ${displayFile} (${(stat.size / (1024 * 1024)).toFixed(1)} MB)`
  });

  const clampEnd = reqOffset + clampLimit - 1;
  return {
    action: 'clamp',
    detectorId: 'DET-06',
    subCode: nearCliff ? 'DET-12' : 'DET-11',
    triggerReason: 'huge_file_oom_head_probe',
    reason:
      `[Burnoff DET-06 Read Clamp] Fast-clamped huge file ${displayFile} (${(stat.size / (1024 * 1024)).toFixed(1)} MB; ~${totalLinesEstimate.toLocaleString('en-US')} est. lines) ` +
      `to L${reqOffset}..L${clampEnd} (~${(clampedBytes / 1024).toFixed(1)} KB). Pass bounded offset & limit to inspect other ranges.`,
    clampOffset: reqOffset,
    clampLimit,
    hugeFileFastClamp: true,
    totalLines: totalLinesEstimate,
    maxLines,
    fileBytes: stat.size,
    maxBytes,
    clampedBytes,
    nearCliff,
    savedTokens: realizedClampSavedTokens,
    rawClampedTokens: clampSavedTokens,
    savedUSD: clampSavedUSD
  };
}

function evaluateMinifiedBundleDeny({
  absFile,
  relFile,
  stat,
  targetSliceLines,
  targetLineCount,
  targetBytes,
  maxBytes,
  sharedLedgerArgs
}) {
  const avgBytesPerTargetLine = targetLineCount > 0 ? targetBytes / targetLineCount : targetBytes;
  if (
    !isMinifiedBundleArtifact(absFile, targetSliceLines, targetBytes) ||
    (targetLineCount >= 40 && avgBytesPerTargetLine <= 1_000)
  ) {
    return null;
  }
  const displayFile = formatDisplayFile(relFile, absFile);
  const savedTokens = Math.max(0, Math.ceil(targetBytes / 4));
  const savedUSD = recordReadClampSavings({
    ...sharedLedgerArgs,
    savedTokens,
    rawClampedTokens: savedTokens,
    dedupePrefix: 'bundle_deny',
    dedupeKey: `bundle:${absFile}:${stat.mtimeMs}`,
    detail: `Blocked minified/bundled artifact read of ${displayFile}`
  });
  return {
    action: 'deny',
    detectorId: 'DET-06',
    subCode: 'GENERATED_BUNDLE',
    triggerReason: 'minified_bundle_artifact',
    reason:
      `[Burnoff DET-06 Artifact Firewall] Blocked read of minified/bundled artifact ${displayFile} ` +
      `(${(targetBytes / 1024).toFixed(1)} KB across ${targetLineCount} lines). ` +
      `Read original src/ files or source maps instead.`,
    fileBytes: stat.size,
    sliceBytes: targetBytes,
    maxBytes,
    savedTokens,
    rawClampedTokens: savedTokens,
    savedUSD
  };
}

function evaluateLockfileClamp({
  absFile,
  relFile,
  stat,
  isSlicedCheck,
  targetSliceLines,
  targetLineCount,
  targetBytes,
  totalLines,
  maxLines,
  maxBytes,
  nearCliff,
  sharedLedgerArgs
}) {
  if (!isLockfilePath(absFile) || isSlicedCheck || (targetBytes <= 16_384 && targetLineCount <= 250)) {
    return null;
  }
  const displayFile = formatDisplayFile(relFile, absFile);
  const clampLimit = Math.min(80, targetLineCount);
  const clampedBytes = Buffer.byteLength(targetSliceLines.slice(0, clampLimit).join('\n'), 'utf8');
  const savedTokens = Math.max(0, Math.ceil((targetBytes - clampedBytes) / 4));
  const savedUSD = recordReadClampSavings({
    ...sharedLedgerArgs,
    savedTokens,
    rawClampedTokens: savedTokens,
    dedupePrefix: 'lock_clamp',
    dedupeKey: `lock:${absFile}:${clampLimit}:${stat.mtimeMs}`,
    detail: `Clamped lockfile read of ${displayFile}`
  });
  return {
    action: 'clamp',
    detectorId: 'DET-06',
    subCode: 'LOCKFILE_CLAMP',
    triggerReason: 'lockfile_clamp',
    reason:
      `[Burnoff DET-06 Lockfile Clamp] Clamped lockfile ${displayFile} (${(targetBytes / 1024).toFixed(1)} KB, ${targetLineCount} lines) ` +
      `to L1..L${clampLimit} (~${(clampedBytes / 1024).toFixed(1)} KB). Use \`npm ls <pkg>\`, \`cargo tree -i <crate>\`, or read package.json/Cargo.toml instead.`,
    clampOffset: 1,
    clampLimit,
    totalLines,
    maxLines,
    fileBytes: stat.size,
    sliceBytes: targetBytes,
    maxBytes,
    clampedBytes,
    nearCliff,
    savedTokens,
    rawClampedTokens: savedTokens,
    savedUSD
  };
}

function checkNeverClampBypass({ absFile, stat, targetBytes, targetLineCount, nearCliff, cfg }) {
  if (!nearCliff && matchesNeverClampExt(absFile, cfg.neverClampExt)) {
    return {
      action: 'allow',
      neverClampExtBypassed: true,
      neverTrimReason: 'policy_never_clamp_ext',
      fileBytes: stat.size,
      sliceBytes: targetBytes
    };
  }
  if (
    !nearCliff &&
    isStructuredDataPath(absFile) &&
    stat.size < NEVER_TRIM_CODE_HARD_CEILING_BYTES &&
    targetBytes < NEVER_TRIM_CODE_HARD_CEILING_BYTES
  ) {
    return {
      action: 'allow',
      structuredDataNeverClampBypassed: true,
      neverTrimReason: 'structured_data_under_128kb',
      fileBytes: stat.size,
      sliceBytes: targetBytes,
      ceilingBytes: NEVER_TRIM_CODE_HARD_CEILING_BYTES
    };
  }
  if (
    cfg.neverClampCodeOffCliff &&
    !nearCliff &&
    isActiveSourceCodePath(absFile) &&
    targetBytes <= cfg.codeCeilingBytes
  ) {
    return {
      action: 'allow',
      codeNeverClampBypassed: true,
      neverTrimReason: 'active_source_code_off_cliff',
      fileBytes: stat.size,
      sliceBytes: targetBytes,
      ceilingBytes: cfg.codeCeilingBytes
    };
  }
  if (targetLineCount < 20) return { action: 'allow', tooShortToClamp: true };
  return null;
}

function computeSnappedSliceWindow(absFile, stat, targetSliceLines, nearCliff, isSlicedCheck, cfg) {
  const targetClampBytes = nearCliff
    ? isSlicedCheck
      ? CLIFF_SHIELD_MAX_SLICE_BYTES
      : CLIFF_SHIELD_MAX_UNSLICED_BYTES
    : Math.min(CLAMP_TARGET_BYTES, cfg.cfgMaxBytes);
  const targetClampLines = nearCliff
    ? isSlicedCheck
      ? CLIFF_SHIELD_MAX_SLICE_LINES
      : CLIFF_SHIELD_MAX_UNSLICED_LINES
    : Math.min(CLAMP_TARGET_LINES, cfg.cfgMaxLines);
  let { clampLimit, clampedBytes } = computeByteBoundedSliceWindow(
    targetSliceLines,
    targetClampBytes,
    targetClampLines
  );
  let structuralBoundarySnapped = false;
  let structuralFallback = false;
  if (
    stat.size >= NEVER_TRIM_CODE_HARD_CEILING_BYTES ||
    isStructuredDataPath(absFile) ||
    /\.(?:md|mdx|markdown|txt|log)$/i.test(absFile)
  ) {
    const structChoice = chooseStructuralClampEndLine(targetSliceLines, {
      filePath: absFile,
      maxLimit: clampLimit,
      minLimit: 15
    });
    structuralBoundarySnapped = Boolean(structChoice.snapped);
    structuralFallback = Boolean(structChoice.usedFallback);
    if (structChoice.endLine >= 15 && structChoice.endLine < clampLimit) {
      clampLimit = structChoice.endLine;
      clampedBytes = Buffer.byteLength(targetSliceLines.slice(0, clampLimit).join('\n'), 'utf8');
    }
  }
  return { clampLimit, clampedBytes, structuralBoundarySnapped, structuralFallback };
}

function formatBoundedClampReason({
  displayFile,
  isSlicedCheck,
  exceedsLineCap,
  targetLineCount,
  maxLines,
  targetBytes,
  maxBytes,
  nearCliff,
  cliffTokens,
  sightseeingMode,
  reqOffset,
  clampEnd,
  totalLines,
  clampedBytes,
  compactLandmarks
}) {
  const cliffTag = nearCliff
    ? ` (90% of ${(cliffTokens / 1000).toFixed(0)}k pricing cliff)`
    : sightseeingMode
      ? ' (sightseeing mode)'
      : '';
  const triggerReason = isSlicedCheck
    ? exceedsLineCap
      ? 'explicit_slice_line_cap'
      : 'explicit_slice_byte_cap'
    : exceedsLineCap
      ? 'line_cap'
      : 'byte_width_cap';
  const capClause = exceedsLineCap
    ? `${targetLineCount} lines > ${maxLines}-line cap`
    : `${targetLineCount} lines / ${(targetBytes / 1024).toFixed(1)} KB > ${(maxBytes / 1024).toFixed(0)} KB byte-width cap`;
  const unreadParts = [];
  if (reqOffset > 1) unreadParts.push(`L1..L${reqOffset - 1}`);
  if (clampEnd < totalLines) unreadParts.push(`L${clampEnd + 1}..L${totalLines}`);
  const unreadSummary = unreadParts.length > 0 ? unreadParts.join(', ') : 'none';
  const landBlock = compactLandmarks ? `\n${compactLandmarks}` : '';
  return {
    triggerReason,
    clampReason:
      `[Burnoff DET-06 Read Clamp] Clamped ${isSlicedCheck ? 'wide slice' : 'unsliced Read'} of ${displayFile} (${capClause}${cliffTag}) ` +
      `to L${reqOffset}..L${clampEnd} of ${totalLines} lines (~${(clampedBytes / 1024).toFixed(1)} KB; unread: ${unreadSummary}). ` +
      `Pass offset & limit to inspect remaining sections.${landBlock}`
  };
}

function buildBoundedClampVerdict({
  absFile,
  relFile,
  stat,
  rawLines,
  targetSliceLines,
  targetLineCount,
  targetBytes,
  totalLines,
  isSlicedCheck,
  reqOffset,
  maxLines,
  maxBytes,
  exceedsLineCap,
  nearCliff,
  cliffTokens,
  sightseeingMode,
  cfg,
  sharedLedgerArgs
}) {
  const { clampLimit, clampedBytes, structuralBoundarySnapped, structuralFallback } = computeSnappedSliceWindow(
    absFile,
    stat,
    targetSliceLines,
    nearCliff,
    isSlicedCheck,
    cfg
  );
  if (clampLimit >= Math.floor(targetLineCount * 0.8)) return { action: 'allow', evBypassed: true };

  const clampEnd = reqOffset + clampLimit - 1;
  const compactLandmarks = buildCompactClampLandmarks(rawLines, reqOffset, clampEnd, 900);
  const clampSavedTokens = Math.max(0, Math.ceil((targetBytes - clampedBytes - compactLandmarks.length) / 4));
  const { baseCwd, modelId, promptTok } = sharedLedgerArgs;
  const rates = resolveModelRateCard({ model: modelId, promptTokens: promptTok + clampSavedTokens, cwd: baseCwd });
  const clampEv = evaluateClampExpectedValue({
    clampSavedTokens,
    filePath: absFile,
    nearCliff: nearCliff || (!cfg.neverClampCodeOffCliff && sightseeingMode),
    promptTokens: promptTok,
    rates: rates && !rates.unmappedModel ? rates : {}
  });
  if (!clampEv.netPositive) return { action: 'allow', evBypassed: true, ev: clampEv };

  const realizedFactor = isActiveSourceCodePath(absFile) ? cfg.codeRealizationFactor : 1 - MEASURED_REREAD_P_DOC;
  const realizedClampSavedTokens = Math.max(0, Math.round(clampSavedTokens * realizedFactor));
  const displayFile = formatDisplayFile(relFile, absFile);
  const clampSavedUSD = recordReadClampSavings({
    ...sharedLedgerArgs,
    providedRates: rates,
    savedTokens: realizedClampSavedTokens,
    rawClampedTokens: clampSavedTokens,
    rereadDiscountApplied: Number((1 - realizedFactor).toFixed(2)),
    dedupePrefix: 'clamp',
    dedupeKey: `${absFile}:${reqOffset}:${clampLimit}:${stat.mtimeMs}`,
    detail: `Clamped read of ${displayFile} (${reqOffset}..${clampEnd} of ${totalLines} lines)`
  });

  const { triggerReason, clampReason } = formatBoundedClampReason({
    displayFile,
    isSlicedCheck,
    exceedsLineCap,
    targetLineCount,
    maxLines,
    targetBytes,
    maxBytes,
    nearCliff,
    cliffTokens,
    sightseeingMode,
    reqOffset,
    clampEnd,
    totalLines,
    clampedBytes,
    compactLandmarks
  });

  return {
    action: 'clamp',
    detectorId: 'DET-06',
    subCode: nearCliff ? 'DET-12' : 'DET-11',
    triggerReason,
    reason: clampReason,
    clampOffset: reqOffset,
    clampLimit,
    totalLines,
    maxLines,
    fileBytes: stat.size,
    sliceBytes: targetBytes,
    maxBytes,
    clampedBytes,
    nearCliff,
    structuralBoundarySnapped,
    structuralFallback,
    savedTokens: realizedClampSavedTokens,
    rawClampedTokens: clampSavedTokens,
    savedUSD: clampSavedUSD,
    ev: clampEv
  };
}

function evaluateStandardFileClamp({
  absFile,
  relFile,
  stat,
  isSlicedCheck,
  reqOffset,
  reqLimit,
  maxLines,
  maxBytes,
  nearCliff,
  cliffTokens,
  sightseeingMode,
  cfg,
  sharedLedgerArgs
}) {
  if (!isSlicedCheck && stat.size <= maxBytes) {
    const fastLines = countFileLinesCached(absFile, stat);
    if (fastLines <= maxLines) return { action: 'allow' };
  }

  let rawText;
  try {
    rawText = fs.readFileSync(absFile, 'utf8');
  } catch (readErr) {
    void readErr; // ignore: unreadable file falls back to allow
    return { action: 'allow' };
  }
  if (rawText.includes('\0')) return { action: 'allow' };

  const rawLines = rawText.length === 0 ? [] : rawText.replace(/\r\n/g, '\n').split('\n');
  const totalLines = rawLines.length;
  const targetSliceLines = isSlicedCheck
    ? rawLines.slice(reqOffset - 1, reqLimit ? reqOffset - 1 + reqLimit : rawLines.length)
    : rawLines;
  const targetLineCount = targetSliceLines.length;
  const targetBytes = isSlicedCheck ? Buffer.byteLength(targetSliceLines.join('\n'), 'utf8') : stat.size;
  const exceedsLineCap = targetLineCount > maxLines;
  if (!exceedsLineCap && targetBytes <= maxBytes) return { action: 'allow' };

  return (
    evaluateMinifiedBundleDeny({
      absFile,
      relFile,
      stat,
      targetSliceLines,
      targetLineCount,
      targetBytes,
      maxBytes,
      sharedLedgerArgs
    }) ||
    evaluateLockfileClamp({
      absFile,
      relFile,
      stat,
      isSlicedCheck,
      targetSliceLines,
      targetLineCount,
      targetBytes,
      totalLines,
      maxLines,
      maxBytes,
      nearCliff,
      sharedLedgerArgs
    }) ||
    checkNeverClampBypass({ absFile, stat, targetBytes, targetLineCount, nearCliff, cfg }) ||
    buildBoundedClampVerdict({
      absFile,
      relFile,
      stat,
      rawLines,
      targetSliceLines,
      targetLineCount,
      targetBytes,
      totalLines,
      isSlicedCheck,
      reqOffset,
      maxLines,
      maxBytes,
      exceedsLineCap,
      nearCliff,
      cliffTokens,
      sightseeingMode,
      cfg,
      sharedLedgerArgs
    })
  );
}

function resolveShieldPathAndRates({
  filePath,
  cwd,
  homeDir,
  modelId,
  currentPromptTokens,
  providedPolicy,
  shieldConfig,
  forceActive
}) {
  const rawTarget = String(filePath || '').trim();
  if (!rawTarget || rawTarget.endsWith('.index.md') || isBurnoffArtifactPath(rawTarget)) return null;

  const baseCwd = path.resolve(cwd || process.cwd());
  const absFile = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(baseCwd, rawTarget);
  const relFile = path.relative(baseCwd, absFile).replace(/\\/g, '/');
  if (isBurnoffArtifactPath(absFile) || isBurnoffArtifactPath(relFile)) return null;

  const cfg = resolveShieldReadPolicy(baseCwd, absFile, providedPolicy, shieldConfig, forceActive);
  const promptTok = Math.max(0, Number(currentPromptTokens) || 0);
  const baseRates =
    promptTok > 0 ? resolveModelRateCard({ model: modelId, promptTokens: promptTok, cwd: baseCwd, homeDir }) : null;
  const cliffTokens = baseRates?.cliffThresholdTokens ? Number(baseRates.cliffThresholdTokens) : 0;
  const nearCliff = cliffTokens > 0 && promptTok >= Math.floor(cliffTokens * 0.9);
  if ((!cfg.enabled && !nearCliff) || !fs.existsSync(absFile)) return null;

  return { baseCwd, absFile, relFile, cfg, promptTok, baseRates, cliffTokens, nearCliff };
}

function resolveRequestedSliceBounds(hasSliceBounds, hasExplicitDimensions, sliceOffset, sliceLimit) {
  const isSlicedCheck = Boolean(hasSliceBounds && hasExplicitDimensions);
  const reqOffset = isSlicedCheck ? Math.max(1, Math.floor(Number(sliceOffset) || 1)) : 1;
  const reqLimitNum = Number(sliceLimit);
  const reqLimit = isSlicedCheck && Number.isFinite(reqLimitNum) && reqLimitNum > 0 ? Math.floor(reqLimitNum) : null;
  return { isSlicedCheck, reqOffset, reqLimit };
}

/**
 * Evaluates an incoming `Read` call for bounded-read clamping (`updatedInput`) and OOM protection.
 */
export function evaluateShieldReadGuard({
  sessionId = 'default',
  cwd = process.cwd(),
  homeDir = undefined,
  filePath = '',
  hasSliceBounds = false,
  sliceOffset = null,
  sliceLimit = null,
  currentPromptTokens = 0,
  modelId = 'claude-sonnet-5-5',
  policy: providedPolicy = null,
  shieldConfig = null,
  forceActive = false,
  sightseeingMode = false,
  recordLedger = true,
  ledgerPath = undefined
} = {}) {
  const hasExplicitDimensions = sliceOffset !== null || sliceLimit !== null;
  if (hasSliceBounds && !hasExplicitDimensions) return { action: 'allow' };

  const targetCtx = resolveShieldPathAndRates({
    filePath,
    cwd,
    homeDir,
    modelId,
    currentPromptTokens,
    providedPolicy,
    shieldConfig,
    forceActive
  });
  if (!targetCtx) return { action: 'allow' };

  const { baseCwd, absFile, relFile, cfg, promptTok, baseRates, cliffTokens, nearCliff } = targetCtx;
  let stat;
  try {
    stat = fs.statSync(absFile);
  } catch (err) {
    void err; // ignore: unreadable file stat falls back to allow
    return { action: 'allow' };
  }
  if (!stat.isFile() || stat.size < 1024) return { action: 'allow' };

  const { isSlicedCheck, reqOffset, reqLimit } = resolveRequestedSliceBounds(
    hasSliceBounds,
    hasExplicitDimensions,
    sliceOffset,
    sliceLimit
  );
  const { maxLines, maxBytes } = resolveSliceCaps(isSlicedCheck, nearCliff, shieldConfig, cfg);
  const sharedLedgerArgs = { recordLedger, sessionId, baseCwd, homeDir, ledgerPath, modelId, promptTok, baseRates };

  if (stat.size > cfg.headProbeMaxBytes) {
    return evaluateHugeFileHeadProbe({
      absFile,
      relFile,
      stat,
      isSlicedCheck,
      reqOffset,
      reqLimit,
      maxLines,
      maxBytes,
      nearCliff,
      cfg,
      sharedLedgerArgs
    });
  }
  return evaluateStandardFileClamp({
    absFile,
    relFile,
    stat,
    isSlicedCheck,
    reqOffset,
    reqLimit,
    maxLines,
    maxBytes,
    nearCliff,
    cliffTokens,
    sightseeingMode,
    cfg,
    sharedLedgerArgs
  });
}

export function getReadSnapFilePath(baseCwd, sessionId = 'default', options = {}) {
  if (!baseCwd && !options?.stateDir) return '';
  const safeSid =
    typeof sessionId === 'string' && sessionId.trim()
      ? sessionId
          .trim()
          .replace(/[^a-zA-Z0-9._-]/g, '_')
          .slice(0, 64) || 'default'
      : 'default';
  if (options?.stateDir) {
    return path.join(path.resolve(String(options.stateDir)), 'read-snaps', `read_snapshots_${safeSid}.json`);
  }
  if (options?.client === 'antigravity') {
    return path.join(getWorkspaceStateDir(baseCwd, options.homeDir), `read_snapshots_${safeSid}.json`);
  }
  return path.join(path.resolve(String(baseCwd)), '.claude', 'cache', `read_snapshots_${safeSid}.json`);
}

export function loadReadSnapStore(baseCwd, sessionId = 'default', options = {}) {
  const snapFilePath = getReadSnapFilePath(baseCwd, sessionId, options);
  let store = {};
  if (snapFilePath && fs.existsSync(snapFilePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(snapFilePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) store = parsed;
    } catch (readErr) {
      void readErr; // ignore: corrupt read snapshot file resets cleanly
      store = {};
    }
  }
  return { snapFilePath, store };
}

export function mergeLineIntervals(intervals = []) {
  const normalized = [];
  for (const pair of Array.isArray(intervals) ? intervals : []) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const s = Math.max(1, Math.floor(Number(pair[0])));
    const e = Math.floor(Number(pair[1]));
    if (Number.isFinite(s) && Number.isFinite(e) && e >= s) {
      normalized.push([s, e]);
    }
  }
  if (normalized.length === 0) return [];
  normalized.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  const merged = [normalized[0]];
  for (let i = 1; i < normalized.length; i += 1) {
    const cur = normalized[i];
    const last = merged[merged.length - 1];
    if (cur[0] <= last[1] + 1) {
      last[1] = Math.max(last[1], cur[1]);
    } else {
      merged.push([cur[0], cur[1]]);
    }
  }
  return merged;
}

/**
 * Checks whether `[reqStart, reqEnd]` overlaps already-in-context intervals and returns a
 * contiguous unread trim when partial overlap is substantial.
 * When `options.detectFullCover` is true and 100% of `[reqStart, reqEnd]` is already covered,
 * returns `{ status: 'fully_covered', savedLines, anchorOffset, anchorLimit }`.
 */
export function trimRequestedRangeAgainstIntervals(reqStart, reqEnd, rawIntervals = [], options = {}) {
  const start = Math.max(1, Math.floor(Number(reqStart) || 1));
  const end = Math.floor(Number(reqEnd) || 0);
  if (end < start) return { status: 'none' };
  const merged = mergeLineIntervals(rawIntervals);
  if (merged.length === 0) return { status: 'none' };

  const reqLen = end - start + 1;
  let overlapLines = 0;
  const uncovered = [];
  let cursor = start;

  for (const [is, ie] of merged) {
    if (ie < start) continue;
    if (is > end) break;
    const ovStart = Math.max(start, is);
    const ovEnd = Math.min(end, ie);
    if (ovEnd >= ovStart) {
      overlapLines += ovEnd - ovStart + 1;
    }
    if (cursor < is) {
      uncovered.push([cursor, Math.min(end, is - 1)]);
    }
    cursor = Math.max(cursor, ie + 1);
    if (cursor > end) break;
  }
  if (cursor <= end) {
    uncovered.push([cursor, end]);
  }

  if (overlapLines === 0) return { status: 'none' };
  if (options?.detectFullCover === true && uncovered.length === 0) {
    return {
      status: 'fully_covered',
      savedLines: reqLen,
      anchorOffset: start,
      anchorLimit: Math.min(15, reqLen)
    };
  }
  if (uncovered.length === 1 && overlapLines >= Math.ceil(reqLen * 0.5) && overlapLines >= 10) {
    const [uStart, uEnd] = uncovered[0];
    return {
      status: 'trimmed',
      offset: uStart,
      limit: uEnd - uStart + 1,
      savedLines: overlapLines
    };
  }
  return { status: 'none' };
}

function buildFullReadMeta(prev, opts) {
  const fullReadCount = Math.max(0, Number(prev?.fullReadCount || 0)) + (opts?.isFullRead ? 1 : 0);
  const displayPath = String(opts?.displayPath || prev?.displayPath || '');
  return {
    ...(fullReadCount > 0 ? { fullReadCount } : {}),
    ...(displayPath ? { displayPath } : {})
  };
}

export function recordReadIntervalEntry(
  store,
  normKey,
  statObj,
  startLine,
  endLine,
  nowMs = Date.now(),
  turn = null,
  opts = {}
) {
  if (!store || !normKey || !statObj || endLine < startLine) return;
  if (!store.__readIntervals || typeof store.__readIntervals !== 'object') {
    store.__readIntervals = {};
  }
  const prev = store.__readIntervals[normKey];
  const sameStat =
    prev && Number(prev.mtimeMs) === Number(statObj.mtimeMs) && Number(prev.size) === Number(statObj.size);
  const existing = sameStat && Array.isArray(prev.intervals) ? prev.intervals : [];
  const recordedAt = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const hasTurn = turn !== null && turn !== undefined && Number.isFinite(Number(turn));
  store.__readIntervals[normKey] = {
    mtimeMs: Number(statObj.mtimeMs),
    size: Number(statObj.size),
    recordedAt,
    ...buildFullReadMeta(prev, opts),
    ...(hasTurn ? { recordedTurn: Number(turn) } : {}),
    intervals: mergeLineIntervals([...existing, [startLine, endLine]])
  };
}

function writeReadSnapStoreUnlocked(snapFilePath, store, { clearIntervalKeys = [], clearAllIntervals = false } = {}) {
  let diskStore = {};
  if (fs.existsSync(snapFilePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(snapFilePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) diskStore = parsed;
    } catch (err) {
      noteSuppressed('guards:read_clamp_parse_snapshot', err);
    }
  }
  const mergedStore = { ...diskStore, ...store };
  if (clearAllIntervals) {
    mergedStore.__readIntervals = {};
  } else if (diskStore.__readIntervals || store.__readIntervals) {
    const nextIntervals = { ...(diskStore.__readIntervals || {}) };
    for (const [k, v] of Object.entries(store.__readIntervals || {})) {
      const prev = nextIntervals[k];
      if (prev && v && Number(prev.mtimeMs) === Number(v.mtimeMs) && Number(prev.size) === Number(v.size)) {
        const recordedAt = Math.max(Number(prev.recordedAt || 0), Number(v.recordedAt || 0)) || Date.now();
        const turns = [prev.recordedTurn, v.recordedTurn]
          .filter((t) => t !== undefined && t !== null && Number.isFinite(Number(t)))
          .map(Number);
        const fullReadCount = Math.max(Number(prev.fullReadCount || 0), Number(v.fullReadCount || 0));
        const displayPath = String(v.displayPath || prev.displayPath || '');
        nextIntervals[k] = {
          mtimeMs: Number(v.mtimeMs),
          size: Number(v.size),
          recordedAt,
          ...(fullReadCount > 0 ? { fullReadCount } : {}),
          ...(displayPath ? { displayPath } : {}),
          ...(turns.length > 0 ? { recordedTurn: Math.max(...turns) } : {}),
          intervals: mergeLineIntervals([...(prev.intervals || []), ...(v.intervals || [])])
        };
      } else {
        nextIntervals[k] = v && typeof v === 'object' && !v.recordedAt ? { ...v, recordedAt: Date.now() } : v;
      }
    }
    for (const delKey of clearIntervalKeys) {
      delete nextIntervals[delKey];
    }
    mergedStore.__readIntervals = nextIntervals;
  }

  if (mergedStore.__readIntervals && typeof mergedStore.__readIntervals === 'object') {
    const intervalKeys = Object.keys(mergedStore.__readIntervals);
    while (intervalKeys.length > MAX_READ_INTERVAL_ENTRIES) {
      const oldestInterval = intervalKeys.shift();
      delete mergedStore.__readIntervals[oldestInterval];
    }
  }
  const snapshotKeys = Object.keys(mergedStore).filter((k) => k !== '__readIntervals');
  while (snapshotKeys.length > MAX_READ_SNAPSHOT_ENTRIES) {
    const oldestSnapshot = snapshotKeys.shift();
    delete mergedStore[oldestSnapshot];
  }
  atomicWriteFileSync(snapFilePath, JSON.stringify(mergedStore), { encoding: 'utf8', mode: 0o600, dirMode: 0o700 });
  return mergedStore;
}

export function saveReadSnapStore(snapFilePath, store, options = {}) {
  if (!snapFilePath) return;
  try {
    withFileLockSync(snapFilePath, () => writeReadSnapStoreUnlocked(snapFilePath, store, options));
  } catch (writeErr) {
    noteSuppressed('guards:read_clamp_save_snapshot', writeErr);
  }
}

export function updateReadSnapStoreAtomicSync(baseCwd, sessionId, mutatorFn, options = {}) {
  const snapFilePath = getReadSnapFilePath(baseCwd, sessionId, options);
  if (!snapFilePath || typeof mutatorFn !== 'function') return null;
  return withFileLockSync(snapFilePath, () => {
    const { store } = loadReadSnapStore(baseCwd, sessionId, options);
    const updated = mutatorFn(store) || store;
    return writeReadSnapStoreUnlocked(snapFilePath, updated);
  });
}

/**
 * Returns the most-reread unsliced file (>=3 full reads) in this session's read snapshot, or `null`.
 */
export function findRepeatedFullRead(baseCwd, sessionId = 'default', options = {}) {
  try {
    const { store } = loadReadSnapStore(baseCwd, sessionId, options);
    const intervals = store?.__readIntervals;
    if (!intervals || typeof intervals !== 'object') return null;
    let best = null;
    for (const [key, entry] of Object.entries(intervals)) {
      const count = Number(entry?.fullReadCount || 0);
      if (count >= 3 && (!best || count > best.count)) {
        best = { filePath: String(entry?.displayPath || key), count };
      }
    }
    return best;
  } catch (err) {
    noteSuppressed('guards:find_repeated_full_read', err);
    return null;
  }
}

export default {
  DEFAULT_MAX_UNSLICED_LINES,
  DEFAULT_MAX_UNSLICED_BYTES,
  DEFAULT_MAX_SLICE_LINES,
  DEFAULT_MAX_SLICE_BYTES,
  CLAMP_TARGET_BYTES,
  CLAMP_TARGET_LINES,
  NEVER_TRIM_CODE_HARD_CEILING_BYTES,
  OOM_HEAD_PROBE_BYTES,
  HUGE_FILE_HEAD_PROBE_BYTES,
  MAX_READ_INTERVAL_ENTRIES,
  MAX_READ_SNAPSHOT_ENTRIES,
  MEASURED_REREAD_P_CODE,
  MEASURED_REREAD_P_DOC,
  DEFAULT_READ_INTERVAL_TTL_MS,
  STRUCTURED_DATA_EXT_RE,
  isBurnoffArtifactPath,
  isGeneratedOrMinifiedCodePath,
  isLockfilePath,
  isMinifiedBundleArtifact,
  isActiveSourceCodePath,
  isStructuredDataPath,
  matchesNeverClampExt,
  computeByteBoundedSliceWindow,
  buildCompactClampLandmarks,
  evaluateClampExpectedValue,
  evaluateShieldReadGuard,
  getReadSnapFilePath,
  loadReadSnapStore,
  mergeLineIntervals,
  trimRequestedRangeAgainstIntervals,
  recordReadIntervalEntry,
  isReadIntervalEntryFresh,
  findRepeatedFullRead,
  DEFAULT_READ_INTERVAL_MAX_TURN_GAP,
  saveReadSnapStore,
  updateReadSnapStoreAtomicSync
};
