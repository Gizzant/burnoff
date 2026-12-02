/**
 * @file src/ci/ci-gate.mjs
 * CI / PR Token-Budget Gate.
 *
 * Enforces organizational token/cost/cache-efficiency/safety budgets on PR branches
 * using `.burnoff.yaml` `ciBudgetGate` policy and emits GitHub Actions workflow
 * annotations + Markdown Job Summary tables. Zero runtime dependencies, zero license gates.
 */

import fs from 'node:fs';
import path from 'node:path';
import { loadBurnoffPolicy } from '../config/policy.mjs';
import { getCatalogMetadata } from '../config/pricing.mjs';
import { buildPrCostAttribution } from './pr-cost.mjs';
import { SUPPORTED_PR_SUMMARY_FORMATS, readPrSummary, resolvePrReportSource } from './pr-summary.mjs';

export const DEFAULT_CI_BUDGET_POLICY = Object.freeze({
  maxPrCostUsd: 15.0,
  maxPrTokens: 1_500_000,
  minCacheHitPct: 50,
  maxWasteRatioPct: 35,
  wasteRatioBasis: 'actionable',
  excludeUpstreamBugHeuristics: false,
  maxRing0Violations: 0,
  maxPrQuotaUnits: null,
  quotaGateMode: 'warn',
  mode: 'advisory',
  failOnMissingTranscripts: false,
  unknownModelRateUsdPer1M: null,
  maxUnattributedPct: 20,
  perUserDailyUsd: null,
  teamWeeklyUsd: null,
  maxReconciliationGapPct: 25
});

function toFiniteNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

const NUMERIC_POLICY_KEYS = [
  'maxPrCostUsd',
  'maxPrTokens',
  'maxRing0Violations',
  'maxUnattributedPct',
  'maxReconciliationGapPct'
];

const NULLABLE_NUMERIC_POLICY_KEYS = [
  'maxPrQuotaUnits',
  'unknownModelRateUsdPer1M',
  'perUserDailyUsd',
  'teamWeeklyUsd'
];

function applyPolicyLayer(merged, layer) {
  if (!layer || typeof layer !== 'object') return;
  for (const key of NUMERIC_POLICY_KEYS) {
    const val = toFiniteNumber(layer[key]);
    if (val !== null) merged[key] = val;
  }
  for (const key of NULLABLE_NUMERIC_POLICY_KEYS) {
    if (layer[key] === null) merged[key] = null;
    else {
      const val = toFiniteNumber(layer[key]);
      if (val !== null) merged[key] = val;
    }
  }
  const minHit = toFiniteNumber(layer.minCacheHitPct);
  const missRatio = toFiniteNumber(layer.maxCacheMissRatio);
  if (minHit !== null) merged.minCacheHitPct = minHit;
  else if (missRatio !== null) merged.minCacheHitPct = Math.round((1 - Math.min(1, Math.max(0, missRatio))) * 100);

  const maxWastePct = toFiniteNumber(layer.maxWasteRatioPct);
  const maxWasteRatio = toFiniteNumber(layer.maxWasteRatio);
  if (maxWastePct !== null) merged.maxWasteRatioPct = maxWastePct;
  else if (maxWasteRatio !== null) {
    merged.maxWasteRatioPct =
      maxWasteRatio <= 1 ? Math.round(Math.max(0, maxWasteRatio) * 100) : Math.round(maxWasteRatio);
  }

  const basis = typeof layer.wasteRatioBasis === 'string' ? layer.wasteRatioBasis.trim().toLowerCase() : '';
  if (basis === 'gross' || basis === 'actionable') merged.wasteRatioBasis = basis;
  if (typeof layer.excludeUpstreamBugHeuristics === 'boolean') {
    merged.excludeUpstreamBugHeuristics = layer.excludeUpstreamBugHeuristics;
  }
  if (typeof layer.failOnMissingTranscripts === 'boolean') {
    merged.failOnMissingTranscripts = layer.failOnMissingTranscripts;
  }
  const qm = typeof layer.quotaGateMode === 'string' ? layer.quotaGateMode.trim().toLowerCase() : '';
  if (qm === 'warn' || qm === 'fail') merged.quotaGateMode = qm;
  if (typeof layer.mode === 'string' && layer.mode.trim()) merged.mode = layer.mode.trim().toLowerCase();
}

function resolveGatePolicyModes(merged, loaded, filePolicy, overrides) {
  const hasExplicitMissing =
    (loaded.exists && !loaded.parseError && typeof filePolicy?.failOnMissingTranscripts === 'boolean') ||
    typeof overrides?.failOnMissingTranscripts === 'boolean';
  const env = globalThis.process?.env;
  const isCiEnv = Boolean(overrides?.isCi ?? (env?.CI || env?.GITHUB_ACTIONS));
  if (!hasExplicitMissing) merged.failOnMissingTranscripts = Boolean(isCiEnv && overrides?.strict === true);
  if (overrides?.strict === true) merged.mode = 'enforce';
  if (merged.mode !== 'advisory' && merged.mode !== 'enforce') merged.mode = 'advisory';
  if (merged.quotaGateMode !== 'warn' && merged.quotaGateMode !== 'fail') merged.quotaGateMode = 'warn';
  return merged;
}

/**
 * Loads `.burnoff.yaml` `ciBudgetGate` policy merged with explicit CLI overrides.
 * Supports both percentage thresholds (`minCacheHitPct`, `maxWasteRatioPct`) and
 * ratio keys (`maxCacheMissRatio`, `maxWasteRatio`).
 */
export function loadCiBudgetPolicy(cwd, overrides = {}) {
  const loaded = loadBurnoffPolicy(path.resolve(cwd || process.cwd()));
  const validFile = loaded.exists && !loaded.parseError;
  const filePolicy = validFile ? loaded.rawCiBudgetGate || loaded.ciBudgetGate || {} : {};
  const merged = { ...DEFAULT_CI_BUDGET_POLICY };
  if (validFile && loaded.budget && typeof loaded.budget === 'object') {
    applyPolicyLayer(merged, {
      perUserDailyUsd: loaded.budget.perUserDailyUsd,
      teamWeeklyUsd: loaded.budget.teamWeeklyUsd
    });
  }
  if (loaded.exists) applyPolicyLayer(merged, filePolicy);
  applyPolicyLayer(merged, overrides);
  return resolveGatePolicyModes(merged, loaded, filePolicy, overrides);
}

function resolveGateInputPathAttribution(absIn, cwd, options, policy) {
  if (!fs.existsSync(absIn)) {
    return {
      ok: false,
      errorResult: { ok: false, verdict: 'ERROR', exitCode: 1, error: `Attribution input file not found: ${absIn}` }
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(absIn, 'utf8'));
    if (!SUPPORTED_PR_SUMMARY_FORMATS.has(parsed?.format)) {
      return { ok: true, attribution: parsed };
    }
    const sumRes = readPrSummary(absIn, { cwd, head: options.head || 'HEAD', wasteRatioBasis: policy.wasteRatioBasis });
    return sumRes.ok
      ? { ok: true, attribution: sumRes.report }
      : { ok: false, errorResult: { ok: false, verdict: 'ERROR', exitCode: 1, error: sumRes.error } };
  } catch (err) {
    return {
      ok: false,
      errorResult: {
        ok: false,
        verdict: 'ERROR',
        exitCode: 1,
        error: `Invalid attribution JSON: ${err?.message || String(err)}`
      }
    };
  }
}

function resolveGateAttribution(options, cwd, policy) {
  if (options.attribution) return { ok: true, attribution: options.attribution };
  if (typeof options.summaryPath === 'string' && options.summaryPath.trim()) {
    const sumRes = readPrSummary(options.summaryPath.trim(), {
      cwd,
      head: options.head || 'HEAD',
      wasteRatioBasis: policy.wasteRatioBasis
    });
    return sumRes.ok
      ? { ok: true, attribution: sumRes.report }
      : { ok: false, errorResult: { ok: false, verdict: 'ERROR', exitCode: 1, error: sumRes.error } };
  }
  if (options.inputPath) {
    return resolveGateInputPathAttribution(path.resolve(options.inputPath), cwd, options, policy);
  }
  const attrRes = buildPrCostAttribution({
    ...options,
    cwd,
    wasteRatioBasis: policy.wasteRatioBasis,
    excludeUpstreamBugHeuristics: policy.excludeUpstreamBugHeuristics,
    unknownModelRateUsdPer1M: policy.unknownModelRateUsdPer1M
  });
  return attrRes.ok
    ? { ok: true, attribution: attrRes }
    : {
        ok: false,
        errorResult: {
          ok: false,
          verdict: 'ERROR',
          exitCode: 1,
          error: attrRes.error || 'Failed to compute PR cost attribution.'
        }
      };
}

function validateGateSummary(rawSummary) {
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
      errors.push(`summary.${key} must be a finite non-negative number (got ${JSON.stringify(val)}).`);
    }
  };
  checkFiniteNonNeg('estimatedCostUsd', true);
  checkFiniteNonNeg('totalTokens', true);
  checkFiniteNonNeg('sessionCount', false);
  return errors;
}

function isValidNonNegNum(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function finiteOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function resolveEffectiveCostUsd(summary, policy, unpricedTokens) {
  let estimatedCostUsd = isValidNonNegNum(summary.estimatedCostUsd) ? summary.estimatedCostUsd : 0;
  const fallbackRate = policy.unknownModelRateUsdPer1M;
  if (unpricedTokens > 0 && fallbackRate !== null && Number.isFinite(fallbackRate) && fallbackRate >= 0) {
    estimatedCostUsd = Number((estimatedCostUsd + (unpricedTokens / 1_000_000) * fallbackRate).toFixed(4));
  }
  const reconciledCostUsd = finiteOrNull(summary.reconciledCostUsd);
  const effectiveCostUsd =
    reconciledCostUsd !== null ? Math.max(estimatedCostUsd, reconciledCostUsd) : estimatedCostUsd;
  return { estimatedCostUsd, reconciledCostUsd, effectiveCostUsd };
}

function extractWasteAndQuotaGateMetrics(summary, policy) {
  const grossWasteRatioPct = Number(summary.grossWasteRatioPct ?? summary.wasteRatioPct ?? 0);
  const actionableWasteRatioPct = Number(summary.actionableWasteRatioPct ?? summary.wasteRatioPct ?? 0);
  return {
    estimatedQuotaUnits: Number(summary.estimatedQuotaUnits ?? 0),
    quotaWeightsDisclosure:
      summary.quotaWeightsDisclosure || 'est.; weights: Carbon/Argon 3.0x, sdk-cli 1.8x heuristic, baseline 1.0x',
    quotaBreakdown:
      summary.quotaBreakdown && typeof summary.quotaBreakdown === 'object' ? summary.quotaBreakdown : null,
    wasteRatioBasis: policy.wasteRatioBasis,
    grossWasteTokens: Number(summary.grossWasteTokens ?? summary.estimatedWasteTokens ?? 0),
    grossWasteRatioPct,
    excludedUpstreamTokens: Number(summary.excludedUpstreamTokens ?? 0),
    appendFloorTokens: Number(summary.appendFloorTokens ?? 0),
    upstreamEvictionTokens: Number(summary.upstreamEvictionTokens ?? 0),
    evictionByPattern:
      summary.evictionByPattern && typeof summary.evictionByPattern === 'object' ? summary.evictionByPattern : {},
    actionableWasteTokens: Number(summary.actionableWasteTokens ?? summary.estimatedWasteTokens ?? 0),
    actionableWasteRatioPct,
    wasteRatioPct: policy.wasteRatioBasis === 'gross' ? grossWasteRatioPct : actionableWasteRatioPct
  };
}

function extractGateMetrics(summary, policy) {
  const totalInputTokens = Number(summary.totalInputTokens || 0);
  const totalCacheReadTokens = Number(summary.totalCacheReadTokens || 0);
  const unpricedTokens = isValidNonNegNum(summary.unpricedTokens) ? summary.unpricedTokens : 0;
  const { estimatedCostUsd, reconciledCostUsd, effectiveCostUsd } = resolveEffectiveCostUsd(
    summary,
    policy,
    unpricedTokens
  );
  const totalTokens = isValidNonNegNum(summary.totalTokens) ? summary.totalTokens : 0;
  const sessionCount = finiteOrNull(summary.sessionCount);
  const missingUsageTranscripts =
    totalTokens === 0 &&
    totalInputTokens === 0 &&
    totalCacheReadTokens === 0 &&
    (sessionCount === null || sessionCount === 0);

  return {
    metrics: {
      estimatedCostUsd,
      reconciledCostUsd,
      effectiveCostUsd,
      providerPerUserDailyUsd: finiteOrNull(summary.providerPerUserDailyUsd),
      providerTeamWeeklyUsd: finiteOrNull(summary.providerTeamWeeklyUsd),
      providerSource: typeof summary.providerSource === 'string' ? summary.providerSource : null,
      attributionVariancePct: finiteOrNull(summary.attributionVariancePct),
      ...extractWasteAndQuotaGateMetrics(summary, policy),
      totalTokens,
      cacheHitPct: Number(summary.cacheHitPct || 0),
      ring0Violations: Number(summary.ring0Violations || 0),
      totalInputTokens,
      totalCacheReadTokens,
      sessionCount,
      unpricedTokens,
      unpricedModels: Array.isArray(summary.unpricedModels) ? summary.unpricedModels : [],
      excludedTokens: isValidNonNegNum(summary.excludedTokens) ? summary.excludedTokens : 0,
      excludedCostUsd: isValidNonNegNum(summary.excludedCostUsd) ? summary.excludedCostUsd : 0
    },
    excludedSessions: Array.isArray(summary.excludedSessions) ? summary.excludedSessions : [],
    missingUsageTranscripts,
    missingTranscripts: reconciledCostUsd === null && missingUsageTranscripts
  };
}

function collectUniqueAttributionNotices(attribution) {
  const notices = [];
  const seen = new Set();
  for (const n of Array.isArray(attribution?.notices) ? attribution.notices : []) {
    if (!n || !n.code) continue;
    const key = `${n.code}:${n.sessionId || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    notices.push(n);
  }
  return notices;
}

const CI_GATE_RULES = [
  {
    id: 'INVALID_SUMMARY',
    evaluate({ summaryValidationErrors, notices, violations }) {
      if (summaryValidationErrors.length === 0) return;
      const msg = `Invalid attribution summary: ${summaryValidationErrors.join(' ')}`;
      notices.push({ code: 'INVALID_SUMMARY', message: msg });
      violations.push({ ruleId: 'INVALID_SUMMARY', actual: null, limit: null, message: msg });
    }
  },
  {
    id: 'INVALID_POLICY',
    evaluate(ctx) {
      if (ctx.policyIssues.length === 0) return;
      const msg = `Invalid .burnoff.yaml policy configuration: ${ctx.policyIssues.join(' ')}`;
      ctx.notices.push({ code: 'INVALID_POLICY', message: msg });
      if (ctx.policy.mode === 'enforce' || ctx.options.strict === true) {
        ctx.violations.push({ ruleId: 'INVALID_POLICY', actual: null, limit: null, message: msg });
      } else {
        ctx.policyWarningTriggered = true;
      }
    }
  },
  {
    id: 'UNPRICED_USAGE',
    evaluate({ metrics, policy, options, notices, violations }) {
      const { unpricedModels, unpricedTokens } = metrics;
      if (unpricedModels.length === 0 && unpricedTokens <= 0) return;
      const modelList = unpricedModels
        .map((m) => (m.assumedModel ? `${m.model} (assumed: ${m.assumedModel})` : m.model))
        .join(', ');
      const hasRate = policy.unknownModelRateUsdPer1M !== null && Number.isFinite(policy.unknownModelRateUsdPer1M);
      const unpricedMsg = hasRate
        ? `Unknown/assumed model usage (${modelList || 'unmapped'}) priced at fallback rate $${policy.unknownModelRateUsdPer1M}/1M.`
        : `Unpriced/assumed model usage detected (${modelList || 'unmapped'}; ${unpricedTokens.toLocaleString('en-US')} unpriced tokens).`;
      if (!notices.some((n) => n.code === 'UNPRICED_USAGE'))
        notices.push({ code: 'UNPRICED_USAGE', message: unpricedMsg });
      const strictUnpriced =
        unpricedTokens > 0 &&
        !hasRate &&
        (policy.mode === 'enforce' || options.strict === true) &&
        policy.maxPrCostUsd !== null &&
        policy.maxPrCostUsd !== undefined;
      if (strictUnpriced) {
        violations.push({
          ruleId: 'UNPRICED_USAGE',
          actual: unpricedTokens,
          limit: 0,
          message: `${unpricedMsg} maxPrCostUsd ($${Number(policy.maxPrCostUsd).toFixed(2)}) cannot be evaluated while unknown models price at $0.`
        });
      }
    }
  },
  {
    id: 'UNATTRIBUTED_USAGE',
    evaluate({ metrics, excludedSessions, policy, options, notices, violations }) {
      const { totalTokens, excludedTokens, excludedCostUsd } = metrics;
      if (excludedTokens <= 0) return;
      const totalSeenTokens = totalTokens + excludedTokens;
      const unattributedPct = totalSeenTokens > 0 ? Number(((excludedTokens / totalSeenTokens) * 100).toFixed(1)) : 100;
      const unattrMsg = `${excludedTokens.toLocaleString('en-US')} tokens ($${excludedCostUsd.toFixed(4)}, ${unattributedPct}% of total) from ${excludedSessions.length} session slice(s) were outside the attribution window.`;
      if (!notices.some((n) => n.code === 'UNATTRIBUTED_USAGE'))
        notices.push({ code: 'UNATTRIBUTED_USAGE', message: unattrMsg });
      if ((policy.mode === 'enforce' || options.strict === true) && unattributedPct > policy.maxUnattributedPct) {
        violations.push({
          ruleId: 'UNATTRIBUTED_USAGE',
          actual: unattributedPct,
          limit: policy.maxUnattributedPct,
          message: `${unattrMsg} Exceeds maxUnattributedPct (${policy.maxUnattributedPct}%).`
        });
      }
    }
  },
  {
    id: 'PROVIDER_USAGE_SPOOF_RISK',
    evaluate(ctx) {
      if (ctx.attribution?.providerUsageUntrustedReason !== 'committed_in_repo') return;
      const msg =
        'Provider usage export was committed inside the PR branch and rejected; fetch provider billing server-side in CI outside the checkout.';
      if (!ctx.notices.some((n) => n.code === 'PROVIDER_USAGE_COMMITTED_IN_REPO')) {
        ctx.notices.push({ code: 'PROVIDER_USAGE_COMMITTED_IN_REPO', message: msg });
      }
      if (ctx.policy.mode === 'enforce' || ctx.options.strict === true) {
        ctx.violations.push({
          ruleId: 'PROVIDER_USAGE_SPOOF_RISK',
          actual: 1,
          limit: 0,
          message: msg
        });
      } else {
        ctx.policyWarningTriggered = true;
      }
    }
  },
  {
    id: 'MISSING_TRANSCRIPTS',
    evaluate({ missingTranscripts, policy, notices, violations }) {
      if (!missingTranscripts) return;
      const noticeMsg =
        policy.failOnMissingTranscripts === true
          ? 'No Claude Code session transcripts matched this PR window (0 tokens attributed). Run "burnoff pr-cost --write-summary" locally to export .burnoff-ci/pr-summary.json, or upload .burnoff-ci/provider-usage.json.'
          : 'No Claude Code session transcripts matched this PR window (0 tokens attributed). Run "burnoff pr-cost --write-summary" locally to export .burnoff-ci/pr-summary.json, or upload .burnoff-ci/provider-usage.json, or pass --strict / set failOnMissingTranscripts: true to enforce.';
      notices.push({ code: 'MISSING_TRANSCRIPTS', message: noticeMsg });
      if (policy.failOnMissingTranscripts === true) {
        violations.push({ ruleId: 'MISSING_TRANSCRIPTS', actual: 0, limit: 1, message: noticeMsg });
      }
    }
  },
  {
    id: 'MAX_PR_QUOTA_UNITS',
    evaluate(ctx) {
      const { metrics, missingUsageTranscripts, policy, notices, violations } = ctx;
      if (policy.maxPrQuotaUnits === null) return;
      if (missingUsageTranscripts) {
        const msg =
          'No session usage transcripts matched this PR window; maxPrQuotaUnits cannot pass silently on 0 Q-units.';
        if (!notices.some((n) => n.code === 'MISSING_TRANSCRIPTS'))
          notices.push({ code: 'MISSING_TRANSCRIPTS', message: msg });
        if (policy.quotaGateMode === 'fail') {
          if (!violations.some((v) => v.ruleId === 'MISSING_TRANSCRIPTS')) {
            violations.push({ ruleId: 'MISSING_TRANSCRIPTS', actual: 0, limit: 1, message: msg });
          }
        } else {
          ctx.quotaWarningTriggered = true;
        }
        return;
      }
      if (metrics.estimatedQuotaUnits <= policy.maxPrQuotaUnits) return;
      const quotaMsg = `Estimated Quota Burn: ${metrics.estimatedQuotaUnits.toFixed(2)} Q-units (${metrics.quotaWeightsDisclosure}) exceeds limit ${policy.maxPrQuotaUnits.toFixed(2)} Q-units`;
      if (policy.quotaGateMode === 'fail') {
        violations.push({
          ruleId: 'MAX_PR_QUOTA_UNITS',
          actual: metrics.estimatedQuotaUnits,
          limit: policy.maxPrQuotaUnits,
          message: quotaMsg
        });
      } else {
        notices.push({
          code: 'MAX_PR_QUOTA_UNITS',
          actual: metrics.estimatedQuotaUnits,
          limit: policy.maxPrQuotaUnits,
          message: quotaMsg
        });
        ctx.quotaWarningTriggered = true;
      }
    }
  },
  {
    id: 'MAX_PR_COST_USD',
    evaluate({ metrics, policy, violations }) {
      if (metrics.effectiveCostUsd > policy.maxPrCostUsd) {
        violations.push({
          ruleId: 'MAX_PR_COST_USD',
          actual: metrics.effectiveCostUsd,
          limit: policy.maxPrCostUsd,
          message: `Estimated/reconciled PR cost $${metrics.effectiveCostUsd.toFixed(4)} exceeds limit $${policy.maxPrCostUsd.toFixed(2)}`
        });
      }
    }
  },
  {
    id: 'MAX_PR_TOKENS',
    evaluate({ metrics, policy, violations }) {
      if (metrics.totalTokens > policy.maxPrTokens) {
        violations.push({
          ruleId: 'MAX_PR_TOKENS',
          actual: metrics.totalTokens,
          limit: policy.maxPrTokens,
          message: `Total PR tokens ${metrics.totalTokens.toLocaleString('en-US')} exceeds limit ${policy.maxPrTokens.toLocaleString('en-US')}`
        });
      }
    }
  },
  {
    id: 'MIN_CACHE_HIT_PCT',
    evaluate({ metrics, policy, violations }) {
      if (metrics.totalInputTokens + metrics.totalCacheReadTokens > 0 && metrics.cacheHitPct < policy.minCacheHitPct) {
        violations.push({
          ruleId: 'MIN_CACHE_HIT_PCT',
          actual: metrics.cacheHitPct,
          limit: policy.minCacheHitPct,
          message: `Prompt cache hit rate ${metrics.cacheHitPct}% is below minimum threshold ${policy.minCacheHitPct}%`
        });
      }
    }
  },
  {
    id: 'MAX_WASTE_RATIO_PCT',
    evaluate({ metrics, policy, violations }) {
      if (metrics.wasteRatioPct > policy.maxWasteRatioPct) {
        violations.push({
          ruleId: 'MAX_WASTE_RATIO_PCT',
          actual: metrics.wasteRatioPct,
          limit: policy.maxWasteRatioPct,
          message: `Preventable waste ratio (${policy.wasteRatioBasis}) ${metrics.wasteRatioPct}% exceeds limit ${policy.maxWasteRatioPct}%`
        });
      }
    }
  },
  {
    id: 'MAX_RING0_VIOLATIONS',
    evaluate({ metrics, policy, violations }) {
      if (metrics.ring0Violations > policy.maxRing0Violations) {
        violations.push({
          ruleId: 'MAX_RING0_VIOLATIONS',
          actual: metrics.ring0Violations,
          limit: policy.maxRing0Violations,
          message: `Safety backstop violations (${metrics.ring0Violations}) exceed allowed maximum (${policy.maxRing0Violations})`
        });
      }
    }
  },
  {
    id: 'PER_USER_DAILY_USD',
    evaluate({ metrics, policy, violations }) {
      if (policy.perUserDailyUsd !== null && metrics.providerPerUserDailyUsd !== null) {
        if (metrics.providerPerUserDailyUsd > policy.perUserDailyUsd) {
          violations.push({
            ruleId: 'PER_USER_DAILY_USD',
            actual: metrics.providerPerUserDailyUsd,
            limit: policy.perUserDailyUsd,
            message: `Provider-reported per-user daily spend $${metrics.providerPerUserDailyUsd.toFixed(4)} exceeds limit $${policy.perUserDailyUsd.toFixed(2)}`
          });
        }
      }
    }
  },
  {
    id: 'TEAM_WEEKLY_USD',
    evaluate({ metrics, policy, violations }) {
      if (policy.teamWeeklyUsd !== null && metrics.providerTeamWeeklyUsd !== null) {
        if (metrics.providerTeamWeeklyUsd > policy.teamWeeklyUsd) {
          violations.push({
            ruleId: 'TEAM_WEEKLY_USD',
            actual: metrics.providerTeamWeeklyUsd,
            limit: policy.teamWeeklyUsd,
            message: `Provider-reported team weekly spend $${metrics.providerTeamWeeklyUsd.toFixed(4)} exceeds limit $${policy.teamWeeklyUsd.toFixed(2)}`
          });
        }
      }
    }
  },
  {
    id: 'RECONCILIATION_GAP',
    evaluate({ metrics, policy, notices, violations }) {
      if (
        metrics.reconciledCostUsd !== null &&
        metrics.estimatedCostUsd > 0 &&
        metrics.reconciledCostUsd > 0 &&
        metrics.attributionVariancePct !== null &&
        Math.abs(metrics.attributionVariancePct) > policy.maxReconciliationGapPct
      ) {
        const msg = `Self-reported ($${metrics.estimatedCostUsd.toFixed(4)}) vs provider-reported ($${metrics.reconciledCostUsd.toFixed(4)}) gap is ${metrics.attributionVariancePct}% (exceeds ${policy.maxReconciliationGapPct}%).`;
        notices.push({ code: 'RECONCILIATION_GAP', message: msg });
        if (policy.mode === 'enforce') {
          violations.push({
            ruleId: 'RECONCILIATION_GAP',
            actual: Math.abs(metrics.attributionVariancePct),
            limit: policy.maxReconciliationGapPct,
            message: msg
          });
        }
      }
    }
  }
];

function resolveGateVerdictAndAnnotations({
  policy,
  loadedPolicy,
  policyOverrides,
  violations,
  notices,
  quotaWarningTriggered,
  missingTranscripts,
  policyWarningTriggered
}) {
  const hasExplicitQuotaFailViolation =
    policy.quotaGateMode === 'fail' &&
    violations.some(
      (v) =>
        v.ruleId === 'MAX_PR_QUOTA_UNITS' || (policy.maxPrQuotaUnits !== null && v.ruleId === 'MISSING_TRANSCRIPTS')
    );
  const explicitAdvisoryMode =
    (loadedPolicy.exists &&
      !loadedPolicy.parseError &&
      String(loadedPolicy.rawCiBudgetGate?.mode || '').toLowerCase() === 'advisory') ||
    String(policyOverrides?.mode || '').toLowerCase() === 'advisory';

  let verdict = 'PASS';
  let exitCode = 0;
  if (violations.length > 0) {
    if (policy.mode === 'advisory' && !(hasExplicitQuotaFailViolation && !explicitAdvisoryMode)) {
      verdict = 'WARN';
    } else {
      verdict = 'FAIL';
      exitCode = 1;
    }
  } else if (quotaWarningTriggered || missingTranscripts || policyWarningTriggered) {
    verdict = 'WARN';
  }

  const annotationLevel = verdict === 'FAIL' ? '::error' : '::warning';
  const annotations = [
    ...violations.map((v) => `${annotationLevel} title=Burnoff CI Budget Gate (${v.ruleId})::${v.message}`),
    ...notices
      .filter(
        (n) => !violations.some((v) => v.ruleId === n.code) && (verdict !== 'FAIL' || n.code === 'MAX_PR_QUOTA_UNITS')
      )
      .map((n) => `::warning title=Burnoff CI Budget Gate (${n.code})::${n.message}`)
  ];
  return { verdict, exitCode, annotations };
}

function resolveRawSummaryObject(attribution) {
  if (attribution?.summary && typeof attribution.summary === 'object' && !Array.isArray(attribution.summary)) {
    return attribution.summary;
  }
  if (attribution && typeof attribution === 'object' && !Array.isArray(attribution)) {
    return attribution;
  }
  return null;
}

function collectPolicyIssues(loadedPolicy) {
  const issues = [];
  if (loadedPolicy.exists && loadedPolicy.parseError) {
    issues.push(
      `Failed to parse ${path.basename(loadedPolicy.sourcePath || '.burnoff.yaml')}: ${loadedPolicy.parseErrorMessage || 'Invalid YAML syntax'}`
    );
  }
  if (Array.isArray(loadedPolicy.unknownGateKeys) && loadedPolicy.unknownGateKeys.length > 0) {
    issues.push(`Unknown ciBudgetGate key(s): ${loadedPolicy.unknownGateKeys.join(', ')}`);
  }
  return issues;
}

function appendGateTrustAndFreshnessNotices({ notices, attribution, pricingMeta, policy, options, source }) {
  const pushUnique = (code, message) => {
    if (!notices.some((n) => n.code === code)) notices.push({ code, message });
  };
  if (pricingMeta?.stale) {
    pushUnique(
      'STALE_PRICE_CATALOG',
      `Price catalog is ${pricingMeta.ageDays} days old (prices as of ${pricingMeta.catalogDate}); dollar estimates may be stale.`
    );
  }
  if (attribution?.parseCoverage?.unreliableCost) {
    pushUnique(
      'PARSE_COVERAGE_LOW',
      `${attribution.parseCoverage.unrecognizedPct}% of transcript lines not recognised; cost figures marked unreliable.`
    );
  }
  if ((policy.mode === 'enforce' || options.strict === true) && source === 'self-reported') {
    pushUnique(
      'SELF_REPORTED_ADVISORY_IN_EFFECT',
      'Source is self-reported (developer-generated); --strict / mode: enforce checks ran, but enforcement is advisory in effect until a provider-reported or ci-generated source is supplied.'
    );
  }
}

/**
 * Evaluates a PR branch or attribution report against the Burnoff CI Token-Budget Gate.
 */
export function evaluateCiBudgetGate(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const loadedPolicy = loadBurnoffPolicy(cwd);
  const policyOverrides = {
    ...(options.policyOverrides || options),
    ...(options.strict ? { strict: true, mode: 'enforce' } : {})
  };
  const policy = loadCiBudgetPolicy(cwd, policyOverrides);
  const policyIssues = collectPolicyIssues(loadedPolicy);

  const resolvedAttr = resolveGateAttribution(options, cwd, policy);
  if (!resolvedAttr.ok) return resolvedAttr.errorResult;

  const attribution = resolvedAttr.attribution;
  const rawSummary = resolveRawSummaryObject(attribution);
  const summaryValidationErrors = validateGateSummary(rawSummary);
  const extracted = extractGateMetrics(rawSummary || {}, policy);
  const pricingMeta = attribution?.pricingMeta || getCatalogMetadata({ nowMs: options.nowMs });
  const source = resolvePrReportSource(
    options.source ??
      attribution?.source ??
      (extracted.metrics.reconciledCostUsd !== null ? 'provider-reported' : undefined)
  );
  const notices = collectUniqueAttributionNotices(attribution);
  appendGateTrustAndFreshnessNotices({ notices, attribution, pricingMeta, policy, options, source });
  const gateCtx = {
    options,
    policy,
    source,
    attribution,
    policyIssues,
    summaryValidationErrors,
    notices,
    violations: [],
    quotaWarningTriggered: false,
    policyWarningTriggered: false,
    ...extracted
  };

  for (const rule of CI_GATE_RULES) {
    rule.evaluate(gateCtx);
  }

  const { verdict, exitCode, annotations } = resolveGateVerdictAndAnnotations({
    ...gateCtx,
    loadedPolicy,
    policyOverrides
  });
  return {
    ok: verdict !== 'FAIL',
    verdict,
    exitCode,
    source,
    pricingMeta,
    policy,
    metrics: gateCtx.metrics,
    notices: gateCtx.notices,
    violations: gateCtx.violations,
    annotations
  };
}

function formatCiGateCostDisplay(metrics, priceMeta) {
  if (
    typeof metrics.reconciledCostUsd === 'number' &&
    metrics.reconciledCostUsd >= Number(metrics.estimatedCostUsd || 0)
  ) {
    return `$${metrics.reconciledCostUsd.toFixed(4)} (provider-reported)`;
  }
  const stalePart = priceMeta.stale ? `, STALE ${priceMeta.ageDays}d old` : '';
  return `$${Number(metrics.estimatedCostUsd || 0).toFixed(4)} (est., prices as of ${priceMeta.catalogDate}${stalePart})`;
}

function buildCiGateQuotaRow(policy, metrics, result, violatedSet) {
  if (policy.maxPrQuotaUnits === null || policy.maxPrQuotaUnits === undefined) return null;
  const hasNotice = (result.notices || []).some(
    (n) => n.code === 'MAX_PR_QUOTA_UNITS' || n.code === 'MISSING_TRANSCRIPTS'
  );
  const quotaStatus =
    violatedSet.has('MAX_PR_QUOTA_UNITS') || violatedSet.has('MISSING_TRANSCRIPTS')
      ? result.verdict
      : hasNotice
        ? 'WARN'
        : 'PASS';
  return `| \`MAX_PR_QUOTA_UNITS\` | \`${Number(metrics.estimatedQuotaUnits || 0).toFixed(2)} Q-units\` (est.) | \`<=${Number(policy.maxPrQuotaUnits).toFixed(2)} Q-units\` (\`mode: ${policy.quotaGateMode || 'warn'}\`) | **${quotaStatus}** |`;
}

function appendCiGateWasteBreakdown(lines, metrics) {
  if (typeof metrics.grossWasteTokens !== 'number' && typeof metrics.actionableWasteTokens !== 'number') return;
  const upstreamNotes = [];
  if (Number(metrics.appendFloorTokens || 0) > 0) {
    upstreamNotes.push(`append_floor: ${Number(metrics.appendFloorTokens).toLocaleString('en-US')}`);
  }
  if (metrics.evictionByPattern && typeof metrics.evictionByPattern === 'object') {
    const entries = Object.entries(metrics.evictionByPattern);
    if (entries.length > 0) upstreamNotes.push(entries.map(([k, v]) => `${k}: ${v}`).join(', '));
  }
  const upstreamDetail = upstreamNotes.length > 0 ? ` (${upstreamNotes.join('; ')})` : '';
  const grossPct = metrics.grossWasteRatioPct ?? metrics.wasteRatioPct ?? 0;
  const actPct = metrics.actionableWasteRatioPct ?? metrics.wasteRatioPct ?? 0;
  lines.push(
    '',
    '#### Waste Attribution Breakdown',
    '',
    '| Basis | Tokens | Share of Total |',
    '| :--- | :---: | :---: |',
    `| **Gross Waste** | \`${Number(metrics.grossWasteTokens || 0).toLocaleString('en-US')}\` | \`${grossPct}%\` |`,
    `| **Excluded (Attributed to Upstream)** | \`${Number(metrics.excludedUpstreamTokens || 0).toLocaleString('en-US')}\`${upstreamDetail} | \`-\` |`,
    `| **Actionable Waste** | \`${Number(metrics.actionableWasteTokens || 0).toLocaleString('en-US')}\` | \`${actPct}%\` |`
  );
}

function appendGateItemsSection(lines, heading, items, keyField) {
  if (!Array.isArray(items) || items.length === 0) return;
  lines.push('', `#### ${heading}`, '');
  for (const item of items) lines.push(`- **${item[keyField]}**: ${item.message}`);
}

/**
 * Formats CI Budget Gate evaluation as GitHub Actions Job Summary / PR comment Markdown.
 */
export function formatCiGateMarkdown(result = {}) {
  const m = result.metrics || {};
  const p = result.policy || DEFAULT_CI_BUDGET_POLICY;
  const violatedSet = new Set((result.violations || []).map((v) => v.ruleId));
  const statusTag = (ruleId) => (violatedSet.has(ruleId) ? result.verdict : 'PASS');
  const priceMeta = result.pricingMeta || getCatalogMetadata();
  const basis = p.wasteRatioBasis || m.wasteRatioBasis || 'actionable';
  const source = resolvePrReportSource(result.source);
  const headingTitle = source === 'self-reported' ? 'Burnoff PR Spend Report' : 'Burnoff PR Spend Gate';
  const lines = [
    `### ${headingTitle}: **${result.verdict || 'UNKNOWN'}** (\`source: ${source}\`, \`mode: ${p.mode}\`)`,
    '',
    '| Check | Actual | Limit | Status |',
    '| :--- | :---: | :---: | :---: |',
    `| \`MAX_PR_TOKENS\` | \`${Number(m.totalTokens || 0).toLocaleString('en-US')}\` | \`<=${Number(p.maxPrTokens).toLocaleString('en-US')}\` | **${statusTag('MAX_PR_TOKENS')}** |`,
    `| \`MAX_PR_COST_USD\` | \`${formatCiGateCostDisplay(m, priceMeta)}\` | \`<=$${Number(p.maxPrCostUsd).toFixed(2)}\` | **${statusTag('MAX_PR_COST_USD')}** |`,
    `| \`MIN_CACHE_HIT_PCT\` | \`${m.cacheHitPct ?? 0}%\` | \`>=${p.minCacheHitPct}%\` | **${statusTag('MIN_CACHE_HIT_PCT')}** |`,
    `| \`MAX_WASTE_RATIO_PCT\` | \`${m.wasteRatioPct ?? 0}%\` (\`${basis}\`) | \`<=${p.maxWasteRatioPct}%\` | **${statusTag('MAX_WASTE_RATIO_PCT')}** |`,
    `| \`MAX_RING0_VIOLATIONS\` | \`${m.ring0Violations ?? 0}\` | \`<=${p.maxRing0Violations}\` | **${statusTag('MAX_RING0_VIOLATIONS')}** |`
  ];
  const quotaRow = buildCiGateQuotaRow(p, m, result, violatedSet);
  if (quotaRow) lines.push(quotaRow);
  const disclosure =
    m.quotaWeightsDisclosure || 'est.; weights: Carbon/Argon 3.0x, sdk-cli 1.8x heuristic, baseline 1.0x';
  lines.push('', `Estimated Quota Burn: ${Number(m.estimatedQuotaUnits || 0).toFixed(2)} Q-units (${disclosure})`);
  appendCiGateWasteBreakdown(lines, m);
  appendGateItemsSection(lines, 'Notices', result.notices, 'code');
  appendGateItemsSection(lines, 'Violations', result.violations, 'ruleId');
  return lines.join('\n') + '\n';
}

export default {
  DEFAULT_CI_BUDGET_POLICY,
  loadCiBudgetPolicy,
  evaluateCiBudgetGate,
  formatCiGateMarkdown
};
