/**
 * @file test/prompt-caching-verification-fixes.test.mjs
 * Regression tests for issues found while verifying the 4-wave prompt-caching upgrade:
 * - Fast mode: only the FIRST activation per conversation (or per compaction epoch) invalidates the cache.
 *   Claude Code keeps the fast-mode header on afterwards; off/on toggles only vary the speed setting,
 *   which is not part of the cache key (code.claude.com/docs/en/prompt-caching#turning-on-fast-mode).
 * - Gemini 2.5 Pro minimum cacheable prefix is 2,048 tokens, not 4,096 (ai.google.dev/gemini-api/docs/caching).
 * - Self-transcript read advisory uses its own rule ID (BO-SEC-09); BO-SEC-08 stays the settings.local.json lint.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { evaluatePrefixIntegrity } from '../src/guards/prefix-guard.mjs';
import { evaluateUserPromptSubmit } from '../src/guards/prompt-guard.mjs';
import { runSessionLifecycleHook } from '../src/guards/session-hook.mjs';
import { readBreakerStateSnapshot } from '../src/guards/loop-breaker.mjs';
import { attributeUncachedTokens } from '../src/config/uncached-attribution.mjs';
import { resolveModelRateCard } from '../src/config/pricing.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';

function makeTmpDir(prefix = 'burnoff-verify-fixes-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fastSubTypes(findings = []) {
  return findings.filter((f) => f.subType === 'FAST_MODE_HEADER_SWITCH');
}

// ============================================================================
// Fast mode: first activation only
// ============================================================================

test('fast mode: evaluatePrefixIntegrity fires only on the first standard -> fast activation', () => {
  const tmp = makeTmpDir();
  try {
    const nowBase = 1_700_000_000_000;
    let prior = {
      promptCount: 3,
      lastTurnAtMs: nowBase,
      lastModel: 'claude-opus-5-5',
      lastPromptTokens: 80_000,
      lastCacheReadTokens: 78_000,
      lastFastMode: 'standard'
    };
    const sequence = [
      ['fast', 1], // first activation -> fires
      ['standard', 0], // fast -> standard keeps cache
      ['fast', 0], // re-enable keeps cache (header already sent)
      ['fast', 0]
    ];
    let t = nowBase;
    for (const [speed, expected] of sequence) {
      t += 20_000;
      const res = evaluatePrefixIntegrity({
        event: {
          model: 'claude-opus-5-5',
          usage: { cache_read_input_tokens: 79_000, input_tokens: 200, speed }
        },
        prior,
        cwd: tmp,
        homeDir: path.join(tmp, 'home'),
        nowMs: t
      });
      assert.equal(fastSubTypes(res.findings).length, expected, `speed=${speed}`);
      prior = { ...prior, ...res.nextStatePatch, promptCount: prior.promptCount + 1, lastTurnAtMs: t };
    }
    assert.equal(prior.fastHeaderSent, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fast mode: legacy snapshot with lastFastMode=fast and compaction-boundary turns never fire', () => {
  const tmp = makeTmpDir();
  try {
    const nowMs = 1_700_000_100_000;
    const legacyPrior = {
      promptCount: 5,
      lastTurnAtMs: nowMs - 10_000,
      lastModel: 'claude-opus-5-5',
      lastPromptTokens: 60_000,
      lastCacheReadTokens: 59_000,
      lastFastMode: 'fast'
    };
    // Legacy state (no fastHeaderSent): fast -> standard -> fast must not fire.
    const offRes = evaluatePrefixIntegrity({
      event: {
        model: 'claude-opus-5-5',
        usage: { cache_read_input_tokens: 59_500, input_tokens: 100, speed: 'standard' }
      },
      prior: legacyPrior,
      cwd: tmp,
      homeDir: path.join(tmp, 'home'),
      nowMs
    });
    assert.equal(fastSubTypes(offRes.findings).length, 0);
    assert.equal(offRes.nextStatePatch.fastHeaderSent, true);
    const onRes = evaluatePrefixIntegrity({
      event: { model: 'claude-opus-5-5', usage: { cache_read_input_tokens: 59_800, input_tokens: 100, speed: 'fast' } },
      prior: { ...legacyPrior, ...offRes.nextStatePatch },
      cwd: tmp,
      homeDir: path.join(tmp, 'home'),
      nowMs: nowMs + 10_000
    });
    assert.equal(fastSubTypes(onRes.findings).length, 0);

    // A compaction-boundary turn that happens to be fast is a compaction rebuild, not a fast-mode activation.
    const compactRes = evaluatePrefixIntegrity({
      event: {
        model: 'claude-opus-5-5',
        isCompactionBoundary: true,
        usage: { cache_read_input_tokens: 0, input_tokens: 9_000, speed: 'fast' }
      },
      prior: { ...legacyPrior, lastFastMode: 'standard', fastHeaderSent: true },
      cwd: tmp,
      homeDir: path.join(tmp, 'home'),
      nowMs: nowMs + 20_000
    });
    assert.equal(fastSubTypes(compactRes.findings).length, 0);
    assert.equal(compactRes.nextStatePatch.fastHeaderSent, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fast mode: SessionStart(compact) resets the sticky header so a later fresh activation fires again', () => {
  const tmp = makeTmpDir();
  try {
    const cwd = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    const breakerPath = path.join(tmp, 'breaker.json');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    const opts = { cwd, homeDir, breakerStatePath: breakerPath, persistState: true };
    const sid = 's-fast-compact';
    const t0 = 1_700_000_200_000;
    const turn = (n, speed, cacheRead = 30_000) =>
      evaluateUserPromptSubmit(
        {
          session_id: sid,
          cwd,
          prompt: `turn ${n} (${speed})`,
          model: 'claude-opus-5-5',
          usage: { input_tokens: 200, cache_read_input_tokens: cacheRead, speed },
          timestamp: t0 + n * 15_000
        },
        opts
      );

    assert.equal(/Fast Mode/.test(turn(1, 'standard').stdout), false);
    assert.ok(turn(2, 'fast').stdout.includes('Fast Mode First Activation'));
    assert.equal(/Fast Mode/.test(turn(3, 'standard').stdout), false);
    assert.equal(/Fast Mode/.test(turn(4, 'fast').stdout), false);

    const compactHook = runSessionLifecycleHook(
      { hook_event_name: 'SessionStart', source: 'compact', session_id: sid, cwd, timestamp: t0 + 70_000 },
      { ...opts, auditRules: false }
    );
    assert.equal(compactHook.exitCode, 0);
    const snap = readBreakerStateSnapshot(sid, { cwd, breakerStatePath: breakerPath });
    assert.equal(snap.fastHeaderSent, false);
    assert.equal(snap.lastFastMode, '');

    // First post-compaction turn reports standard; a fresh enable afterwards is a new activation.
    assert.equal(/Fast Mode/.test(turn(6, 'standard', 8_000).stdout), false);
    assert.ok(turn(7, 'fast', 8_000).stdout.includes('Fast Mode First Activation'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fast mode: attribution counts only the first activation and keeps fast -> standard as incremental tail', () => {
  const t0 = 1_700_000_000;
  const mk = (idx, speed, fresh, creation, read, extra = {}) => ({
    conv: 's-fast-attr',
    idx,
    model: 'claude-opus-4-6',
    speed,
    freshInputTokens: fresh,
    cacheCreationTokens: creation,
    cacheReadTokens: read,
    timestampSec: t0 + idx * 15,
    ...extra
  });
  const calls = [
    mk(0, 'standard', 500, 20_000, 0),
    mk(1, 'fast', 300, 20_500, 0), // first activation: header added -> rebuild
    mk(2, 'standard', 120, 400, 20_800), // fast off: cache kept
    mk(3, 'fast', 110, 300, 21_200), // fast back on: cache kept
    mk(4, 'standard', 100, 250, 21_500),
    // A genuine miss that coincides with a later toggle has some other cause; it must not be blamed on fast mode.
    mk(5, 'fast', 200, 22_000, 0)
  ];
  const res = attributeUncachedTokens(calls);
  assert.equal(res.reconciliationDeltaTokens, 0);
  assert.equal(res.buckets.model_or_effort_switch.calls, 1);
  assert.equal(res.buckets.model_or_effort_switch.tokens, 20_800);
  assert.equal(res.buckets.model_or_effort_switch.fastModeSwitches.calls, 1);
  assert.equal(res.providerQuirks.fast_mode_switches.calls, 1);
  assert.equal(res.buckets.incremental_tail.calls, 3);
  assert.equal(res.buckets.unexplained_prefix_reset.calls, 1);
});

// ============================================================================
// Gemini 2.5 Pro minimum cacheable prefix
// ============================================================================

test('gemini-2.5-pro uses the documented 2,048-token cache minimum; 3.x stays at 4,096', () => {
  const preRerouteMs = Date.parse('2026-11-15T00:00:00Z');
  const catalog = JSON.parse(fs.readFileSync(path.resolve('src/config/catalog.json'), 'utf8'));
  assert.equal(catalog.models['gemini-2-5-pro'].minCacheableTokens, 2048);
  assert.equal(resolveModelRateCard({ model: 'gemini-2-5-pro', timestampMs: preRerouteMs }).minCacheableTokens, 2048);
  assert.equal(resolveModelRateCard({ model: 'gemini-2.5-pro', timestampMs: preRerouteMs }).minCacheableTokens, 2048);
  assert.equal(resolveModelRateCard({ model: 'gemini-3-1-pro', timestampMs: preRerouteMs }).minCacheableTokens, 4096);

  // A 3,000-token prompt is cacheable on 2.5 Pro (no sub-threshold report) but sub-threshold on 3.1 Pro.
  const t0 = 1_700_000_000;
  const series = (model, conv) =>
    [0, 1, 2, 3].map((idx) => ({
      conv,
      idx,
      model,
      freshInputTokens: 3_000,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      timestampSec: t0 + idx * 10
    }));
  const res25 = attributeUncachedTokens(series('gemini-2-5-pro', 'g25'));
  assert.equal(res25.subThresholdSummary.calls, 0);
  const res31 = attributeUncachedTokens(series('gemini-3-1-pro', 'g31'));
  assert.equal(res31.subThresholdSummary.calls, 4);
});

// ============================================================================
// Rule ID uniqueness: BO-SEC-09 self-transcript advisory
// ============================================================================

test('self-transcript read advisory is BO-SEC-09 and never reuses BO-SEC-08', () => {
  const tmp = makeTmpDir();
  try {
    const res = runPreToolUseHook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Read',
        tool_input: { file_path: '/Users/dev/.claude/projects/my-repo/abc.jsonl' },
        cwd: tmp
      },
      { cwd: tmp, persistState: false, recordLedger: false }
    );
    assert.equal(res.exitCode, 0);
    assert.match(res.stdout, /BO-SEC-09 Self-Transcript Read Advisory/);
    assert.equal(/BO-SEC-08/.test(res.stdout), false);

    const src = fs.readFileSync(path.resolve('src/guards/pre-tool-engine.mjs'), 'utf8');
    assert.equal(src.includes('BO-SEC-08'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
