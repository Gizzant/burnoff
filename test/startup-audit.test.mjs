import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  VERIFIED_CLAUDE_FLAGS,
  validateClaudeCliCommand,
  formatJsonCliArg,
  parseJsoncString,
  countDiscreteRules,
  runClaudeStartupAudit,
  formatClaudeStartupAuditReport
} from '../src/cli/startup-audit.mjs';

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeText(fp, content) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, content, 'utf8');
}

function writeJson(fp, doc) {
  writeText(fp, JSON.stringify(doc, null, 2) + '\n');
}

test('burnoff startup-audit enforces Chrome ~/.claude.json scoping, one-way enableArtifact lock, and JSONC/SDK detection', () => {
  const home = makeTmp('burnoff-su-home-');
  const ws = makeTmp('burnoff-su-ws-');
  try {
    writeText(
      path.join(home, '.claude', 'settings.json'),
      `{
        // claudeInChromeDefaultEnabled here must be ignored
        "claudeInChromeDefaultEnabled": true,
        "env": {
          "ANTHROPIC_BASE_URL": "https://api.anthropic.com",
        },
        "disableArtifact": true,
      }`
    );
    writeJson(path.join(home, '.claude.json'), {
      claudeInChromeDefaultEnabled: false
    });
    writeJson(path.join(ws, 'package.json'), {
      name: 'demo',
      dependencies: { '@anthropic-ai/sdk': '^1.0.0' }
    });
    writeText(
      path.join(ws, 'CLAUDE.md'),
      ['- Rule 1', '```sh', '- Ignore inside fence', '```', '1. Rule 2'].join('\n')
    );

    const parsed = parseJsoncString('{"a": "https://example.com", /* c */ }');
    assert.equal(parsed.a, 'https://example.com');
    assert.equal(countDiscreteRules('- a\n```\n- b\n```\n2. c\n'), 2);

    const res = runClaudeStartupAudit({
      homeDir: home,
      cwd: ws,
      hostPlatform: 'win32',
      env: {},
      claudeCodeVersion: '2.1.325'
    });

    assert.equal(res.claudeCode.checks.chromeDefaultEnabled.status, 'pass');
    assert.equal(res.claudeCode.checks.artifactTool.status, 'warn');
    assert.equal(res.claudeCode.checks.artifactTool.deprecatedDisableArtifactPresent, true);
    assert.match(res.claudeCode.checks.artifactTool.oneWayLockWarning, /one-way global lock/i);
    assert.match(res.claudeCode.checks.artifactTool.fixes.occasionalArtifacts, /--disallowedTools Artifact/);
    assert.equal(res.claudeCode.checks.bundledSkillsAndWorkflows.priority, 'high');
    assert.equal(res.claudeCode.checks.mcpStartupTax.eagerGateActive, false);
    assert.equal(res.claudeCode.checks.mcpStartupTax.startupTaxTokensPerTurn, 0);
    assert.equal(res.claudeCode.checks.mcpStartupTax.summaryLine, 'MCP startup tax: 0 tok/turn (deferred loading active)');
    assert.equal(res.rulesAudit.byHarness.claudeCode.totalRuleCount, 2);

    const text = formatClaudeStartupAuditReport(res);
    assert.equal(text.includes('\u2014'), false);
    assert.equal(/\s--tools(?:\s|=|$)/.test(text), false);

    // Check CLI validation helper
    assert.equal(validateClaudeCliCommand('claude --tools Read').ok, false);
    assert.equal(validateClaudeCliCommand(`claude --settings ${formatJsonCliArg({ disableBundledSkills: true }, 'linux')}`).ok, true);
    assert.ok(VERIFIED_CLAUDE_FLAGS.includes('--disallowedTools'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('burnoff startup-audit activates eager MCP gate only on disabled tool search or proxy < 2.1.304', () => {
  const home = makeTmp('burnoff-su-mcp-home-');
  const ws = makeTmp('burnoff-su-mcp-ws-');
  try {
    writeJson(path.join(ws, '.mcp.json'), {
      mcpServers: {
        linear: { command: 'npx', args: ['-y', '@linear/mcp'] }
      }
    });

    const deferred = runClaudeStartupAudit({
      homeDir: home,
      cwd: ws,
      env: {},
      claudeCodeVersion: '2.1.325'
    });
    assert.equal(deferred.claudeCode.checks.mcpStartupTax.eagerGateActive, false);
    assert.equal(deferred.claudeCode.checks.mcpStartupTax.startupTaxTokensPerTurn, 0);

    const eager = runClaudeStartupAudit({
      homeDir: home,
      cwd: ws,
      env: { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1' },
      claudeCodeVersion: '2.1.325'
    });
    assert.equal(eager.claudeCode.checks.mcpStartupTax.eagerGateActive, true);
    assert.ok(eager.claudeCode.checks.mcpStartupTax.startupTaxTokensPerTurn >= 3200);
    assert.equal(eager.claudeCode.checks.mcpStartupTax.unusedEagerServers[0].name, 'linear');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
