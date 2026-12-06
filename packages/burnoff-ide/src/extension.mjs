/**
 * @file packages/burnoff-ide/src/extension.mjs
 * OpenVSX / VS Code activation entrypoint for Burnoff IDE Companion.
 * Zero runtime npm dependencies, zero telemetry, 100% local.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fetchLanguageServerQuota } from './language-server-client.mjs';
import { createReportPanelController } from './report-panel.mjs';
import { createTipNotifier } from './tip-notifier.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LEDGER_READ_BYTES = 2 * 1024 * 1024;

export function runBurnoffCli(
  args,
  cwd,
  { execFileImpl = execFile, platform = process.platform, timeoutMs = 10_000 } = {}
) {
  return new Promise((resolve) => {
    const isWin = platform === 'win32';
    const bin = isWin ? process.env.ComSpec || 'cmd.exe' : 'burnoff';
    const finalArgs = isWin ? ['/d', '/s', '/c', 'burnoff', ...args] : args;
    const timeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 10_000;
    execFileImpl(bin, finalArgs, { cwd, windowsHide: true, timeout }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err ? String(err.message || err) : null
      });
    });
  });
}

export function formatTokensCompact(tokens) {
  const n = Number(tokens || 0);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function readLocalLedgerSummary({ homeDir = os.homedir(), days = 7, nowMs = Date.now() } = {}) {
  const baseHome = process.env.BURNOFF_HOME || path.join(homeDir, '.burnoff');
  const ledgerPath = path.join(baseHome, 'ledger', 'burnoff_ledger.jsonl');
  const cutoffMs = nowMs - Math.max(1, Number(days || 7)) * DAY_MS;

  try {
    if (!fs.existsSync(ledgerPath)) {
      return { ok: false, savedTokens: 0, savedUSD: 0, guardCount: 0 };
    }
    const stat = fs.statSync(ledgerPath);
    let raw = '';
    if (stat.size <= MAX_LEDGER_READ_BYTES) {
      raw = fs.readFileSync(ledgerPath, 'utf8');
    } else {
      const fd = fs.openSync(ledgerPath, 'r');
      try {
        const buf = Buffer.alloc(MAX_LEDGER_READ_BYTES);
        const bytesRead = fs.readSync(fd, buf, 0, MAX_LEDGER_READ_BYTES, stat.size - MAX_LEDGER_READ_BYTES);
        raw = buf.toString('utf8', 0, bytesRead);
        const nl = raw.indexOf('\n');
        if (nl >= 0) raw = raw.slice(nl + 1);
      } finally {
        fs.closeSync(fd);
      }
    }

    let savedTokens = 0;
    let savedUSD = 0;
    let guardCount = 0;
    const seenKeys = new Set();
    const PLATFORM_DISCOUNT_CATEGORIES = new Set(['CACHE_READ_DISCOUNT', 'CACHE_HIT_PRESERVED']);
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry = null;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        continue; // ignore: skip malformed or partial JSONL line
      }
      if (!entry || typeof entry !== 'object') continue;
      const ts = Number(entry.timestamp ?? entry.ts ?? 0);
      if (Number.isFinite(ts) && ts > 0 && ts < cutoffMs) continue;
      if (typeof entry.turnId === 'string' && entry.turnId.trim()) {
        const key = `${entry.sessionId || 'default'}::${entry.category || 'CACHE_READ_DISCOUNT'}::${entry.turnId.trim()}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
      }
      const catUpper = String(entry.category || '').trim().toUpperCase();
      const bucket = String(entry.ledgerBucket || '').trim().toLowerCase();
      const isPlatformDiscount =
        bucket === 'platform_cache_discount' || PLATFORM_DISCOUNT_CATEGORIES.has(catUpper);
      if (!isPlatformDiscount) {
        guardCount += 1;
      }
      const tok = Number(entry.savedTokens || 0);
      if (Number.isFinite(tok) && tok > 0) savedTokens += tok;
      const usd = Number(entry.savedUSD || 0);
      if (Number.isFinite(usd) && usd > 0) savedUSD += usd;
    }
    return {
      ok: true,
      savedTokens: Math.round(savedTokens),
      savedUSD: Number(savedUSD.toFixed(4)),
      guardCount
    };
  } catch {
    return { ok: false, savedTokens: 0, savedUSD: 0, guardCount: 0 }; // ignore: unreadable local ledger falls back to 0
  }
}

export function readWorkspacePauseState({ cwd = process.cwd(), homeDir = os.homedir(), nowMs = Date.now() } = {}) {
  const candidates = [];
  if (cwd) {
    candidates.push(path.join(cwd, '.claude', 'cache', 'burnoff_snoozes.json'));
    const wsHash = crypto.createHash('sha1').update(path.resolve(cwd).toLowerCase()).digest('hex').slice(0, 10);
    const baseHome = process.env.BURNOFF_HOME || path.join(homeDir, '.burnoff');
    candidates.push(path.join(baseHome, 'state', wsHash, 'burnoff_snoozes.json'));
  }

  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const soft = parsed?.softPause;
      const expiresAtMs = Number(soft?.expiresAtMs ?? soft?.expiresAt ?? 0);
      if (Number.isFinite(expiresAtMs) && expiresAtMs > nowMs) {
        const remainingMs = expiresAtMs - nowMs;
        return {
          paused: true,
          expiresAtMs,
          remainingMinutes: Math.max(1, Math.ceil(remainingMs / 60_000)),
          reason: String(soft?.reason || '')
        };
      }
    } catch {
      continue; // ignore: unreadable or malformed snooze file falls back cleanly
    }
  }
  return { paused: false, expiresAtMs: 0, remainingMinutes: 0, reason: '' };
}

export async function activate(context, vscodeApi = null, options = {}) {
  const vscode = vscodeApi || (await import('vscode').catch(() => null));
  if (!vscode) return { activated: false };

  const homeDir = options.homeDir || os.homedir();
  const fetchQuota = options.fetchQuota || fetchLanguageServerQuota;
  const runCli = options.runCli || runBurnoffCli;
  const getNowMs = options.nowMs || (() => Date.now());

  const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.command = 'burnoff.openReport';
  statusItem.text = '$(shield) Burnoff: Active';
  statusItem.tooltip = 'Click to open Burnoff Session Report';
  statusItem.show();

  const resolveWorkspaceCwd = () =>
    options.cwd || vscode.workspace?.workspaceFolders?.[0]?.uri?.fsPath || process.cwd();

  const readSettings = () => {
    const cfg = typeof vscode.workspace?.getConfiguration === 'function'
      ? vscode.workspace.getConfiguration('burnoff')
      : null;
    const cfgPort = Number(cfg?.get?.('languageServerPort', 0) || 0);
    const envPort = Number(process.env.ANTIGRAVITY_LS_PORT || 0);
    const rawPoll = cfg?.get?.('pollIntervalSec', options.pollIntervalSec ?? 60);
    const pollSec = Number.isFinite(Number(rawPoll)) ? Number(rawPoll) : 60;
    return {
      port: cfgPort > 0 ? cfgPort : envPort,
      csrfToken: String(process.env.ANTIGRAVITY_LS_CSRF || ''),
      pollIntervalSec: options.pollIntervalSec !== undefined ? Number(options.pollIntervalSec) : pollSec
    };
  };

  const refresh = async () => {
    const cwd = resolveWorkspaceCwd();
    const nowMs = getNowMs();
    const pauseState = readWorkspacePauseState({ cwd, homeDir, nowMs });
    const ledger = readLocalLedgerSummary({ homeDir, days: 7, nowMs });
    const { port, csrfToken } = readSettings();
    const quota = await fetchQuota({ port, csrfToken });

    const savedSuffix = ledger.savedTokens > 0
      ? `7d saved: ${formatTokensCompact(ledger.savedTokens)} tok (${ledger.guardCount} guards)`
      : 'No recent local receipts';

    if (pauseState.paused) {
      statusItem.text = `$(debug-pause) Burnoff: PAUSED ${pauseState.remainingMinutes}m`;
      statusItem.tooltip = `Soft gates paused (${pauseState.remainingMinutes}m left; Ring-0 blocks active) • ${savedSuffix}`;
      return;
    }

    if (quota.ok && Array.isArray(quota.groups) && quota.groups.length > 0) {
      const top = quota.groups[0];
      const pct = top.remainingFraction !== null ? `${Math.round(top.remainingFraction * 100)}%` : '--';
      statusItem.text = `$(shield) Burnoff: ${pct} quota`;
      statusItem.tooltip = `${top.label || 'Model'} remaining: ${pct} • ${savedSuffix}`;
      return;
    }

    if (ledger.savedTokens > 0) {
      statusItem.text = `$(shield) Burnoff: ${formatTokensCompact(ledger.savedTokens)} saved`;
      statusItem.tooltip = `${savedSuffix} • Click to refresh`;
      return;
    }

    statusItem.text = '$(shield) Burnoff: Active';
    statusItem.tooltip = 'Click to refresh Burnoff quota & cache HUD';
  };

  const reportPanel = createReportPanelController({
    vscode,
    resolveWorkspaceCwd,
    runCli,
    onModeChanged: refresh,
    getNowMs
  });
  const tipNotifier = createTipNotifier({
    vscode,
    resolveWorkspaceCwd,
    runCli,
    onOpenReport: () => reportPanel.open(),
    getNowMs
  });

  const subs = Array.isArray(context?.subscriptions) ? context.subscriptions : [];
  subs.push(
    statusItem,
    reportPanel,
    vscode.commands.registerCommand('burnoff.openReport', () => reportPanel.open()),
    vscode.commands.registerCommand('burnoff.refreshQuota', refresh),
    vscode.commands.registerCommand('burnoff.pause15m', async () => {
      const cwd = resolveWorkspaceCwd();
      const res = await runCli(['pause', '15m'], cwd);
      if (res.ok) {
        statusItem.text = '$(debug-pause) Burnoff: PAUSED 15m';
      } else {
        vscode.window.showWarningMessage?.(
          'Burnoff CLI not found on PATH. Install globally with `npm i -g burnoff`.'
        );
      }
    }),
    vscode.commands.registerCommand('burnoff.resume', async () => {
      const cwd = resolveWorkspaceCwd();
      const res = await runCli(['pause', 'off'], cwd);
      if (!res.ok) {
        vscode.window.showWarningMessage?.(
          'Burnoff CLI not found on PATH. Install globally with `npm i -g burnoff`.'
        );
      }
      await refresh();
    })
  );

  const { pollIntervalSec } = readSettings();
  if (pollIntervalSec > 0) {
    const intervalMs = Math.max(15, pollIntervalSec) * 1000;
    const timer = setInterval(() => {
      refresh().catch(() => {
        // ignore: periodic refresh errors must not crash the extension host
      });
      reportPanel.maybePollRefresh().catch(() => {
        // ignore: periodic panel refresh errors must not crash the extension host
      });
      tipNotifier.poll().catch(() => {
        // ignore: periodic tip notification errors must not crash the extension host
      });
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    subs.push({ dispose: () => clearInterval(timer) });
  }

  await refresh();
  return { activated: true, refresh, tipNotifier };
}

export function deactivate() {}
