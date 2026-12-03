import fs from 'node:fs';
import path from 'node:path';
import { debugConfigSuppressed, getHomeDir } from './paths.mjs';

const CATALOG_URL = new URL('./catalog.json', import.meta.url);
let cachedBaseCatalog = null;
const customCeilingsCache = new Map();
const CUSTOM_CEILINGS_TTL_MS = 500;

export const UNKNOWN_MODEL_ID = 'unknown';
export const CATALOG_STALE_DAYS = 45;

/**
 * Returns catalog date, source, age in days, and staleness (>45 days) for price provenance.
 * @param {{ nowMs?: number, catalog?: Record<string, any> }} [options]
 */
export function getCatalogMetadata(options = {}) {
  const catalog = options.catalog || loadModelCatalog(options);
  const catalogDate = String(catalog?.dateRead || catalog?.catalogVersion || '2026-11-15');
  const dateMs = Date.parse(`${catalogDate}T00:00:00Z`);
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const ageDays = Number.isFinite(dateMs) ? Math.max(0, Math.floor((nowMs - dateMs) / 86_400_000)) : 0;
  return {
    catalogDate,
    source: String(catalog?.source || ''),
    ageDays,
    stale: ageDays > CATALOG_STALE_DAYS,
    staleThresholdDays: CATALOG_STALE_DAYS
  };
}

export function loadModelCatalog(options = {}) {
  if (!cachedBaseCatalog) {
    const raw = fs.readFileSync(CATALOG_URL, 'utf8');
    cachedBaseCatalog = Object.freeze(JSON.parse(raw));
  }
  const customCeilings = options.customCeilings !== undefined ? options.customCeilings : loadCustomCeilings(options);
  if (!customCeilings || typeof customCeilings !== 'object') {
    return cachedBaseCatalog;
  }
  const cloned = JSON.parse(JSON.stringify(cachedBaseCatalog));
  return applyCeilingOverrides(cloned, customCeilings);
}

export function hasExtended1MHint(rawModelId = '', options = {}) {
  if (options?.extendedContext1M === true) return true;
  const raw = String(rawModelId || '')
    .toLowerCase()
    .trim();
  return /\[1m\]|(?:^|[-_:\s])1m(?:$|[-_:\s\]])/.test(raw);
}

export function formatUnknownModelAdvisory(rawModelId = '') {
  const displayId = String(rawModelId || '').trim() || UNKNOWN_MODEL_ID;
  return `Prices for model "${displayId}" are unknown (not in price catalog); dollar figures and price-based holds are disabled.`;
}

const SHORT_MODEL_ALIASES = Object.freeze({
  opus: 'claude-opus-5-5',
  best: 'claude-opus-5-5',
  opusplan: 'claude-opus-5-5',
  sonnet: 'claude-sonnet-5-5',
  haiku: 'claude-haiku-5-5',
  fable: 'claude-fable-5-2',
  mythos: 'claude-mythos-5-2',
  'claude-opus-4': 'claude-opus-4-0',
  'claude-sonnet-4': 'claude-sonnet-4-0',
  'claude-3-5-sonnet-v2': 'claude-3-5-sonnet',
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
  'gemini-flash': 'gemini-3-8-flash'
});

function canonicalizeModelToken(rawModelId = '') {
  let s = String(rawModelId || '')
    .toLowerCase()
    .trim()
    .replace(/\[[12]m\]/gi, '')
    .replace(/[-_:\s]+1m$/g, '')
    .replace(
      /\s*\((?:xhigh|extra[\s-]*high|high|medium|med|low|max|minimal|auto|fast|thinking|standard|extended[\s-]*thinking)(?:\s*[,/|]\s*(?:xhigh|extra[\s-]*high|high|medium|med|low|max|minimal|auto|fast|thinking|standard|extended[\s-]*thinking))*\)\s*$/gi,
      ''
    )
    .trim()
    .replace(/\s+/g, '-');

  if (!s) return '';

  const slashIdx = s.lastIndexOf('/');
  if (slashIdx !== -1) {
    const providerPart = s.slice(0, slashIdx);
    const tail = s.slice(slashIdx + 1);
    if (providerPart === 'anthropic' || providerPart.endsWith('/anthropic')) {
      s = tail;
    } else {
      return s.replace(/\./g, '-');
    }
  }

  const bedrockMatch = s.match(/^(?:[a-z-]+\.)?anthropic\.(claude-.*)$/);
  if (bedrockMatch) {
    s = bedrockMatch[1];
  }

  s = s
    .replace(/\./g, '-')
    .replace(/-v\d+(?::\d+)?$/i, '')
    .replace(/[@-]\d{8}$/i, '')
    .replace(/-tiered-(?:xhigh|extra-high|high|medium|med|low)$/i, '')
    .replace(/-(?:thinking|fast|latest|xhigh|extra-high|high|medium|med|low)$/i, '');

  const altOrder = s.match(/^claude-([4-9]\d*-\d+)-(opus|sonnet|haiku|fable|mythos)$/);
  if (altOrder) {
    s = `claude-${altOrder[2]}-${altOrder[1]}`;
  }
  const threeXOrder = s.match(/^claude-(haiku|sonnet)-(3-[57])$/);
  if (threeXOrder) {
    s = `claude-${threeXOrder[2]}-${threeXOrder[1]}`;
  }

  if (Object.prototype.hasOwnProperty.call(SHORT_MODEL_ALIASES, s)) {
    return SHORT_MODEL_ALIASES[s];
  }
  if (/^(?:opus|sonnet|haiku|fable|mythos)-/.test(s) && !s.startsWith('claude-')) {
    return `claude-${s}`;
  }

  return s;
}

export function loadCustomCeilings(options = {}) {
  if (options.customCeilings && typeof options.customCeilings === 'object') {
    return options.customCeilings;
  }

  const cwd = options.cwd || process.cwd();
  const homeDir = options.homeDir || getHomeDir();
  const explicitPath = typeof options.customCeilingsPath === 'string' ? options.customCeilingsPath.trim() : '';
  const cacheKey = `${cwd}|${homeDir}|${explicitPath}`;
  const nowMs = Date.now();
  const cached = customCeilingsCache.get(cacheKey);
  if (cached && nowMs - cached.ts < CUSTOM_CEILINGS_TTL_MS) {
    return cached.value;
  }

  const candidatePaths = [];
  if (explicitPath) {
    candidatePaths.push(explicitPath);
  }

  // Only load user-owned home overrides (never untrusted repo-local customCeilings.json)
  if (homeDir) {
    candidatePaths.push(path.join(homeDir, '.burnoff', 'customCeilings.json'));
    candidatePaths.push(path.join(homeDir, '.claude', 'customCeilings.json'));
  }

  let resolved = null;
  for (const candidate of candidatePaths) {
    try {
      if (fs.existsSync(candidate)) {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          resolved = parsed;
          break;
        }
      }
    } catch (err) {
      debugConfigSuppressed('loader:loadCustomCeilings', err);
    }
  }
  if (customCeilingsCache.size > 64) customCeilingsCache.clear();
  customCeilingsCache.set(cacheKey, { ts: nowMs, value: resolved });
  return resolved;
}

export function isKnownCatalogModel(rawModelId = '', options = {}) {
  const raw = String(rawModelId || '').trim();
  if (!raw || raw.toLowerCase() === UNKNOWN_MODEL_ID) return false;
  const cleaned = canonicalizeModelToken(raw);
  if (!cleaned) return false;
  const catalog = options.catalog || loadModelCatalog(options);
  return Boolean(catalog?.models && Object.prototype.hasOwnProperty.call(catalog.models, cleaned));
}

export function normalizeModelId(rawModelId = '', options = {}) {
  const catalog = options.catalog || loadModelCatalog(options);
  const raw = String(rawModelId || '').trim();
  if (!raw) return catalog.defaultModel || 'claude-sonnet-5-5';
  const cleaned = canonicalizeModelToken(raw);
  if (!cleaned) return catalog.defaultModel || 'claude-sonnet-5-5';
  if (catalog?.models && Object.prototype.hasOwnProperty.call(catalog.models, cleaned)) {
    return cleaned;
  }
  return UNKNOWN_MODEL_ID;
}

function extractCeilingNumber(val) {
  if (typeof val === 'number' && val > 0) return val;
  if (val && typeof val === 'object') {
    if (typeof val.contextCeiling === 'number' && val.contextCeiling > 0) return val.contextCeiling;
    if (typeof val.ceiling === 'number' && val.ceiling > 0) return val.ceiling;
  }
  return null;
}

export function resolveCustomCeilingForModel(modelId = '', options = {}) {
  const customCeilings = loadCustomCeilings(options);
  if (!customCeilings || typeof customCeilings !== 'object') return null;

  const sourceMap =
    customCeilings.models && typeof customCeilings.models === 'object'
      ? customCeilings.models
      : customCeilings.ceilings && typeof customCeilings.ceilings === 'object'
        ? customCeilings.ceilings
        : customCeilings;

  const normId = normalizeModelId(modelId, options);
  const cleanedRaw = canonicalizeModelToken(modelId);
  if (modelId && Object.prototype.hasOwnProperty.call(sourceMap, modelId)) {
    const direct = extractCeilingNumber(sourceMap[modelId]);
    if (direct !== null) return direct;
  }

  for (const [rawKey, overrideVal] of Object.entries(sourceMap)) {
    if (rawKey === '*' || rawKey === 'schemaVersion') continue;
    const keyMatched =
      (cleanedRaw && (rawKey === cleanedRaw || canonicalizeModelToken(rawKey) === cleanedRaw)) ||
      (normId !== UNKNOWN_MODEL_ID && (rawKey === normId || normalizeModelId(rawKey, options) === normId));
    if (keyMatched) {
      const matched = extractCeilingNumber(overrideVal);
      if (matched !== null) return matched;
    }
  }

  if (Object.prototype.hasOwnProperty.call(sourceMap, '*')) {
    return extractCeilingNumber(sourceMap['*']);
  }
  return null;
}

function applyCeilingOverrides(catalog, customCeilings) {
  if (!customCeilings || typeof customCeilings !== 'object') return catalog;

  const sourceMap =
    customCeilings.models && typeof customCeilings.models === 'object'
      ? customCeilings.models
      : customCeilings.ceilings && typeof customCeilings.ceilings === 'object'
        ? customCeilings.ceilings
        : customCeilings;

  if (typeof sourceMap['*'] === 'number' && sourceMap['*'] > 0) {
    for (const modelSpec of Object.values(catalog.models)) {
      modelSpec.contextCeiling = sourceMap['*'];
    }
  } else if (sourceMap['*'] && typeof sourceMap['*'] === 'object') {
    for (const modelSpec of Object.values(catalog.models)) {
      if (typeof sourceMap['*'].contextCeiling === 'number') modelSpec.contextCeiling = sourceMap['*'].contextCeiling;
      if (typeof sourceMap['*'].operationalSoftCeiling === 'number') {
        modelSpec.operationalSoftCeiling = sourceMap['*'].operationalSoftCeiling;
      }
    }
  }

  for (const [rawKey, overrideVal] of Object.entries(sourceMap)) {
    if (rawKey === '*' || rawKey === 'schemaVersion') continue;
    const cleanedKey = canonicalizeModelToken(rawKey);
    const normId = catalog.models[rawKey]
      ? rawKey
      : catalog.models[cleanedKey]
        ? cleanedKey
        : normalizeModelId(rawKey, { catalog });
    let target = normId !== UNKNOWN_MODEL_ID ? catalog.models[normId] : null;
    if (!target && overrideVal && typeof overrideVal === 'object' && overrideVal.ratesPer1M) {
      const customId = cleanedKey || rawKey;
      catalog.models[customId] = {
        id: customId,
        label: overrideVal.label || customId,
        shortLabel: overrideVal.shortLabel || overrideVal.label || customId,
        family: overrideVal.family || 'custom',
        generation: overrideVal.generation || null,
        contextCeiling: Number(overrideVal.contextCeiling || overrideVal.ceiling || 200000),
        operationalSoftCeiling: Number(overrideVal.operationalSoftCeiling || 160000),
        ratesPer1M: { ...overrideVal.ratesPer1M },
        multipliers: overrideVal.multipliers || { write5m: 1.25, write1h: 2.0, read: 0.1 },
        source: overrideVal.source || 'customCeilings.json',
        dateRead: overrideVal.dateRead || null,
        pricingCliff: overrideVal.pricingCliff || null
      };
      continue;
    }
    if (!target) continue;

    if (typeof overrideVal === 'number' && overrideVal > 0) {
      target.contextCeiling = overrideVal;
    } else if (overrideVal && typeof overrideVal === 'object') {
      if (typeof overrideVal.contextCeiling === 'number' && overrideVal.contextCeiling > 0) {
        target.contextCeiling = overrideVal.contextCeiling;
      }
      if (typeof overrideVal.ceiling === 'number' && overrideVal.ceiling > 0) {
        target.contextCeiling = overrideVal.ceiling;
      }
      if (typeof overrideVal.operationalSoftCeiling === 'number' && overrideVal.operationalSoftCeiling > 0) {
        target.operationalSoftCeiling = overrideVal.operationalSoftCeiling;
      }
      if (overrideVal.ratesPer1M && typeof overrideVal.ratesPer1M === 'object') {
        target.ratesPer1M = { ...target.ratesPer1M, ...overrideVal.ratesPer1M };
      }
    }
  }

  return catalog;
}

export function getModelSpec(modelId = '', options = {}) {
  const catalog = options.catalog || loadModelCatalog(options);
  const rawTrimmed = String(modelId || '').trim();
  if (!rawTrimmed) {
    const fallbackSpec = catalog.models[catalog.defaultModel] || catalog.models['claude-sonnet-5-5'];
    if (
      hasExtended1MHint(modelId, options) &&
      resolveCustomCeilingForModel(fallbackSpec.id, options) === null &&
      fallbackSpec.contextCeiling < 1000000
    ) {
      return { ...fallbackSpec, contextCeiling: 1000000, operationalSoftCeiling: 800000, unknownModel: false };
    }
    return { ...fallbackSpec, unknownModel: false };
  }

  const cleaned = canonicalizeModelToken(rawTrimmed);
  const normId = normalizeModelId(rawTrimmed, { ...options, catalog });
  const directCustomSpec = catalog.models[cleaned] || (normId !== UNKNOWN_MODEL_ID ? catalog.models[normId] : null);

  if (!directCustomSpec || normId === UNKNOWN_MODEL_ID) {
    const customCeiling = resolveCustomCeilingForModel(rawTrimmed, options);
    const defaultCeiling = hasExtended1MHint(rawTrimmed, options) ? 1000000 : 200000;
    const contextCeiling = Number(customCeiling || defaultCeiling);
    return {
      id: UNKNOWN_MODEL_ID,
      rawModelId: rawTrimmed,
      unknownModel: true,
      label: `Unknown Model (${rawTrimmed})`,
      shortLabel: 'Unknown Model',
      family: 'unknown',
      generation: null,
      contextCeiling,
      operationalSoftCeiling: Math.round(contextCeiling * 0.8),
      ratesPer1M: null,
      multipliers: null,
      source: null,
      dateRead: null,
      pricingCliff: null,
      advisory: formatUnknownModelAdvisory(rawTrimmed)
    };
  }

  if (
    (normId === 'claude-opus-4-6' ||
      normId === 'claude-sonnet-4-6' ||
      normId === 'claude-opus-4-5' ||
      normId === 'claude-sonnet-4-5') &&
    hasExtended1MHint(modelId, options) &&
    resolveCustomCeilingForModel(modelId, options) === null
  ) {
    return { ...directCustomSpec, contextCeiling: 1000000, operationalSoftCeiling: 800000, unknownModel: false };
  }

  return { ...directCustomSpec, unknownModel: false };
}

export const resolveModelSpec = getModelSpec;

export function getModelPricingCliff(modelId = '', options = {}) {
  const spec = getModelSpec(modelId, options);
  return spec?.pricingCliff || null;
}

export function estimateTokensFromChars(charCount = 0) {
  const n = Number(charCount || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.ceil(n / 4);
}

function readNonNegTokenCount(usage, keys) {
  for (const key of keys) {
    if (usage[key] !== undefined && usage[key] !== null) {
      const n = Number(usage[key]);
      if (Number.isFinite(n)) return Math.max(0, n);
    }
  }
  return 0;
}

function resolvePromptInputSplit(flat, isInclusive, cacheReadTokens, totalCacheWriteTokens) {
  if (isInclusive) {
    const promptKeys = [
      'promptTokenCount',
      'prompt_token_count',
      'prompt_tokens',
      'promptTokens',
      'totalPromptTokens',
      'totalInputTokens',
      'total_input_tokens'
    ];
    if (flat.input_tokens_details?.cached_tokens !== undefined || flat.promptTokenAccounting === 'inclusive') {
      promptKeys.push('inputTokens', 'input_tokens');
    }
    const rawTotalPrompt = Math.max(cacheReadTokens + totalCacheWriteTokens, readNonNegTokenCount(flat, promptKeys));
    return {
      uncachedInputTokens: Math.max(0, rawTotalPrompt - cacheReadTokens - totalCacheWriteTokens),
      cacheReadTokens
    };
  }

  const uncachedInputTokens = readNonNegTokenCount(flat, [
    'uncachedTokens',
    'uncached',
    'uncachedInputTokens',
    'freshInputTokens',
    'inputTokens',
    'input_tokens'
  ]);
  let adjustedCacheRead = cacheReadTokens;
  if (
    flat.cachedTokens === undefined &&
    flat.cacheRead === undefined &&
    flat.cacheReadTokens === undefined &&
    flat.cacheReadInputTokens === undefined &&
    flat.cache_read_input_tokens === undefined &&
    flat.cachedContentTokenCount === undefined &&
    flat.cached_content_token_count === undefined &&
    flat.cached_tokens !== undefined &&
    totalCacheWriteTokens > 0
  ) {
    adjustedCacheRead = Math.max(0, Number(flat.cached_tokens || 0) - totalCacheWriteTokens);
  }
  return { uncachedInputTokens, cacheReadTokens: adjustedCacheRead };
}

/**
 * @param {Record<string, any>} [usage]
 */
export function extractNormalizedTokenBreakdown(usage = {}) {
  if (!usage || typeof usage !== 'object') {
    return {
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      write5mTokens: 0,
      write1hTokens: 0,
      remainingGenericWriteTokens: 0,
      effectiveWrite5mTokens: 0,
      effectiveWrite1hTokens: 0,
      totalCacheWriteTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0
    };
  }

  const um = usage.usageMetadata && typeof usage.usageMetadata === 'object' ? usage.usageMetadata : null;
  const flat = um ? { ...um, ...usage } : usage;

  const openAiPromptCached = Number(
    flat.prompt_tokens_details?.cached_tokens ?? flat.input_tokens_details?.cached_tokens
  );
  const hasExplicitExclusiveSplit =
    flat.uncachedTokens !== undefined ||
    flat.uncached !== undefined ||
    flat.uncachedInputTokens !== undefined ||
    flat.freshInputTokens !== undefined;
  const isOpenAiInclusive =
    flat.prompt_tokens !== undefined ||
    flat.prompt_tokens_details?.cached_tokens !== undefined ||
    flat.input_tokens_details?.cached_tokens !== undefined;
  const isGeminiInclusive = flat.promptTokenCount !== undefined || flat.prompt_token_count !== undefined;
  const isInclusive =
    !hasExplicitExclusiveSplit &&
    flat.promptTokenAccounting !== 'exclusive' &&
    (flat.promptTokenAccounting === 'inclusive' || isGeminiInclusive || isOpenAiInclusive);

  const initialCacheRead = Math.max(
    readNonNegTokenCount(flat, [
      'cachedContentTokenCount',
      'cached_content_token_count',
      'cachedTokens',
      'cached_tokens',
      'cached',
      'cacheRead',
      'cacheReadTokens',
      'cache_read_tokens',
      'cacheReadInputTokens',
      'cache_read_input_tokens'
    ]),
    Number.isFinite(openAiPromptCached) ? Math.max(0, openAiPromptCached) : 0
  );

  const nestedCreation = flat.cache_creation && typeof flat.cache_creation === 'object' ? flat.cache_creation : null;
  const write5mTokens = readNonNegTokenCount({ ...flat, _nested5m: nestedCreation?.ephemeral_5m_input_tokens }, [
    'cacheWrite5mTokens',
    'write5mTokens',
    'cache_write_5m_tokens',
    'cache_creation_ephemeral_5m_input_tokens',
    'cacheCreationEphemeral5mInputTokens',
    '_nested5m'
  ]);
  const write1hTokens = readNonNegTokenCount({ ...flat, _nested1h: nestedCreation?.ephemeral_1h_input_tokens }, [
    'cacheWrite1hTokens',
    'write1hTokens',
    'cache_write_1h_tokens',
    'cache_creation_ephemeral_1h_input_tokens',
    'cacheCreationEphemeral1hInputTokens',
    '_nested1h'
  ]);
  const genericWriteTokens = readNonNegTokenCount(flat, [
    'cacheCreationTokens',
    'cacheWriteTokens',
    'cacheCreationInputTokens',
    'cache_creation_input_tokens',
    'lastWriteTokens'
  ]);

  const remainingGenericWriteTokens = Math.max(0, genericWriteTokens - (write5mTokens + write1hTokens));
  const defaultTier = flat.cacheTtlTier === '1h' || flat.ttlTier === '1h' ? '1h' : '5m';
  const effectiveWrite5mTokens = write5mTokens + (defaultTier === '5m' ? remainingGenericWriteTokens : 0);
  const effectiveWrite1hTokens = write1hTokens + (defaultTier === '1h' ? remainingGenericWriteTokens : 0);
  const totalCacheWriteTokens = effectiveWrite5mTokens + effectiveWrite1hTokens;

  const { uncachedInputTokens, cacheReadTokens } = resolvePromptInputSplit(
    flat,
    isInclusive,
    initialCacheRead,
    totalCacheWriteTokens
  );

  const outputTokens = readNonNegTokenCount(flat, [
    'outputTokens',
    'output',
    'output_tokens',
    'candidatesTokenCount',
    'completion_tokens',
    'lastOutputTokens'
  ]);
  const thinkingTokens = readNonNegTokenCount(
    {
      ...flat,
      _outDetailsThink: flat.output_tokens_details?.thinking_tokens,
      _outDetailsReason: flat.output_tokens_details?.reasoning_tokens,
      _compDetailsReason: flat.completion_tokens_details?.reasoning_tokens,
      _nestedThink: nestedCreation?.thinking_tokens
    },
    [
      'thinkingTokens',
      'thinking_tokens',
      'thoughtsTokenCount',
      'thoughts_token_count',
      '_outDetailsThink',
      '_outDetailsReason',
      '_compDetailsReason',
      'reasoning_tokens',
      '_nestedThink',
      'lastThinkingTokens'
    ]
  );

  return {
    uncachedInputTokens,
    cacheReadTokens,
    write5mTokens,
    write1hTokens,
    remainingGenericWriteTokens,
    effectiveWrite5mTokens,
    effectiveWrite1hTokens,
    totalCacheWriteTokens,
    outputTokens,
    thinkingTokens
  };
}

/**
 * @param {Record<string, any>} [usage]
 */
export function computeTotalPromptTokens(usage = {}) {
  if (!usage || typeof usage !== 'object') return 0;

  if (usage.turnPromptTokens !== undefined && usage.turnPromptTokens !== null) {
    const breakdown = extractNormalizedTokenBreakdown(usage);
    const splitSum = breakdown.uncachedInputTokens + breakdown.cacheReadTokens + breakdown.totalCacheWriteTokens;
    return Math.max(splitSum, Math.max(0, Number(usage.turnPromptTokens)));
  }

  const breakdown = extractNormalizedTokenBreakdown(usage);
  const computedPromptTokens =
    breakdown.uncachedInputTokens + breakdown.cacheReadTokens + breakdown.totalCacheWriteTokens;

  const hasExplicitUncached =
    usage.uncachedTokens !== undefined ||
    usage.uncached !== undefined ||
    usage.uncachedInputTokens !== undefined ||
    usage.freshInputTokens !== undefined ||
    (usage.promptTokenAccounting !== 'inclusive' &&
      usage.input_tokens_details?.cached_tokens === undefined &&
      usage.prompt_tokens === undefined &&
      usage.promptTokenCount === undefined &&
      (usage.inputTokens !== undefined || usage.input_tokens !== undefined));

  const hasCache = breakdown.cacheReadTokens > 0 || breakdown.totalCacheWriteTokens > 0;
  if (hasExplicitUncached && hasCache) {
    return computedPromptTokens;
  }

  const explicitSingleTurnTotal = Math.max(
    0,
    Number(
      usage.promptTokenCount ??
        usage.prompt_token_count ??
        usage.prompt_tokens ??
        usage.promptTokens ??
        usage.totalPromptTokens ??
        usage.totalInputTokens ??
        usage.total_input_tokens ??
        0
    )
  );

  return Math.max(computedPromptTokens, explicitSingleTurnTotal);
}

export default {
  UNKNOWN_MODEL_ID,
  formatUnknownModelAdvisory,
  hasExtended1MHint,
  isKnownCatalogModel,
  normalizeModelId,
  loadCustomCeilings,
  resolveCustomCeilingForModel,
  loadModelCatalog,
  getModelSpec,
  resolveModelSpec,
  getModelPricingCliff,
  estimateTokensFromChars,
  extractNormalizedTokenBreakdown,
  computeTotalPromptTokens
};
