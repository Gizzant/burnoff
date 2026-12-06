/**
 * @file src/guards/rules/det-06-bounded-read.mjs
 * DET-06: Bounded Read firewall (`updatedInput` clamping), 8 MB artifact guard,
 * and per-file read-interval overlap trimming & deduplication.
 */

import fs from 'node:fs';
import path from 'node:path';
import { normalizePlatformPathKey } from '../../config/paths.mjs';
import { countFileLinesCached } from '../../config/mtime-cache.mjs';
import { noteSuppressed } from '../../storage/diagnostics.mjs';
import { recordInterventionSavings } from '../../storage/ledger.mjs';
import {
  DEFAULT_READ_INTERVAL_MAX_TURN_GAP,
  DEFAULT_READ_INTERVAL_TTL_MS,
  evaluateShieldReadGuard,
  isReadIntervalEntryFresh,
  loadReadSnapStore,
  recordReadIntervalEntry,
  trimRequestedRangeAgainstIntervals,
  updateReadSnapStoreAtomicSync
} from '../read-clamp.mjs';

const READ_TOOL_REGEX = /^(?:Read|read_file|view_file)$/i;

function resolveIntervalConfig(ctx) {
  const { options, policy, guardsCfg, priorSnap } = ctx;
  const readClamp = policy.readClamp || {};
  const ttlRaw = options.readIntervalTtlMs ?? readClamp.intervalTtlMs ?? guardsCfg.readIntervalTtlMs;
  const gapRaw = options.readIntervalMaxTurnGap ?? readClamp.intervalMaxTurnGap ?? guardsCfg.readIntervalMaxTurnGap;
  return {
    nowSnapMs: options.nowMs !== undefined ? options.nowMs : Date.now(),
    ttlMs: Math.max(1000, Number(ttlRaw !== undefined ? ttlRaw : DEFAULT_READ_INTERVAL_TTL_MS)),
    maxTurnGap: Math.max(1, Number(gapRaw) || DEFAULT_READ_INTERVAL_MAX_TURN_GAP),
    currentReadTurn: Number.isFinite(Number(priorSnap?.promptCount)) ? Number(priorSnap.promptCount) : null
  };
}

function buildSliceSpec(tIn) {
  const rawStartBound = tIn.offset ?? tIn.StartLine ?? tIn.start_line;
  const rawEndBound = tIn.EndLine ?? tIn.end_line;
  const rawLimitBound = tIn.limit;
  const hasLineBounds =
    rawStartBound !== undefined || rawEndBound !== undefined || rawLimitBound !== undefined || tIn.pages !== undefined;
  const hasExplicitLineSlice = rawStartBound !== undefined || rawEndBound !== undefined || rawLimitBound !== undefined;

  const offset = hasExplicitLineSlice ? Math.max(1, Math.floor(Number(rawStartBound) || 1)) : null;
  let limit = null;
  if (hasExplicitLineSlice) {
    if (rawLimitBound !== undefined && Number.isFinite(Number(rawLimitBound))) {
      limit = Math.max(1, Math.floor(Number(rawLimitBound)));
    } else if (rawEndBound !== undefined && Number.isFinite(Number(rawEndBound))) {
      limit = Math.max(1, Math.floor(Number(rawEndBound)) - offset + 1);
    }
  }
  return { hasLineBounds, hasExplicitLineSlice, rawEndBound, offset, limit };
}

function resolveRequestEndLine(totalFileLines, sliceSpec) {
  const reqStart = sliceSpec.offset || 1;
  if (sliceSpec.hasExplicitLineSlice && sliceSpec.limit) {
    return Math.min(totalFileLines, reqStart + sliceSpec.limit - 1);
  }
  if (sliceSpec.hasExplicitLineSlice && sliceSpec.rawEndBound !== undefined) {
    return Math.min(totalFileLines, Math.max(reqStart, Math.floor(Number(sliceSpec.rawEndBound))));
  }
  return totalFileLines;
}

function buildIntervalTrimOutcome(trimRes, reqStart, reqEnd, totalFileLines, absPath, normKey, stInt, sliceSpec) {
  const avgBytesPerLine = totalFileLines > 0 ? stInt.size / totalFileLines : 40;
  if (trimRes.status === 'fully_covered') {
    const savedTokens = Math.max(
      10,
      Math.round(((trimRes.savedLines - (trimRes.anchorLimit || 0)) * avgBytesPerLine) / 4)
    );
    return {
      trimmedByInterval: null,
      offset: sliceSpec.offset,
      limit: sliceSpec.limit,
      fullCoverByInterval: {
        reqStart,
        reqEnd,
        offset: trimRes.anchorOffset || reqStart,
        limit: trimRes.anchorLimit || Math.min(15, Math.max(1, totalFileLines - reqStart + 1)),
        savedTokens,
        absPath
      }
    };
  }

  if (sliceSpec.hasExplicitLineSlice && trimRes.status === 'trimmed') {
    const savedTokens = Math.max(10, Math.round((trimRes.savedLines * avgBytesPerLine) / 4));
    return {
      fullCoverByInterval: null,
      offset: trimRes.offset,
      limit: trimRes.limit,
      trimmedByInterval: {
        reqStart,
        reqEnd,
        offset: trimRes.offset,
        limit: trimRes.limit,
        savedTokens,
        absPath,
        normKey,
        statObj: stInt
      }
    };
  }

  return null;
}

function canCheckReadInterval(ctx) {
  return Boolean(
    !ctx.softPause?.active && !ctx.isSubagent && ctx.client !== 'antigravity' && ctx.shouldPersistState && ctx.rawCwd
  );
}

function lookupReadIntervalOverlap(ctx, sliceSpec, intervalCfg) {
  const empty = {
    fullCoverByInterval: null,
    trimmedByInterval: null,
    offset: sliceSpec.offset,
    limit: sliceSpec.limit
  };
  if (!canCheckReadInterval(ctx)) return empty;

  try {
    const absPath = path.isAbsolute(ctx.rawPath) ? path.resolve(ctx.rawPath) : path.resolve(ctx.baseCwd, ctx.rawPath);
    if (!fs.existsSync(absPath)) return empty;
    const stInt = fs.statSync(absPath);
    if (!stInt.isFile() || stInt.size <= 0 || stInt.size > 1024 * 1024) return empty;

    const normKey = normalizePlatformPathKey(absPath);
    const { store } = loadReadSnapStore(ctx.baseCwd, ctx.sessionId, ctx.cwdOptions);
    const entry = store.__readIntervals?.[normKey];
    const entryFresh = entry
      ? isReadIntervalEntryFresh(entry, {
          nowMs: intervalCfg.nowSnapMs,
          ttlMs: intervalCfg.ttlMs,
          currentTurn: intervalCfg.currentReadTurn,
          maxTurnGap: intervalCfg.maxTurnGap
        })
      : false;
    const entryValid =
      entryFresh &&
      Number(entry.mtimeMs) === Number(stInt.mtimeMs) &&
      Number(entry.size) === Number(stInt.size) &&
      Array.isArray(entry.intervals) &&
      entry.intervals.length > 0;
    if (!entryValid) return empty;

    const totalFileLines = countFileLinesCached(absPath, stInt);
    const reqStart = sliceSpec.offset || 1;
    const reqEnd = resolveRequestEndLine(totalFileLines, sliceSpec);
    const trimRes = trimRequestedRangeAgainstIntervals(reqStart, reqEnd, entry.intervals, { detectFullCover: true });
    return (
      buildIntervalTrimOutcome(trimRes, reqStart, reqEnd, totalFileLines, absPath, normKey, stInt, sliceSpec) || empty
    );
  } catch (intErr) {
    noteSuppressed('guards:pre_tool_read_interval_lookup', intErr);
  }
  return empty;
}

function buildUpdatedAllowPayload(tIn, offset, limit, baseReason, advisoryNotice) {
  const updatedInput = { ...tIn };
  delete updatedInput.StartLine;
  delete updatedInput.EndLine;
  updatedInput.offset = offset;
  updatedInput.limit = limit;
  const mergedContext = advisoryNotice
    ? `${baseReason}\n${advisoryNotice.additionalContext || advisoryNotice.reason}`
    : baseReason;
  const allowOut = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      updatedInput,
      additionalContext: mergedContext
    }
  };
  return { updatedInput, mergedContext, allowOut };
}

function handleFullCoverReread(ctx, fullCover) {
  if (ctx.canRecordLedger) {
    recordInterventionSavings(
      {
        sessionId: ctx.sessionId,
        category: 'BOUNDED_READ_ENFORCED',
        modelId: ctx.modelId,
        savedTokens: fullCover.savedTokens,
        dedupeId:
          ctx.canonical.toolUseId ||
          `reread_dedup:${ctx.sessionId}:${path.basename(fullCover.absPath)}:${fullCover.reqStart}:${fullCover.reqEnd}`,
        detail: `Deduped unchanged re-read of ${path.basename(fullCover.absPath)} L${fullCover.reqStart}-L${fullCover.reqEnd}`
      },
      ctx.cwdOptions
    );
  }
  const baseReason =
    `[Burnoff DET-06 Unchanged Re-Read Dedup] L${fullCover.reqStart}..L${fullCover.reqEnd} of ` +
    `${path.basename(fullCover.absPath)} is already loaded unchanged (same mtime/size); ` +
    `clamped to ${fullCover.limit}-line anchor L${fullCover.offset}..L${fullCover.offset + fullCover.limit - 1}.`;
  const { updatedInput, mergedContext, allowOut } = buildUpdatedAllowPayload(
    ctx.tIn,
    fullCover.offset,
    fullCover.limit,
    baseReason,
    ctx.state.advisoryNotice
  );
  return {
    rawResponse: ctx.finalize({
      exitCode: 0,
      stdout: JSON.stringify(allowOut),
      stderr: '',
      verdict: {
        triggered: true,
        detectorId: 'DET-06',
        subType: 'UNCHANGED_REREAD_DEDUP',
        decision: 'allow',
        updatedInput,
        savedTokens: fullCover.savedTokens,
        reason: mergedContext,
        additionalContext: mergedContext
      }
    })
  };
}

function handleShieldClampResponse(ctx, shieldVerdict, intervalCfg) {
  if (!ctx.isSubagent && ctx.shouldPersistState && ctx.rawCwd && !shieldVerdict.hugeFileFastClamp) {
    try {
      const absClampPath = path.isAbsolute(ctx.rawPath)
        ? path.resolve(ctx.rawPath)
        : path.resolve(ctx.baseCwd, ctx.rawPath);
      const stClamp = fs.statSync(absClampPath);
      if (stClamp.isFile()) {
        const clampStart = shieldVerdict.clampOffset || 1;
        const clampEnd = clampStart + shieldVerdict.clampLimit - 1;
        updateReadSnapStoreAtomicSync(
          ctx.baseCwd,
          ctx.sessionId,
          (store) => {
            recordReadIntervalEntry(
              store,
              normalizePlatformPathKey(absClampPath),
              stClamp,
              clampStart,
              clampEnd,
              intervalCfg.nowSnapMs,
              intervalCfg.currentReadTurn
            );
            return store;
          },
          ctx.cwdOptions
        );
      }
    } catch (clampIntErr) {
      noteSuppressed('guards:pre_tool_clamp_interval_write', clampIntErr);
    }
  }

  const { updatedInput, mergedContext, allowOut } = buildUpdatedAllowPayload(
    ctx.tIn,
    shieldVerdict.clampOffset || 1,
    shieldVerdict.clampLimit,
    shieldVerdict.reason,
    ctx.state.advisoryNotice
  );
  return {
    rawResponse: ctx.finalize({
      exitCode: 0,
      stdout: JSON.stringify(allowOut),
      stderr: '',
      verdict: {
        triggered: true,
        detectorId: shieldVerdict.detectorId,
        triggerReason: shieldVerdict.triggerReason,
        decision: 'allow',
        updatedInput,
        clampOffset: updatedInput.offset,
        clampLimit: updatedInput.limit,
        hugeFileFastClamp: Boolean(shieldVerdict.hugeFileFastClamp),
        reason: mergedContext,
        additionalContext: mergedContext,
        fileBytes: shieldVerdict.fileBytes,
        maxBytes: shieldVerdict.maxBytes,
        clampedBytes: shieldVerdict.clampedBytes,
        savedTokens: shieldVerdict.savedTokens,
        rawClampedTokens: shieldVerdict.rawClampedTokens,
        savedUSD: shieldVerdict.savedUSD
      }
    })
  };
}

function handleShieldDenyResponse(ctx, shieldVerdict) {
  const advisory = ctx.state.advisoryNotice;
  const mergedDenyReason = advisory
    ? `${shieldVerdict.reason}\n${advisory.additionalContext || advisory.reason}`
    : shieldVerdict.reason;
  return {
    rawResponse: ctx.finalize({
      exitCode: 2,
      stdout: '',
      stderr: mergedDenyReason,
      verdict: {
        triggered: true,
        detectorId: shieldVerdict.detectorId,
        triggerReason: shieldVerdict.triggerReason,
        decision: 'deny',
        reason: mergedDenyReason,
        fileBytes: shieldVerdict.fileBytes,
        maxBytes: shieldVerdict.maxBytes,
        savedTokens: shieldVerdict.savedTokens,
        savedUSD: shieldVerdict.savedUSD
      }
    })
  };
}

function handleIntervalTrimResponse(ctx, trimmed, intervalCfg) {
  updateReadSnapStoreAtomicSync(
    ctx.baseCwd,
    ctx.sessionId,
    (store) => {
      recordReadIntervalEntry(
        store,
        trimmed.normKey,
        trimmed.statObj,
        trimmed.offset,
        trimmed.offset + trimmed.limit - 1,
        intervalCfg.nowSnapMs,
        intervalCfg.currentReadTurn
      );
      return store;
    },
    ctx.cwdOptions
  );
  if (ctx.canRecordLedger) {
    recordInterventionSavings(
      {
        sessionId: ctx.sessionId,
        category: 'BOUNDED_READ_ENFORCED',
        modelId: ctx.modelId,
        savedTokens: trimmed.savedTokens,
        dedupeId:
          ctx.canonical.toolUseId ||
          `interval_trim:${ctx.sessionId}:${path.basename(trimmed.absPath)}:${trimmed.reqStart}:${trimmed.reqEnd}`,
        detail: `Trimmed overlapping read of ${path.basename(trimmed.absPath)} to L${trimmed.offset}-L${trimmed.offset + trimmed.limit - 1}`
      },
      ctx.cwdOptions
    );
  }
  const trimReason =
    `[Burnoff Read-Interval Trim] L${trimmed.reqStart}..L${trimmed.reqEnd} overlapped already-loaded lines ` +
    `of ${path.basename(trimmed.absPath)}; trimmed to unread L${trimmed.offset}..L${trimmed.offset + trimmed.limit - 1}.`;
  const { updatedInput, mergedContext, allowOut } = buildUpdatedAllowPayload(
    ctx.tIn,
    trimmed.offset,
    trimmed.limit,
    trimReason,
    ctx.state.advisoryNotice
  );
  return {
    rawResponse: ctx.finalize({
      exitCode: 0,
      stdout: JSON.stringify(allowOut),
      stderr: '',
      verdict: {
        triggered: true,
        detectorId: 'DET-06',
        subType: 'READ_INTERVAL_TRIM',
        decision: 'allow',
        updatedInput,
        savedTokens: trimmed.savedTokens,
        reason: mergedContext,
        additionalContext: mergedContext
      }
    })
  };
}

function recordCleanReadInterval(ctx, sliceSpec, offset, limit, intervalCfg) {
  if (ctx.isSubagent || !ctx.shouldPersistState || !ctx.rawCwd) return;
  try {
    const absRecPath = path.isAbsolute(ctx.rawPath)
      ? path.resolve(ctx.rawPath)
      : path.resolve(ctx.baseCwd, ctx.rawPath);
    const stRec = fs.statSync(absRecPath);
    if (!stRec.isFile() || stRec.size <= 0 || stRec.size > 1024 * 1024) return;

    const totalRecLines = countFileLinesCached(absRecPath, stRec);
    const recStart = sliceSpec.hasExplicitLineSlice ? offset || 1 : 1;
    const recEnd =
      sliceSpec.hasExplicitLineSlice && limit ? Math.min(totalRecLines, recStart + limit - 1) : totalRecLines;
    updateReadSnapStoreAtomicSync(
      ctx.baseCwd,
      ctx.sessionId,
      (store) => {
        recordReadIntervalEntry(
          store,
          normalizePlatformPathKey(absRecPath),
          stRec,
          recStart,
          recEnd,
          intervalCfg.nowSnapMs,
          intervalCfg.currentReadTurn,
          { isFullRead: !sliceSpec.hasExplicitLineSlice && !sliceSpec.hasLineBounds, displayPath: ctx.rawPath }
        );
        return store;
      },
      ctx.cwdOptions
    );
  } catch (recErr) {
    noteSuppressed('guards:pre_tool_record_read_interval', recErr);
  }
}

function appendCoachReadAdvisory(ctx, reason, wouldHave, extra = {}) {
  ctx.state.advisoryNotice = ctx.appendAdvisory(ctx.state.advisoryNotice, {
    triggered: true,
    detectorId: 'DET-06',
    decision: 'allow',
    action: 'advisory',
    wouldHave,
    reason,
    additionalContext: reason,
    ...extra
  });
  return null;
}

/** @type {import('../../types.mjs').Rule} */
export default {
  id: 'DET-06',
  hook: 'PreToolUse',
  stage: 'bounded_read',
  tools: READ_TOOL_REGEX,
  domain: 'read_clamp',
  category: 'bounded_read',
  severity: 'medium',
  defaultAction: 'clamp',
  summary: 'Bounded Read firewall, unchanged re-read dedup, and overlap interval trim',

  evaluate(ctx) {
    if (ctx.effectiveMode === 'off' || !ctx.rawPath || /\.(?:ipynb|pdf)$/i.test(ctx.rawPath)) return null;

    const isCoach = ctx.effectiveMode === 'coach';
    const intervalCfg = resolveIntervalConfig(ctx);
    const sliceSpec = buildSliceSpec(ctx.tIn);
    const overlap = lookupReadIntervalOverlap(ctx, sliceSpec, intervalCfg);

    if (overlap.fullCoverByInterval) {
      if (isCoach) {
        const fc = overlap.fullCoverByInterval;
        const msg = `[Burnoff DET-06 Coach] ${path.basename(fc.absPath)} L${fc.reqStart}..L${fc.reqEnd} (~${fc.savedTokens} est. tok) is already loaded unchanged (would clamp in auto mode).`;
        appendCoachReadAdvisory(ctx, msg, 'clamp', {
          subType: 'UNCHANGED_REREAD_DEDUP',
          rawClampedTokens: fc.savedTokens,
          savedTokens: fc.savedTokens,
          targetFilePath: fc.absPath || ctx.rawPath
        });
        recordCleanReadInterval(ctx, sliceSpec, overlap.offset, overlap.limit, intervalCfg);
        return null;
      }
      return handleFullCoverReread(ctx, overlap.fullCoverByInterval);
    }

    const shieldVerdict = evaluateShieldReadGuard({
      sessionId: ctx.sessionId,
      cwd: ctx.baseCwd,
      homeDir: ctx.options.homeDir,
      filePath: ctx.rawPath,
      hasSliceBounds: sliceSpec.hasExplicitLineSlice || sliceSpec.hasLineBounds,
      sliceOffset: overlap.offset,
      sliceLimit: overlap.limit,
      currentPromptTokens: ctx.promptTok,
      modelId: ctx.modelId,
      policy: ctx.policy,
      shieldConfig: ctx.options.shieldConfig,
      sightseeingMode: ctx.state.sightseeingMode,
      forceActive: Boolean(ctx.options.shieldForceActive),
      recordLedger: ctx.canRecordLedger && !isCoach,
      ledgerPath: ctx.options.ledgerPath
    });

    if (isCoach && (shieldVerdict.action === 'clamp' || shieldVerdict.action === 'deny')) {
      const estTokens =
        Number(shieldVerdict.rawClampedTokens || shieldVerdict.savedTokens || 0) ||
        (shieldVerdict.fileBytes ? Math.ceil(Number(shieldVerdict.fileBytes) / 4) : 0);
      appendCoachReadAdvisory(ctx, shieldVerdict.reason, shieldVerdict.action, {
        triggerReason: shieldVerdict.triggerReason,
        fileBytes: shieldVerdict.fileBytes,
        ...(estTokens > 0 ? { rawClampedTokens: estTokens, savedTokens: estTokens } : {}),
        targetFilePath: ctx.rawPath
      });
      recordCleanReadInterval(ctx, sliceSpec, overlap.offset, overlap.limit, intervalCfg);
      return null;
    }
    if (!ctx.softPause?.active && shieldVerdict.action === 'clamp') {
      return handleShieldClampResponse(ctx, shieldVerdict, intervalCfg);
    }
    if (shieldVerdict.action === 'deny') {
      return handleShieldDenyResponse(ctx, shieldVerdict);
    }
    if (overlap.trimmedByInterval) {
      if (isCoach) {
        const tr = overlap.trimmedByInterval;
        const msg = `[Burnoff DET-06 Coach] ${path.basename(tr.absPath)} L${tr.reqStart}..L${tr.reqEnd} (~${tr.savedTokens} est. tok overlap) would be trimmed in auto mode.`;
        appendCoachReadAdvisory(ctx, msg, 'clamp', {
          subType: 'READ_INTERVAL_TRIM',
          rawClampedTokens: tr.savedTokens,
          savedTokens: tr.savedTokens,
          targetFilePath: tr.absPath || ctx.rawPath
        });
        recordCleanReadInterval(ctx, sliceSpec, overlap.offset, overlap.limit, intervalCfg);
        return null;
      }
      return handleIntervalTrimResponse(ctx, overlap.trimmedByInterval, intervalCfg);
    }

    recordCleanReadInterval(ctx, sliceSpec, overlap.offset, overlap.limit, intervalCfg);
    return null;
  }
};
