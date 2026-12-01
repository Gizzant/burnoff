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
import { buildPrCostAttribution } from './pr-cost.mjs';
import { PR_SUMMARY_FORMAT, SUPPORTED_PR_SUMMARY_FORMATS, readPrSummary } from './pr-summary.mjs';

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
  maxUnattributedPct: 20
});

function toFiniteNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Loads `.burnoff.yaml` `ciBudgetGate` policy merged with explicit CLI overrides.
 * Supports both percentage thresholds (`minCacheHitPct`, `maxWasteRatioPct`) and
 * ratio keys (`maxCacheMissRatio`, `maxWasteRatio`).
 */
export function loadCiBudgetPolicy(cwd, overrides = {}) {
  const repoDir = path.resolve(cwd || process.cwd());
  const loaded = loadBurnoffPolicy(repoDir);
  const filePolicy =
    loaded.exists && !loaded.parseError
      ? loaded.rawCiBudgetGate && typeof loaded.rawCiBudgetGate === 'object'
        ? loaded.rawCiBudgetGate
        : loaded.ciBudgetGate && typeof loaded.ciBudgetGate === 'object'
          ? loaded.ciBudgetGate
          : {}
      : {};

  const merged = { ...DEFAULT_CI_BUDGET_POLICY };

  const applyLayer = (layer) => {
    if (!layer || typeof layer !== 'object') return;
    if (toFiniteNumber(layer.maxPrCostUsd) !== null) {
      merged.maxPrCostUsd = toFiniteNumber(layer.maxPrCostUsd);
    }
    if (toFiniteNumber(layer.maxPrTokens) !== null) {
      merged.maxPrTokens = toFiniteNumber(layer.maxPrTokens);
    }
    if (toFiniteNumber(layer.minCacheHitPct) !== null) {
      merged.minCacheHitPct = toFiniteNumber(layer.minCacheHitPct);
    } else if (toFiniteNumber(layer.maxCacheMissRatio) !== null) {
      const missRatio = Math.min(1, Math.max(0, toFiniteNumber(layer.maxCacheMissRatio)));
      merged.minCacheHitPct = Math.round((1 - missRatio) * 100);
    }
    if (toFiniteNumber(layer.maxWasteRatioPct) !== null) {
      merged.maxWasteRatioPct = toFiniteNumber(layer.maxWasteRatioPct);
    } else if (toFiniteNumber(layer.maxWasteRatio) !== null) {
      const r = toFiniteNumber(layer.maxWasteRatio);
      merged.maxWasteRatioPct = r <= 1 ? Math.round(Math.max(0, r) * 100) : Math.round(r);
    }
    if (layer.wasteRatioBasis !== undefined && layer.wasteRatioBasis !== null) {
      const basis = String(layer.wasteRatioBasis).trim().toLowerCase();
      if (basis === 'gross' || basis === 'actionable') {
        merged.wasteRatioBasis = basis;
      }
    }
    if (typeof layer.excludeUpstreamBugHeuristics === 'boolean') {
      merged.excludeUpstreamBugHeuristics = layer.excludeUpstreamBugHeuristics;
    }
    if (toFiniteNumber(layer.maxRing0Violations) !== null) {
      merged.maxRing0Violations = toFiniteNumber(layer.maxRing0Violations);
    }
    if (layer.maxPrQuotaUnits === null) {
      merged.maxPrQuotaUnits = null;
    } else if (toFiniteNumber(layer.maxPrQuotaUnits) !== null) {
      merged.maxPrQuotaUnits = toFiniteNumber(layer.maxPrQuotaUnits);
    }
    if (layer.quotaGateMode !== undefined && layer.quotaGateMode !== null) {
      const qm = String(layer.quotaGateMode).trim().toLowerCase();
      if (qm === 'warn' || qm === 'fail') {
        merged.quotaGateMode = qm;
      }
    }
    if (typeof layer.failOnMissingTranscripts === 'boolean') {
      merged.failOnMissingTranscripts = layer.failOnMissingTranscripts;
    }
    if (layer.unknownModelRateUsdPer1M === null) {
      merged.unknownModelRateUsdPer1M = null;
    } else if (toFiniteNumber(layer.unknownModelRateUsdPer1M) !== null) {
      merged.unknownModelRateUsdPer1M = toFiniteNumber(layer.unknownModelRateUsdPer1M);
    }
    if (toFiniteNumber(layer.maxUnattributedPct) !== null) {
      merged.maxUnattributedPct = toFiniteNumber(layer.maxUnattributedPct);
    }
    if (layer.mode !== undefined && layer.mode !== null) {
      merged.mode = String(layer.mode).toLowerCase();
    }
  };

  const hasFileFailOnMissing =
    loaded.exists && !loaded.parseError && typeof filePolicy?.failOnMissingTranscripts === 'boolean';
  const hasOverrideFailOnMissing = typeof overrides?.failOnMissingTranscripts === 'boolean';
  const isCiEnv = Boolean(overrides?.isCi ?? (globalThis.process?.env?.CI || globalThis.process?.env?.GITHUB_ACTIONS));

  if (loaded.exists) {
    applyLayer(filePolicy);
  }
  applyLayer(overrides);

  if (!hasFileFailOnMissing && !hasOverrideFailOnMissing) {
    merged.failOnMissingTranscripts = Boolean(isCiEnv && overrides?.strict === true);
  }

  if (overrides?.strict === true) {
    merged.mode = 'enforce';
  }
  if (merged.mode !== 'advisory' && merged.mode !== 'enforce') {
    merged.mode = 'advisory';
  }
  if (merged.quotaGateMode !== 'warn' && merged.quotaGateMode !== 'fail') {
    merged.quotaGateMode = 'warn';
  }
  return merged;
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
          message: `Ring-0 guardrail violations (${metrics.ring0Violations}) exceed allowed maximum (${policy.maxRing0Violations})`
        });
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
  const policyIssues = [];
  if (loadedPolicy.exists && loadedPolicy.parseError) {
    policyIssues.push(
      `Failed to parse ${path.basename(loadedPolicy.sourcePath || '.burnoff.yaml')}: ${loadedPolicy.parseErrorMessage || 'Invalid YAML syntax'}`
    );
  }
  if (Array.isArray(loadedPolicy.unknownGateKeys) && loadedPolicy.unknownGateKeys.length > 0) {
    policyIssues.push(`Unknown ciBudgetGate key(s): ${loadedPolicy.unknownGateKeys.join(', ')}`);
  }

  const resolvedAttr = resolveGateAttribution(options, cwd, policy);
  if (!resolvedAttr.ok) return resolvedAttr.errorResult;

  const attribution = resolvedAttr.attribution;
  const rawSummary =
    attribution?.summary && typeof attribution.summary === 'object' && !Array.isArray(attribution.summary)
      ? attribution.summary
      : attribution && typeof attribution === 'object' && !Array.isArray(attribution)
        ? attribution
        : null;

  const summaryValidationErrors = validateGateSummary(rawSummary);
  const extracted = extractGateMetrics(rawSummary || {}, policy);
  const gateCtx = {
    options,
    policy,
    policyIssues,
    summaryValidationErrors,
    notices: collectUniqueAttributionNotices(attribution),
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
    policy,
    metrics: gateCtx.metrics,
    notices: gateCtx.notices,
    violations: gateCtx.violations,
    annotations
  };
}

/**
 * Formats CI Budget Gate evaluation as GitHub Actions Job Summary / PR comment Markdown.
 */
export function formatCiGateMarkdown(result = {}) {
  const m = result.metrics || {};
  const p = result.policy || DEFAULT_CI_BUDGET_POLICY;
  const violatedSet = new Set((result.violations || []).map((v) => v.ruleId));

  const statusTag = (ruleId) => (violatedSet.has(ruleId) ? result.verdict : 'PASS');
  const costDisplay =
    typeof m.reconciledCostUsd === 'number' && m.reconciledCostUsd > Number(m.estimatedCostUsd || 0)
      ? `$${m.reconciledCostUsd.toFixed(4)} (reconciled)`
      : `$${Number(m.estimatedCostUsd || 0).toFixed(4)}`;

  const basis = p.wasteRatioBasis || m.wasteRatioBasis || 'actionable';
  const lines = [
    `### Burnoff CI / PR Token-Budget Gate: **${result.verdict || 'UNKNOWN'}** (\`mode: ${p.mode}\`)`,
    '',
    '| Check | Actual | Limit | Status |',
    '| :--- | :---: | :---: | :---: |',
    `| \`MAX_PR_COST_USD\` | \`${costDisplay}\` | \`<=$${Number(p.maxPrCostUsd).toFixed(2)}\` | **${statusTag('MAX_PR_COST_USD')}** |`,
    `| \`MAX_PR_TOKENS\` | \`${Number(m.totalTokens || 0).toLocaleString('en-US')}\` | \`<=${Number(p.maxPrTokens).toLocaleString('en-US')}\` | **${statusTag('MAX_PR_TOKENS')}** |`,
    `| \`MIN_CACHE_HIT_PCT\` | \`${m.cacheHitPct ?? 0}%\` | \`>=${p.minCacheHitPct}%\` | **${statusTag('MIN_CACHE_HIT_PCT')}** |`,
    `| \`MAX_WASTE_RATIO_PCT\` | \`${m.wasteRatioPct ?? 0}%\` (\`${basis}\`) | \`<=${p.maxWasteRatioPct}%\` | **${statusTag('MAX_WASTE_RATIO_PCT')}** |`,
    `| \`MAX_RING0_VIOLATIONS\` | \`${m.ring0Violations ?? 0}\` | \`<=${p.maxRing0Violations}\` | **${statusTag('MAX_RING0_VIOLATIONS')}** |`
  ];

  if (p.maxPrQuotaUnits !== null && p.maxPrQuotaUnits !== undefined) {
    const quotaStatus = violatedSet.has('MAX_PR_QUOTA_UNITS')
      ? result.verdict
      : violatedSet.has('MISSING_TRANSCRIPTS')
        ? result.verdict
        : (result.notices || []).some((n) => n.code === 'MAX_PR_QUOTA_UNITS' || n.code === 'MISSING_TRANSCRIPTS')
          ? 'WARN'
          : 'PASS';
    lines.push(
      `| \`MAX_PR_QUOTA_UNITS\` | \`${Number(m.estimatedQuotaUnits || 0).toFixed(2)} Q-units\` (est.) | \`<=${Number(p.maxPrQuotaUnits).toFixed(2)} Q-units\` (\`mode: ${p.quotaGateMode || 'warn'}\`) | **${quotaStatus}** |`
    );
  }

  lines.push(
    '',
    `Estimated Quota Burn: ${Number(m.estimatedQuotaUnits || 0).toFixed(2)} Q-units (${m.quotaWeightsDisclosure || 'est.; weights: Carbon/Argon 3.0x, sdk-cli 1.8x heuristic, baseline 1.0x'})`
  );

  if (typeof m.grossWasteTokens === 'number' || typeof m.actionableWasteTokens === 'number') {
    const patternEntries =
      m.evictionByPattern && typeof m.evictionByPattern === 'object' ? Object.entries(m.evictionByPattern) : [];
    const upstreamNotes = [];
    if (Number(m.appendFloorTokens || 0) > 0) {
      upstreamNotes.push(`append_floor: ${Number(m.appendFloorTokens).toLocaleString('en-US')}`);
    }
    if (patternEntries.length > 0) {
      upstreamNotes.push(patternEntries.map(([k, v]) => `${k}: ${v}`).join(', '));
    }
    const upstreamDetail = upstreamNotes.length > 0 ? ` (${upstreamNotes.join('; ')})` : '';
    lines.push(
      '',
      '#### Waste Attribution Breakdown',
      '',
      '| Basis | Tokens | Share of Total |',
      '| :--- | :---: | :---: |',
      `| **Gross Waste** | \`${Number(m.grossWasteTokens || 0).toLocaleString('en-US')}\` | \`${m.grossWasteRatioPct ?? m.wasteRatioPct ?? 0}%\` |`,
      `| **Excluded (Attributed to Upstream)** | \`${Number(m.excludedUpstreamTokens || 0).toLocaleString('en-US')}\`${upstreamDetail} | \`-\` |`,
      `| **Actionable Waste** | \`${Number(m.actionableWasteTokens || 0).toLocaleString('en-US')}\` | \`${m.actionableWasteRatioPct ?? m.wasteRatioPct ?? 0}%\` |`
    );
  }

  if (Array.isArray(result.notices) && result.notices.length > 0) {
    lines.push('', '#### Notices', '');
    for (const n of result.notices) {
      lines.push(`- **${n.code}**: ${n.message}`);
    }
  }

  if (Array.isArray(result.violations) && result.violations.length > 0) {
    lines.push('', '#### Violations', '');
    for (const v of result.violations) {
      lines.push(`- **${v.ruleId}**: ${v.message}`);
    }
  }

  return lines.join('\n') + '\n';
}

export default {
  DEFAULT_CI_BUDGET_POLICY,
  loadCiBudgetPolicy,
  evaluateCiBudgetGate,
  formatCiGateMarkdown
};
