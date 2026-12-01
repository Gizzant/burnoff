import fs from 'node:fs';
import path from 'node:path';
import { debugConfigSuppressed, getHomeDir } from './paths.mjs';

const CATALOG_URL = new URL('./catalog.json', import.meta.url);
let cachedBaseCatalog = null;
const customCeilingsCache = new Map();
const CUSTOM_CEILINGS_TTL_MS = 500;

export const UNKNOWN_MODEL_ID = 'unknown';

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

  if (cwd && cwd !== '.') {
    candidatePaths.push(path.join(cwd, '.claude', 'burnoff', 'customCeilings.json'));
    candidatePaths.push(path.join(cwd, 'customCeilings.json'));
    candidatePaths.push(path.join(cwd, '.claude', 'customCeilings.json'));
  }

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

  const uncachedInputTokens = Math.max(
    0,
    Number(usage.uncachedInputTokens ?? usage.freshInputTokens ?? usage.inputTokens ?? usage.input_tokens ?? 0)
  );
  const cacheReadTokens = Math.max(
    0,
    Number(usage.cacheReadTokens ?? usage.cacheReadInputTokens ?? usage.cache_read_input_tokens ?? 0)
  );
  const nestedCreation = usage.cache_creation && typeof usage.cache_creation === 'object' ? usage.cache_creation : null;

  const write5mTokens = Math.max(
    0,
    Number(usage.cacheWrite5mTokens ?? usage.cache_write_5m_tokens ?? nestedCreation?.ephemeral_5m_input_tokens ?? 0)
  );
  const write1hTokens = Math.max(
    0,
    Number(usage.cacheWrite1hTokens ?? usage.cache_write_1h_tokens ?? nestedCreation?.ephemeral_1h_input_tokens ?? 0)
  );
  const genericWriteTokens = Math.max(
    0,
    Number(
      usage.cacheWriteTokens ??
        usage.cacheCreationInputTokens ??
        usage.cache_creation_input_tokens ??
        usage.lastWriteTokens ??
        0
    )
  );

  const remainingGenericWriteTokens = Math.max(0, genericWriteTokens - (write5mTokens + write1hTokens));
  const defaultTier = usage.cacheTtlTier === '1h' || usage.ttlTier === '1h' ? '1h' : '5m';
  const effectiveWrite5mTokens = write5mTokens + (defaultTier === '5m' ? remainingGenericWriteTokens : 0);
  const effectiveWrite1hTokens = write1hTokens + (defaultTier === '1h' ? remainingGenericWriteTokens : 0);
  const totalCacheWriteTokens = effectiveWrite5mTokens + effectiveWrite1hTokens;

  const outputTokens = Math.max(0, Number(usage.outputTokens ?? usage.output_tokens ?? usage.lastOutputTokens ?? 0));
  const thinkingTokens = Math.max(
    0,
    Number(
      usage.thinkingTokens ??
        usage.thinking_tokens ??
        usage.output_tokens_details?.thinking_tokens ??
        usage.output_tokens_details?.reasoning_tokens ??
        usage.completion_tokens_details?.reasoning_tokens ??
        usage.reasoning_tokens ??
        nestedCreation?.thinking_tokens ??
        usage.lastThinkingTokens ??
        0
    )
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
  const hasExplicitCacheRead =
    usage.cacheReadTokens !== undefined ||
    usage.cacheReadInputTokens !== undefined ||
    usage.cache_read_input_tokens !== undefined;
  const unattributedCached = !hasExplicitCacheRead
    ? Math.max(0, Number(usage.cachedTokens ?? usage.cached_tokens ?? 0) - breakdown.totalCacheWriteTokens)
    : 0;

  const computedPromptTokens =
    breakdown.uncachedInputTokens + breakdown.cacheReadTokens + breakdown.totalCacheWriteTokens + unattributedCached;

  const hasExplicitUncached =
    usage.uncachedInputTokens !== undefined ||
    usage.freshInputTokens !== undefined ||
    usage.inputTokens !== undefined ||
    usage.input_tokens !== undefined;

  if (hasExplicitUncached && (hasExplicitCacheRead || breakdown.totalCacheWriteTokens > 0)) {
    return computedPromptTokens;
  }

  const explicitSingleTurnTotal = Math.max(
    0,
    Number(usage.totalPromptTokens ?? usage.totalInputTokens ?? usage.total_input_tokens ?? 0)
  );

  return Math.max(computedPromptTokens, explicitSingleTurnTotal);
}

function parseScheduleTimestampMs(rawTs) {
  if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
    return rawTs > 0 && rawTs < 1e12 ? rawTs * 1000 : rawTs;
  }
  if (rawTs instanceof Date) {
    const ms = rawTs.getTime();
    return Number.isFinite(ms) ? ms : Date.now();
  }
  if (typeof rawTs === 'string' && rawTs.trim()) {
    const parsed = Date.parse(rawTs.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function isWithinRateSchedule(tsMs, sched) {
  if (!sched || typeof sched !== 'object') return false;
  if (sched.effectiveFrom) {
    const fromMs = Date.parse(sched.effectiveFrom);
    if (Number.isFinite(fromMs) && tsMs < fromMs) return false;
  }
  if (sched.effectiveUntil) {
    const untilStr = String(sched.effectiveUntil).trim();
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

export function resolveEffectiveRates(modelId = 'claude-sonnet-5-5', totalPromptTokens = 0, options = {}) {
  const spec = getModelSpec(modelId, options);
  const promptTokens = Math.max(0, Number(totalPromptTokens || 0));

  if (spec.unknownModel) {
    return {
      modelId: UNKNOWN_MODEL_ID,
      rawModelId: spec.rawModelId || String(modelId || '').trim(),
      unknownModel: true,
      unmappedModel: true,
      unmapped_model: true,
      cachedReadWeight: 0.05,
      label: spec.label,
      shortLabel: spec.shortLabel || 'Unknown Model',
      family: 'unknown',
      contextCeiling: spec.contextCeiling,
      operationalSoftCeiling: spec.operationalSoftCeiling,
      inputPer1M: null,
      outputPer1M: null,
      write5mPer1M: null,
      write1hPer1M: null,
      readPer1M: null,
      multipliers: null,
      source: null,
      dateRead: null,
      cliffTriggered: false,
      preCliffWarningTriggered: false,
      cliffThresholdTokens: null,
      cliffMultiplier: 1.0,
      outputIncludesThinking: true,
      advisory: spec.advisory || formatUnknownModelAdvisory(modelId)
    };
  }

  const isPriorityTier =
    String(options.serviceTier || 'standard')
      .toLowerCase()
      .trim() === 'priority';
  let baseRates = isPriorityTier && spec.priorityRatesPer1M ? spec.priorityRatesPer1M : spec.ratesPer1M;
  let scheduleWindow = 'standard';
  if (Array.isArray(spec.rateSchedules) && spec.rateSchedules.length > 0) {
    const tsMs = parseScheduleTimestampMs(
      options.eventTimestampUtc ?? options.timestampMs ?? options.timestamp ?? null
    );
    const matched =
      spec.rateSchedules.find((s) => isWithinRateSchedule(tsMs, s)) ||
      spec.rateSchedules[spec.rateSchedules.length - 1];
    if (matched?.ratesPer1M) {
      baseRates = isPriorityTier && matched.priorityRatesPer1M ? matched.priorityRatesPer1M : matched.ratesPer1M;
      scheduleWindow = matched.window || 'standard';
    }
  }

  const cliff = spec.pricingCliff || null;
  const cliffTriggered = Boolean(cliff && promptTokens > cliff.thresholdTokens);
  const preCliffWarningTriggered = Boolean(
    cliff && promptTokens >= (cliff.preCliffWarningTokens || cliff.thresholdTokens * 0.9)
  );

  const activeRates = cliffTriggered && cliff.ratesPer1MAboveCliff ? cliff.ratesPer1MAboveCliff : baseRates;

  return {
    modelId: spec.id,
    unknownModel: false,
    unmappedModel: false,
    unmapped_model: false,
    label: spec.label,
    shortLabel: spec.shortLabel || spec.label,
    family: spec.family,
    pricingWindow: cliffTriggered ? 'above_cliff' : scheduleWindow,
    contextCeiling: spec.contextCeiling,
    operationalSoftCeiling: spec.operationalSoftCeiling,
    inputPer1M: activeRates.input,
    outputPer1M: activeRates.output,
    write5mPer1M: activeRates.write5m,
    write1hPer1M: activeRates.write1h,
    readPer1M: activeRates.read,
    multipliers: { ...spec.multipliers },
    source: spec.source || null,
    dateRead: spec.dateRead || null,
    cliffTriggered,
    preCliffWarningTriggered,
    cliffThresholdTokens: cliff ? cliff.thresholdTokens : null,
    cliffMultiplier: cliffTriggered ? cliff.multiplier : 1.0,
    cliffCachedReadMultiplier: cliffTriggered ? (cliff.cachedReadMultiplier ?? cliff.multiplier) : 1.0,
    cliffOutputMultiplier: cliffTriggered ? (cliff.outputMultiplier ?? cliff.multiplier) : 1.0,
    outputIncludesThinking: spec.outputIncludesThinking !== false
  };
}

export function calculateTurnCostUSD(usage = {}, options = {}) {
  const breakdown = extractNormalizedTokenBreakdown(usage);
  const uncachedInput = breakdown.uncachedInputTokens;
  const outputTokens = breakdown.outputTokens;
  const thinkingTokens = breakdown.thinkingTokens;
  const cacheReadTokens = breakdown.cacheReadTokens;
  const write5mTokens = breakdown.effectiveWrite5mTokens;
  const write1hTokens = breakdown.effectiveWrite1hTokens;
  const totalCacheWriteTokens = breakdown.totalCacheWriteTokens;
  const totalPromptTokens = computeTotalPromptTokens(usage);

  const rawModel = usage.model || usage.modelId || 'claude-sonnet-5-5';
  const rates = resolveEffectiveRates(rawModel, totalPromptTokens, options);
  const includesThinking =
    usage.outputIncludesThinking !== undefined
      ? Boolean(usage.outputIncludesThinking)
      : rates.outputIncludesThinking !== false;
  const billedOutputTokens = includesThinking ? outputTokens : outputTokens + thinkingTokens;

  if (rates.unknownModel) {
    return {
      modelId: UNKNOWN_MODEL_ID,
      rawModelId: rates.rawModelId || String(rawModel),
      unknownModel: true,
      advisory: rates.advisory,
      rates,
      tokens: {
        uncachedInput,
        cacheWrite5m: write5mTokens,
        cacheWrite1h: write1hTokens,
        totalCacheWrite: totalCacheWriteTokens,
        cacheRead: cacheReadTokens,
        totalPrompt: totalPromptTokens,
        output: outputTokens,
        thinking: thinkingTokens,
        totalOutput: billedOutputTokens
      },
      costsUSD: {
        uncachedInput: null,
        write5m: null,
        write1h: null,
        cacheRead: null,
        output: null,
        actualCacheSpendUSD: null,
        uncachedCacheEquivalentUSD: null,
        totalActualSpendUSD: null,
        totalUncachedEquivalentUSD: null,
        netCacheSavingsUSD: null
      },
      cliffTriggered: false,
      preCliffWarningTriggered: false
    };
  }

  const inputCostUSD = (uncachedInput / 1_000_000) * rates.inputPer1M;
  const write5mCostUSD = (write5mTokens / 1_000_000) * rates.write5mPer1M;
  const write1hCostUSD = (write1hTokens / 1_000_000) * rates.write1hPer1M;
  const readCostUSD = (cacheReadTokens / 1_000_000) * rates.readPer1M;
  const outputCostUSD = (billedOutputTokens / 1_000_000) * rates.outputPer1M;

  const actualCacheSpendUSD = write5mCostUSD + write1hCostUSD + readCostUSD;
  const uncachedCacheEquivalentUSD = ((totalCacheWriteTokens + cacheReadTokens) / 1_000_000) * rates.inputPer1M;

  const totalActualSpendUSD = inputCostUSD + actualCacheSpendUSD + outputCostUSD;
  const totalUncachedEquivalentUSD = inputCostUSD + uncachedCacheEquivalentUSD + outputCostUSD;
  const netCacheSavingsUSD = totalUncachedEquivalentUSD - totalActualSpendUSD;

  return {
    modelId: rates.modelId,
    unknownModel: false,
    rates,
    tokens: {
      uncachedInput,
      cacheWrite5m: write5mTokens,
      cacheWrite1h: write1hTokens,
      totalCacheWrite: totalCacheWriteTokens,
      cacheRead: cacheReadTokens,
      totalPrompt: totalPromptTokens,
      output: outputTokens,
      thinking: thinkingTokens,
      totalOutput: billedOutputTokens
    },
    costsUSD: {
      uncachedInput: Number(inputCostUSD.toFixed(6)),
      write5m: Number(write5mCostUSD.toFixed(6)),
      write1h: Number(write1hCostUSD.toFixed(6)),
      cacheRead: Number(readCostUSD.toFixed(6)),
      output: Number(outputCostUSD.toFixed(6)),
      actualCacheSpendUSD: Number(actualCacheSpendUSD.toFixed(6)),
      uncachedCacheEquivalentUSD: Number(uncachedCacheEquivalentUSD.toFixed(6)),
      totalActualSpendUSD: Number(totalActualSpendUSD.toFixed(6)),
      totalUncachedEquivalentUSD: Number(totalUncachedEquivalentUSD.toFixed(6)),
      netCacheSavingsUSD: Number(netCacheSavingsUSD.toFixed(6))
    },
    cliffTriggered: rates.cliffTriggered,
    preCliffWarningTriggered: rates.preCliffWarningTriggered
  };
}

export const computeTokenCostUsd = calculateTurnCostUSD;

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
  computeTotalPromptTokens,
  resolveEffectiveRates,
  calculateTurnCostUSD,
  computeTokenCostUsd
};
