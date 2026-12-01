import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isLocalhostBaseUrl,
  runClaudeStartupAudit,
  runAntigravityStartupAudit,
  formatClaudeStartupAuditReport,
  formatAntigravityStartupAuditReport
} from '../src/cli/startup-audit.mjs';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeMcpFixture(workspaceDir, serverCount = 4) {
  const mcpServers = {};
  for (let i = 1; i <= serverCount; i += 1) {
    mcpServers[`srv${i}`] = { command: 'node', args: [`srv${i}.js`] };
  }
  fs.writeFileSync(path.join(workspaceDir, '.mcp.json'), JSON.stringify({ mcpServers }, null, 2), 'utf8');
}

test('Rank 7 BO-MCP-10: suppresses coarse meta-tool coaching when native deferred ToolSearch is healthy', () => {
  const tmpDir = makeTmpDir('burnoff-rank7-deferred-');
  const homeDir = path.join(tmpDir, 'home');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  writeMcpFixture(wsDir, 5);

  const report = runClaudeStartupAudit({
    homeDir,
    cwd: wsDir,
    env: {},
    claudeCodeVersion: '2.1.331'
  });

  const mcpTax = report.claudeCode.checks.mcpStartupTax;
  const rank7 = report.claudeCode.checks.mcpProxyAndMetaTool;
  assert.equal(mcpTax.eagerGateActive, false);
  assert.equal(rank7.proxyCacheBackfireTrap, false);
  assert.equal(rank7.coarseMetaToolCoaching, false);
  assert.equal(report.lints.filter((l) => l.ruleId === 'BO-MCP-10').length, 0);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Rank 7 BO-MCP-10: emits coarse meta-tool coaching strictly when eagerGateActive is true', () => {
  const tmpDir = makeTmpDir('burnoff-rank7-eager-');
  const homeDir = path.join(tmpDir, 'home');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  writeMcpFixture(wsDir, 4);

  const disabledReport = runClaudeStartupAudit({
    homeDir,
    cwd: wsDir,
    env: { ENABLE_TOOL_SEARCH: 'false' },
    claudeCodeVersion: '2.1.331'
  });
  const rank7Disabled = disabledReport.claudeCode.checks.mcpProxyAndMetaTool;
  assert.equal(disabledReport.claudeCode.checks.mcpStartupTax.eagerGateActive, true);
  assert.equal(rank7Disabled.coarseMetaToolCoaching, true);
  assert.equal(rank7Disabled.proxyCacheBackfireTrap, false);
  const infoLints = disabledReport.lints.filter((l) => l.ruleId === 'BO-MCP-10');
  assert.equal(infoLints.length, 1);
  assert.equal(infoLints[0].kind, 'eager_coarse_meta_tool');
  assert.equal(infoLints[0].severity, 'info');

  const formatted = formatClaudeStartupAuditReport(disabledReport);
  assert.match(formatted, /BO-MCP-10/);
  assert.ok(!formatted.includes('\u2014'));

  const sshReport = runClaudeStartupAudit({
    homeDir,
    cwd: wsDir,
    env: { SSH_CONNECTION: '10.0.0.1 22 10.0.0.2 22' },
    claudeCodeVersion: '2.1.331'
  });
  assert.equal(sshReport.claudeCode.checks.mcpProxyAndMetaTool.coarseMetaToolCoaching, true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Rank 7 BO-MCP-10: detects localhost ANTHROPIC_BASE_URL MCP proxy CACHE-BACKFIRE TRAP and respects verified flag', () => {
  assert.equal(isLocalhostBaseUrl('http://127.0.0.1:8787'), true);
  assert.equal(isLocalhostBaseUrl('http://localhost:4000/mcp-proxy'), true);
  assert.equal(isLocalhostBaseUrl('https://openrouter.ai/api'), false);

  const tmpDir = makeTmpDir('burnoff-rank7-localproxy-');
  const homeDir = path.join(tmpDir, 'home');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  writeMcpFixture(wsDir, 3);

  const trapReport = runClaudeStartupAudit({
    homeDir,
    cwd: wsDir,
    env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8787/mcp-proxy' },
    claudeCodeVersion: '2.1.331'
  });
  const rank7Trap = trapReport.claudeCode.checks.mcpProxyAndMetaTool;
  assert.equal(rank7Trap.isLocalhostProxy, true);
  assert.equal(rank7Trap.proxyCacheBackfireTrap, true);
  const trapLints = trapReport.lints.filter((l) => l.ruleId === 'BO-MCP-10');
  assert.equal(trapLints.length, 1);
  assert.equal(trapLints[0].severity, 'warn');
  assert.equal(trapLints[0].kind, 'proxy_cache_backfire');
  assert.match(trapLints[0].message, /CACHE-BACKFIRE TRAP/);
  assert.ok(trapReport.summary.issueCount >= 1);

  const verifiedReport = runClaudeStartupAudit({
    homeDir,
    cwd: wsDir,
    env: {
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:8787/mcp-proxy',
      BURNOFF_GATEWAY_VERIFIED_TOOL_SEARCH: '1'
    },
    claudeCodeVersion: '2.1.331'
  });
  assert.equal(verifiedReport.claudeCode.checks.mcpProxyAndMetaTool.proxyCacheBackfireTrap, false);
  assert.equal(verifiedReport.claudeCode.checks.mcpProxyAndMetaTool.coarseMetaToolCoaching, false);
  assert.equal(verifiedReport.lints.filter((l) => l.ruleId === 'BO-MCP-10').length, 0);

  const remoteReport = runClaudeStartupAudit({
    homeDir,
    cwd: wsDir,
    env: { ANTHROPIC_BASE_URL: 'https://openrouter.ai/api' },
    claudeCodeVersion: '2.1.331'
  });
  assert.equal(remoteReport.claudeCode.checks.mcpProxyAndMetaTool.proxyCacheBackfireTrap, false);
  assert.equal(remoteReport.claudeCode.checks.mcpProxyAndMetaTool.coarseMetaToolCoaching, true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Rank 7 BO-MCP-10: suppresses lazy Antigravity IDE MCP warnings and fires only when eager or ACP --stdio is active', () => {
  const tmpDir = makeTmpDir('burnoff-rank7-ag-');
  const homeDir = path.join(tmpDir, 'home');
  const wsDir = path.join(tmpDir, 'ws');
  const agentsDir = path.join(wsDir, '.agents');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(agentsDir, { recursive: true });

  fs.writeFileSync(
    path.join(agentsDir, 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        one: { command: 'node', args: ['one.js'] },
        two: { command: 'node', args: ['two.js'] },
        three: { command: 'node', args: ['three.js'] }
      }
    }),
    'utf8'
  );
  const lazyAg = runAntigravityStartupAudit({ homeDir, cwd: wsDir });
  assert.equal(lazyAg.antigravity.checks.mcpCheck.eagerGateActive, false);
  assert.equal(lazyAg.antigravity.checks.mcpCheck.startupTaxTokensPerTurn, 0);
  assert.equal(lazyAg.antigravity.checks.mcpProxyAndMetaTool.coarseMetaToolCoaching, false);
  assert.equal(lazyAg.lints.filter((l) => l.ruleId === 'BO-MCP-10').length, 0);
  assert.equal(lazyAg.summary.issueCount, 0);

  fs.writeFileSync(
    path.join(agentsDir, 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        one: { command: 'node', args: ['one.js'], eager: true },
        two: { command: 'node', args: ['two.js'] },
        three: { command: 'node', args: ['three.js'] }
      }
    }),
    'utf8'
  );
  const eagerAg = runAntigravityStartupAudit({ homeDir, cwd: wsDir });
  assert.equal(eagerAg.antigravity.checks.mcpCheck.eagerGateActive, true);
  assert.equal(eagerAg.antigravity.checks.mcpProxyAndMetaTool.coarseMetaToolCoaching, true);
  assert.equal(eagerAg.lints.filter((l) => l.ruleId === 'BO-MCP-10').length, 1);
  assert.equal(eagerAg.summary.issueCount, 0);

  const formattedAg = formatAntigravityStartupAuditReport(eagerAg);
  assert.match(formattedAg, /BO-MCP-10/);
  assert.ok(!formattedAg.includes('\u2014'));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
