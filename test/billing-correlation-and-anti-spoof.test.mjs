import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PR_SUMMARY_FORMAT, buildPrCostAttribution, writePrSummary } from '../src/ci/pr-cost.mjs';
import { evaluateCiBudgetGate } from '../src/ci/ci-gate.mjs';
import { buildTeamDigest, formatTeamDigest } from '../src/ci/team-digest.mjs';
import { signProviderUsageDocument } from '../packages/burnoff-usage-fetch/src/fetch-usage.mjs';

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function initGitRepoWithBranchCommit(dir) {
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'dev@example.com']);
  git(dir, ['config', 'user.name', 'Dev']);
  git(dir, ['checkout', '-b', 'main']);
  fs.writeFileSync(path.join(dir, 'app.mjs'), 'export const a = 1;\n', 'utf8');
  git(dir, ['add', 'app.mjs']);
  git(dir, ['commit', '-m', 'init']);
  git(dir, ['checkout', '-b', 'feat/test-billing']);
  fs.writeFileSync(path.join(dir, 'app.mjs'), 'export const a = 2;\n', 'utf8');
  git(dir, ['add', 'app.mjs']);
  git(dir, ['commit', '-m', 'feat: update app']);
}

test('Phase 7 anti-spoof: rejects git-tracked provider-usage.json committed inside PR branch (full + summary paths)', () => {
  const tmp = makeTmp('burnoff-p7-spoof-');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });

  try {
    initGitRepoWithBranchCommit(repo);
    const trackedUsage = path.join(repo, '.burnoff-ci', 'provider-usage.json');
    fs.mkdirSync(path.dirname(trackedUsage), { recursive: true });
    fs.writeFileSync(
      trackedUsage,
      JSON.stringify({
        format: 'burnoff-provider-usage/v1',
        source: 'provider-reported',
        provider: 'anthropic-admin-api',
        totalCostUsd: 0.01
      }),
      'utf8'
    );
    git(repo, ['add', '.burnoff-ci/provider-usage.json']);
    git(repo, ['commit', '-m', 'spoof: commit tiny provider-usage.json']);

    // 1. Direct attribution path rejects git-tracked provider-usage.json
    const report = buildPrCostAttribution({
      cwd: repo,
      readSessions: false,
      readLedger: false,
      providerUsagePath: trackedUsage,
      steps: [
        {
          sessionId: 's1',
          model: 'claude-sonnet-5-5',
          timestampMs: Date.now(),
          inputTokens: 10000,
          cacheReadTokens: 0,
          outputTokens: 1000
        }
      ]
    });
    assert.equal(report.ok, true);
    assert.equal(report.source, 'self-reported');
    assert.equal(report.providerUsageApplied, false);
    assert.equal(report.providerUsageUntrustedReason, 'committed_in_repo');
    assert.equal(report.summary.reconciledCostUsd, null);
    assert.ok(report.notices.some((n) => n.code === 'PROVIDER_USAGE_COMMITTED_IN_REPO'));

    // ci-gate advisory -> WARN; strict -> FAIL with PROVIDER_USAGE_SPOOF_RISK
    const advGate = evaluateCiBudgetGate({ cwd: repo, attribution: report });
    assert.equal(advGate.verdict, 'WARN');
    assert.equal(advGate.exitCode, 0);

    const strictGate = evaluateCiBudgetGate({ cwd: repo, strict: true, attribution: report });
    assert.equal(strictGate.verdict, 'FAIL');
    assert.equal(strictGate.exitCode, 1);
    assert.ok(strictGate.violations.some((v) => v.ruleId === 'PROVIDER_USAGE_SPOOF_RISK'));

    // 2. Hydrated pr-summary path also rejects git-tracked provider-usage.json
    const summarySrc = buildPrCostAttribution({
      cwd: repo,
      readSessions: false,
      readLedger: false,
      steps: [
        {
          sessionId: 's1',
          model: 'claude-sonnet-5-5',
          timestampMs: Date.now(),
          inputTokens: 10000,
          cacheReadTokens: 0,
          outputTokens: 1000
        }
      ]
    });
    assert.equal(summarySrc.format, 'burnoff-pr-attribution/v1');
    assert.equal(PR_SUMMARY_FORMAT, 'burnoff-pr-summary/v3');
    const written = writePrSummary(summarySrc, { cwd: repo });
    assert.equal(written.ok, true);

    const hydrated = buildPrCostAttribution({
      cwd: repo,
      summaryPath: written.path,
      providerUsagePath: trackedUsage
    });
    assert.equal(hydrated.source, 'self-reported');
    assert.equal(hydrated.providerUsageApplied, false);
    assert.equal(hydrated.providerUsageUntrustedReason, 'committed_in_repo');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase 7 server-side HMAC: external RUNNER_TEMP provider-usage verifies HMAC and fails closed on tampering', () => {
  const tmp = makeTmp('burnoff-p7-hmac-');
  const repo = path.join(tmp, 'repo');
  const runnerTemp = path.join(tmp, 'runner-temp');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(runnerTemp, { recursive: true });

  const prevHmac = process.env.BURNOFF_BILLING_HMAC_KEY;
  try {
    initGitRepoWithBranchCommit(repo);
    const hmacKey = 'ephemeral-ci-run-hmac-secret-123';
    process.env.BURNOFF_BILLING_HMAC_KEY = hmacKey;

    const externalUsage = path.join(runnerTemp, 'burnoff-provider-usage.json');
    const signed = signProviderUsageDocument(
      {
        format: 'burnoff-provider-usage/v1',
        source: 'provider-reported',
        provider: 'openai-costs-api',
        totalCostUsd: 18.5,
        perUserDailyUsd: 9.25,
        teamWeeklyUsd: 40.0
      },
      hmacKey
    );
    fs.writeFileSync(externalUsage, JSON.stringify(signed, null, 2), 'utf8');

    const okReport = buildPrCostAttribution({
      cwd: repo,
      readSessions: false,
      readLedger: false,
      providerUsagePath: externalUsage,
      steps: [
        {
          sessionId: 's1',
          model: 'claude-sonnet-5-5',
          timestampMs: Date.now(),
          inputTokens: 10000,
          cacheReadTokens: 0,
          outputTokens: 1000
        }
      ]
    });
    assert.equal(okReport.ok, true);
    assert.equal(okReport.source, 'provider-reported');
    assert.equal(okReport.summary.reconciledCostUsd, 18.5);

    // Tamper payload
    const tampered = { ...signed, totalCostUsd: 0.05 };
    fs.writeFileSync(externalUsage, JSON.stringify(tampered, null, 2), 'utf8');

    const tamperedReport = buildPrCostAttribution({
      cwd: repo,
      readSessions: false,
      readLedger: false,
      providerUsagePath: externalUsage
    });
    assert.equal(tamperedReport.ok, false);
    assert.match(tamperedReport.error, /HMAC signature missing or invalid/i);
  } finally {
    if (prevHmac === undefined) delete process.env.BURNOFF_BILLING_HMAC_KEY;
    else process.env.BURNOFF_BILLING_HMAC_KEY = prevHmac;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase 7 workflow & team-digest: PR workflow fetches server-side into RUNNER_TEMP and team-digest preserves 5-line contract', () => {
  const wfRaw = fs.readFileSync(path.join(process.cwd(), '.github', 'workflows', 'burnoff-pr-gate.yml'), 'utf8');
  assert.match(wfRaw, /id:\s*billing/);
  assert.match(wfRaw, /if:\s*github\.event\.pull_request\.head\.repo\.fork == false/);
  assert.match(wfRaw, /RUNNER_TEMP\/burnoff-provider-usage\.json/);
  assert.match(wfRaw, /BURNOFF_BILLING_HMAC_KEY/);
  assert.doesNotMatch(wfRaw, /if \[ -s \.burnoff-ci\/provider-usage\.json \]/);
  assert.match(wfRaw, /steps\.billing\.outputs\.provider_usage_path/);

  const digest = buildTeamDigest({
    sessions: [
      { sessionId: 's1', estimatedCostUsd: 2.5, totalTokens: 10000, inputTokens: 2000, cacheReadTokens: 8000 }
    ],
    ledgerSummary: { burnoffAvoidedWriteUSD: 1.25, burnoffAvoidedWriteTokens: 5000, entryCount: 3 },
    providerUsage: { provider: 'aws-bedrock-ce', totalCostUsd: 10.5 }
  });
  assert.equal(digest.summary.providerVerifiedUsd, 10.5);
  assert.equal(digest.summary.providerSource, 'aws-bedrock-ce');
  const formattedLines = formatTeamDigest(digest).trimEnd().split('\n');
  assert.equal(formattedLines.length, 5);
});
