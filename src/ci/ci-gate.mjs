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

export const DEFAULT_CI_BUDGET_POLICY = Object.freeze({
  maxPrCostUsd: 15.0,
  maxPrTokens: 1_500_000,
  minCacheHitPct: 50,
  maxWasteRatioPct: 35,
  maxRing0Violations: 0,
  mode: 'enforce',
  failOnMissingTranscripts: false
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
    if (toFiniteNumber(layer.maxRing0Violations) !== null) {
      merged.maxRing0Violations = toFiniteNumber(layer.maxRing0Violations);
    }
    if (typeof layer.failOnMissingTranscripts === 'boolean') {
      merged.failOnMissingTranscripts = layer.failOnMissingTranscripts;
    }
    if (layer.mode !== undefined && layer.mode !== null) {
      merged.mode = String(layer.mode).toLowerCase();
    }
  };

  const hasFileFailOnMissing =
    loaded.exists &&
    !loaded.parseError &&
    typeof filePolicy?.failOnMissingTranscripts === 'boolean';
  const hasOverrideFailOnMissing = typeof overrides?.failOnMissingTranscripts === 'boolean';
  const isCiEnv = Boolean(
    overrides?.isCi ?? (globalThis.process?.env?.CI || globalThis.process?.env?.GITHUB_ACTIONS)
  );

  if (loaded.exists) {
    applyLayer(filePolicy);
  }
  applyLayer(overrides);

  if (!hasFileFailOnMissing && !hasOverrideFailOnMissing) {
    merged.failOnMissingTranscripts = isCiEnv;
  }

  if (overrides?.strict === true) {
    merged.mode = 'enforce';
  }
  if (merged.mode !== 'advisory' && merged.mode !== 'enforce') {
    merged.mode = 'enforce';
  }
  return merged;
}

/**
 * Evaluates a PR branch or attribution report against the Burnoff CI Token-Budget Gate.
 */
export function evaluateCiBudgetGate(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const loadedPolicy = loadBurnoffPolicy(cwd);
  if (loadedPolicy.exists && loadedPolicy.parseError) {
    return {
      ok: false,
      verdict: 'ERROR',
      exitCode: 1,
      error: `Failed to parse ${path.basename(loadedPolicy.sourcePath || '.burnoff.yaml')}: ${loadedPolicy.parseErrorMessage || 'Invalid YAML syntax'}`
    };
  }
  const policyOverrides = {
    ...(options.policyOverrides || options),
    ...(options.strict ? { strict: true, mode: 'enforce' } : {})
  };
  const policy = loadCiBudgetPolicy(cwd, policyOverrides);

  let attribution = options.attribution || null;
  if (!attribution && options.inputPath) {
    const absIn = path.resolve(options.inputPath);
    if (!fs.existsSync(absIn)) {
      return {
        ok: false,
        verdict: 'ERROR',
        exitCode: 1,
        error: `Attribution input file not found: ${absIn}`
      };
    }
    try {
      attribution = JSON.parse(fs.readFileSync(absIn, 'utf8'));
    } catch (err) {
      return {
        ok: false,
        verdict: 'ERROR',
        exitCode: 1,
        error: `Invalid attribution JSON: ${err?.message || String(err)}`
      };
    }
  }

  if (!attribution) {
    const attrRes = buildPrCostAttribution({ ...options, cwd });
    if (!attrRes.ok) {
      return {
        ok: false,
        verdict: 'ERROR',
        exitCode: 1,
        error: attrRes.error || 'Failed to compute PR cost attribution.'
      };
    }
    attribution = attrRes;
  }

  const summary = attribution.summary || attribution;
  const totalInputTokens = Number(summary.totalInputTokens || 0);
  const totalCacheReadTokens = Number(summary.totalCacheReadTokens || 0);
  const estimatedCostUsd = Number(summary.estimatedCostUsd || 0);
  const reconciledCostUsd =
    typeof summary.reconciledCostUsd === 'number' && Number.isFinite(summary.reconciledCostUsd)
      ? summary.reconciledCostUsd
      : null;
  const attributionVariancePct =
    typeof summary.attributionVariancePct === 'number' && Number.isFinite(summary.attributionVariancePct)
      ? summary.attributionVariancePct
      : null;
  const effectiveCostUsd =
    reconciledCostUsd !== null ? Math.max(estimatedCostUsd, reconciledCostUsd) : estimatedCostUsd;
  const totalTokens = Number(summary.totalTokens || 0);
  const cacheHitPct = Number(summary.cacheHitPct || 0);
  const wasteRatioPct = Number(summary.wasteRatioPct || 0);
  const ring0Violations = Number(summary.ring0Violations || 0);
  const sessionCount =
    typeof summary.sessionCount === 'number' && Number.isFinite(summary.sessionCount)
      ? summary.sessionCount
      : null;
  const missingTranscripts =
    reconciledCostUsd === null &&
    totalTokens === 0 &&
    totalInputTokens === 0 &&
    totalCacheReadTokens === 0 &&
    (sessionCount === null || sessionCount === 0);

  const notices = [];
  const violations = [];

  if (missingTranscripts) {
    const noticeMsg =
      'No Claude Code session transcripts matched this PR window (0 tokens attributed). Upload .burnoff-ci/provider-usage.json or session transcripts, or set failOnMissingTranscripts: true to enforce.';
    notices.push({ code: 'MISSING_TRANSCRIPTS', message: noticeMsg });
    if (policy.failOnMissingTranscripts === true) {
      violations.push({
        ruleId: 'MISSING_TRANSCRIPTS',
        actual: 0,
        limit: 1,
        message: noticeMsg
      });
    }
  }

  if (effectiveCostUsd > policy.maxPrCostUsd) {
    violations.push({
      ruleId: 'MAX_PR_COST_USD',
      actual: effectiveCostUsd,
      limit: policy.maxPrCostUsd,
      message: `Estimated/reconciled PR cost $${effectiveCostUsd.toFixed(4)} exceeds limit $${policy.maxPrCostUsd.toFixed(2)}`
    });
  }
  if (totalTokens > policy.maxPrTokens) {
    violations.push({
      ruleId: 'MAX_PR_TOKENS',
      actual: totalTokens,
      limit: policy.maxPrTokens,
      message: `Total PR tokens ${totalTokens.toLocaleString('en-US')} exceeds limit ${policy.maxPrTokens.toLocaleString('en-US')}`
    });
  }
  if (totalInputTokens + totalCacheReadTokens > 0 && cacheHitPct < policy.minCacheHitPct) {
    violations.push({
      ruleId: 'MIN_CACHE_HIT_PCT',
      actual: cacheHitPct,
      limit: policy.minCacheHitPct,
      message: `Prompt cache hit rate ${cacheHitPct}% is below minimum threshold ${policy.minCacheHitPct}%`
    });
  }
  if (wasteRatioPct > policy.maxWasteRatioPct) {
    violations.push({
      ruleId: 'MAX_WASTE_RATIO_PCT',
      actual: wasteRatioPct,
      limit: policy.maxWasteRatioPct,
      message: `Preventable waste ratio ${wasteRatioPct}% exceeds limit ${policy.maxWasteRatioPct}%`
    });
  }
  if (ring0Violations > policy.maxRing0Violations) {
    violations.push({
      ruleId: 'MAX_RING0_VIOLATIONS',
      actual: ring0Violations,
      limit: policy.maxRing0Violations,
      message: `Ring-0 guardrail violations (${ring0Violations}) exceed allowed maximum (${policy.maxRing0Violations})`
    });
  }

  let verdict = 'PASS';
  let exitCode = 0;
  if (violations.length > 0) {
    if (policy.mode === 'advisory') {
      verdict = 'WARN';
      exitCode = 0;
    } else {
      verdict = 'FAIL';
      exitCode = 1;
    }
  }

  const annotationLevel = verdict === 'FAIL' ? '::error' : '::warning';
  const annotations = [
    ...violations.map((v) => `${annotationLevel} title=Burnoff CI Budget Gate (${v.ruleId})::${v.message}`),
    ...(verdict !== 'FAIL'
      ? notices
          .filter((n) => !violations.some((v) => v.ruleId === n.code))
          .map((n) => `::warning title=Burnoff CI Budget Gate (${n.code})::${n.message}`)
      : [])
  ];

  return {
    ok: verdict !== 'FAIL',
    verdict,
    exitCode,
    policy,
    metrics: {
      estimatedCostUsd,
      reconciledCostUsd,
      effectiveCostUsd,
      attributionVariancePct,
      totalTokens,
      cacheHitPct,
      wasteRatioPct,
      ring0Violations,
      totalInputTokens,
      totalCacheReadTokens,
      sessionCount
    },
    notices,
    violations,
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

  const lines = [
    `### Burnoff CI / PR Token-Budget Gate: **${result.verdict || 'UNKNOWN'}** (\`mode: ${p.mode}\`)`,
    '',
    '| Check | Actual | Limit | Status |',
    '| :--- | :---: | :---: | :---: |',
    `| \`MAX_PR_COST_USD\` | \`${costDisplay}\` | \`<=$${Number(p.maxPrCostUsd).toFixed(2)}\` | **${statusTag('MAX_PR_COST_USD')}** |`,
    `| \`MAX_PR_TOKENS\` | \`${Number(m.totalTokens || 0).toLocaleString('en-US')}\` | \`<=${Number(p.maxPrTokens).toLocaleString('en-US')}\` | **${statusTag('MAX_PR_TOKENS')}** |`,
    `| \`MIN_CACHE_HIT_PCT\` | \`${m.cacheHitPct ?? 0}%\` | \`>=${p.minCacheHitPct}%\` | **${statusTag('MIN_CACHE_HIT_PCT')}** |`,
    `| \`MAX_WASTE_RATIO_PCT\` | \`${m.wasteRatioPct ?? 0}%\` | \`<=${p.maxWasteRatioPct}%\` | **${statusTag('MAX_WASTE_RATIO_PCT')}** |`,
    `| \`MAX_RING0_VIOLATIONS\` | \`${m.ring0Violations ?? 0}\` | \`<=${p.maxRing0Violations}\` | **${statusTag('MAX_RING0_VIOLATIONS')}** |`
  ];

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
