/**
 * @file test/prompt-caching-wave4.test.mjs
 * Tests for Wave 4 prompt-caching upgrades:
 * - #11: SessionStart(resume) -> BO-PFX-01 RESUME_CACHE_REBUILD + attribution resume_rebuild
 * - #17: BO-OUT-01 consecutive stop_reason="max_tokens" output truncation loops + truncationLoops
 * - #16: Gemini documented 4096 minCacheableTokens in catalog.json + empirical gemini4GapHitRates
 * - #18: AUTO_MODEL_FALLBACK (neutral, never denied) + attribution autoModelFallbacks
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runSessionLifecycleHook } from '../src/guards/session-hook.mjs';
import { evaluateUserPromptSubmit } from '../src/guards/prompt-guard.mjs';
import { evaluatePrefixIntegrity, evaluateModelSwitch } from '../src/guards/prefix-guard.mjs';
import { runModelSwitchHook } from '../src/guards/model-switch-hook.mjs';
import { readBreakerStateSnapshot } from '../src/guards/loop-breaker.mjs';
import { parseClaudeCodeJsonl } from '../src/storage/jsonl-parser.mjs';
import { attributeUncachedTokens } from '../src/config/uncached-attribution.mjs';
import { resolveModelRateCard } from '../src/config/pricing.mjs';
import { computeGemini4GapHitRates, auditClaudeSessions, formatAuditReport } from '../src/cli/audit.mjs';

function makeTmpDir(prefix = 'burnoff-wave4-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ============================================================================
// Wave 4 (#11): Resume Cache Rebuild Detection
// ============================================================================

test('#11 SessionStart(resume) sets pendingResumeCheck, emits BO-PFX-01 RESUME_CACHE_REBUILD once, and clears flag', () => {
  const tmp = makeTmpDir();
  try {
    const cwd = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    const breakerPath = path.join(tmp, 'breaker.json');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    const t0 = 1_700_000_000_000;
    const t1 = evaluateUserPromptSubmit(
      {
        session_id: 's-resume-1',
        cwd,
        prompt: 'Turn 1 warm baseline',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 200, cache_read_input_tokens: 24000, cache_creation_input_tokens: 0 },
        timestamp: t0
      },
      { cwd, homeDir, breakerStatePath: breakerPath, persistState: true }
    );
    assert.equal(t1.detectorIds.includes('BO-PFX-01'), false);

    const resumeHook = runSessionLifecycleHook(
      {
        hook_event_name: 'SessionStart',
        source: 'resume',
        session_id: 's-resume-1',
        cwd,
        timestamp: t0 + 30_000
      },
      { cwd, homeDir, breakerStatePath: breakerPath, persistState: true, auditRules: false }
    );
    assert.equal(resumeHook.exitCode, 0);
    assert.equal(resumeHook.resumed, true);

    const snapAfterResume = readBreakerStateSnapshot('s-resume-1', { cwd, breakerStatePath: breakerPath });
    assert.equal(snapAfterResume.pendingResumeCheck, true);

    const t2 = evaluateUserPromptSubmit(
      {
        session_id: 's-resume-1',
        cwd,
        prompt: 'Turn 2 after --resume rebuilt cold inside TTL',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 1500, cache_creation_input_tokens: 24500, cache_read_input_tokens: 0 },
        timestamp: t0 + 45_000
      },
      { cwd, homeDir, breakerStatePath: breakerPath, persistState: true }
    );
    assert.ok(t2.detectorIds.includes('BO-PFX-01'));
    assert.ok(t2.stdout.includes('Resume Cache Rebuild'));

    const snapAfterTurn2 = readBreakerStateSnapshot('s-resume-1', { cwd, breakerStatePath: breakerPath });
    assert.equal(snapAfterTurn2.pendingResumeCheck, false);

    // Subsequent cold turn should NOT mislabel as RESUME_CACHE_REBUILD once flag cleared
    const t3 = evaluateUserPromptSubmit(
      {
        session_id: 's-resume-1',
        cwd,
        prompt: 'Turn 3 later',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 1500, cache_creation_input_tokens: 25000, cache_read_input_tokens: 0 },
        timestamp: t0 + 60_000
      },
      { cwd, homeDir, breakerStatePath: breakerPath, persistState: true }
    );
    assert.equal(t3.stdout.includes('Resume Cache Rebuild'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#11 parseClaudeCodeJsonl + attributeUncachedTokens + formatAuditReport classify resume_rebuild with 0 delta', () => {
  const t0 = '2026-11-28T10:00:00Z';
  const t1 = '2026-11-28T10:01:00Z';
  const t2 = '2026-11-28T10:02:00Z';
  const lines = [
    JSON.stringify({
      type: 'assistant',
      uuid: 'a1',
      timestamp: t0,
      message: {
        id: 'm1',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'Warm' }],
        usage: { input_tokens: 200, cache_creation_input_tokens: 20000, cache_read_input_tokens: 0 }
      }
    }),
    JSON.stringify({
      type: 'system',
      subtype: 'resume',
      uuid: 'sys-res',
      parentUuid: 'a1',
      timestamp: t1
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a2',
      parentUuid: 'sys-res',
      timestamp: t2,
      message: {
        id: 'm2',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'Rebuilt after resume' }],
        usage: { input_tokens: 800, cache_creation_input_tokens: 19800, cache_read_input_tokens: 0 }
      }
    })
  ];

  const parsed = parseClaudeCodeJsonl(lines);
  assert.equal(parsed.steps[0].hadResumeBefore, false);
  assert.equal(parsed.steps[2].hadResumeBefore, true);

  const calls = parsed.steps
    .filter((s) => s.totalPromptTokens > 0)
    .map((s) => ({
      conv: 'sess-res',
      idx: s.stepIndex,
      model: s.model,
      freshInputTokens: s.freshInputTokens,
      cacheCreationTokens: s.cacheCreationTokens,
      cacheReadTokens: s.cacheReadTokens,
      createdAt: s.createdAt,
      hadResumeBefore: s.hadResumeBefore
    }));

  const attr = attributeUncachedTokens(calls);
  assert.equal(attr.reconciliationDeltaTokens, 0);
  const unexpl = attr.buckets.unexplained_prefix_reset;
  assert.equal(unexpl.calls, 1);
  assert.equal(unexpl.subBuckets.resume_rebuild.calls, 1);
  assert.equal(unexpl.subBuckets.resume_rebuild.tokens, 20600);
  assert.equal(unexpl.subBuckets.actionable_prefix_reset.calls, 0);
  assert.equal(unexpl.truncationSummary.resume_rebuild.calls, 1);
  assert.equal(attr.providerQuirks.resume_rebuild.calls, 1);
  assert.equal(attr.wasteSummary.actionableWasteTokens, 20600);

  const rendered = formatAuditReport({
    totals: {
      sessions: 1,
      turns: 2,
      totalTokens: 40800,
      cacheHitPct: 0,
      estimatedCostUsd: 0.25,
      cliffTurns: 0,
      rewindBranches: 0
    },
    uncachedAttribution: attr,
    sessions: []
  });
  assert.match(rendered, /unexplained_prefix_reset \(resume_rebuild, #42338\): 1 calls, 20,600 tok/);
});

// ============================================================================
// Wave 4 (#17): Output Truncation Loop Detector (BO-OUT-01)
// ============================================================================

test('#17 evaluatePrefixIntegrity detects consecutive stop_reason="max_tokens" turns and resets on end_turn', () => {
  const tmp = makeTmpDir();
  try {
    const cwd = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    const transcriptPath = path.join(tmp, 'sess.jsonl');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    const r1 = evaluatePrefixIntegrity({
      event: {
        stop_reason: 'max_tokens',
        usage: { input_tokens: 100, cache_read_input_tokens: 5000, output_tokens: 8192 }
      },
      prior: null,
      cwd,
      homeDir
    });
    assert.equal(
      r1.findings.some((f) => f.detectorId === 'BO-OUT-01'),
      false
    );
    assert.equal(r1.nextStatePatch.maxTokensStreak, 1);

    // Second consecutive max_tokens via transcript tail
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg-tail-2',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          stop_reason: 'max_tokens',
          usage: { input_tokens: 120, cache_read_input_tokens: 5200, output_tokens: 8192 }
        }
      }) + '\n',
      'utf8'
    );

    const r2 = evaluatePrefixIntegrity({
      event: { transcript_path: transcriptPath },
      prior: { ...r1.nextStatePatch, promptCount: 1 },
      cwd,
      homeDir
    });
    const outFinding = r2.findings.find((f) => f.detectorId === 'BO-OUT-01');
    assert.ok(outFinding);
    assert.equal(outFinding.subType, 'OUTPUT_TRUNCATION_LOOP');
    assert.equal(r2.nextStatePatch.maxTokensStreak, 2);

    // Same unchanged tail should NOT double-count
    const r2Dup = evaluatePrefixIntegrity({
      event: { transcript_path: transcriptPath },
      prior: { ...r2.nextStatePatch, promptCount: 2 },
      cwd,
      homeDir
    });
    assert.equal(r2Dup.nextStatePatch.maxTokensStreak, 2);
    assert.equal(
      r2Dup.findings.some((f) => f.detectorId === 'BO-OUT-01'),
      false
    );

    // end_turn resets the streak
    const r3 = evaluatePrefixIntegrity({
      event: {
        stop_reason: 'end_turn',
        usage: { input_tokens: 80, cache_read_input_tokens: 5300, output_tokens: 400 }
      },
      prior: { ...r2.nextStatePatch, promptCount: 2 },
      cwd,
      homeDir
    });
    assert.equal(r3.nextStatePatch.maxTokensStreak, 0);
    assert.equal(
      r3.findings.some((f) => f.detectorId === 'BO-OUT-01'),
      false
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#17 attributeUncachedTokens, auditClaudeSessions, and formatAuditReport surface BO-OUT-01 truncationLoops', () => {
  const tmp = makeTmpDir();
  try {
    const sessPath = path.join(tmp, 'trunc-sess.jsonl');
    const lines = [
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-11-28T11:00:00Z',
        message: {
          id: 'm1',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          stop_reason: 'max_tokens',
          content: [{ type: 'text', text: 'Part 1' }],
          usage: { input_tokens: 300, cache_read_input_tokens: 15000, output_tokens: 8192 }
        }
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a2',
        parentUuid: 'a1',
        timestamp: '2026-11-28T11:00:20Z',
        message: {
          id: 'm2',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          stop_reason: 'max_tokens',
          content: [{ type: 'text', text: 'Part 2' }],
          usage: { input_tokens: 400, cache_read_input_tokens: 15300, output_tokens: 8192 }
        }
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a3',
        parentUuid: 'a2',
        timestamp: '2026-11-28T11:00:35Z',
        message: {
          id: 'm3',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Finished' }],
          usage: { input_tokens: 150, cache_read_input_tokens: 15700, output_tokens: 300 }
        }
      })
    ];
    fs.writeFileSync(sessPath, lines.join('\n') + '\n', 'utf8');

    const report = auditClaudeSessions({ sessionPath: sessPath, homeDir: tmp, readOnly: true });
    assert.equal(report.uncachedAttribution.reconciliationDeltaTokens, 0);
    assert.equal(report.truncationLoops.loops, 1);
    assert.equal(report.truncationLoops.calls, 2);
    assert.equal(report.truncationLoops.maxTokensTurns, 2);
    assert.equal(report.truncationLoops.maxConsecutive, 2);
    assert.equal(report.truncationLoops.outputTokens, 16384);
    assert.equal(report.truncationLoops.uncachedTokens, 700);
    assert.equal(report.truncationLoops.examples.length, 1);

    const rendered = formatAuditReport(report);
    assert.match(
      rendered,
      /Output Audit\s+: \[BO-OUT-01\] 1 output truncation loop\(s\) \(2 calls, max streak 2, 16,384 output tok, 700 uncached tok\)/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// Wave 4 (#16): Gemini 4096 Cache Floor + Empirical Gap-Band Histogram
// ============================================================================

test('#16 catalog.json documents per-model Gemini minCacheableTokens (2.5 = 2048, 3.x/4 = 4096) and rate cards resolve it', () => {
  const preRerouteMs = Date.parse('2026-11-15T00:00:00Z');
  const catalog = JSON.parse(fs.readFileSync(path.resolve('src/config/catalog.json'), 'utf8'));
  const geminiEntries = Object.entries(catalog.models).filter(([k]) => /^gemini-/i.test(k));
  assert.equal(geminiEntries.length, 10);
  // Per https://ai.google.dev/gemini-api/docs/caching: Gemini 2.5 Flash/Pro = 2,048; Gemini 3.x / 4 = 4,096.
  const expectedFloor = (id) => (/^gemini-2-5-/i.test(id) ? 2048 : 4096);
  for (const [id, entry] of geminiEntries) {
    assert.equal(entry.minCacheableTokens, expectedFloor(id), `${id} catalog minCacheableTokens`);
    assert.equal(
      entry.minCacheableSourceUrl,
      'https://ai.google.dev/gemini-api/docs/caching',
      `${id} minCacheableSourceUrl`
    );
    assert.equal(
      resolveModelRateCard({ model: id, timestampMs: preRerouteMs }).minCacheableTokens,
      expectedFloor(id),
      `${id} rate card`
    );
  }
});

test('#16 computeGemini4GapHitRates buckets inter-turn gaps across all 5 bands and excludes invalid pairs', () => {
  const t0 = 1_700_000_000;
  const calls = [
    // Turn 0 baseline
    {
      conv: 'g4-1',
      idx: 0,
      model: 'gemini-4-neon',
      promptTokenCount: 20000,
      cachedContentTokenCount: 0,
      timestampSec: t0
    },
    // +10s (<15s): hit
    {
      conv: 'g4-1',
      idx: 1,
      model: 'gemini-4-neon',
      promptTokenCount: 20500,
      cachedContentTokenCount: 19000,
      timestampSec: t0 + 10
    },
    // +25s (15-40s): miss (0 cacheRead)
    {
      conv: 'g4-1',
      idx: 2,
      model: 'gemini-4-neon',
      promptTokenCount: 21000,
      cachedContentTokenCount: 0,
      timestampSec: t0 + 35
    },
    // +90s (40-150s): hit
    {
      conv: 'g4-1',
      idx: 3,
      model: 'gemini-4-neon',
      promptTokenCount: 21500,
      cachedContentTokenCount: 20000,
      timestampSec: t0 + 125
    },
    // +200s (150-260s): miss
    {
      conv: 'g4-1',
      idx: 4,
      model: 'gemini-4-neon',
      promptTokenCount: 22000,
      cachedContentTokenCount: 0,
      timestampSec: t0 + 325
    },
    // +300s (>=260s): hit
    {
      conv: 'g4-1',
      idx: 5,
      model: 'gemini-4-neon',
      promptTokenCount: 22500,
      cachedContentTokenCount: 21000,
      timestampSec: t0 + 625
    },
    // Compaction turn should be excluded from gap histogram
    {
      conv: 'g4-1',
      idx: 6,
      model: 'gemini-4-neon',
      promptTokenCount: 8000,
      cachedContentTokenCount: 0,
      hadCompactionBefore: true,
      timestampSec: t0 + 630
    },
    // Model switch should be excluded
    {
      conv: 'g4-1',
      idx: 7,
      model: 'gemini-4-carbon',
      promptTokenCount: 9000,
      cachedContentTokenCount: 0,
      timestampSec: t0 + 640
    },
    // Non-Gemini-4 should be excluded
    {
      conv: 'claude-1',
      idx: 0,
      model: 'claude-sonnet-4-6',
      freshInputTokens: 5000,
      cacheReadTokens: 0,
      timestampSec: t0
    },
    {
      conv: 'claude-1',
      idx: 1,
      model: 'claude-sonnet-4-6',
      freshInputTokens: 100,
      cacheReadTokens: 4900,
      timestampSec: t0 + 10
    }
  ];

  const hist = computeGemini4GapHitRates(calls);
  assert.equal(hist.totalPairs, 5);
  assert.equal(hist.bands['<15s'].turns, 1);
  assert.equal(hist.bands['<15s'].hitRatePct, 100);
  assert.equal(hist.bands['15-40s'].turns, 1);
  assert.equal(hist.bands['15-40s'].hitRatePct, 0);
  assert.equal(hist.bands['15-40s'].zeroReadTurns, 1);
  assert.equal(hist.bands['40-150s'].turns, 1);
  assert.equal(hist.bands['40-150s'].hitRatePct, 100);
  assert.equal(hist.bands['150-260s'].turns, 1);
  assert.equal(hist.bands['150-260s'].hitRatePct, 0);
  assert.equal(hist.bands['>=260s'].turns, 1);
  assert.equal(hist.bands['>=260s'].hitRatePct, 100);

  const rendered = formatAuditReport({
    totals: {
      sessions: 1,
      turns: 6,
      totalTokens: 127500,
      cacheHitPct: 47,
      estimatedCostUsd: 0.5,
      cliffTurns: 0,
      rewindBranches: 0
    },
    gemini4GapHitRates: hist,
    sessions: []
  });
  assert.match(
    rendered,
    /Gemini 4 Gaps\s+: <15s=100\.0% \(n=1\) \| 15-40s=0\.0% \(n=1\) \| 40-150s=100\.0% \(n=1\) \| 150-260s=0\.0% \(n=1\) \| >=260s=100\.0% \(n=1\)/
  );
});

// ============================================================================
// Wave 4 (#18): Auto Model Fallback (Neutral, Never Denied)
// ============================================================================

test('#18 evaluateModelSwitch & runModelSwitchHook emit neutral AUTO_MODEL_FALLBACK and never deny', () => {
  const tmp = makeTmpDir();
  try {
    const cwd = path.join(tmp, 'repo');
    const breakerPath = path.join(tmp, 'breaker.json');
    fs.mkdirSync(cwd, { recursive: true });
    const t0 = 1_700_000_000_000;

    // Even with modelSwitchAction: 'deny' and warm prefix + A->B->A ping-pong, source='auto' MUST allow
    const preRes = runModelSwitchHook(
      {
        hook_event_name: 'PreModelSwitch',
        source: 'auto',
        from_model: 'claude-opus-4-6',
        to_model: 'claude-sonnet-4-6',
        session_id: 's-auto-fb',
        cwd,
        timestamp: t0 + 10_000
      },
      {
        cwd,
        breakerStatePath: breakerPath,
        persistState: false,
        policy: { guards: { modelSwitchAction: 'deny' } }
      }
    );
    assert.equal(preRes.exitCode, 0);
    assert.equal(preRes.verdict.decision, 'allow');
    assert.equal(preRes.verdict.subType, 'AUTO_MODEL_FALLBACK');
    assert.ok(preRes.detectorIds.includes('BO-MOD-02'));

    const postEval = evaluateModelSwitch({
      phase: 'post',
      event: {
        source: 'auto',
        from_model: 'claude-opus-4-6',
        to_model: 'claude-sonnet-4-6'
      },
      prior: {
        lastModel: 'claude-opus-4-6',
        lastPromptTokens: 30000,
        lastCacheReadTokens: 28000,
        lastTurnAtMs: t0,
        recentModels: [
          { model: 'claude-sonnet-4-6', effort: 'high', streamKey: 'claude-sonnet-4-6|high' },
          { model: 'claude-opus-4-6', effort: 'high', streamKey: 'claude-opus-4-6|high' }
        ]
      },
      policy: { guards: { modelSwitchAction: 'deny' } },
      nowMs: t0 + 15_000
    });
    assert.equal(postEval.decision, 'allow');
    assert.equal(postEval.findings[0].subType, 'AUTO_MODEL_FALLBACK');
    assert.equal(postEval.nextStatePatch.lastModel, 'claude-sonnet-4-6');
    assert.equal(postEval.nextStatePatch.lastCacheReadTokens, 0);
    assert.equal(postEval.nextStatePatch.lastModelSwitchSource, 'auto');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#18 attributeUncachedTokens labels autoModelFallbacks without flagging dated snapshots or orchestratorThrash', () => {
  const t0 = 1_700_000_000;
  const calls = [
    {
      conv: 's-fb',
      idx: 0,
      model: 'claude-opus-4-6-20260205',
      requestedModel: 'claude-opus-4-6',
      freshInputTokens: 500,
      cacheCreationTokens: 20000,
      cacheReadTokens: 0,
      timestampSec: t0
    },
    {
      conv: 's-fb',
      idx: 1,
      model: 'claude-sonnet-4-6',
      requestedModel: 'claude-opus-4-6',
      fallbackCredit: true,
      freshInputTokens: 400,
      cacheCreationTokens: 19500,
      cacheReadTokens: 0,
      timestampSec: t0 + 12
    }
  ];

  const attr = attributeUncachedTokens(calls);
  assert.equal(attr.reconciliationDeltaTokens, 0);
  assert.equal(attr.buckets.model_or_effort_switch.calls, 1);
  assert.equal(attr.buckets.model_or_effort_switch.tokens, 19900);
  assert.ok(attr.buckets.model_or_effort_switch.autoModelFallbacks);
  assert.equal(attr.buckets.model_or_effort_switch.autoModelFallbacks.calls, 1);
  assert.equal(attr.buckets.model_or_effort_switch.autoModelFallbacks.tokens, 19900);
  assert.equal(attr.buckets.model_or_effort_switch.autoModelFallbacks.fallbackCreditCalls, 1);
  // Dated snapshot on turn 0 must NOT count as fallback, and turn 1 must NOT count as orchestratorThrash
  assert.equal(attr.providerQuirks.auto_model_fallbacks.fallbackTurnsTotal, 1);
  assert.equal(attr.providerQuirks.orchestrator_thrash.calls, 0);

  const rendered = formatAuditReport({
    totals: {
      sessions: 1,
      turns: 2,
      totalTokens: 40400,
      cacheHitPct: 0,
      estimatedCostUsd: 0.3,
      cliffTurns: 0,
      rewindBranches: 0
    },
    uncachedAttribution: attr,
    sessions: []
  });
  assert.match(rendered, /auto_model_fallbacks: 1 call\(s\), 19,900 tok \(provider fallback\)/);
});
