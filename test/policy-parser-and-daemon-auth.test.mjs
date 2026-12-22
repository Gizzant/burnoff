import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { clearBurnoffPolicyCache, loadBurnoffPolicy, parseSimpleYaml } from '../src/config/policy.mjs';
import { BurnoffDaemon } from '../src/ipc/daemon.mjs';
import { sendDaemonRpc } from '../src/ipc/fast-client.mjs';
import { normalize as normalizeAntigravity } from '../src/clients/antigravity.mjs';
import { runDoctor } from '../src/cli/doctor.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { runCli } from '../bin/burnoff.mjs';

function makeIoCapture() {
  let stdout = '';
  let stderr = '';
  return {
    stdout: {
      write: (s) => {
        stdout += String(s);
      }
    },
    stderr: {
      write: (s) => {
        stderr += String(s);
      }
    },
    read: () => ({ stdout, stderr })
  };
}

test('Phase 2.1: policy parser handles inline maps, escapes, markers, sci-notation, .burnoff.json, and rejects unsupported YAML loudly', () => {
  clearBurnoffPolicyCache();
  const parsed = parseSimpleYaml(
    [
      '---',
      '# document header',
      'ciBudgetGate: { maxPrCostUsd: 5, mode: "advisory" }',
      'guards:',
      '  mode: "quoted \\"value\\" with # not comment and \\\\ slash"',
      '  openaiTpmWarnThreshold: 1.5e6',
      '...'
    ].join('\n')
  );

  assert.deepEqual(parsed.ciBudgetGate, { maxPrCostUsd: 5, mode: 'advisory' });
  assert.equal(parsed.guards.mode, 'quoted "value" with # not comment and \\ slash');
  assert.equal(parsed.guards.openaiTpmWarnThreshold, 1_500_000);

  for (const badYaml of [
    'guards:\n  note: |\n    multiline\n',
    'guards:\n  note: >-\n    folded\n',
    'guards:\n  base: &ref\n',
    'guards:\n  alias: *ref\n'
  ]) {
    assert.throws(() => parseSimpleYaml(badYaml), SyntaxError);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-policy-json-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, '.burnoff.json'),
      JSON.stringify({ ciBudgetGate: { maxPrCostUsd: 7.5, mode: 'advisory' } }),
      'utf8'
    );
    const jsonPolicy = loadBurnoffPolicy(tmpDir);
    assert.equal(jsonPolicy.exists, true);
    assert.equal(Boolean(jsonPolicy.parseError), false);
    assert.equal(jsonPolicy.ciBudgetGate.maxPrCostUsd, 7.5);
    assert.equal(jsonPolicy.ciBudgetGate.mode, 'advisory');

    const tmpBad = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-policy-bad-'));
    try {
      fs.writeFileSync(path.join(tmpBad, '.burnoff.yaml'), 'guards:\n  note: |\n    oops\n', 'utf8');
      const badPolicy = loadBurnoffPolicy(tmpBad);
      assert.equal(badPolicy.parseError, true);
    } finally {
      fs.rmSync(tmpBad, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 2.4: BurnoffDaemon enforces authToken, normalizes Antigravity file:// URIs, and doctor --gc reaps stale run files', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-daemon-auth-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-home-gc-'));
  const ipcPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\burnoff-auth-test-${process.pid}-${Date.now()}`
      : path.join(tmpDir, 'auth.sock');

  const daemon = new BurnoffDaemon({ cwd: tmpDir, homeDir: tmpHome, ipcPath, authToken: 'secret-token-123' });
  await daemon.listen();
  try {
    assert.equal('readCachedByMtime' in daemon, false);

    // Raw JSON-RPC call without matching token is rejected
    const rawResp = await new Promise((resolve, reject) => {
      const sock = net.connect(ipcPath, () => {
        sock.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'daemon.ping', params: {} }) + '\n');
      });
      let buf = '';
      sock.on('data', (d) => {
        buf += d.toString('utf8');
        if (buf.includes('\n')) {
          sock.destroy();
          resolve(JSON.parse(buf.trim()));
        }
      });
      sock.on('error', reject);
    });
    assert.match(String(rawResp?.error?.message || ''), /Unauthorized/i);

    const okPing = await sendDaemonRpc(
      'daemon.ping',
      {},
      { ipcPath, authToken: 'secret-token-123', connectTimeoutMs: 250 }
    );
    assert.equal(okPing?.pong, true);
  } finally {
    await daemon.close();
  }

  // Antigravity file:// URI normalization
  const uri = pathToFileURL(tmpDir).href;
  const norm = normalizeAntigravity({
    conversationId: 'conv-uri',
    workspacePaths: [uri],
    toolCall: { name: 'read_file', args: { Path: path.join(tmpDir, 'a.txt') } }
  });
  assert.equal(path.resolve(norm.cwd), path.resolve(tmpDir));

  // doctor --gc reaps stale daemon-spawn-*.lock (>5m) and dead daemon-*.pid files
  const runDir = path.join(tmpHome, '.burnoff', 'run');
  fs.mkdirSync(runDir, { recursive: true });
  const staleLock = path.join(runDir, 'daemon-spawn-dead123456.lock');
  const deadPid = path.join(runDir, 'daemon-dead123456.pid');
  fs.writeFileSync(staleLock, JSON.stringify({ pid: 999999, ts: 1 }), 'utf8');
  fs.writeFileSync(deadPid, JSON.stringify({ pid: 999999 }), 'utf8');
  const oldTime = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(staleLock, oldTime, oldTime);

  try {
    const doc = await runDoctor({
      cwd: tmpDir,
      homeDir: tmpHome,
      gc: true,
      skipDaemonCheck: true,
      skipHookHealth: true,
      skipAntigravityProbe: true
    });
    assert.equal(doc.gc.performed, true);
    assert.equal(fs.existsSync(staleLock), false);
    assert.equal(fs.existsSync(deadPid), false);
    assert.ok(doc.gc.reapedCacheFiles >= 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('subagents do not contaminate parent lastModel/BO-MOD-02, CLI help omits proxy, and burnoff proxy is rejected', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-subagent-model-'));
  try {
    const fileA = path.join(tmpDir, 'a.mjs');
    fs.writeFileSync(fileA, 'export const a = 1;\n', 'utf8');
    const sess = 'parent-model-sess';

    // Turn 1 parent Opus
    runPreToolUseHook(
      {
        session_id: sess,
        cwd: tmpDir,
        model: 'claude-opus-4-6',
        tool_name: 'Read',
        tool_input: { file_path: fileA, offset: 1, limit: 10 }
      },
      { persistState: true, recordLedger: false }
    );

    // Subagent on Haiku must NOT overwrite parent model or trigger BO-MOD-02 switch
    const subRes = runPreToolUseHook(
      {
        session_id: sess,
        cwd: tmpDir,
        isSidechain: true,
        agentId: 'sub-1',
        model: 'claude-haiku-4-5',
        tool_name: 'Read',
        tool_input: { file_path: fileA, offset: 1, limit: 10 }
      },
      { persistState: true, recordLedger: false }
    );
    const subModWarn = (subRes.verdict?.advisories || [subRes.verdict]).some((v) => v?.detectorId === 'BO-MOD-02');
    assert.equal(subModWarn, false);

    // Subsequent parent Opus turn must NOT raise MODEL_ROUTER_PING_PONG
    const parentNext = runPreToolUseHook(
      {
        session_id: sess,
        cwd: tmpDir,
        model: 'claude-opus-4-6',
        tool_name: 'Read',
        tool_input: { file_path: fileA, offset: 1, limit: 10 }
      },
      { persistState: true, recordLedger: false }
    );
    const pingPong = (parentNext.verdict?.advisories || [parentNext.verdict]).some(
      (v) => v?.detectorId === 'BO-MOD-02'
    );
    assert.equal(pingPong, false);

    // CLI help omits proxy, and removed `burnoff proxy` fails as unknown command
    const helpIo = makeIoCapture();
    const helpCode = await runCli(['--help'], helpIo);
    assert.equal(helpCode, 0);
    assert.equal(/^\s+proxy\s+/m.test(helpIo.read().stdout), false);

    const proxyIo = makeIoCapture();
    const proxyCode = await runCli(['proxy'], proxyIo);
    assert.equal(proxyCode, 1);
    assert.match(proxyIo.read().stderr, /Unknown command "proxy"/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
