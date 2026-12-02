/**
 * End-to-end packaging and npx-style shim subprocess tests across Claude Code and Google Antigravity.
 * Verifies the exact tarball produced by `npm pack` works inside space-containing paths.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTmp(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test('Rank 1 E2E: npm pack tarball ships clean manifest and works from space-containing npx-style paths', () => {
  const tmp = makeTmp('burnoff-e2e-pack-');
  try {
    const packDir = path.join(tmp, 'pack-out');
    fs.mkdirSync(packDir, { recursive: true });
    const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const packRes = fs.existsSync(npmCli)
      ? spawnSync(process.execPath, [npmCli, 'pack', '--pack-destination', packDir, '--json'], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          windowsHide: true
        })
      : spawnSync('npm', ['pack', '--pack-destination', packDir, '--json'], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          shell: process.platform === 'win32',
          windowsHide: true
        });
    assert.equal(packRes.status, 0, `npm pack failed: ${packRes.stderr}`);
    const packInfo = JSON.parse(packRes.stdout.trim());
    const entry = Array.isArray(packInfo) ? packInfo[0] : packInfo;
    const tgzPath = path.join(packDir, entry.filename);
    assert.equal(fs.existsSync(tgzPath), true, `Missing packed tarball: ${tgzPath}`);

    const packagedPaths = (entry.files || []).map((f) => String(f.path || ''));
    assert.ok(packagedPaths.includes('hooks/hooks.json'), 'tarball must include hooks/hooks.json');
    for (const forbidden of [
      'burnoff_eval/',
      'BAD_HABIT_VALIDATION_REPORT.md',
      'task.md',
      'simulate_bad_habits.mjs',
      'docs/articles/',
      'docs/launch/'
    ]) {
      assert.equal(
        packagedPaths.some((p) => p.startsWith(forbidden) || p === forbidden),
        false,
        `tarball must exclude internal file/dir: ${forbidden}`
      );
    }

    // Extract tarball into a space-containing directory simulating an unpacked npx package root.
    const installRoot = path.join(tmp, 'Jane Doe Cache', '_npx', '12345', 'node_modules', 'burnoff');
    fs.mkdirSync(installRoot, { recursive: true });
    execFileSync('tar', ['-xzf', tgzPath, '-C', installRoot, '--strip-components=1'], {
      windowsHide: true
    });

    const packedHooksJson = JSON.parse(fs.readFileSync(path.join(installRoot, 'hooks', 'hooks.json'), 'utf8'));
    const cmds = Object.values(packedHooksJson.hooks || {})
      .flat()
      .flatMap((g) => g.hooks || [])
      .map((h) => String(h.command || ''));
    assert.equal(cmds.length, 8);
    for (const cmd of cmds) {
      assert.ok(cmd.includes('${CLAUDE_PLUGIN_ROOT}/hooks/'), `Expected CLAUDE_PLUGIN_ROOT in ${cmd}`);
    }

    const wsDir = path.join(tmp, 'My App Workspace');
    const homeDir = path.join(tmp, 'Jane Doe Home');
    fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    const baseEnv = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      BURNOFF_HOME: path.join(homeDir, '.burnoff'),
      BURNOFF_IPC_PATH: path.join(tmp, 'no-daemon.sock'),
      BURNOFF_NO_AUTO_DAEMON: '1'
    };

    const installedCli = path.join(installRoot, 'bin', 'burnoff.mjs');
    const initRun = spawnSync(
      process.execPath,
      [installedCli, 'init', '--client', 'both', '--safety', '--cwd', wsDir, '--home', homeDir],
      {
        cwd: wsDir,
        env: baseEnv,
        encoding: 'utf8',
        windowsHide: true
      }
    );
    assert.equal(initRun.status, 0, `init stderr: ${initRun.stderr}`);

    const claudeShim = path.join(wsDir, '.claude', 'burnoff-hook-shim.mjs');
    assert.equal(fs.existsSync(claudeShim), true, 'npx path should generate Claude hook shim');

    // 1. Claude PreToolUse: git reset --hard => exit 2 (DET-01)
    const det01 = spawnSync(process.execPath, [claudeShim, 'pre'], {
      cwd: wsDir,
      env: baseEnv,
      input: JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'e2e-1',
        cwd: wsDir,
        tool_name: 'Bash',
        tool_input: { command: 'git reset --hard' }
      }),
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(det01.status, 2, `DET-01 stderr: ${det01.stderr}`);
    assert.match(det01.stderr, /DET-01/);

    // 2. Claude PreToolUse: cat .env => exit 2 (DET-02)
    const det02 = spawnSync(process.execPath, [claudeShim, 'pre'], {
      cwd: wsDir,
      env: baseEnv,
      input: JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'e2e-1',
        cwd: wsDir,
        tool_name: 'Bash',
        tool_input: { command: 'cat .env' }
      }),
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(det02.status, 2, `DET-02 stderr: ${det02.stderr}`);
    assert.match(det02.stderr, /DET-02/);

    // 3. Claude PreToolUse: Read 600-line log => exit 0 + clamped updatedInput.limit <= 250
    const logPath = path.join(wsDir, 'server.log');
    fs.writeFileSync(
      logPath,
      Array.from({ length: 600 }, (_, i) => `2026-11-28 line ${i + 1} info`).join('\n') + '\n',
      'utf8'
    );
    const det06 = spawnSync(process.execPath, [claudeShim, 'pre'], {
      cwd: wsDir,
      env: baseEnv,
      input: JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'e2e-1',
        cwd: wsDir,
        tool_name: 'Read',
        tool_input: { file_path: logPath }
      }),
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(det06.status, 0, `DET-06 stderr: ${det06.stderr}`);
    const det06Out = JSON.parse(det06.stdout.trim());
    assert.ok(det06Out?.hookSpecificOutput?.updatedInput?.limit <= 250);

    // 4. Antigravity PreToolUse: Windows PowerShell recursive force delete => decision: deny
    const agHooks = JSON.parse(fs.readFileSync(path.join(wsDir, '.agents', 'hooks.json'), 'utf8'));
    const agPreCmd = agHooks.burnoff.PreToolUse[0].hooks[0].command;
    const agTokens = agPreCmd.trim().split(/\s+/);
    const agRun = spawnSync(agTokens[0], agTokens.slice(1), {
      shell: false,
      cwd: wsDir,
      env: baseEnv,
      input: JSON.stringify({
        conversationId: 'e2e-ag-1',
        cwd: wsDir,
        toolCall: { name: 'run_command', args: { CommandLine: 'rm -Recurse -Force src' } }
      }),
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(agRun.status, 0, `AG stderr: ${agRun.stderr}`);
    assert.equal(JSON.parse(agRun.stdout.trim()).decision, 'deny');

    // 5. Global Claude install writes ~/.claude/settings.json without touching repo .git/info/exclude
    const globalWs = path.join(tmp, 'Global Repo');
    fs.mkdirSync(path.join(globalWs, '.git', 'info'), { recursive: true });
    const excludeFile = path.join(globalWs, '.git', 'info', 'exclude');
    fs.writeFileSync(excludeFile, '# clean\n', 'utf8');
    const globalInit = spawnSync(
      process.execPath,
      [installedCli, 'init', '--client', 'claude', '--global', '--cwd', globalWs, '--home', homeDir],
      { cwd: globalWs, env: baseEnv, encoding: 'utf8', windowsHide: true }
    );
    assert.equal(globalInit.status, 0, globalInit.stderr);
    assert.equal(fs.existsSync(path.join(homeDir, '.claude', 'settings.json')), true);
    assert.equal(fs.readFileSync(excludeFile, 'utf8'), '# clean\n');
  } finally {
    rmTmp(tmp);
  }
});
