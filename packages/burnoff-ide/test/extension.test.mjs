import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fetchLanguageServerQuota } from '../src/language-server-client.mjs';
import {
  activate,
  deactivate,
  formatTokensCompact,
  readLocalLedgerSummary,
  readWorkspacePauseState,
  runBurnoffCli
} from '../src/extension.mjs';

function makeMockVscode(cwd) {
  const registered = new Map();
  const warnings = [];
  const statusItems = [];
  const vscode = {
    StatusBarAlignment: { Right: 2 },
    window: {
      createStatusBarItem: () => {
        const item = {
          command: '',
          text: '',
          tooltip: '',
          shown: false,
          disposed: false,
          show() {
            this.shown = true;
          },
          dispose() {
            this.disposed = true;
          }
        };
        statusItems.push(item);
        return item;
      },
      showWarningMessage: (msg) => warnings.push(msg)
    },
    commands: {
      registerCommand: (id, handler) => {
        registered.set(id, handler);
        return { dispose() {} };
      }
    },
    workspace: {
      workspaceFolders: cwd ? [{ uri: { fsPath: cwd } }] : [],
      getConfiguration: () => ({
        get: (_key, fallback) => fallback
      })
    }
  };
  return { vscode, registered, warnings, statusItems };
}

test('fetchLanguageServerQuota handles live LS JSON, invalid JSON, missing port, and unreachable host', async () => {
  const missing = await fetchLanguageServerQuota({ port: 0 });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'missing_port');

  const server = http.createServer((req, res) => {
    if (req.url === '/exa.language_server_pb.LanguageServerService/GetUserStatus') {
      assert.equal(req.headers['x-codeium-csrf-token'], 'secret-csrf');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          userStatus: {
            cascadeModelConfigData: {
              clientModelConfigs: [
                {
                  label: 'Gemini 4 Neon',
                  quotaInfo: { remainingFraction: 0.78, resetTime: '2026-11-30T00:00:00Z' }
                }
              ]
            }
          }
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const live = await fetchLanguageServerQuota({ port, csrfToken: 'secret-csrf' });
    assert.equal(live.ok, true);
    assert.equal(live.groups.length, 1);
    assert.equal(live.groups[0].label, 'Gemini 4 Neon');
    assert.equal(live.groups[0].remainingFraction, 0.78);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  const badServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('not-json');
  });
  await new Promise((resolve) => badServer.listen(0, '127.0.0.1', resolve));
  const badPort = badServer.address().port;
  try {
    const invalid = await fetchLanguageServerQuota({ port: badPort });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.reason, 'invalid_json');
  } finally {
    await new Promise((resolve) => badServer.close(resolve));
  }

  const closedPort = port;
  const unreachable = await fetchLanguageServerQuota({ port: closedPort, timeoutMs: 500 });
  assert.equal(unreachable.ok, false);
  assert.equal(unreachable.reason, 'unreachable');
});

test('readLocalLedgerSummary and readWorkspacePauseState read 7d receipts and softPause safely', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ide-state-'));
  const prevBurnoffHome = process.env.BURNOFF_HOME;
  delete process.env.BURNOFF_HOME;
  try {
    const nowMs = 1_796_000_000_000;
    const ledgerDir = path.join(tmpDir, '.burnoff', 'ledger');
    fs.mkdirSync(ledgerDir, { recursive: true });
    fs.writeFileSync(
      path.join(ledgerDir, 'burnoff_ledger.jsonl'),
      [
        JSON.stringify({ timestamp: nowMs - 8 * 86400_000, savedTokens: 99999, savedUSD: 5 }),
        JSON.stringify({ timestamp: nowMs - 2 * 86400_000, savedTokens: 12000, savedUSD: 0.036, turnId: 't1' }),
        JSON.stringify({ timestamp: nowMs - 2 * 86400_000, savedTokens: 12000, savedUSD: 0.036, turnId: 't1' }),
        JSON.stringify({ timestamp: nowMs - 4000_000, savedTokens: 2000, savedUSD: 0.004, category: 'CACHE_READ_DISCOUNT', ledgerBucket: 'platform_cache_discount', turnId: 't_disc' }),
        JSON.stringify({ timestamp: nowMs - 3600_000, savedTokens: 4500, savedUSD: 0.015 }),
        'corrupt-line'
      ].join('\n'),
      'utf8'
    );

    const summary = readLocalLedgerSummary({ homeDir: tmpDir, days: 7, nowMs });
    assert.equal(summary.ok, true);
    assert.equal(summary.savedTokens, 18500);
    assert.equal(summary.guardCount, 2);
    assert.equal(formatTokensCompact(summary.savedTokens), '18.5k');

    const repoDir = path.join(tmpDir, 'repo');
    const snoozeDir = path.join(repoDir, '.claude', 'cache');
    fs.mkdirSync(snoozeDir, { recursive: true });
    fs.writeFileSync(
      path.join(snoozeDir, 'burnoff_snoozes.json'),
      JSON.stringify({ softPause: { expiresAtMs: nowMs + 14 * 60_000, reason: 'demo' } }),
      'utf8'
    );

    const paused = readWorkspacePauseState({ cwd: repoDir, homeDir: tmpDir, nowMs });
    assert.equal(paused.paused, true);
    assert.equal(paused.remainingMinutes, 14);

    const expired = readWorkspacePauseState({ cwd: repoDir, homeDir: tmpDir, nowMs: nowMs + 20 * 60_000 });
    assert.equal(expired.paused, false);

    // Antigravity workspace pause state uses 10-char lowercased SHA-1 hash under ~/.burnoff/state/<wsHash>/
    const agRepoDir = path.join(tmpDir, 'AgMixedCaseRepo');
    const wsHash = crypto.createHash('sha1').update(path.resolve(agRepoDir).toLowerCase()).digest('hex').slice(0, 10);
    const agStateDir = path.join(tmpDir, '.burnoff', 'state', wsHash);
    fs.mkdirSync(agStateDir, { recursive: true });
    fs.writeFileSync(
      path.join(agStateDir, 'burnoff_snoozes.json'),
      JSON.stringify({ softPause: { expiresAtMs: nowMs + 9 * 60_000, reason: 'ag-pause' } }),
      'utf8'
    );
    const agPaused = readWorkspacePauseState({ cwd: agRepoDir, homeDir: tmpDir, nowMs });
    assert.equal(agPaused.paused, true);
    assert.equal(agPaused.remainingMinutes, 9);
    assert.equal(agPaused.reason, 'ag-pause');
  } finally {
    if (prevBurnoffHome !== undefined) process.env.BURNOFF_HOME = prevBurnoffHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runBurnoffCli routes via ComSpec on win32 and direct binary on POSIX', async () => {
  const calls = [];
  const fakeExecFile = (bin, args, _opts, cb) => {
    calls.push({ bin, args });
    cb(null, 'ok', '');
  };

  const winRes = await runBurnoffCli(['pause', '15m'], '/tmp', {
    execFileImpl: fakeExecFile,
    platform: 'win32'
  });
  assert.equal(winRes.ok, true);
  assert.match(calls[0].bin, /cmd\.exe$/i);
  assert.deepEqual(calls[0].args.slice(0, 4), ['/d', '/s', '/c', 'burnoff']);
  assert.deepEqual(calls[0].args.slice(4), ['pause', '15m']);

  const posixRes = await runBurnoffCli(['pause', 'off'], '/tmp', {
    execFileImpl: fakeExecFile,
    platform: 'linux'
  });
  assert.equal(posixRes.ok, true);
  assert.equal(calls[1].bin, 'burnoff');
  assert.deepEqual(calls[1].args, ['pause', 'off']);
});

test('activate wires commands, displays quota / local fallback / PAUSED HUD, and cleans up disposables', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ide-act-'));
  const prevBurnoffHome = process.env.BURNOFF_HOME;
  delete process.env.BURNOFF_HOME;
  try {
    const repoDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const nowMs = 1_796_000_000_000;
    const { vscode, registered, warnings, statusItems } = makeMockVscode(repoDir);
    const context = { subscriptions: [] };
    const cliCalls = [];

    const res = await activate(context, vscode, {
      cwd: repoDir,
      homeDir: tmpDir,
      nowMs: () => nowMs,
      pollIntervalSec: 0,
      fetchQuota: async () => ({
        ok: true,
        groups: [{ label: 'Claude Sonnet 5.5', remainingFraction: 0.64 }]
      }),
      runCli: async (args) => {
        cliCalls.push(args);
        if (args[1] === '15m') return { ok: true, stdout: '' };
        return { ok: false, stdout: '' };
      }
    });

    assert.equal(res.activated, true);
    assert.equal(statusItems.length, 1);
    assert.equal(statusItems[0].shown, true);
    assert.equal(statusItems[0].text, '$(shield) Burnoff: 64% quota');
    assert.ok(registered.has('burnoff.refreshQuota'));
    assert.ok(registered.has('burnoff.pause15m'));
    assert.ok(registered.has('burnoff.resume'));

    await registered.get('burnoff.pause15m')();
    assert.deepEqual(cliCalls[0], ['pause', '15m']);
    assert.equal(statusItems[0].text, '$(debug-pause) Burnoff: PAUSED 15m');

    await registered.get('burnoff.resume')();
    assert.deepEqual(cliCalls[1], ['pause', 'off']);
    assert.equal(warnings.length, 1);

    for (const sub of context.subscriptions) {
      sub.dispose?.();
    }
    deactivate();
  } finally {
    if (prevBurnoffHome !== undefined) process.env.BURNOFF_HOME = prevBurnoffHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
