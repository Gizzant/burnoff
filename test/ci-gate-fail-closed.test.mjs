import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateCiBudgetGate } from '../src/ci/ci-gate.mjs';
import { clearBurnoffPolicyCache } from '../src/config/policy.mjs';

function makeValidAttribution(summaryOverrides = {}) {
  return {
    source: 'ci-generated',
    summary: {
      sessionCount: 1,
      totalTokens: 1000,
      totalInputTokens: 500,
      totalCacheReadTokens: 500,
      estimatedCostUsd: 0.5,
      cacheHitPct: 50,
      wasteRatioPct: 10,
      ring0Violations: 0,
      ...summaryOverrides
    },
    notices: []
  };
}

function assertFailClosed(res, expectedRuleId, label) {
  assert.equal(res.ok, false, `${label}: expected ok=false`);
  assert.equal(res.verdict, 'FAIL', `${label}: expected verdict=FAIL`);
  assert.equal(res.exitCode, 1, `${label}: expected exitCode=1`);
  assert.ok(
    res.violations.some((v) => v.ruleId === expectedRuleId),
    `${label}: expected violation ${expectedRuleId}, got ${JSON.stringify(res.violations)}`
  );
}

test('policy enum typos fail closed with INVALID_POLICY even without --strict', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-gate-enum-'));
  try {
    clearBurnoffPolicyCache();
    fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'ciBudgetGate:\n  mode: Enforced\n', 'utf8');
    const yamlRes = evaluateCiBudgetGate({ cwd: tmpDir, attribution: makeValidAttribution(), isCi: false });
    assertFailClosed(yamlRes, 'INVALID_POLICY', 'yaml mode: Enforced');

    clearBurnoffPolicyCache();
    const strictYamlRes = evaluateCiBudgetGate({
      cwd: tmpDir,
      attribution: makeValidAttribution(),
      strict: true,
      isCi: false
    });
    assertFailClosed(strictYamlRes, 'INVALID_POLICY', 'yaml mode: Enforced with strict: true');

    fs.rmSync(path.join(tmpDir, '.burnoff.yaml'), { force: true });
    clearBurnoffPolicyCache();

    for (const [label, overrides] of [
      ['override mode: Enforced', { mode: 'Enforced' }],
      ['override mode: Enforced + strict', { mode: 'Enforced', strict: true }],
      ['quotaGateMode: FAIL_TYPO', { quotaGateMode: 'FAIL_TYPO' }],
      ['wasteRatioBasis: total', { wasteRatioBasis: 'total' }]
    ]) {
      const res = evaluateCiBudgetGate({ cwd: tmpDir, attribution: makeValidAttribution(), isCi: false, ...overrides });
      assertFailClosed(res, 'INVALID_POLICY', label);
    }
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('non-finite, negative, or non-numeric policy fields fail closed while null nullable fields pass', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-gate-polnum-'));
  try {
    clearBurnoffPolicyCache();
    for (const [label, overrides] of [
      ['maxPrCostUsd: abc', { maxPrCostUsd: 'abc' }],
      ['maxPrCostUsd: NaN', { maxPrCostUsd: Number.NaN }],
      ['maxPrCostUsd: -5', { maxPrCostUsd: -5 }],
      ['maxPrTokens: Infinity', { maxPrTokens: Infinity }],
      ['maxPrQuotaUnits: bad', { maxPrQuotaUnits: 'bad' }],
      ['failOnMissingTranscripts: yes', { failOnMissingTranscripts: 'yes' }]
    ]) {
      const res = evaluateCiBudgetGate({ cwd: tmpDir, attribution: makeValidAttribution(), isCi: false, ...overrides });
      assertFailClosed(res, 'INVALID_POLICY', label);
    }

    const okNull = evaluateCiBudgetGate({
      cwd: tmpDir,
      attribution: makeValidAttribution(),
      isCi: false,
      maxPrQuotaUnits: null,
      perUserDailyUsd: null
    });
    assert.equal(okNull.ok, true);
    assert.equal(okNull.verdict, 'PASS');
    assert.equal(okNull.exitCode, 0);
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('secondary summary numeric fields reject NaN, Infinity, negative, and strings with INVALID_SUMMARY in advisory mode', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-gate-sum-'));
  try {
    clearBurnoffPolicyCache();
    const nonNegFields = [
      'cacheHitPct',
      'wasteRatioPct',
      'grossWasteRatioPct',
      'actionableWasteRatioPct',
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
    for (const field of nonNegFields) {
      for (const badVal of [Number.NaN, Infinity, -Infinity, 'bad', -1]) {
        const res = evaluateCiBudgetGate({
          cwd: tmpDir,
          isCi: false,
          attribution: makeValidAttribution({ [field]: badVal })
        });
        assertFailClosed(res, 'INVALID_SUMMARY', `${field}=${String(badVal)}`);
      }
    }

    for (const badVar of [Number.NaN, Infinity, -Infinity, 'bad']) {
      const res = evaluateCiBudgetGate({
        cwd: tmpDir,
        isCi: false,
        attribution: makeValidAttribution({ attributionVariancePct: badVar })
      });
      assertFailClosed(res, 'INVALID_SUMMARY', `attributionVariancePct=${String(badVar)}`);
    }

    const validNegVar = evaluateCiBudgetGate({
      cwd: tmpDir,
      isCi: false,
      attribution: makeValidAttribution({ attributionVariancePct: -12.5 })
    });
    assert.equal(validNegVar.ok, true);
    assert.equal(validNegVar.verdict, 'PASS');
    assert.equal(validNegVar.exitCode, 0);
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('valid policy and summary exceeding budget in advisory mode still returns WARN and exitCode 0', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-gate-adv-'));
  try {
    clearBurnoffPolicyCache();
    const res = evaluateCiBudgetGate({
      cwd: tmpDir,
      isCi: false,
      maxPrCostUsd: 1,
      attribution: makeValidAttribution({ estimatedCostUsd: 2.5 })
    });
    assert.equal(res.ok, true);
    assert.equal(res.verdict, 'WARN');
    assert.equal(res.exitCode, 0);
    assert.ok(res.violations.some((v) => v.ruleId === 'MAX_PR_COST_USD'));
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
