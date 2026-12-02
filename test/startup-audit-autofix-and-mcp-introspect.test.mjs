import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MCP_INTROSPECT_CI_REFUSED_CODE,
  runClaudeStartupAudit,
  runStartupAudit,
  runStartupAuditAsync,
  planStartupAuditFixes,
  applyStartupAuditFixes
} from '../src/cli/startup-audit.mjs';
import { collectClaudeMcpServers } from '../src/cli/startup-audit/mcp-audit.mjs';
import { scanClaudeTelemetrySummary } from '../src/cli/startup-audit/telemetry-scan.mjs';
import { auditClaudeConfigDirAncestorLeak } from '../src/cli/startup-audit/hook-audit.mjs';
import { computeMcpServerCacheKey, getMcpIntrospectCacheDir } from '../src/cli/startup-audit/mcp-introspect.mjs';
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

function makeMockIo() {
  let out = '';
  let err = '';
  return {
    io: {
      stdout: { write: (s) => (out += String(s)) },
      stderr: { write: (s) => (err += String(s)) }
    },
    getStdout: () => out,
    getStderr: () => err
  };
}

function writeMockMcpServerScript(filePath) {
  writeText(
    filePath,
    [
      "import fs from 'node:fs';",
      'const mode = process.argv[2] || "normal";',
      'const markerPath = process.argv[3] || "";',
      'if (markerPath) {',
      '  let count = 0;',
      '  try { count = Number(fs.readFileSync(markerPath, "utf8")) || 0; } catch {}',
      '  fs.writeFileSync(markerPath, String(count + 1), "utf8");',
      '  fs.writeFileSync(markerPath + ".env.json", JSON.stringify(Object.keys(process.env)), "utf8");',
      '}',
      'if (mode === "hang") {',
      '  setInterval(() => {}, 1000);',
      '}',
      'let buf = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (chunk) => {',
      '  buf += chunk;',
      '  let idx;',
      '  while ((idx = buf.indexOf("\\n")) !== -1) {',
      '    const line = buf.slice(0, idx).trim();',
      '    buf = buf.slice(idx + 1);',
      '    if (!line) continue;',
      '    const msg = JSON.parse(line);',
      '    if (msg.method === "initialize") {',
      '      process.stdout.write(JSON.stringify({',
      '        jsonrpc: "2.0",',
      '        id: msg.id,',
      '        result: {',
      '          protocolVersion: "2024-11-05",',
      '          capabilities: { tools: { listChanged: true } },',
      '          serverInfo: { name: "mock-mcp", version: "1.0.0" }',
      '        }',
      '      }) + "\\n");',
      '    } else if (msg.method === "tools/list") {',
      '      if (mode === "hang") return;',
      '      const cursor = msg.params?.cursor;',
      '      if (!cursor) {',
      '        process.stdout.write(JSON.stringify({',
      '          jsonrpc: "2.0",',
      '          id: msg.id,',
      '          result: {',
      '            tools: [',
      '              { name: "short_tool", description: "Reads file", inputSchema: { type: "object", properties: { path: { type: "string" } } } }',
      '            ],',
      '            nextCursor: "page2"',
      '          }',
      '        }) + "\\n");',
      '      } else {',
      '        process.stdout.write(JSON.stringify({',
      '          jsonrpc: "2.0",',
      '          id: msg.id,',
      '          result: {',
      '            tools: [',
      '              { name: "very_long_tool_identifier_that_pushes_past_the_sixty_four_character_limit", description: "Big schema " + "x".repeat(400), inputSchema: { type: "object", properties: { query: { type: "string" } } } }',
      '            ]',
      '          }',
      '        }) + "\\n");',
      '      }',
      '    }',
      '  }',
      '});'
    ].join('\n')
  );
}

test('Phase 6A: underscore MCP server names, recursive conditional rules, .mcp.json metadata filter, manifestDirs, auto client, and JSONC configDir settings', () => {
  const tmp = makeTmp('burnoff-p6a-');
  const home = path.join(tmp, 'home');
  const ws = path.join(tmp, 'ws');
  const manifestDir = path.join(tmp, 'manifests');

  try {
    // 1. Underscore MCP server telemetry
    const nowMs = Date.now();
    const sessJsonl = path.join(home, '.claude', 'projects', 'proj-a', 'sess-1.jsonl');
    writeText(
      sessJsonl,
      [
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(nowMs - 60_000).toISOString(),
          message: {
            content: [
              { type: 'tool_use', name: 'mcp__google_drive__list_files' },
              { type: 'tool_use', name: 'mcp__postgres_ro__run_query' }
            ]
          }
        })
      ].join('\n') + '\n'
    );
    const telemetry = scanClaudeTelemetrySummary({
      projectsDir: path.join(home, '.claude', 'projects'),
      days: 7,
      nowMs
    });
    assert.equal(telemetry.mcpToolCalls7d.google_drive, 1);
    assert.equal(telemetry.mcpToolCalls7d.postgres_ro, 1);

    // 2. Recursive .claude/rules/**/*.md, CLAUDE.local.md, and conditional paths: exclusion
    writeText(path.join(ws, 'CLAUDE.md'), '- Always run tests.\n'.repeat(10));
    writeText(path.join(ws, 'CLAUDE.local.md'), '- Local rule one.\n');
    writeText(path.join(ws, '.claude', 'rules', 'sub', 'always.md'), '- Nested always rule.\n');
    writeText(
      path.join(ws, '.claude', 'rules', 'sub', 'cond.md'),
      '---\npaths:\n  - src/**/*.ts\n---\n' + '- Conditional rule only.\n'.repeat(40)
    );

    // 3. .mcp.json metadata keys ignored; manifestDirs forwarded
    writeJson(path.join(ws, '.mcp.json'), {
      $schema: { title: 'Schema metadata object should be ignored' },
      version: { major: 1 },
      google_drive: { command: 'node', args: ['drv.mjs'], estimatedTokens: 1200 }
    });
    writeJson(path.join(manifestDir, 'google_drive', 'too_long.json'), {
      name: 'a_very_long_tool_name_that_exceeds_sixty_four_characters_total_limit'
    });

    const report = runClaudeStartupAudit({
      homeDir: home,
      cwd: ws,
      nowMs,
      manifestDirs: [manifestDir]
    });

    assert.equal(report.claudeCode.checks.mcpStartupTax.configuredServerNames.includes('google_drive'), true);
    assert.equal(report.claudeCode.checks.mcpStartupTax.configuredServerNames.includes('$schema'), false);
    assert.equal(report.claudeCode.checks.mcpStartupTax.configuredServerNames.includes('version'), false);
    const collected = collectClaudeMcpServers({ workspacePath: ws, claudeJsonParsed: null });
    assert.deepEqual(
      collected.map((s) => s.name),
      ['google_drive']
    );

    const rulesFiles = report.rulesAudit.byHarness.claudeCode.files;
    assert.ok(rulesFiles.some((f) => f.path.endsWith('CLAUDE.local.md')));
    assert.ok(rulesFiles.some((f) => f.path.endsWith('rules/sub/always.md')));
    const condEntry = rulesFiles.find((f) => f.path.endsWith('rules/sub/cond.md'));
    assert.ok(condEntry);
    assert.equal(condEntry.conditional, true);
    assert.equal(condEntry.alwaysOn, false);
    assert.equal(report.rulesAudit.byHarness.claudeCode.conditionalCount, 1);
    assert.ok(report.rulesAudit.byHarness.claudeCode.totalTokensEst < condEntry.tokensEst);

    assert.equal(report.claudeCode.checks.mcpToolNameLength.status, 'warn');
    assert.ok(report.claudeCode.checks.mcpToolNameLength.violations.some((v) => v.serverName === 'google_drive'));

    // 4. auto client detection outside --ci recognizes CLAUDE.md/.mcp.json without .claude dir
    const wsBare = path.join(tmp, 'ws-bare');
    writeText(path.join(wsBare, 'CLAUDE.md'), '# Bare project\n');
    const autoReport = runStartupAudit({ homeDir: path.join(tmp, 'empty-home'), cwd: wsBare, client: 'auto' });
    assert.deepEqual(autoReport.harnessesAudited, ['claude-code']);

    // 5. CLAUDE_CONFIG_DIR/settings.json with JSONC comments parsed via parseJsoncReadOnly
    const customProfile = path.join(home, '.claude-work');
    const wsUnderHome = path.join(home, 'projects', 'app');
    fs.mkdirSync(wsUnderHome, { recursive: true });
    writeText(path.join(home, '.claude', 'CLAUDE.md'), 'ancestor\n'.repeat(20));
    writeText(
      path.join(customProfile, 'settings.json'),
      `{\n  // exclude ancestor file\n  "claudeMdExcludes": ["${path.join(home, '.claude', 'CLAUDE.md').replace(/\\/g, '/')}"]\n}\n`
    );
    const leak = auditClaudeConfigDirAncestorLeak({
      cwd: wsUnderHome,
      homeDir: home,
      env: { CLAUDE_CONFIG_DIR: customProfile },
      repoOnly: false
    });
    assert.equal(leak.status, 'pass');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase 6B: MCP introspection CI gate, secret-stripped env, ~/.burnoff 24h cache, BO-MCP-05 integration, and hard timeout tree kill', async () => {
  const tmp = makeTmp('burnoff-p6b-');
  const home = path.join(tmp, 'home');
  const ws = path.join(tmp, 'ws');
  const serverScript = path.join(tmp, 'mock-mcp.mjs');
  const hangMarker = path.join(tmp, 'hang-count.txt');
  const runMarker = path.join(tmp, 'run-count.txt');

  try {
    writeMockMcpServerScript(serverScript);
    writeJson(path.join(ws, '.claude', 'settings.local.json'), {
      env: { ENABLE_TOOL_SEARCH: 'false' }
    });
    writeJson(path.join(ws, '.mcp.json'), {
      mcpServers: {
        mock_srv: {
          command: process.execPath,
          args: [serverScript, 'normal', runMarker],
          env: {
            LOG_LEVEL: 'debug',
            SECRET_REF: '${ANTHROPIC_API_KEY}'
          }
        }
      }
    });

    const poisonedEnv = {
      ...process.env,
      ANTHROPIC_API_KEY: 'sk-ant-secret-must-not-leak',
      OPENAI_API_KEY: 'sk-openai-secret',
      GITHUB_TOKEN: 'ghp_secret1234567890abcdef',
      AWS_SECRET_ACCESS_KEY: 'aws-secret'
    };

    // 1. --ci refuses --introspect-mcp unless BURNOFF_ALLOW_MCP_SPAWN=1
    const refused = await runStartupAuditAsync({
      cwd: ws,
      homeDir: home,
      ci: true,
      repoOnly: true,
      introspectMcp: true,
      env: poisonedEnv
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.errorCode, MCP_INTROSPECT_CI_REFUSED_CODE);
    assert.equal(fs.existsSync(runMarker), false);

    // 2. CLI --ci --introspect-mcp exits 1
    const { io: ciIo, getStderr: ciStderr } = makeMockIo();
    const ciExit = await runCli(['audit', '--startup', '--ci', '--introspect-mcp', '--cwd', ws, '--home', home], ciIo);
    assert.equal(ciExit, 1);
    assert.match(ciStderr(), /BURNOFF_ALLOW_MCP_SPAWN=1/);
    assert.equal(fs.existsSync(runMarker), false);

    // 3. Local run prints exact command before spawn, strips secrets, measures tools & caches under ~/.burnoff
    const announced = [];
    const first = await runStartupAuditAsync({
      cwd: ws,
      homeDir: home,
      introspectMcp: true,
      env: poisonedEnv,
      onBeforeSpawn: (info) => announced.push(info)
    });
    assert.equal(first.ok, true);
    assert.equal(announced.length, 1);
    assert.equal(announced[0].command, process.execPath);
    assert.ok(announced[0].args.includes(serverScript));
    assert.equal(fs.readFileSync(runMarker, 'utf8'), '1');

    const childEnvKeys = JSON.parse(fs.readFileSync(`${runMarker}.env.json`, 'utf8'));
    assert.equal(childEnvKeys.includes('ANTHROPIC_API_KEY'), false);
    assert.equal(childEnvKeys.includes('OPENAI_API_KEY'), false);
    assert.equal(childEnvKeys.includes('GITHUB_TOKEN'), false);
    assert.equal(childEnvKeys.includes('AWS_SECRET_ACCESS_KEY'), false);
    assert.equal(childEnvKeys.includes('SECRET_REF'), false);
    assert.equal(childEnvKeys.includes('LOG_LEVEL'), true);

    const mi = first.mcpIntrospection;
    assert.equal(mi.totalTools, 2);
    assert.ok(mi.totalSchemaTokens > 100);
    assert.equal(mi.byServer.mock_srv.fromCache, false);
    assert.equal(mi.byServer.mock_srv.listChanged, true);
    assert.equal(first.claudeCode.checks.mcpStartupTax.startupTaxTokensPerTurn, mi.totalSchemaTokens);
    assert.equal(first.claudeCode.checks.mcpStartupTax.unusedEagerServers[0].isEstimated, false);
    assert.equal(first.claudeCode.checks.mcpToolNameLength.status, 'warn');
    assert.ok(
      first.claudeCode.checks.mcpToolNameLength.violations.some((v) => v.fullName.includes('very_long_tool_identifier'))
    );

    // Verify cache lives strictly under ~/.burnoff/cache/mcp-introspect, NEVER in ws
    const cacheDir = getMcpIntrospectCacheDir(home);
    assert.ok(fs.existsSync(cacheDir));
    assert.equal(fs.readdirSync(cacheDir).filter((f) => f.endsWith('.json')).length, 1);
    assert.equal(fs.existsSync(path.join(ws, '.burnoff')), false);

    // 4. Second run uses 24h cache without respawning
    const second = await runStartupAuditAsync({
      cwd: ws,
      homeDir: home,
      introspectMcp: true,
      env: poisonedEnv
    });
    assert.equal(fs.readFileSync(runMarker, 'utf8'), '1');
    assert.equal(second.mcpIntrospection.byServer.mock_srv.fromCache, true);

    // Cache key changes if args or env key names change
    const keyA = computeMcpServerCacheKey({ command: 'node', args: ['a.mjs'], env: { FOO: '1' } });
    const keyB = computeMcpServerCacheKey({ command: 'node', args: ['b.mjs'], env: { FOO: '1' } });
    const keyC = computeMcpServerCacheKey({ command: 'node', args: ['a.mjs'], env: { BAR: '1' } });
    assert.notEqual(keyA, keyB);
    assert.notEqual(keyA, keyC);

    // 5. --ci WITH BURNOFF_ALLOW_MCP_SPAWN=1 succeeds
    const allowedCi = await runStartupAuditAsync({
      cwd: ws,
      homeDir: home,
      ci: true,
      repoOnly: true,
      introspectMcp: true,
      env: { ...poisonedEnv, BURNOFF_ALLOW_MCP_SPAWN: '1' }
    });
    assert.equal(allowedCi.ok, true);

    // 6. Hanging server hits hard timeout and terminates cleanly
    const hangWs = path.join(tmp, 'ws-hang');
    writeJson(path.join(hangWs, '.mcp.json'), {
      mcpServers: {
        hanger: { command: process.execPath, args: [serverScript, 'hang', hangMarker] }
      }
    });
    const hangRes = await runStartupAuditAsync({
      cwd: hangWs,
      homeDir: path.join(tmp, 'home-hang'),
      introspectMcp: true,
      introspectTimeoutMs: 600,
      onBeforeSpawn: () => {}
    });
    assert.equal(hangRes.ok, true);
    assert.equal(hangRes.mcpIntrospection.byServer.hanger.ok, false);
    assert.match(hangRes.mcpIntrospection.byServer.hanger.error, /timed out/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase 6C: Turn-0 auto-fix plans safe diffs, skips JSONC/global files, honors --dry-run/--diff, and applies atomically with backups', async () => {
  const tmp = makeTmp('burnoff-p6c-');
  const home = path.join(tmp, 'home');
  const ws = path.join(tmp, 'ws');

  try {
    // Global file outside cwd must NEVER be mutated
    const globalClaudeJson = path.join(home, '.claude.json');
    writeJson(globalClaudeJson, { claudeInChromeDefaultEnabled: true });
    const globalBefore = fs.readFileSync(globalClaudeJson, 'utf8');

    // Workspace settings with safe fixable keys
    const localSettingsPath = path.join(ws, '.claude', 'settings.local.json');
    writeJson(localSettingsPath, {
      env: { ENABLE_TOOL_SEARCH: 'false' },
      disableArtifact: true,
      claudeInChromeDefaultEnabled: true
    });

    // Workspace JSONC file with comments must be skipped safely
    const commentedSettingsPath = path.join(ws, '.claude', 'settings.json');
    writeText(commentedSettingsPath, '{\n  // user comment preserved\n  "disableArtifact": true\n}\n');
    const commentedBefore = fs.readFileSync(commentedSettingsPath, 'utf8');

    // Oversized root CLAUDE.md (>= 1500 tokens) with HTML comments & excess blank lines + lookup agent candidate
    const filler = Array.from({ length: 130 }, (_, i) => `- Always keep rule ${i} concise in source files.`).join('\n');
    const claudeMdPath = path.join(ws, 'CLAUDE.md');
    writeText(
      claudeMdPath,
      [
        '<!-- verbose maintainer comment ' + 'z'.repeat(180) + ' -->',
        '## Architecture Guidelines',
        filler,
        '',
        '',
        '',
        '',
        '## Domain Reference',
        '- Domain rule A',
        '- Domain rule A',
        ''
      ].join('\n')
    );

    const agentPath = path.join(ws, '.claude', 'agents', 'log-reader.md');
    writeText(agentPath, '---\nname: log-reader\ndescription: Read and search build logs\n---\nSearch logs.\n');

    writeJson(path.join(ws, '.mcp.json'), {
      mcpServers: { github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] } }
    });

    // Dry-run CLI check (--fix --dry-run leaves disk untouched and outputs unified diffs)
    const { io: dryIo, getStdout: dryOut } = makeMockIo();
    const dryCode = await runCli(
      ['audit', '--startup', '--fix', '--dry-run', '--claude-version', '2.1.335', '--cwd', ws, '--home', home],
      dryIo
    );
    assert.equal(dryCode, 0);
    assert.match(dryOut(), /--- a\/\.claude\/settings\.local\.json/);
    assert.match(dryOut(), /--- a\/\.claude\/agents\/log-reader\.md/);
    assert.match(dryOut(), /ENABLE_TOOL_SEARCH/);
    assert.match(dryOut(), /omitClaudeMd: true/);
    assert.equal(fs.readFileSync(commentedSettingsPath, 'utf8'), commentedBefore);
    assert.equal(fs.readFileSync(globalClaudeJson, 'utf8'), globalBefore);
    assert.equal(fs.existsSync(`${localSettingsPath}.burnoff.bak`), false);

    // Programmatic plan & apply check
    const report = runStartupAudit({ cwd: ws, homeDir: home, claudeCodeVersion: '2.1.335' });
    const plan = planStartupAuditFixes(report, { cwd: ws });
    assert.ok(plan.changes.length >= 3);
    assert.ok(plan.skipped.some((s) => s.relPath === '.claude/settings.json' && s.reason === 'jsonc_comments_present'));
    assert.ok(plan.manualSuggestions.some((s) => s.ruleId === 'BO-CFG-01'));
    assert.ok(plan.manualSuggestions.some((s) => s.ruleId === 'BO-RULE-SPLIT'));

    const applied = applyStartupAuditFixes(plan, { dryRun: false, backup: true });
    assert.equal(applied.ok, true);
    assert.ok(applied.applied.length >= 3);
    assert.ok(fs.existsSync(`${localSettingsPath}.burnoff.bak`));

    const updatedLocal = JSON.parse(fs.readFileSync(localSettingsPath, 'utf8'));
    assert.equal(updatedLocal.env.ENABLE_TOOL_SEARCH, 'auto:5');
    assert.equal(updatedLocal.disableArtifact, undefined);
    assert.equal(updatedLocal.enableArtifact, false);
    assert.equal(updatedLocal.claudeInChromeDefaultEnabled, undefined);

    const updatedAgent = fs.readFileSync(agentPath, 'utf8');
    assert.match(updatedAgent, /omitClaudeMd:\s*true/);

    const updatedClaudeMd = fs.readFileSync(claudeMdPath, 'utf8');
    assert.equal(updatedClaudeMd.includes('verbose maintainer comment'), false);

    // JSONC commented settings & global ~/.claude.json untouched after apply
    assert.equal(fs.readFileSync(commentedSettingsPath, 'utf8'), commentedBefore);
    assert.equal(fs.readFileSync(globalClaudeJson, 'utf8'), globalBefore);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
