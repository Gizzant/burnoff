import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  RATE_CARD_VERSION,
  DEFAULT_UNMAPPED_CACHED_WEIGHT,
  resolveModelRateCard,
  valuateCall,
  valuateBatch
} from '../src/config/pricing.mjs';
import {
  resolveEffectiveRates,
  isKnownCatalogModel
} from '../src/config/loader.mjs';
import { buildPrCostAttribution } from '../src/ci/pr-cost.mjs';

test('burnoff pricing engine enforces 0.05x weights, Dec 1 / Jan 1 step-ups, and unmapped fallback', () => {
  assert.equal(DEFAULT_UNMAPPED_CACHED_WEIGHT, 0.05);

  const carbonNov = resolveEffectiveRates('gemini-4-carbon', 50_000, {
    eventTimestampUtc: '2026-11-30T23:59:59Z'
  });
  assert.equal(carbonNov.inputPer1M, 2);
  assert.equal(carbonNov.readPer1M, 0.1);
  assert.equal(carbonNov.outputPer1M, 10);

  const carbonDec = resolveEffectiveRates('gemini-4-carbon', 50_000, {
    eventTimestampUtc: '2026-12-01T00:00:00Z'
  });
  assert.equal(carbonDec.inputPer1M, 4);
  assert.equal(carbonDec.readPer1M, 0.2);
  assert.equal(carbonDec.outputPer1M, 20);

  const gpt6Sol = resolveModelRateCard({ model: 'gpt-6.1-sol', promptTokens: 300_000 });
  assert.equal(gpt6Sol.unmappedModel, false);
  assert.equal(gpt6Sol.cachedReadWeight, 0.05);
  assert.equal(gpt6Sol.inputPer1M, 3);
  assert.equal(gpt6Sol.write5mPer1M, 3.75);
  assert.equal(gpt6Sol.hasLongContextCliff, false);

  const opusCall = valuateCall({
    model: 'claude-opus-5-5-high',
    uncachedTokens: 100_000,
    cachedTokens: 1_000_000,
    cacheWrite5mTokens: 100_000,
    outputTokens: 10_000
  });
  // uncached: 0.40, cached: 0.20, write5m full (100k * 5 / 1M = 0.50), output: 0.20 => 1.30
  assert.ok(Math.abs(opusCall.totalEstimatedUsd - 1.30) < 1e-9);

  const unmapped = valuateCall({
    model: 'Orchestrator',
    uncachedTokens: 50_000,
    cachedTokens: 1_000_000,
    outputTokens: 1_000
  });
  assert.equal(unmapped.card.unmappedModel, true);
  assert.equal(unmapped.totalEstimatedUsd, null);
  assert.equal(unmapped.uncachedEquivalentInputUnits, 100_000);

  const batch = valuateBatch(
    [{ model: 'gemini-4-argon', timestampMs: '2026-11-27T12:00:00Z', uncached: 1_000_000, cached: 10_000_000, output: 100_000 }],
    { nowMs: Date.parse('2026-11-27T12:00:00Z'), days: 7 }
  );
  assert.equal(batch.rateCardVersion, RATE_CARD_VERSION);
  assert.equal(batch.upcomingRateChanges.length, 1);
  assert.equal(batch.upcomingRateChanges[0].modelId, 'gemini-4-argon');

  assert.equal(isKnownCatalogModel('google/gemini-2.5-pro'), false);
  assert.equal(isKnownCatalogModel('openai/gpt-5'), false);
});

test('pr-cost uses 0.05x cached fallback when unmodeled and exact pricing when model is present', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-pr-pricing-'));
  try {
    const commitBase = [
      {
        sha: 'abcdef1234567890',
        shortSha: 'abcdef1',
        timestampIso: '2026-11-27T12:00:00Z',
        timestampMs: Date.parse('2026-11-27T12:00:00Z'),
        author: 'Dev',
        subject: 'feat: test pricing',
        files: [{ filePath: 'src/a.mjs', additions: 10, deletions: 2 }]
      }
    ];

    const fallbackReport = buildPrCostAttribution({
      cwd: tmpDir,
      readSessions: false,
      readLedger: false,
      commits: commitBase,
      steps: [
        { timestampMs: Date.parse('2026-11-27T11:55:00Z'), inputTokens: 0, cacheReadTokens: 1_000_000, outputTokens: 0 }
      ]
    });
    // 1M cacheRead * 0.05 * $3.00/1M = $0.15
    assert.equal(fallbackReport.summary.estimatedCostUsd, 0.15);

    const opusReport = buildPrCostAttribution({
      cwd: tmpDir,
      readSessions: false,
      readLedger: false,
      commits: commitBase,
      steps: [
        { model: 'claude-opus-5-5', timestampMs: Date.parse('2026-11-27T11:55:00Z'), inputTokens: 1_000_000, cacheReadTokens: 1_000_000, outputTokens: 0 }
      ]
    });
    // 1M * $4.00 + 1M * $0.20 = $4.20
    assert.equal(opusReport.summary.estimatedCostUsd, 4.2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
