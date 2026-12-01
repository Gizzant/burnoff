import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runSessionLifecycleHook } from '../src/guards/session-hook.mjs';
import { runUserPromptSubmitHook } from '../src/guards/prompt-guard.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { runPostToolUseHook } from '../src/guards/post-tool-engine.mjs';
import { auditRulesFiles, RULES_THRESHOLDS } from '../src/cli/startup-audit.mjs';
import { attributeUncachedTokens } from '../src/config/uncached-attribution.mjs';
import { formatAuditReport } from '../src/cli/audit.mjs';
import { renderBurnoffStatusLine } from '../scripts/burnoff-statusline.mjs';
import { getCompactionBatonPath } from '../src/guards/compaction-baton.mjs';

function makeTmpDir(prefix = 'burnoff-p7-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Phase 7 Workstream A: PreCompact writes <=2KB baton and re-injects once on SessionStart(compact) or UserPromptSubmit', () => {
  const dir = makeTmpDir();
  try {
    // Seed session state via Edit PreToolUse + failed PostToolUse
    runPreToolUseHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'p7-baton',
        cwd: dir,
        model: 'claude-sonnet-4-6',
        tool_name: 'Edit',
        tool_input: { file_path: path.join(dir, 'src', 'app.mjs'), old_string: 'a', new_string: 'b' }
      },
      { cwd: dir, homeDir: dir, persistState: true }
    );

    const warmCompact = runSessionLifecycleHook(
      {
        hook_event_name: 'PreCompact',
        source: 'auto',
        session_id: 'p7-baton',
        cwd: dir,
        model: 'claude-sonnet-4-6',
        promptTokens: 64000,
        constraints: Array.from({ length: 12 }, (_, i) => `Constraint ${i}: ${'x'.repeat(120)}`)
      },
      { cwd: dir, homeDir: dir, nowMs: 1_000_000 }
    );
    assert.equal(warmCompact.stdout, '');
    assert.equal(warmCompact.batonWritten, true);

    const batonPath = getCompactionBatonPath(dir, 'p7-baton', { homeDir: dir });
    assert.ok(fs.existsSync(batonPath));
    assert.ok(fs.statSync(batonPath).size <= 2048);

    const resumeRes = runSessionLifecycleHook(
      { hook_event_name: 'SessionStart', source: 'compact', session_id: 'p7-baton', cwd: dir },
      { cwd: dir, homeDir: dir, nowMs: 1_001_000 }
    );
    assert.ok((resumeRes.stdout || '').includes('BO-CMP-01'));
    assert.ok((resumeRes.stdout || '').includes('app.mjs'));

    // One-shot consumption: second SessionStart must not repeat baton
    const secondResume = runSessionLifecycleHook(
      { hook_event_name: 'SessionStart', source: 'compact', session_id: 'p7-baton', cwd: dir },
      { cwd: dir, homeDir: dir, nowMs: 1_002_000 }
    );
    assert.equal((secondResume.stdout || '').includes('BO-CMP-01'), false);

    // Fallback: UserPromptSubmit consumes baton if SessionStart(compact) was skipped
    runSessionLifecycleHook(
      {
        hook_event_name: 'PreCompact',
        source: 'manual',
        session_id: 'p7-baton-fallback',
        cwd: dir,
        modified_files: ['src/fallback.mjs'],
        constraints: ['Never use empty catch blocks']
      },
      { cwd: dir, homeDir: dir, nowMs: 2_000_000 }
    );
    const prompt1 = runUserPromptSubmitHook(
      { session_id: 'p7-baton-fallback', cwd: dir, prompt: 'Continue fixing fallback handler' },
      { cwd: dir, homeDir: dir, persistState: true, nowMs: 2_001_000 }
    );
    assert.ok(prompt1.detectorIds.includes('BO-CMP-01'));
    assert.ok((prompt1.stdout || '').includes('fallback.mjs'));

    const prompt2 = runUserPromptSubmitHook(
      { session_id: 'p7-baton-fallback', cwd: dir, prompt: 'Next check tests' },
      { cwd: dir, homeDir: dir, persistState: true, nowMs: 2_002_000 }
    );
    assert.equal(prompt2.detectorIds.includes('BO-CMP-01'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 7 Workstream B: cautionTokenWarning=4500, .cursorrules SessionStart scan, & BO-FMT-02 auto-format stale notice', () => {
  const dir = makeTmpDir();
  try {
    assert.equal(RULES_THRESHOLDS.cautionTokenWarning, 4500);
    assert.equal(RULES_THRESHOLDS.tokenWarning, 8000);

    const cursorRulesPath = path.join(dir, '.cursorrules');
    // ~5,000 est tokens (~20,000 chars) across 10 rules: between 4,500 caution and 8,000 warn without tripping rule-count cliff
    const proseBlock =
      'Follow strict TypeScript module boundaries, validate external inputs cleanly, and document exported symbols concisely. '.repeat(
        16
      );
    const cursorBody = Array.from({ length: 10 }, (_, idx) => `${idx + 1}. ${proseBlock}`).join('\n');
    fs.writeFileSync(cursorRulesPath, `${cursorBody}\n`);
    const rulesRes = auditRulesFiles([cursorRulesPath]);
    assert.equal(rulesRes.status, 'caution');
    assert.ok(rulesRes.advisories.some((a) => a.includes('4500') && a.includes('SKILL.md')));

    const startRes = runSessionLifecycleHook(
      { hook_event_name: 'SessionStart', source: 'startup', session_id: 'p7-rules', cwd: dir },
      { cwd: dir, homeDir: dir }
    );
    assert.ok((startRes.stdout || '').includes('BO-CFG-12'));

    // Opt-in auto-format runner that changes file bytes emits BO-FMT-02 notice
    const codeFile = path.join(dir, 'src', 'fmt.js');
    fs.mkdirSync(path.dirname(codeFile), { recursive: true });
    fs.writeFileSync(codeFile, 'export const x=1\n');
    const noChangeHash = crypto.createHash('sha256').update('export const x=1\n', 'utf8').digest('hex');

    const cleanRes = runPostToolUseHook(
      {
        session_id: 'p7-fmt-clean',
        cwd: dir,
        tool_name: 'Edit',
        tool_input: { file_path: codeFile },
        tool_response: { success: true }
      },
      { cwd: dir, homeDir: dir, preEditHash: noChangeHash }
    );
    assert.equal(cleanRes.stdout, '');

    const fmtRes = runPostToolUseHook(
      {
        session_id: 'p7-fmt-mut',
        cwd: dir,
        tool_name: 'Edit',
        tool_input: { file_path: codeFile },
        tool_response: { success: true }
      },
      {
        cwd: dir,
        homeDir: dir,
        autoFormatOnSave: 'format',
        formatterRunner: (fp) => fs.writeFileSync(fp, 'export const x = 1;\n')
      }
    );
    assert.ok((fmtRes.stdout || '').includes('BO-FMT-02'));
    assert.ok((fmtRes.stdout || '').includes('re-read edited lines'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 7 Workstream C: BO-CLF-01 fires at 90% warn ratio, escalates once at >100%, and shows cliff badge in statusline', () => {
  const dir = makeTmpDir();
  try {
    // Gemini 3.1 Pro cliff = 200,000 -> 90% = 180,000
    const warn1 = runUserPromptSubmitHook(
      {
        session_id: 'p7-cliff',
        cwd: dir,
        model: 'gemini-3.1-pro',
        prompt: 'Check auth middleware',
        usage: { cache_read_input_tokens: 170_000, input_tokens: 12_000 }
      },
      { cwd: dir, homeDir: dir, persistState: true, nowMs: 1_000_000 }
    );
    assert.ok(warn1.detectorIds.includes('BO-CLF-01'));
    assert.ok((warn1.stdout || '').includes('182,000 tok'));

    // Same warn band should NOT re-nag
    const warn2 = runUserPromptSubmitHook(
      {
        session_id: 'p7-cliff',
        cwd: dir,
        model: 'gemini-3.1-pro',
        prompt: 'Also check session cache',
        usage: { cache_read_input_tokens: 175_000, input_tokens: 12_000 }
      },
      { cwd: dir, homeDir: dir, persistState: true, nowMs: 1_010_000 }
    );
    assert.equal(warn2.detectorIds.includes('BO-CLF-01'), false);

    // Crossing > 200,000 escalates once
    const cross = runUserPromptSubmitHook(
      {
        session_id: 'p7-cliff',
        cwd: dir,
        model: 'gemini-3.1-pro',
        prompt: 'Run integration checks',
        usage: { cache_read_input_tokens: 190_000, input_tokens: 15_000 }
      },
      { cwd: dir, homeDir: dir, persistState: true, nowMs: 1_020_000 }
    );
    assert.ok(cross.detectorIds.includes('BO-CLF-01'));
    assert.ok((cross.stdout || '').includes('Cliff Crossed'));

    // Model without cliff (gemini-4-neon -> cliffThresholdTokens: null) stays silent
    const noCliff = runUserPromptSubmitHook(
      {
        session_id: 'p7-no-cliff',
        cwd: dir,
        model: 'gemini-4-neon',
        prompt: 'Inspect parser',
        usage: { cache_read_input_tokens: 210_000, input_tokens: 5_000 }
      },
      { cwd: dir, homeDir: dir, persistState: true, nowMs: 1_030_000 }
    );
    assert.equal(noCliff.detectorIds.includes('BO-CLF-01'), false);

    // Statusline cliff badge
    const lineWarn = renderBurnoffStatusLine(
      { model: 'gemini-3.1-pro', usage: { cachedTokens: 170_000, promptTokens: 185_000 } },
      { cwd: dir, homeDir: dir }
    );
    assert.ok(lineWarn.includes('cliff: 185k/200k!'));

    const lineCross = renderBurnoffStatusLine(
      { model: 'gpt-5.4', usage: { cached_tokens: 260_000, input_tokens: 20_000 } },
      { cwd: dir, homeDir: dir }
    );
    assert.ok(lineCross.includes('cliff: 280k/272k 2x!'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 7 Workstream D: DET-05 detects divergent sibling prefixes and allows shared static prefixes', () => {
  const dir = makeTmpDir();
  try {
    const sharedPrefix =
      'You are performing a focused read-only codebase audit for burnoff guards and configuration handling. Return only verified file paths and line ranges. ';

    // Sibling 1 with shared prefix
    const s1 = runPreToolUseHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'p7-sub-ok',
        cwd: dir,
        tool_name: 'Agent',
        tool_input: {
          subagent_type: 'research',
          prompt: `${sharedPrefix}Analyze module A for error handling edge cases.`
        }
      },
      { cwd: dir, homeDir: dir, persistState: true, nowMs: 1_000_000 }
    );
    assert.equal(s1.verdict?.triggered, false);

    // Sibling 2 with identical >=64-char shared prefix & different tail
    const s2 = runPreToolUseHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'p7-sub-ok',
        cwd: dir,
        tool_name: 'Agent',
        tool_input: {
          subagent_type: 'research',
          prompt: `${sharedPrefix}Analyze module B for concurrency race conditions.`
        }
      },
      { cwd: dir, homeDir: dir, persistState: true, nowMs: 1_005_000 }
    );
    assert.equal(s2.verdict?.triggered, false);

    // Divergent sibling 2 in fresh session with front-loaded volatile header
    runPreToolUseHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'p7-sub-div',
        cwd: dir,
        tool_name: 'Agent',
        tool_input: {
          subagent_type: 'research',
          prompt: `${sharedPrefix}${'Analyze alpha module invariants and edge cases carefully. '.repeat(3)}`
        }
      },
      { cwd: dir, homeDir: dir, persistState: true, nowMs: 2_000_000 }
    );
    const div2 = runPreToolUseHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'p7-sub-div',
        cwd: dir,
        tool_name: 'Agent',
        tool_input: {
          subagent_type: 'research',
          prompt: `[task_id=job-982 timestamp=2026-11-28T02:00:00Z] Inspect completely different preamble and structure for beta module diagnostics across tests.`
        }
      },
      { cwd: dir, homeDir: dir, persistState: true, nowMs: 2_004_000 }
    );
    assert.equal(div2.verdict?.detectorId, 'DET-05');
    assert.equal(div2.verdict?.subType, 'DIVERGENT_SIBLING_PREFIX');
    assert.ok((div2.stdout || '').includes('token index 0'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 7 Workstream E: BO-TPM-01 warns on OpenAI rolling 60s cached+uncached TPM, tightens burst cap, and skips Anthropic', () => {
  const dir = makeTmpDir();
  try {
    const t1 = runUserPromptSubmitHook(
      {
        session_id: 'p7-openai',
        cwd: dir,
        model: 'gpt-5.6',
        prompt: 'Step 1',
        usage: { cache_read_input_tokens: 75_000, input_tokens: 10_000 }
      },
      { cwd: dir, homeDir: dir, persistState: true, nowMs: 3_000_000 }
    );
    assert.equal(t1.detectorIds.includes('BO-TPM-01'), false);

    // Second turn within 60s pushes rolling total to 170,000 >= 150,000 even though cached
    const t2 = runUserPromptSubmitHook(
      {
        session_id: 'p7-openai',
        cwd: dir,
        model: 'gpt-5.6',
        prompt: 'Step 2',
        usage: { cache_read_input_tokens: 80_000, input_tokens: 5_000 }
      },
      { cwd: dir, homeDir: dir, persistState: true, nowMs: 3_015_000 }
    );
    assert.ok(t2.detectorIds.includes('BO-TPM-01'));
    assert.ok((t2.stdout || '').includes('TPM rate limits'));

    // Statusline renders tpm badge for OpenAI
    const lineTpm = renderBurnoffStatusLine(
      { session_id: 'p7-openai', model: 'gpt-5.6', cwd: dir },
      { cwd: dir, homeDir: dir, nowMs: 3_020_000 }
    );
    assert.ok(lineTpm.includes('tpm: 170k/m!'));

    // OpenAI burst cap tightens from 4 -> 2 (3rd spawn within window triggers BURST_FANOUT)
    const pBase = 'Shared immutable instructions for parallel workers in OpenAI burst rate test. '.repeat(3);
    runPreToolUseHook(
      {
        session_id: 'p7-oai-burst',
        cwd: dir,
        model: 'gpt-5.6',
        tool_name: 'Agent',
        tool_input: { subagent_type: 'research', prompt: `${pBase} fileA` }
      },
      { cwd: dir, homeDir: dir, persistState: true, nowMs: 4_000_000 }
    );
    runPreToolUseHook(
      {
        session_id: 'p7-oai-burst',
        cwd: dir,
        model: 'gpt-5.6',
        tool_name: 'Agent',
        tool_input: { subagent_type: 'research', prompt: `${pBase} fileB` }
      },
      { cwd: dir, homeDir: dir, persistState: true, nowMs: 4_005_000 }
    );
    const thirdSpawn = runPreToolUseHook(
      {
        session_id: 'p7-oai-burst',
        cwd: dir,
        model: 'gpt-5.6',
        tool_name: 'Agent',
        tool_input: { subagent_type: 'research', prompt: `${pBase} fileC` }
      },
      { cwd: dir, homeDir: dir, persistState: true, nowMs: 4_010_000 }
    );
    assert.equal(thirdSpawn.verdict?.detectorId, 'DET-05');
    assert.equal(thirdSpawn.verdict?.subType, 'BURST_FANOUT');

    // Anthropic excludes cached reads from ITPM -> BO-TPM-01 must stay silent
    const claude1 = runUserPromptSubmitHook(
      {
        session_id: 'p7-claude',
        cwd: dir,
        model: 'claude-sonnet-4-6',
        prompt: 'Step 1',
        usage: { cache_read_input_tokens: 180_000, input_tokens: 5_000 }
      },
      { cwd: dir, homeDir: dir, persistState: true, nowMs: 5_000_000 }
    );
    assert.equal(claude1.detectorIds.includes('BO-TPM-01'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 7 Workstream F: BO-THK-01 warns on high thinking spend, 20-block lookback attribution & audit output work', () => {
  const dir = makeTmpDir();
  try {
    const thk = runUserPromptSubmitHook(
      {
        session_id: 'p7-thk',
        cwd: dir,
        model: 'claude-sonnet-4-6',
        prompt: 'Check test output',
        usage: {
          cache_read_input_tokens: 50_000,
          input_tokens: 1_000,
          output_tokens: 500,
          thinking_tokens: 4_800
        }
      },
      { cwd: dir, homeDir: dir, persistState: true, nowMs: 6_000_000 }
    );
    assert.ok(thk.detectorIds.includes('BO-THK-01'));
    assert.ok((thk.stdout || '').includes('Do NOT toggle reasoning effort mid-session'));

    const lineThk = renderBurnoffStatusLine(
      { session_id: 'p7-thk', model: 'claude-sonnet-4-6', cwd: dir },
      { cwd: dir, homeDir: dir, nowMs: 6_001_000 }
    );
    assert.ok(lineThk.includes('think: 4.8k'));

    // Attribution: Anthropic 20-block lookback + sub-threshold streak
    const attr = attributeUncachedTokens([
      {
        conv: 's-20b',
        idx: 0,
        model: 'claude-sonnet-4-6',
        freshInputTokens: 25_000,
        cacheReadTokens: 0,
        createdAt: '2026-11-28T01:00:00Z'
      },
      {
        conv: 's-20b',
        idx: 1,
        model: 'claude-sonnet-4-6',
        freshInputTokens: 28_000,
        cacheReadTokens: 0,
        contentBlocksSinceBreakpoint: 22,
        toolCallsInTurn: 21,
        createdAt: '2026-11-28T01:00:20Z'
      },
      { conv: 's-small', idx: 0, model: 'claude-sonnet-4-6', freshInputTokens: 300, cacheReadTokens: 0 },
      { conv: 's-small', idx: 1, model: 'claude-sonnet-4-6', freshInputTokens: 350, cacheReadTokens: 0 },
      { conv: 's-small', idx: 2, model: 'claude-sonnet-4-6', freshInputTokens: 400, cacheReadTokens: 0 }
    ]);

    assert.equal(attr.reconciliationDeltaTokens, 0);
    assert.equal(attr.buckets.unexplained_prefix_reset.truncationSummary.anthropic_20_block_lookback.calls, 1);
    assert.equal(attr.buckets.unexplained_prefix_reset.subBuckets.upstream_provider_eviction.calls, 1);
    assert.equal(attr.subThresholdSummary.sessions, 1);
    assert.equal(attr.subThresholdSummary.calls, 3);

    const formatted = formatAuditReport({
      totals: {
        sessions: 1,
        turns: 2,
        totalTokens: 60_000,
        cacheHitPct: 80,
        estimatedCostUsd: 0.25,
        thinkingTokens: 4_800,
        thinkingCostUsd: 0.072,
        thinkingCostSharePct: 28.8,
        cliffTurns: 0,
        rewindBranches: 0
      },
      uncachedAttribution: attr,
      ledger: { avoidedWriteUSD: 0, avoidedWriteTokens: 0 },
      sessions: []
    });
    assert.ok(formatted.includes('Thinking Spend : 4,800 tok'));
    assert.ok(formatted.includes('28.8%'));
    assert.ok(formatted.includes('anthropic_20_block_lookback'));
    assert.ok(formatted.includes('sub_threshold_prefix: 3 turns'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
