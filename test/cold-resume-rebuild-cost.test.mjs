/**
 * @file test/cold-resume-rebuild-cost.test.mjs
 * Regression tests for the item approved from the 2026-12-03 AI dev workflow brief:
 * the BO-TTL-01 cold-cache resume warning should say how much context will be re-written and what
 * that costs at the session model's cache-write rate, and fall back to the plain text otherwise.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { updateBreakerStateAtomicSync } from '../src/guards/loop-breaker.mjs';
import { evaluateUserPromptSubmit } from '../src/guards/prompt-guard.mjs';

const T0 = 1_797_100_000_000;
const BASE = /Idle gap \(\d+s\) exceeded the (5m|1h) prompt-cache TTL\. Cached prefix tokens have expired/;

function coldResume(snap, idleMs, extraEvent = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-brief-1203-'));
  try {
    const opts = { cwd: dir, homeDir: path.join(dir, 'home'), persistState: true, effectiveMode: 'auto' };
    updateBreakerStateAtomicSync('s1', () => ({ schemaVersion: '1.0.0', lastTurnAtMs: T0, ...snap }), opts);
    const res = evaluateUserPromptSubmit(
      { session_id: 's1', cwd: dir, prompt: 'continue', timestamp: T0 + idleMs, ...extraEvent },
      opts
    );
    assert.ok(res.detectorIds.includes('BO-TTL-01'), 'expected BO-TTL-01');
    return res.verdict.reason.split('\n').find((l) => l.includes('BO-TTL-01'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('BO-TTL-01 states the context size and rebuild cost at the 5m write rate', () => {
  // claude-opus-5-5 writes at $5 / 1M (5m): 180,000 tokens -> $0.90.
  const msg = coldResume({ lastModel: 'claude-opus-5-5', lastPromptTokens: 180_000 }, 7 * 60_000);
  assert.match(msg, BASE);
  assert.match(msg, /re-write about 180,000 context tokens/);
  assert.match(msg, /~\$0\.90 est\. at the 5m cache-write list rate/);
});

test('BO-TTL-01 uses the 1h write rate when the session is on the 1h TTL tier', () => {
  // claude-opus-5-5 writes at $8 / 1M (1h): 180,000 tokens -> $1.44.
  const msg = coldResume({ lastModel: 'claude-opus-5-5', lastPromptTokens: 180_000, cacheTtlTier: '1h' }, 61 * 60_000);
  assert.match(msg, /~\$1\.44 est\. at the 1h cache-write list rate/);
});

test('BO-TTL-01 gives tokens without a dollar figure for an unpriced model', () => {
  const msg = coldResume({ lastModel: 'mystery-model-x', lastPromptTokens: 50_000 }, 7 * 60_000);
  assert.match(msg, /re-write about 50,000 context tokens/);
  assert.doesNotMatch(msg, /\$/);
});

test('BO-TTL-01 keeps the plain text when no context size was recorded', () => {
  const msg = coldResume({ lastModel: 'claude-opus-5-5' }, 7 * 60_000);
  assert.match(msg, BASE);
  assert.doesNotMatch(msg, /re-write about/);
  assert.match(msg, /consider \/compact or starting a clean task\.$/);
});
