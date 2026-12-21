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
  formatClaudeStartupAuditReport,
  runStartupAudit,
  formatStartupAuditReport,
  evaluateStartupAuditCi
} from '../src/cli/startup-audit.mjs';
import { runCli } from '../bin/burnoff.mjs';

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
    assert.equal(
      res.claudeCode.checks.mcpStartupTax.summaryLine,
      'MCP startup tax: 0 tok/turn (deferred loading active)'
    );
    assert.equal(res.rulesAudit.byHarness.claudeCode.totalRuleCount, 2);

    const text = formatClaudeStartupAuditReport(res);
    assert.equal(text.includes('\u2014'), false);
    assert.equal(/\s--tools(?:\s|=|$)/.test(text), false);

    // Check CLI validation helper
    assert.equal(validateClaudeCliCommand('claude --tools Read').ok, false);
    assert.equal(
      validateClaudeCliCommand(`claude --settings ${formatJsonCliArg({ disableBundledSkills: true }, 'linux')}`).ok,
      true
    );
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

test('BUG-14: empty machine emits zero speculative global findings and no unverified global settings keys while repo-local lints still fire', () => {
  const home = makeTmp('burnoff-bug14-home-');
  const ws = makeTmp('burnoff-bug14-ws-');
  try {
    const clean = runClaudeStartupAudit({
      homeDir: home,
      cwd: ws,
      hostPlatform: 'win32',
      env: {},
      claudeCodeVersion: '2.1.325'
    });
    assert.equal(clean.summary.issueCount, 0);
    assert.equal(clean.summary.estimatedTurn0ReclaimableTokens, 0);
    assert.equal(clean.claudeCode.checks.artifactTool.status, 'pass');
    assert.equal(clean.claudeCode.checks.bundledSkillsAndWorkflows.status, 'pass');
    assert.equal(clean.claudeCode.checks.bundledSkillsAndWorkflows.fix, null);
    const cleanText = formatClaudeStartupAuditReport(clean);
    assert.equal(cleanText.includes('disableBundledSkills'), false);
    assert.equal(cleanText.includes('disableWorkflows'), false);

    // Repo-local lints (e.g., secret in unignored .claude/settings.local.json) must still trigger.
    writeJson(path.join(ws, '.claude', 'settings.local.json'), {
      permissions: { allow: ['Bash(curl -H "Authorization: Bearer sk-ant-api03-secret-token-for-test-only")'] }
    });
    const repoLinted = runClaudeStartupAudit({
      homeDir: home,
      cwd: ws,
      hostPlatform: 'win32',
      env: {},
      claudeCodeVersion: '2.1.325'
    });
    assert.ok(repoLinted.summary.issueCount >= 1);
    assert.ok(repoLinted.lints.some((l) => l.ruleId === 'BO-SEC-08'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('BUG-18: audit --startup --client both reports distinct per-harness summaries and lints', () => {
  const home = makeTmp('burnoff-bug18-home-');
  const ws = makeTmp('burnoff-bug18-ws-');
  try {
    writeJson(path.join(ws, '.mcp.json'), {
      mcpServers: {
        linear: { command: 'npx', args: ['-y', '@linear/mcp-server'] }
      }
    });
    writeText(path.join(ws, '.agents', 'hooks.json'), '// comment makes JSONC non-strict\n{\n  "hooks": {},\n}\n');
    writeText(path.join(ws, '.agents', 'rules', 'guide.md'), '# Always\n- rule one\n');

    const report = runStartupAudit({
      homeDir: home,
      cwd: ws,
      client: 'both',
      hostPlatform: 'win32',
      env: { ENABLE_TOOL_SEARCH: 'false' },
      claudeCodeVersion: '2.1.325'
    });

    assert.deepEqual(report.harnessesAudited, ['claude-code', 'antigravity']);
    assert.ok(report.summaryByHarness?.['claude-code']);
    assert.ok(report.summaryByHarness?.antigravity);
    assert.equal(report.summaryByHarness['claude-code'].issueCount, 1);
    assert.equal(report.summaryByHarness.antigravity.issueCount, 1);
    assert.equal(
      report.summaryByHarness['claude-code'].issueCount + report.summaryByHarness.antigravity.issueCount,
      report.summary.issueCount
    );
    assert.notEqual(
      report.summaryByHarness['claude-code'].estimatedTurn0ReclaimableTokens,
      report.summaryByHarness.antigravity.estimatedTurn0ReclaimableTokens
    );

    const rendered = formatStartupAuditReport(report);
    const [claudeSection, agSection] = rendered.split('Burnoff Antigravity Turn-0 Startup Audit');
    assert.ok(claudeSection && agSection, 'Expected separate Claude Code and Antigravity sections');
    assert.match(claudeSection, /Burnoff Claude Code Turn-0 Startup Audit \| Findings: 1 \|/);
    assert.match('Burnoff Antigravity Turn-0 Startup Audit' + agSection, /Findings: 1 \| Reclaimable: ~0 tok\/turn/);
    assert.equal(claudeSection.includes('BO-CFG-01'), false);
    assert.match(agSection, /BO-CFG-01/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Phase 4: audit --startup --ci isolates repo-local lints, emits GH annotations, and honors --strict', async () => {
  const home = makeTmp('burnoff-ci-lint-home-');
  const ws = makeTmp('burnoff-ci-lint-ws-');
  const capture = () => {
    let out = '';
    return {
      stream: {
        write: (c) => {
          out += String(c);
          return true;
        }
      },
      read: () => out
    };
  };
  try {
    // Pollute global home with comments + Chrome flag; --ci must ignore homeDir
    writeText(path.join(home, '.claude.json'), '// global comment\n{\n  "claudeInChromeDefaultEnabled": true,\n}\n');
    writeText(path.join(ws, 'CLAUDE.md'), '# Repo Rules\n- Keep functions concise.\n');
    writeJson(path.join(ws, '.mcp.json'), { mcpServers: {} });

    const passOut = capture();
    const passErr = capture();
    const passCode = await runCli(['audit', '--startup', '--ci', '--strict', '--cwd', ws, '--home', home, '--json'], {
      stdout: passOut.stream,
      stderr: passErr.stream
    });
    assert.equal(passCode, 0);
    const passJson = JSON.parse(passOut.read());
    assert.equal(passJson.ci?.verdict, 'PASS');
    assert.equal(passJson.summary.issueCount, 0);

    // Warn-level repo-local JSONC comment in .mcp.json: WARN (exit 0) by default, FAIL (exit 1) with --strict
    writeText(path.join(ws, '.mcp.json'), '// comment triggers BO-CFG-01\n{\n  "mcpServers": {},\n}\n');
    const warnOut = capture();
    const warnCode = await runCli(['audit', '--startup', '--ci', '--github-annotations', '--cwd', ws, '--home', home], {
      stdout: warnOut.stream,
      stderr: capture().stream
    });
    assert.equal(warnCode, 0);
    assert.match(warnOut.read(), /^::warning file=\.mcp\.json,title=BO-CFG-01::/m);
    assert.match(warnOut.read(), /CI Verdict: WARN/);

    const strictFailOut = capture();
    const strictFailCode = await runCli(['audit', '--startup', '--ci', '--strict', '--cwd', ws, '--home', home], {
      stdout: strictFailOut.stream,
      stderr: capture().stream
    });
    assert.equal(strictFailCode, 1);
    assert.match(strictFailOut.read(), /CI Verdict: FAIL/);

    // Warn-level secret in unignored repo-local .claude/settings.local.json emits ::warning and fails under --strict
    writeJson(path.join(ws, '.claude', 'settings.local.json'), {
      permissions: { allow: ['Bash(curl -H "Authorization: Bearer sk-ant-api03-secret-token-for-test-only")'] }
    });
    const secWarnOut = capture();
    const secWarnCode = await runCli(
      ['audit', '--startup', '--ci', '--strict', '--github-annotations', '--cwd', ws, '--home', home],
      { stdout: secWarnOut.stream, stderr: capture().stream }
    );
    assert.equal(secWarnCode, 1);
    assert.match(secWarnOut.read(), /^::warning file=\.claude\/settings\.local\.json,title=BO-SEC-08::/m);

    // claude-sonnet-4-6 in .claude/settings.json is Active on Anthropic API -> info only (never ::error or exit 1)
    writeJson(path.join(ws, '.claude', 'settings.json'), { model: 'claude-sonnet-4-6' });
    const claudeActiveOut = capture();
    const claudeActiveCode = await runCli(
      ['audit', '--startup', '--ci', '--github-annotations', '--cwd', ws, '--home', home],
      { stdout: claudeActiveOut.stream, stderr: capture().stream }
    );
    assert.equal(claudeActiveCode, 0);
    assert.match(claudeActiveOut.read(), /CI Verdict: WARN/);
    assert.equal(claudeActiveOut.read().includes('::error file=.claude/settings.json,title=BO-CFG-09::'), false);

    // Error-level retired model in Antigravity config on/after 2026-11-30 fails even without --strict and emits ::error
    writeJson(path.join(ws, '.agents', 'mcp_config.json'), { model: 'claude-opus-4-6', mcpServers: {} });
    const postNov30Report = runStartupAudit({
      cwd: ws,
      homeDir: home,
      ci: true,
      client: 'antigravity',
      nowMs: Date.parse('2026-11-30T00:00:00Z')
    });
    const agCiEval = evaluateStartupAuditCi(postNov30Report, { cwd: ws });
    assert.equal(agCiEval.verdict, 'FAIL');
    assert.equal(agCiEval.exitCode, 1);
    assert.ok(agCiEval.annotations.some((a) => a.startsWith('::error file=.agents/mcp_config.json,title=BO-CFG-09::')));
    assert.equal(evaluateStartupAuditCi(passJson, { cwd: ws }).verdict, 'PASS');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
