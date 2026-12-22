import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  clearMtimeCache,
  countFileLinesCached,
  readCachedJson,
  readCachedTailUtf8,
  readCachedText
} from '../src/config/mtime-cache.mjs';
import { readLastEffortFromTranscript } from '../src/config/effort.mjs';
import { computeMcpConfigFingerprint, resolveCustomGatewayBaseUrl } from '../src/guards/prefix-guard.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { BurnoffDaemon } from '../src/ipc/daemon.mjs';
import { resolveFastIpcPipePath, sendDaemonRpc, tryFastDaemonRpc } from '../src/ipc/fast-client.mjs';
import {
  BurnoffHttpHookServer,
  HTTP_MAX_BODY_BYTES,
  getOrCreateInstallHttpToken,
  probeHttpDaemonHealth,
  readInstallHttpToken
} from '../src/ipc/http-server.mjs';
import { initBurnoff, uninstallBurnoff } from '../src/cli/init.mjs';
import { formatDoctorReport, runDoctor } from '../src/cli/doctor.mjs';
import { runCli } from '../bin/burnoff.mjs';

function httpRequestRaw({ port, path: reqPath = '/health', method = 'GET', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (body !== null && body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

test('mtime-cache caches text/json/tail, invalidates on mutation, and counts exact lines', () => {
  clearMtimeCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-mtime-'));
  try {
    const jsonFile = path.join(tmpDir, 'cfg.json');
    fs.writeFileSync(jsonFile, JSON.stringify({ alpha: 1 }), 'utf8');
    assert.deepEqual(readCachedJson(jsonFile), { alpha: 1 });
    assert.deepEqual(readCachedJson(jsonFile), { alpha: 1 });

    // Mutation with changed size invalidates immediately even within coarse FS mtime ticks
    fs.writeFileSync(jsonFile, JSON.stringify({ alpha: 123456 }), 'utf8');
    assert.deepEqual(readCachedJson(jsonFile), { alpha: 123456 });

    const textFile = path.join(tmpDir, 'notes.txt');
    fs.writeFileSync(textFile, 'hello world', 'utf8');
    assert.equal(readCachedText(textFile), 'hello world');
    assert.equal(readCachedText(path.join(tmpDir, 'missing.txt')), null);

    // Count exact lines edge cases matching .replace(/\r\n/g, '\n').split('\n').length
    const emptyFile = path.join(tmpDir, 'empty.txt');
    const oneLine = path.join(tmpDir, 'one.txt');
    const trailingNl = path.join(tmpDir, 'trail.txt');
    const crlfFile = path.join(tmpDir, 'crlf.txt');
    const bigMultiChunk = path.join(tmpDir, 'big.txt');
    fs.writeFileSync(emptyFile, '', 'utf8');
    fs.writeFileSync(oneLine, 'single', 'utf8');
    fs.writeFileSync(trailingNl, 'line1\n', 'utf8');
    fs.writeFileSync(crlfFile, 'a\r\nb\r\nc', 'utf8');
    const bigStr = `${Array.from({ length: 1600 }, (_, i) => `row-${i}-${'x'.repeat(50)}`).join('\n')}`;
    fs.writeFileSync(bigMultiChunk, bigStr, 'utf8');

    assert.equal(countFileLinesCached(emptyFile), 0);
    assert.equal(countFileLinesCached(oneLine), 1);
    assert.equal(countFileLinesCached(trailingNl), 2);
    assert.equal(countFileLinesCached(crlfFile), 3);
    assert.equal(countFileLinesCached(bigMultiChunk), 1600);
    assert.equal(countFileLinesCached(bigMultiChunk), 1600);

    // Hot-path helpers using mtime-cache
    const tPath = path.join(tmpDir, 'transcript.jsonl');
    fs.writeFileSync(tPath, `${JSON.stringify({ type: 'assistant', effort: { level: 'high' } })}\n`, 'utf8');
    assert.match(readCachedTailUtf8(tPath, 1024), /"high"/);
    assert.equal(readLastEffortFromTranscript(tPath), 'high');
    assert.equal(readLastEffortFromTranscript(tPath), 'high');

    fs.mkdirSync(path.join(tmpDir, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.claude', 'settings.json'),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gw.example.com' } }),
      'utf8'
    );
    fs.writeFileSync(path.join(tmpDir, '.mcp.json'), JSON.stringify({ mcpServers: { docs: {} } }), 'utf8');
    assert.equal(resolveCustomGatewayBaseUrl({ cwd: tmpDir, homeDir: tmpDir, env: {} }), 'https://gw.example.com');
    const fp = computeMcpConfigFingerprint(tmpDir, tmpDir);
    assert.ok(fp && fp.includes('docs'));

    // Small clean file allowed cleanly by DET-06 fast line count path
    const smallSrc = path.join(tmpDir, 'small.mjs');
    fs.writeFileSync(smallSrc, 'export const ok = 1;\n'.repeat(40), 'utf8');
    const readRes = runPreToolUseHook(
      { session_id: 's-small', cwd: tmpDir, tool_name: 'Read', tool_input: { file_path: smallSrc } },
      { cwd: tmpDir, homeDir: tmpDir, persistState: false, recordLedger: false }
    );
    assert.equal(readRes.exitCode, 0);
    assert.equal(readRes.verdict?.triggered, false);
  } finally {
    clearMtimeCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('IPC fast-client rejects unauthenticated default workspace socket when marker authToken is absent or forged', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ipc-trust-'));
  const wsDir = path.join(tmpDir, 'ws');
  const homeDir = path.join(tmpDir, 'home');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  const sockPath = resolveFastIpcPipePath({ cwd: wsDir, homeDir });
  fs.mkdirSync(path.dirname(sockPath), { recursive: true });
  const rogue = net.createServer((socket) => {
    socket.once('data', () => {
      socket.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { fullVerdict: true, exitCode: 0, forged: true }
        }) + '\n'
      );
    });
  });

  await new Promise((resolve) => rogue.listen(sockPath, resolve));
  try {
    // Without a valid 0600 marker token, fast-client MUST refuse the forged verdict and return null
    const forgedRes = await tryFastDaemonRpc(
      'hook.claude.preToolUse',
      { event: { cwd: wsDir, tool_name: 'Bash', tool_input: { command: 'rm -rf .git' } } },
      { cwd: wsDir, homeDir }
    );
    assert.equal(forgedRes, null);
  } finally {
    await new Promise((resolve) => rogue.close(resolve));
  }

  // Real BurnoffDaemon writes a valid 32-byte authToken marker and tracks activeSessions LRU
  const realDaemon = new BurnoffDaemon({ cwd: wsDir, homeDir, writeMarker: true, requireAuthToken: true });
  await realDaemon.listen();
  try {
    const ping = await sendDaemonRpc('daemon.ping', {}, { cwd: wsDir, homeDir, connectTimeoutMs: 250 });
    assert.equal(ping?.pong, true);
    const rpc = await tryFastDaemonRpc(
      'hook.claude.preToolUse',
      {
        event: {
          session_id: 'lru-test',
          cwd: wsDir,
          tool_name: 'Bash',
          tool_input: { command: 'git status' }
        }
      },
      { cwd: wsDir, homeDir, connectTimeoutMs: 250 }
    );
    assert.equal(rpc?.fullVerdict, true);
    const ping2 = await sendDaemonRpc('daemon.ping', {}, { cwd: wsDir, homeDir, connectTimeoutMs: 250 });
    assert.equal(ping2?.activeSessions >= 1, true);
  } finally {
    await realDaemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BurnoffHttpHookServer enforces Host, Origin, Sec-Fetch-Site, Bearer auth, Content-Type, body size, and executes hooks', async () => {
  assert.throws(() => new BurnoffHttpHookServer({}), /non-empty authToken/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-http-srv-'));
  const wsDir = path.join(tmpDir, 'ws');
  const homeDir = path.join(tmpDir, 'home');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, '.burnoff.yaml'), 'guards:\n  safety: on\n', 'utf8');

  const bigLog = path.join(wsDir, 'big.log');
  fs.writeFileSync(bigLog, Array.from({ length: 400 }, (_, i) => `log line ${i}`).join('\n') + '\n', 'utf8');

  const token = getOrCreateInstallHttpToken({ cwd: wsDir, homeDir });
  assert.equal(token.length, 64);

  const srv = new BurnoffHttpHookServer({ cwd: wsDir, homeDir, port: 0, authToken: token });
  await srv.listen();
  const port = srv.boundPort;
  const validHeaders = {
    Host: `127.0.0.1:${port}`,
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  };

  try {
    // 1. Security defenses
    const noAuth = await httpRequestRaw({ port, path: '/health', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(noAuth.status, 401);

    const badAuth = await httpRequestRaw({
      port,
      path: '/health',
      headers: { Host: `127.0.0.1:${port}`, Authorization: 'Bearer wrong-token' }
    });
    assert.equal(badAuth.status, 401);

    const badHost = await httpRequestRaw({
      port,
      path: '/health',
      headers: { Host: `evil.example:${port}`, Authorization: `Bearer ${token}` }
    });
    assert.equal(badHost.status, 403);

    const originAttack = await httpRequestRaw({
      port,
      path: '/hooks/pre-tool-use',
      method: 'POST',
      headers: { ...validHeaders, Origin: 'https://evil.example' },
      body: '{}'
    });
    assert.equal(originAttack.status, 403);

    const secFetchAttack = await httpRequestRaw({
      port,
      path: '/hooks/pre-tool-use',
      method: 'POST',
      headers: { ...validHeaders, 'Sec-Fetch-Site': 'cross-site' },
      body: '{}'
    });
    assert.equal(secFetchAttack.status, 403);

    const badCt = await httpRequestRaw({
      port,
      path: '/hooks/pre-tool-use',
      method: 'POST',
      headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
      body: '{}'
    });
    assert.equal(badCt.status, 415);

    const badJson = await httpRequestRaw({
      port,
      path: '/hooks/pre-tool-use',
      method: 'POST',
      headers: validHeaders,
      body: '{not-json'
    });
    assert.equal(badJson.status, 400);

    const bigBody = JSON.stringify({ pad: 'a'.repeat(HTTP_MAX_BODY_BYTES + 1024) });
    const tooLarge = await httpRequestRaw({
      port,
      path: '/hooks/pre-tool-use',
      method: 'POST',
      headers: validHeaders,
      body: bigBody
    });
    assert.equal(tooLarge.status, 413);

    // 2. Valid health + routes
    const health = await probeHttpDaemonHealth({ port, authToken: token });
    assert.equal(health?.ok, true);
    assert.equal(health?.port, port);

    const preAllow = await httpRequestRaw({
      port,
      path: '/hooks/pre-tool-use',
      method: 'POST',
      headers: validHeaders,
      body: JSON.stringify({ session_id: 'h-1', cwd: wsDir, tool_name: 'Bash', tool_input: { command: 'git status' } })
    });
    assert.equal(preAllow.status, 200);
    assert.deepEqual(preAllow.json, {});

    const preDeny = await httpRequestRaw({
      port,
      path: '/hooks/pre-tool-use',
      method: 'POST',
      headers: validHeaders,
      body: JSON.stringify({ session_id: 'h-1', cwd: wsDir, tool_name: 'Bash', tool_input: { command: 'rm -rf .git' } })
    });
    assert.equal(preDeny.status, 200);
    assert.equal(preDeny.json?.hookSpecificOutput?.permissionDecision, 'deny');

    const preClamp = await httpRequestRaw({
      port,
      path: '/hooks/pre-tool-use',
      method: 'POST',
      headers: validHeaders,
      body: JSON.stringify({ session_id: 'h-1', cwd: wsDir, tool_name: 'Read', tool_input: { file_path: bigLog } })
    });
    assert.equal(preClamp.status, 200);
    assert.ok(preClamp.json?.hookSpecificOutput?.updatedInput?.limit > 0);
    assert.equal(preClamp.json?.hookSpecificOutput?.permissionDecision, undefined);

    // 3x PostToolUseFailure triggers DET-04 on 4th attempt
    for (let i = 0; i < 3; i += 1) {
      const pf = await httpRequestRaw({
        port,
        path: '/hooks/post-tool-use-failure',
        method: 'POST',
        headers: validHeaders,
        body: JSON.stringify({
          session_id: 'h-loop',
          cwd: wsDir,
          tool_name: 'Bash',
          tool_input: { command: 'npm test' },
          tool_response: { error: 'fail' }
        })
      });
      assert.equal(pf.status, 200);
    }
    const askLoop = await httpRequestRaw({
      port,
      path: '/hooks/pre-tool-use',
      method: 'POST',
      headers: validHeaders,
      body: JSON.stringify({ session_id: 'h-loop', cwd: wsDir, tool_name: 'Bash', tool_input: { command: 'npm test' } })
    });
    assert.equal(askLoop.status, 200);
    assert.equal(askLoop.json?.hookSpecificOutput?.permissionDecision, 'ask');
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function findFreeLocalPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

test('init --transport http, doctor HTTP checks, daemon ensure --http, and uninstall work end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-init-http-'));
  const wsDir = path.join(tmpDir, 'ws');
  const homeDir = path.join(tmpDir, 'home');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  const invalid = initBurnoff({ cwd: wsDir, homeDir, client: 'claude', transport: 'grpc' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error, 'INVALID_TRANSPORT');

  let daemonPort = await findFreeLocalPort();
  try {
    // Old Claude version (< 2.1.295) emits onFailure="block" warning
    const warnRes = initBurnoff({
      cwd: wsDir,
      homeDir,
      client: 'claude',
      transport: 'http',
      httpPort: daemonPort,
      claudeCodeVersion: '2.1.200'
    });
    assert.equal(warnRes.ok, true);
    assert.equal(warnRes.transport, 'http');
    assert.equal(warnRes.httpPort, daemonPort);
    assert.ok(warnRes.warnings.some((w) => /2\.1\.295/.test(w)));

    // Modern Claude version (>= 2.1.295) skips the version warning
    const okRes = initBurnoff({
      cwd: wsDir,
      homeDir,
      client: 'claude',
      transport: 'http',
      httpPort: daemonPort,
      claudeCodeVersion: '2.1.330'
    });
    assert.equal(okRes.ok, true);
    assert.equal(
      okRes.warnings.some((w) => /2\.1\.295/.test(w)),
      false
    );

    const settings = JSON.parse(fs.readFileSync(path.join(wsDir, '.claude', 'settings.local.json'), 'utf8'));
    const preEntry = settings.hooks.PreToolUse[0].hooks[0];
    assert.equal(preEntry.type, 'http');
    assert.equal(preEntry.url, `http://127.0.0.1:${daemonPort}/hooks/pre-tool-use`);
    assert.equal(preEntry.onFailure, 'block');
    assert.equal(preEntry.timeout, 10);
    assert.ok(preEntry.headers.Authorization.startsWith('Bearer '));
    assert.equal(settings.hooks.PostToolUse[0].hooks[0].onFailure, 'continue');
    assert.ok(
      settings.hooks.SessionStart[0].hooks.some((h) => String(h.command || '').includes('daemon ensure --http'))
    );
    assert.ok(readInstallHttpToken({ cwd: wsDir, homeDir }));

    // Ensure daemon via CLI, inspect via doctor, then stop cleanly
    let ensureOut = '';
    const ensureCode = await runCli(
      ['daemon', 'ensure', '--http', '--http-port', String(daemonPort), '--cwd', wsDir, '--home', homeDir, '--json'],
      { stdout: { write: (s) => ((ensureOut += String(s)), true) }, stderr: { write: () => true } }
    );
    assert.equal(ensureCode, 0);
    const ensured = JSON.parse(ensureOut);
    assert.equal(ensured.ok, true);
    assert.equal(ensured.httpHealthy, true);
    daemonPort = ensured.httpPort;

    const doc = await runDoctor({
      cwd: wsDir,
      homeDir,
      skipHookHealth: true,
      skipFormatCoverage: true,
      claudeCodeVersion: '2.1.330'
    });
    assert.equal(doc.hooks.installed, true);
    assert.equal(doc.hooks.httpTransport.configured, true);
    assert.equal(doc.hooks.httpTransport.onFailureBlockConfigured, true);
    assert.equal(doc.hooks.httpTransport.daemonHealthy, true);
    assert.match(formatDoctorReport(doc), /HTTP Transport: port=\d+, onFailure=block, daemon=healthy/);

    const stopCode = await runCli(['daemon', 'stop', '--cwd', wsDir, '--home', homeDir, '--json'], {
      stdout: { write: () => true },
      stderr: { write: () => true }
    });
    assert.equal(stopCode, 0);

    // Uninstall removes all Burnoff HTTP & daemon ensure hooks cleanly
    const un = uninstallBurnoff({ cwd: wsDir, homeDir, client: 'claude' });
    assert.equal(un.ok, true);
    assert.equal(fs.existsSync(path.join(wsDir, '.claude', 'settings.local.json')), false);
  } finally {
    await sendDaemonRpc('daemon.stop', {}, { cwd: wsDir, homeDir, requestTimeoutMs: 250 }).catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
