import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectHarnessQuirks } from '../src/config/harness-quirks.mjs';
import { formatAuditReport } from '../src/cli/audit.mjs';
import { renderBurnoffStatusLine } from '../scripts/burnoff-statusline.mjs';

test('P1 Rank 5: detectHarnessQuirks detects BO-HAB-01..06 accurately without false positives', () => {
  const res = detectHarnessQuirks({
    antigravityVersion: '1.5.18',
    env: { AG_CLI_AUTO_COMPACT_OVERRIDE: '512000' },
    hookPayloads: [{ userMessage: '/compact' }],
    geminiMdBytes: 40_000,
    sessions: [
      {
        sessionId: 'sess-xhigh',
        modelId: 'gemini-4-hydrogen',
        trajectoryType: 22,
        steps: [
          {
            stepIndex: 1,
            model: 'gemini-4-hydrogen',
            thinkingLevel: 'xhigh',
            errorText: 'INVALID_ARGUMENT (code 400): Thinking level is unsupported: THINKING_LEVEL_XHIGH'
          }
        ]
      },
      {
        sessionId: 'sess-orch',
        modelId: 'orchestrator-carbon',
        steps: [
          {
            stepIndex: 1,
            model: 'gemini-pro-orchestrator-carbon',
            label: 'Orchestrator (Carbon)',
            freshInputTokens: 20_000,
            cacheReadTokens: 0
          },
          { stepIndex: 2, model: 'gemini-3.8-flash', freshInputTokens: 255_000, cacheReadTokens: 0 },
          {
            stepIndex: 3,
            model: 'gemini-4-neon',
            hadCompactionBefore: true,
            freshInputTokens: 40_000,
            cacheReadTokens: 0,
            errorText: 'HTTP 429 RESOURCE_EXHAUSTED'
          },
          { stepIndex: 4, model: 'gemini-4-neon', status: 429, errorText: '429 rate_limit' },
          { stepIndex: 5, model: 'gemini-4-neon', status: 429, errorText: '429 rate_limit' }
        ]
      }
    ]
  });

  assert.equal(res.byRuleId['BO-HAB-01'], 1);
  assert.equal(res.byRuleId['BO-HAB-02'], 1);
  assert.equal(res.byRuleId['BO-HAB-03'], 2);
  assert.equal(res.byRuleId['BO-HAB-04'], 2);
  assert.equal(res.byRuleId['BO-HAB-05'], 1);
  assert.equal(res.byRuleId['BO-HAB-06'], 1);

  const formatted = formatAuditReport({
    totals: {
      sessions: 2,
      turns: 6,
      totalTokens: 340_000,
      cacheHitPct: 0,
      estimatedCostUsd: 1.2,
      cliffTurns: 0,
      rewindBranches: 0
    },
    ledger: { avoidedWriteUSD: 0, avoidedWriteTokens: 0 },
    harnessQuirks: res,
    sessions: []
  });
  assert.match(formatted, /Harness Quirk\s+: \[BO-HAB-01\]/);
  assert.match(formatted, /Harness Quirk\s+: \[BO-HAB-06\]/);
  assert.equal(formatted.includes('\u2014'), false);

  // Clean session without 429s, without xhigh errors, and without >256k override triggers 0 findings
  const clean = detectHarnessQuirks({
    geminiMdBytes: 40_000,
    sessions: [
      {
        sessionId: 'sess-clean',
        modelId: 'gemini-4-hydrogen',
        trajectoryType: 4,
        steps: [
          {
            stepIndex: 1,
            model: 'gemini-4-hydrogen',
            thinkingLevel: 'high',
            freshInputTokens: 10_000,
            cacheReadTokens: 50_000
          },
          { stepIndex: 2, model: 'gemini-4-hydrogen', status: 429, errorText: '429 transient' },
          { stepIndex: 3, model: 'gemini-4-hydrogen', status: 200 }
        ]
      }
    ]
  });
  // BO-HAB-06 requires 429 error paired with bloated GEMINI.md; single transient 429 does NOT trigger BO-HAB-03 (<3 consecutive)
  assert.equal(clean.byRuleId['BO-HAB-01'] ?? 0, 0);
  assert.equal(clean.byRuleId['BO-HAB-02'] ?? 0, 0);
  assert.equal(clean.byRuleId['BO-HAB-03'] ?? 0, 0);
  assert.equal(clean.byRuleId['BO-HAB-04'] ?? 0, 0);
  assert.equal(clean.byRuleId['BO-HAB-05'] ?? 0, 0);
  assert.equal(clean.byRuleId['BO-HAB-06'], 1);
});

test('P1 Rank 5 statusline: renders normalized hit% and Antigravity 256K clamp distance cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-p1-status-'));
  try {
    // Baseline unchanged
    assert.equal(
      renderBurnoffStatusLine({}, { cwd: tmpDir, homeDir: tmpDir }),
      'burnoff | 7d saved: 0 tok | guards: 0'
    );

    // Anthropic exclusive schema -> 75% hit
    const claudeLine = renderBurnoffStatusLine(
      {
        model: { id: 'claude-sonnet-5-5' },
        context_window: {
          used_percentage: 42,
          current_usage: {
            input_tokens: 5_000,
            cache_creation_input_tokens: 15_000,
            cache_read_input_tokens: 60_000
          }
        }
      },
      { cwd: tmpDir, homeDir: tmpDir }
    );
    assert.equal(claudeLine, 'burnoff | 7d saved: 0 tok | guards: 0 | ctx: 42% | hit: 75%');

    // Gemini inclusive schema on Antigravity >= 80% of 256K -> shows hit% and clamp: 238k/256k
    const agNearClamp = renderBurnoffStatusLine(
      {
        client: 'antigravity',
        model: { id: 'gemini-4-neon' },
        context_window: {
          current_usage: {
            promptTokenCount: 238_000,
            cachedContentTokenCount: 190_400
          }
        }
      },
      { cwd: tmpDir, homeDir: tmpDir }
    );
    assert.equal(agNearClamp, 'burnoff | 7d saved: 0 tok | guards: 0 | hit: 80% | clamp: 238k/256k');

    // Below 80% clamp threshold (180k < 204.8k) -> omits clamp
    const agBelowClamp = renderBurnoffStatusLine(
      {
        client: 'antigravity',
        model: { id: 'gemini-4-neon' },
        context_window: {
          current_usage: {
            promptTokenCount: 180_000,
            cachedContentTokenCount: 144_000
          }
        }
      },
      { cwd: tmpDir, homeDir: tmpDir }
    );
    assert.equal(agBelowClamp, 'burnoff | 7d saved: 0 tok | guards: 0 | hit: 80%');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
