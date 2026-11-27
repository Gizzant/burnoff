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

test('burnoff BO-CFG-01 & BO-CFG-02: strict JSON lint and misplaced Chrome key warning', () => {
  const home = makeTmp('burnoff-r1-0102-home-');
  const ws = makeTmp('burnoff-r1-0102-ws-');
  try {
    writeJson(path.join(home, '.claude.json'), {
      claudeInChromeDefaultEnabled: false,
      note: 'https://api.anthropic.com // inside string'
    });
    assert.equal(inspectJsoncSyntax(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).hasNonStrictSyntax, false);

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
      model: 'claude-opus-4-6'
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

    const preNov30 = runClaudeStartupAudit({
      homeDir: home,
      cwd: ws,
      env: { GEMINI_MODEL: 'gemini-4-argon' },
      nowMs: Date.parse('2026-11-27T12:00:00Z')
    });
    assert.equal(preNov30.lints.filter((l) => l.ruleId === 'BO-MCP-05').length, 1);
    assert.equal(preNov30.lints.filter((l) => l.ruleId === 'BO-SEC-08').length, 1);

    const cfg09Pre = preNov30.lints.filter((l) => l.ruleId === 'BO-CFG-09');
    assert.ok(cfg09Pre.some((l) => l.severity === 'error' && l.message.includes('claude-opus-4-6')));
    assert.ok(cfg09Pre.some((l) => l.severity === 'warn' && l.message.includes('gemini-3.8-flash-high')));
    assert.ok(cfg09Pre.some((l) => l.severity === 'warn' && l.message.includes('gemini-4-argon')));
    assert.ok(cfg09Pre.some((l) => l.severity === 'warn' && l.message.includes('--tools')));

    const postNov30 = runClaudeStartupAudit({
      homeDir: home,
      cwd: ws,
      env: { GEMINI_MODEL: 'gemini-4-argon' },
      nowMs: Date.parse('2026-12-01T00:00:00Z')
    });
    const cfg09Post = postNov30.lints.filter((l) => l.ruleId === 'BO-CFG-09');
    assert.ok(cfg09Post.some((l) => l.severity === 'error' && l.message.includes('gemini-3.8-flash-high')));
    assert.ok(cfg09Post.some((l) => l.severity === 'error' && l.message.includes('gemini-4-argon')));

    const jsonText = JSON.stringify(preNov30);
    const reportText = formatClaudeStartupAuditReport(preNov30);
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
