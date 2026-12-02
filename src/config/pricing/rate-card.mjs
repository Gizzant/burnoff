/**
 * @file src/config/pricing/rate-card.mjs
 * Date-aware, tier-aware rate card resolution and subscription quota multiplier weighting.
 */

import { getCatalogMetadata, getModelSpec, loadCustomCeilings } from '../loader.mjs';
import { loadBurnoffPolicy } from '../policy.mjs';
import { normalizeEffortCandidate } from '../effort.mjs';
import {
  DEFAULT_UNMAPPED_CACHED_WEIGHT,
  RATE_CARD_MODELS,
  detectAssumedModelAlias,
  lookupCatalogEntry,
  resolveCanonicalModelId,
  resolveScheduledReroute,
  toEpochMs
} from './resolve-model.mjs';

export const RATE_CARD_VERSION = '2026-11-27';
const DEFAULT_WEIGHT_CACHE_THRESHOLD = 4096;

export const SUBSCRIPTION_QUOTA_CONSTANTS = Object.freeze({
  ARGON_CARBON_PER_USD_WEIGHT: 3.0,
  HYDROGEN_BASELINE_PER_USD_WEIGHT: 1.0,
  SDK_CLI_HEADLESS_MULTIPLIER: 1.8,
  SDK_CLI_IS_HEURISTIC: true,
  ACP_CUSTOM_AGENT_MULTIPLIER: 4.0,
  ACP_CUSTOM_AGENT_AFFECTED_VERSION: '1.5.17',
  ACP_CUSTOM_AGENT_AFFECTED_VERSIONS: Object.freeze(['1.5.17', '1.5.18'])
});

export const CATALOG_QUOTA_MULTIPLIERS = Object.freeze({
  'gemini-4-carbon': Object.freeze({ low: 3.2, medium: 6, high: 10 }),
  'gemini-4-argon': Object.freeze({ low: 3, medium: 5.5, high: 9.25 }),
  'gemini-4-neon': Object.freeze({ low: 2.4, medium: 4.5, high: 7.5, xhigh: 11 }),
  'gemini-4-hydrogen': Object.freeze({ low: 1.5, medium: 2.5, high: 4, xhigh: 6 }),
  'gemini-3.8-flash': Object.freeze({ low: 1, medium: 1.5, high: 2.2 }),
  'gemini-3.1-pro': Object.freeze({ low: 2, medium: 3.5, high: 5.5 }),
  'gemini-2.5-pro': Object.freeze({ low: 2, medium: 3.5, high: 5.5 }),
  'claude-haiku-5-5': Object.freeze({ low: 0.5, medium: 0.8, high: 1.2 }),
  'claude-sonnet-5-5': Object.freeze({ low: 3, medium: 4.5, high: 7 }),
  'claude-opus-5-5': Object.freeze({ low: 6, medium: 9, high: 14 }),
  'claude-fable-5-2': Object.freeze({ low: 10, medium: 15, high: 22 }),
  'claude-fable-5-1': Object.freeze({ low: 12, medium: 18, high: 26 }),
  'claude-opus-4-6': Object.freeze({ low: 7.5, medium: 11, high: 16 }),
  'claude-sonnet-4-6': Object.freeze({ low: 3.5, medium: 5, high: 7.5 }),
  'claude-haiku-4-5': Object.freeze({ low: 1.2, medium: 1.8, high: 2.5 })
});

/**
 * Checks whether an evaluation timestamp lies within a schedule window.
 * @param {number} tsMs
 * @param {Record<string, any>} sched
 */
export function isWithinSchedule(tsMs, sched) {
  const fromUtc = sched.effectiveFromUtc ?? sched.effectiveFrom;
  if (fromUtc) {
    const fromMs = Date.parse(fromUtc);
    if (Number.isFinite(fromMs) && tsMs < fromMs) return false;
  }
  const untilRaw = sched.effectiveUntilUtc ?? sched.effectiveUntil;
  if (untilRaw) {
    const untilStr = String(untilRaw).trim();
    const untilMs = Date.parse(untilStr);
    if (Number.isFinite(untilMs)) {
      if (untilStr.endsWith('00:00:00Z')) {
        if (tsMs >= untilMs) return false;
      } else if (tsMs > untilMs + 999) {
        return false;
      }
    }
  }
  return true;
}

function resolveCatalogFallbackCard({
  spec,
  rawModel,
  label,
  prompt,
  evalTsMs,
  serviceTier,
  hasCustomOverride,
  catalogEntry,
  entry
}) {
  const isPriorityTier =
    String(serviceTier || 'standard')
      .toLowerCase()
      .trim() === 'priority';
  let baseRates = isPriorityTier && spec.priorityRatesPer1M ? spec.priorityRatesPer1M : spec.ratesPer1M;
  if (Array.isArray(spec.rateSchedules) && spec.rateSchedules.length > 0) {
    const matched =
      spec.rateSchedules.find((s) => isWithinSchedule(evalTsMs, s)) ||
      spec.rateSchedules[spec.rateSchedules.length - 1];
    if (matched?.ratesPer1M) {
      baseRates = isPriorityTier && matched.priorityRatesPer1M ? matched.priorityRatesPer1M : matched.ratesPer1M;
    }
  }

  const cliff = spec.pricingCliff || null;
  const cliffTriggered = Boolean(cliff && prompt > cliff.thresholdTokens);
  const preCliffWarningTriggered = Boolean(
    cliff && prompt >= (cliff.preCliffWarningTokens || cliff.thresholdTokens * 0.9)
  );
  const activeRates = cliffTriggered && cliff.ratesPer1MAboveCliff ? cliff.ratesPer1MAboveCliff : baseRates;

  const weight =
    activeRates.input > 0 && Number.isFinite(activeRates.read)
      ? Number((activeRates.read / activeRates.input).toFixed(4))
      : DEFAULT_UNMAPPED_CACHED_WEIGHT;
  const baseWrite5m = baseRates.write5m ?? baseRates.input * 1.25;
  const baseWrite1h = baseRates.write1h ?? baseRates.input * 2.0;
  const write5m = activeRates.write5m ?? activeRates.input * 1.25;
  const write1h = activeRates.write1h ?? activeRates.input * 2.0;

  return {
    modelId: spec.id || rawModel,
    rawModel,
    label: spec.label || (label ? String(label).trim() : null),
    unmappedModel: false,
    unmapped_model: false,
    unknownModel: false,
    cachedReadWeight: weight,
    inputPer1M: activeRates.input,
    cachedReadPer1M: activeRates.read,
    readPer1M: activeRates.read,
    write5mPer1M: write5m,
    write1hPer1M: write1h,
    outputPer1M: activeRates.output,
    baseInputPer1M: baseRates.input,
    baseCachedReadPer1M: baseRates.read,
    baseWrite5mPer1M: baseWrite5m,
    baseWrite1hPer1M: baseWrite1h,
    baseOutputPer1M: baseRates.output,
    contextCeiling: spec.contextCeiling ?? entry?.contextCeiling ?? 200000,
    operationalSoftCeiling: spec.operationalSoftCeiling ?? entry?.operationalSoftCeiling ?? 160000,
    hasLongContextCliff: Boolean(cliff?.thresholdTokens),
    cliffThresholdTokens: cliff?.thresholdTokens ?? null,
    inLongContextCliff: cliffTriggered,
    cliffTriggered,
    preCliffWarningTriggered,
    minCacheableTokens: catalogEntry?.minCacheableTokens ?? entry?.minCacheableTokens ?? DEFAULT_WEIGHT_CACHE_THRESHOLD,
    minCacheableSourceUrl: catalogEntry?.minCacheableSourceUrl ?? entry?.minCacheableSourceUrl ?? null,
    minCacheableCheckedOn: catalogEntry?.minCacheableCheckedOn ?? entry?.minCacheableCheckedOn ?? null,
    sharedPoolCeiling: entry?.sharedPoolCeiling ?? spec.contextCeiling ?? null,
    outputIncludesThinking: spec.outputIncludesThinking !== false,
    scheduleId: hasCustomOverride ? 'custom-override' : 'catalog-unified',
    upcomingChange: null,
    assumedModel: detectAssumedModelAlias(rawModel === 'unknown' ? '' : rawModel, spec.id).assumedModel
  };
}

function buildUnmappedRateCard(rawModel, label, catalogEntry) {
  return {
    modelId: rawModel,
    rawModel,
    label: label ? String(label).trim() : null,
    unmappedModel: true,
    unmapped_model: true,
    unknownModel: true,
    cachedReadWeight: DEFAULT_UNMAPPED_CACHED_WEIGHT,
    inputPer1M: null,
    cachedReadPer1M: null,
    readPer1M: null,
    write5mPer1M: null,
    write1hPer1M: null,
    outputPer1M: null,
    baseInputPer1M: null,
    baseCachedReadPer1M: null,
    baseWrite5mPer1M: null,
    baseWrite1hPer1M: null,
    baseOutputPer1M: null,
    contextCeiling: 200000,
    operationalSoftCeiling: 160000,
    hasLongContextCliff: false,
    cliffThresholdTokens: null,
    inLongContextCliff: false,
    cliffTriggered: false,
    preCliffWarningTriggered: false,
    minCacheableTokens: catalogEntry?.minCacheableTokens ?? DEFAULT_WEIGHT_CACHE_THRESHOLD,
    minCacheableSourceUrl: catalogEntry?.minCacheableSourceUrl ?? null,
    minCacheableCheckedOn: catalogEntry?.minCacheableCheckedOn ?? null,
    sharedPoolCeiling: null,
    outputIncludesThinking: true,
    scheduleId: 'unmapped',
    upcomingChange: null
  };
}

function findPolicyRateOverride(cwd, rawModel, canonicalId) {
  if (!cwd) return null;
  const policy = loadBurnoffPolicy(cwd);
  const overrides = policy?.pricing?.overrides;
  if (!overrides || typeof overrides !== 'object') return null;
  const candidates = [
    rawModel,
    canonicalId,
    String(rawModel || '').toLowerCase(),
    String(canonicalId || '').toLowerCase(),
    '*'
  ].filter(Boolean);
  for (const key of candidates) {
    if (overrides[key] && typeof overrides[key] === 'object' && !Array.isArray(overrides[key])) {
      return overrides[key];
    }
  }
  return null;
}

function applyPolicyRateOverrideToCard(card, override) {
  if (!override) return card;
  const input = Number.isFinite(Number(override.input)) ? Number(override.input) : card.inputPer1M;
  const output = Number.isFinite(Number(override.output)) ? Number(override.output) : card.outputPer1M;
  const read = Number.isFinite(Number(override.read))
    ? Number(override.read)
    : Number.isFinite(Number(input))
      ? Number((input * (card.cachedReadWeight || 0.1)).toFixed(4))
      : card.cachedReadPer1M;
  const write5m = Number.isFinite(Number(override.write5m))
    ? Number(override.write5m)
    : Number.isFinite(Number(input))
      ? Number((input * 1.25).toFixed(4))
      : card.write5mPer1M;
  const write1h = Number.isFinite(Number(override.write1h))
    ? Number(override.write1h)
    : Number.isFinite(Number(input))
      ? Number((input * 2.0).toFixed(4))
      : card.write1hPer1M;
  return {
    ...card,
    unmappedModel: false,
    unmapped_model: false,
    unknownModel: false,
    inputPer1M: input,
    outputPer1M: output,
    cachedReadPer1M: read,
    readPer1M: read,
    write5mPer1M: write5m,
    write1hPer1M: write1h,
    baseInputPer1M: input,
    baseOutputPer1M: output,
    baseCachedReadPer1M: read,
    baseWrite5mPer1M: write5m,
    baseWrite1hPer1M: write1h,
    scheduleId: 'policy-override',
    pricingMetadata: getCatalogMetadata()
  };
}

/**
 * Resolves the date-aware rate card entry for a call given `{ model, label, timestampMs, promptTokens, serviceTier }`.
 * @param {Record<string, any>} [params]
 * @returns {import('../../types.mjs').RateCard}
 */
export function resolveModelRateCard({
  model = '',
  label = '',
  timestampMs = null,
  eventTimestampUtc = null,
  timestamp = null,
  promptTokens = 0,
  serviceTier = 'standard',
  cwd = null,
  homeDir = null
} = {}) {
  const rawModel = String(model || label || '').trim() || 'unknown';
  const evalTsMs = toEpochMs(eventTimestampUtc ?? timestampMs ?? timestamp, Date.now());
  const requestedCanonicalId = resolveCanonicalModelId(model, label);
  const reroute = resolveScheduledReroute(requestedCanonicalId, evalTsMs);
  const canonicalId = reroute ? reroute.toModelId : requestedCanonicalId;
  const entry = canonicalId ? RATE_CARD_MODELS[canonicalId] : null;
  const catalogEntry = reroute
    ? lookupCatalogEntry(canonicalId, '')
    : lookupCatalogEntry(canonicalId || model, label) || lookupCatalogEntry(model, label);
  const prompt = Math.max(0, Number(promptTokens || 0));
  const policyOverride = findPolicyRateOverride(cwd, rawModel, canonicalId);

  const customCeilings = cwd || homeDir ? loadCustomCeilings({ cwd, homeDir }) : loadCustomCeilings({});
  const ceilingSourceMap =
    customCeilings && typeof customCeilings === 'object'
      ? customCeilings.models && typeof customCeilings.models === 'object'
        ? customCeilings.models
        : customCeilings.ceilings && typeof customCeilings.ceilings === 'object'
          ? customCeilings.ceilings
          : customCeilings
      : null;
  const hasCustomOverride = Boolean(
    ceilingSourceMap &&
    Object.keys(ceilingSourceMap).some((k) => {
      const lk = k.toLowerCase();
      return lk === '*' || lk === rawModel.toLowerCase() || (canonicalId && lk === canonicalId.toLowerCase());
    })
  );

  if (!entry || hasCustomOverride) {
    const spec = getModelSpec(model || label || '', { cwd, homeDir, customCeilings });
    if (spec && !spec.unknownModel && spec.ratesPer1M) {
      return resolveCatalogFallbackCard({
        spec,
        rawModel,
        label,
        prompt,
        evalTsMs,
        serviceTier,
        hasCustomOverride,
        catalogEntry,
        entry
      });
    }
  }

  if (!entry) {
    const unmapped = buildUnmappedRateCard(rawModel, label, catalogEntry);
    return policyOverride ? applyPolicyRateOverrideToCard(unmapped, policyOverride) : unmapped;
  }

  const tierKey =
    String(serviceTier || 'standard')
      .toLowerCase()
      .trim() === 'priority'
      ? 'priority'
      : 'standard';
  const sched =
    entry.schedules.find((s) => isWithinSchedule(evalTsMs, s)) || entry.schedules[entry.schedules.length - 1];
  const baseRates = sched[tierKey] || sched.standard;
  const cliffActive = Boolean(entry.cliffThresholdTokens && prompt > entry.cliffThresholdTokens && sched.cliff);
  const preCliffWarningTriggered = Boolean(
    entry.cliffThresholdTokens &&
    prompt >= (entry.preCliffWarningTokens || Math.round(entry.cliffThresholdTokens * 0.9))
  );
  const activeRates = cliffActive ? sched.cliff : baseRates;
  const nextSchedIdx = entry.schedules.indexOf(sched) + 1;
  const nextSched = nextSchedIdx > 0 && nextSchedIdx < entry.schedules.length ? entry.schedules[nextSchedIdx] : null;
  const nextBase = nextSched ? nextSched[tierKey] || nextSched.standard : null;

  const upcomingChange =
    nextSched && nextSched.effectiveFromUtc && nextBase
      ? {
          effectiveFromUtc: nextSched.effectiveFromUtc,
          effectiveFromMs: Date.parse(nextSched.effectiveFromUtc),
          multiplier: baseRates.inputPer1M > 0 ? Number((nextBase.inputPer1M / baseRates.inputPer1M).toFixed(4)) : null,
          nextRates: nextBase
        }
      : null;

  const resolvedCard = {
    modelId: entry.modelId,
    rawModel,
    label: entry.label,
    unmappedModel: false,
    unmapped_model: false,
    unknownModel: false,
    cachedReadWeight: entry.cachedReadWeight,
    inputPer1M: activeRates.inputPer1M,
    cachedReadPer1M: activeRates.cachedReadPer1M,
    readPer1M: activeRates.cachedReadPer1M,
    write5mPer1M: activeRates.write5mPer1M,
    write1hPer1M: activeRates.write1hPer1M,
    outputPer1M: activeRates.outputPer1M,
    baseInputPer1M: baseRates.inputPer1M,
    baseCachedReadPer1M: baseRates.cachedReadPer1M,
    baseWrite5mPer1M: baseRates.write5mPer1M,
    baseWrite1hPer1M: baseRates.write1hPer1M,
    baseOutputPer1M: baseRates.outputPer1M,
    contextCeiling: entry.contextCeiling ?? 200000,
    operationalSoftCeiling: entry.operationalSoftCeiling ?? 160000,
    hasLongContextCliff: Boolean(entry.cliffThresholdTokens),
    cliffThresholdTokens: entry.cliffThresholdTokens,
    inLongContextCliff: cliffActive,
    cliffTriggered: cliffActive,
    preCliffWarningTriggered,
    minCacheableTokens: catalogEntry?.minCacheableTokens ?? entry.minCacheableTokens ?? DEFAULT_WEIGHT_CACHE_THRESHOLD,
    minCacheableSourceUrl: catalogEntry?.minCacheableSourceUrl ?? entry.minCacheableSourceUrl ?? null,
    minCacheableCheckedOn: catalogEntry?.minCacheableCheckedOn ?? entry.minCacheableCheckedOn ?? null,
    sharedPoolCeiling: entry.sharedPoolCeiling,
    outputIncludesThinking: entry.outputIncludesThinking,
    scheduleId: sched.id,
    upcomingChange,
    reroutedFrom: reroute ? reroute.fromModelId : null,
    rerouteEffectiveFromUtc: reroute ? reroute.effectiveFromUtc : null,
    assumedModel: detectAssumedModelAlias(model || label || '', entry.modelId).assumedModel
  };
  return policyOverride ? applyPolicyRateOverrideToCard(resolvedCard, policyOverride) : resolvedCard;
}

/**
 * Infers effort tier (`low`, `medium`, `high`, `xhigh`) from explicit effort fields, label, or model slug.
 * @param {{ effort?: string, thinkingEffort?: string, label?: string, model?: string }} [params]
 */
export function inferEffortTier({ effort = '', thinkingEffort = '', label = '', model = '' } = {}) {
  const explicit = normalizeEffortCandidate(effort) || normalizeEffortCandidate(thinkingEffort);
  const haystack = explicit || `${String(label || '')} ${String(model || '')}`.toLowerCase();
  if (/(?:^|[^a-z])(xhigh|extra)(?:$|[^a-z])/.test(haystack)) return 'xhigh';
  if (/(?:^|[^a-z])high(?:$|[^a-z])/.test(haystack)) return 'high';
  if (/(?:^|[^a-z])low(?:$|[^a-z])/.test(haystack)) return 'low';
  if (/(?:^|[^a-z])(med|medium)(?:$|[^a-z])/.test(haystack)) return 'medium';
  return 'medium';
}

/**
 * Resolves subscription 5h/weekly quota multiplier weights per API dollar alongside catalog effort multipliers
 * and headless/custom-agent invocation adjustments.
 * @param {Record<string, any>} [params]
 */
export function resolveSubscriptionQuotaWeight({
  model = '',
  label = '',
  timestampMs = null,
  effort = '',
  thinkingEffort = '',
  entrypoint = null,
  acpCustomAgent = false,
  clientVersion = null
} = {}) {
  const evalTsMs = toEpochMs(timestampMs, Date.now());
  const requestedCanonicalId = resolveCanonicalModelId(model, label);
  const reroute = resolveScheduledReroute(requestedCanonicalId, evalTsMs);
  const canonicalId =
    (reroute ? reroute.toModelId : requestedCanonicalId) || String(model || label || 'unknown').trim() || 'unknown';
  const effortTier = inferEffortTier({ effort, thinkingEffort, label, model });
  const subscriptionQuotaWeightPerUsd =
    canonicalId === 'gemini-4-carbon' || canonicalId === 'gemini-4-argon'
      ? SUBSCRIPTION_QUOTA_CONSTANTS.ARGON_CARBON_PER_USD_WEIGHT
      : SUBSCRIPTION_QUOTA_CONSTANTS.HYDROGEN_BASELINE_PER_USD_WEIGHT;

  const catalogRow = CATALOG_QUOTA_MULTIPLIERS[canonicalId];
  const catalogEffortMultiplier = catalogRow ? Number(catalogRow[effortTier] ?? catalogRow.medium ?? 1.0) : 1.0;

  let invocationMultiplier = 1.0;
  const invocationTags = [];
  let isHeuristic = false;

  const trimmedVer = clientVersion ? String(clientVersion).trim() : '';
  const affectedVersions = SUBSCRIPTION_QUOTA_CONSTANTS.ACP_CUSTOM_AGENT_AFFECTED_VERSIONS || [
    SUBSCRIPTION_QUOTA_CONSTANTS.ACP_CUSTOM_AGENT_AFFECTED_VERSION
  ];
  const acpVersionAffected = !trimmedVer || affectedVersions.some((v) => trimmedVer === v || trimmedVer.startsWith(v));
  if (acpCustomAgent === true && acpVersionAffected) {
    invocationMultiplier *= SUBSCRIPTION_QUOTA_CONSTANTS.ACP_CUSTOM_AGENT_MULTIPLIER;
    invocationTags.push('acp_custom_agent_4x');
  }

  if (
    String(entrypoint || '')
      .trim()
      .toLowerCase() === 'sdk-cli'
  ) {
    invocationMultiplier *= SUBSCRIPTION_QUOTA_CONSTANTS.SDK_CLI_HEADLESS_MULTIPLIER;
    invocationTags.push('sdk_cli_1.8x_heuristic');
    isHeuristic = true;
  }

  return {
    modelId: canonicalId,
    effort: effortTier,
    subscriptionQuotaWeightPerUsd,
    catalogEffortMultiplier,
    invocationMultiplier: Number(invocationMultiplier.toFixed(4)),
    combinedQuotaMultiplier: Number((subscriptionQuotaWeightPerUsd * invocationMultiplier).toFixed(4)),
    invocationTags,
    isHeuristic
  };
}
