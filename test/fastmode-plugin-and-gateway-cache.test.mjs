/**
 * @file test/prompt-caching-wave2.test.mjs
 * Tests for Wave 2 prompt-caching upgrades:
 * - #1: Fast mode telemetry parsing, streamKey attribution + BO-MOD-02 FAST_MODE_HEADER_SWITCH
 * - #4: MCP/LSP plugin toolset fingerprint (MCP_PLUGIN_TOGGLE) & /cd move (CWD_SESSION_MOVE)
 * - #13: Thinking config fingerprint (THINKING_CONFIG_SWITCH)
 * - #14: Custom gateway zero-cache diagnostics (BO-GW-01 GATEWAY_USAGE_DROPPED / GATEWAY_CACHE_CONTROL_STRIPPED)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseClaudeCodeJsonl } from '../src/storage/jsonl-parser.mjs';
import { attributeUncachedTokens } from '../src/config/uncached-attribution.mjs';
import {
  resolveCustomGatewayBaseUrl,
  resolveObservedFastMode,
  computePluginToolsetFingerprint,
  computeThinkingConfigFingerprint,
  evaluatePrefixIntegrity
} from '../src/guards/prefix-guard.mjs';
import { evaluateUserPromptSubmit } from '../src/guards/prompt-guard.mjs';
import { detectGatewayCacheDiagnostics, auditClaudeSessions, formatAuditReport } from '../src/cli/audit.mjs';

function makeTmpDir(prefix = 'burnoff-wave2-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), 'utf8');
}

// ============================================================================
// Wave 2 (#1): Fast mode parsing, attribution, and BO-MOD-02 FAST_MODE_HEADER_SWITCH
// ============================================================================

test('#1 parseClaudeCodeJsonl extracts speed, serviceTier, stopReason, requestedModel, promptCacheRequested, fallbackCredit, hasCacheUsageFields', () => {
  const lines = [
    JSON.stringify({
      type: 'user',
      uuid: 'u1',
      message: { role: 'user', content: 'Hello' }
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      requestedModel: 'claude-opus-4-6',
      promptCacheRequested: true,
      message: {
        id: 'msg-1',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        stop_reason: 'max_tokens',
        content: [{ type: 'text', text: 'Done' }],
        usage: {
          input_tokens: 150,
          output_tokens: 4096,
          cache_read_input_tokens: 12000,
          cache_creation_input_tokens: 0,
          speed: 'fast',
          service_tier: 'priority',
          fallback_credit: true
        }
      }
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a2',
      parentUuid: 'a1',
      message: {
        id: 'msg-2',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Ok' }],
        usage: {
          input_tokens: 5500,
          output_tokens: 100
        }
      }
    })
  ];

  const parsed = parseClaudeCodeJsonl(lines);
  assert.equal(parsed.steps.length, 3);
  const step1 = parsed.steps[1];
  assert.equal(step1.speed, 'fast');
  assert.equal(step1.serviceTier, 'priority');
  assert.equal(step1.stopReason, 'max_tokens');
  assert.equal(step1.requestedModel, 'claude-opus-4-6');
  assert.equal(step1.promptCacheRequested, true);
  assert.equal(step1.fallbackCredit, true);
  assert.equal(step1.hasCacheUsageFields, true);

  const step2 = parsed.steps[2];
  assert.equal(step2.hasCacheUsageFields, false);
  assert.equal(step2.speed, null);
  assert.equal(step2.stopReason, 'end_turn');

  const recent = parsed.genMetadata?.recentTurns || [];
  assert.equal(recent[0].speed, 'fast');
  assert.equal(recent[0].serviceTier, 'priority');
  assert.equal(recent[0].fallbackCredit, true);
  assert.equal(recent[1].hasCacheUsageFields, false);
});

test('#1 attributeUncachedTokens splits streamKey on fast mode, keeps 0 reconciliation delta, and tracks fastModeSwitches', () => {
  const t0 = 1_700_000_000;
  const calls = [
    {
      conv: 's-fast',
      idx: 0,
      model: 'claude-opus-4-6',
      speed: 'standard',
      freshInputTokens: 500,
      cacheCreationTokens: 20000,
      cacheReadTokens: 0,
      timestampSec: t0
    },
    {
      conv: 's-fast',
      idx: 1,
      model: 'claude-opus-4-6',
      speed: 'fast',
      freshInputTokens: 300,
      cacheCreationTokens: 20500,
      cacheReadTokens: 0,
      timestampSec: t0 + 15
    },
    {
      conv: 's-fast',
      idx: 2,
      model: 'claude-opus-4-6',
      speed: 'fast',
      freshInputTokens: 120,
      cacheCreationTokens: 0,
      cacheReadTokens: 20800,
      timestampSec: t0 + 30
    }
  ];

  const res = attributeUncachedTokens(calls);
  assert.equal(res.reconciliationDeltaTokens, 0);
  assert.equal(res.buckets.model_or_effort_switch.calls, 1);
  assert.equal(res.buckets.model_or_effort_switch.tokens, 20800);
  assert.ok(res.buckets.model_or_effort_switch.fastModeSwitches);
  assert.equal(res.buckets.model_or_effort_switch.fastModeSwitches.calls, 1);
  assert.equal(res.buckets.model_or_effort_switch.fastModeSwitches.tokens, 20800);
  assert.equal(res.providerQuirks.fast_mode_switches.calls, 1);
});

test('#1 resolveObservedFastMode and evaluateUserPromptSubmit emit BO-MOD-02 FAST_MODE_HEADER_SWITCH on first activation only, without BO-PFX-01 false positive', () => {
  const tmp = makeTmpDir();
  try {
    const cwd = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    const breakerPath = path.join(tmp, 'breaker.json');
    const transcriptPath = path.join(tmp, 'sess.jsonl');
    fs.mkdirSync(cwd, { recursive: true });
    writeJson(path.join(homeDir, '.claude', 'settings.json'), { fastMode: false });

    assert.equal(resolveObservedFastMode({}, { cwd, homeDir }), 'standard');

    const t0 = 1_700_000_000_000;
    const turn1 = evaluateUserPromptSubmit(
      {
        session_id: 's-fast-hook',
        cwd,
        prompt: 'Turn 1 standard speed',
        model: 'claude-opus-4-6',
        usage: { input_tokens: 100, cache_read_input_tokens: 25000, speed: 'standard' },
        timestamp: t0
      },
      { cwd, homeDir, breakerStatePath: breakerPath, persistState: true }
    );
    assert.equal(turn1.detectorIds.includes('BO-MOD-02'), false);

    // Turn 2 switches to fast via transcript tail and drops cache_read to 0 (should NOT double-fire BO-PFX-01)
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 26000, cache_read_input_tokens: 0, speed: 'fast' }
        }
      }) + '\n',
      'utf8'
    );

    const turn2 = evaluateUserPromptSubmit(
      {
        session_id: 's-fast-hook',
        cwd,
        prompt: 'Turn 2 fast speed',
        model: 'claude-opus-4-6',
        transcript_path: transcriptPath,
        usage: { input_tokens: 26000, cache_read_input_tokens: 0 },
        timestamp: t0 + 10_000
      },
      { cwd, homeDir, breakerStatePath: breakerPath, persistState: true }
    );
    assert.ok(turn2.detectorIds.includes('BO-MOD-02'));
    assert.ok(turn2.stdout.includes('Fast Mode First Activation'));
    assert.equal(turn2.detectorIds.includes('BO-PFX-01'), false);

    // Turn 3 via settings.fastMode = false flips back fast -> standard. The fast-mode header stays on for the
    // rest of the conversation and speed is not part of the cache key, so this toggle keeps the cache.
    writeJson(path.join(cwd, '.claude', 'settings.local.json'), { fastMode: false });
    const turn3 = evaluateUserPromptSubmit(
      {
        session_id: 's-fast-hook',
        cwd,
        prompt: 'Turn 3 back to standard',
        model: 'claude-opus-4-6',
        timestamp: t0 + 20_000
      },
      { cwd, homeDir, breakerStatePath: breakerPath, persistState: true }
    );
    assert.equal(/FAST_MODE|Fast Mode/.test(turn3.stdout), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// Wave 2 (#4): MCP/LSP plugin toolset fingerprint & /cd CWD session move
// ============================================================================

test('#4 computePluginToolsetFingerprint tracks MCP/LSP plugins, excludes skill/theme plugins, and triggers MCP_PLUGIN_TOGGLE + CWD_SESSION_MOVE', () => {
  const tmp = makeTmpDir();
  try {
    const cwdA = path.join(tmp, 'repo-a');
    const cwdB = path.join(tmp, 'repo-b');
    const homeDir = path.join(tmp, 'home');
    fs.mkdirSync(cwdA, { recursive: true });
    fs.mkdirSync(cwdB, { recursive: true });

    const mcpPluginDir = path.join(tmp, 'plugins', 'my-mcp');
    const lspPluginDir = path.join(tmp, 'plugins', 'my-lsp');
    const skillPluginDir = path.join(tmp, 'plugins', 'commit-skills');
    const themePluginDir = path.join(tmp, 'plugins', 'nord-theme');

    writeJson(path.join(mcpPluginDir, '.mcp.json'), { mcpServers: { docs: { command: 'node' } } });
    writeJson(path.join(lspPluginDir, '.lsp.json'), { typescript: { command: 'typescript-language-server' } });
    writeJson(path.join(skillPluginDir, '.claude-plugin', 'plugin.json'), {
      name: 'commit-skills',
      skills: ['./skills']
    });
    writeJson(path.join(themePluginDir, '.claude-plugin', 'plugin.json'), { name: 'nord-theme' });

    writeJson(path.join(homeDir, '.claude', 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: {
        'my-mcp@local': [{ installPath: mcpPluginDir }],
        'my-lsp@local': [{ installPath: lspPluginDir }],
        'commit-skills@local': [{ installPath: skillPluginDir }],
        'nord-theme@local': [{ installPath: themePluginDir }]
      }
    });

    writeJson(path.join(homeDir, '.claude', 'settings.json'), {
      enabledPlugins: {
        'my-mcp@local': true,
        'commit-skills@local': true
      }
    });

    const fp1 = computePluginToolsetFingerprint(cwdA, homeDir);
    assert.ok(fp1.includes('my-mcp@local:mcp'));
    assert.equal(fp1.includes('commit-skills'), false);

    // Toggling a theme/skill-only plugin must NOT alter fingerprint or trigger BO-MOD-02
    writeJson(path.join(cwdA, '.claude', 'settings.json'), {
      enabledPlugins: {
        'nord-theme@local': true
      }
    });
    const fpSkillOnly = computePluginToolsetFingerprint(cwdA, homeDir);
    assert.equal(fpSkillOnly, fp1);

    const turn1 = evaluatePrefixIntegrity({ cwd: cwdA, homeDir, nowMs: 1000 });
    const turn2Skill = evaluatePrefixIntegrity({
      prior: { ...turn1.nextStatePatch, promptCount: 1, lastTurnAtMs: 1000 },
      cwd: cwdA,
      homeDir,
      nowMs: 2000
    });
    assert.equal(
      turn2Skill.findings.some((f) => f.subType === 'MCP_PLUGIN_TOGGLE'),
      false
    );

    // Enabling an LSP plugin (plus an uninstalled fallback *-lsp ID) triggers MCP_PLUGIN_TOGGLE
    writeJson(path.join(cwdA, '.claude', 'settings.local.json'), {
      enabledPlugins: {
        'my-lsp@local': true,
        'pyright-lsp@official': true
      }
    });
    const turn3Lsp = evaluatePrefixIntegrity({
      prior: { ...turn2Skill.nextStatePatch, promptCount: 2, lastTurnAtMs: 2000 },
      cwd: cwdA,
      homeDir,
      nowMs: 3000
    });
    assert.ok(turn3Lsp.findings.some((f) => f.detectorId === 'BO-MOD-02' && f.subType === 'MCP_PLUGIN_TOGGLE'));

    // Moving working directory (/cd) triggers CWD_SESSION_MOVE
    const turn4Cd = evaluatePrefixIntegrity({
      prior: { ...turn3Lsp.nextStatePatch, promptCount: 3, lastTurnAtMs: 3000 },
      cwd: cwdB,
      homeDir,
      nowMs: 4000
    });
    assert.ok(turn4Cd.findings.some((f) => f.detectorId === 'BO-MOD-02' && f.subType === 'CWD_SESSION_MOVE'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// Wave 2 (#13): Thinking-config toggles (THINKING_CONFIG_SWITCH)
// ============================================================================

test('#13 computeThinkingConfigFingerprint triggers BO-MOD-02 THINKING_CONFIG_SWITCH on alwaysThinkingEnabled or MAX_THINKING_TOKENS change', () => {
  const tmp = makeTmpDir();
  try {
    const cwd = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    writeJson(path.join(homeDir, '.claude', 'settings.json'), {
      alwaysThinkingEnabled: true,
      env: { MAX_THINKING_TOKENS: '16000' }
    });

    const fp1 = computeThinkingConfigFingerprint({ cwd, homeDir, env: {} });
    assert.equal(fp1, 'thinking:always=true|max=16000');

    const turn1 = evaluatePrefixIntegrity({ cwd, homeDir, env: {}, nowMs: 1000 });
    const prior1 = { ...turn1.nextStatePatch, promptCount: 1, lastTurnAtMs: 1000 };

    // Toggle alwaysThinkingEnabled off in local settings
    writeJson(path.join(cwd, '.claude', 'settings.local.json'), {
      alwaysThinkingEnabled: false
    });
    const turn2 = evaluatePrefixIntegrity({ prior: prior1, cwd, homeDir, env: {}, nowMs: 2000 });
    assert.ok(turn2.findings.some((f) => f.detectorId === 'BO-MOD-02' && f.subType === 'THINKING_CONFIG_SWITCH'));

    // Change MAX_THINKING_TOKENS via env override
    const prior2 = { ...turn2.nextStatePatch, promptCount: 2, lastTurnAtMs: 2000 };
    const turn3 = evaluatePrefixIntegrity({
      prior: prior2,
      cwd,
      homeDir,
      env: { MAX_THINKING_TOKENS: '8000' },
      nowMs: 3000
    });
    assert.ok(turn3.findings.some((f) => f.detectorId === 'BO-MOD-02' && f.subType === 'THINKING_CONFIG_SWITCH'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// Wave 2 (#14): Gateway zero-cache diagnostics (BO-GW-01)
// ============================================================================

test('#14 evaluatePrefixIntegrity emits BO-GW-01 GATEWAY_USAGE_DROPPED and GATEWAY_CACHE_CONTROL_STRIPPED and resets on hit', () => {
  const customEnv = { ANTHROPIC_BASE_URL: 'https://proxy.internal.example/anthropic' };
  assert.equal(resolveCustomGatewayBaseUrl({ env: customEnv }), 'https://proxy.internal.example/anthropic');
  assert.equal(resolveCustomGatewayBaseUrl({ env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } }), '');

  // Case A: usage fields dropped across 3 turns >= 4096 tok
  let prior = null;
  let lastEval = null;
  for (let i = 1; i <= 3; i += 1) {
    lastEval = evaluatePrefixIntegrity({
      prior,
      env: customEnv,
      nowMs: i * 1000,
      event: { usage: { input_tokens: 6000, output_tokens: 200 } }
    });
    prior = { ...lastEval.nextStatePatch, promptCount: i, lastTurnAtMs: i * 1000 };
    if (i < 3) {
      assert.equal(
        lastEval.findings.some((f) => f.detectorId === 'BO-GW-01'),
        false
      );
    }
  }
  assert.ok(lastEval.findings.some((f) => f.detectorId === 'BO-GW-01' && f.subType === 'GATEWAY_USAGE_DROPPED'));

  // Cache hit resets streak
  const hitEval = evaluatePrefixIntegrity({
    prior,
    env: customEnv,
    nowMs: 4000,
    event: { usage: { input_tokens: 200, cache_read_input_tokens: 5800, cache_creation_input_tokens: 0 } }
  });
  assert.equal(hitEval.nextStatePatch.gatewayZeroCacheStreak, 0);

  // Case B: cache fields present as explicit 0s -> GATEWAY_CACHE_CONTROL_STRIPPED
  let priorB = { ...hitEval.nextStatePatch, promptCount: 4, lastTurnAtMs: 4000 };
  let evalB = null;
  for (let i = 5; i <= 7; i += 1) {
    evalB = evaluatePrefixIntegrity({
      prior: priorB,
      env: customEnv,
      nowMs: i * 1000,
      event: {
        promptCacheRequested: true,
        usage: {
          input_tokens: 7500,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0
        }
      }
    });
    priorB = { ...evalB.nextStatePatch, promptCount: i, lastTurnAtMs: i * 1000 };
  }
  assert.ok(evalB.findings.some((f) => f.detectorId === 'BO-GW-01' && f.subType === 'GATEWAY_CACHE_CONTROL_STRIPPED'));

  // First-party API URL never emits BO-GW-01
  let priorC = null;
  for (let i = 1; i <= 4; i += 1) {
    const ev = evaluatePrefixIntegrity({
      prior: priorC,
      env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' },
      nowMs: i * 1000,
      event: { usage: { input_tokens: 8000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }
    });
    assert.equal(
      ev.findings.some((f) => f.detectorId === 'BO-GW-01'),
      false
    );
    priorC = { ...ev.nextStatePatch, promptCount: i, lastTurnAtMs: i * 1000 };
  }
});

test('#14 + #1 auditClaudeSessions and formatAuditReport surface BO-GW-01 gatewayDiagnostics and fast_mode_switches', () => {
  const tmp = makeTmpDir();
  try {
    const jsonlPath = path.join(tmp, 'gw-and-fast.jsonl');
    const lines = [
      // 3 turns with custom gateway dropping cache fields (and fast/standard toggle)
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        promptCacheRequested: true,
        message: {
          id: 'm1',
          role: 'assistant',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 12000, output_tokens: 100, speed: 'standard' }
        }
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a2',
        parentUuid: 'a1',
        message: {
          id: 'm2',
          role: 'assistant',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 13000, output_tokens: 100, speed: 'fast' }
        }
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a3',
        parentUuid: 'a2',
        message: {
          id: 'm3',
          role: 'assistant',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 14000, output_tokens: 100, speed: 'fast' }
        }
      })
    ];
    fs.writeFileSync(jsonlPath, lines.join('\n') + '\n', 'utf8');

    const report = auditClaudeSessions({
      sessionPath: jsonlPath,
      homeDir: tmp,
      readOnly: true,
      env: { ANTHROPIC_BASE_URL: 'https://gateway.corp.local/v1' }
    });

    assert.ok(Array.isArray(report.gatewayDiagnostics));
    assert.equal(report.gatewayDiagnostics.length, 1);
    assert.equal(report.gatewayDiagnostics[0].ruleId, 'BO-GW-01');
    assert.equal(report.gatewayDiagnostics[0].subType, 'GATEWAY_USAGE_DROPPED');
    assert.equal(report.gatewayDiagnostics[0].consecutiveZeroCacheTurns, 3);

    const formatted = formatAuditReport(report);
    assert.ok(formatted.includes('Gateway Audit  : [BO-GW-01] GATEWAY_USAGE_DROPPED'));
    assert.ok(formatted.includes('fast_mode_switches'));

    // Also test detectGatewayCacheDiagnostics with stripped cache_control (explicit 0 fields)
    const stripped = detectGatewayCacheDiagnostics({
      sessions: [
        {
          sessionId: 's-stripped',
          client: 'claude-code',
          steps: [
            { totalPromptTokens: 6000, cacheReadTokens: 0, cacheCreationTokens: 0, hasCacheUsageFields: true },
            { totalPromptTokens: 6500, cacheReadTokens: 0, cacheCreationTokens: 0, hasCacheUsageFields: true },
            { totalPromptTokens: 7000, cacheReadTokens: 0, cacheCreationTokens: 0, hasCacheUsageFields: true }
          ]
        }
      ],
      env: { ANTHROPIC_BASE_URL: 'https://router.example.com' }
    });
    assert.equal(stripped.length, 1);
    assert.equal(stripped[0].subType, 'GATEWAY_CACHE_CONTROL_STRIPPED');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
