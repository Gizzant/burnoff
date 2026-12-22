/**
 * @file test/brief-2026-12-01-approvals.test.mjs
 * Regression tests for items approved from the 2026-12-01 AI dev workflow brief:
 * #2 Opus 4.8 fast mode removed (2026-11-30) + retired Sonnet/Opus 4.5 pins in package.json -> BO-CFG-09.
 * #3 Claude Code prompt-cache TTL precedence and value validation -> BO-CFG-23.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { auditRetiredModelsAndDeprecatedFlags } from '../src/cli/startup-audit/telemetry-scan.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-brief-1201-'));
}

const layers = (parsed, label = '~/.claude/settings.json') => [{ label, doc: { parsed } }];

// ============================================================================
// #2 Opus 4.8 fast mode (BO-CFG-09)
// ============================================================================

test('BO-CFG-09 warns when fastMode is on and claude-opus-4-8 is pinned', () => {
  const tmp = makeTmpDir();
  try {
    const res = auditRetiredModelsAndDeprecatedFlags({
      cwd: tmp,
      env: {},
      settingsLayers: layers({ model: 'claude-opus-4-8', fastMode: true })
    });
    const lint = res.lints.find((l) => /fastMode is on/.test(l.message));
    assert.ok(lint, 'fast-mode lint present');
    assert.equal(lint.ruleId, 'BO-CFG-09');
    assert.equal(lint.severity, 'warn');
    assert.match(lint.message, /claude-opus-4-8/);
    assert.match(lint.message, /return an error/);
    assert.equal(res.status, 'warn');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BO-CFG-09 fast-mode lint also fires for an ANTHROPIC_MODEL env pin in settings', () => {
  const tmp = makeTmpDir();
  try {
    const res = auditRetiredModelsAndDeprecatedFlags({
      cwd: tmp,
      env: {},
      settingsLayers: layers({ fastMode: true, env: { ANTHROPIC_MODEL: 'claude-opus-4-8' } })
    });
    assert.ok(res.lints.some((l) => /fastMode is on/.test(l.message)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BO-CFG-09 fast-mode lint stays quiet for Opus 5.5, fastMode off, or a later layer turning it off', () => {
  const tmp = makeTmpDir();
  try {
    const quiet = (settingsLayers) =>
      !auditRetiredModelsAndDeprecatedFlags({ cwd: tmp, env: {}, settingsLayers }).lints.some((l) =>
        /fastMode is on/.test(l.message)
      );
    assert.ok(quiet(layers({ model: 'claude-opus-5-5', fastMode: true })));
    assert.ok(quiet(layers({ model: 'claude-opus-4-8', fastMode: false })));
    assert.ok(
      quiet([
        ...layers({ model: 'claude-opus-4-8', fastMode: true }, 'user'),
        ...layers({ fastMode: false }, 'project')
      ])
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BO-CFG-09 flags retired claude-sonnet-4-5 and deprecated claude-opus-4-5 pins in package.json scripts', () => {
  const tmp = makeTmpDir();
  try {
    fs.writeFileSync(
      path.join(tmp, 'package.json'),
      JSON.stringify({
        scripts: {
          review: 'claude -p --model claude-sonnet-4-5 "review"',
          plan: 'claude -p --model claude-opus-4-5-20251101 "plan"',
          ok: 'claude -p --model claude-sonnet-5-5 "ok"'
        }
      }),
      'utf8'
    );
    // Pin the clock: claude-opus-4-5 moves from deprecated (warn) to retired (error) on 2027-01-22.
    const nowMs = Date.parse('2026-12-21T00:00:00Z');
    const res = auditRetiredModelsAndDeprecatedFlags({ cwd: tmp, env: {}, settingsLayers: [], nowMs });
    const bySource = (s) => res.lints.find((l) => l.file === `package.json#scripts.${s}`);
    assert.equal(bySource('review')?.severity, 'error');
    assert.equal(bySource('plan')?.severity, 'warn');
    assert.equal(bySource('ok'), undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// #3 Prompt-cache TTL precedence (BO-CFG-23)
// ============================================================================

import { auditPromptCachingEnvAndTtl } from '../src/cli/startup-audit/hook-audit.mjs';
import { formatClaudeStartupAuditReport } from '../src/cli/startup-audit/formatter.mjs';
import { runClaudeStartupAudit } from '../src/cli/startup-audit.mjs';

const TEL = { idleGapsOver5m7d: 4, maxCachedPrefixTokens: 40_000, subagentSpawns7d: 5 };
const audit = ({ settings = {}, env = {} } = {}) =>
  auditPromptCachingEnvAndTtl({
    settingsLayers: layers(settings),
    env: { ANTHROPIC_API_KEY: 'test-key', ...env },
    telemetry: TEL
  });
const messages = (res) => res.lints.map((l) => l.message);

test('BO-CFG-23 honors CLAUDE_CODE_PROMPT_CACHE_TTL=1h: no main-bucket 1h opportunity lint', () => {
  const res = audit({ env: { CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' } });
  assert.ok(!messages(res).some((m) => /^1h Prompt-Cache TTL Opportunity/.test(m)));
  // the subagent bucket is separate, so its advice remains
  assert.ok(messages(res).some((m) => /^Subagent 1h Cache TTL Opportunity/.test(m)));
});

test('BO-CFG-23 honors CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL=1h for the subagent bucket', () => {
  const res = audit({ env: { CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '1h' } });
  assert.ok(!messages(res).some((m) => /^Subagent 1h Cache TTL Opportunity/.test(m)));
});

test('BO-CFG-23: promptCacheTtl=1h does not cover subagents (separate bucket)', () => {
  const res = audit({ settings: { promptCacheTtl: '1h' } });
  assert.ok(!messages(res).some((m) => /^1h Prompt-Cache TTL Opportunity/.test(m)));
  assert.ok(messages(res).some((m) => /^Subagent 1h Cache TTL Opportunity/.test(m)));
});

test('BO-CFG-23: ENABLE_PROMPT_CACHING_1H=1 covers both buckets', () => {
  const res = audit({ env: { ENABLE_PROMPT_CACHING_1H: '1' } });
  assert.equal(res.lints.length, 0);
});

test('BO-CFG-23 warns on TTL values other than 5m/1h because Claude Code ignores them', () => {
  const res = audit({ settings: { promptCacheTtl: '60m' } });
  const lint = res.lints.find((l) => /^Invalid Prompt-Cache TTL Value/.test(l.message));
  assert.ok(lint, 'invalid-value lint');
  assert.equal(lint.severity, 'warn');
  assert.equal(lint.ruleId, 'BO-CFG-23');
  assert.match(lint.message, /promptCacheTtl="60m"/);
  assert.equal(res.status, 'warn');
});

test('BO-CFG-23 warns when a bucket env var of 5m silently overrides a 1h setting', () => {
  const res = audit({ settings: { promptCacheTtl: '1h' }, env: { CLAUDE_CODE_PROMPT_CACHE_TTL: '5m' } });
  const lint = res.lints.find((l) => /^Prompt-Cache TTL Env Override/.test(l.message));
  assert.ok(lint, 'override lint');
  assert.equal(lint.severity, 'warn');
  assert.match(lint.message, /CLAUDE_CODE_PROMPT_CACHE_TTL=5m overrides promptCacheTtl="1h"/);
});

test('BO-CFG-23: promptCacheTtl=5m outranks ENABLE_PROMPT_CACHING_1H for the main bucket', () => {
  const res = audit({ settings: { promptCacheTtl: '5m' }, env: { ENABLE_PROMPT_CACHING_1H: '1' } });
  assert.ok(messages(res).some((m) => /^1h Prompt-Cache TTL Opportunity/.test(m)));
});

test('BO-CFG-23 suppresses subagent 1h TTL advice when no >5m idle gaps were observed', () => {
  const res = auditPromptCachingEnvAndTtl({
    settingsLayers: layers({}),
    env: { ANTHROPIC_API_KEY: 'test-key' },
    telemetry: { idleGapsOver5m7d: 0, maxCachedPrefixTokens: 40_000, subagentSpawns7d: 8 }
  });
  assert.ok(!messages(res).some((m) => /^Subagent 1h Cache TTL Opportunity/.test(m)));
});

test('Startup audit formatter deduplicates BO-CFG-10 and counts excess rules bloat in reclaimable tokens', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-polish-'));
  try {
    const note = 'Idle Compaction ROI Risk (v2.1.290+ & #99624): test note';
    const rendered = formatClaudeStartupAuditReport({
      ok: true,
      summary: { issueCount: 1, estimatedTurn0ReclaimableTokens: 0, estimatedWeeklySavingsUsd: 0 },
      claudeCode: {
        checks: {
          mcpStartupTax: { summaryLine: 'MCP startup tax: 0 tok/turn' },
          chromeDefaultEnabled: { status: 'pass' },
          artifactTool: { status: 'pass', entrypoint: 'cli' },
          bundledSkillsAndWorkflows: { status: 'pass' },
          idleCompactionRoi: { status: 'warn', coachingNote: note }
        }
      },
      lints: [{ ruleId: 'BO-CFG-10', severity: 'warn', message: note }]
    });
    assert.equal(rendered.split(note).length - 1, 1);

    const bloatedRules = '# Rules\n' + '- Always follow strict convention item.\n'.repeat(1200);
    fs.writeFileSync(path.join(tmp, 'AGENTS.md'), bloatedRules, 'utf8');
    const rep = runClaudeStartupAudit({ cwd: tmp, homeDir: tmp, repoOnly: true });
    assert.ok(rep.summary.estimatedTurn0ReclaimableTokens > 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
