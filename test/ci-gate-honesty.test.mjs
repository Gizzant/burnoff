import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildPrCostAttribution, formatPrAttributionMarkdown } from '../src/ci/pr-cost.mjs';
import { evaluateCiBudgetGate, formatCiGateMarkdown } from '../src/ci/ci-gate.mjs';
import {
  PR_SUMMARY_FORMAT,
  PR_SUMMARY_FORMAT_V1,
  computePrSummaryDigest,
  readPrSummary,
  writePrSummary
} from '../src/ci/pr-summary.mjs';
import { clearBurnoffPolicyCache } from '../src/config/policy.mjs';

function makeCommit(iso, sha = '1111111111111111') {
  return {
    sha,
    shortSha: sha.slice(0, 7),
    timestampIso: iso,
    timestampMs: Date.parse(iso),
    author: 'Dev',
    subject: 'feat: gate honesty test',
    files: [{ filePath: 'src/app.mjs', additions: 10, deletions: 2 }]
  };
}

test('3a: unknown model reports unpricedModels + unpricedTokens, fails --strict with UNPRICED_USAGE, warns in advisory, and honors unknownModelRateUsdPer1M', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-gate-unknown-'));
  try {
    clearBurnoffPolicyCache();
    const report = buildPrCostAttribution({
      cwd: tmpDir,
      readSessions: false,
      readLedger: false,
      commits: [makeCommit('2026-11-27T12:00:00Z')],
      steps: [
        {
          sessionId: 's-unk',
          model: 'claude-future-99',
          timestampMs: Date.parse('2026-11-27T11:55:00Z'),
          inputTokens: 100_000,
          cacheReadTokens: 0,
          outputTokens: 50_000
        }
      ]
    });

    assert.equal(report.summary.estimatedCostUsd, 0);
    assert.equal(report.summary.unpricedTokens, 150_000);
    assert.ok(Array.isArray(report.summary.unpricedModels));
    assert.equal(report.summary.unpricedModels.length, 1);
    assert.equal(report.summary.unpricedModels[0].model, 'claude-future-99');
    assert.equal(report.summary.unpricedModels[0].tokens, 150_000);
    assert.equal(report.summary.unpricedModels[0].calls, 1);

    // Advisory mode: exits 0 (WARN) with UNPRICED_USAGE notice in Markdown
    const advGate = evaluateCiBudgetGate({ cwd: tmpDir, attribution: report, isCi: false });
    assert.equal(advGate.exitCode, 0);
    assert.ok(advGate.notices.some((n) => n.code === 'UNPRICED_USAGE'));
    assert.match(formatCiGateMarkdown(advGate), /UNPRICED_USAGE/);

    // Strict mode with maxPrCostUsd set: fails with UNPRICED_USAGE
    const strictGate = evaluateCiBudgetGate({ cwd: tmpDir, attribution: report, strict: true, isCi: false });
    assert.equal(strictGate.verdict, 'FAIL');
    assert.equal(strictGate.exitCode, 1);
    assert.ok(strictGate.violations.some((v) => v.ruleId === 'UNPRICED_USAGE'));

    // unknownModelRateUsdPer1M prices unknown models and downgrades UNPRICED_USAGE to a notice
    fs.writeFileSync(
      path.join(tmpDir, '.burnoff.yaml'),
      'ciBudgetGate:\n  maxPrCostUsd: 15\n  minCacheHitPct: 0\n  maxWasteRatioPct: 100\n  unknownModelRateUsdPer1M: 5.0\n  mode: enforce\n',
      'utf8'
    );
    clearBurnoffPolicyCache();
    const pricedGate = evaluateCiBudgetGate({ cwd: tmpDir, attribution: report, strict: true, isCi: false });
    assert.equal(pricedGate.verdict, 'PASS');
    assert.equal(pricedGate.exitCode, 0);
    assert.equal(
      pricedGate.violations.some((v) => v.ruleId === 'UNPRICED_USAGE'),
      false
    );
    assert.ok(pricedGate.notices.some((n) => n.code === 'UNPRICED_USAGE'));
    assert.ok(pricedGate.metrics.effectiveCostUsd > 0);
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3a: bare aliases (opus/sonnet) and missing model IDs report assumedModel in unpricedModels', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-gate-alias-'));
  try {
    const report = buildPrCostAttribution({
      cwd: tmpDir,
      readSessions: false,
      readLedger: false,
      commits: [makeCommit('2026-11-27T12:00:00Z')],
      steps: [
        {
          sessionId: 's-alias',
          model: 'opus',
          timestampMs: Date.parse('2026-11-27T11:55:00Z'),
          inputTokens: 10_000,
          cacheReadTokens: 0,
          outputTokens: 1_000
        },
        {
          sessionId: 's-missing',
          timestampMs: Date.parse('2026-11-27T11:56:00Z'),
          inputTokens: 10_000,
          cacheReadTokens: 0,
          outputTokens: 1_000
        }
      ]
    });

    const aliasEntry = report.summary.unpricedModels.find((m) => m.model === 'opus');
    const missingEntry = report.summary.unpricedModels.find((m) => m.model === '(missing)');
    assert.ok(aliasEntry, 'Bare alias opus should be reported in unpricedModels');
    assert.ok(aliasEntry.assumedModel, 'Bare alias entry must include assumedModel');
    assert.ok(missingEntry, 'Missing model ID should be reported in unpricedModels');
    assert.ok(missingEntry.assumedModel, 'Missing model entry must include assumedModel');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3b Option A: session 120 min before window is excluded and fails --strict with UNATTRIBUTED_USAGE, while merge-base and matching gitBranch are attributed', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-gate-window-'));
  const homeDir = path.join(tmpDir, 'home');
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  try {
    clearBurnoffPolicyCache();
    const commitIso = '2026-11-27T12:00:00Z';
    const earlyIso = '2026-11-27T09:50:00Z'; // 130 min early (< 30 min window)
    const report = buildPrCostAttribution({
      cwd: repoDir,
      homeDir,
      readSessions: false,
      readLedger: false,
      commits: [makeCommit(commitIso)],
      steps: [
        {
          sessionId: 'sess-early',
          model: 'claude-sonnet-5-5',
          timestampMs: Date.parse(earlyIso),
          inputTokens: 100_000,
          cacheReadTokens: 0,
          outputTokens: 10_000
        }
      ]
    });

    assert.equal(report.summary.sessionCount, 0);
    assert.equal(report.summary.matchedSessionCount, 1);
    assert.equal(report.summary.excludedTokens, 110_000);
    assert.ok(report.summary.excludedCostUsd > 0);
    assert.equal(report.summary.excludedSessions.length, 1);
    assert.equal(report.summary.excludedSessions[0].reason, 'before-window');

    const advGate = evaluateCiBudgetGate({ cwd: repoDir, attribution: report, isCi: false });
    assert.equal(advGate.exitCode, 0);
    assert.ok(advGate.notices.some((n) => n.code === 'UNATTRIBUTED_USAGE'));

    const strictGate = evaluateCiBudgetGate({ cwd: repoDir, attribution: report, strict: true, isCi: true });
    assert.equal(strictGate.verdict, 'FAIL');
    assert.equal(strictGate.exitCode, 1);
    assert.ok(strictGate.violations.some((v) => v.ruleId === 'UNATTRIBUTED_USAGE'));
    assert.ok(strictGate.violations.some((v) => v.ruleId === 'MISSING_TRANSCRIPTS'));

    // Real git repo with merge-base > 30m before PR commit + matching transcript gitBranch attributes session
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'base\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=Dev', '-c', 'user.email=dev@test.local', 'commit', '-m', 'base'], {
      cwd: repoDir,
      stdio: 'ignore',
      env: { ...process.env, GIT_AUTHOR_DATE: '2026-11-27T09:00:00Z', GIT_COMMITTER_DATE: '2026-11-27T09:00:00Z' }
    });
    execFileSync('git', ['checkout', '-b', 'feat/branch-attr'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'feat\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=Dev', '-c', 'user.email=dev@test.local', 'commit', '-m', 'feat'], {
      cwd: repoDir,
      stdio: 'ignore',
      env: { ...process.env, GIT_AUTHOR_DATE: '2026-11-27T12:00:00Z', GIT_COMMITTER_DATE: '2026-11-27T12:00:00Z' }
    });

    const branchReport = buildPrCostAttribution({
      cwd: repoDir,
      homeDir,
      base: 'main',
      head: 'HEAD',
      readSessions: false,
      readLedger: false,
      steps: [
        {
          sessionId: 'sess-on-branch',
          gitBranch: 'feat/branch-attr',
          model: 'claude-sonnet-5-5',
          timestampMs: Date.parse('2026-11-27T10:00:00Z'), // 2h before PR commit, but after merge-base!
          inputTokens: 50_000,
          cacheReadTokens: 0,
          outputTokens: 5_000,
          filePath: 'a.txt'
        },
        {
          sessionId: 'sess-other-branch',
          gitBranch: 'unrelated-branch',
          model: 'claude-sonnet-5-5',
          timestampMs: Date.parse('2026-11-27T11:55:00Z'),
          inputTokens: 40_000,
          cacheReadTokens: 0,
          outputTokens: 4_000
        }
      ]
    });

    assert.equal(branchReport.summary.sessionCount, 1);
    assert.equal(branchReport.summary.totalTokens, 55_000);
    assert.equal(branchReport.summary.excludedTokens, 44_000);
    assert.equal(branchReport.summary.excludedSessions[0].reason, 'other-branch');
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3c: invalid summary metrics fail with INVALID_SUMMARY, unknown/unparseable policy fails closed with INVALID_POLICY, and v1 summaries still load', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-gate-valid-'));
  try {
    clearBurnoffPolicyCache();

    // 1. Non-finite/negative summary values -> INVALID_SUMMARY
    for (const badVal of ['lots', -1, Number.NaN, Infinity]) {
      const res = evaluateCiBudgetGate({
        cwd: tmpDir,
        strict: true,
        isCi: false,
        attribution: {
          summary: {
            sessionCount: 1,
            totalTokens: 1000,
            totalInputTokens: 1000,
            totalCacheReadTokens: 0,
            estimatedCostUsd: badVal,
            cacheHitPct: 0,
            wasteRatioPct: 0,
            ring0Violations: 0
          }
        }
      });
      assert.equal(res.verdict, 'FAIL');
      assert.equal(res.exitCode, 1);
      assert.ok(
        res.violations.some((v) => v.ruleId === 'INVALID_SUMMARY'),
        `Expected INVALID_SUMMARY for ${badVal}`
      );
    }

    // 2. Unknown .burnoff.yaml ciBudgetGate key -> FAIL closed with INVALID_POLICY (even without --strict)
    fs.writeFileSync(
      path.join(tmpDir, '.burnoff.yaml'),
      'ciBudgetGate:\n  maxPrCostUsd: 50\n  unknownBogusKey: 123\n',
      'utf8'
    );
    clearBurnoffPolicyCache();
    const okSummary = {
      summary: {
        sessionCount: 1,
        totalTokens: 1000,
        totalInputTokens: 500,
        totalCacheReadTokens: 500,
        estimatedCostUsd: 0.5,
        cacheHitPct: 50,
        wasteRatioPct: 0,
        ring0Violations: 0
      },
      notices: []
    };
    const advisoryBadPolicy = evaluateCiBudgetGate({ cwd: tmpDir, attribution: okSummary, isCi: false });
    assert.equal(advisoryBadPolicy.exitCode, 1);
    assert.equal(advisoryBadPolicy.verdict, 'FAIL');
    assert.ok(advisoryBadPolicy.notices.some((n) => n.code === 'INVALID_POLICY'));
    assert.ok(advisoryBadPolicy.violations.some((v) => v.ruleId === 'INVALID_POLICY'));

    const strictPolicy = evaluateCiBudgetGate({ cwd: tmpDir, attribution: okSummary, strict: true, isCi: false });
    assert.equal(strictPolicy.exitCode, 1);
    assert.equal(strictPolicy.verdict, 'FAIL');
    assert.ok(strictPolicy.violations.some((v) => v.ruleId === 'INVALID_POLICY'));

    // Unparseable .burnoff.yaml -> FAIL closed with INVALID_POLICY (even without --strict)
    fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'ciBudgetGate:\n\tbadTab: 1\n', 'utf8');
    clearBurnoffPolicyCache();
    const advisoryParse = evaluateCiBudgetGate({ cwd: tmpDir, attribution: okSummary, isCi: false });
    assert.equal(advisoryParse.exitCode, 1);
    assert.equal(advisoryParse.verdict, 'FAIL');
    assert.ok(advisoryParse.violations.some((v) => v.ruleId === 'INVALID_POLICY'));
    const strictParse = evaluateCiBudgetGate({ cwd: tmpDir, attribution: okSummary, strict: true, isCi: false });
    assert.equal(strictParse.exitCode, 1);

    // 3. v1 summaries still load cleanly alongside v2 format
    fs.rmSync(path.join(tmpDir, '.burnoff.yaml'), { force: true });
    clearBurnoffPolicyCache();
    const v1Doc = {
      format: PR_SUMMARY_FORMAT_V1,
      generatedAt: '2026-11-27T12:00:00Z',
      base: 'main',
      head: 'HEAD',
      headSha: null,
      fallbackUsed: false,
      summary: {
        sessionCount: 1,
        totalTokens: 1000,
        totalInputTokens: 500,
        totalCacheReadTokens: 500,
        estimatedCostUsd: 0.25,
        cacheHitPct: 50,
        wasteRatioPct: 0,
        ring0Violations: 0
      },
      notices: [],
      commits: [],
      topCostFiles: []
    };
    v1Doc.integrity = { algorithm: 'sha256', digest: computePrSummaryDigest(v1Doc) };
    const v1Path = path.join(tmpDir, 'v1-summary.json');
    fs.writeFileSync(v1Path, JSON.stringify(v1Doc, null, 2), 'utf8');
    const loadedV1 = readPrSummary(v1Path, { cwd: tmpDir });
    assert.equal(loadedV1.ok, true);
    const gateV1 = evaluateCiBudgetGate({ cwd: tmpDir, summaryPath: v1Path, strict: true, isCi: false });
    assert.equal(gateV1.verdict, 'PASS');
    assert.equal(gateV1.exitCode, 0);

    // New summaries write v3 format with checksum & source
    assert.equal(PR_SUMMARY_FORMAT, 'burnoff-pr-summary/v3');
    const attrV3 = buildPrCostAttribution({
      cwd: tmpDir,
      readSessions: false,
      readLedger: false,
      commits: [makeCommit('2026-11-27T12:00:00Z')],
      steps: [
        {
          sessionId: 's1',
          model: 'claude-sonnet-5-5',
          timestampMs: Date.parse('2026-11-27T11:55:00Z'),
          inputTokens: 1000,
          cacheReadTokens: 1000,
          outputTokens: 100
        }
      ]
    });
    const written = writePrSummary(attrV3, { cwd: tmpDir });
    assert.equal(written.summary.format, 'burnoff-pr-summary/v3');
    assert.equal(written.summary.source, 'self-reported');
    assert.ok(written.summary.checksum?.digest);
    assert.equal('integrity' in written.summary, false);
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
