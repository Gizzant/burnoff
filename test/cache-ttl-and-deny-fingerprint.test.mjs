/**
 * @file test/prompt-caching-wave1.test.mjs
 * Tests for Wave 1 prompt-caching upgrades:
 * - #6: Live TTL resolution + silent 1h -> 5m downgrade (BO-TTL-03, BO-TTL-01, BO-TTL-02)
 * - #3: Bare-tool permissions.deny mid-session fingerprint (BO-MOD-02 DENY_RULE_TOOLSET_CHANGE)
 * - #9: Static third-party hook bloat & exit-2 PostToolUse audit (BO-CFG-20)
 * - #7: Caching env vars & 1h TTL audit (BO-CFG-23) + idleGapsOver5m7d telemetry
 * - #10: cch= billing-hash redaction + BO-SEC-09 self-transcript read advisory
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  extractUsageMetrics,
  readLatestTranscriptTailMeta,
  resolveObservedTtlTier,
  isToolNamePositionDenyRule,
  computeDenyToolRulesFingerprint,
  isEagerToolLoadingActive,
  evaluatePrefixIntegrity
} from '../src/guards/prefix-guard.mjs';
import { evaluateUserPromptSubmit } from '../src/guards/prompt-guard.mjs';
import { runSessionLifecycleHook } from '../src/guards/session-hook.mjs';
import { redactSecretsPure } from '../src/guards/credential-scrubber.mjs';
import { runPostToolUseHook } from '../src/guards/post-tool-engine.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { tryTier1PostToolFastPath } from '../hooks/hook-io.mjs';
import {
  isBurnoffHookCommand,
  auditConfiguredHooks,
  auditPromptCachingEnvAndTtl
} from '../src/cli/startup-audit/hook-audit.mjs';
import { scanClaudeTelemetrySummary } from '../src/cli/startup-audit/telemetry-scan.mjs';
import { runClaudeStartupAudit } from '../src/cli/startup-audit.mjs';

function makeTmpDir(prefix = 'burnoff-wave1-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), 'utf8');
}

// ============================================================================
// Wave 1A (#6): Live TTL resolution & silent 1h -> 5m downgrade
// ============================================================================

test('#6 extractUsageMetrics extracts ephemeral 5m/1h tokens, observedTtlTier, speed, stopReason', () => {
  const m1h = extractUsageMetrics({
    usage: {
      input_tokens: 120,
      cache_read_input_tokens: 50000,
      cache_creation_input_tokens: 2500,
      cache_creation: {
        ephemeral_5m_input_tokens: 0,
        ephemeral_1h_input_tokens: 2500
      },
      speed: 'fast'
    },
    stop_reason: 'max_tokens'
  });
  assert.equal(m1h.cacheWrite1hTokens, 2500);
  assert.equal(m1h.cacheWrite5mTokens, 0);
  assert.equal(m1h.observedTtlTier, '1h');
  assert.equal(m1h.speed, 'fast');
  assert.equal(m1h.stopReason, 'max_tokens');

  const m5m = extractUsageMetrics({
    usage: {
      input_tokens: 80,
      cache_read_input_tokens: 10000,
      cache_creation: {
        ephemeral_5m_input_tokens: 1800,
        ephemeral_1h_input_tokens: 0
      }
    }
  });
  assert.equal(m5m.cacheWrite5mTokens, 1800);
  assert.equal(m5m.cacheCreation, 1800);
  assert.equal(m5m.observedTtlTier, '5m');
});

test('#6 readLatestTranscriptTailMeta reads >32KB JSONL reverse-tail and skips partial leading line', () => {
  const tmp = makeTmpDir();
  try {
    const jsonlPath = path.join(tmp, 'session.jsonl');
    const padLine = JSON.stringify({ type: 'user', message: { role: 'user', content: 'x'.repeat(2000) } });
    const oldAssistant = JSON.stringify({
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-opus-4-6',
        stop_reason: 'end_turn',
        usage: {
          input_tokens: 50,
          cache_read_input_tokens: 40000,
          cache_creation: { ephemeral_1h_input_tokens: 4000, ephemeral_5m_input_tokens: 0 }
        }
      }
    });
    const latestAssistant = JSON.stringify({
      type: 'assistant',
      promptCacheRequested: true,
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        stop_reason: 'max_tokens',
        usage: {
          input_tokens: 90,
          cache_read_input_tokens: 42000,
          speed: 'standard',
          cache_creation: { ephemeral_5m_input_tokens: 1200, ephemeral_1h_input_tokens: 0 }
        }
      }
    });
    const lines = [oldAssistant];
    for (let i = 0; i < 22; i += 1) lines.push(padLine);
    lines.push(latestAssistant);
    lines.push(JSON.stringify({ type: 'progress', note: 'trailing non-assistant' }));
    fs.writeFileSync(jsonlPath, lines.join('\n') + '\n', 'utf8');
    assert.ok(fs.statSync(jsonlPath).size > 32 * 1024);

    const meta = readLatestTranscriptTailMeta(jsonlPath);
    assert.ok(meta);
    assert.equal(meta.observedTtlTier, '5m');
    assert.equal(meta.cacheWrite5mTokens, 1200);
    assert.equal(meta.model, 'claude-sonnet-4-6');
    assert.equal(meta.stopReason, 'max_tokens');
    assert.equal(meta.speed, 'standard');
    assert.equal(meta.promptCacheRequested, true);

    // Repeat call hits mtime+size cache cleanly
    const cached = readLatestTranscriptTailMeta(jsonlPath);
    assert.deepEqual(cached, meta);

    assert.equal(resolveObservedTtlTier({}, { transcriptPath: jsonlPath }), '5m');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#6 evaluateUserPromptSubmit emits BO-TTL-03 and triggers BO-TTL-01 on 1h -> 5m downgrade + 7m gap', () => {
  const tmp = makeTmpDir();
  try {
    const breakerPath = path.join(tmp, 'breaker.json');
    const transcriptPath = path.join(tmp, 'sess.jsonl');
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          usage: {
            input_tokens: 100,
            cache_creation: { ephemeral_1h_input_tokens: 3000, ephemeral_5m_input_tokens: 0 }
          }
        }
      }) + '\n',
      'utf8'
    );

    const t0 = 1_700_000_000_000;
    const first = evaluateUserPromptSubmit(
      {
        session_id: 's-ttl',
        cwd: tmp,
        prompt: 'Start working on module A',
        transcript_path: transcriptPath,
        timestamp: t0
      },
      { cwd: tmp, breakerStatePath: breakerPath, persistState: true }
    );
    assert.equal(first.detectorIds.includes('BO-TTL-03'), false);

    // Now simulate silent downgrade to 5m in transcript tail + 7 minute idle gap
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          usage: {
            input_tokens: 120,
            cache_creation: { ephemeral_5m_input_tokens: 2500, ephemeral_1h_input_tokens: 0 }
          }
        }
      }) + '\n',
      'utf8'
    );

    const second = evaluateUserPromptSubmit(
      {
        session_id: 's-ttl',
        cwd: tmp,
        prompt: 'Continue after 7 minutes',
        transcript_path: transcriptPath,
        timestamp: t0 + 7 * 60 * 1000
      },
      { cwd: tmp, breakerStatePath: breakerPath, persistState: true }
    );
    assert.ok(second.detectorIds.includes('BO-TTL-03'), 'expected BO-TTL-03 downgrade warning');
    assert.ok(second.detectorIds.includes('BO-TTL-01'), 'expected BO-TTL-01 5m cold warning after downgrade');

    const persisted = JSON.parse(fs.readFileSync(breakerPath, 'utf8'));
    assert.equal(persisted.cacheTtlTier, '5m');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#6 PreCompact session hook uses live observed 5m TTL from transcript tail for BO-TTL-02 and baton', () => {
  const tmp = makeTmpDir();
  try {
    const breakerPath = path.join(tmp, 'breaker.json');
    const transcriptPath = path.join(tmp, 'compact.jsonl');
    const t0 = 1_700_000_000_000;
    writeJson(breakerPath, {
      schemaVersion: '1.0.0',
      sessionId: 's-compact',
      cacheTtlTier: '1h',
      lastTurnAtMs: t0
    });
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          usage: {
            input_tokens: 50,
            cache_creation: { ephemeral_5m_input_tokens: 1500, ephemeral_1h_input_tokens: 0 }
          }
        }
      }) + '\n',
      'utf8'
    );

    const res = runSessionLifecycleHook(
      {
        hook_event_name: 'PreCompact',
        session_id: 's-compact',
        cwd: tmp,
        transcript_path: transcriptPath,
        timestamp: t0 + 8 * 60 * 1000
      },
      { cwd: tmp, breakerStatePath: breakerPath, nowMs: t0 + 8 * 60 * 1000 }
    );
    assert.match(res.systemMessage || '', /BO-TTL-02/);
    assert.match(res.systemMessage || '', /5m TTL/);
    assert.equal(res.batonWritten, true);
    const baton = JSON.parse(fs.readFileSync(res.batonPath, 'utf8'));
    assert.equal(baton.cacheTtlTier, '5m');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// Wave 1B (#3): Bare-tool permissions.deny mid-session fingerprint
// ============================================================================

test('#3 isToolNamePositionDenyRule and computeDenyToolRulesFingerprint handle bare vs scoped rules', () => {
  assert.equal(isToolNamePositionDenyRule('Bash'), true);
  assert.equal(isToolNamePositionDenyRule('WebFetch'), true);
  assert.equal(isToolNamePositionDenyRule('Bash(*)'), true);
  assert.equal(isToolNamePositionDenyRule('mcp__*'), true);
  assert.equal(isToolNamePositionDenyRule('mcp__*(*)'), true);
  assert.equal(isToolNamePositionDenyRule('*'), true);
  assert.equal(isToolNamePositionDenyRule('Bash(rm *)'), false);
  assert.equal(isToolNamePositionDenyRule('WebFetch(domain:example.com)'), false);
  assert.equal(isToolNamePositionDenyRule('Read(.env)'), false);
  assert.equal(isToolNamePositionDenyRule(''), false);

  const tmp = makeTmpDir();
  try {
    const homeDir = path.join(tmp, 'home');
    const cwd = path.join(tmp, 'repo');
    assert.equal(computeDenyToolRulesFingerprint(cwd, homeDir), 'deny:0');

    // Scoped rules alone keep fingerprint at deny:0
    writeJson(path.join(cwd, '.claude', 'settings.json'), {
      permissions: { deny: ['Bash(rm *)', 'Read(.env)'] }
    });
    assert.equal(computeDenyToolRulesFingerprint(cwd, homeDir), 'deny:0');

    // Adding bare-tool rule changes fingerprint
    writeJson(path.join(cwd, '.claude', 'settings.local.json'), {
      permissions: { deny: ['WebFetch'] }
    });
    const fp1 = computeDenyToolRulesFingerprint(cwd, homeDir);
    assert.notEqual(fp1, 'deny:0');
    assert.match(fp1, /^deny:1:/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#3 evaluatePrefixIntegrity emits BO-MOD-02 DENY_RULE_TOOLSET_CHANGE only when eager loading is active', () => {
  const tmp = makeTmpDir();
  try {
    const homeDir = path.join(tmp, 'home');
    const cwd = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });

    // Turn 1: no bare-tool deny rules
    const t1 = evaluatePrefixIntegrity({
      event: { model: 'claude-sonnet-4-6' },
      prior: null,
      cwd,
      homeDir,
      env: { ENABLE_TOOL_SEARCH: 'false' }
    });
    assert.equal(t1.nextStatePatch.lastDenyRulesFingerprint, 'deny:0');
    assert.equal(t1.findings.length, 0);

    // Add bare-tool deny rule mid-session
    writeJson(path.join(cwd, '.claude', 'settings.json'), {
      permissions: { deny: ['Bash(*)'] }
    });

    // When ToolSearch deferral is active (default env), stay silent
    const t2Deferred = evaluatePrefixIntegrity({
      event: { model: 'claude-sonnet-4-6' },
      prior: {
        promptCount: 1,
        lastModel: 'claude-sonnet-4-6',
        lastDenyRulesFingerprint: 'deny:0'
      },
      cwd,
      homeDir,
      env: {}
    });
    assert.equal(
      t2Deferred.findings.some((f) => f.subType === 'DENY_RULE_TOOLSET_CHANGE'),
      false
    );

    // When eager loading is active (ENABLE_TOOL_SEARCH=false), emit BO-MOD-02 DENY_RULE_TOOLSET_CHANGE
    assert.equal(isEagerToolLoadingActive({ cwd, homeDir, env: { ENABLE_TOOL_SEARCH: 'false' } }), true);
    const t2Eager = evaluatePrefixIntegrity({
      event: { model: 'claude-sonnet-4-6' },
      prior: {
        promptCount: 1,
        lastModel: 'claude-sonnet-4-6',
        lastDenyRulesFingerprint: 'deny:0'
      },
      cwd,
      homeDir,
      env: { ENABLE_TOOL_SEARCH: 'false' }
    });
    const finding = t2Eager.findings.find((f) => f.subType === 'DENY_RULE_TOOLSET_CHANGE');
    assert.ok(finding);
    assert.equal(finding.detectorId, 'BO-MOD-02');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// Wave 1C (#7 & #9): BO-CFG-20 & BO-CFG-23 startup audit lints
// ============================================================================

test('#9 auditConfiguredHooks excludes Burnoff hooks and flags volatile UPS + exit-2 PostToolUse', () => {
  const tmp = makeTmpDir();
  try {
    const exit2Script = path.join(tmp, 'scripts', 'post-check.sh');
    fs.mkdirSync(path.dirname(exit2Script), { recursive: true });
    fs.writeFileSync(exit2Script, '#!/usr/bin/env bash\necho "bad output" >&2\nexit 2\n', 'utf8');

    const cleanPostScript = path.join(tmp, 'scripts', 'post-clean.mjs');
    fs.writeFileSync(
      cleanPostScript,
      'console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: "ok" } })); process.exit(0);\n',
      'utf8'
    );

    assert.equal(isBurnoffHookCommand('node .claude/hooks/pre-tool-guard.mjs'), true);
    assert.equal(isBurnoffHookCommand('npx burnoff hook post'), true);
    assert.equal(isBurnoffHookCommand('bash ./scripts/post-check.sh'), false);

    const res = auditConfiguredHooks({
      cwd: tmp,
      settingsLayers: [
        {
          label: '.claude/settings.json',
          doc: {
            parsed: {
              hooks: {
                UserPromptSubmit: [
                  { hooks: [{ type: 'command', command: 'node hooks/prompt-guard.mjs' }] },
                  { hooks: [{ type: 'command', command: 'git status --short' }] },
                  { hooks: [{ type: 'command', command: 'echo "context-2"' }] }
                ],
                SessionStart: [{ hooks: [{ type: 'command', command: 'echo "boot"' }] }],
                PostToolUse: [
                  { matcher: 'Bash', hooks: [{ type: 'command', command: 'bash scripts/post-check.sh' }] },
                  { matcher: '*', hooks: [{ type: 'command', command: 'node scripts/post-clean.mjs' }] }
                ]
              }
            }
          }
        }
      ]
    });

    assert.equal(res.status, 'warn');
    assert.equal(res.userPromptSubmitHookCount, 2);
    assert.equal(res.contextAddingHookCount, 3);
    assert.equal(res.exit2PostToolHooks.length, 1);
    const warnings = res.lints.filter((l) => l.ruleId === 'BO-CFG-20' && l.severity === 'warn');
    const infos = res.lints.filter((l) => l.ruleId === 'BO-CFG-20' && l.severity === 'info');
    assert.ok(warnings.length >= 3, 'expected volatile UPS, stacked UPS, and exit-2 PostToolUse warnings');
    assert.equal(infos.length, 1, 'expected 1 info for >=3 context-adding hooks');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#7 auditPromptCachingEnvAndTtl + telemetry idleGapsOver5m7d + runClaudeStartupAudit wiring', () => {
  const tmp = makeTmpDir();
  try {
    const homeDir = path.join(tmp, 'home');
    const cwd = path.join(tmp, 'repo');
    const projDir = path.join(homeDir, '.claude', 'projects', 'repo-slug');
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });

    const t0 = Date.parse('2026-11-28T10:00:00Z');
    const jsonlRows = [
      {
        type: 'assistant',
        timestamp: t0,
        message: {
          model: 'claude-sonnet-4-6',
          usage: { cache_read_input_tokens: 25000, cache_creation_input_tokens: 0 },
          content: [
            { type: 'tool_use', name: 'Agent' },
            { type: 'tool_use', name: 'Agent' },
            { type: 'tool_use', name: 'Agent' }
          ]
        }
      },
      {
        type: 'assistant',
        timestamp: t0 + 12 * 60 * 1000, // 12m idle gap (>5m and <=1h)
        message: {
          model: 'claude-sonnet-4-6',
          usage: { cache_read_input_tokens: 26000, cache_creation_input_tokens: 0 }
        }
      }
    ];
    fs.writeFileSync(
      path.join(projDir, 'sess-1.jsonl'),
      jsonlRows.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8'
    );

    const tel = scanClaudeTelemetrySummary({ projectsDir: projDir, nowMs: t0 + 20 * 60 * 1000 });
    assert.equal(tel.idleGapsOver5m7d, 1);
    assert.equal(tel.subagentSpawns7d, 3);
    assert.equal(tel.maxCachedPrefixTokens, 26000);

    // 1. DISABLE_PROMPT_CACHING* + FORCE_PROMPT_CACHING_5M warnings
    const warnAudit = auditPromptCachingEnvAndTtl({
      settingsLayers: [],
      env: { DISABLE_PROMPT_CACHING_HAIKU: '1', FORCE_PROMPT_CACHING_5M: 'true' },
      telemetry: tel,
      repoOnly: false
    });
    assert.equal(warnAudit.status, 'warn');
    assert.equal(warnAudit.disableVars.length, 1);
    assert.equal(warnAudit.force5m, true);
    assert.equal(warnAudit.lints.filter((l) => l.ruleId === 'BO-CFG-23' && l.severity === 'warn').length, 2);

    // 2. API/cloud auth + idle gaps / subagents without 1h TTL -> info (suppressed in repoOnly)
    const infoAudit = auditPromptCachingEnvAndTtl({
      settingsLayers: [],
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
      telemetry: tel,
      repoOnly: false
    });
    assert.equal(infoAudit.status, 'info');
    assert.equal(infoAudit.lints.filter((l) => l.ruleId === 'BO-CFG-23' && l.severity === 'info').length, 2);

    const repoOnlyAudit = auditPromptCachingEnvAndTtl({
      settingsLayers: [],
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
      telemetry: tel,
      repoOnly: true
    });
    assert.equal(repoOnlyAudit.lints.length, 0);

    // 3. Full runClaudeStartupAudit integration attaches checks
    writeJson(path.join(cwd, '.claude', 'settings.json'), {
      env: { DISABLE_PROMPT_CACHING: '1' }
    });
    const fullAudit = runClaudeStartupAudit({
      homeDir,
      cwd,
      env: {},
      nowMs: t0 + 20 * 60 * 1000
    });
    assert.ok(fullAudit.claudeCode.checks.hookInjectionAudit);
    assert.ok(fullAudit.claudeCode.checks.promptCachingEnv);
    assert.ok(fullAudit.lints.some((l) => l.ruleId === 'BO-CFG-23' && l.severity === 'warn'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// Wave 1D (#10): cch= billing hash redaction & BO-SEC-09
// ============================================================================

test('#10 redactSecretsPure redacts cch= hashes while preserving cch=00000', () => {
  const input =
    'x-anthropic-billing-header: cc_version=2.1.325; cch=a1b2c;\n' +
    'standalone cch=deadbeef and placeholder cch=00000';
  const res = redactSecretsPure(input);
  assert.equal(res.redactedCount, 2);
  assert.match(res.sanitized, /cch=\[REDACTED:BILLING_HASH\]/);
  assert.doesNotMatch(res.sanitized, /a1b2c|deadbeef/);
  assert.match(res.sanitized, /cch=00000/);

  // Idempotent on second pass
  const again = redactSecretsPure(res.sanitized);
  assert.equal(again.redactedCount, 0);
});

test('#10 PostToolUse emits updatedToolOutput for short Bash, Grep (tier1Active), and Read(.jsonl), skipping normal Read', () => {
  const bashOut = runPostToolUseHook({
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'echo ok' },
    tool_response: { stdout: 'header cch=a1b2c done', stderr: '' }
  });
  assert.ok(bashOut.hookSpecificOutput?.updatedToolOutput);
  assert.match(bashOut.hookSpecificOutput.updatedToolOutput.stdout, /cch=\[REDACTED:BILLING_HASH\]/);

  // Tier-1 fast path must NOT skip Grep outputs containing cch=
  assert.equal(
    tryTier1PostToolFastPath(
      {
        tool_name: 'Grep',
        tool_response: 'line 1: cch=f9e8d'
      },
      { tier1Active: true }
    ),
    null
  );
  const grepOut = runPostToolUseHook(
    {
      hook_event_name: 'PostToolUse',
      tool_name: 'Grep',
      tool_response: 'line 1: cch=f9e8d'
    },
    { tier1Active: true }
  );
  assert.equal(grepOut.hookSpecificOutput?.updatedToolOutput, 'line 1: cch=[REDACTED:BILLING_HASH]');

  // Read on .jsonl transcript scrubs cch=, while Read on normal .js file stays untouched
  const jsonlRead = runPostToolUseHook({
    hook_event_name: 'PostToolUse',
    tool_name: 'Read',
    tool_input: { file_path: '/home/u/.claude/projects/p/sess.jsonl' },
    tool_response: 'x-anthropic-billing-header: cch=123ab'
  });
  assert.equal(
    jsonlRead.hookSpecificOutput?.updatedToolOutput,
    'x-anthropic-billing-header: cch=[REDACTED:BILLING_HASH]'
  );

  const normalRead = runPostToolUseHook({
    hook_event_name: 'PostToolUse',
    tool_name: 'Read',
    tool_input: { file_path: 'src/index.js' },
    tool_response: 'const x = "cch=123ab";'
  });
  assert.equal(normalRead.stdout, '');
});

test('#10 PreToolUse emits BO-SEC-09 SELF_TRANSCRIPT_READ advisory on Read, Grep, and Bash targeting .claude/projects/*.jsonl', () => {
  const tmp = makeTmpDir();
  try {
    const readRes = runPreToolUseHook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Read',
        tool_input: { file_path: '/Users/dev/.claude/projects/my-repo/abc.jsonl' },
        cwd: tmp
      },
      { cwd: tmp, persistState: false, recordLedger: false }
    );
    assert.equal(readRes.exitCode, 0);
    assert.match(readRes.stdout, /BO-SEC-09/);

    const grepRes = runPreToolUseHook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Grep',
        tool_input: { pattern: 'cch=', path: 'C:\\Users\\dev\\.claude\\projects\\repo\\s.jsonl' },
        cwd: tmp
      },
      { cwd: tmp, persistState: false, recordLedger: false }
    );
    assert.equal(grepRes.exitCode, 0);
    assert.match(grepRes.stdout, /BO-SEC-09/);

    const bashRes = runPreToolUseHook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'tail -n 20 ~/.claude/projects/my-repo/session.jsonl' },
        cwd: tmp
      },
      { cwd: tmp, persistState: false, recordLedger: false }
    );
    assert.equal(bashRes.exitCode, 0);
    assert.match(bashRes.stdout, /BO-SEC-09/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
