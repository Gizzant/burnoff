/**
 * @file src/guards/rules/telemetry-state.mjs
 * Session telemetry state initialization and single-write atomic persistence
 * for the `telemetry_and_habits` PreToolUse rule stage.
 */

import fs from 'node:fs';
import path from 'node:path';
import { normalizePlatformPathKey } from '../../../hooks/hook-io.mjs';
import { noteSuppressed } from '../../storage/diagnostics.mjs';
import { SUBAGENT_TOOL_REGEX, normalizeScopePath, updateBreakerStateAtomicSync } from '../loop-breaker.mjs';
import { countChangedLinesForEdit } from '../pre-tool-context.mjs';
import { readLatestTranscriptTailMeta, resolveObservedTtlTier } from '../prefix-guard.mjs';
import { SHELL_TOOL_REGEX } from '../shell-guard.mjs';

const READ_TOOL_REGEX = /^(?:Read|read_file|view_file)$/i;
const DISCOVERY_TOOL_REGEX = /^(?:Read|Grep|Glob|read_file|view_file|grep_search|find_by_name|list_dir)$/i;
const EDIT_WRITE_SCOPE_LOCK_REGEX = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/i;
const ANY_WORKSPACE_EDIT_TOOL_RE =
  /^(?:Edit|Write|MultiEdit|NotebookEdit|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content)$/i;
const RASTER_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|tiff)$/i;
const PDF_EXT_RE = /\.pdf$/i;
const ALWAYS_ON_RULES_OR_MCP_RE = /(?:^|\/)(?:claude\.md|agents\.md|gemini\.md|\.mcp\.json)$/i;
const SUBAGENT_DEFINITION_FILE_RE = /(?:^|\/)\.claude\/agents\/[^/]+\.md$/i;

function applyDiscoveryOrMutationCounters(tel, ctx) {
  if (tel.isDiscoveryTool) {
    tel.discoveryDelta = 1;
    tel.discoveryCallsTotal += 1;
    tel.discoveryCallsSinceLastMutation += 1;
    if (!ctx.isSubagent && ctx.canonical.transcriptPath) {
      const tailMeta = readLatestTranscriptTailMeta(ctx.canonical.transcriptPath);
      if (tailMeta) {
        const tailKey = String(
          tailMeta.messageId ||
            (tailMeta.stepIndex !== null && tailMeta.stepIndex !== undefined ? `step:${tailMeta.stepIndex}` : '') ||
            ''
        );
        if (tailMeta.toolCallCount >= 2) {
          tel.serialSingleReadStreak = 0;
          tel.resetSerial = true;
          tel.lastSerialReadTailKey = tailKey;
        } else if (tailMeta.toolCallCount === 1 && Number(tailMeta.totalPromptTokens || 0) >= 50_000) {
          if (!tailKey || tailKey !== tel.lastSerialReadTailKey) {
            tel.serialDelta = 1;
            tel.serialSingleReadStreak += 1;
            if (tailKey) tel.lastSerialReadTailKey = tailKey;
          }
        }
      }
    }
    return;
  }

  if (tel.isMutationTool) {
    tel.discoveryCallsSinceLastMutation = 0;
    tel.resetDiscoveryStreak = true;
    tel.serialSingleReadStreak = 0;
    tel.resetSerial = true;
    tel.mutationDelta = 1;
    tel.mutationCallsTotal += 1;
    if (tel.normRelTarget && !tel.editedFiles.includes(tel.normRelTarget)) {
      tel.newEditedFile = tel.normRelTarget;
      tel.editedFiles = [...tel.editedFiles, tel.normRelTarget].slice(-32);
    }
  }
}

function createMediaAndEditCounters(snap, tIn, toolName) {
  const s = snap || {};
  const priorEditedFiles = Array.isArray(s.editedFiles) ? [...s.editedFiles] : [];
  return {
    changedLines: EDIT_WRITE_SCOPE_LOCK_REGEX.test(toolName) ? countChangedLinesForEdit(toolName, tIn) : 0,
    priorEditedFiles,
    editedFiles: [...priorEditedFiles],
    newEditedFile: null,
    mutationCallsTotal: Number(s.mutationCallsTotal || 0),
    mutationDelta: 0,
    imageReadCount: Number(s.imageReadCount || 0),
    imageDelta: 0,
    pdfReadCount: Number(s.pdfReadCount || 0),
    pdfDelta: 0,
    mediaReadCount: Number(s.mediaReadCount ?? s.imageReadCount ?? 0),
    mediaDelta: 0,
    mediaReadTotalBytes: Number(s.mediaReadTotalBytes || 0),
    mediaBytesDelta: 0,
    trivialEditStreak: Number(s.trivialEditStreak || 0),
    trivialEditDelta: 0,
    trivialEditReset: false
  };
}

function createInitialTelemetryCounters(priorSnap, tIn, toolName) {
  const s = priorSnap || {};
  return {
    ...createMediaAndEditCounters(s, tIn, toolName),
    discoveryCallsTotal: Number(s.discoveryCallsTotal || 0),
    discoveryCallsSinceLastMutation: Number(s.discoveryCallsSinceLastMutation || 0),
    discoveryDelta: 0,
    resetDiscoveryStreak: false,
    nonMcpTurnCount: Number(s.nonMcpTurnCount || 0),
    nonMcpDelta: 0,
    resetNonMcp: false,
    mcpCallsTotal: Number(s.mcpCallsTotal || 0),
    mcpDelta: 0,
    lastMcpIdleWarnTurn: Number(s.lastMcpIdleWarnTurn || 0),
    lastDet15WarnCount: Number(s.lastDet15WarnCount || 0),
    serialSingleReadStreak: Number(s.serialSingleReadStreak || 0),
    serialDelta: 0,
    resetSerial: false,
    lastSerialReadTailKey: String(s.lastSerialReadTailKey || ''),
    det19WarnedCommitTs: s.det19WarnedCommitTs ?? null,
    cmdRerunTracker: s.cmdRerunTracker || null,
    sleepPollStreak: Number(s.sleepPollStreak || 0),
    lastSleepPollWarnCount: Number(s.lastSleepPollWarnCount || 0),
    rerunTrackerTouched: false,
    pollTrackerTouched: false,
    nextLastVerification: s.lastVerification || null,
    lastVerificationTouched: false,
    prefixNextStatePatch: null
  };
}

function resolveIsAfterTurnOne(event, priorSnap) {
  const explicitTurnNum = Number(event.turnCount ?? event.turn_count ?? event.turn ?? 0) || 0;
  const promptTurnNum = Number(priorSnap?.promptCount || 0);
  if (explicitTurnNum > 1 || promptTurnNum > 1) return true;
  if (explicitTurnNum !== 0 || promptTurnNum !== 0) return false;
  return Number(priorSnap?.discoveryCallsTotal || 0) + Number(priorSnap?.mutationCallsTotal || 0) > 0;
}

function resolveTelemetryTargetFlags(ctx) {
  const { event, canonical, toolName, baseCwd, priorSnap, rawPath } = ctx;
  const isReadTool = READ_TOOL_REGEX.test(toolName);
  const normRelTarget = rawPath ? normalizePlatformPathKey(normalizeScopePath(rawPath, baseCwd)) : '';
  const normRawPath = rawPath ? rawPath.replace(/\\/g, '/') : '';
  const isRasterImageRead = isReadTool && Boolean(rawPath) && RASTER_IMAGE_EXT_RE.test(rawPath);
  const isPdfRead = isReadTool && Boolean(rawPath) && PDF_EXT_RE.test(rawPath);

  return {
    isReadTool,
    isDiscoveryTool: DISCOVERY_TOOL_REGEX.test(toolName),
    isMutationTool: EDIT_WRITE_SCOPE_LOCK_REGEX.test(toolName),
    isMcpTool: /^mcp__/i.test(toolName),
    isShellInvocation: SHELL_TOOL_REGEX.test(toolName),
    isAnyWorkspaceEdit: ANY_WORKSPACE_EDIT_TOOL_RE.test(toolName),
    normRelTarget,
    normRawPath,
    isRulesOrMcpTarget: Boolean(normRelTarget) && ALWAYS_ON_RULES_OR_MCP_RE.test(normRelTarget),
    isSubagentDefinitionTarget:
      Boolean(normRelTarget || normRawPath) &&
      (SUBAGENT_DEFINITION_FILE_RE.test(normRelTarget) || SUBAGENT_DEFINITION_FILE_RE.test(normRawPath)),
    isAfterTurnOne: resolveIsAfterTurnOne(event, priorSnap),
    isRasterImageRead,
    isPdfRead,
    isMediaRead: isRasterImageRead || isPdfRead,
    transcriptPath: canonical.transcriptPath || event.transcript_path || event.transcriptPath || ''
  };
}

export function prepareTelemetryState(ctx) {
  const { event, options, policy, priorSnap, tIn, toolName } = ctx;
  const flags = resolveTelemetryTargetFlags(ctx);
  const observedTtlTier = resolveObservedTtlTier(event, { transcriptPath: flags.transcriptPath });
  const prevTtlTier = String(priorSnap?.cacheTtlTier || policy.guards?.cacheTtlTier || '5m').toLowerCase();
  const ttlTier = String(observedTtlTier || event.cacheTtlTier || prevTtlTier || '5m').toLowerCase();

  const tel = {
    ...flags,
    telemetryNowMs: options.nowMs ?? Date.now(),
    observedTtlTier,
    prevTtlTier,
    ttlTier,
    effectiveTtlMs: ttlTier === '1h' ? 60 * 60 * 1000 : 5 * 60 * 1000,
    ...createInitialTelemetryCounters(priorSnap, tIn, toolName)
  };

  applyDiscoveryOrMutationCounters(tel, ctx);
  ctx.state.telemetry = tel;
  return tel;
}

function buildPendingSubagentsMap(base, isSubagentDispatchTool, subagentToolUseId, telemetryNowMs) {
  const existing =
    base.pendingSubagents && typeof base.pendingSubagents === 'object' && !Array.isArray(base.pendingSubagents)
      ? { ...base.pendingSubagents }
      : {};
  if (!isSubagentDispatchTool || !subagentToolUseId) return existing;
  const cutoff24h = telemetryNowMs - 24 * 60 * 60 * 1000;
  const pruned = Object.entries(existing)
    .filter(([, ts]) => Number.isFinite(Number(ts)) && Number(ts) >= cutoff24h)
    .slice(-15);
  return Object.fromEntries([...pruned, [subagentToolUseId, telemetryNowMs]]);
}

function buildUpdatedCountersPatch(base, tel) {
  const curEditedFiles = Array.isArray(base.editedFiles) ? [...base.editedFiles] : [];
  const nextEditedFiles =
    tel.newEditedFile && !curEditedFiles.includes(tel.newEditedFile)
      ? [...curEditedFiles, tel.newEditedFile].slice(-32)
      : curEditedFiles;
  const reset = (cond, val) => (cond ? 0 : val);
  return {
    discoveryCallsTotal: Number(base.discoveryCallsTotal || 0) + tel.discoveryDelta,
    discoveryCallsSinceLastMutation: reset(
      tel.resetDiscoveryStreak,
      Number(base.discoveryCallsSinceLastMutation || 0) + tel.discoveryDelta
    ),
    mutationCallsTotal: Number(base.mutationCallsTotal || 0) + tel.mutationDelta,
    editedFiles: nextEditedFiles,
    imageReadCount: Number(base.imageReadCount || 0) + tel.imageDelta,
    pdfReadCount: Number(base.pdfReadCount || 0) + tel.pdfDelta,
    mediaReadCount: Number(base.mediaReadCount ?? base.imageReadCount ?? 0) + tel.mediaDelta,
    mediaReadTotalBytes: Number(base.mediaReadTotalBytes || 0) + tel.mediaBytesDelta,
    trivialEditStreak: reset(tel.trivialEditReset, Number(base.trivialEditStreak || 0) + tel.trivialEditDelta),
    nonMcpTurnCount: reset(tel.resetNonMcp, Number(base.nonMcpTurnCount || 0) + tel.nonMcpDelta),
    mcpCallsTotal: Number(base.mcpCallsTotal || 0) + tel.mcpDelta,
    lastMcpIdleWarnTurn: Math.max(Number(base.lastMcpIdleWarnTurn || 0), tel.lastMcpIdleWarnTurn),
    lastDet15WarnCount: Math.max(Number(base.lastDet15WarnCount || 0), tel.lastDet15WarnCount),
    serialSingleReadStreak: reset(
      tel.resetSerial,
      Math.max(0, Number(base.serialSingleReadStreak || 0) + tel.serialDelta)
    )
  };
}

function buildUpdatedBreakerRecord(base, ctx, tel, isSubagentDispatchTool, subagentToolUseId) {
  const nextPrefixPatch = tel.prefixNextStatePatch ? { ...tel.prefixNextStatePatch } : {};
  if (ctx.isSubagent) delete nextPrefixPatch.recentModels;
  const nextPendingSubagents = buildPendingSubagentsMap(
    base,
    isSubagentDispatchTool,
    subagentToolUseId,
    tel.telemetryNowMs
  );

  return {
    ...base,
    ...nextPrefixPatch,
    schemaVersion: '1.0.0',
    sessionId: ctx.sessionId,
    ...buildUpdatedCountersPatch(base, tel),
    cmdRerunTracker: tel.rerunTrackerTouched ? tel.cmdRerunTracker : (base.cmdRerunTracker ?? null),
    sleepPollStreak: tel.pollTrackerTouched ? tel.sleepPollStreak : Number(base.sleepPollStreak || 0),
    lastSleepPollWarnCount: tel.pollTrackerTouched
      ? tel.lastSleepPollWarnCount
      : Number(base.lastSleepPollWarnCount || 0),
    ...(tel.lastSerialReadTailKey ? { lastSerialReadTailKey: tel.lastSerialReadTailKey } : {}),
    ...(tel.det19WarnedCommitTs !== null ? { det19WarnedCommitTs: tel.det19WarnedCommitTs } : {}),
    ...(tel.lastVerificationTouched && tel.nextLastVerification ? { lastVerification: tel.nextLastVerification } : {}),
    ...(tel.observedTtlTier || ctx.event.cacheTtlTier ? { cacheTtlTier: tel.ttlTier } : {}),
    ...(!ctx.isSubagent && ctx.explicitEventModel ? { lastModel: ctx.explicitEventModel } : {}),
    ...(!ctx.isSubagent && ctx.explicitEffort ? { lastEffort: ctx.explicitEffort } : {}),
    ...(isSubagentDispatchTool
      ? {
          lastSubagentSpawnAtMs: tel.telemetryNowMs,
          ...(Object.keys(nextPendingSubagents).length > 0 ? { pendingSubagents: nextPendingSubagents } : {})
        }
      : {}),
    lastTurnAtMs: tel.telemetryNowMs,
    updatedAt: tel.telemetryNowMs
  };
}

export function persistTelemetryState(ctx) {
  const tel = ctx.state.telemetry;
  if (!tel || !ctx.shouldPersistState) return;
  const isSubagentDispatchTool = SUBAGENT_TOOL_REGEX.test(ctx.toolName);
  const subagentToolUseId = String(
    ctx.event.tool_use_id || ctx.event.toolUseId || ctx.canonical.toolUseId || ''
  ).trim();
  try {
    updateBreakerStateAtomicSync(
      ctx.sessionId,
      (cur) => {
        const base = cur && typeof cur === 'object' ? { ...cur } : {};
        return buildUpdatedBreakerRecord(base, ctx, tel, isSubagentDispatchTool, subagentToolUseId);
      },
      ctx.cwdOptions
    );
  } catch (telErr) {
    noteSuppressed('guards:pre_tool_session_telemetry', telErr);
  }
}

export function countConfiguredMcpServers(baseCwd, homeDirOption, getHomeDirFn) {
  const names = new Set();
  const readMcpMap = (filePath, projKey = null) => {
    try {
      if (!filePath || !fs.existsSync(filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const map = projKey ? parsed?.projects?.[projKey]?.mcpServers : parsed?.mcpServers;
      if (map && typeof map === 'object') {
        for (const k of Object.keys(map)) {
          if (k) names.add(k);
        }
      }
    } catch (err) {
      noteSuppressed('guards:pre_tool_read_mcp_map', err);
    }
  };
  readMcpMap(path.join(baseCwd, '.mcp.json'));
  const home = homeDirOption || getHomeDirFn();
  if (home) {
    readMcpMap(path.join(home, '.claude.json'));
    readMcpMap(path.join(home, '.claude.json'), baseCwd);
  }
  const serverCount = names.size;
  return { serverCount, estSchemaTokens: serverCount * 3200 };
}
