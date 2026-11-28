import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearBurnoffPolicyCache, DEFAULT_POLICY, loadBurnoffPolicy } from '../src/config/policy.mjs';
import { buildPrCostAttribution, formatPrAttributionMarkdown } from '../src/ci/pr-cost.mjs';
import {
  DEFAULT_CI_BUDGET_POLICY,
  evaluateCiBudgetGate,
  formatCiGateMarkdown,
  loadCiBudgetPolicy
} from '../src/ci/ci-gate.mjs';

function makeCommit(tsIso) {
  return {
    sha: 'abcdef1234567890',
    shortSha: 'abcdef1',
    timestampIso: tsIso,
    timestampMs: Date.parse(tsIso),
    author: 'Dev',
    subject: 'feat: quota gate check',
    files: [{ filePath: 'src/app.mjs', additions: 30, deletions: 10 }]
  };
}

test('P2 Q4: default policy leaves maxPrQuotaUnits null and computes est. Q-units separate from USD', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-p2-default-'));
  try {
    clearBurnoffPolicyCache();
    assert.equal(DEFAULT_POLICY.ciBudgetGate.maxPrQuotaUnits, null);
    assert.equal(DEFAULT_POLICY.ciBudgetGate.quotaGateMode, 'warn');
    assert.equal(DEFAULT_CI_BUDGET_POLICY.maxPrQuotaUnits, null);
    assert.equal(DEFAULT_CI_BUDGET_POLICY.quotaGateMode, 'warn');

    const loaded = loadBurnoffPolicy(tmpDir);
    assert.equal(loaded.ciBudgetGate.maxPrQuotaUnits, null);
    assert.equal(loaded.ciBudgetGate.quotaGateMode, 'warn');

    const gatePolicy = loadCiBudgetPolicy(tmpDir, { isCi: false });
    assert.equal(gatePolicy.maxPrQuotaUnits, null);
    assert.equal(gatePolicy.quotaGateMode, 'warn');

    const t0 = Date.parse('2026-11-27T12:00:00Z');
    const report = buildPrCostAttribution({
      cwd: tmpDir,
      readSessions: false,
      readLedger: false,
      commits: [makeCommit('2026-11-27T12:10:00Z')],
      steps: [
        {
          sessionId: 'carbon-1',
          stepIndex: 0,
          model: 'gemini-4-carbon',
          label: 'Gemini 4 Carbon (High)',
          timestampMs: t0,
          freshInputTokens: 100_000,
          cacheReadTokens: 0,
          outputTokens: 50_000,
          filePath: 'src/app.mjs'
        },
        {
          sessionId: 'sdk-1',
          stepIndex: 0,
          model: 'claude-sonnet-5-5',
          entrypoint: 'sdk-cli',
          timestampMs: t0 + 30_000,
          freshInputTokens: 100_000,
          cacheReadTokens: 0,
          outputTokens: 10_000,
          filePath: 'src/app.mjs'
        }
      ]
    });

    assert.equal(report.ok, true);
    // Carbon: (0.1M * $2 + 0.05M * $10) = $0.70 * 3.0x = 2.10 Q-units
    // Sonnet 5.5 sdk-cli: (0.1M * $2 + 0.01M * $10) = $0.30 * 1.8x = 0.54 Q-units
    // Total USD = $1.00, Total Q-units = 2.64
    assert.equal(report.summary.estimatedCostUsd, 1.0);
    assert.equal(report.summary.estimatedQuotaUnits, 2.64);
    assert.equal(report.summary.quotaUnitLabel, 'Q-units');
    assert.equal(
      report.summary.quotaWeightsDisclosure,
      'est.; weights: Carbon/Argon 3.0x, sdk-cli 1.8x heuristic, baseline 1.0x'
    );
    assert.deepEqual(report.summary.quotaBreakdown.elevatedModels, ['gemini-4-carbon']);
    assert.equal(report.summary.quotaBreakdown.sdkCliCalls, 1);

    const prMd = formatPrAttributionMarkdown(report);
    assert.match(
      prMd,
      /\*\*Estimated Quota Burn\*\* \| `2\.64 Q-units` \(est\.; weights: Carbon\/Argon 3\.0x, sdk-cli 1\.8x heuristic, baseline 1\.0x\)/
    );
    assert.equal(/\bverified\b/i.test(prMd), false);

    const gateRes = evaluateCiBudgetGate({
      cwd: tmpDir,
      attribution: report,
      isCi: false,
      minCacheHitPct: 0
    });
    assert.equal(gateRes.verdict, 'PASS');
    assert.equal(gateRes.exitCode, 0);
    assert.equal(gateRes.metrics.estimatedCostUsd, 1.0);
    assert.equal(gateRes.metrics.estimatedQuotaUnits, 2.64);

    const gateMd = formatCiGateMarkdown(gateRes);
    assert.match(
      gateMd,
      /Estimated Quota Burn: 2\.64 Q-units \(est\.; weights: Carbon\/Argon 3\.0x, sdk-cli 1\.8x heuristic, baseline 1\.0x\)/
    );
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P2 Q4: configured maxPrQuotaUnits stays warn-only by default even under --strict, and fails only on explicit quotaGateMode: fail', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-p2-mode-'));
  try {
    clearBurnoffPolicyCache();
    fs.writeFileSync(
      path.join(tmpDir, '.burnoff.yaml'),
      [
        'ciBudgetGate:',
        '  maxPrCostUsd: 50',
        '  maxPrTokens: 5000000',
        '  minCacheHitPct: 0',
        '  maxWasteRatioPct: 100',
        '  maxPrQuotaUnits: 2.0',
        '  mode: enforce'
      ].join('\n'),
      'utf8'
    );

    const report = buildPrCostAttribution({
      cwd: tmpDir,
      readSessions: false,
      readLedger: false,
      commits: [makeCommit('2026-11-27T12:10:00Z')],
      steps: [
        {
          sessionId: 'carbon-warn',
          stepIndex: 0,
          model: 'gemini-4-carbon',
          label: 'Gemini 4 Carbon (High)',
          timestampMs: Date.parse('2026-11-27T12:05:00Z'),
          freshInputTokens: 100_000,
          cacheReadTokens: 0,
          outputTokens: 60_000 // $0.80 * 3.0x = 2.40 Q-units > 2.0
        }
      ]
    });

    // Even with strict: true, quotaGateMode must remain 'warn' unless explicitly set to 'fail'
    const warnGate = evaluateCiBudgetGate({ cwd: tmpDir, attribution: report, strict: true, isCi: false });
    assert.equal(warnGate.policy.quotaGateMode, 'warn');
    assert.equal(warnGate.verdict, 'WARN');
    assert.equal(warnGate.exitCode, 0);
    assert.equal(warnGate.violations.length, 0);
    assert.ok(warnGate.notices.some((n) => n.code === 'MAX_PR_QUOTA_UNITS'));
    assert.ok(warnGate.annotations.some((a) => a.startsWith('::warning ') && a.includes('MAX_PR_QUOTA_UNITS')));
    assert.equal(warnGate.annotations.some((a) => a.startsWith('::error ')), false);

    const warnMd = formatCiGateMarkdown(warnGate);
    assert.match(warnMd, /\| `MAX_PR_QUOTA_UNITS` \| `2\.40 Q-units` \(est\.\) \| `<=2\.00 Q-units` \(`mode: warn`\) \| \*\*WARN\*\* \|/);
    assert.match(warnMd, /Estimated Quota Burn: 2\.40 Q-units \(est\.;/);

    // Explicit quotaGateMode: 'fail' enforces failure
    const failGate = evaluateCiBudgetGate({
      cwd: tmpDir,
      attribution: report,
      quotaGateMode: 'fail',
      isCi: false
    });
    assert.equal(failGate.policy.quotaGateMode, 'fail');
    assert.equal(failGate.verdict, 'FAIL');
    assert.equal(failGate.exitCode, 1);
    assert.ok(failGate.violations.some((v) => v.ruleId === 'MAX_PR_QUOTA_UNITS'));
    assert.ok(failGate.annotations.some((a) => a.startsWith('::error ') && a.includes('MAX_PR_QUOTA_UNITS')));
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P2 Q4: missing usage transcripts never pass silently on 0 Q-units when maxPrQuotaUnits is configured', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-p2-missing-'));
  try {
    clearBurnoffPolicyCache();
    fs.writeFileSync(
      path.join(tmpDir, '.burnoff.yaml'),
      [
        'ciBudgetGate:',
        '  maxPrCostUsd: 50',
        '  maxPrQuotaUnits: 5.0',
        '  failOnMissingTranscripts: false'
      ].join('\n'),
      'utf8'
    );

    const emptySummaryAttribution = {
      summary: {
        sessionCount: 0,
        totalTokens: 0,
        totalInputTokens: 0,
        totalCacheReadTokens: 0,
        estimatedCostUsd: 0,
        reconciledCostUsd: 1.25, // Even with provider-usage USD present, 0 session usage transcripts cannot verify quota units
        estimatedQuotaUnits: 0,
        cacheHitPct: 0,
        wasteRatioPct: 0,
        ring0Violations: 0
      },
      notices: []
    };

    const warnMissing = evaluateCiBudgetGate({
      cwd: tmpDir,
      attribution: emptySummaryAttribution,
      isCi: false
    });
    assert.equal(warnMissing.verdict, 'WARN');
    assert.equal(warnMissing.exitCode, 0);
    assert.ok(warnMissing.notices.some((n) => n.code === 'MISSING_TRANSCRIPTS'));
    assert.ok(warnMissing.annotations.some((a) => a.startsWith('::warning ') && a.includes('MISSING_TRANSCRIPTS')));

    const failMissing = evaluateCiBudgetGate({
      cwd: tmpDir,
      attribution: emptySummaryAttribution,
      quotaGateMode: 'fail',
      isCi: false
    });
    assert.equal(failMissing.verdict, 'FAIL');
    assert.equal(failMissing.exitCode, 1);
    assert.ok(failMissing.violations.some((v) => v.ruleId === 'MISSING_TRANSCRIPTS'));
    assert.ok(failMissing.annotations.some((a) => a.startsWith('::error ') && a.includes('MISSING_TRANSCRIPTS')));
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
