import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { BurnoffDaemon } from '../src/ipc/daemon.mjs';
import {
  resolveFastDaemonMarkerPath,
  sendDaemonRpc,
  tryFastDaemonRpc
} from '../src/ipc/fast-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PRE_HOOK_PATH = path.join(REPO_ROOT, 'hooks', 'pre-tool-use.mjs');

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function spawnPreHook(payload, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, [PRE_HOOK_PATH], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...envOverrides },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout, stderr, elapsedMs: performance.now() - t0 });
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

test('BurnoffDaemon enforces FIFO enqueueSessionTask ordering, handles PreToolUse RPC, and benchmarks cold vs warm latency', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-daemon-bench-'));
  const suffix = `${process.pid}-${Date.now()}`;
  const ipcPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\burnoff-test-${suffix}`
      : path.join(tmpDir, `daemon-${suffix}.sock`);
  const missingIpcPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\burnoff-missing-${suffix}`
      : path.join(tmpDir, `missing-${suffix}.sock`);

  const smallFile = path.join(tmpDir, 'small.txt');
  fs.writeFileSync(smallFile, 'hello burnoff\n', 'utf8');

  const daemon = new BurnoffDaemon({ cwd: tmpDir, ipcPath });
  await daemon.listen();

  try {
    const ping = await sendDaemonRpc('daemon.ping', {}, { ipcPath });
    assert.equal(ping?.pong, true);
    assert.equal(ping?.pid, process.pid);

    // FIFO ordering per sessionId
    const order = [];
    await Promise.all([1, 2, 3, 4].map((n) =>
      daemon.enqueueSessionTask('serial-sid', async () => {
        order.push(`s${n}`);
        await new Promise((r) => setTimeout(r, (5 - n) * 4));
        order.push(`e${n}`);
      })
    ));
    assert.deepEqual(order, ['s1', 'e1', 's2', 'e2', 's3', 'e3', 's4', 'e4']);

    // PreToolUse RPC verdicts
    const blocked = await tryFastDaemonRpc(
      'hook.claude.preToolUse',
      {
        event: {
          session_id: 'ipc-verdict',
          cwd: tmpDir,
          tool_name: 'Bash',
          tool_input: { command: 'git push --force origin main' }
        }
      },
      { ipcPath }
    );
    assert.equal(blocked?.fullVerdict, true);
    assert.equal(blocked?.exitCode, 2);

    const safeReadEvent = {
      session_id: 'ipc-verdict',
      cwd: tmpDir,
      tool_name: 'Read',
      tool_input: { file_path: smallFile, offset: 1, limit: 20 }
    };
    const allowed = await tryFastDaemonRpc(
      'hook.claude.preToolUse',
      { event: safeReadEvent },
      { ipcPath }
    );
    assert.equal(allowed?.fullVerdict, true);
    assert.equal(allowed?.exitCode, 0);

    // Warmup 1 iteration before benchmarking
    await spawnPreHook(safeReadEvent, { BURNOFF_IPC_PATH: missingIpcPath });
    await spawnPreHook(safeReadEvent, { BURNOFF_IPC_PATH: ipcPath });

    const iterations = 10;
    const coldMs = [];
    const warmRpcMs = [];
    const warmCliMs = [];

    for (let i = 0; i < iterations; i += 1) {
      const cRes = await spawnPreHook(
        {
          session_id: 'bench-cold',
          cwd: tmpDir,
          tool_name: 'Bash',
          tool_input: { command: 'npm test' }
        },
        { BURNOFF_IPC_PATH: missingIpcPath }
      );
      assert.equal(cRes.code, 0);
      coldMs.push(cRes.elapsedMs);

      const tRpc = performance.now();
      const rRes = await tryFastDaemonRpc(
        'hook.claude.preToolUse',
        {
          event: {
            session_id: 'bench-warm-rpc',
            cwd: tmpDir,
            tool_name: 'Bash',
            tool_input: { command: 'npm test' }
          }
        },
        { ipcPath }
      );
      warmRpcMs.push(performance.now() - tRpc);
      assert.equal(rRes?.exitCode, 0);

      const wRes = await spawnPreHook(
        {
          session_id: 'bench-warm-cli',
          cwd: tmpDir,
          tool_name: 'Bash',
          tool_input: { command: 'npm test' }
        },
        { BURNOFF_IPC_PATH: ipcPath }
      );
      assert.equal(wRes.code, 0);
      warmCliMs.push(wRes.elapsedMs);
    }

    const coldP50 = percentile(coldMs, 50);
    const coldP95 = percentile(coldMs, 95);
    const warmRpcP50 = percentile(warmRpcMs, 50);
    const warmRpcP95 = percentile(warmRpcMs, 95);
    const warmCliP50 = percentile(warmCliMs, 50);
    const warmCliP95 = percentile(warmCliMs, 95);

    const summary =
      `PreToolUse Latency (${iterations}x on ${process.platform}): ` +
      `cold_cli p50=${coldP50.toFixed(1)}ms p95=${coldP95.toFixed(1)}ms | ` +
      `warm_cli p50=${warmCliP50.toFixed(1)}ms p95=${warmCliP95.toFixed(1)}ms | ` +
      `warm_rpc p50=${warmRpcP50.toFixed(2)}ms p95=${warmRpcP95.toFixed(2)}ms`;
    t.diagnostic(summary);
    console.log(`# ${summary}`);

    assert.ok(warmRpcP50 < 25, `Expected warm RPC p50 < 25 ms, got ${warmRpcP50.toFixed(2)} ms`);
  } finally {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-22: cold daemon probe bails immediately without connectTimeoutMs stall when marker is absent or stale, and succeeds when daemon writes marker', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-win-marker-ws-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-win-marker-home-'));
  const prevIpc = process.env.BURNOFF_IPC_PATH;
  delete process.env.BURNOFF_IPC_PATH;

  try {
    const tAbsent0 = performance.now();
    const absentRes = await tryFastDaemonRpc(
      'daemon.ping',
      {},
      { cwd: tmpDir, homeDir: tmpHome, connectTimeoutMs: 300 }
    );
    const absentElapsedMs = performance.now() - tAbsent0;
    assert.equal(absentRes, null);
    assert.ok(absentElapsedMs < 80, `Expected <80ms fast bailout with 300ms timeout, got ${absentElapsedMs.toFixed(1)}ms`);

    const markerPath = resolveFastDaemonMarkerPath({ cwd: tmpDir, homeDir: tmpHome });
    if (process.platform === 'win32') {
      fs.mkdirSync(path.dirname(markerPath), { recursive: true });
      fs.writeFileSync(markerPath, JSON.stringify({ pid: 999999 }), 'utf8');
      const staleRes = await sendDaemonRpc('daemon.ping', {}, { cwd: tmpDir, homeDir: tmpHome, connectTimeoutMs: 300 });
      assert.equal(staleRes, null);
      assert.equal(fs.existsSync(markerPath), false, 'Stale dead-PID daemon marker should be reaped');
    }

    const daemon = new BurnoffDaemon({ cwd: tmpDir, homeDir: tmpHome });
    await daemon.listen();
    try {
      if (process.platform === 'win32') {
        assert.equal(fs.existsSync(markerPath), true, 'BurnoffDaemon should write Windows readiness marker');
      }
      const ping = await sendDaemonRpc('daemon.ping', {}, { cwd: tmpDir, homeDir: tmpHome });
      assert.equal(ping?.pong, true);
      assert.equal(ping?.pid, process.pid);
    } finally {
      await daemon.close();
    }
    if (process.platform === 'win32') {
      assert.equal(fs.existsSync(markerPath), false, 'daemon.close() must clean up Windows readiness marker');
    }
  } finally {
    if (prevIpc !== undefined) process.env.BURNOFF_IPC_PATH = prevIpc;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
