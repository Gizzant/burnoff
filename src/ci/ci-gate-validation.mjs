/**
 * @file src/ci/ci-gate-validation.mjs
 * Pure fail-closed policy and attribution-summary validation helpers for `src/ci/ci-gate.mjs`.
 */

export const NUMERIC_POLICY_KEYS = [
  'maxPrCostUsd',
  'maxPrTokens',
  'maxRing0Violations',
  'maxUnattributedPct',
  'maxReconciliationGapPct'
];

export const NULLABLE_NUMERIC_POLICY_KEYS = [
  'maxPrQuotaUnits',
  'unknownModelRateUsdPer1M',
  'perUserDailyUsd',
  'teamWeeklyUsd'
];

/** @type {ReadonlyArray<[string, ReadonlyArray<string>]>} */
const POLICY_ENUM_SPECS = [
  ['mode', ['advisory', 'enforce']],
  ['quotaGateMode', ['warn', 'fail']],
  ['wasteRatioBasis', ['gross', 'actionable']]
];
const POLICY_BOOL_KEYS = ['excludeUpstreamBugHeuristics', 'failOnMissingTranscripts'];
const POLICY_PCT_RATIO_KEYS = ['minCacheHitPct', 'maxCacheMissRatio', 'maxWasteRatioPct', 'maxWasteRatio'];

const OPTIONAL_NON_NEG_SUMMARY_KEYS = [
  'sessionCount',
  'cacheHitPct',
  'wasteRatioPct',
  'grossWasteRatioPct',
  'actionableWasteRatioPct',
  'grossWasteTokens',
  'actionableWasteTokens',
  'estimatedWasteTokens',
  'excludedUpstreamTokens',
  'appendFloorTokens',
  'upstreamEvictionTokens',
  'ring0Violations',
  'estimatedQuotaUnits',
  'totalInputTokens',
  'totalCacheReadTokens',
  'reconciledCostUsd',
  'unpricedTokens',
  'excludedTokens',
  'excludedCostUsd',
  'providerPerUserDailyUsd',
  'providerTeamWeeklyUsd'
];

function formatBadValue(val) {
  return typeof val === 'number' ? String(val) : JSON.stringify(val);
}

function isValidPolicyNumber(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return false;
  if (typeof value === 'string' && value.trim() === '') return false;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0;
}

function collectEnumAndBoolPolicyIssues(layer, sourceLabel, issues) {
  for (const [key, allowed] of POLICY_ENUM_SPECS) {
    const val = layer[key];
    if (val === undefined || val === null) continue;
    const normalized = typeof val === 'string' ? val.trim().toLowerCase() : '';
    if (!allowed.includes(normalized)) {
      issues.push(`${sourceLabel}.${key} must be one of ${allowed.join('/')} (got ${formatBadValue(val)}).`);
    }
  }
  for (const key of POLICY_BOOL_KEYS) {
    const val = layer[key];
    if (val !== undefined && val !== null && typeof val !== 'boolean') {
      issues.push(`${sourceLabel}.${key} must be a boolean (got ${formatBadValue(val)}).`);
    }
  }
}

function collectNumericPolicyIssues(layer, sourceLabel, issues) {
  for (const key of [...NUMERIC_POLICY_KEYS, ...POLICY_PCT_RATIO_KEYS]) {
    const val = layer[key];
    if (val === undefined) continue;
    if (val === null || !isValidPolicyNumber(val)) {
      issues.push(`${sourceLabel}.${key} must be a non-negative finite number (got ${formatBadValue(val)}).`);
    }
  }
  for (const key of NULLABLE_NUMERIC_POLICY_KEYS) {
    const val = layer[key];
    if (val !== undefined && val !== null && !isValidPolicyNumber(val)) {
      issues.push(`${sourceLabel}.${key} must be null or a non-negative finite number (got ${formatBadValue(val)}).`);
    }
  }
}

/**
 * Validates `ciBudgetGate` policy keys (enums, booleans, and finite numeric limits).
 * @param {Record<string, unknown> | null | undefined} layer
 * @param {string} sourceLabel
 * @returns {string[]}
 */
export function collectPolicyValueIssues(layer, sourceLabel) {
  if (!layer || typeof layer !== 'object') return [];
  const issues = [];
  collectEnumAndBoolPolicyIssues(layer, sourceLabel, issues);
  collectNumericPolicyIssues(layer, sourceLabel, issues);
  return issues;
}

/**
 * Validates attribution summary fields, rejecting `NaN`, non-finite values, and invalid negatives.
 * @param {Record<string, unknown> | null | undefined} rawSummary
 * @returns {string[]}
 */
export function validateGateSummary(rawSummary) {
  const errors = [];
  if (!rawSummary) {
    errors.push('Summary object is missing or malformed.');
    return errors;
  }
  const checkFiniteNonNeg = (key, required = true) => {
    const val = rawSummary[key];
    if (val === undefined || val === null) {
      if (required) errors.push(`summary.${key} is missing.`);
      return;
    }
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
      errors.push(`summary.${key} must be a finite non-negative number (got ${formatBadValue(val)}).`);
    }
  };
  checkFiniteNonNeg('estimatedCostUsd', true);
  checkFiniteNonNeg('totalTokens', true);
  for (const key of OPTIONAL_NON_NEG_SUMMARY_KEYS) checkFiniteNonNeg(key, false);
  const variance = rawSummary.attributionVariancePct;
  if (variance !== undefined && variance !== null && (typeof variance !== 'number' || !Number.isFinite(variance))) {
    errors.push(`summary.attributionVariancePct must be a finite number (got ${formatBadValue(variance)}).`);
  }
  return errors;
}

/** @param {unknown} v */
export function isValidNonNegNum(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

/** @param {unknown} v */
export function finiteNonNegOrZero(v) {
  return isValidNonNegNum(v) ? Number(v) : 0;
}

/** @param {unknown} v */
export function finiteOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
