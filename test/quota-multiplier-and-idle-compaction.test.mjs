import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  SUBSCRIPTION_QUOTA_CONSTANTS,
  CATALOG_QUOTA_MULTIPLIERS,
  inferEffortTier,
  resolveSubscriptionQuotaWeight,
  valuateCall,
  valuateBatch
} from '../src/config/pricing.mjs';
import { auditClaudeSessions, formatAuditReport } from '../src/cli/audit.mjs';
import {
  IDLE_COMPACTION_MIN_VERSION,
  SDK_CLI_QUOTA_MULTIPLIER_HEURISTIC,
  auditIdleCompactionConfig,
  runClaudeStartupAudit,
  formatClaudeStartupAuditReport
} from '../src/cli/startup-audit.mjs';

function pearsonCorrelation(xs, ys) {
  const n = xs.length;
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  return num / Math.sqrt(denX * denY);
}

test('burnoff Rank 4: decouples quota burn weights (Argon/Carbon 3.0x, sdk-cli ~1.8x, acp custom agent 4.0x) and correlates across 12 multi-model sessions', () => {
  assert.equal(SUBSCRIPTION_QUOTA_CONSTANTS.ARGON_CARBON_PER_USD_WEIGHT, 3.0);
  assert.equal(CATALOG_QUOTA_MULTIPLIERS['gemini-4-carbon'].high, 10);
  assert.equal(inferEffortTier({ label: 'Gemini 4 Carbon (High)' }), 'high');

  const ts = Date.parse('2026-11-27T12:00:00Z');
  const cVal = valuateCall({
    model: 'gemini-4-carbon',
    timestampMs: ts,
    uncachedTokens: 500_000,
    outputTokens: 50_000
  });
  const hVal = valuateCall({ model: 'gemini-4-hydrogen', timestampMs: ts, uncachedTokens: 1_000_000, outputTokens: 0 });
  assert.ok(Math.abs(cVal.totalEstimatedUsd - hVal.totalEstimatedUsd) < 1e-9);
  assert.ok(Math.abs(cVal.normalizedQuotaBurnUnits - 3 * hVal.normalizedQuotaBurnUnits) < 1e-9);

  const sdkW = resolveSubscriptionQuotaWeight({ model: 'claude-sonnet-5-5', entrypoint: 'sdk-cli' });
  assert.equal(sdkW.isHeuristic, true);
  assert.equal(sdkW.combinedQuotaMultiplier, 1.8);

  const acpW = resolveSubscriptionQuotaWeight({
    model: 'gemini-4-hydrogen',
    acpCustomAgent: true,
    clientVersion: '1.5.17'
  });
  assert.equal(acpW.combinedQuotaMultiplier, 4.0);

  const sessions = [
    [0, 0, 2_000_000, 0.01],
    [100_000, 0, 1_800_000, -0.015],
    [250_000, 100_000, 1_300_000, 0.02],
    [400_000, 200_000, 800_000, -0.01],
    [600_000, 0, 800_000, 0.012],
    [700_000, 150_000, 300_000, -0.02],
    [0, 850_000, 300_000, 0.018],
    [950_000, 50_000, 0, -0.012],
    [50_000, 50_000, 1_800_000, 0.008],
    [500_000, 500_000, 0, -0.005],
    [200_000, 300_000, 1_000_000, 0.015],
    [800_000, 200_000, 100_000, -0.01]
  ];
  const rawUsds = [];
  const qUnits = [];
  const drops = [];
  for (const [cTok, aTok, hTok, noise] of sessions) {
    const calls = [];
    if (cTok > 0) calls.push({ model: 'gemini-4-carbon', timestampMs: ts, uncached: cTok });
    if (aTok > 0) calls.push({ model: 'gemini-4-argon', timestampMs: ts, uncached: aTok });
    if (hTok > 0) calls.push({ model: 'gemini-4-hydrogen', timestampMs: ts, uncached: hTok });
    const batch = valuateBatch(calls, { nowMs: ts, days: 7 });
    const drop = (((cTok + aTok) / 1_000_000) * 2.0 * 3.0 + (hTok / 1_000_000) * 1.0) * (1 + noise);
    rawUsds.push(batch.totalEstimatedUsd);
    qUnits.push(batch.totalNormalizedQuotaBurnUnits);
    drops.push(drop);
  }
  const rUsd = pearsonCorrelation(rawUsds, drops);
  const rQ = pearsonCorrelation(qUnits, drops);
  assert.ok(rQ > 0.99 && rQ > rUsd + 0.15);
});

test('burnoff Rank 4: audit.mjs surfaces sdk-cli ~1.8x Q-units alongside Estimated Cost with zero em dashes', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-rank4-audit-'));
  try {
    const projDir = path.join(tmpHome, '.claude', 'projects', 'demo');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, 's1.jsonl'),
      JSON.stringify({
        type: 'assistant',
        uuid: 'u1',
        parentUuid: null,
        version: '2.1.325',
        entrypoint: 'sdk-cli',
        timestamp: '2026-11-27T12:00:00Z',
        message: {
          id: 'm1',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'ok' }],
          usage: {
            input_tokens: 1_000_000,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0
          }
        }
      }) + '\n',
      'utf8'
    );

    const res = auditClaudeSessions({ homeDir: tmpHome, claudeCodeVersion: '2.1.325' });
    assert.equal(res.totals.sdkCliSessions, 1);
    assert.equal(res.totals.sdkCliHeuristicApplied, true);
    assert.ok(Math.abs(res.totals.normalizedQuotaBurnUnits - 1.8 * res.totals.estimatedCostUsd) < 0.05);

    const txt = formatAuditReport(res);
    assert.match(txt, /Quota Burn: .* Q-units \(1\.80x\)/);
    assert.match(txt, /Quota Heuristic: headless sdk-cli \(claude -p\).*~1\.8x/);
    assert.equal(txt.includes('\u2014'), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('burnoff Rank 4: idleCompaction ROI coaching gates strictly below 2.1.290, catches autoCompactEnabled: false, and prints sdk-cli heuristic', () => {
  for (const oldVer of [null, '2.1.150', '2.1.289']) {
    const clean = auditIdleCompactionConfig({
      settingsLayers: [
        { doc: { parsed: { model: 'claude-opus-5-5', autoCompactEnabled: true } }, label: '~/.claude/settings.json' }
      ],
      claudeCodeVersion: oldVer,
      maxObservedPrefixTokens: 300_000
    });
    assert.equal(clean.status, 'pass');
    assert.equal(clean.lints.length, 0);
  }

  const flagged = auditIdleCompactionConfig({
    settingsLayers: [
      { doc: { parsed: { model: 'claude-sonnet-5-5', autoCompactEnabled: true } }, label: '~/.claude/settings.json' }
    ],
    claudeCodeVersion: IDLE_COMPACTION_MIN_VERSION
  });
  assert.equal(flagged.status, 'warn');
  assert.equal(flagged.lints[0].ruleId, 'BO-CFG-10');

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-rank4-sa-'));
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-rank4-sa-cwd-'));
  try {
    fs.mkdirSync(path.join(tmpHome, '.claude', 'projects', 'demo'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.claude', 'settings.json'),
      JSON.stringify({ autoCompactEnabled: false }, null, 2),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpHome, '.claude', 'projects', 'demo', 'headless.jsonl'),
      JSON.stringify({
        type: 'assistant',
        version: '2.1.325',
        entrypoint: 'sdk-cli',
        message: { model: 'claude-sonnet-5-5', usage: { cache_read_input_tokens: 120_000 } }
      }) + '\n',
      'utf8'
    );

    const report = runClaudeStartupAudit({ homeDir: tmpHome, cwd: tmpCwd });
    assert.equal(
      report.claudeCode.checks.idleCompactionRoi.coachingMode,
      'restore_auto_compact_use_surgical_idle_disable'
    );
    assert.equal(report.claudeCode.checks.sdkCliQuotaHeuristic.detected, true);
    assert.equal(report.claudeCode.checks.sdkCliQuotaHeuristic.multiplier, SDK_CLI_QUOTA_MULTIPLIER_HEURISTIC);
    assert.ok(report.lints.some((l) => l.ruleId === 'BO-CFG-10'));

    const text = formatClaudeStartupAuditReport(report);
    assert.match(text, /autoCompactEnabled: false/);
    assert.match(text, /sdk-cli.*~1\.8x 5h quota burn/);
    assert.equal(text.includes('\u2014'), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});
