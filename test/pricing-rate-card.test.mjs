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
import { isKnownCatalogModel } from '../src/config/loader.mjs';
import { auditClaudeSessions } from '../src/cli/audit.mjs';
import { parseClaudeCodeJsonl } from '../src/storage/jsonl-parser.mjs';
import { buildPrCostAttribution } from '../src/ci/pr-cost.mjs';

test('burnoff pricing engine enforces 0.05x weights, Dec 1 / Jan 1 step-ups, flat 1M Claude rates, and unmapped fallback', () => {
  assert.equal(DEFAULT_UNMAPPED_CACHED_WEIGHT, 0.05);

  const carbonNov = resolveModelRateCard({
    model: 'gemini-4-carbon',
    promptTokens: 50_000,
    eventTimestampUtc: '2026-11-30T23:59:59Z'
  });
  assert.equal(carbonNov.inputPer1M, 2);
  assert.equal(carbonNov.cachedReadPer1M, 0.1);
  assert.equal(carbonNov.outputPer1M, 10);

  const carbonDec = resolveModelRateCard({
    model: 'gemini-4-carbon',
    promptTokens: 50_000,
    eventTimestampUtc: '2026-12-01T00:00:00Z'
  });
  assert.equal(carbonDec.inputPer1M, 4);
  assert.equal(carbonDec.cachedReadPer1M, 0.2);
  assert.equal(carbonDec.outputPer1M, 20);

  // Anthropic 1M GA flat pricing: Opus 4.6/4.7 and Sonnet 4.6 apply no >200k surcharge
  const opus46Large = valuateCall({
    model: 'claude-opus-4-6',
    uncachedTokens: 400_000,
    outputTokens: 100_000
  });
  assert.equal(opus46Large.card.inLongContextCliff, false);
  assert.equal(opus46Large.cliffSurchargeUsd, 0);
  assert.ok(Math.abs(opus46Large.totalEstimatedUsd - 4.5) < 1e-9);

  const sonnet46Large = resolveModelRateCard({ model: 'claude-sonnet-4-6', promptTokens: 400_000 });
  assert.equal(sonnet46Large.hasLongContextCliff, false);
  assert.equal(sonnet46Large.inputPer1M, 3);
  assert.equal(sonnet46Large.outputPer1M, 15);

  const opus47Large = resolveModelRateCard({ model: 'claude-opus-4-7', promptTokens: 400_000 });
  assert.equal(opus47Large.hasLongContextCliff, false);
  assert.equal(opus47Large.inputPer1M, 5);
  assert.equal(opus47Large.outputPer1M, 25);

  const haikuCliff = resolveModelRateCard({ model: 'claude-haiku-5-5', promptTokens: 120_000 });
  assert.equal(haikuCliff.cliffTriggered, true);
  assert.equal(haikuCliff.inputPer1M, 0.5);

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
  assert.ok(Math.abs(opusCall.totalEstimatedUsd - 1.3) < 1e-9);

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
    [
      {
        model: 'gemini-4-argon',
        timestampMs: '2026-11-27T12:00:00Z',
        uncached: 1_000_000,
        cached: 10_000_000,
        output: 100_000
      }
    ],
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
        {
          model: 'claude-opus-5-5',
          timestampMs: Date.parse('2026-11-27T11:55:00Z'),
          inputTokens: 1_000_000,
          cacheReadTokens: 1_000_000,
          outputTokens: 0
        }
      ]
    });
    // 1M * $4.00 + 1M * $0.20 = $4.20
    assert.equal(opusReport.summary.estimatedCostUsd, 4.2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-10: outputIncludesThinking: true prevents double-counting thinking tokens across pricing, audit, parser, and pr-cost', () => {
  const valIncluded = valuateCall({
    model: 'claude-sonnet-4-6',
    uncachedTokens: 0,
    outputTokens: 1000,
    thinkingTokens: 400
  });
  assert.equal(valIncluded.outputIncludesThinking, true);
  assert.equal(valIncluded.outputTokens, 1000);
  assert.equal(valIncluded.thinkingTokens, 400);
  // 1000 output tokens at $15/1M = $0.015 (NOT 1400 * $15/1M = $0.021)
  assert.ok(Math.abs(valIncluded.outputUsd - 0.015) < 1e-9);

  const valSeparate = valuateCall({
    model: 'claude-sonnet-4-6',
    uncachedTokens: 0,
    outputTokens: 1000,
    thinkingTokens: 400,
    outputIncludesThinking: false
  });
  assert.equal(valSeparate.outputIncludesThinking, false);
  assert.equal(valSeparate.outputTokens, 1400);
  assert.ok(Math.abs(valSeparate.outputUsd - 0.021) < 1e-9);

  const snakeCall = valuateCall({
    model: 'claude-sonnet-4-6',
    input_tokens: 0,
    output_tokens: 1000,
    thinking_tokens: 400
  });
  assert.equal(snakeCall.outputTokens, 1000);
  assert.equal(snakeCall.thinkingTokens, 400);
  assert.ok(Math.abs(snakeCall.outputUsd - 0.015) < 1e-9);

  const jsonl = JSON.stringify({
    type: 'assistant',
    timestamp: '2026-11-27T12:00:00Z',
    message: {
      id: 'msg_1',
      model: 'claude-sonnet-4-6',
      usage: {
        input_tokens: 1000,
        output_tokens: 1000,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0
      },
      content: [
        { type: 'thinking', thinking: 'a'.repeat(1600) },
        { type: 'text', text: 'Done.' }
      ]
    }
  });
  const parsed = parseClaudeCodeJsonl(jsonl);
  assert.equal(parsed.steps.length, 1);
  // Output minus visible upper bound: output_tokens (1000) - ceil("Done.".length / 4) (2) = 998
  assert.equal(parsed.steps[0].thinkingTokens, 998);
  assert.equal(parsed.steps[0].thinkingTokensEstimated, true);
  assert.equal(parsed.steps[0].thinkingTokensSource, 'output_minus_visible_upper_bound');
  assert.equal(parsed.steps[0].outputIncludesThinking, true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-bug10-'));
  try {
    const sessPath = path.join(tmpDir, 'sess.jsonl');
    fs.writeFileSync(sessPath, `${jsonl}\n`, 'utf8');
    const audit = auditClaudeSessions({ sessionPath: sessPath, homeDir: tmpDir });
    assert.equal(audit.totals.inputTokens, 1000);
    assert.equal(audit.totals.outputTokens, 1000);
    assert.equal(audit.totals.thinkingTokens, 998);
    assert.equal(audit.totals.thinkingTokensEstimated, true);
    // Total tokens = 1000 input + 1000 output (not 2400)
    assert.equal(audit.totals.totalTokens, 2000);
    // Spend: 1000 in ($0.003) + 1000 out ($0.015) = $0.0180
    assert.ok(Math.abs(audit.totals.estimatedCostUsd - 0.018) < 1e-6);

    const prReport = buildPrCostAttribution({
      cwd: tmpDir,
      homeDir: tmpDir,
      readSessions: false,
      readLedger: false,
      commits: [
        {
          sha: '1234567890abcdef',
          shortSha: '1234567',
          timestampIso: '2026-11-27T12:00:00Z',
          timestampMs: Date.parse('2026-11-27T12:00:00Z'),
          author: 'Dev',
          subject: 'feat: bug10 check',
          files: [{ filePath: 'src/a.mjs', additions: 1, deletions: 0 }]
        }
      ],
      steps: [
        {
          model: 'claude-sonnet-4-6',
          timestampMs: Date.parse('2026-11-27T11:55:00Z'),
          inputTokens: 1000,
          outputTokens: 1000,
          thinkingTokens: 400
        }
      ]
    });
    assert.equal(prReport.commits[0].outputTokens, 1000);
    assert.equal(prReport.summary.totalTokens, 2000);
    assert.ok(Math.abs(prReport.summary.estimatedCostUsd - 0.018) < 1e-6);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-14: pricing.mjs honors catalog/customCeilings.json and pr-cost never fabricates $3/$15 for unknown models', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-bug14-'));
  try {
    // 1. Custom model override in ~/.burnoff/customCeilings.json must apply identically across loader and pricing
    const burnoffDir = path.join(tmpDir, '.burnoff');
    fs.mkdirSync(burnoffDir, { recursive: true });
    fs.writeFileSync(
      path.join(burnoffDir, 'customCeilings.json'),
      JSON.stringify({
        'custom-enterprise-model': {
          label: 'Custom Enterprise',
          contextCeiling: 200000,
          ratesPer1M: { input: 5, output: 20, write5m: 6.25, write1h: 10, read: 0.5 }
        }
      }),
      'utf8'
    );

    const val = valuateCall({
      model: 'custom-enterprise-model',
      uncachedTokens: 1_000_000,
      outputTokens: 0,
      homeDir: tmpDir
    });
    assert.equal(val.card.unmappedModel, false);
    assert.ok(Math.abs(val.totalEstimatedUsd - 5.0) < 1e-6);

    // 2. pr-cost with an unknown named model must return $0 instead of fabricating $3/$15 Sonnet rates
    const prUnknown = buildPrCostAttribution({
      cwd: tmpDir,
      homeDir: tmpDir,
      readSessions: false,
      readLedger: false,
      commits: [
        {
          sha: 'deadbeef12345678',
          shortSha: 'deadbee',
          timestampIso: '2026-11-27T12:00:00Z',
          timestampMs: Date.parse('2026-11-27T12:00:00Z'),
          author: 'Dev',
          subject: 'feat: unknown model check',
          files: [{ filePath: 'src/a.mjs', additions: 5, deletions: 0 }]
        }
      ],
      steps: [
        {
          model: 'unrecognized-future-model-99',
          timestampMs: Date.parse('2026-11-27T11:55:00Z'),
          inputTokens: 1_000_000,
          outputTokens: 1_000_000
        }
      ]
    });
    assert.equal(prUnknown.summary.estimatedCostUsd, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
