import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attributeUncachedTokens } from '../src/config/uncached-attribution.mjs';
import { buildPrCostAttribution, formatPrAttributionMarkdown } from '../src/ci/pr-cost.mjs';
import { evaluateCiBudgetGate, formatCiGateMarkdown } from '../src/ci/ci-gate.mjs';
import { clearBurnoffPolicyCache } from '../src/config/policy.mjs';

function makeCommit(tsIso) {
  return {
    sha: 'abcdef1234567890',
    shortSha: 'abcdef1',
    timestampIso: tsIso,
    timestampMs: Date.parse(tsIso),
    author: 'Dev',
    subject: 'feat: cache attribution check',
    files: [{ filePath: 'src/app.mjs', additions: 25, deletions: 5 }]
  };
}

test('P1 Q1: pure Claude Code PR session keeps gross === actionable (excludedUpstreamTokens === 0)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-p1-claude-'));
  try {
    const t0 = Date.parse('2026-11-27T12:00:00Z');
    const report = buildPrCostAttribution({
      cwd: tmpDir,
      readSessions: false,
      readLedger: false,
      commits: [makeCommit('2026-11-27T12:15:00Z')],
      steps: [
        {
          sessionId: 'claude-1',
          stepIndex: 0,
          model: 'claude-sonnet-5-5',
          timestampMs: t0,
          freshInputTokens: 20_000,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 500,
          filePath: 'src/app.mjs'
        },
        {
          sessionId: 'claude-1',
          stepIndex: 1,
          model: 'claude-sonnet-5-5',
          timestampMs: t0 + 400_000, // >5m idle TTL miss (developer-actionable)
          freshInputTokens: 22_000,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 500,
          filePath: 'src/app.mjs'
        }
      ]
    });

    assert.equal(report.ok, true);
    assert.equal(report.summary.excludedUpstreamTokens, 0);
    assert.equal(report.summary.grossWasteTokens, 22_000);
    assert.equal(report.summary.actionableWasteTokens, 22_000);
    assert.equal(report.summary.grossWasteTokens, report.summary.actionableWasteTokens);
    assert.equal(report.summary.grossWasteRatioPct, report.summary.actionableWasteRatioPct);
    assert.equal(report.summary.wasteRatioBasis, 'actionable');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1 Q1: Claude 5.5 #99624 excluded from actionable waste in pr-cost and exempted under CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1', () => {
  const t0 = 1_795_800_000;
  const calls = [
    {
      conv: 'c55-beta',
      idx: 0,
      model: 'claude-sonnet-5-5',
      freshInputTokens: 50,
      cacheCreationEphemeral1hInputTokens: 45_000,
      cacheCreationTokens: 45_000,
      cacheReadTokens: 0,
      start: t0
    },
    {
      conv: 'c55-beta',
      idx: 1,
      model: 'claude-sonnet-5-5',
      freshInputTokens: 50,
      cacheCreationEphemeral5mInputTokens: 25_000,
      cacheCreationTokens: 25_000,
      cacheReadTokens: 0,
      hadCompactionBefore: true,
      start: t0 + 45
    }
  ];

  const defaultAttr = attributeUncachedTokens(calls, { claudeCodeVersion: '2.1.325' });
  assert.equal(defaultAttr.providerQuirks.claude55_compact_cache_miss.calls, 1);

  const exemptedAttr = attributeUncachedTokens(calls, {
    claudeCodeVersion: '2.1.325',
    env: { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1' }
  });
  assert.equal(exemptedAttr.providerQuirks.claude55_compact_cache_miss.calls, 0);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-p1-c55-'));
  try {
    const prReport = buildPrCostAttribution({
      cwd: tmpDir,
      readSessions: false,
      readLedger: false,
      claudeCodeVersion: '2.1.325',
      commits: [makeCommit('2026-11-27T12:15:00Z')],
      steps: [
        {
          sessionId: 'c55-pr',
          stepIndex: 0,
          model: 'claude-sonnet-5-5',
          timestampMs: Date.parse('2026-11-27T12:00:00Z'),
          freshInputTokens: 50,
          cacheCreationEphemeral1hInputTokens: 45_000,
          cacheCreationTokens: 45_000,
          cacheReadTokens: 0,
          outputTokens: 100
        },
        {
          sessionId: 'c55-pr',
          stepIndex: 1,
          model: 'claude-sonnet-5-5',
          timestampMs: Date.parse('2026-11-27T12:00:45Z'),
          hadCompactionBefore: true,
          freshInputTokens: 50,
          cacheCreationEphemeral5mInputTokens: 25_000,
          cacheCreationTokens: 25_000,
          cacheReadTokens: 0,
          outputTokens: 100
        }
      ]
    });

    assert.equal(prReport.summary.actionableWasteTokens, 0);
    assert.equal(prReport.summary.grossWasteTokens, 0);
    assert.equal(prReport.summary.excludedUpstreamTokens, 0);
    assert.equal(prReport.uncachedAttribution.providerQuirks.claude55_compact_cache_miss.calls, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1 Q1: Gemini 4 >50% upstream exclusion emits HIGH_UPSTREAM_EXCLUSION_SHARE, side-by-side Markdown, and honors wasteRatioBasis', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-p1-g4-'));
  try {
    clearBurnoffPolicyCache();
    const t0 = Date.parse('2026-11-27T12:00:00Z');
    const steps = [
      {
        sessionId: 'g4-pr',
        stepIndex: 0,
        model: 'gemini-4-neon',
        label: 'Gemini 4 Neon (High)',
        timestampMs: t0,
        freshInputTokens: 20_000,
        cacheReadTokens: 0,
        outputTokens: 200
      },
      // 1,500 <= 2,050 append floor (informational incremental tail, never waste)
      {
        sessionId: 'g4-pr',
        stepIndex: 1,
        model: 'gemini-4-neon',
        label: 'Gemini 4 Neon (High)',
        timestampMs: t0 + 10_000,
        freshInputTokens: 1_500,
        cacheReadTokens: 20_000,
        outputTokens: 200
      },
      // 25s Neon short-gap cliff (attributed to upstream)
      {
        sessionId: 'g4-pr',
        stepIndex: 2,
        model: 'gemini-4-neon',
        label: 'Gemini 4 Neon (High)',
        timestampMs: t0 + 35_000,
        freshInputTokens: 60_000,
        cacheReadTokens: 0,
        outputTokens: 200
      },
      // 18,753 shard cut (attributed to upstream)
      {
        sessionId: 'g4-pr',
        stepIndex: 3,
        model: 'gemini-4-neon',
        label: 'Gemini 4 Neon (High)',
        timestampMs: t0 + 125_000,
        freshInputTokens: 42_000,
        cacheReadTokens: 18_753,
        outputTokens: 200
      },
      // Actionable 10m idle TTL miss (61,000 uncached)
      {
        sessionId: 'g4-pr',
        stepIndex: 4,
        model: 'gemini-4-neon',
        label: 'Gemini 4 Neon (High)',
        timestampMs: t0 + 725_000,
        freshInputTokens: 61_000,
        cacheReadTokens: 0,
        outputTokens: 200
      }
    ];

    const prDefault = buildPrCostAttribution({
      cwd: tmpDir,
      readSessions: false,
      readLedger: false,
      commits: [makeCommit('2026-11-27T12:15:00Z')],
      steps
    });
    assert.equal(prDefault.summary.excludeUpstreamBugHeuristics, false);
    assert.equal(prDefault.summary.detectedUpstreamTokens, 102_000);
    assert.equal(prDefault.summary.excludedUpstreamTokens, 0);
    assert.equal(prDefault.summary.actionableWasteTokens, 163_000);
    assert.equal(prDefault.summary.grossWasteTokens, 163_000);
    assert.equal(
      prDefault.notices.some((n) => n.code === 'HIGH_UPSTREAM_EXCLUSION_SHARE'),
      false
    );

    const prActionable = buildPrCostAttribution({
      cwd: tmpDir,
      readSessions: false,
      readLedger: false,
      excludeUpstreamBugHeuristics: true,
      commits: [makeCommit('2026-11-27T12:15:00Z')],
      steps
    });

    assert.equal(prActionable.summary.wasteRatioBasis, 'actionable');
    assert.equal(prActionable.summary.excludeUpstreamBugHeuristics, true);
    assert.equal(prActionable.summary.appendFloorTokens, 1_500);
    assert.equal(prActionable.summary.upstreamEvictionTokens, 102_000);
    assert.equal(prActionable.summary.excludedUpstreamTokens, 102_000);
    assert.equal(prActionable.summary.actionableWasteTokens, 61_000);
    assert.equal(prActionable.summary.grossWasteTokens, 163_000);
    assert.equal(prActionable.uncachedAttribution.wasteSummary.attributionStatus, 'attributed_to_upstream');
    assert.equal(
      prActionable.notices.some((n) => n.code === 'HIGH_UPSTREAM_EXCLUSION_SHARE'),
      true
    );

    const prMd = formatPrAttributionMarkdown(prActionable);
    assert.match(prMd, /Attributed to Upstream/);
    assert.match(prMd, /append_floor: 1\.5k/);
    assert.match(prMd, /neon_carbon_short_cliff: 1/);
    assert.match(prMd, /prefix_shard_cut: 1/);
    assert.match(prMd, /HIGH_UPSTREAM_EXCLUSION_SHARE/);
    assert.equal(/\bverified\b/i.test(prMd), false);

    fs.writeFileSync(
      path.join(tmpDir, '.burnoff.yaml'),
      [
        'ciBudgetGate:',
        '  maxPrCostUsd: 50',
        '  minCacheHitPct: 0',
        '  maxWasteRatioPct: 35',
        '  wasteRatioBasis: actionable',
        '  excludeUpstreamBugHeuristics: true',
        '  mode: enforce'
      ].join('\n'),
      'utf8'
    );
    clearBurnoffPolicyCache();
    const gateActionable = evaluateCiBudgetGate({ cwd: tmpDir, attribution: prActionable });
    assert.equal(gateActionable.verdict, 'PASS');
    assert.equal(gateActionable.metrics.wasteRatioBasis, 'actionable');
    assert.equal(gateActionable.metrics.actionableWasteRatioPct, 27);
    assert.equal(gateActionable.metrics.grossWasteRatioPct, 73);
    assert.equal(
      gateActionable.notices.some((n) => n.code === 'HIGH_UPSTREAM_EXCLUSION_SHARE'),
      true
    );

    const gateMd = formatCiGateMarkdown(gateActionable);
    assert.match(gateMd, /Waste Attribution Breakdown/);
    assert.match(gateMd, /Excluded \(Attributed to Upstream\)/);
    assert.match(gateMd, /append_floor: 1,500/);

    // Switching .burnoff.yaml to wasteRatioBasis: gross fails the same 35% threshold (73% > 35%)
    fs.writeFileSync(
      path.join(tmpDir, '.burnoff.yaml'),
      [
        'ciBudgetGate:',
        '  maxPrCostUsd: 50',
        '  minCacheHitPct: 0',
        '  maxWasteRatioPct: 35',
        '  wasteRatioBasis: gross',
        '  excludeUpstreamBugHeuristics: true',
        '  mode: enforce'
      ].join('\n'),
      'utf8'
    );
    clearBurnoffPolicyCache();
    const gateGross = evaluateCiBudgetGate({
      cwd: tmpDir,
      readSessions: false,
      readLedger: false,
      commits: [makeCommit('2026-11-27T12:15:00Z')],
      steps
    });
    assert.equal(gateGross.verdict, 'FAIL');
    assert.equal(gateGross.metrics.wasteRatioBasis, 'gross');
    assert.equal(gateGross.metrics.wasteRatioPct, 73);
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
