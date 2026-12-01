import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PR_SUMMARY_FORMAT,
  DEFAULT_PR_SUMMARY_REL_PATH,
  buildPrSummary,
  writePrSummary,
  readPrSummary,
  computePrSummaryDigest
} from '../src/ci/pr-summary.mjs';
import { buildPrCostAttribution, formatPrAttributionMarkdown } from '../src/ci/pr-cost.mjs';
import { evaluateCiBudgetGate } from '../src/ci/ci-gate.mjs';
import { runCli } from '../bin/burnoff.mjs';

function makeCaptureStream() {
  let buf = '';
  return {
    stream: {
      write(chunk) {
        buf += String(chunk);
        return true;
      }
    },
    read: () => buf
  };
}

function initTempGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync(
    'git',
    ['-c', 'user.name=Burnoff Test', '-c', 'user.email=test@burnoff.local', 'commit', '-m', 'chore: init'],
    { cwd: repoDir, stdio: 'ignore' }
  );
  execFileSync('git', ['checkout', '-b', 'feat/pr-summary'], { cwd: repoDir, stdio: 'ignore' });
}

test('buildPrSummary strips secrets, author PII, OS home paths, local settings, and raw attribution payloads', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-summary-scrub-'));
  try {
    const fakeAnthropicKey = ['sk-ant', 'api03', 'AbCdEf1234567890GhIjKl'].join('-');
    const fakeGithubPat = ['ghp', '1234567890abcdefghijklmnop'].join('_');
    const fakeEnvSecret = ['MY_SERVICE_API_KEY', 'real_secret_token_987654'].join('=');
    const alicePath = 'C:/Users/alice/repo/src/app.mjs';

    const report = buildPrCostAttribution({
      cwd: tmpDir,
      base: 'main',
      head: 'HEAD',
      readSessions: false,
      readLedger: false,
      commits: [
        {
          sha: 'abcdef1234567890abcdef1234567890abcdef12',
          shortSha: 'abcdef1',
          timestampIso: '2026-11-28T12:00:00Z',
          timestampMs: Date.parse('2026-11-28T12:00:00Z'),
          author: 'Alice SecretAuthor <alice@example.com>',
          subject: `fix: token ${fakeAnthropicKey} & ${fakeGithubPat} ${fakeEnvSecret} in ${alicePath}`,
          files: [
            { filePath: '.claude/settings.local.json', additions: 10, deletions: 0 },
            { filePath: alicePath, additions: 40, deletions: 5 }
          ]
        }
      ],
      steps: [
        {
          timestampMs: Date.parse('2026-11-28T11:58:00Z'),
          model: 'claude-sonnet-5-5',
          inputTokens: 1000,
          cacheReadTokens: 15_000,
          outputTokens: 300,
          filePath: 'src/app.mjs'
        }
      ]
    });

    report.notices = [
      {
        code: 'TEST_NOTICE',
        sessionId: 'secret-session-uuid-123',
        message: `Checked ${os.homedir()}\\secret.txt with ${fakeAnthropicKey}`
      }
    ];

    const summary = buildPrSummary(report, { cwd: tmpDir });
    const raw = JSON.stringify(summary);

    assert.equal(summary.format, PR_SUMMARY_FORMAT);
    assert.equal(summary.source, 'self-reported');
    assert.equal(summary.privacy.zeroSecrets, true);
    assert.equal(summary.privacy.promptsIncluded, false);
    assert.equal(summary.privacy.localPathsStripped, true);
    assert.ok(summary.privacy.redactedCount >= 3);
    assert.match(summary.checksum.digest, /^[0-9a-f]{64}$/);
    assert.equal(computePrSummaryDigest(summary), summary.checksum.digest);
    assert.equal('integrity' in summary, false);

    assert.equal(raw.includes(fakeAnthropicKey), false);
    assert.equal(raw.includes(fakeGithubPat), false);
    assert.equal(raw.includes('real_secret_token_987654'), false);
    assert.equal(raw.includes('SecretAuthor'), false);
    assert.equal(raw.includes('secret-session-uuid-123'), false);
    assert.equal(raw.includes('settings.local.json'), false);
    assert.equal(/Users\/alice/i.test(raw), false);
    assert.equal('uncachedAttribution' in summary, false);
    assert.equal('author' in summary.commits[0], false);
    assert.equal('sessionId' in summary.notices[0], false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('producer -> ephemeral CI runner round-trip: pr-cost --write-summary hydrates pr-cost and passes strict ci-gate', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-summary-e2e-'));
  const repoDir = path.join(tmpDir, 'repo');
  const homeA = path.join(tmpDir, 'home-dev');
  const emptyHomeB = path.join(tmpDir, 'home-ci-ephemeral');
  const prevCi = process.env.CI;
  const prevGhActions = process.env.GITHUB_ACTIONS;

  try {
    initTempGitRepo(repoDir);
    fs.mkdirSync(emptyHomeB, { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src.mjs'), 'export const answer = 42;\n', 'utf8');
    execFileSync('git', ['add', 'src.mjs'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync(
      'git',
      ['-c', 'user.name=Burnoff Test', '-c', 'user.email=test@burnoff.local', 'commit', '-m', 'feat: add src'],
      { cwd: repoDir, stdio: 'ignore' }
    );
    const commitIso = execFileSync('git', ['log', '-1', '--format=%aI'], { cwd: repoDir, encoding: 'utf8' }).trim();
    const stepTsIso = new Date(Date.parse(commitIso) - 30_000).toISOString();

    const projDir = path.join(homeA, '.claude', 'projects', 'demo');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, 'sess-pr.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          cwd: repoDir,
          timestamp: stepTsIso,
          message: { role: 'user', content: 'Implement answer in src.mjs' }
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          parentUuid: 'u1',
          cwd: repoDir,
          timestamp: stepTsIso,
          message: {
            id: 'msg-1',
            role: 'assistant',
            model: 'claude-sonnet-5-5',
            content: [{ type: 'text', text: 'Updated src.mjs' }],
            usage: {
              input_tokens: 1_500,
              cache_read_input_tokens: 24_000,
              output_tokens: 450
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    );

    const writeOut = makeCaptureStream();
    const writeErr = makeCaptureStream();
    const writeCode = await runCli(
      ['pr-cost', '--write-summary', '--cwd', repoDir, '--home', homeA, '--base', 'main', '--json'],
      { stdout: writeOut.stream, stderr: writeErr.stream }
    );
    assert.equal(writeCode, 0, writeErr.read());

    const writePayload = JSON.parse(writeOut.read());
    assert.equal(writePayload.summaryWritten.format, PR_SUMMARY_FORMAT);
    assert.equal(writePayload.summaryWritten.path, DEFAULT_PR_SUMMARY_REL_PATH);
    assert.equal(fs.existsSync(path.join(repoDir, DEFAULT_PR_SUMMARY_REL_PATH)), true);

    process.env.CI = 'true';
    delete process.env.GITHUB_ACTIONS;

    const ciOut = makeCaptureStream();
    const ciErr = makeCaptureStream();
    const ciCode = await runCli(['pr-cost', '--cwd', repoDir, '--home', emptyHomeB, '--base', 'main', '--json'], {
      stdout: ciOut.stream,
      stderr: ciErr.stream
    });
    assert.equal(ciCode, 0, ciErr.read());

    const hydrated = JSON.parse(ciOut.read());
    assert.equal(hydrated.source, 'self-reported');
    assert.equal(hydrated.hydratedFrom, 'pr-summary');
    assert.equal(hydrated.staleSummary, false);
    assert.equal(hydrated.summary.totalTokens, writePayload.summary.totalTokens);
    assert.equal(hydrated.summary.estimatedCostUsd, writePayload.summary.estimatedCostUsd);
    assert.equal(hydrated.summary.cacheHitPct, writePayload.summary.cacheHitPct);
    assert.equal(hydrated.summary.estimatedQuotaUnits, writePayload.summary.estimatedQuotaUnits);

    const md = formatPrAttributionMarkdown(hydrated);
    assert.match(md, /\*\*Source\*\*/);
    assert.match(md, /self-reported/);
    assert.match(md, /pr-summary/);

    const gateRes = evaluateCiBudgetGate({
      cwd: repoDir,
      homeDir: emptyHomeB,
      base: 'main',
      isCi: true,
      strict: true
    });
    assert.equal(gateRes.verdict, 'PASS');
    assert.equal(gateRes.exitCode, 0);
    assert.equal(gateRes.source, 'self-reported');
    assert.ok(
      gateRes.notices.some((n) => n.code === 'SELF_REPORTED_ADVISORY_IN_EFFECT'),
      'Expected SELF_REPORTED_ADVISORY_IN_EFFECT notice when --strict runs on self-reported summary'
    );
    assert.equal(
      gateRes.notices.some((n) => n.code === 'MISSING_TRANSCRIPTS'),
      false
    );
  } finally {
    if (prevCi !== undefined) process.env.CI = prevCi;
    else delete process.env.CI;
    if (prevGhActions !== undefined) process.env.GITHUB_ACTIONS = prevGhActions;
    else delete process.env.GITHUB_ACTIONS;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ci-gate --summary and --input pr-summary.json validate integrity and honor wasteRatioBasis gross override', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-summary-gate-'));
  try {
    initTempGitRepo(tmpDir);
    const summaryPath = path.join(tmpDir, '.burnoff-ci', 'pr-summary.json');
    const report = {
      ok: true,
      base: 'main',
      head: 'HEAD',
      summary: {
        sessionCount: 1,
        totalCommits: 1,
        totalFilesChanged: 1,
        totalAdditions: 10,
        totalDeletions: 2,
        totalLoc: 12,
        totalInputTokens: 2_000,
        totalCacheWriteTokens: 0,
        totalCacheReadTokens: 18_000,
        totalOutputTokens: 500,
        totalTokens: 20_500,
        cacheHitPct: 90,
        estimatedCostUsd: 0.08,
        reconciledCostUsd: null,
        attributionVariancePct: null,
        estimatedSavedUsd: 0.02,
        estimatedQuotaUnits: 0.08,
        quotaUnitLabel: 'Q-units',
        quotaWeightsDisclosure: 'est.; weights: baseline 1.0x',
        wasteRatioBasis: 'actionable',
        grossWasteTokens: 10_000,
        grossWasteRatioPct: 49,
        excludedUpstreamTokens: 8_000,
        excludedUpstreamSharePct: 80,
        appendFloorTokens: 2_000,
        upstreamEvictionTokens: 6_000,
        evictionByPattern: { neon_carbon_short_cliff: 1 },
        actionableWasteTokens: 2_000,
        actionableWasteRatioPct: 10,
        estimatedWasteTokens: 2_000,
        wasteRatioPct: 10,
        ring0Violations: 0,
        usdPer100Loc: 0.6667
      },
      notices: [],
      commits: [],
      topCostFiles: []
    };

    const written = writePrSummary(report, { cwd: tmpDir });
    assert.equal(written.ok, true);

    const outSummary = makeCaptureStream();
    const errSummary = makeCaptureStream();
    const codeActionable = await runCli(['ci-gate', '--summary', summaryPath, '--cwd', tmpDir, '--strict', '--json'], {
      stdout: outSummary.stream,
      stderr: errSummary.stream
    });
    assert.equal(codeActionable, 0, errSummary.read());
    const actionableGate = JSON.parse(outSummary.read());
    assert.equal(actionableGate.verdict, 'PASS');
    assert.equal(actionableGate.metrics.wasteRatioPct, 10);

    const outGross = makeCaptureStream();
    const errGross = makeCaptureStream();
    const codeGross = await runCli(
      ['ci-gate', '--input', summaryPath, '--waste-basis', 'gross', '--cwd', tmpDir, '--strict', '--json'],
      { stdout: outGross.stream, stderr: errGross.stream }
    );
    assert.equal(codeGross, 1);
    const grossGate = JSON.parse(outGross.read());
    assert.equal(grossGate.verdict, 'FAIL');
    assert.equal(grossGate.metrics.wasteRatioBasis, 'gross');
    assert.equal(grossGate.metrics.wasteRatioPct, 49);
    assert.ok(grossGate.violations.some((v) => v.ruleId === 'MAX_WASTE_RATIO_PCT'));

    // Fail-closed tamper detection
    const tampered = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
    tampered.summary.estimatedCostUsd = 0.0001;
    fs.writeFileSync(summaryPath, JSON.stringify(tampered, null, 2), 'utf8');

    const badRead = readPrSummary(summaryPath, { cwd: tmpDir });
    assert.equal(badRead.ok, false);
    assert.equal(badRead.code, 'SUMMARY_INTEGRITY_MISMATCH');

    const badAttr = buildPrCostAttribution({ cwd: tmpDir, summaryPath, readSessions: false, readLedger: false });
    assert.equal(badAttr.ok, false);
    assert.equal(badAttr.code, 'SUMMARY_INTEGRITY_MISMATCH');

    const badGate = evaluateCiBudgetGate({ cwd: tmpDir, summaryPath, strict: true });
    assert.equal(badGate.ok, false);
    assert.equal(badGate.verdict, 'ERROR');
    assert.equal(badGate.exitCode, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('stale summary emits STALE_PR_SUMMARY notice and supports custom --write-summary path + --provider-usage', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-summary-stale-'));
  const repoDir = path.join(tmpDir, 'repo');
  const emptyHome = path.join(tmpDir, 'empty-home');
  try {
    initTempGitRepo(repoDir);
    fs.mkdirSync(emptyHome, { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'a.mjs'), 'export const a = 1;\n', 'utf8');
    execFileSync('git', ['add', 'a.mjs'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync(
      'git',
      ['-c', 'user.name=Burnoff Test', '-c', 'user.email=test@burnoff.local', 'commit', '-m', 'feat: commit one'],
      { cwd: repoDir, stdio: 'ignore' }
    );
    const exportSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    const customRel = path.join('.burnoff-ci', 'custom-summary.json');
    const initialReport = buildPrCostAttribution({
      cwd: repoDir,
      base: 'main',
      head: 'HEAD',
      readSessions: false,
      readLedger: false,
      steps: [
        {
          timestampMs: Date.now(),
          model: 'claude-sonnet-5-5',
          inputTokens: 800,
          cacheReadTokens: 8_000,
          outputTokens: 200,
          filePath: 'a.mjs'
        }
      ]
    });
    const written = writePrSummary(initialReport, { cwd: repoDir, outPath: customRel });
    assert.equal(written.ok, true);
    assert.equal(fs.existsSync(path.join(repoDir, customRel)), true);

    // Advance HEAD after export
    fs.writeFileSync(path.join(repoDir, 'b.mjs'), 'export const b = 2;\n', 'utf8');
    execFileSync('git', ['add', 'b.mjs'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync(
      'git',
      ['-c', 'user.name=Burnoff Test', '-c', 'user.email=test@burnoff.local', 'commit', '-m', 'feat: commit two'],
      { cwd: repoDir, stdio: 'ignore' }
    );
    const currentSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    const usagePath = path.join(tmpDir, 'provider-usage.json');
    fs.writeFileSync(usagePath, JSON.stringify({ totalCostUsd: 1.25 }), 'utf8');

    const hydrated = buildPrCostAttribution({
      cwd: repoDir,
      homeDir: emptyHome,
      base: 'main',
      head: 'HEAD',
      summaryPath: customRel,
      providerUsagePath: usagePath
    });
    assert.equal(hydrated.ok, true);
    assert.equal(hydrated.source, 'provider-reported');
    assert.equal(hydrated.hydratedFrom, 'pr-summary');
    assert.equal(hydrated.staleSummary, true);
    assert.equal(hydrated.summary.reconciledCostUsd, 1.25);

    const staleNotice = hydrated.notices.find((n) => n.code === 'STALE_PR_SUMMARY');
    assert.ok(staleNotice, 'Expected STALE_PR_SUMMARY notice');
    assert.ok(staleNotice.message.includes(exportSha.slice(0, 7)));
    assert.ok(staleNotice.message.includes(currentSha.slice(0, 7)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
