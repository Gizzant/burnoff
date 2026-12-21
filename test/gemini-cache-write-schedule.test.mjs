/**
 * @file test/gemini-cache-write-schedule.test.mjs
 * Regression tests for the item approved from the 2026-12-12 AI dev workflow brief:
 * from 2027-01-12, cache writes on all Gemini 4 models cost 1.25x the service tier's base input rate.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveModelRateCard } from '../src/config/pricing.mjs';

const BEFORE = Date.parse('2027-01-11T12:00:00Z');
const AFTER = Date.parse('2027-01-13T12:00:00Z');
const EXPECTED = {
  'gemini-4-carbon': { input: 4, writeAfter: 5 },
  'gemini-4-argon': { input: 4, writeAfter: 5 },
  'gemini-4-neon': { input: 3, writeAfter: 3.75 },
  'gemini-4-hydrogen': { input: 1.5, writeAfter: 1.875 }
};

test('Gemini 4 cache writes stay at 1.0x input until 2027-01-11', () => {
  for (const [model, exp] of Object.entries(EXPECTED)) {
    const card = resolveModelRateCard({ model, timestampMs: BEFORE });
    assert.equal(card.inputPer1M, exp.input, model);
    assert.equal(card.write5mPer1M, exp.input, model);
    assert.equal(card.write1hPer1M, exp.input, model);
  }
});

test('Gemini 4 cache writes cost 1.25x input from 2027-01-12; input, output and reads are unchanged', () => {
  for (const [model, exp] of Object.entries(EXPECTED)) {
    const before = resolveModelRateCard({ model, timestampMs: BEFORE });
    const after = resolveModelRateCard({ model, timestampMs: AFTER });
    assert.equal(after.write5mPer1M, exp.writeAfter, model);
    assert.equal(after.write1hPer1M, exp.writeAfter, model);
    assert.equal(after.inputPer1M, before.inputPer1M, model);
    assert.equal(after.outputPer1M, before.outputPer1M, model);
    assert.equal(after.cachedReadPer1M, before.cachedReadPer1M, model);
  }
});

test('priority tier writes follow the priority input rate at 1.25x from 2027-01-12', () => {
  for (const model of Object.keys(EXPECTED)) {
    const after = resolveModelRateCard({ model, timestampMs: AFTER, serviceTier: 'priority' });
    assert.equal(after.write5mPer1M, Number((after.inputPer1M * 1.25).toFixed(4)), model);
  }
});

test('the 2027-01-12 boundary is exact', () => {
  const at = (iso) => resolveModelRateCard({ model: 'gemini-4-neon', timestampMs: Date.parse(iso) }).write5mPer1M;
  assert.equal(at('2027-01-11T23:59:59Z'), 3);
  assert.equal(at('2027-01-12T00:00:00Z'), 3.75);
});
