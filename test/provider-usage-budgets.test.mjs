import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildPrCostAttribution, formatPrAttributionMarkdown } from '../src/ci/pr-cost.mjs';
import { evaluateCiBudgetGate } from '../src/ci/ci-gate.mjs';
import { clearBurnoffPolicyCache } from '../src/config/policy.mjs';

test('W4.2: provider-usage supports perUserDailyUsd, teamWeeklyUsd, and flags RECONCILIATION_GAP side-by-side', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-w4-provider-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, '.burnoff.yaml'),
      'ciBudgetGate:\n  perUserDailyUsd: 10.0\n  teamWeeklyUsd: 25.0\n  maxReconciliationGapPct: 20\n  mode: enforce\n',
      'utf8'
    );
    clearBurnoffPolicyCache();

    const usagePath = path.join(tmpDir, 'provider-usage.json');
    fs.writeFileSync(
      usagePath,
      JSON.stringify({
        format: 'burnoff-provider-usage/v1',
        source: 'provider-reported',
        provider: 'anthropic-admin-api',
        totalCostUsd: 12.0,
        perUserDailyUsd: 11.5,
        teamWeeklyUsd: 30.0
      }),
      'utf8'
    );

    const report = buildPrCostAttribution({
      cwd: tmpDir,
      readSessions: false,
      readLedger: false,
      providerUsagePath: usagePath,
      commits: [
        {
          sha: 'abc1234',
          shortSha: 'abc1234',
          timestampIso: '2026-12-01T12:00:00Z',
          timestampMs: Date.parse('2026-12-01T12:00:00Z'),
          author: 'Dev',
          subject: 'feat: test',
          files: [{ filePath: 'a.mjs', additions: 10, deletions: 0 }]
        }
      ],
      steps: [
        {
          sessionId: 's1',
          model: 'claude-sonnet-5-5',
          timestampMs: Date.parse('2026-12-01T11:55:00Z'),
          inputTokens: 10_000,
          cacheReadTokens: 0,
          outputTokens: 1_000
        }
      ]
    });

    assert.equal(report.source, 'provider-reported');
    assert.equal(report.summary.reconciledCostUsd, 12.0);
    assert.equal(report.summary.providerPerUserDailyUsd, 11.5);
    assert.equal(report.summary.providerTeamWeeklyUsd, 30.0);
    assert.match(formatPrAttributionMarkdown(report), /Provider-Reported Cost/);

    const gate = evaluateCiBudgetGate({ cwd: tmpDir, attribution: report });
    assert.equal(gate.verdict, 'FAIL');
    assert.equal(gate.exitCode, 1);
    assert.equal(gate.source, 'provider-reported');
    assert.ok(gate.violations.some((v) => v.ruleId === 'PER_USER_DAILY_USD'));
    assert.ok(gate.violations.some((v) => v.ruleId === 'TEAM_WEEKLY_USD'));
    assert.ok(gate.violations.some((v) => v.ruleId === 'RECONCILIATION_GAP'));
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('W4.3: ci-generated source enforces strictly without SELF_REPORTED_ADVISORY_IN_EFFECT notice', () => {
  const gate = evaluateCiBudgetGate({
    source: 'ci-generated',
    strict: true,
    isCi: false,
    attribution: {
      source: 'ci-generated',
      summary: {
        sessionCount: 1,
        totalTokens: 2_000_000,
        totalInputTokens: 1_000_000,
        totalCacheReadTokens: 1_000_000,
        estimatedCostUsd: 2.5,
        cacheHitPct: 50,
        wasteRatioPct: 0,
        ring0Violations: 0
      }
    }
  });
  assert.equal(gate.source, 'ci-generated');
  assert.equal(gate.verdict, 'FAIL');
  assert.equal(gate.exitCode, 1);
  assert.equal(
    gate.notices.some((n) => n.code === 'SELF_REPORTED_ADVISORY_IN_EFFECT'),
    false
  );
});
