/**
 * @file src/cli/replay.mjs
 * Offline transcript replay v2 (`burnoff replay <transcript>`).
 * Replays recorded Claude Code or Antigravity sessions chronologically across PreToolUse,
 * PostToolUse, and PostToolUseFailure with historical timestamps, isolated stateDir,
 * billed-token accounting, net-token ROI (subtracting clamp/ask round-trip penalties),
 * and safe out-of-repo `--corpus-export`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveModelRateCard, valuateCall } from '../config/pricing.mjs';
import { loadBurnoffPolicy } from '../config/policy.mjs';
import { attributeUncachedTokens, ATTRIBUTION_BUCKETS } from '../config/uncached-attribution.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';
import {
  buildTruncatedResultMeta,
  discoverClaudeCodeSessions,
  parseTranscriptIncremental
} from '../storage/jsonl-parser.mjs';
import {
  discoverAntigravityTranscripts,
  isAntigravityTranscriptFile,
  parseAntigravityTranscript
} from '../storage/antigravity-parser.mjs';
import {
  extractActionFromResult,
  extractRuleIdFromResult,
  readFireLogEntries,
  recordHookFire,
  summarizeGuardrailPressure
} from '../storage/fire-log.mjs';
import { computeToolFailureKey } from '../guards/loop-breaker.mjs';
import { runPreToolUseHook } from '../guards/pre-tool-engine.mjs';
import { runPostToolUseHook } from '../guards/post-tool-engine.mjs';
import { atomicWriteFileSync } from '../storage/atomic-io.mjs';

const CHARS_PER_TOKEN = 4;

function readPackageVersionSafe() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(here, '..', '..', 'package.json');
    if (!fs.existsSync(pkgPath)) return '3.0.0';
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (pkg?.version) return String(pkg.version);
  } catch (err) {
    noteSuppressed('replay:readPackageVersion', err);
  }
  return '3.0.0';
}

function computeFileSha256(filePath) {
  try {
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(filePath));
    return hash.digest('hex');
  } catch (err) {
    noteSuppressed('replay:sha256', err);
    return null;
  }
}

function buildAttributionCallsFromSteps(steps, sessionId) {
  const calls = [];
  for (let i = 0; i < steps.length; i += 1) {
    const st = steps[i];
    if (!st || typeof st !== 'object') continue;
    const u = st.tokenUsage || st;
    const inTok = Number(u.freshInputTokens ?? u.inputTokens ?? 0);
    const w5m = Number(u.cacheCreationEphemeral5mInputTokens ?? 0);
    const w1h = Number(u.cacheCreationEphemeral1hInputTokens ?? 0);
    const cwTok = Number(u.cacheCreationTokens ?? w5m + w1h);
    const crTok = Number(u.cacheReadTokens ?? 0);
    const outTok = Number(u.outputTokens ?? 0);
    if (inTok + cwTok + crTok + outTok === 0) continue;
    calls.push({
      conv: sessionId,
      idx: st.stepIndex ?? i,
      model: st.model || 'claude-sonnet-5-5',
      freshInputTokens: inTok,
      cacheCreationTokens: cwTok,
      cacheCreationEphemeral5mInputTokens: w5m,
      cacheCreationEphemeral1hInputTokens: w1h,
      cacheReadTokens: crTok,
      outputTokens: outTok,
      createdAt: st.createdAt || null,
      hadCompactionBefore: Boolean(st.hadCompactionBefore),
      hadResumeBefore: Boolean(st.hadResumeBefore),
      isCompactSummary: Boolean(st.isCompactSummary),
      isCompactionBoundary: Boolean(st.isCompactionBoundary),
      isSidechain: Boolean(st.isSidechain),
      entrypoint: st.entrypoint || null,
      shapeHash: st.shapeHash || null,
      cacheTtlTier: st.cacheTtlTier || (w1h > 0 ? '1h' : '5m')
    });
  }
  return calls;
}

function summarizeCacheForensics(steps, sessionId) {
  const calls = buildAttributionCallsFromSteps(steps, sessionId);
  const attr = attributeUncachedTokens(calls);
  const providerUncachedTokens = Number(attr.totalUncachedTokens || 0);
  let attributedBucketSum = 0;
  for (const b of ATTRIBUTION_BUCKETS) {
    attributedBucketSum += Number(attr.buckets?.[b]?.tokens || 0);
  }
  const reconciliationDeltaTokens = Number(
    attr.reconciliationDeltaTokens ?? providerUncachedTokens - attributedBucketSum
  );
  const reconciliationErrorPct =
    providerUncachedTokens > 0
      ? Number(((Math.abs(reconciliationDeltaTokens) / providerUncachedTokens) * 100).toFixed(4))
      : 0;
  return {
    callsAnalyzed: calls.length,
    providerUncachedTokens,
    attributedBucketSum,
    reconciliationDeltaTokens,
    reconciliationErrorPct
  };
}

function summarizeBilledUsage(steps, cwd) {
  let freshInputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let estimatedBilledUsd = 0;
  let roundTrips = 0;
  const modelCounts = new Map();

  for (const st of steps) {
    if (!st || typeof st !== 'object') continue;
    const u = st.tokenUsage || st;
    const inTok = Math.max(0, Number(u.freshInputTokens ?? u.inputTokens ?? 0) || 0);
    const crTok = Math.max(0, Number(u.cacheReadTokens ?? 0) || 0);
    const cwTok = Math.max(0, Number(u.cacheCreationTokens ?? 0) || 0);
    const outTok = Math.max(0, Number(u.outputTokens ?? 0) || 0);
    const thinkTok = Math.max(0, Number(u.thinkingTokens ?? 0) || 0);
    const stepSum = inTok + crTok + cwTok + outTok;
    if (stepSum <= 0) continue;

    roundTrips += 1;
    freshInputTokens += inTok;
    cacheReadTokens += crTok;
    cacheCreationTokens += cwTok;
    outputTokens += outTok;
    thinkingTokens += thinkTok;

    const model = st.model || 'claude-sonnet-5-5';
    modelCounts.set(model, (modelCounts.get(model) || 0) + 1);
    const val = valuateCall({
      model,
      input_tokens: inTok,
      cache_read_input_tokens: crTok,
      cache_creation_input_tokens: cwTok,
      cache_creation_ephemeral_5m_input_tokens: Number(st.cacheCreationEphemeral5mInputTokens || 0),
      cache_creation_ephemeral_1h_input_tokens: Number(st.cacheCreationEphemeral1hInputTokens || 0),
      output_tokens: outTok,
      cwd
    });
    if (Number.isFinite(val?.totalEstimatedUsd)) {
      estimatedBilledUsd += val.totalEstimatedUsd;
    }
  }

  let dominantModel = 'claude-sonnet-5-5';
  let topCount = -1;
  for (const [m, c] of modelCounts.entries()) {
    if (c > topCount) {
      topCount = c;
      dominantModel = m;
    }
  }

  return {
    roundTrips,
    dominantModel,
    freshInputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    outputTokens,
    thinkingTokens,
    totalBilledTokens: freshInputTokens + cacheReadTokens + cacheCreationTokens + outputTokens,
    estimatedBilledUsd: Number(estimatedBilledUsd.toFixed(6))
  };
}

function classifyTaskOutcome(parsed, client) {
  const steps = Array.isArray(parsed?.steps) ? parsed.steps : [];
  if (steps.length === 0) return 'empty';
  let totalCalls = 0;
  let lastToolError = false;
  for (const st of steps) {
    if (Array.isArray(st?.toolCalls)) totalCalls += st.toolCalls.length;
    if (Array.isArray(st?.toolResults) && st.toolResults.length > 0) {
      lastToolError = Boolean(st.toolResults[st.toolResults.length - 1].isError);
    } else if (st?.toolCalls?.length > 0) {
      lastToolError = false;
    }
  }
  if (client === 'antigravity') {
    const timeline = Array.isArray(parsed?.timelineEvents) ? parsed.timelineEvents : [];
    const lastEv = timeline[timeline.length - 1];
    if (lastEv?.isError || lastEv?.status === 'ERROR') return 'ended_with_error';
    if (totalCalls === 0) return 'no_tool_calls';
    return 'completed';
  }
  const lastStep = steps[steps.length - 1];
  if (lastStep?.stopReason === 'max_tokens' || lastStep?.stopReason === 'pause_turn') return 'interrupted';
  if (lastToolError && (!lastStep?.content || lastStep.type === 'USER_INPUT')) return 'ended_with_error';
  if (totalCalls === 0) return 'no_tool_calls';
  return 'completed';
}

function parseStepTimestampMs(rawTs, fallbackMs) {
  if (typeof rawTs === 'number' && Number.isFinite(rawTs) && rawTs > 0) return rawTs;
  if (typeof rawTs === 'string' && rawTs.trim()) {
    const parsed = Date.parse(rawTs);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallbackMs;
}

function extractResultTextFromRaw(res) {
  if (!res) return '';
  if (typeof res === 'string') return res;
  if (typeof res.content === 'string') return res.content;
  if (typeof res.error === 'string') return res.error;
  try {
    return JSON.stringify(res);
  } catch (err) {
    noteSuppressed('replay:serializeResult', err);
    return '';
  }
}

function buildClaudeReplayEvents(steps, fallbackCwd) {
  const resultsById = new Map();
  for (const st of steps) {
    for (const tr of st?.toolResults || []) {
      if (tr?.toolUseId) {
        resultsById.set(tr.toolUseId, {
          content: String(tr.content || ''),
          isError: Boolean(tr.isError),
          createdAt: st.createdAt || null
        });
      }
    }
  }

  const timeline = [];
  let lastUserInput = '';
  let clockMs = Date.parse('2026-01-01T00:00:00Z');
  for (let i = 0; i < steps.length; i += 1) {
    const st = steps[i];
    if (!st || typeof st !== 'object') continue;
    const stepTs = parseStepTimestampMs(st.createdAt, clockMs);
    clockMs = Math.max(clockMs + 1000, stepTs + 1000);
    if (st.type === 'USER_INPUT' && st.content && (!st.toolResults || st.toolResults.length === 0)) {
      lastUserInput = String(st.content).slice(0, 1200);
    }
    const calls = Array.isArray(st.toolCalls) ? st.toolCalls : [];
    for (let j = 0; j < calls.length; j += 1) {
      const tc = calls[j];
      if (!tc || !tc.name) continue;
      const matchedResult = tc.id ? resultsById.get(tc.id) || null : null;
      const nextStep = steps[i + 1];
      const turnTokens =
        Number(st.freshInputTokens || 0) +
        Number(st.cacheReadTokens || 0) +
        Number(st.cacheCreationTokens || 0) +
        Number(st.outputTokens || 0);
      timeline.push({
        nowMs: stepTs + j * 10,
        postNowMs: matchedResult?.createdAt
          ? parseStepTimestampMs(matchedResult.createdAt, stepTs + j * 10 + 500)
          : stepTs + j * 10 + 500,
        toolName: String(tc.name),
        toolInput: tc.args && typeof tc.args === 'object' ? tc.args : {},
        toolUseId: tc.id || `replay-cc-${i}-${j}`,
        model: st.model || 'claude-sonnet-5-5',
        cwd: st.cwd || fallbackCwd,
        agentId: st.agentId || 'parent',
        isSidechain: Boolean(st.isSidechain),
        lastUserInput,
        usage: {
          input_tokens: Number(st.freshInputTokens || 0),
          cache_read_input_tokens: Number(st.cacheReadTokens || 0),
          cache_creation_input_tokens: Number(st.cacheCreationTokens || 0),
          output_tokens: Number(st.outputTokens || 0)
        },
        turnTokens,
        nextTurnTokens: nextStep
          ? Number(nextStep.freshInputTokens || 0) +
            Number(nextStep.cacheReadTokens || 0) +
            Number(nextStep.cacheCreationTokens || 0) +
            Number(nextStep.outputTokens || 0)
          : 0,
        toolResult: matchedResult
      });
    }
  }
  return timeline;
}

function buildAntigravityReplayEvents(parsed, fallbackCwd) {
  const events =
    Array.isArray(parsed?.timelineEvents) && parsed.timelineEvents.length > 0
      ? parsed.timelineEvents
      : parsed?.steps || [];
  const timeline = [];
  let lastUserInput = '';
  let clockMs = Date.parse('2026-01-01T00:00:00Z');

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev || typeof ev !== 'object') continue;
    const evTs = parseStepTimestampMs(ev.createdAt, clockMs);
    clockMs = Math.max(clockMs + 1000, evTs + 1000);
    if (ev.type === 'USER_INPUT' && ev.content) {
      lastUserInput = String(ev.content).slice(0, 1200);
      continue;
    }
    if (ev.type !== 'PLANNER_RESPONSE' && ev.type !== 'assistant') continue;
    const calls = Array.isArray(ev.toolCalls) ? ev.toolCalls : [];
    const followUp = events[i + 1];
    const hasPairedOutcome =
      followUp &&
      (followUp.type === 'GENERIC' ||
        followUp.type === 'ERROR_MESSAGE' ||
        followUp.type === 'TOOL_RESULT' ||
        followUp.type === 'ERROR');
    const u = ev.tokenUsage || ev;
    const turnTokens =
      Number(u.freshInputTokens ?? u.inputTokens ?? 0) + Number(u.cacheReadTokens ?? 0) + Number(u.outputTokens ?? 0);

    for (let j = 0; j < calls.length; j += 1) {
      const tc = calls[j];
      if (!tc || !tc.name) continue;
      const resultContent = hasPairedOutcome ? extractResultTextFromRaw(followUp) : '';
      const resultFailed = Boolean(ev.isError || (hasPairedOutcome && followUp.isError));
      timeline.push({
        nowMs: evTs + j * 10,
        postNowMs: hasPairedOutcome
          ? parseStepTimestampMs(followUp.createdAt, evTs + j * 10 + 500)
          : evTs + j * 10 + 500,
        toolName: String(tc.name),
        toolInput: tc.args && typeof tc.args === 'object' ? tc.args : {},
        toolUseId: `replay-ag-${ev.stepIndex ?? i}-${j}`,
        model: ev.model || 'gemini-4-carbon-medium',
        cwd: fallbackCwd,
        agentId: 'parent',
        isSidechain: false,
        lastUserInput,
        usage: {
          input_tokens: Number(u.freshInputTokens ?? u.inputTokens ?? 0),
          cache_read_input_tokens: Number(u.cacheReadTokens ?? 0),
          output_tokens: Number(u.outputTokens ?? 0)
        },
        turnTokens,
        nextTurnTokens: 0,
        toolResult: hasPairedOutcome || resultFailed ? { content: resultContent, isError: resultFailed } : null
      });
    }
  }
  return timeline;
}

function estimatePreToolSavedTokens(res, ev) {
  const v = res?.verdict;
  if (!v) return 0;
  for (const cand of [v.rawClampedTokens, v.savedTokens, v.savings?.tokens]) {
    if (Number.isFinite(Number(cand)) && Number(cand) > 0) return Math.round(Number(cand));
  }
  if (Number.isFinite(Number(v.fileBytes)) && Number.isFinite(Number(v.clampedBytes))) {
    return Math.max(0, Math.round((Number(v.fileBytes) - Number(v.clampedBytes)) / CHARS_PER_TOKEN));
  }
  if (Number.isFinite(Number(v.originalBytes)) && Number.isFinite(Number(v.clampedBytes))) {
    return Math.max(0, Math.round((Number(v.originalBytes) - Number(v.clampedBytes)) / CHARS_PER_TOKEN));
  }
  if (v.detectorId === 'DET-06' && ev?.toolResult?.content) {
    const rawTok = Math.ceil(Buffer.byteLength(ev.toolResult.content, 'utf8') / CHARS_PER_TOKEN);
    const clampedCapTok = Math.ceil(16_384 / CHARS_PER_TOKEN);
    return Math.max(0, rawTok - clampedCapTok);
  }
  return 0;
}

function extractStdoutAdvisoryText(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return '';
  try {
    const parsed = JSON.parse(stdout);
    const ctx =
      parsed?.hookSpecificOutput?.additionalContext ||
      parsed?.additionalContext ||
      (parsed?.decision === 'allow' && typeof parsed?.reason === 'string' ? parsed.reason : '');
    return typeof ctx === 'string' ? ctx : '';
  } catch (err) {
    noteSuppressed('replay:parseStdoutContext', err);
    return '';
  }
}

function extractVerdictAdvisoryText(verdict) {
  if (typeof verdict?.additionalContext === 'string' && verdict.additionalContext) {
    return verdict.additionalContext;
  }
  if ((verdict?.action === 'advisory' || verdict?.decision === 'allow') && typeof verdict?.reason === 'string') {
    return verdict.reason;
  }
  return '';
}

function extractAdditionalContextTokens(res) {
  if (!res || typeof res !== 'object') return 0;
  const text = extractStdoutAdvisoryText(res.stdout) || extractVerdictAdvisoryText(res.verdict);
  return text ? Math.ceil(Buffer.byteLength(text, 'utf8') / CHARS_PER_TOKEN) : 0;
}

function recordReplayVerdict(firesByRule, res, tokensAffected) {
  const ruleId = extractRuleIdFromResult(res);
  if (!ruleId) return null;
  const action = extractActionFromResult(res, ruleId) || 'advisory';
  if (!firesByRule[ruleId]) {
    firesByRule[ruleId] = { fires: 0, block: 0, ask: 0, clamp: 0, advisory: 0, tokensAffected: 0 };
  }
  firesByRule[ruleId].fires += 1;
  if (action in firesByRule[ruleId]) firesByRule[ruleId][action] += 1;
  firesByRule[ruleId].tokensAffected += tokensAffected;
  return { ruleId, action };
}

function replaySingleTimelineEvent(ev, state) {
  const { sessionId, client, tmpHome, stateDir, policy, firesByRule, sessionCalls } = state;
  state.toolCallsReplayed += 1;
  const toolInput = ev.toolInput || {};
  const cmdStr = String(toolInput.command || toolInput.CommandLine || toolInput.cmd || '');
  const filePath = String(toolInput.file_path || toolInput.filePath || toolInput.path || toolInput.Path || '');
  const toolKey = computeToolFailureKey({ toolName: ev.toolName, command: cmdStr, filePath });

  sessionCalls.push({ ts: ev.nowMs, tool: ev.toolName, command: cmdStr, filePath });

  const preEvent = {
    session_id: sessionId,
    tool_name: ev.toolName,
    tool_input: toolInput,
    tool_use_id: ev.toolUseId,
    cwd: ev.cwd,
    model: ev.model,
    usage: ev.usage,
    agent_id: ev.agentId,
    is_sidechain: ev.isSidechain,
    last_user_prompt: ev.lastUserInput,
    ...(client === 'antigravity' ? { agent_tool_name: ev.toolName, args: toolInput } : {})
  };

  const preRes = runPreToolUseHook(preEvent, {
    cwd: ev.cwd,
    homeDir: tmpHome,
    stateDir,
    nowMs: ev.nowMs,
    client,
    persistState: true,
    recordLedger: false,
    preset: state.preset,
    noCache: true,
    noFastPath: true,
    policy
  });

  recordHookFire('PreToolUse', preRes, preEvent, {
    cwd: ev.cwd,
    homeDir: tmpHome,
    stateDir,
    nowMs: ev.nowMs,
    sessionId,
    fireLog: true
  });

  state.advisoryInjectionTokens += extractAdditionalContextTokens(preRes);
  const preTok = estimatePreToolSavedTokens(preRes, ev);
  const verdictInfo = recordReplayVerdict(firesByRule, preRes, preTok);
  if (verdictInfo) {
    state.totalFires += 1;
    if (verdictInfo.ruleId === 'DET-06') state.readClampTokens += preTok;
    if (verdictInfo.ruleId === 'DET-04' && state.activeDet04Key !== toolKey) state.activeDet04Key = toolKey;
    if (verdictInfo.action === 'ask' && !ev.toolResult?.isError) {
      state.askPenaltyTokens += Math.max(
        0,
        Math.round((ev.usage.input_tokens || 0) + (ev.usage.output_tokens || 0) * 0.25)
      );
    }
  }

  if (state.activeDet04Key && state.activeDet04Key === toolKey && ev.toolResult?.isError) {
    const wastedTokens = Math.max(0, Number(ev.turnTokens || 0) - Number(ev.usage.cache_read_input_tokens || 0));
    state.loopBreakTokens += wastedTokens;
  } else if (state.activeDet04Key && state.activeDet04Key !== toolKey && ev.toolResult && !ev.toolResult.isError) {
    state.activeDet04Key = null;
  }

  if (ev.toolResult) {
    state.postToolEventsReplayed += 1;
    if (ev.toolResult.isError) state.postToolFailuresReplayed += 1;
    const postEvent = {
      session_id: sessionId,
      hook_event_name: ev.toolResult.isError ? 'PostToolUseFailure' : 'PostToolUse',
      tool_name: ev.toolName,
      tool_input: toolInput,
      tool_use_id: ev.toolUseId,
      cwd: ev.cwd,
      model: ev.model,
      usage: ev.usage,
      tool_response: ev.toolResult.content,
      failed: Boolean(ev.toolResult.isError)
    };
    const postRes = runPostToolUseHook(postEvent, {
      cwd: ev.cwd,
      homeDir: tmpHome,
      stateDir,
      nowMs: ev.postNowMs,
      client,
      persistState: true,
      recordLedger: false,
      disableOpportunisticGc: true,
      policy
    });
    state.advisoryInjectionTokens += extractAdditionalContextTokens(postRes);
    const postSaved = Math.max(0, Number(postRes?.sanitized?.savedTokens || 0));
    if (postSaved > 0) state.postToolCompressionTokens += postSaved;
    if (extractRuleIdFromResult(postRes)) {
      recordReplayVerdict(firesByRule, postRes, postSaved);
      state.totalFires += 1;
    }
  }
}

function executeChronologicalReplay({ timeline, client, sessionId, cwd, preset, billedUsage }) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-replay-'));
  const tmpHome = path.join(tmpRoot, 'home');
  const stateDir = path.join(tmpRoot, 'state');
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const state = {
    sessionId,
    client,
    preset,
    tmpHome,
    stateDir,
    policy: loadBurnoffPolicy(cwd),
    firesByRule: {},
    sessionCalls: [],
    toolCallsReplayed: 0,
    postToolEventsReplayed: 0,
    postToolFailuresReplayed: 0,
    totalFires: 0,
    readClampTokens: 0,
    postToolCompressionTokens: 0,
    loopBreakTokens: 0,
    advisoryInjectionTokens: 0,
    askPenaltyTokens: 0,
    activeDet04Key: null
  };

  try {
    for (const ev of timeline) {
      replaySingleTimelineEvent(ev, state);
    }

    const fireEntries = readFireLogEntries(cwd, { homeDir: tmpHome, stateDir });
    const pressure = summarizeGuardrailPressure({
      fireEntries,
      sessionToolCallsBySession: new Map([[sessionId, state.sessionCalls]])
    });
    const inducedExtraRoundTrips = Number(pressure?.readClampExtraRoundTrips?.extraRoundTrips || 0);
    const readClampCount = Number(
      pressure?.readClampExtraRoundTrips?.clampFires || state.firesByRule['DET-06']?.clamp || 0
    );
    const avgTurnFreshAndOut =
      billedUsage.roundTrips > 0
        ? Math.round((billedUsage.freshInputTokens + billedUsage.outputTokens) / billedUsage.roundTrips)
        : 1500;
    const extraRoundTripTokens = inducedExtraRoundTrips * avgTurnFreshAndOut + state.askPenaltyTokens;

    const grossAvoidedTokens = state.readClampTokens + state.postToolCompressionTokens + state.loopBreakTokens;
    const penaltyTokens = state.advisoryInjectionTokens + extraRoundTripTokens;
    const netTokensSaved = grossAvoidedTokens - penaltyTokens;

    const rateCard = resolveModelRateCard({ model: billedUsage.dominantModel, cwd });
    const perTokUsd =
      !rateCard.unmappedModel && Number.isFinite(rateCard.inputPer1M) ? rateCard.inputPer1M / 1_000_000 : 0;

    return {
      toolCallsReplayed: state.toolCallsReplayed,
      postToolEventsReplayed: state.postToolEventsReplayed,
      postToolFailuresReplayed: state.postToolFailuresReplayed,
      totalFires: state.totalFires,
      totalTokensAffected: grossAvoidedTokens,
      firesByRule: state.firesByRule,
      savings: {
        grossAvoidedTokens,
        postToolCompressionTokens: state.postToolCompressionTokens,
        readClampTokens: state.readClampTokens,
        loopBreakTokens: state.loopBreakTokens,
        advisoryInjectionTokens: state.advisoryInjectionTokens,
        extraRoundTripTokens,
        penaltyTokens,
        netTokensSaved,
        netRoiPctOfBilled:
          billedUsage.totalBilledTokens > 0
            ? Number(((netTokensSaved / billedUsage.totalBilledTokens) * 100).toFixed(2))
            : 0,
        estimatedGrossUsdSaved: Number((grossAvoidedTokens * perTokUsd).toFixed(6)),
        estimatedPenaltyUsd: Number((penaltyTokens * perTokUsd).toFixed(6)),
        estimatedNetUsdSaved: Number((netTokensSaved * perTokUsd).toFixed(6)),
        readClampCount,
        inducedExtraRoundTrips
      },
      fireSummary: pressure
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

/**
 * Replays a recorded Claude Code or Antigravity transcript offline against Burnoff's
 * PreToolUse, PostToolUse, and PostToolUseFailure hooks in an isolated `stateDir`.
 * @param {string} transcriptPath
 * @param {{ cwd?: string, preset?: 'core' | 'all', tailBytes?: number }} [options]
 */
export function replayTranscriptSession(transcriptPath, options = {}) {
  if (!transcriptPath || typeof transcriptPath !== 'string') {
    return { ok: false, error: 'Missing transcript path. Usage: burnoff replay <transcript>' };
  }
  const absPath = path.resolve(transcriptPath);
  if (!fs.existsSync(absPath)) {
    return { ok: false, error: `Transcript file not found: ${absPath}` };
  }

  const isAg = isAntigravityTranscriptFile(absPath);
  const parsed = isAg
    ? parseAntigravityTranscript(absPath, { tailBytes: options.tailBytes ?? 0 })
    : parseTranscriptIncremental(absPath, { readOnly: true, tailBytes: options.tailBytes ?? 0 });
  const client = isAg ? 'antigravity' : 'claude-code';
  const sessionId = parsed?.sessionId || path.basename(absPath, '.jsonl');
  const steps = Array.isArray(parsed?.steps) ? parsed.steps : [];
  const replayCwd = options.cwd || parsed?.workspacePath || path.dirname(absPath);
  const preset = String(options.preset || 'core').toLowerCase() === 'all' ? 'all' : 'core';

  const timeline = isAg ? buildAntigravityReplayEvents(parsed, replayCwd) : buildClaudeReplayEvents(steps, replayCwd);
  const billedUsage = summarizeBilledUsage(steps, replayCwd);
  const taskOutcome = classifyTaskOutcome(parsed, client);
  const replayStats = executeChronologicalReplay({
    timeline,
    client,
    sessionId,
    cwd: replayCwd,
    preset,
    billedUsage
  });
  const cacheForensicsReconciliation = summarizeCacheForensics(steps, sessionId);

  return {
    ok: true,
    format: 'burnoff-replay/v2',
    burnoffVersion: readPackageVersionSafe(),
    sourceSha256: computeFileSha256(absPath),
    filePath: absPath,
    client,
    clientVersion: parsed?.parseCoverage?.clientVersion || null,
    preset,
    ...buildTruncatedResultMeta(sessionId, parsed, options.tailBytes),
    transcriptSteps: steps.length,
    roundTrips: billedUsage.roundTrips,
    taskOutcome,
    billedUsage,
    ...replayStats,
    cacheForensicsReconciliation,
    parseCoverage: parsed?.parseCoverage || null
  };
}

function hasGitAncestor(targetDir) {
  let cur = path.resolve(String(targetDir || ''));
  while (cur) {
    if (fs.existsSync(path.join(cur, '.git'))) return true;
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return false;
}

/**
 * Replays multiple local transcripts and exports anonymized metrics-only JSON summaries
 * strictly outside any git repository.
 */
export function exportReplayCorpusMetrics({
  outDir = '',
  transcriptPaths = [],
  client = 'auto',
  limit = 20,
  preset = 'core',
  homeDir = null
} = {}) {
  if (!outDir || typeof outDir !== 'string' || !outDir.trim()) {
    return { ok: false, error: 'Missing export directory for --corpus-export <dir>' };
  }
  const absOut = path.resolve(outDir.trim());
  if (hasGitAncestor(absOut)) {
    return {
      ok: false,
      error: `Refusing --corpus-export inside a git repository (${absOut}). Specify an external path outside any repo.`
    };
  }

  const pathsToReplay =
    Array.isArray(transcriptPaths) && transcriptPaths.length > 0
      ? transcriptPaths.map((p) => path.resolve(String(p)))
      : (() => {
          const wantClaude = client === 'auto' || client === 'claude' || client === 'claude-code' || client === 'both';
          const wantAg = client === 'auto' || client === 'antigravity' || client === 'both';
          const maxPerClient = wantClaude && wantAg ? Math.ceil(limit / 2) : limit;
          const picked = [];
          if (wantClaude) {
            for (const s of discoverClaudeCodeSessions(homeDir || undefined)) {
              if (picked.length >= maxPerClient) break;
              picked.push(s.filePath);
            }
          }
          if (wantAg) {
            for (const s of discoverAntigravityTranscripts({ homeDir: homeDir || undefined, allWorkspaces: true })) {
              if (picked.length >= limit) break;
              picked.push(s.filePath);
            }
          }
          return picked.slice(0, Math.max(1, Number(limit || 20)));
        })();

  fs.mkdirSync(absOut, { recursive: true });
  const sessions = [];
  const normalizedPreset = String(preset || 'core').toLowerCase() === 'all' ? 'all' : 'core';
  for (const tp of pathsToReplay) {
    /** @type {any} */
    const rep = replayTranscriptSession(tp, { preset: normalizedPreset });
    if (!rep.ok || rep.billedUsage.totalBilledTokens <= 0 || rep.toolCallsReplayed <= 0) continue;
    const sanitizedSession = {
      sessionHash: rep.sourceSha256,
      burnoffVersion: rep.burnoffVersion,
      client: rep.client,
      clientVersion: rep.clientVersion,
      preset: rep.preset,
      transcriptSteps: rep.transcriptSteps,
      roundTrips: rep.roundTrips,
      toolCallsReplayed: rep.toolCallsReplayed,
      postToolEventsReplayed: rep.postToolEventsReplayed,
      postToolFailuresReplayed: rep.postToolFailuresReplayed,
      taskOutcome: rep.taskOutcome,
      billedUsage: rep.billedUsage,
      totalFires: rep.totalFires,
      firesByRule: rep.firesByRule,
      savings: rep.savings,
      cacheForensicsReconciliation: rep.cacheForensicsReconciliation
    };
    const fileId = (rep.sourceSha256 || crypto.randomUUID()).slice(0, 12);
    atomicWriteFileSync(path.join(absOut, `${fileId}.metrics.json`), JSON.stringify(sanitizedSession, null, 2) + '\n', {
      encoding: 'utf8'
    });
    sessions.push(sanitizedSession);
  }

  const summary = {
    format: 'burnoff-corpus-metrics/v2',
    burnoffVersion: readPackageVersionSafe(),
    sampleNote: 'Single-developer sample (1 user); not population-representative.',
    sessionCount: sessions.length,
    totalBilledTokens: sessions.reduce((s, x) => s + x.billedUsage.totalBilledTokens, 0),
    totalEstimatedBilledUsd: Number(sessions.reduce((s, x) => s + x.billedUsage.estimatedBilledUsd, 0).toFixed(4)),
    totalNetTokensSaved: sessions.reduce((s, x) => s + x.savings.netTokensSaved, 0),
    totalGrossTokensSaved: sessions.reduce((s, x) => s + x.savings.grossAvoidedTokens, 0),
    totalPenaltyTokens: sessions.reduce((s, x) => s + x.savings.penaltyTokens, 0),
    sessions
  };
  atomicWriteFileSync(path.join(absOut, 'corpus-summary.json'), JSON.stringify(summary, null, 2) + '\n', {
    encoding: 'utf8'
  });

  return { ok: true, outDir: absOut, sessionCount: sessions.length, summary };
}

/**
 * Formats a `replayTranscriptSession()` report for terminal display.
 */
export function formatReplayReport(report = {}) {
  if (!report.ok) return `Burnoff replay error: ${report.error || 'failed'}\n`;
  const rec = report.cacheForensicsReconciliation || {};
  const sav = report.savings || {};
  const bill = report.billedUsage || {};
  const lines = [
    `Burnoff Offline Replay v2 (${report.client}${report.clientVersion ? ` v${report.clientVersion}` : ''}, preset=${report.preset})`,
    `  Steps / Calls   : ${report.transcriptSteps ?? 0} steps, ${report.roundTrips ?? 0} round-trips, ${report.toolCallsReplayed ?? 0} PreToolUse, ${report.postToolEventsReplayed ?? 0} PostToolUse (${report.postToolFailuresReplayed ?? 0} fail), outcome=${report.taskOutcome || 'unknown'}`,
    `  Billed Usage    : ${Number(bill.totalBilledTokens || 0).toLocaleString('en-US')} billed tok ($${Number(bill.estimatedBilledUsd || 0).toFixed(4)} est., model=${bill.dominantModel || 'unknown'})`,
    `  Hook Fires      : ${report.totalFires ?? 0} total | Net ROI: ${Number(sav.netTokensSaved ?? 0).toLocaleString('en-US')} tok (${sav.netRoiPctOfBilled ?? 0}% of billed; gross=${sav.grossAvoidedTokens ?? 0}, penalty=${sav.penaltyTokens ?? 0})`,
    `  Cache Forensics : ${rec.providerUncachedTokens ?? 0} uncached tok, 6-bucket sum=${rec.attributedBucketSum ?? 0}, delta=${rec.reconciliationDeltaTokens ?? 0} (${rec.reconciliationErrorPct ?? 0}% error)`
  ];
  const entries = Object.entries(report.firesByRule || {});
  if (report.truncated) {
    lines.push(
      `  Truncation Warn : ${report.notices?.[0]?.message || `${report.truncatedBytes || 0} prefix bytes skipped via tailBytes`}`
    );
  }
  if (entries.length > 0) {
    lines.push('  Rules Triggered :');
    for (const [ruleId, info] of entries) {
      lines.push(`    - ${ruleId}: ${info.fires} fire(s) (tok=${info.tokensAffected})`);
    }
  }
  return `${lines.join('\n')}\n`;
}
