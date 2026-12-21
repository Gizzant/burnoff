/**
 * @file src/config/pricing/resolve-model.mjs
 * Model canonicalization, alias mapping, confirmed reroute lookup, and catalog rate-card projection.
 */

import { loadModelCatalog } from '../loader.mjs';

export const DEFAULT_UNMAPPED_CACHED_WEIGHT = 0.05;
const ANTHROPIC_MIN_CACHEABLE_SOURCE_URL = 'https://platform.claude.com/docs/en/build-with-claude/prompt-caching';
const ANTHROPIC_MIN_CACHEABLE_CHECKED_ON = '2026-11-28';

const BASE_CATALOG = loadModelCatalog({ customCeilings: null });
export const CATALOG_MODELS = BASE_CATALOG?.models || Object.freeze({});

function freezeRates(inputPer1M, cachedReadPer1M, outputPer1M, write5mPer1M = inputPer1M, write1hPer1M = inputPer1M) {
  return Object.freeze({
    inputPer1M,
    cachedReadPer1M,
    write5mPer1M,
    write1hPer1M,
    outputPer1M
  });
}

function freezeSchedule(id, effectiveFromUtc, effectiveUntilUtc, standard, priority = standard, cliff = null) {
  return Object.freeze({
    id,
    effectiveFromUtc,
    effectiveUntilUtc,
    standard,
    priority,
    cliff
  });
}

/**
 * Converts a catalog rate bucket into frozen per-1M fields.
 * @param {Record<string, any> | null | undefined} ratesObj
 * @param {Record<string, any> | null} [fallbackRates]
 */
export function toFrozenRateBucket(ratesObj, fallbackRates = null) {
  const src = ratesObj && typeof ratesObj === 'object' ? ratesObj : fallbackRates || {};
  const input = Number(src.input ?? 0);
  const output = Number(src.output ?? 0);
  const read = Number(src.read ?? 0);
  const write5m = Number(src.write5m ?? input);
  const write1h = Number(src.write1h ?? input);
  return freezeRates(input, read, output, write5m, write1h);
}

function buildSchedulesForSpec(catKey, spec, cliffRates) {
  if (Array.isArray(spec.rateSchedules) && spec.rateSchedules.length > 0) {
    return spec.rateSchedules.map((sched, idx) => {
      const std = toFrozenRateBucket(sched.ratesPer1M, spec.ratesPer1M);
      const pri = sched.priorityRatesPer1M
        ? toFrozenRateBucket(sched.priorityRatesPer1M, std)
        : spec.priorityRatesPer1M
          ? toFrozenRateBucket(spec.priorityRatesPer1M, std)
          : std;
      const fromUtc =
        !sched.effectiveFrom || sched.effectiveFrom === '1970-01-01T00:00:00Z' ? null : sched.effectiveFrom;
      return freezeSchedule(
        sched.id || `${catKey}-${sched.window || `sched-${idx}`}`,
        fromUtc,
        sched.effectiveUntil || null,
        std,
        pri,
        cliffRates
      );
    });
  }
  const std = toFrozenRateBucket(spec.ratesPer1M);
  const pri = spec.priorityRatesPer1M ? toFrozenRateBucket(spec.priorityRatesPer1M, std) : std;
  return [freezeSchedule(`${catKey}-standard`, null, null, std, pri, cliffRates)];
}

/**
 * Projects catalog model definitions into frozen rate-card model entries.
 * @param {Record<string, any>} [catalogModels]
 */
export function buildRateCardModelsFromCatalog(catalogModels = {}) {
  /** @type {Record<string, any>} */
  const models = {};
  for (const [catKey, spec] of Object.entries(catalogModels || {})) {
    if (!spec || typeof spec !== 'object' || !spec.ratesPer1M) continue;
    const modelId = spec.rateCardId || spec.id || catKey;
    const cliffSpec = spec.pricingCliff && typeof spec.pricingCliff === 'object' ? spec.pricingCliff : null;
    const cliffThresholdTokens =
      typeof cliffSpec?.thresholdTokens === 'number' && cliffSpec.thresholdTokens > 0
        ? cliffSpec.thresholdTokens
        : null;
    const preCliffWarningTokens = cliffThresholdTokens
      ? Number(cliffSpec?.preCliffWarningTokens || Math.round(cliffThresholdTokens * 0.9))
      : null;
    const cliffRates = cliffSpec?.ratesPer1MAboveCliff ? toFrozenRateBucket(cliffSpec.ratesPer1MAboveCliff) : null;
    const schedules = buildSchedulesForSpec(catKey, spec, cliffRates);

    const cachedReadWeight =
      typeof spec.multipliers?.read === 'number'
        ? spec.multipliers.read
        : spec.ratesPer1M.input > 0
          ? Number((spec.ratesPer1M.read / spec.ratesPer1M.input).toFixed(4))
          : DEFAULT_UNMAPPED_CACHED_WEIGHT;

    models[modelId] = Object.freeze({
      modelId,
      label: spec.label || modelId,
      cachedReadWeight,
      minCacheableTokens: spec.minCacheableTokens ?? 4096,
      ...(spec.minCacheableSourceUrl ? { minCacheableSourceUrl: spec.minCacheableSourceUrl } : {}),
      ...(spec.minCacheableCheckedOn ? { minCacheableCheckedOn: spec.minCacheableCheckedOn } : {}),
      contextCeiling: spec.contextCeiling ?? 200000,
      operationalSoftCeiling: spec.operationalSoftCeiling ?? 160000,
      sharedPoolCeiling: spec.sharedPoolCeiling ?? spec.contextCeiling ?? 200000,
      cliffThresholdTokens,
      preCliffWarningTokens,
      outputIncludesThinking: spec.outputIncludesThinking !== false,
      schedules: Object.freeze(schedules)
    });
  }
  return Object.freeze(models);
}

export const RATE_CARD_MODELS = buildRateCardModelsFromCatalog(CATALOG_MODELS);

/**
 * Normalizes numeric timestamps (ms or seconds), Date objects, or ISO strings into epoch milliseconds.
 * @param {any} rawTs
 * @param {number} [fallbackMs]
 * @returns {number}
 */
export function toEpochMs(rawTs, fallbackMs = Date.now()) {
  if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
    return rawTs > 0 && rawTs < 1e12 ? rawTs * 1000 : rawTs;
  }
  if (rawTs instanceof Date) {
    const ms = rawTs.getTime();
    return Number.isFinite(ms) ? ms : fallbackMs;
  }
  if (typeof rawTs === 'string' && rawTs.trim()) {
    const num = Number(rawTs.trim());
    if (Number.isFinite(num) && /^\d+(?:\.\d+)?$/.test(rawTs.trim())) {
      return num > 0 && num < 1e12 ? num * 1000 : num;
    }
    const ms = Date.parse(rawTs.trim());
    if (Number.isFinite(ms)) return ms;
  }
  return fallbackMs;
}

/**
 * Strips provider prefixes, effort suffixes, and date tags for canonical model matching.
 * @param {string} [raw]
 * @returns {string}
 */
export function cleanModelString(raw = '') {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/\[[12]m\]/gi, '')
    .replace(
      /\s*\((?:low|medium|med|high|xhigh|extra[\s-]*high|max|minimal|auto|fast|thinking|standard|extended[\s-]*thinking)(?:\s*[,/|]\s*(?:low|medium|med|high|xhigh|extra[\s-]*high|max|minimal|auto|fast|thinking|standard|extended[\s-]*thinking))*\)\s*$/i,
      ''
    )
    .replace(/^(?:google|anthropic|openai|models)\//i, '')
    .replace(/[()]+/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .replace(/@\d{8}$/i, '')
    .replace(/-\d{8}$/i, '')
    .replace(/-\d{4}-\d{2}-\d{2}$/i, '')
    .replace(/-tiered-(?:xhigh|extra-high|high|medium|med|low)$/i, '')
    .replace(/-(?:thinking|fast|latest|xhigh|extra-high|high|medium|med|low)$/i, '');
}

/**
 * Provider-side model reroutes: from `effectiveFromUtc`, requests naming `fromModelId` are served by and billed
 * as `toModelId`. Only entries with `status: 'confirmed'` (verified on a primary provider page) are applied.
 */
export const MODEL_REROUTES = Object.freeze({
  'gemini-2.5-pro': Object.freeze({
    toModelId: 'gemini-3.8-flash',
    status: 'confirmed',
    effectiveFromUtc: '2026-12-01T00:00:00Z',
    sourceUrl: 'https://ai.google.dev/gemini-api/docs/deprecations'
  }),
  'gemini-2.5-flash': Object.freeze({
    toModelId: 'gemini-3.5-flash-lite',
    status: 'confirmed',
    effectiveFromUtc: '2026-12-01T00:00:00Z',
    sourceUrl: 'https://ai.google.dev/gemini-api/docs/deprecations'
  })
});

/**
 * Returns the active reroute for a canonical model id at `timestampMs`, or null.
 * @param {string} [canonicalModelId]
 * @param {number} [timestampMs]
 */
export function resolveScheduledReroute(canonicalModelId = '', timestampMs = Date.now()) {
  const spec = canonicalModelId ? MODEL_REROUTES[canonicalModelId] : null;
  if (!spec || spec.status !== 'confirmed') return null;
  const fromMs = Date.parse(spec.effectiveFromUtc);
  const ts = Number(timestampMs);
  if (!Number.isFinite(fromMs) || !Number.isFinite(ts) || ts < fromMs) return null;
  if (!RATE_CARD_MODELS[spec.toModelId]) return null;
  return { fromModelId: canonicalModelId, ...spec };
}

export const BARE_TIER_ALIASES = new Set(['opus', 'sonnet', 'haiku', 'best', 'opusplan']);

/**
 * Detects whether a raw model identifier is missing or relies on a bare tier alias.
 * @param {string} [rawModel]
 * @param {string | null} [resolvedId]
 */
export function detectAssumedModelAlias(rawModel = '', resolvedId = null) {
  const cleaned = cleanModelString(rawModel);
  if (!cleaned) {
    return { isAssumed: true, assumedModel: resolvedId || 'fallback-3usd-per-1m', reason: 'missing_model_id' };
  }
  if (BARE_TIER_ALIASES.has(cleaned)) {
    return { isAssumed: true, assumedModel: resolvedId || cleaned, reason: 'bare_alias' };
  }
  return { isAssumed: false, assumedModel: null, reason: null };
}

export const DIRECT_ALIASES = Object.freeze({
  m427: 'gemini-4-carbon',
  m437: 'gemini-4-carbon',
  m438: 'gemini-4-carbon',
  m670: 'gemini-4-carbon',
  'gemini-pro-orchestrator': 'gemini-4-carbon',
  'gemini-pro-orchestrator-carbon': 'gemini-4-carbon',
  'orchestrator-carbon': 'gemini-4-carbon',
  'gemini-pro-orchestrator-argon': 'gemini-4-argon',
  'orchestrator-argon': 'gemini-4-argon',
  'gemini-pro-orchestrator-neon': 'gemini-4-neon',
  'orchestrator-neon': 'gemini-4-neon',
  'gemini-pro-orchestrator-hydrogen': 'gemini-4-hydrogen',
  'orchestrator-hydrogen': 'gemini-4-hydrogen',
  'gemini-4-carbon-cyber-permissive': 'gemini-4-carbon',
  'gemini-3-8-flash': 'gemini-3.8-flash',
  'gemini-3.8-flash': 'gemini-3.8-flash',
  'gemini-3-1-pro': 'gemini-3.1-pro',
  'gemini-3.1-pro': 'gemini-3.1-pro',
  'gemini-2-5-pro': 'gemini-2.5-pro',
  'gemini-2.5-pro': 'gemini-2.5-pro',
  'gemini-2-5-flash': 'gemini-2.5-flash',
  'gemini-2.5-flash': 'gemini-2.5-flash',
  'gemini-2-5-flash-lite': 'gemini-2.5-flash-lite',
  'gemini-2.5-flash-lite': 'gemini-2.5-flash-lite',
  'gemini-3-5-flash-lite': 'gemini-3.5-flash-lite',
  'gemini-3.5-flash-lite': 'gemini-3.5-flash-lite',
  'claude-opus-5.5': 'claude-opus-5-5',
  'opus-5-5': 'claude-opus-5-5',
  'opus-5.5': 'claude-opus-5-5',
  opus: 'claude-opus-5-5',
  'claude-sonnet-5.5': 'claude-sonnet-5-5',
  'sonnet-5-5': 'claude-sonnet-5-5',
  'sonnet-5.5': 'claude-sonnet-5-5',
  sonnet: 'claude-sonnet-5-5',
  'claude-fable-5.1': 'claude-fable-5-1',
  'fable-5-1': 'claude-fable-5-1',
  'claude-fable-5.2': 'claude-fable-5-2',
  'fable-5-2': 'claude-fable-5-2',
  'claude-haiku-5.5': 'claude-haiku-5-5',
  'haiku-5-5': 'claude-haiku-5-5',
  'haiku-5.5': 'claude-haiku-5-5',
  haiku: 'claude-haiku-5-5',
  'claude-opus-4-5': 'claude-opus-4-5',
  'claude-opus-4.5': 'claude-opus-4-5',
  'claude-opus-4-5-20251101': 'claude-opus-4-5',
  'opus-4-5': 'claude-opus-4-5',
  'opus-4.5': 'claude-opus-4-5',
  'gpt-6-1-sol': 'gpt-6.1-sol',
  'gpt-6.1-sol': 'gpt-6.1-sol',
  'gpt-6-1-terra': 'gpt-6.1-terra',
  'gpt-6.1-terra': 'gpt-6.1-terra',
  'openai/gpt-6-1-terra': 'gpt-6.1-terra',
  'openai/gpt-6.1-terra': 'gpt-6.1-terra',
  'gpt-6-astra': 'gpt-6-astra',
  'gpt-6.astra': 'gpt-6-astra',
  'openai/gpt-6-astra': 'gpt-6-astra',
  'gpt-6-luna': 'gpt-6-luna',
  'gpt-6.luna': 'gpt-6-luna',
  'openai/gpt-6-luna': 'gpt-6-luna',
  'gpt-6-2-astra': 'gpt-6.2-astra',
  'gpt-6.2-astra': 'gpt-6.2-astra',
  'openai/gpt-6-2-astra': 'gpt-6.2-astra',
  'openai/gpt-6.2-astra': 'gpt-6.2-astra',
  'gpt-6-2-sol': 'gpt-6.2-sol',
  'gpt-6.2-sol': 'gpt-6.2-sol',
  'openai/gpt-6-2-sol': 'gpt-6.2-sol',
  'openai/gpt-6.2-sol': 'gpt-6.2-sol',
  'gpt-5-4': 'gpt-5.4',
  'gpt-5.4': 'gpt-5.4'
});

const FAMILY_SUBSTRING_RULES = Object.freeze([
  ['neon', 'gemini-4-neon'],
  ['carbon', 'gemini-4-carbon'],
  ['argon', 'gemini-4-argon'],
  ['hydrogen', 'gemini-4-hydrogen'],
  ['helium', 'gemini-helium'],
  ['3-8-flash', 'gemini-3.8-flash'],
  ['3.8-flash', 'gemini-3.8-flash'],
  ['3-1-pro', 'gemini-3.1-pro'],
  ['3.1-pro', 'gemini-3.1-pro'],
  ['2-5-pro', 'gemini-2.5-pro'],
  ['2.5-pro', 'gemini-2.5-pro'],
  ['3-5-flash-lite', 'gemini-3.5-flash-lite'],
  ['3.5-flash-lite', 'gemini-3.5-flash-lite'],
  ['2-5-flash-lite', 'gemini-2.5-flash-lite'],
  ['2.5-flash-lite', 'gemini-2.5-flash-lite'],
  ['opus-5-5', 'claude-opus-5-5'],
  ['opus-5.5', 'claude-opus-5-5'],
  ['sonnet-5-5', 'claude-sonnet-5-5'],
  ['sonnet-5.5', 'claude-sonnet-5-5'],
  ['fable-5-2', 'claude-fable-5-2'],
  ['fable-5.2', 'claude-fable-5-2'],
  ['fable-5-1', 'claude-fable-5-1'],
  ['fable-5.1', 'claude-fable-5-1'],
  ['haiku-5-5', 'claude-haiku-5-5'],
  ['haiku-5.5', 'claude-haiku-5-5'],
  ['opus-4-6', 'claude-opus-4-6'],
  ['opus-4.6', 'claude-opus-4-6'],
  ['opus-4-5', 'claude-opus-4-5'],
  ['opus-4.5', 'claude-opus-4-5'],
  ['sonnet-4-6', 'claude-sonnet-4-6'],
  ['sonnet-4.6', 'claude-sonnet-4-6'],
  ['haiku-4-5', 'claude-haiku-4-5'],
  ['haiku-4.5', 'claude-haiku-4-5'],
  ['gpt-6-2-astra', 'gpt-6.2-astra'],
  ['gpt-6.2-astra', 'gpt-6.2-astra'],
  ['gpt-6-2-sol', 'gpt-6.2-sol'],
  ['gpt-6.2-sol', 'gpt-6.2-sol'],
  ['gpt-6-1-terra', 'gpt-6.1-terra'],
  ['gpt-6.1-terra', 'gpt-6.1-terra'],
  ['gpt-6-1-sol', 'gpt-6.1-sol'],
  ['gpt-6.1-sol', 'gpt-6.1-sol'],
  ['gpt-6-astra', 'gpt-6-astra'],
  ['gpt-6-luna', 'gpt-6-luna'],
  ['gpt-5-4', 'gpt-5.4'],
  ['gpt-5.4', 'gpt-5.4']
]);

function detectFamilyFromText(cleanedText) {
  if (!cleanedText) return null;
  if ((cleanedText.includes('2-5-flash') || cleanedText.includes('2.5-flash')) && !cleanedText.includes('flash-lite')) {
    return 'gemini-2.5-flash';
  }
  for (const [needle, target] of FAMILY_SUBSTRING_RULES) {
    if (cleanedText.includes(needle)) return target;
  }
  return null;
}

/**
 * Resolves a model ID and/or UI label into a canonical `RATE_CARD_MODELS` key, or null.
 * @param {string} [model]
 * @param {string} [label]
 * @returns {string | null}
 */
export function resolveCanonicalModelId(model = '', label = '') {
  const normModel = cleanModelString(model);
  const normLabel = cleanModelString(label);

  if (normModel === 'orchestrator') {
    return detectFamilyFromText(normLabel) || null;
  }
  if (normModel.startsWith('gemini-pro-orchestrator')) {
    const labelMatch = detectFamilyFromText(normLabel);
    if (labelMatch) return labelMatch;
    if (DIRECT_ALIASES[normModel]) return DIRECT_ALIASES[normModel];
  }

  for (const candidate of [normModel, normLabel]) {
    if (!candidate) continue;
    if (RATE_CARD_MODELS[candidate]) return candidate;
    if (DIRECT_ALIASES[candidate]) return DIRECT_ALIASES[candidate];
    const hyphenVersion = candidate.replace(/\./g, '-');
    if (RATE_CARD_MODELS[hyphenVersion]) return hyphenVersion;
    const dotVersion = candidate.replace(
      /^([a-z-]+-\d+)-(\d+)(-.+)?$/,
      (_, p, minor, rest) => `${p}.${minor}${rest || ''}`
    );
    if (RATE_CARD_MODELS[dotVersion]) return dotVersion;
    const altClaude = candidate.replace(/^claude-(\d+-\d+)-(opus|sonnet|haiku|fable|mythos)$/, 'claude-$2-$1');
    if (RATE_CARD_MODELS[altClaude]) return altClaude;
    const matched = detectFamilyFromText(candidate);
    if (matched) return matched;
    if (candidate === 'gemini-flash') return 'gemini-3.8-flash';
  }
  return null;
}

/**
 * Looks up raw metadata in `catalog.json` for `minCacheableTokens` and source fields.
 * @param {string} [model]
 * @param {string} [label]
 */
export function lookupCatalogEntry(model = '', label = '') {
  for (const rawCandidate of [model, label]) {
    let cleaned = cleanModelString(rawCandidate);
    if (!cleaned) continue;
    const bedrockMatch = cleaned.match(/^(?:[a-z-]+\.)?anthropic\.(claude-.*)$/);
    if (bedrockMatch) cleaned = bedrockMatch[1];
    cleaned = cleaned.replace(/\./g, '-').replace(/-v\d+(?::\d+)?$/i, '');
    const altOrder = cleaned.match(/^claude-([4-9]\d*-\d+)-(opus|sonnet|haiku|fable|mythos)$/);
    if (altOrder) cleaned = `claude-${altOrder[2]}-${altOrder[1]}`;
    const withPrefix = /^(?:opus|sonnet|haiku|fable|mythos)-/.test(cleaned) ? `claude-${cleaned}` : cleaned;
    const expanded =
      withPrefix === 'claude-opus-4'
        ? 'claude-opus-4-0'
        : withPrefix === 'claude-sonnet-4'
          ? 'claude-sonnet-4-0'
          : withPrefix;
    const aliased = DIRECT_ALIASES[expanded] || expanded;
    if (aliased === 'mythos-preview' || aliased === 'claude-mythos-preview') {
      return {
        minCacheableTokens: 2048,
        minCacheableSourceUrl: ANTHROPIC_MIN_CACHEABLE_SOURCE_URL,
        minCacheableCheckedOn: ANTHROPIC_MIN_CACHEABLE_CHECKED_ON
      };
    }
    if (CATALOG_MODELS[aliased]) return CATALOG_MODELS[aliased];
    if (CATALOG_MODELS[expanded]) return CATALOG_MODELS[expanded];
    if (CATALOG_MODELS[cleaned]) return CATALOG_MODELS[cleaned];
  }
  return null;
}
