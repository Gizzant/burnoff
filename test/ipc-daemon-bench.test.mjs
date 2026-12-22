import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { BurnoffDaemon } from '../src/ipc/daemon.mjs';
import { resolveIpcPath } from '../src/ipc/protocol.mjs';
import {
  resolveFastIpcPipePath,
  resolveFastDaemonMarkerPath,
  sendDaemonRpc,
  tryFastDaemonRpc,
  maybeSpawnAutoDaemon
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
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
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
  const ipcPath = process.platform === 'win32' ? `\\\\.\\pipe\\burnoff-test-${suffix}` : path.join(tmpDir, 'd.sock');
  const missingIpcPath =
    process.platform === 'win32' ? `\\\\.\\pipe\\burnoff-missing-${suffix}` : path.join(tmpDir, 'm.sock');

  const smallFile = path.join(tmpDir, 'small.txt');
  fs.writeFileSync(smallFile, 'hello burnoff\n', 'utf8');

  const daemon = new BurnoffDaemon({ cwd: tmpDir, ipcPath });
  await daemon.listen();

  try {
    const ping = await sendDaemonRpc('daemon.ping', {}, { ipcPath, connectTimeoutMs: 250 });
    assert.equal(ping?.pong, true);
    assert.equal(ping?.pid, process.pid);

    // FIFO ordering per sessionId
    const order = [];
    await Promise.all(
      [1, 2, 3, 4].map((n) =>
        daemon.enqueueSessionTask('serial-sid', async () => {
          order.push(`s${n}`);
          await new Promise((r) => setTimeout(r, (5 - n) * 4));
          order.push(`e${n}`);
        })
      )
    );
    assert.deepEqual(order, ['s1', 'e1', 's2', 'e2', 's3', 'e3', 's4', 'e4']);

    // PreToolUse RPC verdicts
    fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'guards:\n  safety: on\n', 'utf8');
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
      { ipcPath, connectTimeoutMs: 250 }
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
      { ipcPath, connectTimeoutMs: 250 }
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
        { ipcPath, connectTimeoutMs: 250 }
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
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
    assert.ok(
      absentElapsedMs < 80,
      `Expected <80ms fast bailout with 300ms timeout, got ${absentElapsedMs.toFixed(1)}ms`
    );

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
      const ping = await sendDaemonRpc('daemon.ping', {}, { cwd: tmpDir, homeDir: tmpHome, connectTimeoutMs: 250 });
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

test('Rank 3: BurnoffDaemon auto-reaps after idleTimeoutMs and maybeSpawnAutoDaemon throttles spawns', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-idle-reap-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-idle-home-'));
  const prevNoAuto = process.env.BURNOFF_NO_AUTO_DAEMON;
  const prevCi = process.env.CI;
  const prevGhActions = process.env.GITHUB_ACTIONS;
  delete process.env.BURNOFF_NO_AUTO_DAEMON;
  delete process.env.CI;
  delete process.env.GITHUB_ACTIONS;

  try {
    const ipcPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\burnoff-idle-${process.pid}-${Date.now()}`
        : path.join(tmpDir, 'idle.sock');
    const daemon = new BurnoffDaemon({ cwd: tmpDir, homeDir: tmpHome, ipcPath, idleTimeoutMs: 120 });
    await daemon.listen();
    const ping = await sendDaemonRpc(
      'daemon.ping',
      {},
      { cwd: tmpDir, homeDir: tmpHome, ipcPath, connectTimeoutMs: 250 }
    );
    assert.equal(ping?.pong, true);
    assert.equal(ping?.idleTimeoutMs, 120);

    await new Promise((r) => setTimeout(r, 260));
    assert.equal(daemon.server, null, 'Daemon should auto-reap after idleTimeoutMs');
    const postPing = await sendDaemonRpc(
      'daemon.ping',
      {},
      { cwd: tmpDir, homeDir: tmpHome, ipcPath, connectTimeoutMs: 25 }
    );
    assert.equal(postPing, null);

    // Throttled auto-daemon spawn: only 1 spawn occurs within cooldown window
    let spawnCount = 0;
    const guardPath = path.join(tmpHome, '.burnoff', 'run', 'test-spawn.lock');
    const fakeSpawn = () => {
      spawnCount += 1;
      return { pid: 42424, unref() {} };
    };
    const rOptOut = maybeSpawnAutoDaemon({
      cwd: tmpDir,
      homeDir: tmpHome,
      ipcPath: path.join(tmpDir, 'never.sock'),
      allowExplicitIpc: true,
      autoStart: false,
      spawnGuardPath: guardPath,
      spawnFn: fakeSpawn,
      cooldownMs: 30_000
    });
    assert.equal(rOptOut.spawned, false);
    assert.equal(rOptOut.reason, 'option_disabled');

    const r1 = maybeSpawnAutoDaemon({
      cwd: tmpDir,
      homeDir: tmpHome,
      ipcPath: path.join(tmpDir, 'never.sock'),
      allowExplicitIpc: true,
      spawnGuardPath: guardPath,
      spawnFn: fakeSpawn,
      cooldownMs: 30_000
    });
    const r2 = maybeSpawnAutoDaemon({
      cwd: tmpDir,
      homeDir: tmpHome,
      ipcPath: path.join(tmpDir, 'never.sock'),
      allowExplicitIpc: true,
      spawnGuardPath: guardPath,
      spawnFn: fakeSpawn,
      cooldownMs: 30_000
    });
    assert.equal(r1.spawned, true);
    assert.equal(r2.spawned, false);
    assert.equal(r2.reason, 'cooldown_active');
    assert.equal(spawnCount, 1);

    process.env.BURNOFF_NO_AUTO_DAEMON = '1';
    const r3 = maybeSpawnAutoDaemon({ cwd: tmpDir, homeDir: tmpHome, spawnFn: fakeSpawn });
    assert.equal(r3.spawned, false);
    assert.equal(r3.reason, 'env_disabled');
  } finally {
    if (prevNoAuto !== undefined) process.env.BURNOFF_NO_AUTO_DAEMON = prevNoAuto;
    else delete process.env.BURNOFF_NO_AUTO_DAEMON;
    if (prevCi !== undefined) process.env.CI = prevCi;
    else delete process.env.CI;
    if (prevGhActions !== undefined) process.env.GITHUB_ACTIONS = prevGhActions;
    else delete process.env.GITHUB_ACTIONS;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('POSIX UDS socket path stays under macOS 104-byte sun_path limit and isolates long homeDirs', () => {
  const cwd = '/Users/runner/work/burnoff/burnoff/workspace';
  const homeA = '/var/folders/24/8k48jl6d249_n_qfxwsl6xvm0000gn/T/burnoff-win-marker-home-abcdef';
  const homeB = '/var/folders/24/8k48jl6d249_n_qfxwsl6xvm0000gn/T/burnoff-win-marker-home-uvwxyz';

  const sockA1 = resolveIpcPath({ platform: 'darwin', cwd, homeDir: homeA });
  const sockA2 = resolveFastIpcPipePath({ platform: 'darwin', cwd, homeDir: homeA });
  const sockB = resolveIpcPath({ platform: 'darwin', cwd, homeDir: homeB });

  assert.equal(sockA1, sockA2);
  assert.ok(Buffer.byteLength(sockA1, 'utf8') < 104, `Expected socket path < 104 bytes, got ${sockA1}`);
  assert.notEqual(sockA1, sockB, 'Distinct long homeDir values must produce distinct fallback socket paths');
});
