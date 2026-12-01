/**
 * @file src/cli/audit.mjs
 * Claude Code JSONL transcript auditor (`burnoff audit`).
 * Discovers `~/.claude/projects/*.jsonl`, parses via `parseTranscriptIncremental()`,
 * and calculates per-session & aggregate token/USD spend and pricing-cliff hits.
 */

import path from 'node:path';
import { getHomeDir } from '../config/paths.mjs';
import { discoverClaudeCodeSessions, parseTranscriptIncremental } from '../storage/jsonl-parser.mjs';
import {
  discoverAntigravityTranscripts,
  isAntigravityTranscriptFile,
  parseAntigravityTranscript
} from '../storage/antigravity-parser.mjs';
import { getSavedQuotaReceiptSummary } from '../storage/ledger.mjs';
import { readFireLogEntries, summarizeGuardrailPressure } from '../storage/fire-log.mjs';
import { attributeUncachedTokens, normalizeCacheTokenAccounting } from '../config/uncached-attribution.mjs';
import { detectHarnessQuirks } from '../config/harness-quirks.mjs';
import { getCatalogMetadata, valuateCall, valuateBatch } from '../config/pricing.mjs';
import { mergeParseCoverage } from '../storage/parse-coverage.mjs';
import { resolveCustomGatewayBaseUrl } from '../guards/prefix-guard.mjs';
import {
  discoverAntigravityConversationDbs,
  readAntigravityConversationDbMetrics,
  mergeAntigravitySessionSources,
  discoverLocalOtelFiles,
  parseOtelGenAiSpans,
  extractStepTimingMetrics,
  aggregateTelemetryMetrics
} from '../storage/telemetry-metrics.mjs';
import { GEMINI4_GAP_BANDS, formatAuditReport } from './audit-format.mjs';

const AUDIT_EDIT_TOOL_RE =
  /^(?:Edit|Write|MultiEdit|NotebookEdit|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content)$/i;

function extractStepEditedFiles(stepToolCalls, editedFilesSet) {
  for (const tc of stepToolCalls) {
    if (!tc || !AUDIT_EDIT_TOOL_RE.test(String(tc.name || ''))) continue;
    const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
    const rawFile = args.file_path ?? args.notebook_path ?? args.path ?? args.TargetFile ?? args.filePath ?? '';
    const normFile = String(rawFile).trim().replace(/\\/g, '/');
    if (normFile) editedFilesSet.add(normFile);
  }
}

function buildAttributionCallRecord(sessionId, step, tokens, effectiveModel, entrypoint, idx) {
  const { inTok, w5m, w1h, cwTok, crTok, outTok, thinkTok } = tokens;
  const toolCallsCount = Number(
    step.toolCallsInTurn ?? step.toolUseCount ?? (Array.isArray(step.toolCalls) ? step.toolCalls.length : 0)
  );
  return {
    conv: sessionId,
    idx: step.stepIndex ?? idx,
    model: effectiveModel,
    freshInputTokens: inTok,
    cacheCreationTokens: cwTok,
    cacheCreationEphemeral5mInputTokens: w5m,
    cacheCreationEphemeral1hInputTokens: w1h,
    cacheReadTokens: crTok,
    outputTokens: outTok,
    thinkingTokens: thinkTok,
    createdAt: step.createdAt || null,
    hadCompactionBefore: Boolean(step.hadCompactionBefore),
    hadResumeBefore: Boolean(step.hadResumeBefore),
    isCompactSummary: Boolean(step.isCompactSummary),
    isCompactionBoundary: Boolean(step.isCompactionBoundary),
    isSidechain: Boolean(step.isSidechain),
    entrypoint: step.entrypoint || entrypoint || null,
    shapeHash: step.shapeHash || null,
    toolCallsInTurn: toolCallsCount,
    contentBlocksSinceBreakpoint: Number(step.contentBlocksSinceBreakpoint ?? step.contentBlockCount ?? 0),
    appendedPositionsSincePrevCall: Number(step.appendedPositionsSincePrevCall ?? 0),
    cacheTtlTier: step.cacheTtlTier || (w1h > 0 ? '1h' : '5m'),
    speed: step.speed || null,
    serviceTier: step.serviceTier || null,
    stopReason: step.stopReason || null,
    requestedModel: step.requestedModel || null,
    promptCacheRequested: typeof step.promptCacheRequested === 'boolean' ? step.promptCacheRequested : null,
    fallbackCredit: typeof step.fallbackCredit === 'boolean' ? step.fallbackCredit : null,
    hasCacheUsageFields: typeof step.hasCacheUsageFields === 'boolean' ? step.hasCacheUsageFields : null
  };
}

function createSessionAccumulationState() {
  return {
    inputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    thinkingTokensEstimated: false,
    billedOutputTokens: 0,
    estimatedCostUsd: 0,
    cacheReadCostUsd: 0,
    thinkingCostUsd: 0,
    cliffTurns: 0,
    unknownModelTurns: 0,
    peakPromptTokens: 0,
    explicitCompactionCycles: 0,
    heuristicCompactionCycles: 0,
    prevPromptTokens: 0,
    prevModelForShrink: null,
    prevWasSidechain: false,
    subagentSpawnWrites: [],
    subagentSpawnReadTokens: 0,
    apiCalls: 0,
    toolCallsCount: 0,
    sumPromptTokens: 0,
    editedFilesSet: new Set(),
    lastModel: 'claude-sonnet-5-5',
    attributionCalls: []
  };
}

function applyStepCompactionAndSubagent(acc, step, effectiveModel, tokens) {
  const { inTok, cwTok, crTok } = tokens;
  const stepPromptTokens = inTok + cwTok + crTok;
  acc.sumPromptTokens += stepPromptTokens;
  if (stepPromptTokens > acc.peakPromptTokens) acc.peakPromptTokens = stepPromptTokens;
  if (step.hadCompactionBefore || step.isCompactSummary || step.isCompactionBoundary) {
    acc.explicitCompactionCycles += 1;
  }
  if (
    acc.prevPromptTokens >= 50_000 &&
    stepPromptTokens <= acc.prevPromptTokens * 0.8 &&
    acc.prevPromptTokens - stepPromptTokens >= 20_000 &&
    acc.prevModelForShrink === effectiveModel
  ) {
    acc.heuristicCompactionCycles += 1;
  }
  acc.prevPromptTokens = stepPromptTokens;
  acc.prevModelForShrink = effectiveModel;
  const isSidechainStep = Boolean(step.isSidechain);
  if (isSidechainStep && !acc.prevWasSidechain && (cwTok > 0 || crTok > 0 || inTok > 0)) {
    acc.subagentSpawnWrites.push(cwTok);
    acc.subagentSpawnReadTokens += crTok;
  }
  acc.prevWasSidechain = isSidechainStep;
}

function applyStepValuation(acc, step, effectiveModel, tokens, options) {
  const { inTok, w5m, w1h, cwTok, crTok, outTok, thinkTok } = tokens;
  const val = valuateCall({
    model: effectiveModel,
    label: step.label || '',
    uncachedTokens: inTok,
    cacheWrite5mTokens: w5m,
    cacheWrite1hTokens: w1h,
    cacheCreationTokens: cwTok,
    cachedTokens: crTok,
    outputTokens: outTok,
    thinkingTokens: thinkTok,
    outputIncludesThinking: step.outputIncludesThinking,
    serviceTier: step.serviceTier || 'standard',
    timestampMs: step.createdAt ?? options.eventTimestampUtc ?? null,
    cwd: options.cwd ?? null,
    homeDir: options.homeDir ?? null
  });
  acc.inputTokens += inTok;
  acc.cacheWriteTokens += cwTok;
  acc.cacheReadTokens += crTok;
  acc.outputTokens += outTok;
  acc.thinkingTokens += thinkTok;
  if (step.thinkingTokensEstimated) acc.thinkingTokensEstimated = true;
  acc.billedOutputTokens += Number(val?.outputTokens ?? outTok);
  if (val.card?.unmappedModel) {
    acc.unknownModelTurns += 1;
    return;
  }
  acc.estimatedCostUsd += Number(val.totalEstimatedUsd || 0);
  acc.cacheReadCostUsd += Number(val.inputCachedReadUsd || 0);
  if (thinkTok > 0 && Number.isFinite(val.card?.outputPer1M)) {
    acc.thinkingCostUsd += (thinkTok / 1_000_000) * val.card.outputPer1M;
  }
  if (val.card?.cliffTriggered) acc.cliffTurns += 1;
}

function extractStepTokenBreakdown(step) {
  const u = step?.tokenUsage || step || {};
  const inTok = Number(u.freshInputTokens ?? u.inputTokens ?? 0);
  const w5m = Number(u.cacheCreationEphemeral5mInputTokens ?? 0);
  const w1h = Number(u.cacheCreationEphemeral1hInputTokens ?? 0);
  const cwTok = Number(u.cacheCreationTokens ?? w5m + w1h);
  const crTok = Number(u.cacheReadTokens ?? 0);
  const outTok = Number(u.outputTokens ?? 0);
  const thinkTok = Number(u.thinkingTokens ?? 0);
  return { inTok, w5m, w1h, cwTok, crTok, outTok, thinkTok };
}

function accumulateSingleStep(acc, step, sessionId, entrypoint, options) {
  const tokens = extractStepTokenBreakdown(step);
  if (tokens.inTok + tokens.cwTok + tokens.crTok + tokens.outTok + tokens.thinkTok === 0) return;

  acc.apiCalls += 1;
  const stepToolCalls = Array.isArray(step.toolCalls) ? step.toolCalls : [];
  acc.toolCallsCount += Number(step.toolCallsInTurn ?? step.toolUseCount ?? stepToolCalls.length);
  extractStepEditedFiles(stepToolCalls, acc.editedFilesSet);

  if (step.model) acc.lastModel = step.model;
  const effectiveModel = step.model || acc.lastModel;
  applyStepCompactionAndSubagent(acc, step, effectiveModel, tokens);
  acc.attributionCalls.push(
    buildAttributionCallRecord(sessionId, step, tokens, effectiveModel, entrypoint, acc.attributionCalls.length)
  );
  applyStepValuation(acc, step, effectiveModel, tokens, options);
}

function getStepTokSum(step) {
  const u = step?.tokenUsage || step || {};
  return (
    Number(u.freshInputTokens ?? u.inputTokens ?? 0) +
    Number(u.cacheCreationTokens ?? 0) +
    Number(u.cacheReadTokens ?? 0) +
    Number(u.outputTokens ?? 0) +
    Number(u.thinkingTokens ?? 0)
  );
}

function countIntermediateNoToolTurns(steps) {
  // Count text-only assistant turns between tool calls (excluding final answers to user prompts).
  let count = 0;
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!step || getStepTokSum(step) === 0) continue;
    const isModelStep = step.source ? step.source === 'MODEL' : true;
    const stepToolCount = Number(
      step.toolCallsInTurn ?? step.toolUseCount ?? (Array.isArray(step.toolCalls) ? step.toolCalls.length : 0)
    );
    if (!isModelStep || stepToolCount > 0) continue;
    const sidechainFlag = Boolean(step.isSidechain);
    let nextSameThread = null;
    for (let j = i + 1; j < steps.length; j += 1) {
      const candidate = steps[j];
      if (!candidate || candidate.source === 'SYSTEM' || candidate.type === 'CHECKPOINT') continue;
      if (Boolean(candidate.isSidechain) !== sidechainFlag) continue;
      nextSameThread = candidate;
      break;
    }
    if (nextSameThread && nextSameThread.source !== 'USER_EXPLICIT') count += 1;
  }
  return count;
}

function extractToolCallSequence(steps) {
  return steps.flatMap((step) => {
    const stepToolCalls = Array.isArray(step?.toolCalls) ? step.toolCalls : [];
    const stepTs = step?.createdAt || step?.timestamp || null;
    return stepToolCalls
      .filter((tc) => tc && typeof tc === 'object')
      .map((tc) => {
        const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
        return {
          ts: stepTs,
          tool: String(tc.name || ''),
          command: String(args.command ?? args.CommandLine ?? args.cmd ?? ''),
          filePath: String(
            args.file_path ?? args.filePath ?? args.notebook_path ?? args.path ?? args.Path ?? args.TargetFile ?? ''
          )
        };
      });
  });
}

function computeSessionDerivedMetrics(acc, steps, parsed, options) {
  const totalTokens = acc.inputTokens + acc.cacheWriteTokens + acc.cacheReadTokens + acc.billedOutputTokens;
  const cacheDenom = acc.inputTokens + acc.cacheWriteTokens + acc.cacheReadTokens;
  const cacheHitPct = cacheDenom > 0 ? Math.round((acc.cacheReadTokens / cacheDenom) * 100) : 0;
  const cacheReadShareOfCostPct =
    acc.estimatedCostUsd > 0 ? Number(((acc.cacheReadCostUsd / acc.estimatedCostUsd) * 100).toFixed(1)) : 0;
  const intermediateNoToolTurns = countIntermediateNoToolTurns(steps);
  const editedFilesCount = acc.editedFilesSet.size;
  const callsPerEditedFile = editedFilesCount > 0 ? Number((acc.apiCalls / editedFilesCount).toFixed(1)) : null;
  const compactionCycles =
    acc.explicitCompactionCycles > 0 ? acc.explicitCompactionCycles : acc.heuristicCompactionCycles;
  const compactionCyclesSource =
    acc.explicitCompactionCycles > 0 ? 'explicit' : acc.heuristicCompactionCycles > 0 ? 'heuristic_shrink' : 'none';
  const uncachedAttribution = attributeUncachedTokens(acc.attributionCalls, {
    claudeCodeVersion: options.claudeCodeVersion || null
  });
  const stepTimings = steps.map(extractStepTimingMetrics);
  const sessionTelemetry = aggregateTelemetryMetrics({ stepTimings });
  const rawRewindBranches = Array.isArray(parsed?.claudeDag?.rewindBranches) ? parsed.claudeDag.rewindBranches : [];
  const rewindAbandonedTokens = rawRewindBranches.reduce(
    (sum, br) => sum + Math.max(0, Number(br?.abandonedTokens ?? br?.droppedTokens ?? 0)),
    0
  );
  return {
    totalTokens,
    cacheHitPct,
    cacheReadShareOfCostPct,
    intermediateNoToolTurns,
    editedFilesCount,
    callsPerEditedFile,
    compactionCycles,
    compactionCyclesSource,
    uncachedAttribution,
    stepTimings,
    sessionTelemetry,
    rawRewindBranches,
    rewindAbandonedTokens
  };
}

function buildSummarizedSessionRecord(meta, parsed, acc, derived, steps, sessionId, entrypoint) {
  const safeDiv = (a, b, digits) => (b > 0 ? Number((a / b).toFixed(digits)) : 0);
  const spawnWriteTokens = acc.subagentSpawnWrites.reduce((a, b) => a + b, 0);
  return {
    sessionId,
    client: meta.client || parsed?.client || 'claude-code',
    counterSource: parsed?.counterSource || 'transcript_jsonl',
    trajectoryType: parsed?.trajectoryType ?? null,
    notices: Array.isArray(parsed?.mergeNotices) ? parsed.mergeNotices : [],
    fileName: path.basename(meta.filePath || ''),
    projectSlug: meta.projectSlug || '',
    sessionTitle: parsed?.sessionTitle || '',
    modelId: acc.lastModel,
    turns: steps.length,
    inputTokens: acc.inputTokens,
    cacheWriteTokens: acc.cacheWriteTokens,
    cacheReadTokens: acc.cacheReadTokens,
    outputTokens: acc.outputTokens,
    thinkingTokens: acc.thinkingTokens,
    thinkingTokensEstimated: acc.thinkingTokensEstimated,
    totalTokens: derived.totalTokens,
    cacheHitPct: derived.cacheHitPct,
    estimatedCostUsd: Number(acc.estimatedCostUsd.toFixed(4)),
    cacheReadCostUsd: Number(acc.cacheReadCostUsd.toFixed(4)),
    cacheReadShareOfCostPct: derived.cacheReadShareOfCostPct,
    thinkingCostUsd: Number(acc.thinkingCostUsd.toFixed(4)),
    peakPromptTokens: acc.peakPromptTokens,
    compactionCycles: derived.compactionCycles,
    compactionCyclesSource: derived.compactionCyclesSource,
    cliffTurns: acc.cliffTurns,
    unknownModelTurns: acc.unknownModelTurns,
    rewindBranches: derived.rawRewindBranches.length,
    rewindAbandonedTokens: derived.rewindAbandonedTokens,
    subagentSpawns: acc.subagentSpawnWrites.length,
    subagentSpawnCacheWriteTokens: spawnWriteTokens,
    subagentSpawnCacheReadTokens: acc.subagentSpawnReadTokens,
    _subagentSpawnWrites: acc.subagentSpawnWrites,
    apiCalls: acc.apiCalls,
    toolCalls: acc.toolCallsCount,
    editedFilesCount: derived.editedFilesCount,
    callsPerEditedFile: derived.callsPerEditedFile,
    callsPerEditedFileLabel: derived.callsPerEditedFile === null ? 'n/a (no edits)' : `${derived.callsPerEditedFile}`,
    intermediateNoToolTurns: derived.intermediateNoToolTurns,
    intermediateNoToolSharePct: safeDiv(derived.intermediateNoToolTurns * 100, acc.apiCalls, 1),
    avgPromptTokensPerCall: acc.apiCalls > 0 ? Math.round(acc.sumPromptTokens / acc.apiCalls) : 0,
    estimatedCostPerCallUsd: safeDiv(acc.estimatedCostUsd, acc.apiCalls, 4),
    _sumPromptTokens: acc.sumPromptTokens,
    _workspacePath: String(parsed?.workspacePath || meta?.workspacePath || '').trim(),
    _toolCallSeq: extractToolCallSequence(steps),
    entrypoint,
    mtimeMs: meta.mtimeMs || 0,
    telemetry: {
      ttftSampleCount: derived.sessionTelemetry.ttftSampleCount,
      tpsSampleCount: derived.sessionTelemetry.tpsSampleCount,
      medianTtftMs: derived.sessionTelemetry.medianTtftMs,
      medianTokensPerSec: derived.sessionTelemetry.medianTokensPerSec
    },
    _steps: steps,
    _stepTimings: derived.stepTimings,
    _parseCoverage: parsed?.parseCoverage || null,
    attributionCalls: acc.attributionCalls,
    uncachedAttribution: derived.uncachedAttribution
  };
}

function summarizeParsedSession(meta, parsed, options = {}) {
  const steps = Array.isArray(parsed?.steps) ? parsed.steps : [];
  const sessionId = meta.sessionId || path.basename(meta.filePath || 'session.jsonl', '.jsonl');
  const entrypoint =
    parsed?.claudeDag?.sessionEntrypoint ??
    parsed?.entrypoint ??
    parsed?.sessionEntrypoint ??
    options.entrypoint ??
    null;
  const acc = createSessionAccumulationState();
  for (const step of steps) {
    accumulateSingleStep(acc, step, sessionId, entrypoint, options);
  }
  const derived = computeSessionDerivedMetrics(acc, steps, parsed, options);
  return buildSummarizedSessionRecord(meta, parsed, acc, derived, steps, sessionId, entrypoint);
}

/**
 * Scans audited Claude Code sessions for custom-gateway cache stripping or dropped cache
 * usage counters (`BO-GW-01`) across consecutive `>= 4,096`-token zero-cache turns.
 */
export function detectGatewayCacheDiagnostics({ sessions = [], env = undefined, homeDir = '', cwd = '' } = {}) {
  const customGatewayUrl = resolveCustomGatewayBaseUrl({ cwd, homeDir, env });
  const diagnostics = [];

  for (const s of sessions) {
    if (!s || s.client === 'antigravity') continue;
    const steps = Array.isArray(s._steps) ? s._steps : Array.isArray(s.steps) ? s.steps : [];
    let curStreak = 0;
    let curMissingUsage = false;
    let curCacheRequested = false;
    let bestRun = { streak: 0, missingUsage: false, cacheRequested: false };

    for (const st of steps) {
      if (!st || typeof st !== 'object') continue;
      const inTok = Number(st.freshInputTokens ?? st.inputTokens ?? 0);
      const cwTok = Number(st.cacheCreationTokens ?? 0);
      const crTok = Number(st.cacheReadTokens ?? 0);
      const promptTok = Number(st.totalPromptTokens ?? inTok + cwTok + crTok);
      if (!(promptTok >= 4096)) continue;

      if (crTok === 0 && cwTok === 0) {
        curStreak += 1;
        if (st.hasCacheUsageFields === false) curMissingUsage = true;
        if (st.promptCacheRequested === true) curCacheRequested = true;
        if (curStreak > bestRun.streak) {
          bestRun = {
            streak: curStreak,
            missingUsage: curMissingUsage,
            cacheRequested: curCacheRequested
          };
        }
      } else {
        curStreak = 0;
        curMissingUsage = false;
        curCacheRequested = false;
      }
    }

    if (bestRun.streak >= 3 && (customGatewayUrl || bestRun.cacheRequested)) {
      const subType = bestRun.missingUsage ? 'GATEWAY_USAGE_DROPPED' : 'GATEWAY_CACHE_CONTROL_STRIPPED';
      const targetLabel = customGatewayUrl ? ` (${customGatewayUrl})` : '';
      const message =
        subType === 'GATEWAY_USAGE_DROPPED'
          ? `Session ${s.sessionId} recorded ${bestRun.streak} consecutive turns >= 4,096 tok${targetLabel} with missing cache usage fields (cache_read/cache_creation omitted).`
          : `Session ${s.sessionId} recorded ${bestRun.streak} consecutive turns >= 4,096 tok${targetLabel} with 0 cache_read and 0 cache_creation tokens${bestRun.cacheRequested ? ' despite promptCacheRequested=true' : ''}.`;
      const remediation =
        subType === 'GATEWAY_USAGE_DROPPED'
          ? 'Verify your ANTHROPIC_BASE_URL proxy passes through Anthropic cache usage fields in streaming and non-streaming responses.'
          : 'Ensure your ANTHROPIC_BASE_URL proxy forwards cache_control blocks and Anthropic beta headers without stripping them.';
      diagnostics.push({
        ruleId: 'BO-GW-01',
        subType,
        severity: 'warn',
        sessionId: s.sessionId,
        baseUrl: customGatewayUrl || null,
        consecutiveZeroCacheTurns: bestRun.streak,
        promptCacheRequested: bestRun.cacheRequested,
        message,
        remediation
      });
    }
  }

  return diagnostics;
}

function isGemini4ModelName(model = '', label = '') {
  const s = `${model || ''} ${label || ''}`.toLowerCase();
  return /gemini[-\s]?4\b|gemini-4-|gemini-pro-orchestrator-|orchestrator \(/.test(s);
}

function callTimestampSec(c = {}) {
  if (typeof c.start === 'number' && Number.isFinite(c.start)) return c.start;
  if (c.timestampSec !== undefined && c.timestampSec !== null) {
    const s = Number(c.timestampSec);
    if (Number.isFinite(s)) return s;
  }
  if (c.timestampMs !== undefined && c.timestampMs !== null) {
    const ms = Number(c.timestampMs);
    if (Number.isFinite(ms)) return ms / 1000;
  }
  if (typeof c.createdAt === 'string' && c.createdAt.trim()) {
    const ms = Date.parse(c.createdAt.trim());
    if (Number.isFinite(ms)) return ms / 1000;
  }
  if (typeof c.createdAt === 'number' && Number.isFinite(c.createdAt)) {
    return c.createdAt > 1e12 ? c.createdAt / 1000 : c.createdAt;
  }
  return null;
}

function resolveGeminiGapBand(gapSec) {
  if (gapSec < 15) return '<15s';
  if (gapSec < 40) return '15-40s';
  if (gapSec < 150) return '40-150s';
  if (gapSec < 260) return '150-260s';
  return '>=260s';
}

/**
 * Computes empirical Gemini 4 cache hit rates grouped by inter-turn idle gap bands
 * (`<15s`, `15-40s`, `40-150s`, `150-260s`, `>=260s`).
 */
export function computeGemini4GapHitRates(attributionCalls = []) {
  const bands = {};
  for (const band of GEMINI4_GAP_BANDS) {
    bands[band] = {
      turns: 0,
      hits: 0,
      zeroReadTurns: 0,
      promptTokens: 0,
      cacheReadTokens: 0,
      hitRatePct: null,
      tokenHitRatePct: null
    };
  }

  const byConv = new Map();
  for (let i = 0; i < attributionCalls.length; i += 1) {
    const c = attributionCalls[i];
    if (!c || typeof c !== 'object') continue;
    const conv = String(c.conv || c.sessionId || 'default');
    if (!byConv.has(conv)) byConv.set(conv, []);
    byConv.get(conv).push({ call: c, orderIdx: i, ts: callTimestampSec(c) });
  }

  let totalPairs = 0;
  for (const list of byConv.values()) {
    const allTimed = list.every((item) => item.ts !== null);
    list.sort((a, b) => {
      if (allTimed && a.ts !== b.ts) return a.ts - b.ts;
      return a.orderIdx - b.orderIdx;
    });

    for (let i = 1; i < list.length; i += 1) {
      const prevEntry = list[i - 1];
      const currEntry = list[i];
      const prev = prevEntry.call;
      const curr = currEntry.call;
      if (prevEntry.ts === null || currEntry.ts === null) continue;
      if (!isGemini4ModelName(prev.model, prev.label) || !isGemini4ModelName(curr.model, curr.label)) continue;
      if (
        String(prev.model || '')
          .trim()
          .toLowerCase() !==
        String(curr.model || '')
          .trim()
          .toLowerCase()
      )
        continue;
      if (curr.hadCompactionBefore || curr.isCompactSummary || curr.isCompactionBoundary) continue;

      const gapSec = currEntry.ts - prevEntry.ts;
      if (!(gapSec >= 0)) continue;

      const prevAcct = normalizeCacheTokenAccounting(prev, prev.model || '');
      if (prevAcct.totalPrompt < 4096) continue;

      const currAcct = normalizeCacheTokenAccounting(curr, curr.model || '');
      const bandKey = resolveGeminiGapBand(gapSec);
      const b = bands[bandKey];
      b.turns += 1;
      if (currAcct.cacheRead > 0 && currAcct.cacheRead / prevAcct.totalPrompt >= 0.5) {
        b.hits += 1;
      }
      if (currAcct.cacheRead === 0) {
        b.zeroReadTurns += 1;
      }
      b.promptTokens += currAcct.totalPrompt;
      b.cacheReadTokens += currAcct.cacheRead;
      totalPairs += 1;
    }
  }

  for (const band of GEMINI4_GAP_BANDS) {
    const b = bands[band];
    b.hitRatePct = b.turns > 0 ? Number(((b.hits / b.turns) * 100).toFixed(1)) : null;
    b.tokenHitRatePct = b.promptTokens > 0 ? Number(((b.cacheReadTokens / b.promptTokens) * 100).toFixed(1)) : null;
  }

  return { totalPairs, bands };
}

const SERIAL_READ_TOOL_REGEX =
  /^(?:read|read_file|view_file|view_file_outline|view_code_item|grep|grep_search|glob|find_by_name|list_dir|ls)$/i;

/**
 * Detects O(N^2) serial single-read streaks (`>= minStreak` consecutive assistant turns with
 * exactly 1 read/grep/glob tool call on prefixes `>= minPromptTokens` tokens).
 */
export function detectSerialReadTriangles(sessions = [], options = {}) {
  const minStreak = Math.max(2, Number(options.minStreak ?? 8));
  const minPromptTokens = Math.max(1000, Number(options.minPromptTokens ?? 50_000));
  const findings = [];

  for (const s of Array.isArray(sessions) ? sessions : []) {
    if (!s || typeof s !== 'object') continue;
    const steps = Array.isArray(s._steps) ? s._steps : Array.isArray(s.steps) ? s.steps : [];
    let run = [];

    const flushRun = () => {
      if (run.length >= minStreak) {
        const tools = [];
        const seenTools = new Set();
        let peakPrompt = 0;
        let cacheReadInStreak = 0;
        for (const item of run) {
          if (item.promptTokens > peakPrompt) peakPrompt = item.promptTokens;
          cacheReadInStreak += item.cacheReadTokens;
          if (item.toolName && !seenTools.has(item.toolName)) {
            seenTools.add(item.toolName);
            tools.push(item.toolName);
          }
        }
        findings.push({
          ruleId: 'BO-READ-01',
          severity: 'warn',
          sessionId: s.sessionId || 'unknown',
          sessionTitle: s.sessionTitle || '',
          streakLength: run.length,
          startStepIndex: run[0].stepIndex,
          endStepIndex: run[run.length - 1].stepIndex,
          peakPromptTokens: peakPrompt,
          cacheReadTokensInStreak: cacheReadInStreak,
          tools
        });
      }
      run = [];
    };

    for (let i = 0; i < steps.length; i += 1) {
      const st = steps[i];
      if (!st || typeof st !== 'object') continue;
      if (st.type === 'USER_INPUT' || st.type === 'CHECKPOINT' || st.type === 'user' || st.type === 'system') {
        continue;
      }
      const u = st.tokenUsage || st;
      const inTok = Number(u.freshInputTokens ?? u.inputTokens ?? 0);
      const cwTok = Number(u.cacheCreationTokens ?? 0);
      const crTok = Number(u.cacheReadTokens ?? 0);
      const outTok = Number(u.outputTokens ?? 0);
      const promptTokens = Number(st.totalPromptTokens ?? inTok + cwTok + crTok);
      const toolCalls = Array.isArray(st.toolCalls) ? st.toolCalls : [];
      if (promptTokens === 0 && outTok === 0 && toolCalls.length === 0) continue;

      const singleToolName = toolCalls.length === 1 ? String(toolCalls[0]?.name || '').trim() : '';
      if (singleToolName && SERIAL_READ_TOOL_REGEX.test(singleToolName) && promptTokens >= minPromptTokens) {
        run.push({
          stepIndex: st.stepIndex ?? i,
          promptTokens,
          cacheReadTokens: crTok,
          toolName: singleToolName
        });
      } else {
        flushRun();
      }
    }
    flushRun();
  }

  findings.sort((a, b) => b.cacheReadTokensInStreak - a.cacheReadTokensInStreak || b.streakLength - a.streakLength);

  return {
    ruleId: 'BO-READ-01',
    minStreak,
    minPromptTokens,
    totalStreaks: findings.length,
    affectedSessions: new Set(findings.map((f) => f.sessionId)).size,
    maxStreak: findings.reduce((m, f) => Math.max(m, f.streakLength), 0),
    totalCacheReadTokensInStreaks: findings.reduce((sum, f) => sum + f.cacheReadTokensInStreak, 0),
    guidance:
      'Batch 5-10 reads into one turn, grep for line ranges first, or chunk exploration through short-lived subagents to avoid O(N^2) cache re-reads.',
    findings
  };
}

function discoverAuditSessionCandidates(options, homeDir, clientOpt, includeAg, limit) {
  if (options.sessionPath) {
    const abs = path.resolve(options.sessionPath);
    const isAg = isAntigravityTranscriptFile(abs);
    return [
      {
        filePath: abs,
        sessionId: path.basename(options.sessionPath, '.jsonl'),
        projectSlug: isAg ? 'antigravity' : '',
        client: isAg ? 'antigravity' : 'claude-code',
        mtimeMs: 0
      }
    ];
  }
  const includeClaude = clientOpt !== 'antigravity' && clientOpt !== 'ag';
  const claudeList = includeClaude ? discoverClaudeCodeSessions(homeDir, options) : [];
  const agList = includeAg
    ? discoverAntigravityTranscripts({ homeDir, cwd: options.cwd, allWorkspaces: options.allWorkspaces })
    : [];
  const daysFilter = Number(options.days);
  const cutoffMs =
    Number.isFinite(daysFilter) && daysFilter > 0 ? (options.nowMs ?? Date.now()) - daysFilter * 86_400_000 : null;
  return [...claudeList, ...agList]
    .filter((m) => cutoffMs === null || !m.mtimeMs || m.mtimeMs >= cutoffMs)
    .sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0))
    .slice(0, limit);
}

function buildAntigravityDbMap(options, homeDir, includeAg, limit) {
  let dbPaths = [];
  if (Array.isArray(options.antigravityDbPath)) {
    dbPaths = options.antigravityDbPath.filter(Boolean);
  } else if (typeof options.antigravityDbPath === 'string' && options.antigravityDbPath.trim()) {
    dbPaths = [options.antigravityDbPath.trim()];
  } else if (options.antigravityDbDir || includeAg) {
    dbPaths = discoverAntigravityConversationDbs({
      homeDir,
      conversationDirs: options.antigravityDbDir ? [options.antigravityDbDir] : null,
      maxDbs: options.sessionPath ? 1000 : Math.max(limit, 50)
    });
  }
  const agDbBySessionId = new Map();
  for (const dp of dbPaths) {
    agDbBySessionId.set(path.basename(dp, '.db'), path.resolve(dp));
  }
  return { dbPaths, agDbBySessionId };
}

function loadAndSummarizeCandidateSession(meta, agDbBySessionId, mergedDbPaths, explicitHomeDir, options) {
  const useAg = meta.client === 'antigravity' || isAntigravityTranscriptFile(meta.filePath);
  const notices = [];
  let dbScanned = 0;
  let parsed = useAg
    ? parseAntigravityTranscript(meta.filePath, { sessionId: meta.sessionId })
    : parseTranscriptIncremental(meta.filePath, {
        homeDir: explicitHomeDir,
        tailBytes: options.tailBytes,
        readOnly: Boolean(options.readOnly)
      });
  if (useAg) {
    const resolvedSid = parsed?.sessionId || meta.sessionId;
    const matchedDbPath = agDbBySessionId.get(resolvedSid) || agDbBySessionId.get(meta.sessionId) || null;
    let dbResult = null;
    if (matchedDbPath) {
      mergedDbPaths.add(path.resolve(matchedDbPath));
      dbResult = readAntigravityConversationDbMetrics(matchedDbPath);
      if (dbResult.ok) dbScanned += 1;
    }
    const merged = mergeAntigravitySessionSources({ sessionId: resolvedSid, dbResult, transcriptParsed: parsed });
    parsed = {
      ...parsed,
      steps: merged.steps,
      counterSource: merged.counterSource,
      trajectoryType: merged.trajectoryType,
      mergeNotices: merged.notices
    };
    if (Array.isArray(merged.notices) && merged.notices.length > 0) notices.push(...merged.notices);
  }
  return { summarized: summarizeParsedSession(meta, parsed, options), notices, dbScanned };
}

function aggregateAuditTotals(sessions) {
  const totals = sessions.reduce(
    (acc, s) => {
      acc.sessions += 1;
      acc.turns += s.turns;
      acc.inputTokens += s.inputTokens;
      acc.cacheWriteTokens += s.cacheWriteTokens;
      acc.cacheReadTokens += s.cacheReadTokens;
      acc.outputTokens += s.outputTokens;
      acc.thinkingTokens += s.thinkingTokens;
      acc.thinkingTokensEstimated = Boolean(acc.thinkingTokensEstimated || s.thinkingTokensEstimated);
      acc.totalTokens += s.totalTokens;
      acc.estimatedCostUsd = Number((acc.estimatedCostUsd + s.estimatedCostUsd).toFixed(4));
      acc.cacheReadCostUsd = Number((acc.cacheReadCostUsd + (s.cacheReadCostUsd || 0)).toFixed(4));
      acc.thinkingCostUsd = Number((acc.thinkingCostUsd + (s.thinkingCostUsd || 0)).toFixed(4));
      acc.peakPromptTokens = Math.max(acc.peakPromptTokens, Number(s.peakPromptTokens || 0));
      acc.totalCompactionCycles += Number(s.compactionCycles || 0);
      if (Number(s.compactionCycles || 0) >= 3) acc.highCompactionSessions += 1;
      acc.cliffTurns += s.cliffTurns;
      acc.rewindBranches += s.rewindBranches;
      acc.rewindAbandonedTokens += Number(s.rewindAbandonedTokens || 0);
      return acc;
    },
    {
      sessions: 0,
      turns: 0,
      inputTokens: 0,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      thinkingTokensEstimated: false,
      totalTokens: 0,
      cacheHitPct: 0,
      estimatedCostUsd: 0,
      cacheReadCostUsd: 0,
      cacheReadShareOfCostPct: 0,
      thinkingCostUsd: 0,
      thinkingCostSharePct: 0,
      peakPromptTokens: 0,
      totalCompactionCycles: 0,
      highCompactionSessions: 0,
      cliffTurns: 0,
      rewindBranches: 0,
      rewindAbandonedTokens: 0
    }
  );
  totals.thinkingCostSharePct =
    totals.estimatedCostUsd > 0 ? Number(((totals.thinkingCostUsd / totals.estimatedCostUsd) * 100).toFixed(1)) : 0;
  totals.cacheReadShareOfCostPct =
    totals.estimatedCostUsd > 0 ? Number(((totals.cacheReadCostUsd / totals.estimatedCostUsd) * 100).toFixed(1)) : 0;
  const denom = totals.inputTokens + totals.cacheWriteTokens + totals.cacheReadTokens;
  totals.cacheHitPct = denom > 0 ? Math.round((totals.cacheReadTokens / denom) * 100) : 0;
  return totals;
}

function collectAuditTelemetryMetrics({
  options,
  homeDir,
  dbPaths,
  mergedDbPaths,
  limit,
  sessions,
  antigravityDbsScanned
}) {
  const otelFiles =
    options.otelPath || !options.sessionPath
      ? discoverLocalOtelFiles({ homeDir, otelPath: options.otelPath || null })
      : [];
  const otelSpans = [];
  for (const otelFile of otelFiles) {
    otelSpans.push(...parseOtelGenAiSpans(otelFile).spans);
  }
  const antigravityDbSteps = [];
  const unmergedLimit = Math.min(limit, 50);
  let unmergedScanned = 0;
  let totalDbsScanned = antigravityDbsScanned;
  for (const dbPath of dbPaths) {
    const resolvedDb = path.resolve(dbPath);
    if (mergedDbPaths.has(resolvedDb)) continue;
    if (options.sessionPath && !options.antigravityDbPath && !options.antigravityDbDir) continue;
    if (unmergedScanned >= unmergedLimit) break;
    unmergedScanned += 1;
    const dbRes = readAntigravityConversationDbMetrics(resolvedDb);
    if (dbRes.ok) {
      totalDbsScanned += 1;
      antigravityDbSteps.push(...dbRes.steps);
    }
  }
  return aggregateTelemetryMetrics({
    stepTimings: sessions.flatMap((s) => s._stepTimings || []),
    otelSpans,
    antigravityDbSteps,
    otelFilesScanned: otelFiles.length,
    antigravityDbsScanned: totalDbsScanned
  });
}

function buildCompactionAndCacheSummaries(sessions, totals, valuation) {
  const COMPACTION_WARN_THRESHOLD = 3;
  const flaggedSessions = sessions
    .filter((s) => Number(s.compactionCycles || 0) >= COMPACTION_WARN_THRESHOLD)
    .sort((a, b) => b.compactionCycles - a.compactionCycles || b.peakPromptTokens - a.peakPromptTokens)
    .map((s) => ({
      sessionId: s.sessionId,
      sessionTitle: s.sessionTitle || '',
      compactionCycles: s.compactionCycles,
      compactionCyclesSource: s.compactionCyclesSource,
      peakPromptTokens: s.peakPromptTokens
    }));
  const compactionAudit = {
    ruleId: 'BO-CMP-02',
    warnThreshold: COMPACTION_WARN_THRESHOLD,
    totalCycles: totals.totalCompactionCycles,
    maxCyclesInSession: sessions.reduce((m, s) => Math.max(m, Number(s.compactionCycles || 0)), 0),
    peakPromptTokens: totals.peakPromptTokens,
    flaggedSessions,
    guidance: 'Split long tasks or start a fresh tab once a session hits >= 3 compaction cycles.'
  };
  const worstSessions = sessions
    .filter((s) => Number(s.cacheReadCostUsd || 0) > 0)
    .sort((a, b) => b.cacheReadCostUsd - a.cacheReadCostUsd || b.cacheReadTokens - a.cacheReadTokens)
    .slice(0, 3)
    .map((s) => ({
      sessionId: s.sessionId,
      sessionTitle: s.sessionTitle || '',
      cacheReadTokens: s.cacheReadTokens,
      cacheReadCostUsd: s.cacheReadCostUsd,
      cacheReadShareOfCostPct: s.cacheReadShareOfCostPct
    }));
  const cacheReadSummary = {
    cacheReadCostUsd: totals.cacheReadCostUsd,
    cacheReadShareOfCostPct: totals.cacheReadShareOfCostPct,
    valuationCachedReadUsd: valuation.inputCachedReadUsd,
    cachedShareOfInputSpendPct: valuation.cachedShareOfInputSpendPct,
    worstSessions
  };
  const allSpawnWrites = sessions.flatMap((s) => (Array.isArray(s._subagentSpawnWrites) ? s._subagentSpawnWrites : []));
  const sortedSpawnWrites = [...allSpawnWrites].sort((a, b) => a - b);
  const pickPct = (arr, q) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(q * (arr.length - 1) + 0.5))] : 0);
  const spawnWriteTotal = allSpawnWrites.reduce((a, b) => a + b, 0);
  const subagentSpawnCache = {
    spawns: allSpawnWrites.length,
    cacheWriteTokens: spawnWriteTotal,
    cacheReadTokens: sessions.reduce((a, s) => a + Number(s.subagentSpawnCacheReadTokens || 0), 0),
    medianWriteTokens: pickPct(sortedSpawnWrites, 0.5),
    p90WriteTokens: pickPct(sortedSpawnWrites, 0.9),
    shareOfAllCacheWritesPct:
      totals.cacheWriteTokens > 0 ? Number(((spawnWriteTotal / totals.cacheWriteTokens) * 100).toFixed(1)) : 0,
    reference: 'https://github.com/anthropics/claude-code/issues/108628'
  };
  return { compactionAudit, cacheReadSummary, subagentSpawnCache };
}

function buildRoundTripSummary(sessions, totals) {
  const totalApiCalls = sessions.reduce((a, s) => a + Number(s.apiCalls || 0), 0);
  const totalToolCalls = sessions.reduce((a, s) => a + Number(s.toolCalls || 0), 0);
  const totalEditedFiles = sessions.reduce((a, s) => a + Number(s.editedFilesCount || 0), 0);
  const totalIntermediateNoToolTurns = sessions.reduce((a, s) => a + Number(s.intermediateNoToolTurns || 0), 0);
  const totalPromptTokensAcrossCalls = sessions.reduce((a, s) => a + Number(s._sumPromptTokens || 0), 0);
  const toRoundTripEntry = (s) => ({
    sessionId: s.sessionId,
    sessionTitle: s.sessionTitle || '',
    apiCalls: s.apiCalls,
    toolCalls: s.toolCalls,
    editedFilesCount: s.editedFilesCount,
    callsPerEditedFile: s.callsPerEditedFile,
    callsPerEditedFileLabel: s.callsPerEditedFileLabel,
    intermediateNoToolTurns: s.intermediateNoToolTurns,
    intermediateNoToolSharePct: s.intermediateNoToolSharePct,
    avgPromptTokensPerCall: s.avgPromptTokensPerCall,
    estimatedCostPerCallUsd: s.estimatedCostPerCallUsd,
    estimatedCostUsd: s.estimatedCostUsd
  });
  const worstEditedSessions = sessions
    .filter((s) => Number(s.editedFilesCount || 0) > 0 && Number(s.apiCalls || 0) > 0)
    .sort(
      (a, b) =>
        Number(b.callsPerEditedFile || 0) - Number(a.callsPerEditedFile || 0) ||
        Number(b.estimatedCostUsd || 0) - Number(a.estimatedCostUsd || 0)
    )
    .slice(0, 3)
    .map(toRoundTripEntry);
  const worstReadOnlySessions = sessions
    .filter((s) => Number(s.editedFilesCount || 0) === 0 && Number(s.apiCalls || 0) > 0)
    .sort(
      (a, b) =>
        Number(b.estimatedCostUsd || 0) - Number(a.estimatedCostUsd || 0) ||
        Number(b.apiCalls || 0) - Number(a.apiCalls || 0)
    )
    .slice(0, 3)
    .map(toRoundTripEntry);
  return {
    apiCalls: totalApiCalls,
    toolCalls: totalToolCalls,
    editedFiles: totalEditedFiles,
    callsPerEditedFile: totalEditedFiles > 0 ? Number((totalApiCalls / totalEditedFiles).toFixed(1)) : null,
    callsPerEditedFileLabel:
      totalEditedFiles > 0 ? `${Number((totalApiCalls / totalEditedFiles).toFixed(1))}` : 'n/a (no edits)',
    intermediateNoToolTurns: totalIntermediateNoToolTurns,
    intermediateNoToolSharePct:
      totalApiCalls > 0 ? Number(((totalIntermediateNoToolTurns / totalApiCalls) * 100).toFixed(1)) : 0,
    avgPromptTokensPerCall: totalApiCalls > 0 ? Math.round(totalPromptTokensAcrossCalls / totalApiCalls) : 0,
    estimatedCostPerCallUsd: totalApiCalls > 0 ? Number((totals.estimatedCostUsd / totalApiCalls).toFixed(4)) : 0,
    worstEditedSessions,
    worstReadOnlySessions,
    note: 'Edited file counts reflect edit/write tool calls; edits made via Bash may be undercounted.'
  };
}

function collectAuditGuardrailPressure(sessions, options, explicitHomeDir) {
  const inScopeSessionIds = new Set(sessions.map((s) => String(s.sessionId || '')).filter(Boolean));
  const sessionToolCallsBySession = new Map();
  const workspaceSet = new Set();
  if (options.cwd) workspaceSet.add(path.resolve(String(options.cwd)));
  for (const s of sessions) {
    if (s.sessionId) sessionToolCallsBySession.set(s.sessionId, s._toolCallSeq || []);
    if (s._workspacePath) workspaceSet.add(path.resolve(s._workspacePath));
  }
  let fireEntries = [];
  if (options.fireLogPath) {
    fireEntries = readFireLogEntries(options.cwd || process.cwd(), {
      homeDir: explicitHomeDir,
      fireLogPath: options.fireLogPath,
      sessionIds: inScopeSessionIds
    });
  } else if (workspaceSet.size > 0 && inScopeSessionIds.size > 0) {
    const seenFires = new Set();
    for (const ws of workspaceSet) {
      for (const e of readFireLogEntries(ws, { homeDir: explicitHomeDir, sessionIds: inScopeSessionIds })) {
        const key = `${e.ts}|${e.sessionId}|${e.ruleId}|${e.action}|${e.target}`;
        if (seenFires.has(key)) continue;
        seenFires.add(key);
        fireEntries.push(e);
      }
    }
  }
  return summarizeGuardrailPressure({ fireEntries, sessionToolCallsBySession });
}

function computeAuditAttributionAndQuirks(
  sessions,
  totals,
  allAttributionCalls,
  allNotices,
  options,
  explicitHomeDir,
  homeDir
) {
  const valuation = valuateBatch(allAttributionCalls, {
    nowMs: options.nowMs ?? Date.now(),
    days: options.days ?? 7,
    cwd: options.cwd ?? null,
    homeDir: explicitHomeDir ?? null
  });
  const sdkCliSessions = sessions.filter((s) => s.entrypoint === 'sdk-cli').length;
  totals.normalizedQuotaBurnUnits = valuation.totalNormalizedQuotaBurnUnits;
  totals.effectiveQuotaMultiplier = valuation.effectiveQuotaMultiplier;
  totals.sdkCliSessions = sdkCliSessions;
  totals.sdkCliHeuristicApplied = Boolean(valuation.quotaBurnSummary?.sdkCliHeuristicApplied || sdkCliSessions > 0);
  const uncachedAttribution = attributeUncachedTokens(allAttributionCalls, {
    claudeCodeVersion: options.claudeCodeVersion || null,
    disableExperimentalBetas: Boolean(options.disableExperimentalBetas),
    env: options.env || null
  });
  if (Array.isArray(uncachedAttribution.notices) && uncachedAttribution.notices.length > 0) {
    allNotices.push(...uncachedAttribution.notices);
  }
  const harnessQuirks = detectHarnessQuirks({
    sessions: sessions.map((s) => ({ ...s, steps: s._steps || [] })),
    uncachedAttribution,
    antigravityVersion: options.antigravityVersion || null,
    env: options.env || null,
    hookPayloads: options.hookPayloads || null,
    geminiMdBytes: options.geminiMdBytes ?? null,
    geminiMdTokens: options.geminiMdTokens ?? null
  });
  const gatewayDiagnostics = detectGatewayCacheDiagnostics({
    sessions,
    env: options.env,
    homeDir,
    cwd: options.cwd || ''
  });
  return { valuation, uncachedAttribution, harnessQuirks, gatewayDiagnostics };
}

function applyParseCoverageAndOtelCost({ sessions, telemetry, totals, allNotices, options, explicitHomeDir }) {
  const parseCoverage = mergeParseCoverage(sessions.map((s) => s._parseCoverage).filter(Boolean));
  if (parseCoverage.unreliableCost) {
    const clientSummary =
      Object.entries(parseCoverage.byClient || {})
        .map(([c, info]) => `${c}${info.clientVersion ? ` v${info.clientVersion}` : ''}`)
        .join(', ') || 'transcript';
    allNotices.push({
      code: 'PARSE_COVERAGE_LOW',
      message: `${parseCoverage.unrecognizedPct}% of transcript lines not recognised (${clientSummary}); cost figures marked unreliable.`
    });
  }
  totals.costSource = 'transcript';
  const otel = telemetry?.otel;
  const otelTokSum =
    Number(otel?.inputTokens || 0) +
    Number(otel?.outputTokens || 0) +
    Number(otel?.cacheReadTokens || 0) +
    Number(otel?.cacheCreationTokens || 0);
  if (otel && otel.spanCount > 0 && (Number(otel.costUsd || 0) > 0 || otelTokSum > 0)) {
    let otelCostUsd = Number(otel.costUsd || 0);
    if (!(otelCostUsd > 0)) {
      const otelModel = otel.models?.[0] || sessions[0]?.modelId || 'claude-sonnet-5-5';
      const val = valuateCall({
        model: otelModel,
        uncachedTokens: Number(otel.inputTokens || 0),
        cachedTokens: Number(otel.cacheReadTokens || 0),
        cacheCreationTokens: Number(otel.cacheCreationTokens || 0),
        outputTokens: Number(otel.outputTokens || 0),
        cwd: options.cwd ?? null,
        homeDir: explicitHomeDir ?? null
      });
      otelCostUsd = Number(val.totalEstimatedUsd || 0);
    }
    if (otelCostUsd > 0) {
      totals.transcriptEstimatedCostUsd = totals.estimatedCostUsd;
      totals.estimatedCostUsd = Number(otelCostUsd.toFixed(4));
      totals.costSource = 'otel';
    }
  }
  return parseCoverage;
}

/**
 * Audits local Claude Code and/or Google Antigravity JSONL transcripts (or a single `--session <path>` file).
 */
export function auditClaudeSessions(options = {}) {
  const explicitHomeDir = typeof options.homeDir === 'string' && options.homeDir.trim() ? options.homeDir.trim() : null;
  const homeDir = explicitHomeDir || getHomeDir();
  const limit = Math.max(1, Number(options.limit ?? 20));
  const clientOpt = String(options.client || 'auto')
    .trim()
    .toLowerCase();
  const includeAg = clientOpt === 'antigravity' || clientOpt === 'ag' || clientOpt === 'both' || clientOpt === 'auto';
  const candidates = discoverAuditSessionCandidates(options, homeDir, clientOpt, includeAg, limit);
  const { dbPaths, agDbBySessionId } = buildAntigravityDbMap(options, homeDir, includeAg, limit);

  const sessions = [];
  const mergedDbPaths = new Set();
  const counterSources = { sqlite_db: 0, transcript_jsonl: 0, transcript_fallback: 0 };
  const allNotices = [];
  let antigravityDbsScanned = 0;

  for (const meta of candidates) {
    const res = loadAndSummarizeCandidateSession(meta, agDbBySessionId, mergedDbPaths, explicitHomeDir, options);
    antigravityDbsScanned += res.dbScanned;
    allNotices.push(...res.notices);
    if (res.summarized.counterSource in counterSources) counterSources[res.summarized.counterSource] += 1;
    sessions.push(res.summarized);
  }

  const totals = aggregateAuditTotals(sessions);
  const ledger = getSavedQuotaReceiptSummary({ homeDir: explicitHomeDir });
  const allAttributionCalls = sessions.flatMap((s) => s.attributionCalls || []);
  const { valuation, uncachedAttribution, harnessQuirks, gatewayDiagnostics } = computeAuditAttributionAndQuirks(
    sessions,
    totals,
    allAttributionCalls,
    allNotices,
    options,
    explicitHomeDir,
    homeDir
  );
  const gemini4GapHitRates = computeGemini4GapHitRates(allAttributionCalls);
  const telemetry = collectAuditTelemetryMetrics({
    options,
    homeDir,
    dbPaths,
    mergedDbPaths,
    limit,
    sessions,
    antigravityDbsScanned
  });
  const parseCoverage = applyParseCoverageAndOtelCost({
    sessions,
    telemetry,
    totals,
    allNotices,
    options,
    explicitHomeDir
  });
  const serialReadTriangles = detectSerialReadTriangles(sessions, options);
  const { compactionAudit, cacheReadSummary, subagentSpawnCache } = buildCompactionAndCacheSummaries(
    sessions,
    totals,
    valuation
  );
  const roundTripSummary = buildRoundTripSummary(sessions, totals);
  const guardrailPressure = collectAuditGuardrailPressure(sessions, options, explicitHomeDir);
  const cleanSessions = sessions.map(
    ({
      attributionCalls: _calls,
      _stepTimings: _timings,
      _parseCoverage: _cov,
      _steps: _rawSteps,
      _subagentSpawnWrites: _spawnWrites,
      _sumPromptTokens: _sumPrompt,
      _workspacePath: _wsPath,
      _toolCallSeq: _tcSeq,
      ...rest
    }) => rest
  );

  const pricingMeta = getCatalogMetadata({ nowMs: options.nowMs });
  const antigravityCostExperimental = sessions.some((s) => s.client === 'antigravity');
  if (pricingMeta.stale) {
    allNotices.push({
      code: 'STALE_PRICE_CATALOG',
      message: `Price catalog is ${pricingMeta.ageDays} days old (prices as of ${pricingMeta.catalogDate}); dollar estimates may be stale.`
    });
  }

  return {
    ok: true,
    pricingMeta,
    antigravityCostExperimental,
    parseCoverage,
    totals,
    counterSources,
    notices: allNotices,
    harnessQuirks,
    gatewayDiagnostics,
    serialReadTriangles,
    compactionAudit,
    cacheReadSummary,
    subagentSpawnCache,
    roundTripSummary,
    guardrailPressure,
    truncationLoops: uncachedAttribution.truncationLoops,
    gemini4GapHitRates,
    telemetry,
    valuation,
    uncachedAttribution,
    ledger: {
      avoidedWriteUSD: ledger.burnoffAvoidedWriteUSD,
      avoidedWriteTokens: ledger.burnoffAvoidedWriteTokens,
      platformCacheUSD: ledger.platformCacheDiscountUSD
    },
    sessions: cleanSessions
  };
}

export { formatAuditReport };

export default {
  detectGatewayCacheDiagnostics,
  detectSerialReadTriangles,
  computeGemini4GapHitRates,
  auditClaudeSessions,
  formatAuditReport
};
