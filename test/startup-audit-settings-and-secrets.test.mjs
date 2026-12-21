import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  inspectJsoncSyntax,
  parseJsoncReadOnly,
  scanMcpToolNameLengthViolations,
  runClaudeStartupAudit,
  runAntigravityStartupAudit,
  formatClaudeStartupAuditReport,
  RETIRED_MODELS_SPEC
} from '../src/cli/startup-audit.mjs';
import { auditClaudeSessions } from '../src/cli/audit.mjs';
import { resolveModelRateCard } from '../src/config/pricing.mjs';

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

test('burnoff BO-CFG-01 & BO-CFG-02: strict JSON lint and misplaced Chrome key warning', () => {
  const home = makeTmp('burnoff-r1-0102-home-');
  const ws = makeTmp('burnoff-r1-0102-ws-');
  try {
    writeJson(path.join(home, '.claude.json'), {
      claudeInChromeDefaultEnabled: false,
      note: 'https://api.anthropic.com // inside string'
    });
    assert.equal(
      inspectJsoncSyntax(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).hasNonStrictSyntax,
      false
    );

    writeText(
      path.join(home, '.claude', 'settings.json'),
      `{
        // non-strict comment
        "claudeInChromeDefaultEnabled": true,
      }`
    );
    const parsed = parseJsoncReadOnly(path.join(home, '.claude', 'settings.json'));
    assert.equal(parsed.strictJsonValid, false);
    assert.match(parsed.strict_json_syntax_warning, /Strict JSON warning:/);

    const res = runClaudeStartupAudit({ homeDir: home, cwd: ws, env: {} });
    assert.equal(res.claudeCode.checks.chromeDefaultEnabled.status, 'pass');
    assert.equal(res.lints.filter((l) => l.ruleId === 'BO-CFG-01').length, 1);
    assert.equal(res.lints.filter((l) => l.ruleId === 'BO-CFG-02').length, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('burnoff BO-CFG-03 & BO-CFG-04: SSH override and custom gateway fallback across versions', () => {
  const home = makeTmp('burnoff-r1-0304-home-');
  const ws = makeTmp('burnoff-r1-0304-ws-');
  try {
    writeJson(path.join(ws, '.mcp.json'), {
      mcpServers: {
        linear: { command: 'npx', args: ['-y', '@linear/mcp'] }
      }
    });

    const active = runClaudeStartupAudit({
      homeDir: home,
      cwd: ws,
      env: {
        SSH_CONNECTION: '10.0.0.1 22 10.0.0.2 55555',
        ANTHROPIC_BASE_URL: 'https://openrouter.ai/api'
      },
      claudeCodeVersion: '2.1.325'
    });
    assert.equal(active.claudeCode.checks.mcpStartupTax.eagerGateActive, true);
    assert.ok(active.claudeCode.checks.mcpStartupTax.gateReasons.includes('ssh_forced_disable_experimental_betas'));
    assert.ok(active.claudeCode.checks.mcpStartupTax.gateReasons.includes('custom_gateway_toolsearch_fallback'));
    assert.equal(active.lints.filter((l) => l.ruleId === 'BO-CFG-03').length, 1);
    assert.equal(active.lints.filter((l) => l.ruleId === 'BO-CFG-04').length, 1);

    const verified = runClaudeStartupAudit({
      homeDir: home,
      cwd: ws,
      env: {
        ANTHROPIC_BASE_URL: 'https://openrouter.ai/api',
        BURNOFF_GATEWAY_VERIFIED_TOOL_SEARCH: '1'
      },
      claudeCodeVersion: '2.1.325'
    });
    assert.equal(verified.claudeCode.checks.mcpStartupTax.eagerGateActive, false);
    assert.equal(verified.lints.filter((l) => l.ruleId === 'BO-CFG-04').length, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('burnoff BO-MCP-05, BO-SEC-08 & BO-CFG-09: 64-char MCP tool guard, redacted secrets, and retired model pins', () => {
  const home = makeTmp('burnoff-r1-sec-home-');
  const ws = makeTmp('burnoff-r1-sec-ws-');
  const rawSecrets = [
    'sk-proj-secretBurnoffKey123456',
    'ghp_burnoffGitHubPat1234567890',
    'Bearer burnoff_secret_bearer_token'
  ];
  try {
    writeJson(path.join(ws, '.mcp.json'), {
      mcpServers: {
        disabled_super_long_server_alias_for_test: {
          command: 'node',
          disabled: true,
          tools: ['super_long_tool_name_that_should_be_ignored_because_disabled']
        },
        active_super_long_mcp_server_alias: {
          command: 'node',
          tools: ['create_or_update_pull_request_review_comment_thread']
        }
      }
    });

    writeJson(path.join(ws, '.claude', 'settings.local.json'), {
      permissions: {
        allow: [
          `Bash(API_KEY=${rawSecrets[0]} node index.mjs)`,
          `Bash(GH_TOKEN=${rawSecrets[1]} gh issue list)`,
          `Bash(curl -H "Authorization: ${rawSecrets[2]}" https://example.com)`
        ]
      }
    });

    writeJson(path.join(home, '.claude', 'settings.json'), {
      model: 'claude-opus-4-6',
      env: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-6', ANTHROPIC_MODEL: 'gpt-oss-120b' }
    });
    writeJson(path.join(ws, 'package.json'), {
      name: 'burnoff-r1-demo',
      scripts: {
        agent: 'claude --tools Read,Bash -p "check"',
        eval: 'node run.mjs --model gemini-3.8-flash-high'
      }
    });

    const direct = scanMcpToolNameLengthViolations({ homeDir: home, workspacePath: ws });
    assert.equal(direct.violations.length, 1);

    // Claude Code: claude-opus-4-6 & claude-sonnet-4-6 emit info (never error) both before and after Nov 30;
    // gpt-oss-120b is skipped on native Claude Code and info-only on custom gateway.
    for (const checkDate of ['2026-11-27T12:00:00Z', '2026-12-02T12:00:00Z']) {
      const claudeRes = runClaudeStartupAudit({
        homeDir: home,
        cwd: ws,
        env: { GEMINI_MODEL: 'gemini-4-argon' },
        nowMs: Date.parse(checkDate)
      });
      assert.equal(claudeRes.lints.filter((l) => l.ruleId === 'BO-MCP-05').length, 1);
      assert.equal(claudeRes.lints.filter((l) => l.ruleId === 'BO-SEC-08').length, 1);
      const cfg09 = claudeRes.lints.filter((l) => l.ruleId === 'BO-CFG-09');
      const opusLint = cfg09.find((l) => l.message.includes('claude-opus-4-6'));
      const sonnetLint = cfg09.find((l) => l.message.includes('claude-sonnet-4-6'));
      assert.ok(opusLint && opusLint.severity === 'info');
      assert.ok(sonnetLint && sonnetLint.severity === 'info');
      assert.equal(opusLint.sourceUrl, RETIRED_MODELS_SPEC['claude-opus-4-6'].anthropicApi.sourceUrl);
      assert.equal(opusLint.checkedOn, '2026-11-27');
      assert.equal(
        cfg09.some((l) => l.severity === 'error'),
        false
      );
      assert.equal(
        cfg09.some((l) => l.message.includes('gpt-oss-120b')),
        false
      );
      assert.equal(
        cfg09.some((l) => l.message.includes('gemini-4-argon')),
        false
      );
      assert.ok(cfg09.some((l) => l.severity === 'warn' && l.message.includes('--tools')));
    }

    const gatewayRes = runClaudeStartupAudit({
      homeDir: home,
      cwd: ws,
      env: { ANTHROPIC_BASE_URL: 'https://openrouter.ai/api' },
      nowMs: Date.parse('2026-11-27T12:00:00Z')
    });
    const gwOss = gatewayRes.lints.find((l) => l.ruleId === 'BO-CFG-09' && l.message.includes('gpt-oss-120b'));
    assert.ok(gwOss && gwOss.severity === 'info');

    // Antigravity: all 5 models emit warn on 2026-11-27; on 2026-11-30T00:00:00Z the three fully removed
    // models become errors while the Enterprise-only ones (Argon, 3.8 Flash) stay warn.
    const enterpriseOnlyTokens = new Set(['gemini-3.8-flash-high', 'gemini-4-argon']);
    writeJson(path.join(ws, '.agents', 'settings.json'), {
      model: 'claude-opus-4-6',
      defaultModel: 'claude-sonnet-4-6',
      env: { GEMINI_MODEL: 'gpt-oss-120b' }
    });
    const agPre = runAntigravityStartupAudit({
      homeDir: home,
      cwd: ws,
      env: { GEMINI_MODEL: 'gemini-4-argon' },
      nowMs: Date.parse('2026-11-27T12:00:00Z')
    });
    const agPreCfg09 = agPre.lints.filter((l) => l.ruleId === 'BO-CFG-09');
    for (const modelToken of [
      'gemini-3.8-flash-high',
      'gemini-4-argon',
      'claude-opus-4-6',
      'claude-sonnet-4-6',
      'gpt-oss-120b'
    ]) {
      const m = agPreCfg09.find((l) => l.message.includes(modelToken));
      assert.ok(m, `Expected Antigravity warn lint for ${modelToken}`);
      assert.equal(m.severity, 'warn');
      assert.equal(m.harness, 'antigravity');
      assert.equal(m.sourceUrl, 'https://antigravity.google/docs/models');
      assert.equal(m.checkedOn, enterpriseOnlyTokens.has(modelToken) ? '2026-12-21' : '2026-11-27');
    }

    const agPost = runAntigravityStartupAudit({
      homeDir: home,
      cwd: ws,
      env: { GEMINI_MODEL: 'gemini-4-argon' },
      nowMs: Date.parse('2026-11-30T00:00:00Z')
    });
    const agPostCfg09 = agPost.lints.filter((l) => l.ruleId === 'BO-CFG-09');
    for (const modelToken of [
      'gemini-3.8-flash-high',
      'gemini-4-argon',
      'claude-opus-4-6',
      'claude-sonnet-4-6',
      'gpt-oss-120b'
    ]) {
      const m = agPostCfg09.find((l) => l.message.includes(modelToken));
      const expected = enterpriseOnlyTokens.has(modelToken) ? 'warn' : 'error';
      assert.ok(m && m.severity === expected, `Expected Antigravity ${expected} lint on 2026-11-30 for ${modelToken}`);
    }

    const jsonText = JSON.stringify(gatewayRes);
    const reportText = formatClaudeStartupAuditReport(gatewayRes);
    for (const secret of rawSecrets) {
      assert.equal(jsonText.includes(secret), false, `Secret leaked in JSON: ${secret}`);
      assert.equal(reportText.includes(secret), false, `Secret leaked in text: ${secret}`);
    }
    assert.equal(reportText.includes('\u2014'), false);
    assert.match(reportText, /Silent-Failure & Security Lints:/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('P0 Dec 1 Carbon/Argon valuation: audit.mjs uses step.createdAt instead of wall-clock nowMs', () => {
  const home = makeTmp('burnoff-p0-pricing-home-');
  try {
    const sessPath = path.join(home, 'carbon-argon-history.jsonl');
    const lines = [
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-11-27T12:00:00Z',
        message: {
          id: 'msg_pre1',
          model: 'gemini-4-carbon',
          usage: { input_tokens: 1_000_000, output_tokens: 0 }
        }
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-11-28T12:00:00Z',
        message: {
          id: 'msg_pre2',
          model: 'gemini-4-argon',
          usage: { input_tokens: 1_000_000, output_tokens: 0 }
        }
      })
    ];
    writeText(sessPath, lines.join('\n') + '\n');

    // Auditing historical Nov 27-28 session on Dec 5 must still bill introductory $2/1M ($4.00 total, NOT $8.00)
    const audit = auditClaudeSessions({
      sessionPath: sessPath,
      homeDir: home,
      nowMs: Date.parse('2026-12-05T12:00:00Z')
    });
    assert.equal(audit.totals.estimatedCostUsd, 4);

    // Synced pricing.mjs alias resolves m427 -> gemini-4-carbon
    const aliasRate = resolveModelRateCard({
      model: 'm427',
      promptTokens: 1000,
      eventTimestampUtc: '2026-11-27T12:00:00Z'
    });
    assert.equal(aliasRate.modelId, 'gemini-4-carbon');
    assert.equal(aliasRate.inputPer1M, 2);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
