import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initBurnoff, uninstallBurnoff } from '../src/cli/init.mjs';
import { runDoctor, formatDoctorReport } from '../src/cli/doctor.mjs';
import { runStartupAudit, formatStartupAuditReport } from '../src/cli/startup-audit.mjs';
import { hasNativeNodeSqlite } from '../src/config/paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('initBurnoff --client antigravity merges .agents/hooks.json safely, preserves .agents/ from git exclude, and executes from .agents cwd', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ag-init-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ag-init-home-'));
  try {
    fs.mkdirSync(path.join(tmpDir, '.git', 'info'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.agents'), { recursive: true });
    const hooksPath = path.join(tmpDir, '.agents', 'hooks.json');
    fs.writeFileSync(
      hooksPath,
      JSON.stringify({ 'custom-linter': { PostToolUse: [{ matcher: 'run_command', hooks: [{ command: 'echo ok' }] }] } }, null, 2),
      'utf8'
    );

    const res = initBurnoff({
      cwd: tmpDir,
      homeDir: tmpHome,
      client: 'antigravity',
      packageRoot: REPO_ROOT
    });

    assert.equal(res.ok, true);
    assert.equal(res.antigravityHooksPath, hooksPath);

    const written = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    assert.ok(written['custom-linter'], 'Sibling hook entry must be preserved');
    assert.equal(written.burnoff?.enabled, true);
    assert.equal(Array.isArray(written.burnoff?.PreToolUse), true);
    assert.equal(Array.isArray(written.burnoff?.PostToolUse), true);

    const excludeContent = fs.readFileSync(path.join(tmpDir, '.git', 'info', 'exclude'), 'utf8');
    assert.equal(excludeContent.includes('.agents/'), false);
    assert.equal(excludeContent.includes('.burnoff/'), true);

    // Execute the exact PreToolUse hook command from `<repo>/.agents/` cwd (matching Antigravity runtime)
    const preCmd = written.burnoff.PreToolUse[0].hooks[0].command;
    const run = spawnSync(preCmd, {
      shell: true,
      cwd: path.join(tmpDir, '.agents'),
      input: JSON.stringify({
        conversationId: 'init-smoke',
        cwd: tmpDir,
        toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'cat .env' } }
      }),
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(run.status, 0, `Hook exited non-zero: stderr=${run.stderr}`);
    const out = JSON.parse(run.stdout.trim());
    assert.equal(out.decision, 'deny');

    // Uninstall removes only burnoff key and keeps sibling hook intact
    const un = uninstallBurnoff({ cwd: tmpDir, homeDir: tmpHome, client: 'antigravity' });
    assert.equal(un.updatedAntigravityHooks, true);
    const afterUninstall = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    assert.equal(afterUninstall.burnoff, undefined);
    assert.ok(afterUninstall['custom-linter']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('initBurnoff --client antigravity --global writes ~/.gemini/config/hooks.json and doctor/startup-audit detect it', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ag-global-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ag-global-home-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'GEMINI.md'), '# Project Rules\n- Always run tests.\n', 'utf8');
    fs.mkdirSync(path.join(tmpDir, '.agents', 'rules'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.agents', 'rules', 'ondemand.md'),
      '---\ntrigger: model_decision\n---\n- Optional rule\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, '.agents', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { s1: { command: 'node' }, s2: { command: 'node' }, s3: { command: 'node' } } }),
      'utf8'
    );

    const res = initBurnoff({
      cwd: tmpDir,
      homeDir: tmpHome,
      client: 'antigravity',
      global: true,
      packageRoot: REPO_ROOT
    });
    const expectedGlobal = path.join(tmpHome, '.gemini', 'config', 'hooks.json');
    assert.equal(res.antigravityHooksPath, expectedGlobal);
    assert.equal(fs.existsSync(expectedGlobal), true);

    const doc = await runDoctor({ cwd: tmpDir, homeDir: tmpHome, skipDaemonCheck: true });
    assert.equal(doc.antigravityHooks?.global?.installed, true);
    assert.equal(doc.status, hasNativeNodeSqlite(process.versions.node) ? 'OK' : 'WARN');
    assert.match(formatDoctorReport(doc), /Antigravity\s*: installed/);

    const startup = runStartupAudit({ cwd: tmpDir, homeDir: tmpHome, client: 'antigravity' });
    assert.equal(startup.ok, true);
    assert.deepEqual(startup.harnessesAudited, ['antigravity']);
    assert.equal(startup.rulesAudit.byHarness.antigravity.onDemandCount, 1);
    assert.equal(startup.antigravity.checks.mcpCheck.configuredServerNames.length, 3);
    assert.match(formatStartupAuditReport(startup), /Burnoff Antigravity Turn-0 Startup Audit/);

    const un = uninstallBurnoff({ cwd: tmpDir, homeDir: tmpHome, client: 'antigravity', global: true });
    assert.equal(un.removedAntigravityHooks, true);
    assert.equal(fs.existsSync(expectedGlobal), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
