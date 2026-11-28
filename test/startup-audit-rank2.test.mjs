import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  LIST_CHANGED_PREFIX_THRESHOLD,
  scanMcpListChangedCapabilities,
  estimateSubagentMcpInstructionsTax,
  runClaudeStartupAudit,
  runAntigravityStartupAudit,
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

test('BO-MCP-06 (#2812): scans capabilities.tools.listChanged & runtime notifications with 20k prefix guard and disabled exclusion', () => {
  const home = makeTmp('burnoff-r2-mcp06-home-');
  const ws = makeTmp('burnoff-r2-mcp06-ws-');
  const manifestRoot = makeTmp('burnoff-r2-mcp06-manifests-');
  try {
    writeJson(path.join(ws, '.mcp.json'), {
      mcpServers: {
        dynSrv: { command: 'node', capabilities: { tools: { listChanged: true } } },
        offSrv: { command: 'node', disabled: true, capabilities: { tools: { listChanged: true } } }
      }
    });
    writeJson(path.join(manifestRoot, 'dynManifest', 'capabilities.json'), {
      result: { capabilities: { tools: { listChanged: true } } }
    });

    // No telemetry -> warn
    const noTele = scanMcpListChangedCapabilities({
      homeDir: home,
      workspacePath: ws,
      manifestDirs: [manifestRoot]
    });
    assert.equal(noTele.status, 'warn');
    assert.deepEqual(noTele.flaggedServers.map((s) => s.serverName).sort(), ['dynManifest', 'dynSrv']);

    // Observed cached prefix <= 20k -> suppressed to info
    const projDir = path.join(home, '.claude', 'projects', 'demo');
    writeText(
      path.join(projDir, 's-small.jsonl'),
      JSON.stringify({
        type: 'assistant',
        version: '2.1.325',
        message: {
          usage: { cache_read_input_tokens: 15000, cache_creation_input_tokens: 3000 },
          content: []
        }
      }) + '\n'
    );
    const suppressed = runClaudeStartupAudit({
      homeDir: home,
      cwd: ws,
      manifestDirs: [manifestRoot]
    });
    assert.equal(suppressed.claudeCode.checks.mcpListChanged.status, 'info');
    assert.equal(suppressed.claudeCode.checks.mcpListChanged.suppressedByPrefixGuard, true);
    assert.equal(suppressed.claudeCode.checks.mcpListChanged.cachedPrefixThreshold, LIST_CHANGED_PREFIX_THRESHOLD);
    assert.equal(suppressed.lints.filter((l) => l.ruleId === 'BO-MCP-06').length, 0);

    // Observed cached prefix > 20k + runtime notification -> warn
    writeText(
      path.join(projDir, 's-large.jsonl'),
      [
        JSON.stringify({
          type: 'assistant',
          version: '2.1.325',
          message: {
            usage: { cache_read_input_tokens: 25000, cache_creation_input_tokens: 0 },
            content: []
          }
        }),
        JSON.stringify({
          type: 'system',
          method: 'notifications/tools/list_changed',
          server: 'rtSrv'
        })
      ].join('\n') + '\n'
    );
    const warned = runClaudeStartupAudit({
      homeDir: home,
      cwd: ws,
      manifestDirs: [manifestRoot]
    });
    const mcp06 = warned.lints.filter((l) => l.ruleId === 'BO-MCP-06');
    assert.equal(mcp06.length, 3);
    assert.ok(mcp06.some((l) => l.message.includes('dynSrv')));
    assert.ok(mcp06.some((l) => l.message.includes('dynManifest')));
    assert.ok(mcp06.some((l) => l.message.includes('rtSrv')));
    assert.equal(mcp06.some((l) => l.message.includes('offSrv')), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(manifestRoot, { recursive: true, force: true });
  }
});

test('BO-MCP-09 (#104791): enforces >5 servers + subagent guard, custom agent narrow tools:, and exact mcp_instructions_delta sizing', () => {
  const home = makeTmp('burnoff-r2-mcp09-home-');
  const ws = makeTmp('burnoff-r2-mcp09-ws-');
  try {
    // 5 servers + 3 subagents -> pass
    const fiveSrvs = estimateSubagentMcpInstructionsTax({
      connectedServerNames: ['s1', 's2', 's3', 's4', 's5'],
      subagentCount: 3
    });
    assert.equal(fiveSrvs.triggered, false);
    assert.equal(fiveSrvs.status, 'pass');

    // 6 servers + 0 subagents -> pass
    const mcpServers = {};
    for (let i = 1; i <= 6; i++) {
      mcpServers[`srv${i}`] = { command: 'node' };
    }
    writeJson(path.join(ws, '.mcp.json'), { mcpServers });
    const noSub = runClaudeStartupAudit({ homeDir: home, cwd: ws });
    assert.equal(noSub.claudeCode.checks.subagentMcpInstructionsTax.triggered, false);
    assert.equal(noSub.lints.filter((l) => l.ruleId === 'BO-MCP-09').length, 0);

    // Custom agent with narrow `tools:` allowlist still triggers #104791
    writeText(
      path.join(home, '.claude', 'agents', 'auditor.md'),
      '---\nname: auditor\ntools: Read, Grep\n---\nAudit repository files.\n'
    );
    const withCustomAgent = runClaudeStartupAudit({ homeDir: home, cwd: ws });
    assert.equal(withCustomAgent.claudeCode.checks.subagentMcpInstructionsTax.triggered, true);
    assert.equal(withCustomAgent.claudeCode.checks.subagentMcpInstructionsTax.perSubagentTokensEst, 3600);
    assert.equal(withCustomAgent.claudeCode.checks.customAgents.narrowToolsAgents, 1);
    const mcp09Custom = withCustomAgent.lints.filter((l) => l.ruleId === 'BO-MCP-09');
    assert.equal(mcp09Custom.length, 1);
    assert.match(mcp09Custom[0].message, /narrow tools: allowlists/);

    // Observed Agent tool_use spawns + exact mcp_instructions_delta payload
    writeText(
      path.join(home, '.claude', 'projects', 'demo', 'subagents.jsonl'),
      [
        JSON.stringify({
          type: 'assistant',
          version: '2.1.325',
          message: {
            content: [
              { type: 'tool_use', name: 'Agent', input: {} },
              { type: 'tool_use', name: 'Agent', input: {} }
            ]
          }
        }),
        JSON.stringify({
          type: 'attachment',
          attachment: {
            type: 'mcp_instructions_delta',
            content: 'z'.repeat(16000)
          }
        })
      ].join('\n') + '\n'
    );
    const exactRes = runClaudeStartupAudit({ homeDir: home, cwd: ws });
    const tax = exactRes.claudeCode.checks.subagentMcpInstructionsTax;
    assert.equal(tax.triggered, true);
    assert.equal(tax.subagentCount, 2);
    assert.equal(tax.perSubagentTokensEst, 4000);
    assert.equal(tax.totalTaxTokens, 8000);
    assert.equal(tax.isEstimated, false);

    const formatted = formatClaudeStartupAuditReport(exactRes);
    assert.match(formatted, /Subagent mcp_instructions_delta tax \(#104791\)/);
    assert.match(formatted, /BO-MCP-09/);
    assert.equal(formatted.includes('\u2014'), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Antigravity Turn-0 parity: BO-CFG-01 harness, BO-MCP-05, BO-MCP-06, BO-MCP-07 (#1530), and BO-CFG-12 (#1890)', () => {
  const home = makeTmp('burnoff-ag-parity-home-');
  const ws = makeTmp('burnoff-ag-parity-ws-');
  try {
    fs.mkdirSync(path.join(home, '.gemini', 'config', 'plugins', 'demo-plugin'), { recursive: true });
    writeText(
      path.join(ws, '.agents', 'hooks.json'),
      '// JSONC comment\n{\n  "hooks": {}\n}\n'
    );
    writeJson(path.join(ws, '.agents', 'mcp_config.json'), {
      mcpServers: {
        very_long_antigravity_mcp_server_alias_name: {
          command: 'node',
          capabilities: { tools: { listChanged: true } },
          tools: ['create_or_update_pull_request_review_comment_thread'],
          description: 'd'.repeat(17000)
        }
      }
    });
    writeJson(path.join(ws, 'package.json'), {
      name: 'ag-parity-demo',
      scripts: {
        acpStdio: 'antigravity acp --stdio',
        acpCustom: 'antigravity acp --agent reviewer-bot'
      }
    });

    const agReport = runAntigravityStartupAudit({ homeDir: home, cwd: ws });
    const cfg01 = agReport.lints.find((l) => l.ruleId === 'BO-CFG-01');
    const mcp05 = agReport.lints.find((l) => l.ruleId === 'BO-MCP-05');
    const mcp06 = agReport.lints.find((l) => l.ruleId === 'BO-MCP-06');
    const mcp07 = agReport.lints.find((l) => l.ruleId === 'BO-MCP-07');
    const cfg12 = agReport.lints.find((l) => l.ruleId === 'BO-CFG-12');

    assert.ok(cfg01 && cfg01.harness === 'antigravity');
    assert.ok(mcp05 && mcp05.harness === 'antigravity');
    assert.ok(mcp06 && mcp06.harness === 'antigravity');
    assert.ok(mcp07 && mcp07.harness === 'antigravity' && mcp07.severity === 'warn');
    assert.match(mcp07.message, /16,384 bytes/);
    assert.match(mcp07.message, /1 plugin\(s\)/);
    assert.ok(cfg12 && cfg12.harness === 'antigravity' && cfg12.severity === 'warn');
    assert.match(cfg12.message, /4\.0x \(est\.\)/);
    assert.equal(agReport.antigravity.checks.mcpCheck.acpStdioDetected, true);
    assert.equal(agReport.antigravity.checks.mcpCheck.eagerGateActive, true);
    assert.equal(agReport.antigravity.checks.acpStdioManifest.status, 'warn');
    assert.equal(agReport.antigravity.checks.acpCustomAgent.status, 'warn');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
