/**
 * @file test/stop-tip-context-window-size.test.mjs
 * Regression tests for the item approved from the 2026-12-11 AI dev workflow brief:
 * Claude Code v2.1.345 adds `model` and `context_window.context_window_size` to Stop hook payloads,
 * so the Stop long-session tip should use the real window size instead of the catalog ceiling.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { updateBreakerStateAtomicSync } from '../src/guards/loop-breaker.mjs';
import { runSessionLifecycleHook } from '../src/guards/session-hook.mjs';

function withWorkspace(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-brief-1211-'));
  const prevHome = process.env.BURNOFF_HOME;
  const homeDir = path.join(dir, 'home');
  process.env.BURNOFF_HOME = path.join(homeDir, '.burnoff');
  try {
    fn(dir, { cwd: dir, homeDir, effectiveMode: 'coach', nowMs: 1_797_000_000_000 });
  } finally {
    if (prevHome !== undefined) process.env.BURNOFF_HOME = prevHome;
    else delete process.env.BURNOFF_HOME;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function stop(dir, opts, sessionId, snap, extraEvent = {}) {
  updateBreakerStateAtomicSync(sessionId, () => ({ schemaVersion: '1.0.0', ...snap }), opts);
  return runSessionLifecycleHook({ hook_event_name: 'Stop', session_id: sessionId, cwd: dir, ...extraEvent }, opts);
}

test('Stop long-session tip uses context_window.context_window_size from the hook payload', () => {
  withWorkspace((dir, opts) => {
    // Catalog ceiling for claude-opus-5-5 is 1M (threshold 500K), but this session runs a 200K window.
    const snap = { lastModel: 'claude-opus-5-5', lastPromptTokens: 120_000 };
    const res = stop(dir, opts, 's-200k', snap, { context_window: { context_window_size: 200_000 } });
    assert.match(JSON.parse(res.stdout).systemMessage, /about 120,000 tokens/);
  });
});

test('Stop long-session tip keeps the catalog ceiling when the payload has no usable window size', () => {
  withWorkspace((dir, opts) => {
    const snap = { lastModel: 'claude-opus-5-5', lastPromptTokens: 120_000 };
    assert.equal(stop(dir, opts, 's-none', snap).stdout, '');
    for (const [i, bad] of [0, -5, 'abc', null, Number.NaN].entries()) {
      const res = stop(dir, opts, `s-bad-${i}`, snap, { context_window: { context_window_size: bad } });
      assert.equal(res.stdout, '', `window size ${String(bad)}`);
    }
  });
});

test('Stop long-session tip stays quiet below half of the reported window', () => {
  withWorkspace((dir, opts) => {
    const snap = { lastModel: 'claude-opus-5-5', lastPromptTokens: 99_999 };
    const res = stop(dir, opts, 's-under', snap, { context_window: { context_window_size: 200_000 } });
    assert.equal(res.stdout, '');
  });
});

test('Stop long-session tip falls back to the payload model when no model was recorded', () => {
  withWorkspace((dir, opts) => {
    // No lastModel: the default card has a 1M ceiling, so 120K would stay quiet without the payload model.
    const res = stop(dir, opts, 's-model', { lastPromptTokens: 120_000 }, { model: 'claude-haiku-4-5' });
    assert.match(JSON.parse(res.stdout).systemMessage, /about 120,000 tokens/);
  });
});
