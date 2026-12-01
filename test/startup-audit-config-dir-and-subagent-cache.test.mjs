/**
 * @file test/brief-2026-11-30-approvals.test.mjs
 * Regression tests for the four items approved from the 2026-11-30 (run 2) AI dev workflow brief:
 * 1. Claude Sonnet 4.5 retired on the Claude API (2026-11-30) -> BO-CFG-09 retired-model entry.
 * 2. CLAUDE_CONFIG_DIR ancestor CLAUDE.md leak (anthropics/claude-code#80580) -> BO-CFG-27.
 * 3. Antigravity ACP drops eager MCP tools over the shared budget (#2055 / #1530) -> BO-MCP-07 wording.
 * 4. Subagent first-request cache writes (anthropics/claude-code#108628) -> `burnoff audit` metric.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { RETIRED_MODELS_SPEC } from '../src/cli/startup-audit/telemetry-scan.mjs';
import { auditClaudeConfigDirAncestorLeak } from '../src/cli/startup-audit/hook-audit.mjs';
import { runAntigravityStartupAudit } from '../src/cli/startup-audit.mjs';
import { auditClaudeSessions, formatAuditReport } from '../src/cli/audit.mjs';

function makeTmpDir(prefix = 'burnoff-brief-1130-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(fp, obj) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, JSON.stringify(obj, null, 2), 'utf8');
}

// ============================================================================
// 1. Sonnet 4.5 retirement
// ============================================================================

test('RETIRED_MODELS_SPEC marks claude-sonnet-4-5 retired on the Claude API from 2026-11-30', () => {
  const spec = RETIRED_MODELS_SPEC['claude-sonnet-4-5'];
  assert.ok(spec, 'claude-sonnet-4-5 entry');
  assert.equal(spec.replacement, 'claude-sonnet-5-5');
  assert.equal(spec.antigravity, null);
  assert.equal(spec.anthropicApi.status, 'retired');
  assert.equal(spec.anthropicApi.retirementUtc, '2026-11-30T00:00:00Z');
  assert.match(spec.anthropicApi.sourceUrl, /platform\.claude\.com\/docs\/en\/release-notes/);
});

// ============================================================================
// 2. CLAUDE_CONFIG_DIR ancestor leak (BO-CFG-27)
// ============================================================================

function setupConfigDirFixture() {
  const tmp = makeTmpDir();
  const home = path.join(tmp, 'home');
  const project = path.join(home, 'personal', 'some-project');
  const profile = path.join(home, '.claude-personal');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '# Work rules\n'.repeat(200), 'utf8');
  return { tmp, home, project, profile };
}

test('BO-CFG-27 fires when CLAUDE_CONFIG_DIR is custom, the project is under home, and ~/.claude/CLAUDE.md exists', () => {
  const { tmp, home, project, profile } = setupConfigDirFixture();
  try {
    const res = auditClaudeConfigDirAncestorLeak({
      env: { CLAUDE_CONFIG_DIR: profile },
      cwd: project,
      homeDir: home
    });
    assert.equal(res.status, 'warn');
    assert.equal(res.lints.length, 1);
    const lint = res.lints[0];
    assert.equal(lint.ruleId, 'BO-CFG-27');
    assert.equal(lint.severity, 'warn');
    assert.match(lint.message, /CLAUDE_CONFIG_DIR Ancestor CLAUDE\.md Leak \(BO-CFG-27\)/);
    assert.match(lint.message, /#80580/);
    assert.ok(res.estTokens > 0);
    assert.match(lint.remediation, /claudeMdExcludes/);

    // A settings-layer env value works the same as the process env.
    const viaSettings = auditClaudeConfigDirAncestorLeak({
      settingsLayers: [{ label: '~/.claude/settings.json', doc: { parsed: { env: { CLAUDE_CONFIG_DIR: profile } } } }],
      env: {},
      cwd: project,
      homeDir: home
    });
    assert.equal(viaSettings.lints.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BO-CFG-27 stays quiet when excluded, outside home, default profile, no CLAUDE.md, or repo-only', () => {
  const { tmp, home, project, profile } = setupConfigDirFixture();
  try {
    const leaked = path.join(home, '.claude', 'CLAUDE.md');

    writeJson(path.join(profile, 'settings.json'), { claudeMdExcludes: [leaked] });
    assert.equal(
      auditClaudeConfigDirAncestorLeak({ env: { CLAUDE_CONFIG_DIR: profile }, cwd: project, homeDir: home }).lints
        .length,
      0,
      'excluded in the profile settings'
    );
    fs.rmSync(path.join(profile, 'settings.json'));

    const outside = path.join(tmp, 'elsewhere', 'proj');
    fs.mkdirSync(outside, { recursive: true });
    assert.equal(
      auditClaudeConfigDirAncestorLeak({ env: { CLAUDE_CONFIG_DIR: profile }, cwd: outside, homeDir: home }).lints
        .length,
      0,
      'project outside home'
    );

    assert.equal(
      auditClaudeConfigDirAncestorLeak({
        env: { CLAUDE_CONFIG_DIR: path.join(home, '.claude') },
        cwd: project,
        homeDir: home
      }).lints.length,
      0,
      'default profile dir'
    );

    assert.equal(
      auditClaudeConfigDirAncestorLeak({ env: {}, cwd: project, homeDir: home }).lints.length,
      0,
      'CLAUDE_CONFIG_DIR unset'
    );

    assert.equal(
      auditClaudeConfigDirAncestorLeak({
        env: { CLAUDE_CONFIG_DIR: profile },
        cwd: project,
        homeDir: home,
        repoOnly: true
      }).lints.length,
      0,
      'repo-only / CI'
    );

    fs.rmSync(leaked);
    assert.equal(
      auditClaudeConfigDirAncestorLeak({ env: { CLAUDE_CONFIG_DIR: profile }, cwd: project, homeDir: home }).lints
        .length,
      0,
      'no ~/.claude/CLAUDE.md'
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. BO-MCP-07 wording: tools are dropped, not just bloated
// ============================================================================

test('BO-MCP-07 says ACP drops eager MCP tools over the shared budget (#2055 / #1530)', () => {
  const tmp = makeTmpDir();
  try {
    const home = path.join(tmp, 'home');
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(home, { recursive: true });
    writeJson(path.join(ws, '.agents', 'mcp_config.json'), {
      mcpServers: { big: { command: 'node', description: 'd'.repeat(17000) } }
    });
    writeJson(path.join(ws, 'package.json'), { name: 'acp-demo', scripts: { acpStdio: 'antigravity acp --stdio' } });

    const report = runAntigravityStartupAudit({ homeDir: home, cwd: ws });
    const mcp07 = report.lints.find((l) => l.ruleId === 'BO-MCP-07');
    assert.ok(mcp07, 'BO-MCP-07 lint');
    assert.match(mcp07.message, /16,384 bytes/);
    assert.match(mcp07.message, /dropped rather than left available through call_mcp_tool/);
    assert.match(mcp07.message, /#2055/);
    assert.match(mcp07.remediation, /eager budget/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Subagent first-request cache writes in `burnoff audit`
// ============================================================================

function buildTranscriptWithSubagents() {
  const lines = [];
  let seq = 0;
  let parentUuid = null;
  const push = (obj, isSidechain = false) => {
    const uuid = `uuid-${++seq}`;
    lines.push(JSON.stringify({ parentUuid, isSidechain, uuid, ...obj }));
    parentUuid = uuid;
  };
  const assistant = (id, ts, usage) => ({
    type: 'assistant',
    timestamp: ts,
    message: {
      model: 'claude-opus-5-5',
      id,
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      usage: { output_tokens: 50, ...usage }
    }
  });
  push({ type: 'user', timestamp: '2026-11-30T10:00:00.000Z', message: { role: 'user', content: 'Review the repo.' } });
  push(
    assistant('msg_main_1', '2026-11-30T10:00:05.000Z', {
      input_tokens: 2,
      cache_creation_input_tokens: 20_000,
      cache_read_input_tokens: 0
    })
  );
  // Subagent A: first request writes 30k, then a warm follow-up.
  push(
    assistant('msg_sub_a1', '2026-11-30T10:00:10.000Z', {
      input_tokens: 3,
      cache_creation_input_tokens: 30_000,
      cache_read_input_tokens: 1_000
    }),
    true
  );
  push(
    assistant('msg_sub_a2', '2026-11-30T10:00:15.000Z', {
      input_tokens: 3,
      cache_creation_input_tokens: 500,
      cache_read_input_tokens: 30_000
    }),
    true
  );
  push(
    assistant('msg_main_2', '2026-11-30T10:00:20.000Z', {
      input_tokens: 2,
      cache_creation_input_tokens: 800,
      cache_read_input_tokens: 20_000
    })
  );
  // Subagent B: first request writes 50k.
  push(
    assistant('msg_sub_b1', '2026-11-30T10:00:25.000Z', {
      input_tokens: 3,
      cache_creation_input_tokens: 50_000,
      cache_read_input_tokens: 2_000
    }),
    true
  );
  push(
    assistant('msg_main_3', '2026-11-30T10:00:30.000Z', {
      input_tokens: 2,
      cache_creation_input_tokens: 700,
      cache_read_input_tokens: 20_800
    })
  );
  return lines.join('\n') + '\n';
}

test('burnoff audit reports subagent first-request cache writes (#108628)', () => {
  const tmp = makeTmpDir();
  try {
    const transcript = path.join(tmp, 'session-subagents.jsonl');
    fs.writeFileSync(transcript, buildTranscriptWithSubagents(), 'utf8');

    const report = auditClaudeSessions({ sessionPath: transcript });
    const sp = report.subagentSpawnCache;
    assert.ok(sp, 'subagentSpawnCache present');
    assert.equal(sp.spawns, 2);
    assert.equal(sp.cacheWriteTokens, 80_000);
    assert.equal(sp.cacheReadTokens, 3_000);
    assert.equal(sp.medianWriteTokens >= 30_000 && sp.medianWriteTokens <= 50_000, true);
    assert.equal(sp.p90WriteTokens, 50_000);
    assert.ok(sp.shareOfAllCacheWritesPct > 70 && sp.shareOfAllCacheWritesPct < 100);
    assert.equal(report.sessions[0].subagentSpawns, 2);
    assert.equal('_subagentSpawnWrites' in report.sessions[0], false, 'private field stripped');

    const formatted = formatAuditReport(report);
    assert.match(formatted, /Subagent Spawns: 2 spawn\(s\)/);
    assert.match(formatted, /omitClaudeMd/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('burnoff audit omits the subagent line when a session has no sidechain turns', () => {
  const tmp = makeTmpDir();
  try {
    const transcript = path.join(tmp, 'session-main-only.jsonl');
    const lines = [
      {
        parentUuid: null,
        isSidechain: false,
        uuid: 'u1',
        type: 'user',
        timestamp: '2026-11-30T10:00:00.000Z',
        message: { role: 'user', content: 'hi' }
      },
      {
        parentUuid: 'u1',
        isSidechain: false,
        uuid: 'u2',
        type: 'assistant',
        timestamp: '2026-11-30T10:00:05.000Z',
        message: {
          model: 'claude-opus-5-5',
          id: 'msg_only',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          usage: { input_tokens: 2, cache_creation_input_tokens: 10_000, cache_read_input_tokens: 0, output_tokens: 20 }
        }
      }
    ];
    fs.writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
    const report = auditClaudeSessions({ sessionPath: transcript });
    assert.equal(report.subagentSpawnCache.spawns, 0);
    assert.doesNotMatch(formatAuditReport(report), /Subagent Spawns:/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
