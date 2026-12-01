/**
 * @file src/cli/audit.mjs
 * Claude Code JSONL transcript auditor (`burnoff audit`).
 * Discovers `~/.claude/projects/*.jsonl`, parses via `parseTranscriptIncremental()`,
 * and calculates per-session & aggregate token/USD spend and pricing-cliff hits.
 */

import path from 'node:path';
import { getHomeDir } from '../config/paths.mjs';
import {
  discoverClaudeCodeSessions,
  parseTranscriptIncremental
} from '../storage/jsonl-parser.mjs';
import {
  discoverAntigravityTranscripts,
  isAntigravityTranscriptFile,
  parseAntigravityTranscript
} from '../storage/antigravity-parser.mjs';
import { getSavedQuotaReceiptSummary } from '../storage/ledger.mjs';
import { readFireLogEntries, summarizeGuardrailPressure } from '../storage/fire-log.mjs';
import { attributeUncachedTokens, normalizeCacheTokenAccounting } from '../config/uncached-attribution.mjs';
import { detectHarnessQuirks } from '../config/harness-quirks.mjs';
import { valuateCall, valuateBatch } from '../config/pricing.mjs';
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

const AUDIT_EDIT_TOOL_RE =
  /^(?:Edit|Write|MultiEdit|NotebookEdit|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content)$/i;

function summarizeParsedSession(meta, parsed, options = {}) {
  const steps = Array.isArray(parsed?.steps) ? parsed.steps : [];
  let inputTokens = 0;
  let cacheWriteTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let thinkingTokensEstimated = false;
  let billedOutputTokens = 0;
  let estimatedCostUsd = 0;
  let cacheReadCostUsd = 0;
  let thinkingCostUsd = 0;
  let cliffTurns = 0;
  let unknownModelTurns = 0;
  let peakPromptTokens = 0;
  let explicitCompactionCycles = 0;
  let heuristicCompactionCycles = 0;
  let prevPromptTokens = 0;
  let prevModelForShrink = null;
  let prevWasSidechain = false;
  const subagentSpawnWrites = [];
  let subagentSpawnReadTokens = 0;
  let apiCalls = 0;
  let toolCallsCount = 0;
  let sumPromptTokens = 0;
  const editedFilesSet = new Set();
  let lastModel = 'claude-sonnet-5-5';
  const sessionId = meta.sessionId || path.basename(meta.filePath || 'session.jsonl', '.jsonl');
  const entrypoint =
    parsed?.claudeDag?.sessionEntrypoint ||
    parsed?.entrypoint ||
    parsed?.sessionEntrypoint ||
    options.entrypoint ||
    null;
  const attributionCalls = [];

  for (const step of steps) {
    const u = step?.tokenUsage || step || {};
    const inTok = Number(u.freshInputTokens ?? u.inputTokens ?? 0);
    const w5m = Number(u.cacheCreationEphemeral5mInputTokens ?? 0);
    const w1h = Number(u.cacheCreationEphemeral1hInputTokens ?? 0);
    const cwTok = Number(u.cacheCreationTokens ?? w5m + w1h ?? 0);
    const crTok = Number(u.cacheReadTokens ?? 0);
    const outTok = Number(u.outputTokens ?? 0);
    const thinkTok = Number(u.thinkingTokens ?? 0);
    if (inTok + cwTok + crTok + outTok + thinkTok === 0) continue;

    apiCalls += 1;
    const stepToolCalls = Array.isArray(step.toolCalls) ? step.toolCalls : [];
    const stepToolCount = Number(
      step.toolCallsInTurn ?? step.toolUseCount ?? stepToolCalls.length
    );
    toolCallsCount += stepToolCount;
    for (const tc of stepToolCalls) {
      if (!tc || !AUDIT_EDIT_TOOL_RE.test(String(tc.name || ''))) continue;
      const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
      const rawFile = args.file_path ?? args.notebook_path ?? args.path ?? args.TargetFile ?? args.filePath ?? '';
      const normFile = String(rawFile).trim().replace(/\\/g, '/');
      if (normFile) editedFilesSet.add(normFile);
    }

    if (step.model) lastModel = step.model;
    const effectiveModel = step.model || lastModel;
    const stepPromptTokens = inTok + cwTok + crTok;
    sumPromptTokens += stepPromptTokens;
    if (stepPromptTokens > peakPromptTokens) {
      peakPromptTokens = stepPromptTokens;
    }
    if (Boolean(step.hadCompactionBefore || step.isCompactSummary || step.isCompactionBoundary)) {
      explicitCompactionCycles += 1;
    }
    if (
      prevPromptTokens >= 50_000 &&
      stepPromptTokens <= prevPromptTokens * 0.80 &&
      prevPromptTokens - stepPromptTokens >= 20_000 &&
      prevModelForShrink === effectiveModel
    ) {
      heuristicCompactionCycles += 1;
    }
    prevPromptTokens = stepPromptTokens;
    prevModelForShrink = effectiveModel;
    // A subagent's first request: a sidechain step that does not follow another sidechain step
    // (covers both inline sidechains and per-subagent transcript files).
    const isSidechainStep = Boolean(step.isSidechain);
    if (isSidechainStep && !prevWasSidechain && (cwTok > 0 || crTok > 0 || inTok > 0)) {
      subagentSpawnWrites.push(cwTok);
      subagentSpawnReadTokens += crTok;
    }
    prevWasSidechain = isSidechainStep;
    attributionCalls.push({
      conv: sessionId,
      idx: step.stepIndex ?? attributionCalls.length,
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
      toolCallsInTurn: Number(
        step.toolCallsInTurn ??
          step.toolUseCount ??
          (Array.isArray(step.toolCalls) ? step.toolCalls.length : 0)
      ),
      contentBlocksSinceBreakpoint: Number(
        step.contentBlocksSinceBreakpoint ?? step.contentBlockCount ?? 0
      ),
      appendedPositionsSincePrevCall: Number(step.appendedPositionsSincePrevCall ?? 0),
      cacheTtlTier: step.cacheTtlTier || (w1h > 0 ? '1h' : '5m'),
      speed: step.speed || null,
      serviceTier: step.serviceTier || null,
      stopReason: step.stopReason || null,
      requestedModel: step.requestedModel || null,
      promptCacheRequested:
        typeof step.promptCacheRequested === 'boolean' ? step.promptCacheRequested : null,
      fallbackCredit: typeof step.fallbackCredit === 'boolean' ? step.fallbackCredit : null,
      hasCacheUsageFields:
        typeof step.hasCacheUsageFields === 'boolean' ? step.hasCacheUsageFields : null
    });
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

    inputTokens += inTok;
    cacheWriteTokens += cwTok;
    cacheReadTokens += crTok;
    outputTokens += outTok;
    thinkingTokens += thinkTok;
    if (step.thinkingTokensEstimated) thinkingTokensEstimated = true;
    billedOutputTokens += Number(val?.outputTokens ?? outTok);

    if (val.card?.unmappedModel) {
      unknownModelTurns += 1;
    } else {
      estimatedCostUsd += Number(val.totalEstimatedUsd || 0);
      cacheReadCostUsd += Number(val.inputCachedReadUsd || 0);
      if (thinkTok > 0 && Number.isFinite(val.card?.outputPer1M)) {
        thinkingCostUsd += (thinkTok / 1_000_000) * val.card.outputPer1M;
      }
      if (val.card?.cliffTriggered) cliffTurns += 1;
    }
  }

  const totalTokens = inputTokens + cacheWriteTokens + cacheReadTokens + billedOutputTokens;
  const cacheDenom = inputTokens + cacheWriteTokens + cacheReadTokens;
  const cacheHitPct = cacheDenom > 0 ? Math.round((cacheReadTokens / cacheDenom) * 100) : 0;
  const cacheReadShareOfCostPct =
    estimatedCostUsd > 0 ? Number(((cacheReadCostUsd / estimatedCostUsd) * 100).toFixed(1)) : 0;

  // Count text-only assistant turns between tool calls (excluding final answers to user prompts).
  let intermediateNoToolTurns = 0;
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!step) continue;
    const u = step?.tokenUsage || step || {};
    const stepTokSum =
      Number(u.freshInputTokens ?? u.inputTokens ?? 0) +
      Number(u.cacheCreationTokens ?? 0) +
      Number(u.cacheReadTokens ?? 0) +
      Number(u.outputTokens ?? 0) +
      Number(u.thinkingTokens ?? 0);
    if (stepTokSum === 0) continue;
    const isModelStep = step.source ? step.source === 'MODEL' : true;
    const stepToolCount = Number(
      step.toolCallsInTurn ??
        step.toolUseCount ??
        (Array.isArray(step.toolCalls) ? step.toolCalls.length : 0)
    );
    if (!isModelStep || stepToolCount > 0) continue;

    const sidechainFlag = Boolean(step.isSidechain);
    let nextSameThread = null;
    for (let j = i + 1; j < steps.length; j += 1) {
      const candidate = steps[j];
      if (!candidate) continue;
      if (candidate.source === 'SYSTEM' || candidate.type === 'CHECKPOINT') continue;
      if (Boolean(candidate.isSidechain) !== sidechainFlag) continue;
      nextSameThread = candidate;
      break;
    }
    if (nextSameThread && nextSameThread.source !== 'USER_EXPLICIT') {
      intermediateNoToolTurns += 1;
    }
  }

  const editedFilesCount = editedFilesSet.size;
  const avgPromptTokensPerCall = apiCalls > 0 ? Math.round(sumPromptTokens / apiCalls) : 0;
  const estimatedCostPerCallUsd =
    apiCalls > 0 ? Number((estimatedCostUsd / apiCalls).toFixed(4)) : 0;
  const callsPerEditedFile =
    editedFilesCount > 0 ? Number((apiCalls / editedFilesCount).toFixed(1)) : null;
  const intermediateNoToolSharePct =
    apiCalls > 0 ? Number(((intermediateNoToolTurns / apiCalls) * 100).toFixed(1)) : 0;
  const compactionCycles = explicitCompactionCycles > 0 ? explicitCompactionCycles : heuristicCompactionCycles;
  const compactionCyclesSource =
    explicitCompactionCycles > 0 ? 'explicit' : (heuristicCompactionCycles > 0 ? 'heuristic_shrink' : 'none');

  const uncachedAttribution = attributeUncachedTokens(attributionCalls, {
    claudeCodeVersion: options.claudeCodeVersion || null
  });
  const stepTimings = steps.map(extractStepTimingMetrics);
  const sessionTelemetry = aggregateTelemetryMetrics({ stepTimings });

  const rawRewindBranches = Array.isArray(parsed?.claudeDag?.rewindBranches)
    ? parsed.claudeDag.rewindBranches
    : [];
  const rewindAbandonedTokens = rawRewindBranches.reduce(
    (sum, br) => sum + Math.max(0, Number(br?.abandonedTokens ?? br?.droppedTokens ?? 0)),
    0
  );

  return {
    sessionId,
    client: meta.client || parsed?.client || 'claude-code',
    counterSource: parsed?.counterSource || 'transcript_jsonl',
    trajectoryType: parsed?.trajectoryType ?? null,
    notices: Array.isArray(parsed?.mergeNotices) ? parsed.mergeNotices : [],
    fileName: path.basename(meta.filePath || ''),
    projectSlug: meta.projectSlug || '',
    sessionTitle: parsed?.sessionTitle || '',
    modelId: lastModel,
    turns: steps.length,
    inputTokens,
    cacheWriteTokens,
    cacheReadTokens,
    outputTokens,
    thinkingTokens,
    thinkingTokensEstimated,
    totalTokens,
    cacheHitPct,
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(4)),
    cacheReadCostUsd: Number(cacheReadCostUsd.toFixed(4)),
    cacheReadShareOfCostPct,
    thinkingCostUsd: Number(thinkingCostUsd.toFixed(4)),
    peakPromptTokens,
    compactionCycles,
    compactionCyclesSource,
    cliffTurns,
    unknownModelTurns,
    rewindBranches: rawRewindBranches.length,
    rewindAbandonedTokens,
    subagentSpawns: subagentSpawnWrites.length,
    subagentSpawnCacheWriteTokens: subagentSpawnWrites.reduce((a, b) => a + b, 0),
    subagentSpawnCacheReadTokens: subagentSpawnReadTokens,
    _subagentSpawnWrites: subagentSpawnWrites,
    apiCalls,
    toolCalls: toolCallsCount,
    editedFilesCount,
    callsPerEditedFile,
    callsPerEditedFileLabel: callsPerEditedFile === null ? 'n/a (no edits)' : `${callsPerEditedFile}`,
    intermediateNoToolTurns,
    intermediateNoToolSharePct,
    avgPromptTokensPerCall,
    estimatedCostPerCallUsd,
    _sumPromptTokens: sumPromptTokens,
    _workspacePath: String(parsed?.workspacePath || meta?.workspacePath || '').trim(),
    _toolCallSeq: steps.flatMap((step) => {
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
    }),
    entrypoint,
    mtimeMs: meta.mtimeMs || 0,
    telemetry: {
      ttftSampleCount: sessionTelemetry.ttftSampleCount,
      tpsSampleCount: sessionTelemetry.tpsSampleCount,
      medianTtftMs: sessionTelemetry.medianTtftMs,
      medianTokensPerSec: sessionTelemetry.medianTokensPerSec
    },
    _steps: steps,
    _stepTimings: stepTimings,
    attributionCalls,
    uncachedAttribution
  };
}

/**
 * Scans audited Claude Code sessions for custom-gateway cache stripping or dropped cache
 * usage counters (`BO-GW-01`) across consecutive `>= 4,096`-token zero-cache turns.
 */
export function detectGatewayCacheDiagnostics({
  sessions = [],
  env = undefined,
  homeDir = '',
  cwd = ''
} = {}) {
  const customGatewayUrl = resolveCustomGatewayBaseUrl({ cwd, homeDir, env });
  const diagnostics = [];

  for (const s of sessions) {
    if (!s || s.client === 'antigravity') continue;
    const steps = Array.isArray(s._steps) ? s._steps : (Array.isArray(s.steps) ? s.steps : []);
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
      const subType = bestRun.missingUsage
        ? 'GATEWAY_USAGE_DROPPED'
        : 'GATEWAY_CACHE_CONTROL_STRIPPED';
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

const GEMINI4_GAP_BANDS = ['<15s', '15-40s', '40-150s', '150-260s', '>=260s'];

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
      if (String(prev.model || '').trim().toLowerCase() !== String(curr.model || '').trim().toLowerCase()) continue;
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
    b.tokenHitRatePct =
      b.promptTokens > 0 ? Number(((b.cacheReadTokens / b.promptTokens) * 100).toFixed(1)) : null;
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
    const steps = Array.isArray(s._steps) ? s._steps : (Array.isArray(s.steps) ? s.steps : []);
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

  findings.sort(
    (a, b) =>
      b.cacheReadTokensInStreak - a.cacheReadTokensInStreak ||
      b.streakLength - a.streakLength
  );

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

/**
 * Audits local Claude Code and/or Google Antigravity JSONL transcripts (or a single `--session <path>` file).
 */
export function auditClaudeSessions(options = {}) {
  const explicitHomeDir = typeof options.homeDir === 'string' && options.homeDir.trim()
    ? options.homeDir.trim()
    : null;
  const homeDir = explicitHomeDir || getHomeDir();
  const limit = Math.max(1, Number(options.limit ?? 20));
  const clientOpt = String(options.client || 'auto').trim().toLowerCase();
  const includeAg =
    clientOpt === 'antigravity' || clientOpt === 'ag' || clientOpt === 'both' || clientOpt === 'auto';
  let candidates;
  if (options.sessionPath) {
    const abs = path.resolve(options.sessionPath);
    const isAg = isAntigravityTranscriptFile(abs);
    candidates = [
      {
        filePath: abs,
        sessionId: path.basename(options.sessionPath, '.jsonl'),
        projectSlug: isAg ? 'antigravity' : '',
        client: isAg ? 'antigravity' : 'claude-code',
        mtimeMs: 0
      }
    ];
  } else {
    const includeClaude = clientOpt !== 'antigravity' && clientOpt !== 'ag';
    const claudeList = includeClaude ? discoverClaudeCodeSessions(homeDir, options) : [];
    const agList = includeAg ? discoverAntigravityTranscripts({ homeDir, cwd: options.cwd, allWorkspaces: options.allWorkspaces }) : [];
    const daysFilter = Number(options.days);
    const cutoffMs =
      Number.isFinite(daysFilter) && daysFilter > 0
        ? (options.nowMs ?? Date.now()) - daysFilter * 86_400_000
        : null;
    candidates = [...claudeList, ...agList]
      .filter((m) => cutoffMs === null || !m.mtimeMs || m.mtimeMs >= cutoffMs)
      .sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0))
      .slice(0, limit);
  }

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

  const sessions = [];
  const mergedDbPaths = new Set();
  const counterSources = { sqlite_db: 0, transcript_jsonl: 0, transcript_fallback: 0 };
  const allNotices = [];
  let antigravityDbsScanned = 0;

  for (const meta of candidates) {
    const useAg = meta.client === 'antigravity' || isAntigravityTranscriptFile(meta.filePath);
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
        if (dbResult.ok) antigravityDbsScanned += 1;
      }
      const merged = mergeAntigravitySessionSources({
        sessionId: resolvedSid,
        dbResult,
        transcriptParsed: parsed
      });
      parsed = {
        ...parsed,
        steps: merged.steps,
        counterSource: merged.counterSource,
        trajectoryType: merged.trajectoryType,
        mergeNotices: merged.notices
      };
      if (Array.isArray(merged.notices) && merged.notices.length > 0) {
        allNotices.push(...merged.notices);
      }
    }
    const summarized = summarizeParsedSession(meta, parsed, options);
    if (summarized.counterSource in counterSources) {
      counterSources[summarized.counterSource] += 1;
    }
    sessions.push(summarized);
  }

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
    totals.estimatedCostUsd > 0
      ? Number(((totals.thinkingCostUsd / totals.estimatedCostUsd) * 100).toFixed(1))
      : 0;
  totals.cacheReadShareOfCostPct =
    totals.estimatedCostUsd > 0
      ? Number(((totals.cacheReadCostUsd / totals.estimatedCostUsd) * 100).toFixed(1))
      : 0;
  const denom = totals.inputTokens + totals.cacheWriteTokens + totals.cacheReadTokens;
  totals.cacheHitPct = denom > 0 ? Math.round((totals.cacheReadTokens / denom) * 100) : 0;

  const ledger = getSavedQuotaReceiptSummary({ homeDir: explicitHomeDir });
  const allAttributionCalls = sessions.flatMap((s) => s.attributionCalls || []);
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
  const gemini4GapHitRates = computeGemini4GapHitRates(allAttributionCalls);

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
  for (const dbPath of dbPaths) {
    const resolvedDb = path.resolve(dbPath);
    if (mergedDbPaths.has(resolvedDb)) continue;
    if (options.sessionPath && !options.antigravityDbPath && !options.antigravityDbDir) continue;
    if (unmergedScanned >= unmergedLimit) break;
    unmergedScanned += 1;
    const dbRes = readAntigravityConversationDbMetrics(resolvedDb);
    if (dbRes.ok) {
      antigravityDbsScanned += 1;
      antigravityDbSteps.push(...dbRes.steps);
    }
  }

  const allStepTimings = sessions.flatMap((s) => s._stepTimings || []);
  const telemetry = aggregateTelemetryMetrics({
    stepTimings: allStepTimings,
    otelSpans,
    antigravityDbSteps,
    otelFilesScanned: otelFiles.length,
    antigravityDbsScanned
  });

  const serialReadTriangles = detectSerialReadTriangles(sessions, options);
  const COMPACTION_WARN_THRESHOLD = 3;
  const flaggedCompactionSessions = sessions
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
    flaggedSessions: flaggedCompactionSessions,
    guidance: 'Split long tasks or start a fresh tab once a session hits >= 3 compaction cycles.'
  };
  const worstCacheReadSessions = sessions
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
    worstSessions: worstCacheReadSessions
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

  const totalApiCalls = sessions.reduce((a, s) => a + Number(s.apiCalls || 0), 0);
  const totalToolCalls = sessions.reduce((a, s) => a + Number(s.toolCalls || 0), 0);
  const totalEditedFiles = sessions.reduce((a, s) => a + Number(s.editedFilesCount || 0), 0);
  const totalIntermediateNoToolTurns = sessions.reduce(
    (a, s) => a + Number(s.intermediateNoToolTurns || 0),
    0
  );
  const totalPromptTokensAcrossCalls = sessions.reduce(
    (a, s) => a + Number(s._sumPromptTokens || 0),
    0
  );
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
  const roundTripSummary = {
    apiCalls: totalApiCalls,
    toolCalls: totalToolCalls,
    editedFiles: totalEditedFiles,
    callsPerEditedFile:
      totalEditedFiles > 0 ? Number((totalApiCalls / totalEditedFiles).toFixed(1)) : null,
    callsPerEditedFileLabel:
      totalEditedFiles > 0 ? `${Number((totalApiCalls / totalEditedFiles).toFixed(1))}` : 'n/a (no edits)',
    intermediateNoToolTurns: totalIntermediateNoToolTurns,
    intermediateNoToolSharePct:
      totalApiCalls > 0
        ? Number(((totalIntermediateNoToolTurns / totalApiCalls) * 100).toFixed(1))
        : 0,
    avgPromptTokensPerCall:
      totalApiCalls > 0 ? Math.round(totalPromptTokensAcrossCalls / totalApiCalls) : 0,
    estimatedCostPerCallUsd:
      totalApiCalls > 0 ? Number((totals.estimatedCostUsd / totalApiCalls).toFixed(4)) : 0,
    worstEditedSessions,
    worstReadOnlySessions,
    note: 'Edited file counts reflect edit/write tool calls; edits made via Bash may be undercounted.'
  };

  const inScopeSessionIds = new Set(sessions.map((s) => String(s.sessionId || '')).filter(Boolean));
  const sessionToolCallsBySession = new Map();
  const workspaceSet = new Set();
  if (options.cwd) {
    workspaceSet.add(path.resolve(String(options.cwd)));
  }
  for (const s of sessions) {
    if (s.sessionId) {
      sessionToolCallsBySession.set(s.sessionId, s._toolCallSeq || []);
    }
    if (s._workspacePath) {
      workspaceSet.add(path.resolve(s._workspacePath));
    }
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
      const entries = readFireLogEntries(ws, {
        homeDir: explicitHomeDir,
        sessionIds: inScopeSessionIds
      });
      for (const e of entries) {
        const key = `${e.ts}|${e.sessionId}|${e.ruleId}|${e.action}|${e.target}`;
        if (seenFires.has(key)) continue;
        seenFires.add(key);
        fireEntries.push(e);
      }
    }
  }
  const guardrailPressure = summarizeGuardrailPressure({
    fireEntries,
    sessionToolCallsBySession
  });

  const cleanSessions = sessions.map(
    ({
      attributionCalls: _calls,
      _stepTimings: _timings,
      _steps: _rawSteps,
      _subagentSpawnWrites: _spawnWrites,
      _sumPromptTokens: _sumPrompt,
      _workspacePath: _wsPath,
      _toolCallSeq: _tcSeq,
      ...rest
    }) => rest
  );

  return {
    ok: true,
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

/**
 * Formats an `auditClaudeSessions()` report for terminal output.
 */
export function formatAuditReport(report = {}) {
  const t = report.totals || {};
  const quotaTag =
    t.normalizedQuotaBurnUnits !== undefined
      ? ` | Quota Burn: ${Number(t.normalizedQuotaBurnUnits || 0).toFixed(2)} Q-units (${Number(t.effectiveQuotaMultiplier || 1).toFixed(2)}x)`
      : '';
  const rewindTokensTag =
    Number(t.rewindAbandonedTokens || 0) > 0
      ? ` (${Number(t.rewindAbandonedTokens).toLocaleString('en-US')} abandoned tok pruned via /rewind)`
      : '';
  const lines = [
    `Burnoff Session Audit (${t.sessions ?? 0} sessions, ${t.turns ?? 0} steps)`,
    `  Total Tokens   : ${(t.totalTokens ?? 0).toLocaleString('en-US')} (cache hit ${t.cacheHitPct ?? 0}%)`,
    `  Estimated Cost : $${Number(t.estimatedCostUsd || 0).toFixed(4)} | pricing-cliff turns=${t.cliffTurns ?? 0} | rewind branches=${t.rewindBranches ?? 0}${rewindTokensTag}${quotaTag}`,
    `  Guard Savings  : $${Number(report.ledger?.avoidedWriteUSD || 0).toFixed(4)} avoided (${(report.ledger?.avoidedWriteTokens || 0).toLocaleString('en-US')} tok)`
  ];
  if (Number(t.cacheReadCostUsd || 0) > 0) {
    const worst = report.cacheReadSummary?.worstSessions?.[0];
    const worstSuffix = worst
      ? ` | worst: ${worst.sessionId.slice(0, 12)} ($${Number(worst.cacheReadCostUsd || 0).toFixed(4)}, ${Number(worst.cacheReadShareOfCostPct || 0)}%)`
      : '';
    lines.push(
      `  Cache Re-Reads : $${Number(t.cacheReadCostUsd).toFixed(4)} (${Number(t.cacheReadShareOfCostPct || 0)}% of est. cost; ${Number(t.cacheReadTokens || 0).toLocaleString('en-US')} tok)${worstSuffix}`
    );
  }
  if (Number(t.thinkingTokens || 0) > 0) {
    const estSuffix = t.thinkingTokensEstimated ? 'est. upper bound; ' : '';
    const prefixTilde = t.thinkingTokensEstimated ? '~' : '';
    lines.push(
      `  Thinking Spend : ${prefixTilde}${Number(t.thinkingTokens || 0).toLocaleString('en-US')} tok (${estSuffix}~$${Number(t.thinkingCostUsd || 0).toFixed(4)}, ${Number(t.thinkingCostSharePct || 0)}% of est. cost at output rate)`
    );
  }
  const ca = report.compactionAudit;
  if (ca && Array.isArray(ca.flaggedSessions) && ca.flaggedSessions.length > 0) {
    lines.push(
      `  Compaction Warn: [BO-CMP-02] ${ca.flaggedSessions.length} session(s) hit >= ${ca.warnThreshold} compaction cycles (max ${ca.maxCyclesInSession} cycles, peak ${(Number(ca.peakPromptTokens || 0) / 1000).toFixed(1)}k tok) -- ${ca.guidance}`
    );
  } else if (Number(t.peakPromptTokens || 0) > 0 || Number(t.totalCompactionCycles || 0) > 0) {
    lines.push(
      `  Context Peak   : ${(Number(t.peakPromptTokens || 0) / 1000).toFixed(1)}k max prompt | ${Number(t.totalCompactionCycles || 0)} compaction cycle(s)`
    );
  }
  const sp = report.subagentSpawnCache;
  if (sp && Number(sp.spawns || 0) > 0) {
    lines.push(
      `  Subagent Spawns: ${sp.spawns} spawn(s); first requests wrote ${Number(sp.cacheWriteTokens || 0).toLocaleString('en-US')} tok to cache ` +
        `vs read ${Number(sp.cacheReadTokens || 0).toLocaleString('en-US')} tok (median write ${Number(sp.medianWriteTokens || 0).toLocaleString('en-US')}, ` +
        `p90 ${Number(sp.p90WriteTokens || 0).toLocaleString('en-US')}; ${sp.shareOfAllCacheWritesPct}% of all cache writes). ` +
        'Trim skills and CLAUDE.md for subagents (omitClaudeMd) if this share is high.'
    );
  }
  const rtSum = report.roundTripSummary;
  if (rtSum && Number(rtSum.apiCalls || 0) > 0) {
    const worstEdited = rtSum.worstEditedSessions?.[0];
    const worstReadOnly = rtSum.worstReadOnlySessions?.[0];
    const worstParts = [];
    if (worstEdited) {
      worstParts.push(
        `worst edited: ${worstEdited.sessionId.slice(0, 12)} (${worstEdited.callsPerEditedFile} calls/file, ${worstEdited.apiCalls} calls/${worstEdited.editedFilesCount} files)`
      );
    }
    if (worstReadOnly) {
      worstParts.push(
        `worst 0-edit: ${worstReadOnly.sessionId.slice(0, 12)} (${worstReadOnly.callsPerEditedFileLabel}, $${Number(worstReadOnly.estimatedCostUsd || 0).toFixed(4)} total, $${Number(worstReadOnly.estimatedCostPerCallUsd || 0).toFixed(4)}/call)`
      );
    }
    const worstTag = worstParts.length > 0 ? ` | ${worstParts.join('; ')}` : '';
    lines.push(
      `  Round Trips    : ${rtSum.apiCalls} API calls, ${rtSum.toolCalls} tool calls, ${rtSum.editedFiles} distinct files edited ` +
        `(${rtSum.callsPerEditedFileLabel} calls/file; Bash edits may be undercounted) | ` +
        `mid-turn no-tool=${rtSum.intermediateNoToolTurns} (${rtSum.intermediateNoToolSharePct}%) | ` +
        `avg ctx=${(Number(rtSum.avgPromptTokensPerCall || 0) / 1000).toFixed(1)}k tok/call ($${Number(rtSum.estimatedCostPerCallUsd || 0).toFixed(4)}/call)${worstTag}`
    );
  }
  const cs = report.counterSources;
  if (cs && (cs.sqlite_db > 0 || cs.transcript_fallback > 0)) {
    lines.push(
      `  Data Sources   : sqlite_db=${cs.sqlite_db || 0}, transcript_jsonl=${cs.transcript_jsonl || 0}, transcript_fallback=${cs.transcript_fallback || 0}`
    );
  }
  const perf = report.telemetry;
  if (perf) {
    const perfParts = [];
    if (perf.medianTtftMs !== null && perf.medianTtftMs !== undefined) {
      const label = perf.medianTtftMs >= 1000
        ? `${(perf.medianTtftMs / 1000).toFixed(2)}s`
        : `${Math.round(perf.medianTtftMs)}ms`;
      perfParts.push(`TTFT p50=${label}`);
    }
    if (perf.medianTokensPerSec !== null && perf.medianTokensPerSec !== undefined) {
      perfParts.push(`${perf.medianTokensPerSec.toFixed(1)} tok/s (p50)`);
    }
    if (Number(perf.otel?.spanCount || 0) > 0) {
      perfParts.push(`OTel gen_ai spans=${perf.otel.spanCount}`);
    }
    if (perfParts.length > 0) {
      lines.push(`  Performance    : ${perfParts.join(' | ')}`);
    }
  }
  if (t.sdkCliSessions > 0 || t.sdkCliHeuristicApplied) {
    lines.push(
      `  Quota Heuristic: headless sdk-cli (claude -p) observed in ${t.sdkCliSessions || 1} session(s) (~1.8x 5h quota burn heuristic per #97074; observational estimate, not a guaranteed constant).`
    );
  }
  const claude55Miss = report.uncachedAttribution?.buckets?.compaction_rebuild?.claude55CompactCacheMiss;
  if (claude55Miss && claude55Miss.calls > 0) {
    lines.push(
      `  Provider Quirk : Claude 5.5 /compact warm-cache miss (#99624): ${claude55Miss.calls} calls, ${claude55Miss.tokens.toLocaleString('en-US')} uncached tok`
    );
  }
  const buckets = report.uncachedAttribution?.buckets || {};
  const thrash = buckets.model_or_effort_switch?.orchestratorThrash;
  if (thrash && thrash.calls > 0) {
    lines.push(
      `  Provider Quirk : Orchestrator/model ping-pong thrash (${thrash.issueRef || '#1638'}): ${thrash.calls} calls, ${thrash.tokens.toLocaleString('en-US')} uncached tok -- ${thrash.guidance}`
    );
  }
  if (Array.isArray(report.harnessQuirks?.findings) && report.harnessQuirks.findings.length > 0) {
    for (const f of report.harnessQuirks.findings) {
      lines.push(`  Harness Quirk  : [${f.ruleId}] ${f.message}`);
    }
  }
  if (Array.isArray(report.gatewayDiagnostics) && report.gatewayDiagnostics.length > 0) {
    for (const g of report.gatewayDiagnostics) {
      lines.push(`  Gateway Audit  : [${g.ruleId}] ${g.subType}: ${g.message}`);
    }
  }
  const tl = report.truncationLoops;
  if (tl && Number(tl.loops || 0) > 0) {
    lines.push(
      `  Output Audit   : [BO-OUT-01] ${tl.loops} output truncation loop(s) (${tl.calls} calls, max streak ${tl.maxConsecutive}, ${Number(tl.outputTokens || 0).toLocaleString('en-US')} output tok, ${Number(tl.uncachedTokens || 0).toLocaleString('en-US')} uncached tok) -- ${tl.guidance}`
    );
  }
  const rt = report.serialReadTriangles;
  if (rt && Number(rt.totalStreaks || 0) > 0) {
    lines.push(
      `  Read Triangle  : [BO-READ-01] ${rt.totalStreaks} serial single-read streak(s) across ${rt.affectedSessions} session(s) (max ${rt.maxStreak} turns >= ${(rt.minPromptTokens / 1000).toFixed(0)}k prefix, ${Number(rt.totalCacheReadTokensInStreaks || 0).toLocaleString('en-US')} cache-read tok) -- ${rt.guidance}`
    );
  }
  const g4 = report.gemini4GapHitRates;
  if (g4 && Number(g4.totalPairs || 0) > 0 && g4.bands) {
    const bandSummaries = [];
    for (const band of GEMINI4_GAP_BANDS) {
      const stats = g4.bands[band];
      if (stats && stats.turns > 0) {
        bandSummaries.push(`${band}=${Number(stats.hitRatePct ?? 0).toFixed(1)}% (n=${stats.turns})`);
      }
    }
    if (bandSummaries.length > 0) {
      lines.push(`  Gemini 4 Gaps  : ${bandSummaries.join(' | ')}`);
    }
  }
  if (Number(report.uncachedAttribution?.totalUncachedTokens || 0) > 0) {
    const driverLines = [];
    const idleMiss = buckets.idle_ttl_miss;
    if (idleMiss && idleMiss.tokens > 0) {
      driverLines.push(
        `    - idle_ttl_miss: ${idleMiss.calls} calls, ${idleMiss.tokens.toLocaleString('en-US')} tok (${idleMiss.sharePct}%, ~$${Number(idleMiss.estimatedUsd || 0).toFixed(2)}) -- consider 1h cache TTL for >5m review pauses`
      );
    }
    const modelSwitch = buckets.model_or_effort_switch;
    if (modelSwitch && modelSwitch.tokens > 0) {
      driverLines.push(
        `    - model_or_effort_switch: ${modelSwitch.calls} calls, ${modelSwitch.tokens.toLocaleString('en-US')} tok (${modelSwitch.sharePct}%, ~$${Number(modelSwitch.estimatedUsd || 0).toFixed(2)})`
      );
      if (modelSwitch.routerPingPong?.events > 0) {
        driverLines.push(
          `      * router_ping_pong: ${modelSwitch.routerPingPong.events} detour(s), ${modelSwitch.routerPingPong.tokens.toLocaleString('en-US')} tok -- ${modelSwitch.routerPingPong.guidance}`
        );
      }
      if (modelSwitch.fastModeSwitches?.calls > 0) {
        driverLines.push(
          `      * fast_mode_switches: ${modelSwitch.fastModeSwitches.calls} call(s), ${modelSwitch.fastModeSwitches.tokens.toLocaleString('en-US')} tok -- ${modelSwitch.fastModeSwitches.guidance}`
        );
      }
      if (modelSwitch.autoModelFallbacks?.calls > 0) {
        driverLines.push(
          `      * auto_model_fallbacks: ${modelSwitch.autoModelFallbacks.calls} call(s), ${modelSwitch.autoModelFallbacks.tokens.toLocaleString('en-US')} tok (provider fallback) -- ${modelSwitch.autoModelFallbacks.guidance}`
        );
      }
    }
    const appendFloor = buckets.incremental_tail?.subBuckets?.provider_append_floor;
    if (appendFloor && appendFloor.tokens > 0) {
      driverLines.push(
        `    - provider_append_floor (attributed to upstream): ${appendFloor.calls} calls, ${appendFloor.tokens.toLocaleString('en-US')} tok (~$${Number(appendFloor.estimatedUsd || 0).toFixed(2)})`
      );
    }
    const unexplained = buckets.unexplained_prefix_reset;
    if (unexplained && unexplained.tokens > 0) {
      const act = unexplained.subBuckets?.actionable_prefix_reset;
      const lookbackMiss = unexplained.subBuckets?.likely_lookback_miss;
      const resumeSub = unexplained.subBuckets?.resume_rebuild;
      const up = unexplained.subBuckets?.upstream_provider_eviction;
      let emittedSub = false;
      if (act && act.tokens > 0) {
        const diagHint = unexplained.examples?.[0]?.diagnosis;
        const likelyHint = diagHint
          ? ` (${diagHint})`
          : Array.isArray(unexplained.likelyCauses) && unexplained.likelyCauses.length > 0
            ? ` (e.g., ${unexplained.likelyCauses[0]})`
            : '';
        driverLines.push(
          `    - unexplained_prefix_reset (actionable): ${act.calls} calls, ${act.tokens.toLocaleString('en-US')} tok (${act.shareOfBucketPct ?? unexplained.sharePct}%, ~$${Number(act.estimatedUsd || 0).toFixed(2)})${likelyHint}`
        );
        emittedSub = true;
      }
      if (lookbackMiss && lookbackMiss.tokens > 0) {
        const adviceHint = lookbackMiss.advice ? ` -- ${lookbackMiss.advice}` : '';
        driverLines.push(
          `    - unexplained_prefix_reset (likely_lookback_miss, heuristic): ${lookbackMiss.calls} calls, ${lookbackMiss.tokens.toLocaleString('en-US')} tok (${lookbackMiss.shareOfBucketPct ?? unexplained.sharePct}%, ~$${Number(lookbackMiss.estimatedUsd || 0).toFixed(2)})${adviceHint}`
        );
        emittedSub = true;
      }
      if (resumeSub && resumeSub.tokens > 0) {
        driverLines.push(
          `    - unexplained_prefix_reset (resume_rebuild, ${resumeSub.issueRef || '#42338'}): ${resumeSub.calls} calls, ${resumeSub.tokens.toLocaleString('en-US')} tok (${resumeSub.shareOfBucketPct ?? unexplained.sharePct}%, ~$${Number(resumeSub.estimatedUsd || 0).toFixed(2)}) -- ${resumeSub.advice}`
        );
        emittedSub = true;
      }
      if (up && up.tokens > 0) {
        const adviceHint = up.advice ? ` -- ${up.advice}` : '';
        driverLines.push(
          `    - unexplained_prefix_reset (upstream eviction): ${up.calls} calls, ${up.tokens.toLocaleString('en-US')} tok (${up.shareOfBucketPct ?? unexplained.sharePct}%, ~$${Number(up.estimatedUsd || 0).toFixed(2)}; attributed to upstream)${adviceHint}`
        );
        const lookback = unexplained.truncationSummary?.anthropic_20_block_lookback;
        if (lookback && lookback.calls > 0) {
          driverLines.push(
            `      * anthropic_20_block_lookback: ${lookback.calls} cold rebuild(s), ${lookback.tokens.toLocaleString('en-US')} tok (>20 blocks/tool uses between cache breakpoints)`
          );
        }
        emittedSub = true;
      }
      if (!emittedSub) {
        driverLines.push(
          `    - unexplained_prefix_reset: ${unexplained.calls} calls, ${unexplained.tokens.toLocaleString('en-US')} tok (${unexplained.sharePct}%, ~$${Number(unexplained.estimatedUsd || 0).toFixed(2)})`
        );
      }
    }
    const compaction = buckets.compaction_rebuild;
    if (compaction && compaction.tokens > 0) {
      driverLines.push(
        `    - compaction_rebuild: ${compaction.calls} calls, ${compaction.tokens.toLocaleString('en-US')} tok (${compaction.sharePct}%, ~$${Number(compaction.estimatedUsd || 0).toFixed(2)})`
      );
    }
    const subThresh = report.uncachedAttribution?.subThresholdSummary;
    if (subThresh && subThresh.calls > 0) {
      driverLines.push(
        `    - sub_threshold_prefix: ${subThresh.calls} turns across ${subThresh.sessions} session(s) stayed below model minCacheableTokens -- ${subThresh.guidance}`
      );
    }
    if (driverLines.length > 0) {
      lines.push('', '  Uncached Drivers:', ...driverLines);
    }
  }
  const gp = report.guardrailPressure;
  if (gp && Number(gp.totalFires || 0) > 0) {
    lines.push('', `  Guardrail Pressure (${gp.totalFires} fires, from the local fire log):`);
    if (Array.isArray(gp.topRules) && gp.topRules.length > 0) {
      const ruleText = gp.topRules
        .map((r) => `${r.ruleId}=${r.fires} (${r.sessions} sess)`)
        .join(', ');
      lines.push(`    Top Rules    : ${ruleText}`);
    }
    if (Array.isArray(gp.topTargets) && gp.topTargets.length > 0) {
      const targetText = gp.topTargets
        .map((tgt) => `${tgt.target} (${tgt.fires})`)
        .join(', ');
      lines.push(`    Top Targets  : ${targetText}`);
    }
    const retries = gp.retriesAfterBlock;
    if (retries) {
      lines.push(`    Retries/Block: ${retries.count || 0}`);
      if (Array.isArray(retries.examples) && retries.examples.length > 0) {
        for (const ex of retries.examples.slice(0, 3)) {
          lines.push(
            `      - [${ex.ruleId}] "${String(ex.blockedCommand || '').slice(0, 80)}" -> "${String(ex.retriedCommand || '').slice(0, 80)}"`
          );
        }
      }
    }
    if (Array.isArray(gp.topSessions) && gp.topSessions.length > 0) {
      const sessText = gp.topSessions
        .map((s) => `${String(s.sessionId || '').slice(0, 12)}=${s.fires}`)
        .join(', ');
      lines.push(`    Top Sessions : ${sessText}`);
    }
  }
  if (Array.isArray(report.sessions) && report.sessions.length > 0) {
    lines.push('', '  Recent Sessions:');
    for (const s of report.sessions.slice(0, 10)) {
      const title = s.sessionTitle ? ` "${s.sessionTitle.slice(0, 36)}"` : '';
      lines.push(
        `    - ${s.sessionId.slice(0, 16)} | ${s.turns} steps | ${(s.totalTokens / 1000).toFixed(1)}k tok | ${s.cacheHitPct}% hit | $${s.estimatedCostUsd.toFixed(4)}${title}`
      );
    }
  }
  return lines.join('\n') + '\n';
}

export default {
  detectGatewayCacheDiagnostics,
  detectSerialReadTriangles,
  computeGemini4GapHitRates,
  auditClaudeSessions,
  formatAuditReport
};
