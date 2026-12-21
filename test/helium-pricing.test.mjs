/**
 * @file test/helium-pricing.test.mjs
 * Gemini Helium (`gemini-helium`, launched 2026-12-18 at $1.50 / $7.50 per 1M, 95% cached-read discount)
 * must resolve to a priced rate card and join Gemini 4 provider-eviction attribution.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveModelRateCard, resolveSubscriptionQuotaWeight } from '../src/config/pricing.mjs';
import { attributeUncachedTokens } from '../src/config/uncached-attribution.mjs';

test('gemini-helium and its effort / legacy spellings resolve to the Helium rate card', () => {
  for (const model of ['gemini-helium', 'gemini-helium-xhigh', 'gemini-helium-medium', 'gemini-4-helium']) {
    const card = resolveModelRateCard({ model });
    assert.equal(card.modelId, 'gemini-helium', model);
    assert.equal(card.unmappedModel, false, model);
    assert.equal(card.inputPer1M, 1.5, model);
    assert.equal(card.outputPer1M, 7.5, model);
    assert.equal(card.cachedReadPer1M, 0.075, model);
  }
  const byLabel = resolveModelRateCard({ label: 'Gemini Helium (High)' });
  assert.equal(byLabel.modelId, 'gemini-helium');
});

test('Helium does not change how Hydrogen or Neon resolve', () => {
  assert.equal(resolveModelRateCard({ model: 'gemini-4-hydrogen-high' }).modelId, 'gemini-4-hydrogen');
  assert.equal(resolveModelRateCard({ model: 'gemini-4-neon' }).inputPer1M, 3);
});

test('Helium quota weight stays at the neutral baseline (no published weights)', () => {
  const w = resolveSubscriptionQuotaWeight({ model: 'gemini-helium', effort: 'high' });
  assert.equal(w.subscriptionQuotaWeightPerUsd, 1);
  assert.equal(w.catalogEffortMultiplier, 1);
});

test('a zero-cache-read Helium call after a short gap is attributed to upstream provider eviction', () => {
  const T0 = 1_797_800_000;
  const mk = (idx, uncached, cacheRead, start) => ({
    conv: 'he-1',
    idx,
    model: 'gemini-helium',
    label: 'Gemini Helium (Medium)',
    uncached,
    cacheRead,
    output: 100,
    start,
    end: start + 2
  });
  const res = attributeUncachedTokens([mk(0, 40_000, 0, T0), mk(1, 42_000, 0, T0 + 30)]);
  assert.equal(res.reconciliationDeltaTokens, 0);
  const sub = res.buckets.unexplained_prefix_reset.subBuckets.upstream_provider_eviction;
  assert.equal(sub.calls, 1);
  assert.deepEqual(sub.byPattern, { short_gap_eviction: 1 });
});
