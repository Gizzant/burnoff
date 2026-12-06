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
import { createReportPanelController, INSTALL_HINT, UPGRADE_HINT } from '../src/report-panel.mjs';
import { COOLDOWN_MS, createTipNotifier } from '../src/tip-notifier.mjs';

function makeMockVscode(cwd) {
  const registered = new Map();
  const warnings = [];
  const infoMessages = [];
  let nextInfoSelection;
  const statusItems = [];
  const panels = [];
  const vscode = {
    StatusBarAlignment: { Right: 2 },
    ViewColumn: { One: 1 },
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
      createWebviewPanel: (viewType, title, viewColumn, options) => {
        let onMessage = null;
        let onViewState = null;
        let onDispose = null;
        const panel = {
          viewType,
          title,
          viewColumn,
          options,
          visible: true,
          revealed: 0,
          disposed: false,
          webview: {
            html: '',
            onDidReceiveMessage: (cb) => {
              onMessage = cb;
              return { dispose() { onMessage = null; } };
            }
          },
          onDidChangeViewState: (cb) => {
            onViewState = cb;
            return { dispose() { onViewState = null; } };
          },
          onDidDispose: (cb) => {
            onDispose = cb;
            return { dispose() { onDispose = null; } };
          },
          reveal() {
            this.revealed += 1;
          },
          dispose() {
            this.disposed = true;
            onDispose?.();
          },
          emitMessage: (msg) => onMessage?.(msg),
          emitViewState: (visible) => {
            panel.visible = visible;
            return onViewState?.({ webviewPanel: panel });
          }
        };
        panels.push(panel);
        return panel;
      },
      showWarningMessage: (msg) => warnings.push(msg),
      showInformationMessage: async (message, ...actions) => {
        infoMessages.push({ message, actions });
        return nextInfoSelection;
      }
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
  return {
    vscode,
    registered,
    warnings,
    infoMessages,
    setNextInfoSelection: (value) => {
      nextInfoSelection = value;
    },
    statusItems,
    panels
  };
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
    assert.equal(statusItems[0].command, 'burnoff.openReport');
    assert.equal(statusItems[0].text, '$(shield) Burnoff: 64% quota');
    assert.ok(registered.has('burnoff.openReport'));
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

test('report panel controller enforces nonce CSP, allowlisted messages, fallbacks, lock, and 60s poll throttle', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ide-panel-'));
  try {
    const htmlPath = path.join(tmpDir, 'report.panel.html');
    fs.writeFileSync(htmlPath, '<html><body>Panel Report</body></html>', 'utf8');
    const { vscode, panels } = makeMockVscode(tmpDir);
    const cliCalls = [];
    let nowMs = 1_796_000_000_000;
    let modeChangedCount = 0;
    let modeOverride = null;
    let holdDeferred = null;

    const controller = createReportPanelController({
      vscode,
      resolveWorkspaceCwd: () => tmpDir,
      getNowMs: () => nowMs,
      onModeChanged: () => { modeChangedCount += 1; },
      runCli: async (args, cwd, opts) => {
        cliCalls.push({ args, cwd, opts });
        if (holdDeferred) await holdDeferred.promise;
        if (modeOverride) return modeOverride(args);
        if (args[0] === 'report' && args.includes('--panel') === false && args.includes('panel')) {
          return { ok: true, stdout: JSON.stringify({ ok: true, path: htmlPath, sessionId: 's1', mode: 'coach' }) };
        }
        return { ok: true, stdout: '{}' };
      }
    });

    await controller.open();
    assert.equal(panels.length, 1);
    assert.equal(panels[0].viewType, 'burnoffSessionReport');
    assert.deepEqual(panels[0].options, { enableScripts: true, localResourceRoots: [] });
    assert.equal(panels[0].options.retainContextWhenHidden, undefined);
    assert.equal(cliCalls[0].opts.timeoutMs, 60_000);
    assert.match(cliCalls[0].args[4], /^[0-9a-f]{32}$/);
    assert.equal(panels[0].webview.html, '<html><body>Panel Report</body></html>');

    // Reuses single panel on second open
    await controller.open();
    assert.equal(panels.length, 1);
    assert.equal(panels[0].revealed, 1);

    // Rejects injected, wrong-case, or unknown messages cleanly
    const countBeforeBad = cliCalls.length;
    for (const bad of [
      null,
      'setMode',
      { type: 'setMode', mode: 'auto & calc' },
      { type: 'setMode', mode: 'AUTO' },
      { type: 'setMode', mode: { nested: 'auto' } },
      { type: 'exec', cmd: 'rm -rf /' }
    ]) {
      await panels[0].emitMessage(bad);
    }
    assert.equal(cliCalls.length, countBeforeBad);

    // Accepts valid setMode, refresh, and exportFile
    await panels[0].emitMessage({ type: 'setMode', mode: 'auto' });
    assert.deepEqual(cliCalls[countBeforeBad].args, ['mode', 'auto']);
    assert.equal(cliCalls[countBeforeBad + 1].args[0], 'report');
    assert.equal(modeChangedCount, 1);

    await panels[0].emitMessage({ type: 'refresh' });
    assert.equal(cliCalls.at(-1).args[0], 'report');
    assert.notEqual(cliCalls.at(-1).args[4], cliCalls[0].args[4]);

    await panels[0].emitMessage({ type: 'exportFile' });
    assert.deepEqual(cliCalls.at(-1).args, ['report', '--open']);

    // Poll throttle: 30s skipped, visible=false skipped, 61s runs
    const pollBase = cliCalls.length;
    nowMs += 30_000;
    assert.equal(await controller.maybePollRefresh(), false);
    nowMs += 31_000;
    panels[0].visible = false;
    assert.equal(await controller.maybePollRefresh(), false);
    panels[0].visible = true;
    assert.equal(await controller.maybePollRefresh(), true);
    assert.equal(cliCalls.length, pollBase + 1);

    // Non-JSON stdout on ok=true shows upgrade hint; failure escapes stderr + install hint
    modeOverride = () => ({ ok: true, stdout: 'plain text from old CLI' });
    await controller.refresh();
    assert.ok(panels[0].webview.html.includes(UPGRADE_HINT));

    modeOverride = () => ({ ok: false, stdout: '', stderr: '<script>boom</script>' });
    await controller.refresh();
    assert.ok(panels[0].webview.html.includes('&lt;script&gt;boom&lt;/script&gt;'));
    assert.ok(panels[0].webview.html.includes(INSTALL_HINT));
    modeOverride = null;

    // Single in-flight guard blocks overlapping CLI spawns
    let resolveHold;
    holdDeferred = { promise: new Promise((r) => { resolveHold = r; }) };
    const beforeLock = cliCalls.length;
    const p1 = controller.refresh();
    const p2 = controller.refresh();
    assert.equal(p1, p2);
    await Promise.resolve();
    assert.equal(cliCalls.length, beforeLock + 1);
    resolveHold();
    holdDeferred = null;
    await Promise.all([p1, p2]);
    assert.equal(cliCalls.length, beforeLock + 1);

    controller.dispose();
    assert.equal(panels[0].disposed, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createTipNotifier shows 1 verbatim tip per cooldown, deduplicates per session, opens report, locks in-flight, and fails silently', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ide-tips-'));
  try {
    const { vscode, infoMessages, setNextInfoSelection, warnings } = makeMockVscode(tmpDir);
    let nowMs = 1_000_000;
    let openCalls = 0;
    let holdDeferred = null;
    const cliCalls = [];
    let nextResponse = {
      ok: true,
      stdout: JSON.stringify({
        sessionId: 'sess-1',
        tips: [
          {
            id: 'read-too-big:20:0',
            tipId: 'read-too-big',
            ts: 20,
            message: 'Burnoff tip: `big.txt` is long (~5k tokens). Pick only the needed lines.'
          },
          {
            id: 'reread:10:1',
            tipId: 'reread',
            ts: 10,
            message: 'Burnoff tip: `big.txt` was read 3 times. Keep key lines in a short note.'
          }
        ]
      })
    };

    const notifier = createTipNotifier({
      vscode,
      resolveWorkspaceCwd: () => tmpDir,
      runCli: async (args, cwd) => {
        cliCalls.push({ args, cwd });
        if (holdDeferred) await holdDeferred.promise;
        return typeof nextResponse === 'function' ? nextResponse() : nextResponse;
      },
      onOpenReport: async () => {
        openCalls += 1;
      },
      getNowMs: () => nowMs
    });

    // 1. Shows newest unseen tip verbatim with "Open report" button and handles click
    setNextInfoSelection('Open report');
    assert.equal(await notifier.poll(), true);
    assert.deepEqual(cliCalls[0], { args: ['tips', '--json'], cwd: tmpDir });
    assert.equal(infoMessages.length, 1);
    assert.equal(infoMessages[0].message, 'Burnoff tip: `big.txt` is long (~5k tokens). Pick only the needed lines.');
    assert.deepEqual(infoMessages[0].actions, ['Open report']);
    assert.equal(openCalls, 1);

    // 2. Cooldown blocks second distinct tip until COOLDOWN_MS elapses
    setNextInfoSelection(undefined);
    nowMs += COOLDOWN_MS - 1;
    assert.equal(await notifier.poll(), false);
    assert.equal(infoMessages.length, 1);

    nowMs += 1;
    assert.equal(await notifier.poll(), true);
    assert.equal(infoMessages.length, 2);
    assert.equal(infoMessages[1].message, 'Burnoff tip: `big.txt` was read 3 times. Keep key lines in a short note.');
    assert.equal(openCalls, 1);

    // 3. Same session tips remain deduplicated even after another cooldown
    nowMs += COOLDOWN_MS + 1000;
    assert.equal(await notifier.poll(), false);
    assert.equal(infoMessages.length, 2);

    // 4. Concurrent polls share one in-flight CLI invocation
    nextResponse = {
      ok: true,
      stdout: JSON.stringify({
        sessionId: 'sess-2',
        tips: [
          {
            id: 'long-session:30:0',
            tipId: 'long-session',
            ts: 30,
            message: 'Burnoff tip: Long chat uses extra tokens. Start a fresh chat with 3 bullet notes.'
          }
        ]
      })
    };
    let resolveHold;
    holdDeferred = { promise: new Promise((r) => { resolveHold = r; }) };
    const beforeLock = cliCalls.length;
    const p1 = notifier.poll();
    const p2 = notifier.poll();
    assert.equal(p1, p2);
    await Promise.resolve();
    assert.equal(cliCalls.length, beforeLock + 1);
    resolveHold();
    holdDeferred = null;
    assert.deepEqual(await Promise.all([p1, p2]), [true, true]);
    assert.equal(infoMessages.length, 3);

    // 5. CLI errors, rejections, and bad JSON fail silently
    nowMs += COOLDOWN_MS + 1000;
    nextResponse = { ok: false, stdout: '', stderr: 'failed' };
    assert.equal(await notifier.poll(), false);
    nextResponse = () => {
      throw new Error('boom');
    };
    assert.equal(await notifier.poll(), false);
    nextResponse = { ok: true, stdout: 'not-json' };
    assert.equal(await notifier.poll(), false);
    assert.equal(warnings.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
