/**
 * @file src/config/pricing/valuate.mjs
 * Single Burnoff call & batch valuation engine computing USD spend, cache savings, and quota burn.
 */

import { computeTotalPromptTokens, extractNormalizedTokenBreakdown } from '../loader.mjs';
import { toEpochMs } from './resolve-model.mjs';
import { RATE_CARD_VERSION, resolveModelRateCard, resolveSubscriptionQuotaWeight } from './rate-card.mjs';

const UPCOMING_NOTICE_WINDOW_MS = 14 * 86_400_000;

/**
 * Computes uncached-equivalent input units, estimated USD, and normalized quota burn for a single model call.
 * @param {import('../../types.mjs').Usage & Record<string, any>} [call]
 */
export function valuateCall(call = {}) {
  const breakdown = extractNormalizedTokenBreakdown(call);
  const uncachedTokens = breakdown.uncachedInputTokens;
  const cachedTokens = breakdown.cacheReadTokens;
  const effWrite5m = breakdown.effectiveWrite5mTokens;
  const effWrite1h = breakdown.effectiveWrite1hTokens;
  const rawOutputTokens = breakdown.outputTokens;
  const thinkingTokens = breakdown.thinkingTokens;
  const promptTokens = Math.max(
    computeTotalPromptTokens(call),
    uncachedTokens + cachedTokens + effWrite5m + effWrite1h
  );

  const tsRaw = call.timestampMs ?? call.timestampSec ?? call.start ?? call.createdAt ?? call.t ?? null;
  const timestampMs = tsRaw !== null && tsRaw !== undefined ? toEpochMs(tsRaw, Date.now()) : Date.now();

  const card = resolveModelRateCard({
    model: call.model || call.modelId || call.rawModel || '',
    label: call.label || '',
    timestampMs,
    promptTokens,
    serviceTier: call.serviceTier || call.service_tier || 'standard',
    cwd: call.cwd ?? null,
    homeDir: call.homeDir ?? null
  });

  const includesThinking =
    call.outputIncludesThinking !== undefined
      ? Boolean(call.outputIncludesThinking)
      : card.outputIncludesThinking !== false;
  const outputTokens = includesThinking ? rawOutputTokens : rawOutputTokens + thinkingTokens;

  const quotaWeight = resolveSubscriptionQuotaWeight({
    model: call.model || call.modelId || call.rawModel || '',
    label: call.label || '',
    timestampMs,
    effort: call.effort || '',
    thinkingEffort: call.thinkingEffort || '',
    entrypoint: call.entrypoint || null,
    acpCustomAgent: Boolean(call.acpCustomAgent || call.acpAgent),
    clientVersion: call.clientVersion || null
  });

  const cachedEquivalentUnits = cachedTokens * card.cachedReadWeight;
  // Cache writes bill at a multiple of the base input rate (1.25x / 2x), so they carry full base-input weight.
  const writeEquivalentUnits =
    card.unmappedModel || !card.inputPer1M
      ? effWrite5m * 1.25 + effWrite1h * 2.0
      : effWrite5m * (card.write5mPer1M / card.inputPer1M) + effWrite1h * (card.write1hPer1M / card.inputPer1M);
  const uncachedEquivalentInputUnits = uncachedTokens + cachedEquivalentUnits + writeEquivalentUnits;
  const catalogWeightedUnits = Number(
    (
      (uncachedEquivalentInputUnits / 1_000_000) *
      quotaWeight.catalogEffortMultiplier *
      quotaWeight.invocationMultiplier
    ).toFixed(6)
  );

  if (card.unmappedModel || card.inputPer1M === null) {
    return {
      card,
      timestampMs,
      uncachedTokens,
      cachedTokens,
      write5mTokens: effWrite5m,
      write1hTokens: effWrite1h,
      outputTokens,
      thinkingTokens,
      outputIncludesThinking: includesThinking,
      promptTokens,
      uncachedEquivalentInputUnits,
      cachedEquivalentUnits,
      inputUncachedUsd: null,
      inputCachedReadUsd: null,
      cacheWriteTotalUsd: null,
      cacheWriteSurchargeUsd: null,
      outputUsd: null,
      netCacheSavingsUsd: null,
      totalEstimatedUsd: null,
      cliffSurchargeUsd: 0,
      quotaWeight,
      normalizedQuotaBurnUnits: null,
      catalogWeightedUnits
    };
  }

  const inputUncachedUsd = (uncachedTokens / 1_000_000) * card.inputPer1M;
  const inputCachedReadUsd = (cachedTokens / 1_000_000) * card.cachedReadPer1M;
  const cacheWriteTotalUsd =
    (effWrite5m / 1_000_000) * card.write5mPer1M + (effWrite1h / 1_000_000) * card.write1hPer1M;
  const cacheWriteSurchargeUsd =
    (effWrite5m / 1_000_000) * Math.max(0, card.write5mPer1M - card.inputPer1M) +
    (effWrite1h / 1_000_000) * Math.max(0, card.write1hPer1M - card.inputPer1M);
  const outputUsd = (outputTokens / 1_000_000) * card.outputPer1M;
  const totalEstimatedUsd = inputUncachedUsd + inputCachedReadUsd + cacheWriteTotalUsd + outputUsd;
  const uncachedCacheEquivalentUsd = ((effWrite5m + effWrite1h + cachedTokens) / 1_000_000) * card.inputPer1M;
  const netCacheSavingsUsd = uncachedCacheEquivalentUsd - (cacheWriteTotalUsd + inputCachedReadUsd);
  const normalizedQuotaBurnUnits = Number((totalEstimatedUsd * quotaWeight.combinedQuotaMultiplier).toFixed(6));

  let cliffSurchargeUsd = 0;
  if (card.inLongContextCliff) {
    const baseTotal =
      (uncachedTokens / 1_000_000) * card.baseInputPer1M +
      (cachedTokens / 1_000_000) * card.baseCachedReadPer1M +
      (effWrite5m / 1_000_000) * card.baseWrite5mPer1M +
      (effWrite1h / 1_000_000) * card.baseWrite1hPer1M +
      (outputTokens / 1_000_000) * card.baseOutputPer1M;
    cliffSurchargeUsd = Math.max(0, totalEstimatedUsd - baseTotal);
  }

  return {
    card,
    timestampMs,
    uncachedTokens,
    cachedTokens,
    write5mTokens: effWrite5m,
    write1hTokens: effWrite1h,
    outputTokens,
    thinkingTokens,
    outputIncludesThinking: includesThinking,
    promptTokens,
    uncachedEquivalentInputUnits,
    cachedEquivalentUnits,
    inputUncachedUsd,
    inputCachedReadUsd,
    cacheWriteTotalUsd,
    cacheWriteSurchargeUsd,
    outputUsd,
    netCacheSavingsUsd,
    totalEstimatedUsd,
    cliffSurchargeUsd,
    quotaWeight,
    normalizedQuotaBurnUnits,
    catalogWeightedUnits
  };
}

function hydrateBatchCall(rawCall, defaults) {
  if (!rawCall || typeof rawCall !== 'object') return {};
  return {
    ...rawCall,
    ...(rawCall.entrypoint === undefined && defaults.entrypoint !== null ? { entrypoint: defaults.entrypoint } : {}),
    ...(rawCall.acpCustomAgent === undefined && rawCall.acpAgent === undefined && defaults.acpCustomAgent
      ? { acpCustomAgent: true }
      : {}),
    ...(rawCall.clientVersion === undefined && defaults.clientVersion !== null
      ? { clientVersion: defaults.clientVersion }
      : {}),
    ...(rawCall.cwd === undefined && defaults.cwd !== null ? { cwd: defaults.cwd } : {}),
    ...(rawCall.homeDir === undefined && defaults.homeDir !== null ? { homeDir: defaults.homeDir } : {})
  };
}

function updateBatchModelRow(byModelMap, val) {
  const { card, quotaWeight } = val;
  const row = byModelMap.get(card.modelId) || {
    modelId: card.modelId,
    rawModels: new Set(),
    calls: 0,
    cachedReadWeight: card.cachedReadWeight,
    subscriptionQuotaWeightPerUsd: quotaWeight.subscriptionQuotaWeightPerUsd,
    catalogEffortMultiplier: quotaWeight.catalogEffortMultiplier,
    uncachedTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    estimatedUsd: card.unmappedModel ? null : 0,
    normalizedQuotaBurnUnits: card.unmappedModel ? null : 0,
    unmappedModel: card.unmappedModel,
    hasLongContextCliff: card.hasLongContextCliff
  };
  if (card.rawModel) row.rawModels.add(card.rawModel);
  row.calls += 1;
  row.uncachedTokens += val.uncachedTokens;
  row.cachedTokens += val.cachedTokens;
  row.outputTokens += val.outputTokens;
  if (!card.unmappedModel && row.estimatedUsd !== null && val.totalEstimatedUsd !== null) {
    row.estimatedUsd += val.totalEstimatedUsd;
    if (row.normalizedQuotaBurnUnits !== null && val.normalizedQuotaBurnUnits !== null) {
      row.normalizedQuotaBurnUnits += val.normalizedQuotaBurnUnits;
    }
  }
  byModelMap.set(card.modelId, row);
}

function recordUpcomingDelta(futureDeltaMap, val, nowMs) {
  const { card } = val;
  if (
    card.unmappedModel ||
    !card.upcomingChange ||
    !Number.isFinite(card.upcomingChange.effectiveFromMs) ||
    card.upcomingChange.effectiveFromMs <= nowMs ||
    card.upcomingChange.effectiveFromMs - nowMs > UPCOMING_NOTICE_WINDOW_MS
  ) {
    return;
  }
  const next = card.upcomingChange.nextRates;
  const postTotal =
    (val.uncachedTokens / 1_000_000) * next.inputPer1M +
    (val.cachedTokens / 1_000_000) * next.cachedReadPer1M +
    (val.write5mTokens / 1_000_000) * (next.write5mPer1M ?? next.inputPer1M) +
    (val.write1hTokens / 1_000_000) * (next.write1hPer1M ?? next.inputPer1M) +
    (val.outputTokens / 1_000_000) * next.outputPer1M;
  const deltaUsd = Math.max(0, postTotal - (val.totalEstimatedUsd || 0));
  const key = `${card.modelId}|${card.upcomingChange.effectiveFromUtc}`;
  const agg = futureDeltaMap.get(key) || {
    modelId: card.modelId,
    effectiveFromUtc: card.upcomingChange.effectiveFromUtc,
    multiplier: card.upcomingChange.multiplier,
    rawDeltaUsd: 0
  };
  agg.rawDeltaUsd += deltaUsd;
  futureDeltaMap.set(key, agg);
}

function buildQuotaBurnSummary(byModel, totalNormalizedQuotaBurnUnitsRaw, totalEstimatedUsd, sdkCliCalls, acpCalls) {
  const totalNormalizedQuotaBurnUnits = Number(totalNormalizedQuotaBurnUnitsRaw.toFixed(2));
  const effectiveQuotaMultiplier =
    totalEstimatedUsd > 0 ? Number((totalNormalizedQuotaBurnUnitsRaw / totalEstimatedUsd).toFixed(2)) : 1;
  const elevatedModels = byModel.filter((m) => (m.subscriptionQuotaWeightPerUsd || 1) > 1).map((m) => m.modelId);
  const noteParts = [];
  if (elevatedModels.length > 0) {
    noteParts.push(
      `${elevatedModels.join(', ')} draw 3.0x shared 5h/weekly quota per API dollar vs Hydrogen 1.0x (#196351)`
    );
  }
  if (sdkCliCalls > 0) {
    noteParts.push(`headless sdk-cli (${sdkCliCalls} calls) applies ~1.8x 5h quota burn heuristic (#97074)`);
  }
  if (acpCalls > 0) {
    noteParts.push(`custom ACP --agent (${acpCalls} calls) applies 4.0x quota weight (#1890)`);
  }
  return {
    unit: 'quota-usd-equiv',
    totalNormalizedQuotaBurnUnits,
    effectiveQuotaMultiplier,
    hasElevatedMultiplier: elevatedModels.length > 0 || sdkCliCalls > 0 || acpCalls > 0,
    elevatedModels,
    sdkCliCalls,
    sdkCliHeuristicApplied: sdkCliCalls > 0,
    acpCustomAgentCalls: acpCalls,
    acpCustomAgentApplied: acpCalls > 0,
    coachingNote: noteParts.length > 0 ? noteParts.join('; ') : null
  };
}

/**
 * Aggregates valuation, model breakdown, quota-weighted burn, unmapped counts, and upcoming 14-day rate step-up alerts across a batch of calls.
 * @param {Array<Record<string, any>>} [calls]
 * @param {Record<string, any>} [options]
 */
export function valuateBatch(
  calls = [],
  {
    nowMs = Date.now(),
    days = 7,
    entrypoint = null,
    acpCustomAgent = false,
    clientVersion = null,
    cwd = null,
    homeDir = null
  } = {}
) {
  const byModelMap = new Map();
  const unmappedModels = new Set();
  const futureDeltaMap = new Map();
  const windowDays = Math.max(1, Number(days || 7));
  const defaults = { entrypoint, acpCustomAgent, clientVersion, cwd, homeDir };

  const totals = {
    inputUncachedUsd: 0,
    inputCachedReadUsd: 0,
    cacheWriteTotalUsd: 0,
    cacheWriteSurchargeUsd: 0,
    outputUsd: 0,
    uncachedEquivalentInputUnits: 0,
    cachedEquivalentInputUnits: 0,
    unmappedModelCalls: 0,
    totalNormalizedQuotaBurnUnitsRaw: 0,
    totalCatalogWeightedUnits: 0,
    sdkCliCalls: 0,
    acpCustomAgentCalls: 0
  };

  for (const rawCall of calls) {
    const val = valuateCall(hydrateBatchCall(rawCall, defaults));
    const { card, quotaWeight } = val;
    totals.uncachedEquivalentInputUnits += val.uncachedEquivalentInputUnits;
    totals.cachedEquivalentInputUnits += val.cachedEquivalentUnits;
    totals.totalCatalogWeightedUnits += val.catalogWeightedUnits || 0;
    if (quotaWeight.invocationTags.includes('sdk_cli_1.8x_heuristic')) totals.sdkCliCalls += 1;
    if (quotaWeight.invocationTags.includes('acp_custom_agent_4x')) totals.acpCustomAgentCalls += 1;

    if (card.unmappedModel) {
      totals.unmappedModelCalls += 1;
      unmappedModels.add(card.rawModel);
    } else {
      totals.inputUncachedUsd += val.inputUncachedUsd;
      totals.inputCachedReadUsd += val.inputCachedReadUsd;
      totals.cacheWriteTotalUsd += val.cacheWriteTotalUsd;
      totals.cacheWriteSurchargeUsd += val.cacheWriteSurchargeUsd;
      totals.outputUsd += val.outputUsd;
      if (val.normalizedQuotaBurnUnits !== null) {
        totals.totalNormalizedQuotaBurnUnitsRaw += val.normalizedQuotaBurnUnits;
      }
    }

    updateBatchModelRow(byModelMap, val);
    recordUpcomingDelta(futureDeltaMap, val, nowMs);
  }

  const totalEstimatedUsd = Number(
    (totals.inputUncachedUsd + totals.inputCachedReadUsd + totals.cacheWriteTotalUsd + totals.outputUsd).toFixed(2)
  );
  const cachedShareOfInputSpendPct =
    totals.uncachedEquivalentInputUnits > 0
      ? Number(((totals.cachedEquivalentInputUnits / totals.uncachedEquivalentInputUnits) * 100).toFixed(1))
      : 0;
  const byModel = [...byModelMap.values()]
    .map((m) => ({
      ...m,
      rawModels: [...m.rawModels].sort(),
      estimatedUsd: m.estimatedUsd === null ? null : Number(m.estimatedUsd.toFixed(2)),
      normalizedQuotaBurnUnits:
        m.normalizedQuotaBurnUnits === null ? null : Number(m.normalizedQuotaBurnUnits.toFixed(2))
    }))
    .sort((a, b) => (b.estimatedUsd ?? -1) - (a.estimatedUsd ?? -1) || b.calls - a.calls);

  const upcomingRateChanges = [...futureDeltaMap.values()]
    .filter((u) => u.rawDeltaUsd > 0)
    .map((u) => ({
      modelId: u.modelId,
      effectiveFromUtc: u.effectiveFromUtc,
      multiplier: u.multiplier,
      projectedWeeklyDeltaUsd: Number(((u.rawDeltaUsd / windowDays) * 7).toFixed(2))
    }))
    .sort((a, b) => b.projectedWeeklyDeltaUsd - a.projectedWeeklyDeltaUsd);

  const quotaBurnSummary = buildQuotaBurnSummary(
    byModel,
    totals.totalNormalizedQuotaBurnUnitsRaw,
    totalEstimatedUsd,
    totals.sdkCliCalls,
    totals.acpCustomAgentCalls
  );

  return {
    currency: 'USD',
    rateCardVersion: RATE_CARD_VERSION,
    totalEstimatedUsd,
    totalNormalizedQuotaBurnUnits: quotaBurnSummary.totalNormalizedQuotaBurnUnits,
    effectiveQuotaMultiplier: quotaBurnSummary.effectiveQuotaMultiplier,
    totalCatalogWeightedUnits: Number(totals.totalCatalogWeightedUnits.toFixed(4)),
    inputUncachedUsd: Number(totals.inputUncachedUsd.toFixed(2)),
    inputCachedReadUsd: Number(totals.inputCachedReadUsd.toFixed(2)),
    cacheWriteTotalUsd: Number(totals.cacheWriteTotalUsd.toFixed(2)),
    cacheWriteSurchargeUsd: Number(totals.cacheWriteSurchargeUsd.toFixed(2)),
    outputUsd: Number(totals.outputUsd.toFixed(2)),
    uncachedEquivalentInputUnits: Math.round(totals.uncachedEquivalentInputUnits),
    cachedEquivalentInputUnits: Math.round(totals.cachedEquivalentInputUnits),
    cachedShareOfInputSpendPct,
    uncachedShareOfInputSpendPct:
      totals.uncachedEquivalentInputUnits > 0 ? Number((100 - cachedShareOfInputSpendPct).toFixed(1)) : 0,
    unmappedModelCalls: totals.unmappedModelCalls,
    unmappedModels: [...unmappedModels].sort(),
    upcomingRateChanges,
    quotaBurnSummary,
    byModel
  };
}
