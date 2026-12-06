import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveModelRateCard } from '../src/config/pricing.mjs';
import { attributeUncachedTokens } from '../src/config/uncached-attribution.mjs';
import { formatAuditReport } from '../src/cli/audit.mjs';
import {
  scanVolatilePromptPatterns,
  runClaudeStartupAudit,
  runAntigravityStartupAudit
} from '../src/cli/startup-audit.mjs';
import { loadBurnoffPolicy, clearBurnoffPolicyCache } from '../src/config/policy.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';

function mkTempDir(prefix = 'burnoff-hygiene-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('WS1: Claude 5.5 models use 512 minCacheableTokens and attribute 700-token prefix resets accurately', () => {
  for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) {
    const card = resolveModelRateCard({ model });
    assert.equal(card.minCacheableTokens, 512, `${model} should have minCacheableTokens=512`);
  }
  assert.equal(resolveModelRateCard({ model: 'claude-sonnet-4-6' }).minCacheableTokens, 1024);
  assert.equal(resolveModelRateCard({ model: 'gemini-4-neon' }).minCacheableTokens, 4096);

  const t0 = 1_760_000_000;
  // 700-token prompt on Claude Sonnet 5.5: >= 512 so cacheable; < 5m cache drop -> unexplained_prefix_reset
  const res700 = attributeUncachedTokens([
    {
      conv: 'c-700',
      idx: 0,
      model: 'claude-sonnet-5-5',
      freshInputTokens: 700,
      cacheReadTokens: 0,
      start: t0
    },
    {
      conv: 'c-700',
      idx: 1,
      model: 'claude-sonnet-5-5',
      freshInputTokens: 750,
      cacheReadTokens: 0,
      start: t0 + 30
    }
  ]);
  assert.equal(res700.reconciliationDeltaTokens, 0);
  assert.equal(res700.buckets.unexplained_prefix_reset.calls, 1);
  assert.equal(res700.buckets.unexplained_prefix_reset.tokens, 750);

  // 400-token prompt on Claude Sonnet 5.5: < 512 so remains cold_start
  const res400 = attributeUncachedTokens([
    {
      conv: 'c-400',
      idx: 0,
      model: 'claude-sonnet-5-5',
      freshInputTokens: 400,
      cacheReadTokens: 0,
      start: t0
    },
    {
      conv: 'c-400',
      idx: 1,
      model: 'claude-sonnet-5-5',
      freshInputTokens: 450,
      cacheReadTokens: 0,
      start: t0 + 30
    }
  ]);
  assert.equal(res400.reconciliationDeltaTokens, 0);
  assert.equal(res400.buckets.cold_start.calls, 2);
  assert.equal(res400.buckets.unexplained_prefix_reset.calls, 0);
});

test('WS2: formatAuditReport surfaces Uncached Drivers, orchestratorThrash (#1638), and eviction advice while omitting zero-token buckets', () => {
  const rendered = formatAuditReport({
    totals: {
      sessions: 1,
      turns: 6,
      totalTokens: 120000,
      cacheHitPct: 40,
      estimatedCostUsd: 0.42,
      cliffTurns: 0,
      rewindBranches: 0
    },
    ledger: {
      avoidedWriteUSD: 0.05,
      avoidedWriteTokens: 10000
    },
    uncachedAttribution: {
      totalUncachedTokens: 75000,
      buckets: {
        cold_start: { calls: 1, tokens: 10000, sharePct: 13.3, estimatedUsd: 0.02 },
        idle_ttl_miss: { calls: 2, tokens: 30000, sharePct: 40.0, estimatedUsd: 0.12 },
        model_or_effort_switch: {
          calls: 2,
          tokens: 20000,
          sharePct: 26.7,
          estimatedUsd: 0.08,
          orchestratorThrash: {
            calls: 2,
            tokens: 20000,
            estimatedUsd: 0.08,
            issueRef: '#1638',
            guidance: 'Pin a homogeneous model during deep coding phases.'
          }
        },
        unexplained_prefix_reset: {
          calls: 2,
          tokens: 15000,
          sharePct: 20.0,
          estimatedUsd: 0.06,
          likelyCauses: ['dynamic tool-list mutation or /mcp reload'],
          subBuckets: {
            actionable_prefix_reset: { calls: 1, tokens: 8000, shareOfBucketPct: 53.3, estimatedUsd: 0.03 },
            upstream_provider_eviction: {
              calls: 1,
              tokens: 7000,
              shareOfBucketPct: 46.7,
              estimatedUsd: 0.03,
              advice: 'Upstream Gemini 4 serving eviction detected; do not run /compact.'
            }
          }
        },
        compaction_rebuild: { calls: 0, tokens: 0, sharePct: 0, estimatedUsd: 0 }
      }
    },
    sessions: []
  });

  assert.match(rendered, /Uncached Drivers:/);
  assert.match(rendered, /idle_ttl_miss: 2 calls, 30,000 tok \(40%, ~\$0\.12\)/);
  assert.match(
    rendered,
    /Provider Quirk : Orchestrator\/model ping-pong thrash \(#1638\): 2 calls, 20,000 uncached tok/
  );
  assert.match(rendered, /model_or_effort_switch: 2 calls, 20,000 tok/);
  assert.match(rendered, /unexplained_prefix_reset \(actionable\): 1 calls, 8,000 tok/);
  assert.match(rendered, /unexplained_prefix_reset \(upstream eviction\): 1 calls, 7,000 tok/);
  assert.match(rendered, /Upstream Gemini 4 serving eviction detected/);
  assert.doesNotMatch(rendered, /compaction_rebuild:/);
});

test('WS3: BO-CFG-11 detects volatile prompt templates, imperative timestamp rules, and SessionStart hooks without false positives', () => {
  const cleanMd = [
    '# Coding Rules',
    '- Never inject timestamps or UUIDs into system prompts because it breaks cache reuse.',
    '- Avoid putting {{timestamp}} in static headers.',
    '```js',
    'const sample = `${Date.now()}`;',
    '```'
  ].join('\n');
  assert.equal(scanVolatilePromptPatterns(cleanMd).matched, false);

  const dirtyMd = ['# Rules', 'Always prepend the current timestamp to every prompt turn.'].join('\n');
  const dirtyScan = scanVolatilePromptPatterns(dirtyMd);
  assert.equal(dirtyScan.matched, true);
  assert.equal(dirtyScan.findings[0].lineNumber, 2);
  assert.equal(dirtyScan.findings[0].patternKind, 'volatile_instruction');

  const tmp = mkTempDir('burnoff-bo-cfg-11-');
  try {
    const homeDir = path.join(tmp, 'home');
    const cwd = path.join(tmp, 'ws');
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(cwd, '.agents', 'rules'), { recursive: true });

    fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), '# Rules\nContext header: {{timestamp}}\n', 'utf8');
    fs.writeFileSync(
      path.join(cwd, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          SessionStart: [{ hooks: [{ type: 'command', command: 'date +%s' }] }]
        }
      }),
      'utf8'
    );

    const claudeReport = runClaudeStartupAudit({ homeDir, cwd });
    const claudeCfg11 = claudeReport.lints.filter((l) => l.ruleId === 'BO-CFG-11');
    assert.equal(claudeCfg11.length, 2);
    assert.equal(claudeReport.claudeCode.checks.volatilePrefix.status, 'warn');

    // Antigravity: on-demand rule with {{uuid}} must NOT trigger, always-on GEMINI.md with {{now}} MUST trigger
    fs.writeFileSync(
      path.join(cwd, '.agents', 'rules', 'on-demand.md'),
      '---\ntrigger: model_decision\n---\nInject {{uuid}} when generating mocks.\n',
      'utf8'
    );
    fs.writeFileSync(path.join(cwd, 'GEMINI.md'), '# Workspace\nSession time: {{now}}\n', 'utf8');

    const agReport = runAntigravityStartupAudit({ homeDir, cwd });
    const agCfg11 = agReport.lints.filter((l) => l.ruleId === 'BO-CFG-11');
    assert.equal(agCfg11.length, 1);
    assert.match(agCfg11[0].file, /GEMINI\.md$/);
    assert.equal(agReport.antigravity.checks.volatilePrefix.status, 'warn');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('WS4: DET-05 subagent fan-out guard emits advisory on 5th burst spawn / oversized prompt, honors deny mode, and expires old spawns', () => {
  const tmp = mkTempDir('burnoff-det05-');
  try {
    const cwd = path.join(tmp, 'ws');
    const homeDir = path.join(tmp, 'home');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    clearBurnoffPolicyCache();

    const defaults = loadBurnoffPolicy(cwd);
    assert.equal(defaults.guards.subagentFanoutEnabled, true);
    assert.equal(defaults.guards.subagentFanoutAction, 'advisory');
    assert.equal(defaults.guards.subagentMaxBurstCount, 4);
    assert.equal(defaults.guards.subagentBurstWindowSec, 60);
    assert.equal(defaults.guards.subagentMaxPromptChars, 8000);

    const baseTs = 1_760_000_000_000;
    // Spawns 1..4 within 60s -> clean allow (no advisory)
    for (let i = 0; i < 4; i++) {
      const res = runPreToolUseHook(
        {
          session_id: 's-burst',
          cwd,
          tool_name: 'Task',
          tool_input: { prompt: `Inspect module ${i}` }
        },
        { homeDir, effectiveMode: 'auto', nowMs: baseTs + i * 1000 }
      );
      assert.equal(res.exitCode, 0);
      assert.equal(res.verdict.triggered, false);
    }

    // 5th spawn within 60s -> DET-05 advisory (allow + additionalContext)
    const fifth = runPreToolUseHook(
      {
        session_id: 's-burst',
        cwd,
        tool_name: 'Agent',
        tool_input: { prompt: 'Inspect module 4' }
      },
      { homeDir, effectiveMode: 'auto', nowMs: baseTs + 5000 }
    );
    assert.equal(fifth.exitCode, 0);
    assert.equal(fifth.verdict.triggered, true);
    assert.equal(fifth.verdict.detectorId, 'DET-05');
    assert.equal(fifth.verdict.decision, 'allow');
    assert.equal(fifth.verdict.subType, 'BURST_FANOUT');
    const parsedFifth = JSON.parse(fifth.stdout);
    assert.equal(parsedFifth.hookSpecificOutput.permissionDecision, undefined);
    assert.match(parsedFifth.hookSpecificOutput.additionalContext, /DET-05 Subagent Fan-Out Guard/);

    // After burst window expires (+65s), small prompt succeeds cleanly again
    const expiredWin = runPreToolUseHook(
      {
        session_id: 's-burst',
        cwd,
        tool_name: 'Task',
        tool_input: { prompt: 'Fresh slice after cooldown' }
      },
      { homeDir, effectiveMode: 'auto', nowMs: baseTs + 70_000 }
    );
    assert.equal(expiredWin.exitCode, 0);
    assert.equal(expiredWin.verdict.triggered, false);

    // Oversized prompt (> 8,000 chars) on Antigravity invoke_subagent -> advisory with reason
    const hugePrompt = 'x'.repeat(8500);
    const agRes = runPreToolUseHook(
      {
        conversationId: 's-ag-big',
        workspacePaths: [cwd],
        toolCall: {
          name: 'invoke_subagent',
          args: { Prompt: hugePrompt }
        }
      },
      { client: 'antigravity', effectiveMode: 'auto', homeDir, nowMs: baseTs }
    );
    assert.equal(agRes.exitCode, 0);
    const agJson = JSON.parse(agRes.stdout);
    assert.equal(agJson.decision, 'allow');
    assert.match(agJson.reason, /DET-05 Subagent Fan-Out Guard/);

    // Deny mode via .burnoff.yaml blocks oversized prompt with exitCode 2
    fs.writeFileSync(
      path.join(cwd, '.burnoff.yaml'),
      'guards:\n  subagentFanoutAction: deny\n  subagentMaxPromptChars: 1000\n',
      'utf8'
    );
    clearBurnoffPolicyCache();
    const denied = runPreToolUseHook(
      {
        session_id: 's-deny',
        cwd,
        tool_name: 'Task',
        tool_input: { prompt: 'y'.repeat(1200) }
      },
      { homeDir, nowMs: baseTs }
    );
    assert.equal(denied.exitCode, 2);
    assert.equal(denied.verdict.detectorId, 'DET-05');
    assert.equal(denied.verdict.decision, 'deny');
    assert.match(denied.stderr, /DET-05 Subagent Fan-Out Guard/);
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
