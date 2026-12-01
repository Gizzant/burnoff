/**
 * @file src/config/uncached-attribution.mjs
 * Mutually exclusive 6-bucket uncached-token partitioner for session transcripts,
 * enforcing strict 100% reconciliation (`reconciliationDeltaTokens === 0`).
 */

import { valuateCall } from './pricing.mjs';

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
  const isGemini4 = /gemini[-\s]?4\b|gemini-4-|gemini-pro-orchestrator-|orchestrator \(/.test(s);
  if (!isGemini4) return null;
  for (const f of ['Neon', 'Carbon', 'Hydrogen', 'Argon']) {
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
  const m = String(ver).trim().match(/(\d+)\.(\d+)\.(\d+)/);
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
  const openAiCached = Number(
    raw.prompt_tokens_details?.cached_tokens ?? raw.input_tokens_details?.cached_tokens
  );
  const isOpenAiInclusive =
    raw.prompt_tokens !== undefined ||
    raw.prompt_tokens_details?.cached_tokens !== undefined ||
    raw.input_tokens_details?.cached_tokens !== undefined;
  const isGeminiInclusive =
    raw.promptTokenCount !== undefined || raw.prompt_token_count !== undefined;
  const isInclusive =
    raw.promptTokenAccounting === 'inclusive' || isGeminiInclusive || isOpenAiInclusive;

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
  const genericWrite = readNum(raw, [
    'cacheCreationTokens',
    'cacheCreationInputTokens',
    'cache_creation_input_tokens'
  ]);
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

const isInclusiveAccounting = (accounting) =>
  accounting === 'gemini_inclusive' || accounting === 'openai_inclusive';

function normalizeCallRecord(raw = {}, orderIdx = 0) {
  const preAcct = normalizeCacheTokenAccounting(raw);
  const valInput = isInclusiveAccounting(preAcct.accounting)
    ? { ...raw, uncachedTokens: preAcct.uncached, cachedTokens: preAcct.cacheRead, promptTokens: preAcct.totalPrompt }
    : raw;
  const val = valuateCall(valInput);
  const acct = normalizeCacheTokenAccounting(raw, val.card.modelId);
  const uncached = isInclusiveAccounting(preAcct.accounting)
    ? preAcct.uncached
    : (val.uncachedTokens + val.write5mTokens + val.write1hTokens);
  const cacheRead = isInclusiveAccounting(preAcct.accounting)
    ? preAcct.cacheRead
    : val.cachedTokens;
  const prompt = uncached + cacheRead;
  const startSec = toSec(raw);
  const endSec = (typeof raw.end === 'number' && Number.isFinite(raw.end)) ? raw.end : startSec;
  const uncachedUsd = (val.card.unmappedModel || val.inputUncachedUsd === null)
    ? null
    : (val.inputUncachedUsd + (val.cacheWriteTotalUsd || 0));
  const model = raw.model || raw.modelId || val.card.rawModel || 'unknown';
  const label = raw.label || null;
  const effort = String(
    raw.effort ?? raw.reasoning_effort ?? raw.reasoningEffort ?? raw.thinking_level ?? ''
  )
    .trim()
    .toLowerCase();
  const speed = String(raw.speed ?? raw.usage?.speed ?? '').trim().toLowerCase();
  const baseStreamKey = `${raw.model || raw.modelId || ''}|${raw.label || ''}|${effort}`;
  const gemini4Family = detectGemini4Family(val.card.modelId) || detectGemini4Family(label) || detectGemini4Family(model);
  const cacheCreationTokens = val.write5mTokens + val.write1hTokens;
  const stopReason = String(raw.stopReason ?? raw.stop_reason ?? '').trim().toLowerCase() || null;
  const outputTokens = Math.max(0, Number(raw.outputTokens ?? raw.output_tokens ?? 0) || 0);
  const requestedModel = String(raw.requestedModel ?? raw.requested_model ?? '').trim() || null;
  const fallbackCredit =
    typeof raw.fallbackCredit === 'boolean'
      ? raw.fallbackCredit
      : (typeof raw.fallback_credit === 'boolean' ? raw.fallback_credit : null);
  const requestedNorm = (requestedModel || '').toLowerCase();
  const actualNorm = String(model || '').trim().toLowerCase();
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
      String(raw.switchSource || raw.source || '').trim().toLowerCase() === 'auto' ||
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

/**
 * Partitions every model call in `calls` into exactly one mutually exclusive bucket so
 * `reconciledSumTokens === totalUncachedTokens` (`reconciliationDeltaTokens === 0`).
 */
export function attributeUncachedTokens(calls = [], options = {}) {
  const idleMissSeconds = Number.isFinite(Number(options.idleMissSeconds)) ? Number(options.idleMissSeconds) : 300;
  const idle1hTtlSeconds = Number.isFinite(Number(options.idle1hTtlSeconds)) ? Number(options.idle1hTtlSeconds) : 3600;
  const hitMinCachedShare = Number.isFinite(Number(options.hitMinCachedShare)) ? Number(options.hitMinCachedShare) : 0.50;
  const compactionShrinkRatio = Number.isFinite(Number(options.compactionShrinkRatio)) ? Number(options.compactionShrinkRatio) : 0.80;
  const unexplainedMinShare = Number.isFinite(Number(options.unexplainedMinShare)) ? Number(options.unexplainedMinShare) : 0.35;
  const maxExamples = Math.max(0, Number(options.maxExamples ?? 5));
  const gemini4AppendFloorTokens = Number.isFinite(Number(options.gemini4AppendFloorTokens))
    ? Math.max(0, Number(options.gemini4AppendFloorTokens))
    : PROVIDER_QUIRK_CONSTANTS.GEMINI4_APPEND_FLOOR_TOKENS;

  const bucketState = {};
  for (const name of ATTRIBUTION_BUCKETS) {
    bucketState[name] = { calls: 0, tokens: 0, rawUsd: 0 };
  }
  bucketState.cold_start.subagentCalls = 0;

  const appendFloorState = { calls: 0, tokens: 0, rawUsd: 0 };
  const newTurnDeltaState = { calls: 0, tokens: 0, rawUsd: 0 };
  const upstreamEvictionState = { calls: 0, tokens: 0, rawUsd: 0, byPattern: {} };
  const actionableResetState = { calls: 0, tokens: 0, rawUsd: 0 };
  const likelyLookbackMissState = { calls: 0, tokens: 0, rawUsd: 0 };
  const resumeRebuildState = { calls: 0, tokens: 0, rawUsd: 0 };
  const claude55MissState = { calls: 0, tokens: 0, cacheCreationTokens: 0, rawUsd: 0 };
  const orchestratorThrashState = { calls: 0, tokens: 0, rawUsd: 0 };
  const autoModelFallbackState = {
    calls: 0,
    tokens: 0,
    rawUsd: 0,
    fallbackCreditCalls: 0,
    fallbackTurnsTotal: 0
  };
  const fastModeSwitchState = { calls: 0, tokens: 0, rawUsd: 0 };
  const routerPingPongState = { events: 0, calls: 0, tokens: 0, rawUsd: 0 };
  const truncationLoopState = {
    loops: 0,
    calls: 0,
    maxTokensTurns: 0,
    maxConsecutive: 0,
    uncachedTokens: 0,
    outputTokens: 0,
    rawUsd: 0
  };
  const truncationLoopExamples = [];
  const truncationSummary = {
    front_slice: { calls: 0, tokens: 0 },
    mid_history_mutation: { calls: 0, tokens: 0 },
    toolset_or_mcp_mutation: { calls: 0, tokens: 0 },
    anthropic_20_block_lookback: { calls: 0, tokens: 0 },
    resume_rebuild: { calls: 0, tokens: 0 },
    compaction_reset: { calls: 0, tokens: 0 }
  };
  const subThresholdSummary = {
    sessions: 0,
    calls: 0,
    guidance: 'Consolidate useful static instructions across turns instead of padding prompts with filler.'
  };
  const accountingTotals = {
    gemini_inclusive: { calls: 0, promptTokens: 0, cacheReadTokens: 0 },
    openai_inclusive: { calls: 0, promptTokens: 0, cacheReadTokens: 0 },
    anthropic_exclusive: { calls: 0, promptTokens: 0, cacheReadTokens: 0 },
    presplit_exclusive: { calls: 0, promptTokens: 0, cacheReadTokens: 0 }
  };
  let totalPromptTokens = 0;
  let totalCacheReadTokens = 0;
  const unexplainedExamples = [];

  const byConv = new Map();
  let totalUncachedTokens = 0;
  for (let i = 0; i < calls.length; i++) {
    const norm = normalizeCallRecord(calls[i], i);
    totalUncachedTokens += norm.uncached;
    totalPromptTokens += norm.prompt;
    totalCacheReadTokens += norm.cacheRead;
    const acctAgg = accountingTotals[norm.accounting];
    if (acctAgg) {
      acctAgg.calls += 1;
      acctAgg.promptTokens += norm.prompt;
      acctAgg.cacheReadTokens += norm.cacheRead;
    }
    if (!byConv.has(norm.conv)) byConv.set(norm.conv, []);
    byConv.get(norm.conv).push(norm);
  }

  for (const list of byConv.values()) {
    const allTimed = list.every((c) => c.startSec !== null);
    list.sort((a, b) => {
      if (allTimed && a.startSec !== b.startSec) return a.startSec - b.startSec;
      return a.orderIdx - b.orderIdx;
    });

    let prevAny = null;
    let prevPrevAny = null;
    let subThresholdCount = 0;
    let currentTruncationRun = [];
    const flushTruncationRun = () => {
      if (currentTruncationRun.length >= 2) {
        truncationLoopState.loops += 1;
        truncationLoopState.calls += currentTruncationRun.length;
        truncationLoopState.maxConsecutive = Math.max(
          truncationLoopState.maxConsecutive,
          currentTruncationRun.length
        );
        let runUncached = 0;
        let runOutput = 0;
        let runUsd = 0;
        for (const item of currentTruncationRun) {
          runUncached += item.uncached;
          runOutput += item.outputTokens;
          if (item.uncachedUsd !== null) runUsd += item.uncachedUsd;
        }
        truncationLoopState.uncachedTokens += runUncached;
        truncationLoopState.outputTokens += runOutput;
        truncationLoopState.rawUsd += runUsd;
        truncationLoopExamples.push({
          conv: currentTruncationRun[0].conv,
          startIdx: currentTruncationRun[0].idx,
          endIdx: currentTruncationRun[currentTruncationRun.length - 1].idx,
          streak: currentTruncationRun.length,
          uncachedTokens: runUncached,
          outputTokens: runOutput,
          model: currentTruncationRun[0].model
        });
      }
      currentTruncationRun = [];
    };
    const recentTurnStreams = [];
    const lastByKey = new Map();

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

    for (const c of list) {
      if (c.isAutoFallback) {
        autoModelFallbackState.fallbackTurnsTotal += 1;
      }
      if (c.stopReason === 'max_tokens') {
        truncationLoopState.maxTokensTurns += 1;
        currentTruncationRun.push(c);
      } else {
        flushTruncationRun();
      }
      if (c.prompt > 0 && c.prompt < c.minCacheableTokens) {
        subThresholdCount += 1;
      }
      let bucket = 'incremental_tail';
      let resetContext = null;
      let prevRefForFloor = prevAny;

      if (!prevAny) {
        bucket = 'cold_start';
        if (c.isSubagent) bucketState.cold_start.subagentCalls += 1;
      } else if (c.hadCompactionBefore || c.isCompactSummary || c.isCompactionBoundary) {
        bucket = 'compaction_rebuild';
      } else {
        const prevSame = lastByKey.get(c.streamKey) || null;
        const prevSamePrompt = prevSame ? prevSame.prompt : 0;
        const prevAnyPrompt = prevAny.prompt;
        const sameHit = Boolean(
          prevSame &&
          prevSamePrompt >= c.minCacheableTokens &&
          (c.cacheRead / prevSamePrompt) >= hitMinCachedShare
        );

        if (sameHit) {
          bucket = 'incremental_tail';
          prevRefForFloor = prevSame;
        } else if (c.streamKey !== prevAny.streamKey) {
          if (prevSame) {
            const sameIdleSec = (c.startSec !== null && prevSame.endSec !== null)
              ? Math.max(0, c.startSec - prevSame.endSec)
              : null;
            const sameIdleThreshold = prevSame.had1hTtl ? idle1hTtlSeconds : idleMissSeconds;
            if (prevSamePrompt < c.minCacheableTokens) {
              bucket = 'cold_start';
            } else if (c.prompt < compactionShrinkRatio * prevSamePrompt) {
              bucket = 'compaction_rebuild';
            } else if (sameIdleSec !== null && sameIdleSec >= sameIdleThreshold) {
              bucket = 'idle_ttl_miss';
            } else {
              bucket = 'model_or_effort_switch';
            }
          } else {
            if (prevAnyPrompt < c.minCacheableTokens) {
              bucket = 'cold_start';
            } else {
              const anyHit = prevAnyPrompt > 0 && (c.cacheRead / prevAnyPrompt) >= hitMinCachedShare;
              if (!anyHit && c.prompt < compactionShrinkRatio * prevAnyPrompt) {
                bucket = 'compaction_rebuild';
              } else if (!anyHit) {
                bucket = 'model_or_effort_switch';
              } else {
                bucket = 'incremental_tail';
              }
            }
          }
        } else {
          if (prevAnyPrompt < c.minCacheableTokens) {
            bucket = 'cold_start';
          } else {
            const hit = prevAnyPrompt > 0 && (c.cacheRead / prevAnyPrompt) >= hitMinCachedShare;
            if (!hit && c.prompt < compactionShrinkRatio * prevAnyPrompt) {
              bucket = 'compaction_rebuild';
            } else if (!hit && c.shapeHash && prevAny.shapeHash && c.shapeHash !== prevAny.shapeHash) {
              bucket = 'model_or_effort_switch';
            } else {
              const idleSec = (c.startSec !== null && prevAny.endSec !== null)
                ? Math.max(0, c.startSec - prevAny.endSec)
                : null;
              const idleThreshold = prevAny.had1hTtl ? idle1hTtlSeconds : idleMissSeconds;
              if (!hit && idleSec !== null && idleSec >= idleThreshold) {
                bucket = 'idle_ttl_miss';
              } else if (
                !hit &&
                (idleSec === null || idleSec < idleThreshold) &&
                c.uncached >= Math.max(c.minCacheableTokens, unexplainedMinShare * prevAnyPrompt)
              ) {
                bucket = 'unexplained_prefix_reset';
                const eviction = classifyUpstreamProviderEviction(c, prevAny, idleSec, idleThreshold);
                const matchedPrefixTokens = c.cacheRead;
                const matchedPrefixRatio = prevAnyPrompt > 0
                  ? Number((c.cacheRead / prevAnyPrompt).toFixed(4))
                  : 0;
                const hasToolsetMutation = Boolean(
                  c.hadToolsetChange ||
                    c.hadMcpReload ||
                    c.hadHookEdit ||
                    (c.toolsetHash && prevAny.toolsetHash && c.toolsetHash !== prevAny.toolsetHash)
                );
                const isAnthropicModel = /claude|anthropic/i.test(String(c.canonicalModelId || c.model || ''));
                const is20BlockLookback = Boolean(
                  isAnthropicModel &&
                    !hasToolsetMutation &&
                    !(c.hadCompactionBefore || c.isCompactionBoundary || c.isCompactSummary) &&
                    (c.contentBlocksSinceBreakpoint >= 20 ||
                      c.toolCallsInTurn >= 20 ||
                      (prevAny && (prevAny.contentBlocksSinceBreakpoint >= 20 || prevAny.toolCallsInTurn >= 20)))
                );
                const effectiveEviction =
                  eviction ||
                  (is20BlockLookback
                    ? { pattern: 'anthropic_20_block_lookback', issueRef: 'anthropic-20-block-lookback' }
                    : null);
                const isLikelyLookbackMiss = Boolean(
                  !effectiveEviction &&
                    isAnthropicModel &&
                    !hasToolsetMutation &&
                    !(c.hadCompactionBefore || c.isCompactionBoundary || c.isCompactSummary) &&
                    c.appendedPositionsSincePrevCall >= 20
                );
                const isResumeRebuild = Boolean(
                  c.hadResumeBefore &&
                    !hasToolsetMutation &&
                    !(c.hadCompactionBefore || c.isCompactionBoundary || c.isCompactSummary) &&
                    !effectiveEviction
                );
                const truncationKind = (c.hadCompactionBefore || c.isCompactionBoundary || c.isCompactSummary)
                  ? 'compaction_reset'
                  : hasToolsetMutation
                    ? 'toolset_or_mcp_mutation'
                    : (is20BlockLookback || isLikelyLookbackMiss)
                      ? 'anthropic_20_block_lookback'
                      : isResumeRebuild
                        ? 'resume_rebuild'
                        : c.cacheRead === 0
                          ? 'front_slice'
                          : 'mid_history_mutation';
                const diagnosis = truncationKind === 'compaction_reset'
                  ? `compaction rebuild (${matchedPrefixTokens.toLocaleString('en-US')} matched prefix tok of prior ${prevAnyPrompt.toLocaleString('en-US')})`
                  : truncationKind === 'toolset_or_mcp_mutation'
                    ? `MCP/toolset or hook mutation invalidated prefix (${matchedPrefixTokens.toLocaleString('en-US')} matched of prior ${prevAnyPrompt.toLocaleString('en-US')})`
                    : truncationKind === 'anthropic_20_block_lookback'
                      ? (isLikelyLookbackMiss
                        ? `likely 20-block lookback miss (${c.appendedPositionsSincePrevCall} appended positions since prev call; ${matchedPrefixTokens.toLocaleString('en-US')} matched of prior ${prevAnyPrompt.toLocaleString('en-US')})`
                        : `Anthropic 20-block lookback window exceeded (>=20 blocks/tool uses between cache breakpoints; ${matchedPrefixTokens.toLocaleString('en-US')} matched of prior ${prevAnyPrompt.toLocaleString('en-US')})`)
                      : truncationKind === 'resume_rebuild'
                        ? `session resumed inside TTL rebuilt cold prefix (${matchedPrefixTokens.toLocaleString('en-US')} matched of prior ${prevAnyPrompt.toLocaleString('en-US')}; #42338)`
                        : truncationKind === 'front_slice'
                          ? `history sliced at the front (0 matched prefix tokens of prior ${prevAnyPrompt.toLocaleString('en-US')})`
                          : `history truncated/mutated after ~${matchedPrefixTokens.toLocaleString('en-US')} matched prefix tokens (${(matchedPrefixRatio * 100).toFixed(1)}% of prior ${prevAnyPrompt.toLocaleString('en-US')})`;
                truncationSummary[truncationKind].calls += 1;
                truncationSummary[truncationKind].tokens += c.uncached;
                resetContext = {
                  conv: c.conv,
                  idx: c.idx,
                  idleSec: idleSec === null ? null : Math.round(idleSec),
                  prevPrompt: prevAnyPrompt,
                  cacheRead: c.cacheRead,
                  matchedPrefixTokens,
                  matchedPrefixRatio,
                  truncationKind,
                  diagnosis,
                  uncached: c.uncached,
                  model: c.model,
                  label: c.label,
                  classification: effectiveEviction
                    ? 'upstream_provider_eviction'
                    : isLikelyLookbackMiss
                      ? 'likely_lookback_miss'
                      : isResumeRebuild
                        ? 'resume_rebuild'
                        : 'actionable_prefix_reset',
                  ...(isLikelyLookbackMiss
                    ? {
                        attributionStatus: 'heuristic',
                        advice: LIKELY_LOOKBACK_MISS_ADVICE,
                        appendedPositionsSincePrevCall: c.appendedPositionsSincePrevCall
                      }
                    : {}),
                  ...(isResumeRebuild && !isLikelyLookbackMiss
                    ? {
                        advice: RESUME_REBUILD_ADVICE
                      }
                    : {}),
                  evictionPattern: effectiveEviction ? effectiveEviction.pattern : null,
                  issueRef: effectiveEviction
                    ? effectiveEviction.issueRef
                    : (isResumeRebuild && !isLikelyLookbackMiss ? '#42338' : null)
                };
              } else {
                bucket = 'incremental_tail';
              }
            }
          }
        }
      }

      bucketState[bucket].calls += 1;
      bucketState[bucket].tokens += c.uncached;
      if (c.uncachedUsd !== null) bucketState[bucket].rawUsd += c.uncachedUsd;

      if (bucket === 'incremental_tail') {
        let appendFloorTokens = 0;
        if (c.gemini4Family !== null && prevRefForFloor && c.uncached > 0) {
          if (c.uncached <= gemini4AppendFloorTokens) {
            appendFloorTokens = c.uncached;
          } else if (
            prevRefForFloor.prompt > c.cacheRead &&
            (prevRefForFloor.prompt - c.cacheRead) <= gemini4AppendFloorTokens
          ) {
            appendFloorTokens = Math.min(c.uncached, prevRefForFloor.prompt - c.cacheRead);
          }
        }
        const newTurnTokens = c.uncached - appendFloorTokens;
        if (appendFloorTokens > 0) {
          appendFloorState.calls += 1;
          appendFloorState.tokens += appendFloorTokens;
          appendFloorState.rawUsd += prorateUsd(c.uncachedUsd, appendFloorTokens, c.uncached);
        }
        if (newTurnTokens > 0 || appendFloorTokens === 0) {
          newTurnDeltaState.calls += 1;
          newTurnDeltaState.tokens += newTurnTokens;
          newTurnDeltaState.rawUsd += prorateUsd(c.uncachedUsd, newTurnTokens, c.uncached);
        }
      }

      if (bucket === 'unexplained_prefix_reset' && resetContext) {
        if (resetContext.classification === 'upstream_provider_eviction') {
          upstreamEvictionState.calls += 1;
          upstreamEvictionState.tokens += c.uncached;
          if (c.uncachedUsd !== null) upstreamEvictionState.rawUsd += c.uncachedUsd;
          upstreamEvictionState.byPattern[resetContext.evictionPattern] =
            (upstreamEvictionState.byPattern[resetContext.evictionPattern] || 0) + 1;
        } else if (resetContext.classification === 'likely_lookback_miss') {
          likelyLookbackMissState.calls += 1;
          likelyLookbackMissState.tokens += c.uncached;
          if (c.uncachedUsd !== null) likelyLookbackMissState.rawUsd += c.uncachedUsd;
        } else if (resetContext.classification === 'resume_rebuild') {
          resumeRebuildState.calls += 1;
          resumeRebuildState.tokens += c.uncached;
          if (c.uncachedUsd !== null) resumeRebuildState.rawUsd += c.uncachedUsd;
        } else {
          actionableResetState.calls += 1;
          actionableResetState.tokens += c.uncached;
          if (c.uncachedUsd !== null) actionableResetState.rawUsd += c.uncachedUsd;
        }
        unexplainedExamples.push(resetContext);
      }

      if (bucket === 'compaction_rebuild' && c.isClaude55) {
        const optionBetasDisabled = Boolean(
          options.disableExperimentalBetas ||
          options.env?.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS === '1' ||
          options.env?.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS === 'true'
        );
        if (!c.disableExperimentalBetas && !optionBetasDisabled) {
          const effVersion = c.claudeCodeVersion || options.claudeCodeVersion || null;
          const versionAffected = isVersionAtLeast(effVersion, PROVIDER_QUIRK_CONSTANTS.CLAUDE_55_COMPACT_MISS_MIN_VERSION);
          const warmCache = !prevAny ||
            c.startSec === null ||
            prevAny.endSec === null ||
            Math.max(0, c.startSec - prevAny.endSec) < (prevAny.had1hTtl ? idle1hTtlSeconds : idleMissSeconds);
          const cacheMiss = prevAny
            ? c.cacheRead < hitMinCachedShare * prevAny.prompt
            : c.cacheRead === 0;
          if (versionAffected && warmCache && cacheMiss && c.cacheCreationTokens >= c.minCacheableTokens) {
            claude55MissState.calls += 1;
            claude55MissState.tokens += c.uncached;
            claude55MissState.cacheCreationTokens += c.cacheCreationTokens;
            if (c.uncachedUsd !== null) claude55MissState.rawUsd += c.uncachedUsd;
          }
        }
      }

      if (bucket === 'model_or_effort_switch' && prevAny) {
        if (c.isFirstFastActivation) {
          fastModeSwitchState.calls += 1;
          fastModeSwitchState.tokens += c.uncached;
          if (c.uncachedUsd !== null) fastModeSwitchState.rawUsd += c.uncachedUsd;
        }
        if (c.isAutoFallback) {
          autoModelFallbackState.calls += 1;
          autoModelFallbackState.tokens += c.uncached;
          if (c.uncachedUsd !== null) autoModelFallbackState.rawUsd += c.uncachedUsd;
          if (c.fallbackCredit === true) autoModelFallbackState.fallbackCreditCalls += 1;
        } else {
          const idleSec = (c.startSec !== null && prevAny.endSec !== null)
            ? Math.max(0, c.startSec - prevAny.endSec)
            : null;
          const isOrch = isOrchestratorOrWorkerModel(c.model, c.label) || isOrchestratorOrWorkerModel(prevAny.model, prevAny.label);
          const isRapidPingPong = Boolean(
            prevPrevAny &&
            prevPrevAny.streamKey === c.streamKey &&
            c.streamKey !== prevAny.streamKey &&
            idleSec !== null &&
            idleSec <= PROVIDER_QUIRK_CONSTANTS.SHORT_GAP_EVICTION_MAX_SECONDS
          );
          if (isOrch || isRapidPingPong) {
            orchestratorThrashState.calls += 1;
            orchestratorThrashState.tokens += c.uncached;
            if (c.uncachedUsd !== null) orchestratorThrashState.rawUsd += c.uncachedUsd;
          }
        }
      }

      // Detect A -> B -> A model/effort ping-pong within <= 5 turns at prevPrompt >= 50,000
      if (recentTurnStreams.length >= 2) {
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
      recentTurnStreams.push({
        streamKey: c.streamKey,
        prompt: c.prompt,
        uncached: c.uncached,
        uncachedUsd: c.uncachedUsd
      });
      if (recentTurnStreams.length > 6) recentTurnStreams.shift();

      prevPrevAny = prevAny;
      prevAny = c;
      lastByKey.set(c.streamKey, c);
    }
    flushTruncationRun();
    if (subThresholdCount >= 3) {
      subThresholdSummary.sessions += 1;
      subThresholdSummary.calls += subThresholdCount;
    }
  }

  let reconciledSumTokens = 0;
  const buckets = {};
  for (const name of ATTRIBUTION_BUCKETS) {
    const b = bucketState[name];
    reconciledSumTokens += b.tokens;
    const outBucket = {
      calls: b.calls,
      tokens: b.tokens,
      sharePct: totalUncachedTokens > 0 ? Number(((b.tokens / totalUncachedTokens) * 100).toFixed(1)) : 0,
      estimatedUsd: Number(b.rawUsd.toFixed(2))
    };
    if (name === 'cold_start') {
      outBucket.subagentCalls = b.subagentCalls;
    }
    if (name === 'incremental_tail') {
      outBucket.subBuckets = {
        provider_append_floor: {
          calls: appendFloorState.calls,
          tokens: appendFloorState.tokens,
          shareOfBucketPct: b.tokens > 0 ? Number(((appendFloorState.tokens / b.tokens) * 100).toFixed(1)) : 0,
          estimatedUsd: Number(appendFloorState.rawUsd.toFixed(2)),
          attributionStatus: 'attributed_to_upstream'
        },
        new_turn_delta: {
          calls: newTurnDeltaState.calls,
          tokens: newTurnDeltaState.tokens,
          shareOfBucketPct: b.tokens > 0 ? Number(((newTurnDeltaState.tokens / b.tokens) * 100).toFixed(1)) : 0,
          estimatedUsd: Number(newTurnDeltaState.rawUsd.toFixed(2))
        }
      };
    }
    if (name === 'compaction_rebuild' && claude55MissState.calls > 0) {
      outBucket.claude55CompactCacheMiss = {
        calls: claude55MissState.calls,
        tokens: claude55MissState.tokens,
        cacheCreationTokens: claude55MissState.cacheCreationTokens,
        estimatedUsd: Number(claude55MissState.rawUsd.toFixed(2)),
        issueRef: '#99624',
        guidance: CLAUDE_55_COMPACT_GUIDANCE
      };
    }
    if (name === 'model_or_effort_switch' && orchestratorThrashState.calls > 0) {
      outBucket.orchestratorThrash = {
        calls: orchestratorThrashState.calls,
        tokens: orchestratorThrashState.tokens,
        estimatedUsd: Number(orchestratorThrashState.rawUsd.toFixed(2)),
        issueRef: '#1638',
        guidance: ORCHESTRATOR_THRASH_GUIDANCE
      };
    }
    if (name === 'model_or_effort_switch' && routerPingPongState.events > 0) {
      outBucket.routerPingPong = {
        events: routerPingPongState.events,
        calls: routerPingPongState.calls,
        tokens: routerPingPongState.tokens,
        estimatedUsd: Number(routerPingPongState.rawUsd.toFixed(2)),
        guidance: 'Use a subagent for side questions instead of switching models/effort mid-thread (avoids prefix invalidation).'
      };
    }
    if (name === 'model_or_effort_switch' && fastModeSwitchState.calls > 0) {
      outBucket.fastModeSwitches = {
        calls: fastModeSwitchState.calls,
        tokens: fastModeSwitchState.tokens,
        estimatedUsd: Number(fastModeSwitchState.rawUsd.toFixed(2)),
        guidance:
          'Toggling /fast mid-session changes the Anthropic beta header and invalidates the prompt cache; keep fast mode fixed during a warm session.'
      };
    }
    if (name === 'model_or_effort_switch' && autoModelFallbackState.calls > 0) {
      outBucket.autoModelFallbacks = {
        calls: autoModelFallbackState.calls,
        tokens: autoModelFallbackState.tokens,
        fallbackCreditCalls: autoModelFallbackState.fallbackCreditCalls,
        estimatedUsd: Number(autoModelFallbackState.rawUsd.toFixed(2)),
        attributionStatus: 'provider_fallback',
        guidance: AUTO_MODEL_FALLBACK_GUIDANCE
      };
    }
    if (name === 'unexplained_prefix_reset') {
      outBucket.likelyCauses = [...UNEXPLAINED_RESET_LIKELY_CAUSES];
      outBucket.subBuckets = {
        upstream_provider_eviction: {
          calls: upstreamEvictionState.calls,
          tokens: upstreamEvictionState.tokens,
          shareOfBucketPct: b.tokens > 0 ? Number(((upstreamEvictionState.tokens / b.tokens) * 100).toFixed(1)) : 0,
          estimatedUsd: Number(upstreamEvictionState.rawUsd.toFixed(2)),
          byPattern: { ...upstreamEvictionState.byPattern },
          attributionStatus: 'attributed_to_upstream',
          advice: UPSTREAM_EVICTION_ADVICE
        },
        actionable_prefix_reset: {
          calls: actionableResetState.calls,
          tokens: actionableResetState.tokens,
          shareOfBucketPct: b.tokens > 0 ? Number(((actionableResetState.tokens / b.tokens) * 100).toFixed(1)) : 0,
          estimatedUsd: Number(actionableResetState.rawUsd.toFixed(2))
        },
        likely_lookback_miss: {
          calls: likelyLookbackMissState.calls,
          tokens: likelyLookbackMissState.tokens,
          shareOfBucketPct: b.tokens > 0 ? Number(((likelyLookbackMissState.tokens / b.tokens) * 100).toFixed(1)) : 0,
          estimatedUsd: Number(likelyLookbackMissState.rawUsd.toFixed(2)),
          classification: 'likely_lookback_miss',
          attributionStatus: 'heuristic',
          advice: LIKELY_LOOKBACK_MISS_ADVICE
        },
        resume_rebuild: {
          calls: resumeRebuildState.calls,
          tokens: resumeRebuildState.tokens,
          shareOfBucketPct: b.tokens > 0 ? Number(((resumeRebuildState.tokens / b.tokens) * 100).toFixed(1)) : 0,
          estimatedUsd: Number(resumeRebuildState.rawUsd.toFixed(2)),
          classification: 'resume_rebuild',
          issueRef: '#42338',
          advice: RESUME_REBUILD_ADVICE
        }
      };
      if (resumeRebuildState.calls > 0) {
        outBucket.resumeRebuild = outBucket.subBuckets.resume_rebuild;
      }
      outBucket.truncationSummary = truncationSummary;
      outBucket.examples = unexplainedExamples
        .sort((a, b) => b.uncached - a.uncached)
        .slice(0, maxExamples);
    }
    buckets[name] = outBucket;
  }

  const byAccounting = {};
  for (const [mode, agg] of Object.entries(accountingTotals)) {
    byAccounting[mode] = {
      calls: agg.calls,
      promptTokens: agg.promptTokens,
      cacheReadTokens: agg.cacheReadTokens,
      hitRate: agg.promptTokens > 0 ? Number((agg.cacheReadTokens / agg.promptTokens).toFixed(4)) : null
    };
  }

  const excludeUpstreamBugHeuristics = Boolean(options.excludeUpstreamBugHeuristics);
  const appendFloorTokens = appendFloorState.tokens;
  const upstreamEvictionTokens = upstreamEvictionState.tokens;
  const detectedUpstreamTokens = appendFloorTokens + upstreamEvictionTokens;
  const excludedUpstreamTokens = excludeUpstreamBugHeuristics ? detectedUpstreamTokens : 0;
  const baseActionableWasteTokens =
    bucketState.idle_ttl_miss.tokens +
    bucketState.model_or_effort_switch.tokens +
    actionableResetState.tokens +
    likelyLookbackMissState.tokens +
    resumeRebuildState.tokens;
  const truncationLoops = {
    loops: truncationLoopState.loops,
    calls: truncationLoopState.calls,
    maxTokensTurns: truncationLoopState.maxTokensTurns,
    maxConsecutive: truncationLoopState.maxConsecutive,
    uncachedTokens: truncationLoopState.uncachedTokens,
    outputTokens: truncationLoopState.outputTokens,
    estimatedUsd: Number(truncationLoopState.rawUsd.toFixed(2)),
    guidance: TRUNCATION_LOOP_GUIDANCE,
    examples: truncationLoopExamples
      .sort((a, b) => b.streak - a.streak || b.uncachedTokens - a.uncachedTokens)
      .slice(0, maxExamples)
  };
  const grossWasteTokens = baseActionableWasteTokens + detectedUpstreamTokens;
  const actionableWasteTokens = excludeUpstreamBugHeuristics ? baseActionableWasteTokens : grossWasteTokens;
  const excludedUpstreamSharePct =
    totalUncachedTokens > 0 ? Number(((excludedUpstreamTokens / totalUncachedTokens) * 100).toFixed(1)) : 0;
  const highUpstreamExclusionShare =
    excludeUpstreamBugHeuristics &&
    totalUncachedTokens >= 4096 &&
    excludedUpstreamTokens / totalUncachedTokens > 0.50;
  const notices = [];
  if (highUpstreamExclusionShare) {
    notices.push({
      code: 'HIGH_UPSTREAM_EXCLUSION_SHARE',
      excludedUpstreamTokens,
      totalUncachedTokens,
      excludedUpstreamSharePct,
      message: `${excludedUpstreamSharePct}% of uncached input tokens (${excludedUpstreamTokens.toLocaleString('en-US')} / ${totalUncachedTokens.toLocaleString('en-US')}) were attributed to upstream heuristic patterns (<=60s, 150-260s, 701+/-25, shard-cut, append-floor). Heuristic exclusion >50% may mask real prompt-prefix churn.`
    });
  }

  return {
    totalUncachedTokens,
    reconciledSumTokens,
    reconciliationDeltaTokens: totalUncachedTokens - reconciledSumTokens,
    buckets,
    providerQuirks: {
      provider_append_floor: {
        calls: appendFloorState.calls,
        tokens: appendFloorState.tokens,
        estimatedUsd: Number(appendFloorState.rawUsd.toFixed(2)),
        floorTokens: gemini4AppendFloorTokens,
        attributionStatus: 'attributed_to_upstream'
      },
      upstream_provider_eviction: {
        calls: upstreamEvictionState.calls,
        tokens: upstreamEvictionState.tokens,
        estimatedUsd: Number(upstreamEvictionState.rawUsd.toFixed(2)),
        byPattern: { ...upstreamEvictionState.byPattern },
        attributionStatus: 'attributed_to_upstream',
        advice: UPSTREAM_EVICTION_ADVICE
      },
      claude55_compact_cache_miss: {
        calls: claude55MissState.calls,
        tokens: claude55MissState.tokens,
        cacheCreationTokens: claude55MissState.cacheCreationTokens,
        estimatedUsd: Number(claude55MissState.rawUsd.toFixed(2)),
        issueRef: '#99624',
        guidance: CLAUDE_55_COMPACT_GUIDANCE
      },
      orchestrator_thrash: {
        calls: orchestratorThrashState.calls,
        tokens: orchestratorThrashState.tokens,
        estimatedUsd: Number(orchestratorThrashState.rawUsd.toFixed(2)),
        issueRef: '#1638',
        guidance: ORCHESTRATOR_THRASH_GUIDANCE
      },
      router_ping_pong: {
        events: routerPingPongState.events,
        calls: routerPingPongState.calls,
        tokens: routerPingPongState.tokens,
        estimatedUsd: Number(routerPingPongState.rawUsd.toFixed(2)),
        guidance: 'Use a subagent for side questions instead of A->B->A model/effort detours mid-thread.'
      },
      fast_mode_switches: {
        calls: fastModeSwitchState.calls,
        tokens: fastModeSwitchState.tokens,
        estimatedUsd: Number(fastModeSwitchState.rawUsd.toFixed(2)),
        guidance:
          'Toggling /fast mid-session changes the Anthropic beta header and invalidates the prompt cache; keep fast mode fixed during a warm session.'
      },
      resume_rebuild: {
        calls: resumeRebuildState.calls,
        tokens: resumeRebuildState.tokens,
        estimatedUsd: Number(resumeRebuildState.rawUsd.toFixed(2)),
        issueRef: '#42338',
        advice: RESUME_REBUILD_ADVICE
      },
      truncation_loops: truncationLoops,
      auto_model_fallbacks: {
        calls: autoModelFallbackState.calls,
        fallbackTurnsTotal: autoModelFallbackState.fallbackTurnsTotal,
        tokens: autoModelFallbackState.tokens,
        fallbackCreditCalls: autoModelFallbackState.fallbackCreditCalls,
        estimatedUsd: Number(autoModelFallbackState.rawUsd.toFixed(2)),
        attributionStatus: 'provider_fallback',
        guidance: AUTO_MODEL_FALLBACK_GUIDANCE
      }
    },
    truncationLoops,
    wasteSummary: {
      attributionStatus: 'attributed_to_upstream',
      upstreamExclusionApplied: excludeUpstreamBugHeuristics,
      grossWasteTokens,
      detectedUpstreamTokens,
      excludedUpstreamTokens,
      actionableWasteTokens,
      appendFloorTokens,
      upstreamEvictionTokens,
      evictionByPattern: { ...upstreamEvictionState.byPattern },
      excludedUpstreamSharePct,
      highUpstreamExclusionShare
    },
    notices,
    subThresholdSummary,
    normalizedHitRate: {
      totalPromptTokens,
      cacheReadTokens: totalCacheReadTokens,
      uncachedTokens: totalUncachedTokens,
      hitRate: totalPromptTokens > 0 ? Number((totalCacheReadTokens / totalPromptTokens).toFixed(4)) : null,
      byAccounting
    }
  };
}

export default {
  PROVIDER_QUIRK_CONSTANTS,
  ATTRIBUTION_BUCKETS,
  UNEXPLAINED_RESET_LIKELY_CAUSES,
  normalizeCacheTokenAccounting,
  computeNormalizedCacheHitRate,
  attributeUncachedTokens
};
