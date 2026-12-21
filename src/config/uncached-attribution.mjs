/**
 * @file src/config/uncached-attribution.mjs
 * Mutually exclusive 6-bucket uncached-token partitioner for session transcripts,
 * enforcing strict 100% reconciliation (`reconciliationDeltaTokens === 0`).
 */

import { valuateCall } from './pricing.mjs';
import { normalizeEffortCandidate } from './effort.mjs';

export const PROVIDER_QUIRK_CONSTANTS = Object.freeze({
  GEMINI4_APPEND_FLOOR_TOKENS: 2050,
  SHORT_GAP_EVICTION_MAX_SECONDS: 60,
  BIMODAL_EVICTION_MIN_SECONDS: 150,
  BIMODAL_EVICTION_MAX_SECONDS: 260,
  SHARD_CUT_MIN_TOKENS: 18000,
  SHARD_CUT_MAX_TOKENS: 22000,
  SERVER_INJECTION_DELTA_TOKENS: 701,
  SERVER_INJECTION_TOLERANCE_TOKENS: 25,
  CLAUDE_55_COMPACT_MISS_MIN_VERSION: '2.1.289'
});

export const ATTRIBUTION_BUCKETS = Object.freeze([
  'cold_start',
  'compaction_rebuild',
  'model_or_effort_switch',
  'idle_ttl_miss',
  'unexplained_prefix_reset',
  'incremental_tail'
]);

export const UNEXPLAINED_RESET_LIKELY_CAUSES = Object.freeze([
  'dynamic tool-list mutation or /mcp reload',
  '/reload-plugins --force mid-session',
  'Anthropic 20-block cache lookback exceeded (likely_lookback_miss)',
  'gateway cache_control stripping or volatile system-prompt header',
  'provider implicit-cache eviction under server load'
]);

const UPSTREAM_EVICTION_ADVICE =
  'Uncached tokens attributed to upstream Gemini 4 serving eviction or shard cut; do not run /compact or shorten prompts (compacting forces another uncached rebuild).';
const LIKELY_LOOKBACK_MISS_ADVICE =
  "Cold rebuild after a turn appended >=20 cache positions with no prefix change -- likely the provider's 20-block lookback, not a mutation. Not fixable from hooks; narrower per-turn tool fan-out reduces it.";
const CLAUDE_55_COMPACT_GUIDANCE =
  'Claude 5.5 /compact missed the warm prompt cache (#99624), rewriting full history; avoid unnecessary /compact on warm <1h sessions.';
const ORCHESTRATOR_THRASH_GUIDANCE =
  'Orchestrator multi-model thrash (#1638): planner/worker model hops broke KV prefix continuity; pin a homogeneous model during deep coding phases.';
const RESUME_REBUILD_ADVICE =
  'Session resumed (--resume/--continue) inside TTL and rebuilt the prompt cache cold (#42338). Avoid unnecessary exit+resume cycles during warm sessions, or use /handoff + /clear.';
const TRUNCATION_LOOP_GUIDANCE =
  'Consecutive stop_reason="max_tokens" turns force continuation retries that replay the full prompt; split large outputs/edits into smaller chunks.';
const AUTO_MODEL_FALLBACK_GUIDANCE =
  'Automatic provider/harness model fallback (requestedModel differed from actual model or fallback_credit=true); informational, not user-driven model switching.';

function readNum(obj, keys, fallback = 0) {
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) {
      const n = Number(obj[k]);
      if (Number.isFinite(n)) return Math.max(0, n);
    }
  }
  return fallback;
}

function hasAnyField(obj, keys) {
  return keys.some((k) => obj[k] !== undefined && obj[k] !== null);
}

function detectGemini4Family(modelIdOrLabel = '') {
  const s = String(modelIdOrLabel || '').toLowerCase();
  // Gemini Helium (`gemini-helium`, 2026-12-18) drops the "4" but shares the Gemini 4 implicit-caching stack
  // (4,096-token minimum prefix), so it joins the same provider-quirk attribution. Assumed, not measured.
  const isGemini4 = /gemini[-\s]?4\b|gemini-4-|gemini[-\s]helium|gemini-pro-orchestrator-|orchestrator \(/.test(s);
  if (!isGemini4) return null;
  for (const f of ['Neon', 'Carbon', 'Hydrogen', 'Helium', 'Argon']) {
    if (s.includes(f.toLowerCase())) return f;
  }
  return null;
}

function isClaude55Model(canonicalModelId = '', rawModel = '') {
  const canon = String(canonicalModelId || '').toLowerCase();
  if (canon === 'claude-opus-5-5' || canon === 'claude-sonnet-5-5') return true;
  const raw = String(rawModel || '').toLowerCase();
  return /claude[-_\s]?(opus|sonnet)[-_\s]?5[-.]5/.test(raw);
}

function isOrchestratorOrWorkerModel(model = '', label = '') {
  return /orchestrator|gemini-flash-worker/i.test(`${model || ''} ${label || ''}`);
}

function parseVersionTuple(ver) {
  if (!ver) return null;
  const m = String(ver)
    .trim()
    .match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function isVersionAtLeast(ver, minVer) {
  if (!ver) return true;
  const a = parseVersionTuple(ver);
  const b = parseVersionTuple(minVer);
  if (!a || !b) return true;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

/**
 * Normalizes Anthropic exclusive input accounting (`input_tokens` + `cache_creation_input_tokens` +
 * `cache_read_input_tokens`), Gemini inclusive prompt accounting (`promptTokenCount` containing
 * `cachedContentTokenCount`), and pre-split exclusive counters into a single canonical shape.
 */
export function normalizeCacheTokenAccounting(raw = {}, canonicalModelId = '') {
  const modelText = String(canonicalModelId || raw.model || raw.modelId || raw.rawModel || '').toLowerCase();
  // OpenAI usage payloads are inclusive: prompt_tokens (chat) / input_tokens (responses) already contain
  // the cached portion reported under *_tokens_details.cached_tokens.
  const openAiCached = Number(raw.prompt_tokens_details?.cached_tokens ?? raw.input_tokens_details?.cached_tokens);
  const isOpenAiInclusive =
    raw.prompt_tokens !== undefined ||
    raw.prompt_tokens_details?.cached_tokens !== undefined ||
    raw.input_tokens_details?.cached_tokens !== undefined;
  const isGeminiInclusive = raw.promptTokenCount !== undefined || raw.prompt_token_count !== undefined;
  const isInclusive = raw.promptTokenAccounting === 'inclusive' || isGeminiInclusive || isOpenAiInclusive;

  if (isInclusive) {
    const cacheRead = Math.max(
      readNum(raw, [
        'cachedContentTokenCount',
        'cached_content_token_count',
        'cachedTokens',
        'cached_tokens',
        'cacheRead',
        'cacheReadTokens',
        'cacheReadInputTokens',
        'cache_read_input_tokens'
      ]),
      Number.isFinite(openAiCached) ? Math.max(0, openAiCached) : 0
    );
    const promptKeys = ['promptTokenCount', 'prompt_token_count', 'prompt_tokens', 'promptTokens', 'totalPromptTokens'];
    if (raw.input_tokens_details?.cached_tokens !== undefined) promptKeys.push('input_tokens');
    const totalPrompt = Math.max(cacheRead, readNum(raw, promptKeys));
    const uncached = Math.max(0, totalPrompt - cacheRead);
    return {
      accounting: isOpenAiInclusive && !isGeminiInclusive ? 'openai_inclusive' : 'gemini_inclusive',
      freshInputTokens: uncached,
      cacheCreationTokens: 0,
      uncached,
      cacheRead,
      totalPrompt,
      hitRate: totalPrompt > 0 ? cacheRead / totalPrompt : null
    };
  }

  const write5m = readNum(raw, [
    'cacheWrite5mTokens',
    'write5mTokens',
    'cache_write_5m_tokens',
    'cacheCreationEphemeral5mInputTokens'
  ]);
  const write1h = readNum(raw, [
    'cacheWrite1hTokens',
    'write1hTokens',
    'cache_write_1h_tokens',
    'cacheCreationEphemeral1hInputTokens'
  ]);
  const genericWrite = readNum(raw, ['cacheCreationTokens', 'cacheCreationInputTokens', 'cache_creation_input_tokens']);
  const cacheCreation = write5m + write1h + Math.max(0, genericWrite - (write5m + write1h));
  const freshInputTokens = readNum(raw, [
    'uncachedTokens',
    'uncached',
    'uncachedInputTokens',
    'freshInputTokens',
    'inputTokens',
    'input_tokens'
  ]);
  const cacheRead = readNum(raw, [
    'cachedTokens',
    'cached_tokens',
    'cacheRead',
    'cacheReadTokens',
    'cacheReadInputTokens',
    'cache_read_input_tokens',
    'cachedContentTokenCount',
    'cached_content_token_count'
  ]);
  const uncached = freshInputTokens + cacheCreation;
  const totalPrompt = uncached + cacheRead;
  const hasAnthropicFields = hasAnyField(raw, [
    'input_tokens',
    'cache_read_input_tokens',
    'cache_creation_input_tokens',
    'cacheCreationTokens',
    'cacheCreationInputTokens',
    'cacheCreationEphemeral5mInputTokens',
    'cacheCreationEphemeral1hInputTokens',
    'cacheWrite5mTokens',
    'cacheWrite1hTokens',
    'freshInputTokens'
  ]);
  const accounting =
    raw.promptTokenAccounting === 'exclusive' || modelText.startsWith('claude') || hasAnthropicFields
      ? 'anthropic_exclusive'
      : 'presplit_exclusive';

  return {
    accounting,
    freshInputTokens,
    cacheCreationTokens: cacheCreation,
    uncached,
    cacheRead,
    totalPrompt,
    hitRate: totalPrompt > 0 ? cacheRead / totalPrompt : null
  };
}

/**
 * Computes normalized cache hit rate (`cacheRead / totalPrompt`) across Gemini inclusive
 * and Anthropic/pre-split exclusive token schemas.
 */
export function computeNormalizedCacheHitRate(raw = {}, canonicalModelId = '') {
  return normalizeCacheTokenAccounting(raw, canonicalModelId);
}

function toSec(raw) {
  if (typeof raw.start === 'number' && Number.isFinite(raw.start)) return raw.start;
  if (raw.timestampSec !== undefined && raw.timestampSec !== null) {
    const s = Number(raw.timestampSec);
    if (Number.isFinite(s)) return s;
  }
  if (raw.timestampMs !== undefined && raw.timestampMs !== null) {
    const ms = Number(raw.timestampMs);
    if (Number.isFinite(ms)) return ms / 1000;
  }
  if (typeof raw.createdAt === 'string' && raw.createdAt.trim()) {
    const ms = Date.parse(raw.createdAt.trim());
    if (Number.isFinite(ms)) return ms / 1000;
  }
  if (typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)) {
    return raw.createdAt > 1e12 ? raw.createdAt / 1000 : raw.createdAt;
  }
  return null;
}

const isInclusiveAccounting = (accounting) => accounting === 'gemini_inclusive' || accounting === 'openai_inclusive';

function normalizeCallRecord(raw = {}, orderIdx = 0) {
  const preAcct = normalizeCacheTokenAccounting(raw);
  const valInput = isInclusiveAccounting(preAcct.accounting)
    ? { ...raw, uncachedTokens: preAcct.uncached, cachedTokens: preAcct.cacheRead, promptTokens: preAcct.totalPrompt }
    : raw;
  const val = valuateCall(valInput);
  const acct = normalizeCacheTokenAccounting(raw, val.card.modelId);
  const uncached = isInclusiveAccounting(preAcct.accounting)
    ? preAcct.uncached
    : val.uncachedTokens + val.write5mTokens + val.write1hTokens;
  const cacheRead = isInclusiveAccounting(preAcct.accounting) ? preAcct.cacheRead : val.cachedTokens;
  const prompt = uncached + cacheRead;
  const startSec = toSec(raw);
  const endSec = typeof raw.end === 'number' && Number.isFinite(raw.end) ? raw.end : startSec;
  const uncachedUsd =
    val.card.unmappedModel || val.inputUncachedUsd === null
      ? null
      : val.inputUncachedUsd + (val.cacheWriteTotalUsd || 0);
  const model = raw.model || raw.modelId || val.card.rawModel || 'unknown';
  const label = raw.label || null;
  const effort = normalizeEffortCandidate(
    raw.effort ?? raw.reasoning_effort ?? raw.reasoningEffort ?? raw.thinking_level
  );
  const speed = String(raw.speed ?? raw.usage?.speed ?? '')
    .trim()
    .toLowerCase();
  const baseStreamKey = `${raw.model || raw.modelId || ''}|${raw.label || ''}|${effort}`;
  const gemini4Family =
    detectGemini4Family(val.card.modelId) || detectGemini4Family(label) || detectGemini4Family(model);
  const cacheCreationTokens = val.write5mTokens + val.write1hTokens;
  const stopReason =
    String(raw.stopReason ?? raw.stop_reason ?? '')
      .trim()
      .toLowerCase() || null;
  const outputTokens = Math.max(0, Number(raw.outputTokens ?? raw.output_tokens ?? 0) || 0);
  const requestedModel = String(raw.requestedModel ?? raw.requested_model ?? '').trim() || null;
  const fallbackCredit =
    typeof raw.fallbackCredit === 'boolean'
      ? raw.fallbackCredit
      : typeof raw.fallback_credit === 'boolean'
        ? raw.fallback_credit
        : null;
  const requestedNorm = (requestedModel || '').toLowerCase();
  const actualNorm = String(model || '')
    .trim()
    .toLowerCase();
  const modelMismatchFallback = Boolean(
    requestedNorm &&
    actualNorm &&
    requestedNorm !== actualNorm &&
    !actualNorm.startsWith(requestedNorm) &&
    !requestedNorm.startsWith(actualNorm)
  );
  const isAutoFallback = Boolean(
    raw.isAutoFallback ||
    raw.autoFallback ||
    String(raw.switchSource || raw.source || '')
      .trim()
      .toLowerCase() === 'auto' ||
    fallbackCredit === true ||
    modelMismatchFallback
  );

  return {
    conv: String(raw.conv || raw.sessionId || 'default'),
    idx: raw.idx ?? raw.stepIndex ?? orderIdx,
    orderIdx,
    model,
    label,
    effort,
    speed: speed || null,
    canonicalModelId: val.card.modelId,
    gemini4Family,
    isClaude55: isClaude55Model(val.card.modelId, model),
    accounting: acct.accounting,
    // Fast-mode header tagging is applied per conversation in attributeUncachedTokens: the header is
    // sticky once sent, so only the first fast activation (per compaction epoch) changes the cache key.
    baseStreamKey,
    streamKey: baseStreamKey,
    isFirstFastActivation: false,
    uncached,
    cacheRead,
    cacheCreationTokens,
    outputTokens,
    prompt,
    startSec,
    endSec,
    minCacheableTokens: val.card.minCacheableTokens || 4096,
    uncachedUsd,
    hadCompactionBefore: Boolean(raw.hadCompactionBefore),
    hadResumeBefore: Boolean(raw.hadResumeBefore || raw.isResume || raw.resumedFromSession),
    isCompactSummary: Boolean(raw.isCompactSummary),
    isCompactionBoundary: Boolean(raw.isCompactionBoundary),
    isSubagent: Boolean(raw.isSubagent || raw.isSidechain),
    stopReason,
    requestedModel,
    fallbackCredit,
    isAutoFallback,
    shapeHash: raw.shapeHash || null,
    toolsetHash: raw.toolsetHash || null,
    hadToolsetChange: Boolean(raw.hadToolsetChange),
    hadMcpReload: Boolean(raw.hadMcpReload),
    hadHookEdit: Boolean(raw.hadHookEdit),
    toolCallsInTurn: Math.max(0, Number(raw.toolCallsInTurn ?? raw.tool_calls_in_turn ?? raw.toolUseCount ?? 0) || 0),
    contentBlocksSinceBreakpoint: Math.max(
      0,
      Number(raw.contentBlocksSinceBreakpoint ?? raw.content_blocks_since_breakpoint ?? raw.contentBlockCount ?? 0) || 0
    ),
    appendedPositionsSincePrevCall: Math.max(
      0,
      Number(raw.appendedPositionsSincePrevCall ?? raw.appended_positions_since_prev_call ?? 0) || 0
    ),
    disableExperimentalBetas: Boolean(
      raw.disableExperimentalBetas ||
      raw.claudeCodeDisableExperimentalBetas ||
      raw.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS === '1' ||
      raw.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS === 'true'
    ),
    claudeCodeVersion: raw.claudeCodeVersion || null,
    had1hTtl: Boolean(raw.cacheTtlTier === '1h' || Number(raw.cacheCreationEphemeral1hInputTokens || 0) > 0)
  };
}

function classifyUpstreamProviderEviction(c, prevAny, idleSec, idleThreshold) {
  const C = PROVIDER_QUIRK_CONSTANTS;
  const localMutation = Boolean(
    c.hadToolsetChange ||
    c.hadMcpReload ||
    c.hadHookEdit ||
    (c.toolsetHash && prevAny.toolsetHash && c.toolsetHash !== prevAny.toolsetHash) ||
    (c.shapeHash && prevAny.shapeHash && c.shapeHash !== prevAny.shapeHash)
  );
  if (localMutation || !c.gemini4Family) return null;

  const prevPrompt = prevAny.prompt;
  if (
    c.cacheRead >= C.SHARD_CUT_MIN_TOKENS &&
    c.cacheRead <= C.SHARD_CUT_MAX_TOKENS &&
    prevPrompt > C.SHARD_CUT_MAX_TOKENS
  ) {
    return { pattern: 'prefix_shard_cut', issueRef: '#200026' };
  }
  const promptDelta = c.prompt - prevPrompt;
  if (
    c.cacheRead === 0 &&
    (idleSec === null || idleSec < idleThreshold) &&
    Math.abs(promptDelta - C.SERVER_INJECTION_DELTA_TOKENS) <= C.SERVER_INJECTION_TOLERANCE_TOKENS
  ) {
    return { pattern: 'server_701_injection', issueRef: '#200026' };
  }
  const isNeonOrCarbon = c.gemini4Family === 'Neon' || c.gemini4Family === 'Carbon';
  if (c.cacheRead === 0 && isNeonOrCarbon && idleSec !== null && idleSec <= C.SHORT_GAP_EVICTION_MAX_SECONDS) {
    return { pattern: 'neon_carbon_short_cliff', issueRef: '#1665' };
  }
  if (
    c.cacheRead === 0 &&
    isNeonOrCarbon &&
    idleSec !== null &&
    idleSec >= C.BIMODAL_EVICTION_MIN_SECONDS &&
    idleSec <= C.BIMODAL_EVICTION_MAX_SECONDS
  ) {
    return { pattern: 'neon_carbon_bimodal_3_4m_cliff', issueRef: '#1665' };
  }
  if (c.cacheRead === 0 && idleSec !== null && idleSec <= C.SHORT_GAP_EVICTION_MAX_SECONDS) {
    return { pattern: 'short_gap_eviction', issueRef: '#1665' };
  }
  return null;
}

function prorateUsd(rawUsd, partTokens, totalTokens) {
  if (rawUsd === null || !Number.isFinite(rawUsd) || totalTokens <= 0 || partTokens <= 0) return 0;
  return rawUsd * (partTokens / totalTokens);
}

function numOpt(value, fallback) {
  return Number.isFinite(Number(value)) ? Number(value) : fallback;
}

function parseAttributionConfig(options = {}) {
  return {
    idleMissSeconds: numOpt(options.idleMissSeconds, 300),
    idle1hTtlSeconds: numOpt(options.idle1hTtlSeconds, 3600),
    hitMinCachedShare: numOpt(options.hitMinCachedShare, 0.5),
    compactionShrinkRatio: numOpt(options.compactionShrinkRatio, 0.8),
    unexplainedMinShare: numOpt(options.unexplainedMinShare, 0.35),
    maxExamples: Math.max(0, Number(options.maxExamples ?? 5)),
    gemini4AppendFloorTokens: Number.isFinite(Number(options.gemini4AppendFloorTokens))
      ? Math.max(0, Number(options.gemini4AppendFloorTokens))
      : PROVIDER_QUIRK_CONSTANTS.GEMINI4_APPEND_FLOOR_TOKENS,
    excludeUpstreamBugHeuristics: Boolean(options.excludeUpstreamBugHeuristics),
    optionBetasDisabled: Boolean(
      options.disableExperimentalBetas ||
      options.env?.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS === '1' ||
      options.env?.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS === 'true'
    ),
    claudeCodeVersion: options.claudeCodeVersion || null
  };
}

function createAttributionAccumulator() {
  const bucketState = {};
  for (const name of ATTRIBUTION_BUCKETS) {
    bucketState[name] = { calls: 0, tokens: 0, rawUsd: 0 };
  }
  bucketState.cold_start.subagentCalls = 0;

  return {
    bucketState,
    appendFloorState: { calls: 0, tokens: 0, rawUsd: 0 },
    newTurnDeltaState: { calls: 0, tokens: 0, rawUsd: 0 },
    upstreamEvictionState: { calls: 0, tokens: 0, rawUsd: 0, byPattern: {} },
    actionableResetState: { calls: 0, tokens: 0, rawUsd: 0 },
    likelyLookbackMissState: { calls: 0, tokens: 0, rawUsd: 0 },
    resumeRebuildState: { calls: 0, tokens: 0, rawUsd: 0 },
    claude55MissState: { calls: 0, tokens: 0, cacheCreationTokens: 0, rawUsd: 0 },
    orchestratorThrashState: { calls: 0, tokens: 0, rawUsd: 0 },
    autoModelFallbackState: { calls: 0, tokens: 0, rawUsd: 0, fallbackCreditCalls: 0, fallbackTurnsTotal: 0 },
    fastModeSwitchState: { calls: 0, tokens: 0, rawUsd: 0 },
    routerPingPongState: { events: 0, calls: 0, tokens: 0, rawUsd: 0 },
    truncationLoopState: {
      loops: 0,
      calls: 0,
      maxTokensTurns: 0,
      maxConsecutive: 0,
      uncachedTokens: 0,
      outputTokens: 0,
      rawUsd: 0
    },
    truncationLoopExamples: [],
    truncationSummary: {
      front_slice: { calls: 0, tokens: 0 },
      mid_history_mutation: { calls: 0, tokens: 0 },
      toolset_or_mcp_mutation: { calls: 0, tokens: 0 },
      anthropic_20_block_lookback: { calls: 0, tokens: 0 },
      resume_rebuild: { calls: 0, tokens: 0 },
      compaction_reset: { calls: 0, tokens: 0 }
    },
    subThresholdSummary: {
      sessions: 0,
      calls: 0,
      guidance: 'Consolidate useful static instructions across turns instead of padding prompts with filler.'
    },
    accountingTotals: {
      gemini_inclusive: { calls: 0, promptTokens: 0, cacheReadTokens: 0 },
      openai_inclusive: { calls: 0, promptTokens: 0, cacheReadTokens: 0 },
      anthropic_exclusive: { calls: 0, promptTokens: 0, cacheReadTokens: 0 },
      presplit_exclusive: { calls: 0, promptTokens: 0, cacheReadTokens: 0 }
    },
    totalPromptTokens: 0,
    totalCacheReadTokens: 0,
    totalUncachedTokens: 0,
    unexplainedExamples: [],
    byConv: new Map()
  };
}

function groupCallsByConversation(calls, acc) {
  for (let i = 0; i < calls.length; i++) {
    const norm = normalizeCallRecord(calls[i], i);
    acc.totalUncachedTokens += norm.uncached;
    acc.totalPromptTokens += norm.prompt;
    acc.totalCacheReadTokens += norm.cacheRead;
    const acctAgg = acc.accountingTotals[norm.accounting];
    if (acctAgg) {
      acctAgg.calls += 1;
      acctAgg.promptTokens += norm.prompt;
      acctAgg.cacheReadTokens += norm.cacheRead;
    }
    if (!acc.byConv.has(norm.conv)) acc.byConv.set(norm.conv, []);
    acc.byConv.get(norm.conv).push(norm);
  }
}

function annotateFastHeaderStreamKeys(list) {
  const allTimed = list.every((c) => c.startSec !== null);
  list.sort((a, b) => {
    if (allTimed && a.startSec !== b.startSec) return a.startSec - b.startSec;
    return a.orderIdx - b.orderIdx;
  });

  // Claude Code keeps the fast-mode header on for the rest of the conversation once it is first sent;
  // turning fast mode off or back on later only changes the speed setting, which is not part of the
  // cache key. /compact (and /clear, which starts a new conversation) reset the header state.
  let fastHeaderActive = false;
  for (const c of list) {
    if (c.hadCompactionBefore || c.isCompactSummary || c.isCompactionBoundary) {
      fastHeaderActive = false;
    }
    if (c.speed === 'fast' && !fastHeaderActive) {
      fastHeaderActive = true;
      c.isFirstFastActivation = true;
    }
    c.streamKey = fastHeaderActive ? `${c.baseStreamKey}|fasthdr` : c.baseStreamKey;
  }
}

function flushTruncationRun(currentRun, acc) {
  if (currentRun.length < 2) return [];
  const state = acc.truncationLoopState;
  state.loops += 1;
  state.calls += currentRun.length;
  state.maxConsecutive = Math.max(state.maxConsecutive, currentRun.length);
  let runUncached = 0;
  let runOutput = 0;
  let runUsd = 0;
  for (const item of currentRun) {
    runUncached += item.uncached;
    runOutput += item.outputTokens;
    if (item.uncachedUsd !== null) runUsd += item.uncachedUsd;
  }
  state.uncachedTokens += runUncached;
  state.outputTokens += runOutput;
  state.rawUsd += runUsd;
  acc.truncationLoopExamples.push({
    conv: currentRun[0].conv,
    startIdx: currentRun[0].idx,
    endIdx: currentRun[currentRun.length - 1].idx,
    streak: currentRun.length,
    uncachedTokens: runUncached,
    outputTokens: runOutput,
    model: currentRun[0].model
  });
  return [];
}

function buildTruncationDiagnosis(kind, matchedTok, matchedRatio, prevPrompt, c, isLikelyLookbackMiss) {
  const matchedStr = matchedTok.toLocaleString('en-US');
  const prevStr = prevPrompt.toLocaleString('en-US');
  if (kind === 'compaction_reset') return `compaction rebuild (${matchedStr} matched prefix tok of prior ${prevStr})`;
  if (kind === 'toolset_or_mcp_mutation') {
    return `MCP/toolset or hook mutation invalidated prefix (${matchedStr} matched of prior ${prevStr})`;
  }
  if (kind === 'anthropic_20_block_lookback') {
    return isLikelyLookbackMiss
      ? `likely 20-block lookback miss (${c.appendedPositionsSincePrevCall} appended positions since prev call; ${matchedStr} matched of prior ${prevStr})`
      : `Anthropic 20-block lookback window exceeded (>=20 blocks/tool uses between cache breakpoints; ${matchedStr} matched of prior ${prevStr})`;
  }
  if (kind === 'resume_rebuild') {
    return `session resumed inside TTL rebuilt cold prefix (${matchedStr} matched of prior ${prevStr}; #42338)`;
  }
  if (kind === 'front_slice') return `history sliced at the front (0 matched prefix tokens of prior ${prevStr})`;
  return `history truncated/mutated after ~${matchedStr} matched prefix tokens (${(matchedRatio * 100).toFixed(1)}% of prior ${prevStr})`;
}

function resolveResetClassification(effectiveEviction, isLikelyLookbackMiss, isResumeRebuild) {
  if (effectiveEviction) return 'upstream_provider_eviction';
  if (isLikelyLookbackMiss) return 'likely_lookback_miss';
  if (isResumeRebuild) return 'resume_rebuild';
  return 'actionable_prefix_reset';
}

function resolveTruncationKind(c, hasCompaction, hasToolsetMutation, isLookback, isResumeRebuild) {
  if (hasCompaction) return 'compaction_reset';
  if (hasToolsetMutation) return 'toolset_or_mcp_mutation';
  if (isLookback) return 'anthropic_20_block_lookback';
  if (isResumeRebuild) return 'resume_rebuild';
  return c.cacheRead === 0 ? 'front_slice' : 'mid_history_mutation';
}

function detectResetMeta(c, prevAny, idleSec, idleThreshold) {
  const eviction = classifyUpstreamProviderEviction(c, prevAny, idleSec, idleThreshold);
  const hasCompaction = Boolean(c.hadCompactionBefore || c.isCompactionBoundary || c.isCompactSummary);
  const hasToolsetMutation = Boolean(
    c.hadToolsetChange ||
    c.hadMcpReload ||
    c.hadHookEdit ||
    (c.toolsetHash && prevAny.toolsetHash && c.toolsetHash !== prevAny.toolsetHash)
  );
  const isAnthropic = /claude|anthropic/i.test(String(c.canonicalModelId || c.model || ''));
  const has20BlockSignal =
    Math.max(
      c.contentBlocksSinceBreakpoint,
      c.toolCallsInTurn,
      prevAny.contentBlocksSinceBreakpoint,
      prevAny.toolCallsInTurn
    ) >= 20;
  const is20BlockLookback = isAnthropic && !hasToolsetMutation && !hasCompaction && has20BlockSignal;
  const effectiveEviction =
    eviction ||
    (is20BlockLookback ? { pattern: 'anthropic_20_block_lookback', issueRef: 'anthropic-20-block-lookback' } : null);
  const isLikelyLookbackMiss =
    !effectiveEviction &&
    isAnthropic &&
    !hasToolsetMutation &&
    !hasCompaction &&
    c.appendedPositionsSincePrevCall >= 20;
  const isResumeRebuild = Boolean(c.hadResumeBefore && !hasToolsetMutation && !hasCompaction && !effectiveEviction);

  return {
    effectiveEviction,
    isLikelyLookbackMiss,
    isResumeRebuild,
    truncationKind: resolveTruncationKind(
      c,
      hasCompaction,
      hasToolsetMutation,
      is20BlockLookback || isLikelyLookbackMiss,
      isResumeRebuild
    )
  };
}

function buildUnexplainedResetContext(c, prevAny, idleSec, idleThreshold, truncationSummary) {
  const prevAnyPrompt = prevAny.prompt;
  const matchedPrefixTokens = c.cacheRead;
  const matchedPrefixRatio = prevAnyPrompt > 0 ? Number((c.cacheRead / prevAnyPrompt).toFixed(4)) : 0;
  const { effectiveEviction, isLikelyLookbackMiss, isResumeRebuild, truncationKind } = detectResetMeta(
    c,
    prevAny,
    idleSec,
    idleThreshold
  );
  truncationSummary[truncationKind].calls += 1;
  truncationSummary[truncationKind].tokens += c.uncached;

  return {
    conv: c.conv,
    idx: c.idx,
    idleSec: idleSec === null ? null : Math.round(idleSec),
    prevPrompt: prevAnyPrompt,
    cacheRead: c.cacheRead,
    matchedPrefixTokens,
    matchedPrefixRatio,
    truncationKind,
    diagnosis: buildTruncationDiagnosis(
      truncationKind,
      matchedPrefixTokens,
      matchedPrefixRatio,
      prevAnyPrompt,
      c,
      isLikelyLookbackMiss
    ),
    uncached: c.uncached,
    model: c.model,
    label: c.label,
    classification: resolveResetClassification(effectiveEviction, isLikelyLookbackMiss, isResumeRebuild),
    ...(isLikelyLookbackMiss
      ? {
          attributionStatus: 'heuristic',
          advice: LIKELY_LOOKBACK_MISS_ADVICE,
          appendedPositionsSincePrevCall: c.appendedPositionsSincePrevCall
        }
      : {}),
    ...(isResumeRebuild && !isLikelyLookbackMiss ? { advice: RESUME_REBUILD_ADVICE } : {}),
    evictionPattern: effectiveEviction ? effectiveEviction.pattern : null,
    issueRef: effectiveEviction
      ? effectiveEviction.issueRef
      : isResumeRebuild && !isLikelyLookbackMiss
        ? '#42338'
        : null
  };
}

function classifySwitchedStreamBucket(c, prevSame, prevAnyPrompt, cfg) {
  if (prevSame) {
    const prevSamePrompt = prevSame.prompt;
    const sameIdleSec =
      c.startSec !== null && prevSame.endSec !== null ? Math.max(0, c.startSec - prevSame.endSec) : null;
    const sameIdleThreshold = prevSame.had1hTtl ? cfg.idle1hTtlSeconds : cfg.idleMissSeconds;
    if (prevSamePrompt < c.minCacheableTokens) return 'cold_start';
    if (c.prompt < cfg.compactionShrinkRatio * prevSamePrompt) return 'compaction_rebuild';
    if (sameIdleSec !== null && sameIdleSec >= sameIdleThreshold) return 'idle_ttl_miss';
    return 'model_or_effort_switch';
  }
  if (prevAnyPrompt < c.minCacheableTokens) return 'cold_start';
  const anyHit = prevAnyPrompt > 0 && c.cacheRead / prevAnyPrompt >= cfg.hitMinCachedShare;
  if (!anyHit && c.prompt < cfg.compactionShrinkRatio * prevAnyPrompt) return 'compaction_rebuild';
  return anyHit ? 'incremental_tail' : 'model_or_effort_switch';
}

function classifySameStreamBucket(c, prevAny, cfg, truncationSummary) {
  const prevAnyPrompt = prevAny.prompt;
  if (prevAnyPrompt < c.minCacheableTokens) {
    return { bucket: 'cold_start', resetContext: null, prevRefForFloor: prevAny };
  }
  const hit = prevAnyPrompt > 0 && c.cacheRead / prevAnyPrompt >= cfg.hitMinCachedShare;
  if (!hit && c.prompt < cfg.compactionShrinkRatio * prevAnyPrompt) {
    return { bucket: 'compaction_rebuild', resetContext: null, prevRefForFloor: prevAny };
  }
  if (!hit && c.shapeHash && prevAny.shapeHash && c.shapeHash !== prevAny.shapeHash) {
    return { bucket: 'model_or_effort_switch', resetContext: null, prevRefForFloor: prevAny };
  }

  const idleSec = c.startSec !== null && prevAny.endSec !== null ? Math.max(0, c.startSec - prevAny.endSec) : null;
  const idleThreshold = prevAny.had1hTtl ? cfg.idle1hTtlSeconds : cfg.idleMissSeconds;
  if (!hit && idleSec !== null && idleSec >= idleThreshold) {
    return { bucket: 'idle_ttl_miss', resetContext: null, prevRefForFloor: prevAny };
  }
  const isUnexplainedReset =
    !hit &&
    (idleSec === null || idleSec < idleThreshold) &&
    c.uncached >= Math.max(c.minCacheableTokens, cfg.unexplainedMinShare * prevAnyPrompt);
  if (isUnexplainedReset) {
    return {
      bucket: 'unexplained_prefix_reset',
      resetContext: buildUnexplainedResetContext(c, prevAny, idleSec, idleThreshold, truncationSummary),
      prevRefForFloor: prevAny
    };
  }
  return { bucket: 'incremental_tail', resetContext: null, prevRefForFloor: prevAny };
}

function classifyCallBucket(c, prevAny, lastByKey, cfg, truncationSummary) {
  if (!prevAny) return { bucket: 'cold_start', resetContext: null, prevRefForFloor: null };
  if (c.hadCompactionBefore || c.isCompactSummary || c.isCompactionBoundary) {
    return { bucket: 'compaction_rebuild', resetContext: null, prevRefForFloor: prevAny };
  }

  const prevSame = lastByKey.get(c.streamKey) || null;
  const prevSamePrompt = prevSame ? prevSame.prompt : 0;
  if (prevSame && prevSamePrompt >= c.minCacheableTokens && c.cacheRead / prevSamePrompt >= cfg.hitMinCachedShare) {
    return { bucket: 'incremental_tail', resetContext: null, prevRefForFloor: prevSame };
  }

  if (c.streamKey !== prevAny.streamKey) {
    return {
      bucket: classifySwitchedStreamBucket(c, prevSame, prevAny.prompt, cfg),
      resetContext: null,
      prevRefForFloor: prevAny
    };
  }
  return classifySameStreamBucket(c, prevAny, cfg, truncationSummary);
}

function recordIncrementalTailSplit(c, prevRefForFloor, cfg, acc) {
  let appendFloorTokens = 0;
  if (c.gemini4Family !== null && prevRefForFloor && c.uncached > 0) {
    if (c.uncached <= cfg.gemini4AppendFloorTokens) {
      appendFloorTokens = c.uncached;
    } else if (
      prevRefForFloor.prompt > c.cacheRead &&
      prevRefForFloor.prompt - c.cacheRead <= cfg.gemini4AppendFloorTokens
    ) {
      appendFloorTokens = Math.min(c.uncached, prevRefForFloor.prompt - c.cacheRead);
    }
  }
  const newTurnTokens = c.uncached - appendFloorTokens;
  if (appendFloorTokens > 0) {
    acc.appendFloorState.calls += 1;
    acc.appendFloorState.tokens += appendFloorTokens;
    acc.appendFloorState.rawUsd += prorateUsd(c.uncachedUsd, appendFloorTokens, c.uncached);
  }
  if (newTurnTokens > 0 || appendFloorTokens === 0) {
    acc.newTurnDeltaState.calls += 1;
    acc.newTurnDeltaState.tokens += newTurnTokens;
    acc.newTurnDeltaState.rawUsd += prorateUsd(c.uncachedUsd, newTurnTokens, c.uncached);
  }
}

function recordUnexplainedResetMetrics(c, resetContext, acc) {
  const map = {
    upstream_provider_eviction: acc.upstreamEvictionState,
    likely_lookback_miss: acc.likelyLookbackMissState,
    resume_rebuild: acc.resumeRebuildState,
    actionable_prefix_reset: acc.actionableResetState
  };
  const target = map[resetContext.classification] || acc.actionableResetState;
  target.calls += 1;
  target.tokens += c.uncached;
  if (c.uncachedUsd !== null) target.rawUsd += c.uncachedUsd;
  if (resetContext.classification === 'upstream_provider_eviction') {
    acc.upstreamEvictionState.byPattern[resetContext.evictionPattern] =
      (acc.upstreamEvictionState.byPattern[resetContext.evictionPattern] || 0) + 1;
  }
  acc.unexplainedExamples.push(resetContext);
}

function recordCompactionMissMetrics(c, prevAny, cfg, acc) {
  if (!c.isClaude55 || c.disableExperimentalBetas || cfg.optionBetasDisabled) return;
  const effVersion = c.claudeCodeVersion || cfg.claudeCodeVersion;
  const versionAffected = isVersionAtLeast(effVersion, PROVIDER_QUIRK_CONSTANTS.CLAUDE_55_COMPACT_MISS_MIN_VERSION);
  const idleThreshold = prevAny?.had1hTtl ? cfg.idle1hTtlSeconds : cfg.idleMissSeconds;
  const warmCache =
    !prevAny ||
    c.startSec === null ||
    prevAny.endSec === null ||
    Math.max(0, c.startSec - prevAny.endSec) < idleThreshold;
  const cacheMiss = prevAny ? c.cacheRead < cfg.hitMinCachedShare * prevAny.prompt : c.cacheRead === 0;
  if (versionAffected && warmCache && cacheMiss && c.cacheCreationTokens >= c.minCacheableTokens) {
    acc.claude55MissState.calls += 1;
    acc.claude55MissState.tokens += c.uncached;
    acc.claude55MissState.cacheCreationTokens += c.cacheCreationTokens;
    if (c.uncachedUsd !== null) acc.claude55MissState.rawUsd += c.uncachedUsd;
  }
}

function recordModelSwitchMetrics(c, prevAny, acc) {
  if (c.isFirstFastActivation) {
    acc.fastModeSwitchState.calls += 1;
    acc.fastModeSwitchState.tokens += c.uncached;
    if (c.uncachedUsd !== null) acc.fastModeSwitchState.rawUsd += c.uncachedUsd;
  }
  if (c.isAutoFallback) {
    acc.autoModelFallbackState.calls += 1;
    acc.autoModelFallbackState.tokens += c.uncached;
    if (c.uncachedUsd !== null) acc.autoModelFallbackState.rawUsd += c.uncachedUsd;
    if (c.fallbackCredit === true) acc.autoModelFallbackState.fallbackCreditCalls += 1;
    return;
  }
  const idleSec = c.startSec !== null && prevAny.endSec !== null ? Math.max(0, c.startSec - prevAny.endSec) : null;
  const isOrch =
    isOrchestratorOrWorkerModel(c.model, c.label) || isOrchestratorOrWorkerModel(prevAny.model, prevAny.label);
  const prevPrev = acc.currentPrevPrev;
  const isRapidPingPong = Boolean(
    prevPrev &&
    prevPrev.streamKey === c.streamKey &&
    c.streamKey !== prevAny.streamKey &&
    idleSec !== null &&
    idleSec <= PROVIDER_QUIRK_CONSTANTS.SHORT_GAP_EVICTION_MAX_SECONDS
  );
  if (isOrch || isRapidPingPong) {
    acc.orchestratorThrashState.calls += 1;
    acc.orchestratorThrashState.tokens += c.uncached;
    if (c.uncachedUsd !== null) acc.orchestratorThrashState.rawUsd += c.uncachedUsd;
  }
}

function recordRouterPingPong(c, recentTurnStreams, routerPingPongState) {
  if (recentTurnStreams.length < 2) return;
  let sawDifferent = false;
  let detourEntry = null;
  for (let k = recentTurnStreams.length - 1; k >= Math.max(0, recentTurnStreams.length - 5); k -= 1) {
    const item = recentTurnStreams[k];
    if (item.streamKey !== c.streamKey) {
      sawDifferent = true;
      if (!detourEntry) detourEntry = item;
    } else if (sawDifferent) {
      const refPrompt = Math.max(Number(detourEntry?.prompt || 0), Number(item.prompt || 0));
      if (refPrompt >= 50_000) {
        routerPingPongState.events += 1;
        routerPingPongState.calls += 1;
        routerPingPongState.tokens += Number(detourEntry?.uncached || c.uncached || 0);
        if (detourEntry?.uncachedUsd !== null && detourEntry?.uncachedUsd !== undefined) {
          routerPingPongState.rawUsd += Number(detourEntry.uncachedUsd || 0);
        }
      }
      break;
    }
  }
}

function processConversationCalls(list, cfg, acc) {
  annotateFastHeaderStreamKeys(list);
  let prevAny = null;
  acc.currentPrevPrev = null;
  let subThresholdCount = 0;
  let currentTruncationRun = [];
  const recentTurnStreams = [];
  const lastByKey = new Map();

  for (const c of list) {
    if (c.isAutoFallback) acc.autoModelFallbackState.fallbackTurnsTotal += 1;
    if (c.stopReason === 'max_tokens') {
      acc.truncationLoopState.maxTokensTurns += 1;
      currentTruncationRun.push(c);
    } else {
      currentTruncationRun = flushTruncationRun(currentTruncationRun, acc);
    }
    if (c.prompt > 0 && c.prompt < c.minCacheableTokens) subThresholdCount += 1;

    const { bucket, resetContext, prevRefForFloor } = classifyCallBucket(
      c,
      prevAny,
      lastByKey,
      cfg,
      acc.truncationSummary
    );
    if (!prevAny && c.isSubagent) acc.bucketState.cold_start.subagentCalls += 1;

    acc.bucketState[bucket].calls += 1;
    acc.bucketState[bucket].tokens += c.uncached;
    if (c.uncachedUsd !== null) acc.bucketState[bucket].rawUsd += c.uncachedUsd;

    if (bucket === 'incremental_tail') recordIncrementalTailSplit(c, prevRefForFloor, cfg, acc);
    if (bucket === 'unexplained_prefix_reset' && resetContext) recordUnexplainedResetMetrics(c, resetContext, acc);
    if (bucket === 'compaction_rebuild') recordCompactionMissMetrics(c, prevAny, cfg, acc);
    if (bucket === 'model_or_effort_switch' && prevAny) recordModelSwitchMetrics(c, prevAny, acc);

    recordRouterPingPong(c, recentTurnStreams, acc.routerPingPongState);
    recentTurnStreams.push({
      streamKey: c.streamKey,
      prompt: c.prompt,
      uncached: c.uncached,
      uncachedUsd: c.uncachedUsd
    });
    if (recentTurnStreams.length > 6) recentTurnStreams.shift();

    acc.currentPrevPrev = prevAny;
    prevAny = c;
    lastByKey.set(c.streamKey, c);
  }

  flushTruncationRun(currentTruncationRun, acc);
  if (subThresholdCount >= 3) {
    acc.subThresholdSummary.sessions += 1;
    acc.subThresholdSummary.calls += subThresholdCount;
  }
}

function enrichModelSwitchBucket(outBucket, acc) {
  if (acc.orchestratorThrashState.calls > 0) {
    outBucket.orchestratorThrash = {
      calls: acc.orchestratorThrashState.calls,
      tokens: acc.orchestratorThrashState.tokens,
      estimatedUsd: Number(acc.orchestratorThrashState.rawUsd.toFixed(2)),
      issueRef: '#1638',
      guidance: ORCHESTRATOR_THRASH_GUIDANCE
    };
  }
  if (acc.routerPingPongState.events > 0) {
    outBucket.routerPingPong = {
      events: acc.routerPingPongState.events,
      calls: acc.routerPingPongState.calls,
      tokens: acc.routerPingPongState.tokens,
      estimatedUsd: Number(acc.routerPingPongState.rawUsd.toFixed(2)),
      guidance:
        'Use a subagent for side questions instead of switching models/effort mid-thread (avoids prefix invalidation).'
    };
  }
  if (acc.fastModeSwitchState.calls > 0) {
    outBucket.fastModeSwitches = {
      calls: acc.fastModeSwitchState.calls,
      tokens: acc.fastModeSwitchState.tokens,
      estimatedUsd: Number(acc.fastModeSwitchState.rawUsd.toFixed(2)),
      guidance:
        'Toggling /fast mid-session changes the Anthropic beta header and invalidates the prompt cache; keep fast mode fixed during a warm session.'
    };
  }
  if (acc.autoModelFallbackState.calls > 0) {
    outBucket.autoModelFallbacks = {
      calls: acc.autoModelFallbackState.calls,
      tokens: acc.autoModelFallbackState.tokens,
      fallbackCreditCalls: acc.autoModelFallbackState.fallbackCreditCalls,
      estimatedUsd: Number(acc.autoModelFallbackState.rawUsd.toFixed(2)),
      attributionStatus: 'provider_fallback',
      guidance: AUTO_MODEL_FALLBACK_GUIDANCE
    };
  }
}

function enrichBucketOutput(name, outBucket, b, acc, maxExamples) {
  const shareOf = (tokens) => (b.tokens > 0 ? Number(((tokens / b.tokens) * 100).toFixed(1)) : 0);
  if (name === 'cold_start') outBucket.subagentCalls = b.subagentCalls;
  if (name === 'incremental_tail') {
    outBucket.subBuckets = {
      provider_append_floor: {
        calls: acc.appendFloorState.calls,
        tokens: acc.appendFloorState.tokens,
        shareOfBucketPct: shareOf(acc.appendFloorState.tokens),
        estimatedUsd: Number(acc.appendFloorState.rawUsd.toFixed(2)),
        attributionStatus: 'attributed_to_upstream'
      },
      new_turn_delta: {
        calls: acc.newTurnDeltaState.calls,
        tokens: acc.newTurnDeltaState.tokens,
        shareOfBucketPct: shareOf(acc.newTurnDeltaState.tokens),
        estimatedUsd: Number(acc.newTurnDeltaState.rawUsd.toFixed(2))
      }
    };
  }
  if (name === 'compaction_rebuild' && acc.claude55MissState.calls > 0) {
    outBucket.claude55CompactCacheMiss = {
      calls: acc.claude55MissState.calls,
      tokens: acc.claude55MissState.tokens,
      cacheCreationTokens: acc.claude55MissState.cacheCreationTokens,
      estimatedUsd: Number(acc.claude55MissState.rawUsd.toFixed(2)),
      issueRef: '#99624',
      guidance: CLAUDE_55_COMPACT_GUIDANCE
    };
  }
  if (name === 'model_or_effort_switch') enrichModelSwitchBucket(outBucket, acc);
  if (name === 'unexplained_prefix_reset') {
    outBucket.likelyCauses = [...UNEXPLAINED_RESET_LIKELY_CAUSES];
    outBucket.subBuckets = {
      upstream_provider_eviction: {
        calls: acc.upstreamEvictionState.calls,
        tokens: acc.upstreamEvictionState.tokens,
        shareOfBucketPct: shareOf(acc.upstreamEvictionState.tokens),
        estimatedUsd: Number(acc.upstreamEvictionState.rawUsd.toFixed(2)),
        byPattern: { ...acc.upstreamEvictionState.byPattern },
        attributionStatus: 'attributed_to_upstream',
        advice: UPSTREAM_EVICTION_ADVICE
      },
      actionable_prefix_reset: {
        calls: acc.actionableResetState.calls,
        tokens: acc.actionableResetState.tokens,
        shareOfBucketPct: shareOf(acc.actionableResetState.tokens),
        estimatedUsd: Number(acc.actionableResetState.rawUsd.toFixed(2))
      },
      likely_lookback_miss: {
        calls: acc.likelyLookbackMissState.calls,
        tokens: acc.likelyLookbackMissState.tokens,
        shareOfBucketPct: shareOf(acc.likelyLookbackMissState.tokens),
        estimatedUsd: Number(acc.likelyLookbackMissState.rawUsd.toFixed(2)),
        classification: 'likely_lookback_miss',
        attributionStatus: 'heuristic',
        advice: LIKELY_LOOKBACK_MISS_ADVICE
      },
      resume_rebuild: {
        calls: acc.resumeRebuildState.calls,
        tokens: acc.resumeRebuildState.tokens,
        shareOfBucketPct: shareOf(acc.resumeRebuildState.tokens),
        estimatedUsd: Number(acc.resumeRebuildState.rawUsd.toFixed(2)),
        classification: 'resume_rebuild',
        issueRef: '#42338',
        advice: RESUME_REBUILD_ADVICE
      }
    };
    if (acc.resumeRebuildState.calls > 0) outBucket.resumeRebuild = outBucket.subBuckets.resume_rebuild;
    outBucket.truncationSummary = acc.truncationSummary;
    outBucket.examples = acc.unexplainedExamples.sort((a, b2) => b2.uncached - a.uncached).slice(0, maxExamples);
  }
}

function buildProviderQuirksOutput(acc, truncationLoops, cfg) {
  return {
    provider_append_floor: {
      calls: acc.appendFloorState.calls,
      tokens: acc.appendFloorState.tokens,
      estimatedUsd: Number(acc.appendFloorState.rawUsd.toFixed(2)),
      floorTokens: cfg.gemini4AppendFloorTokens,
      attributionStatus: 'attributed_to_upstream'
    },
    upstream_provider_eviction: {
      calls: acc.upstreamEvictionState.calls,
      tokens: acc.upstreamEvictionState.tokens,
      estimatedUsd: Number(acc.upstreamEvictionState.rawUsd.toFixed(2)),
      byPattern: { ...acc.upstreamEvictionState.byPattern },
      attributionStatus: 'attributed_to_upstream',
      advice: UPSTREAM_EVICTION_ADVICE
    },
    claude55_compact_cache_miss: {
      calls: acc.claude55MissState.calls,
      tokens: acc.claude55MissState.tokens,
      cacheCreationTokens: acc.claude55MissState.cacheCreationTokens,
      estimatedUsd: Number(acc.claude55MissState.rawUsd.toFixed(2)),
      issueRef: '#99624',
      guidance: CLAUDE_55_COMPACT_GUIDANCE
    },
    orchestrator_thrash: {
      calls: acc.orchestratorThrashState.calls,
      tokens: acc.orchestratorThrashState.tokens,
      estimatedUsd: Number(acc.orchestratorThrashState.rawUsd.toFixed(2)),
      issueRef: '#1638',
      guidance: ORCHESTRATOR_THRASH_GUIDANCE
    },
    router_ping_pong: {
      events: acc.routerPingPongState.events,
      calls: acc.routerPingPongState.calls,
      tokens: acc.routerPingPongState.tokens,
      estimatedUsd: Number(acc.routerPingPongState.rawUsd.toFixed(2)),
      guidance: 'Use a subagent for side questions instead of A->B->A model/effort detours mid-thread.'
    },
    fast_mode_switches: {
      calls: acc.fastModeSwitchState.calls,
      tokens: acc.fastModeSwitchState.tokens,
      estimatedUsd: Number(acc.fastModeSwitchState.rawUsd.toFixed(2)),
      guidance:
        'Toggling /fast mid-session changes the Anthropic beta header and invalidates the prompt cache; keep fast mode fixed during a warm session.'
    },
    resume_rebuild: {
      calls: acc.resumeRebuildState.calls,
      tokens: acc.resumeRebuildState.tokens,
      estimatedUsd: Number(acc.resumeRebuildState.rawUsd.toFixed(2)),
      issueRef: '#42338',
      advice: RESUME_REBUILD_ADVICE
    },
    truncation_loops: truncationLoops,
    auto_model_fallbacks: {
      calls: acc.autoModelFallbackState.calls,
      fallbackTurnsTotal: acc.autoModelFallbackState.fallbackTurnsTotal,
      tokens: acc.autoModelFallbackState.tokens,
      fallbackCreditCalls: acc.autoModelFallbackState.fallbackCreditCalls,
      estimatedUsd: Number(acc.autoModelFallbackState.rawUsd.toFixed(2)),
      attributionStatus: 'provider_fallback',
      guidance: AUTO_MODEL_FALLBACK_GUIDANCE
    }
  };
}

function buildAttributionReportOutput(acc, cfg) {
  let reconciledSumTokens = 0;
  const buckets = {};
  for (const name of ATTRIBUTION_BUCKETS) {
    const b = acc.bucketState[name];
    reconciledSumTokens += b.tokens;
    const outBucket = {
      calls: b.calls,
      tokens: b.tokens,
      sharePct: acc.totalUncachedTokens > 0 ? Number(((b.tokens / acc.totalUncachedTokens) * 100).toFixed(1)) : 0,
      estimatedUsd: Number(b.rawUsd.toFixed(2))
    };
    enrichBucketOutput(name, outBucket, b, acc, cfg.maxExamples);
    buckets[name] = outBucket;
  }

  const byAccounting = {};
  for (const [mode, agg] of Object.entries(acc.accountingTotals)) {
    byAccounting[mode] = {
      calls: agg.calls,
      promptTokens: agg.promptTokens,
      cacheReadTokens: agg.cacheReadTokens,
      hitRate: agg.promptTokens > 0 ? Number((agg.cacheReadTokens / agg.promptTokens).toFixed(4)) : null
    };
  }

  const appendFloorTokens = acc.appendFloorState.tokens;
  const upstreamEvictionTokens = acc.upstreamEvictionState.tokens;
  // appendFloorTokens are incremental_tail turns, not reset/eviction waste; keep separate from waste totals.
  const detectedUpstreamTokens = upstreamEvictionTokens;
  const excludedUpstreamTokens = cfg.excludeUpstreamBugHeuristics ? detectedUpstreamTokens : 0;
  const baseActionableWasteTokens =
    acc.bucketState.idle_ttl_miss.tokens +
    acc.bucketState.model_or_effort_switch.tokens +
    acc.actionableResetState.tokens +
    acc.likelyLookbackMissState.tokens +
    acc.resumeRebuildState.tokens;
  const grossWasteTokens = baseActionableWasteTokens + detectedUpstreamTokens;
  const actionableWasteTokens = cfg.excludeUpstreamBugHeuristics ? baseActionableWasteTokens : grossWasteTokens;
  const excludedUpstreamSharePct =
    acc.totalUncachedTokens > 0 ? Number(((excludedUpstreamTokens / acc.totalUncachedTokens) * 100).toFixed(1)) : 0;
  const highUpstreamExclusionShare =
    cfg.excludeUpstreamBugHeuristics &&
    acc.totalUncachedTokens >= 4096 &&
    excludedUpstreamTokens / acc.totalUncachedTokens > 0.5;
  const notices = [];
  if (highUpstreamExclusionShare) {
    notices.push({
      code: 'HIGH_UPSTREAM_EXCLUSION_SHARE',
      excludedUpstreamTokens,
      totalUncachedTokens: acc.totalUncachedTokens,
      excludedUpstreamSharePct,
      message: `${excludedUpstreamSharePct}% of uncached input tokens (${excludedUpstreamTokens.toLocaleString('en-US')} / ${acc.totalUncachedTokens.toLocaleString('en-US')}) were attributed to upstream heuristic patterns (<=60s, 150-260s, 701+/-25, shard-cut, append-floor). Heuristic exclusion >50% may mask real prompt-prefix churn.`
    });
  }

  const truncationLoops = {
    loops: acc.truncationLoopState.loops,
    calls: acc.truncationLoopState.calls,
    maxTokensTurns: acc.truncationLoopState.maxTokensTurns,
    maxConsecutive: acc.truncationLoopState.maxConsecutive,
    uncachedTokens: acc.truncationLoopState.uncachedTokens,
    outputTokens: acc.truncationLoopState.outputTokens,
    estimatedUsd: Number(acc.truncationLoopState.rawUsd.toFixed(2)),
    guidance: TRUNCATION_LOOP_GUIDANCE,
    examples: acc.truncationLoopExamples
      .sort((a, b) => b.streak - a.streak || b.uncachedTokens - a.uncachedTokens)
      .slice(0, cfg.maxExamples)
  };

  return {
    totalUncachedTokens: acc.totalUncachedTokens,
    reconciledSumTokens,
    reconciliationDeltaTokens: acc.totalUncachedTokens - reconciledSumTokens,
    buckets,
    providerQuirks: buildProviderQuirksOutput(acc, truncationLoops, cfg),
    truncationLoops,
    wasteSummary: {
      attributionStatus: 'attributed_to_upstream',
      upstreamExclusionApplied: cfg.excludeUpstreamBugHeuristics,
      grossWasteTokens,
      detectedUpstreamTokens,
      excludedUpstreamTokens,
      actionableWasteTokens,
      appendFloorTokens,
      upstreamEvictionTokens,
      evictionByPattern: { ...acc.upstreamEvictionState.byPattern },
      excludedUpstreamSharePct,
      highUpstreamExclusionShare
    },
    notices,
    subThresholdSummary: acc.subThresholdSummary,
    normalizedHitRate: {
      totalPromptTokens: acc.totalPromptTokens,
      cacheReadTokens: acc.totalCacheReadTokens,
      uncachedTokens: acc.totalUncachedTokens,
      hitRate: acc.totalPromptTokens > 0 ? Number((acc.totalCacheReadTokens / acc.totalPromptTokens).toFixed(4)) : null,
      byAccounting
    }
  };
}

/**
 * Partitions every model call in `calls` into exactly one mutually exclusive bucket so
 * `reconciledSumTokens === totalUncachedTokens` (`reconciliationDeltaTokens === 0`).
 */
export function attributeUncachedTokens(calls = [], options = {}) {
  const cfg = parseAttributionConfig(options);
  const acc = createAttributionAccumulator();
  groupCallsByConversation(calls, acc);
  for (const list of acc.byConv.values()) {
    processConversationCalls(list, cfg, acc);
  }
  return buildAttributionReportOutput(acc, cfg);
}

export default {
  PROVIDER_QUIRK_CONSTANTS,
  ATTRIBUTION_BUCKETS,
  UNEXPLAINED_RESET_LIKELY_CAUSES,
  normalizeCacheTokenAccounting,
  computeNormalizedCacheHitRate,
  attributeUncachedTokens
};
