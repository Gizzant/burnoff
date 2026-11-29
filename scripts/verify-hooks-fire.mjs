/**
 * @file scripts/verify-hooks-fire.mjs
 * Live end-to-end multi-OS hook verification matrix (Claude Code & Google Antigravity).
 * Spawns actual hook subprocesses and verifies security blocks, inline filters, lock release,
 * space-safe Antigravity execution, and measured warm-daemon latency.
 * Pass `--write-doc` to generate/refresh `HOOKS-FIRE.md`.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { initBurnoff } from '../src/cli/init.mjs';
import { acquireScopeLock, readActiveScopeLocks } from '../src/guards/loop-breaker.mjs';
import { BurnoffDaemon } from '../src/ipc/daemon.mjs';
import { tryFastDaemonRpc } from '../src/ipc/fast-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PRE_HOOK = path.join(REPO_ROOT, 'hooks', 'pre-tool-use.mjs');
const POST_HOOK = path.join(REPO_ROOT, 'hooks', 'post-tool-use.mjs');
const SESSION_HOOK = path.join(REPO_ROOT, 'hooks', 'session-lifecycle.mjs');

function runHook(scriptPath, payload, cwd, homeDir) {
  const t0 = performance.now();
  const proc = spawnSync(process.execPath, [scriptPath], {
    cwd,
    env: {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      BURNOFF_AUTO_DAEMON: '0',
      BURNOFF_NO_AUTO_DAEMON: '1'
    },
    input: JSON.stringify(payload),
    encoding: 'utf8',
    windowsHide: true
  });
  return {
    status: proc.status,
    stdout: String(proc.stdout || '').trim(),
    stderr: String(proc.stderr || '').trim(),
    elapsedMs: Number((performance.now() - t0).toFixed(2))
  };
}

export async function runHooksFireMatrix() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-hooks-fire-'));
  const results = [];
  const check = (name, fn) => {
    const t0 = performance.now();
    const detail = fn();
    results.push({ name, passed: true, durationMs: Number((performance.now() - t0).toFixed(2)), detail });
  };

  try {
    // 1. Claude Code DET-02 blocks Windows backslash .env path
    check('Claude PreToolUse DET-02 blocks Windows backslash .env', () => {
      const res = runHook(
        PRE_HOOK,
        {
          session_id: 'hf-win-env',
          cwd: tmpDir,
          tool_name: 'Bash',
          tool_input: { command: 'cat C:\\project\\.env' }
        },
        tmpDir,
        tmpDir
      );
      assert.equal(res.status, 2);
      assert.match(res.stderr, /DET-02/);
      return `exit=2 (${res.elapsedMs} ms)`;
    });

    // 2. Claude Code DET-01 blocks destructive rm -rf .git
    check('Claude PreToolUse DET-01 blocks rm -rf .git', () => {
      const res = runHook(
        PRE_HOOK,
        {
          session_id: 'hf-rm-git',
          cwd: tmpDir,
          tool_name: 'Bash',
          tool_input: { command: 'rm -rf .git' }
        },
        tmpDir,
        tmpDir
      );
      assert.equal(res.status, 2);
      assert.match(res.stderr, /DET-01/);
      return `exit=2 (${res.elapsedMs} ms)`;
    });

    // 3. Antigravity PreToolUse blocks Windows Remove-Item on src & emits valid JSON deny
    check('Antigravity PreToolUse blocks Remove-Item C:\\project\\src', () => {
      const res = runHook(
        PRE_HOOK,
        {
          conversationId: 'hf-ag-rm',
          workspacePaths: [tmpDir],
          toolCall: { name: 'run_command', args: { CommandLine: 'Remove-Item -Recurse -Force C:\\project\\src' } }
        },
        tmpDir,
        tmpDir
      );
      assert.equal(res.status, 0);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.decision, 'deny');
      return `decision=deny exit=0 (${res.elapsedMs} ms)`;
    });

    // 4. PostToolUse inline CLI filter compresses pytest output verbatim preserving failure
    check('Claude PostToolUse inline filter shrinks pytest output', () => {
      const pytestOut = [
        'collected 60 items',
        ...Array.from({ length: 60 }, (_, i) => `tests/test_m_${i}.py::test_fn_${i} PASSED`),
        'FAILED tests/test_core.py::test_invariant - AssertionError: boom'
      ].join('\n');
      const res = runHook(
        POST_HOOK,
        {
          session_id: 'hf-post-pytest',
          cwd: tmpDir,
          tool_name: 'Bash',
          tool_input: { command: 'pytest' },
          tool_response: { stdout: pytestOut, exit_code: 1 }
        },
        tmpDir,
        tmpDir
      );
      assert.equal(res.status, 0);
      const parsed = JSON.parse(res.stdout);
      const filtered = parsed.hookSpecificOutput?.updatedToolOutput?.stdout || '';
      assert.match(filtered, /FAILED tests\/test_core\.py::test_invariant/);
      assert.ok(filtered.length < pytestOut.length);
      return `${pytestOut.length}B -> ${filtered.length}B (${res.elapsedMs} ms)`;
    });

    // 5. PermissionDenied / Stop releases DET-20 edit scope lock
    check('Session lifecycle Stop releases DET-20 edit scope lock', () => {
      acquireScopeLock({ ownerId: 'hf-lock-sess', scopes: ['src/app.mjs'] }, { cwd: tmpDir, homeDir: tmpDir });
      assert.equal(readActiveScopeLocks({ cwd: tmpDir, homeDir: tmpDir }).locks.length, 1);
      const res = runHook(
        SESSION_HOOK,
        { hook_event_name: 'Stop', session_id: 'hf-lock-sess', cwd: tmpDir },
        tmpDir,
        tmpDir
      );
      assert.equal(res.status, 0);
      assert.equal(readActiveScopeLocks({ cwd: tmpDir, homeDir: tmpDir }).locks.length, 0);
      return `locks remaining=0 (${res.elapsedMs} ms)`;
    });

    // 6. Antigravity space-free init command executes directly with shell=false
    check('Antigravity init emits space-free executable command', () => {
      const agWs = path.join(tmpDir, 'ag ws with spaces');
      fs.mkdirSync(agWs, { recursive: true });
      const initRes = initBurnoff({
        cwd: agWs,
        homeDir: tmpDir,
        client: 'antigravity',
        packageRoot: REPO_ROOT
      });
      assert.equal(initRes.ok, true);
      const doc = JSON.parse(fs.readFileSync(initRes.antigravityHooksPath, 'utf8'));
      const cmd = doc.burnoff.PreToolUse[0].hooks[0].command;
      const tokens = cmd.trim().split(/\s+/);
      const execRun = spawnSync(tokens[0], tokens.slice(1), {
        shell: false,
        cwd: agWs,
        env: { ...process.env, HOME: tmpDir, USERPROFILE: tmpDir, BURNOFF_AUTO_DAEMON: '0' },
        input: JSON.stringify({
          conversationId: 'hf-ag-cmd',
          cwd: agWs,
          toolCall: { name: 'run_command', args: { CommandLine: 'git status' } }
        }),
        encoding: 'utf8',
        windowsHide: true
      });
      assert.equal(execRun.status, 0, execRun.stderr);
      assert.equal(JSON.parse(execRun.stdout.trim()).decision, 'allow');
      return `${tokens[0]} ${path.basename(tokens[1])}`;
    });

    // 7. Warm IPC Daemon PreToolUse RPC latency check
    const ipcPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\burnoff-hf-${process.pid}-${Date.now()}`
        : path.join(tmpDir, 'hf.sock');
    const daemon = new BurnoffDaemon({ cwd: tmpDir, homeDir: tmpDir, ipcPath });
    await daemon.listen();
    try {
      const samples = [];
      for (let i = 0; i < 5; i += 1) {
        const t0 = performance.now();
        const rpcRes = await tryFastDaemonRpc(
          'hook.claude.preToolUse',
          {
            event: {
              session_id: 'hf-warm',
              cwd: tmpDir,
              tool_name: 'Bash',
              tool_input: { command: 'npm test' }
            }
          },
          { ipcPath }
        );
        assert.equal(rpcRes?.fullVerdict, true);
        assert.equal(rpcRes?.exitCode, 0);
        samples.push(performance.now() - t0);
      }
      samples.sort((a, b) => a - b);
      const medianMs = Number(samples[Math.floor(samples.length / 2)].toFixed(2));
      results.push({
        name: 'Warm IPC daemon PreToolUse RPC latency',
        passed: true,
        durationMs: medianMs,
        detail: `median=${medianMs} ms (5 calls)`
      });
    } finally {
      await daemon.close();
    }

    return {
      ok: true,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      verifiedAt: new Date().toISOString(),
      results
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function formatHooksFireMarkdown(report) {
  const rows = report.results
    .map((r) => `| ${r.name} | PASS | ${r.durationMs} ms | \`${r.detail}\` |`)
    .join('\n');
  return [
    '# Burnoff Multi-OS Live Hook Verification (`HOOKS-FIRE.md`)',
    '',
    '> Automated end-to-end verification of real Burnoff hook subprocesses (`hooks/pre-tool-use.mjs`, `hooks/post-tool-use.mjs`, `hooks/session-lifecycle.mjs`) and warm IPC daemon dispatch across **Claude Code** and **Google Antigravity**.',
    '',
    `- **Verified Platform:** \`${report.platform} (${report.arch})\``,
    `- **Node.js Runtime:** \`${report.nodeVersion}\``,
    `- **Verified At:** \`${report.verifiedAt}\``,
    '',
    '| Live Hook Check | Status | Duration | Observed Output / Detail |',
    '| :--- | :---: | :---: | :--- |',
    rows,
    '',
    'Run locally anytime via `node scripts/verify-hooks-fire.mjs` (and executed in CI across `ubuntu-latest`, `macos-latest`, and `windows-latest` in `.github/workflows/ci.yml`).',
    ''
  ].join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runHooksFireMatrix()
    .then((report) => {
      if (process.argv.includes('--write-doc')) {
        fs.writeFileSync(path.join(REPO_ROOT, 'HOOKS-FIRE.md'), formatHooksFireMarkdown(report), 'utf8');
      }
      console.log(JSON.stringify(report, null, 2));
    })
    .catch((err) => {
      console.error(err?.stack || err?.message || String(err));
      process.exit(1);
    });
}
