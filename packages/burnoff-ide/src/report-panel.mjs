/**
 * @file packages/burnoff-ide/src/report-panel.mjs
 * Session report WebviewPanel controller for Burnoff IDE Companion.
 */

import fs from 'node:fs';
import crypto from 'node:crypto';

export const ALLOWED_MODES = Object.freeze({ off: 'off', coach: 'coach', auto: 'auto' });
export const INSTALL_HINT = 'Burnoff CLI not found on PATH. Install globally with `npm i -g burnoff`.';
export const UPGRADE_HINT = 'Update Burnoff to 2.6.0 or later';
export const PANEL_VIEW_TYPE = 'burnoffSessionReport';
export const PANEL_TITLE = 'Burnoff Session Report';
const CLI_TIMEOUT_MS = 60_000;
const POLL_THROTTLE_MS = 60_000;

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderFallbackHtml(title, detail, hint = INSTALL_HINT) {
  const safeTitle = escapeHtml(title || PANEL_TITLE);
  const safeDetail = escapeHtml(detail || 'Unable to load session report.');
  const safeHint = escapeHtml(hint);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
<title>${safeTitle}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; padding: 24px; color: var(--vscode-foreground, #1f2328); background: var(--vscode-editor-background, #ffffff); line-height: 1.5; }
  h1 { font-size: 16px; margin: 0 0 8px; }
  p { margin: 0 0 10px; font-size: 13px; }
  code { font-family: ui-monospace, monospace; font-size: 12px; }
</style>
</head>
<body>
  <h1>${safeTitle}</h1>
  <p>${safeDetail}</p>
  <p><code>${safeHint}</code></p>
</body>
</html>`;
}

export function parsePanelCliOutput(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.ok !== true) return null;
    if (typeof parsed.path !== 'string' || !parsed.path.trim()) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function createReportPanelController({
  vscode,
  resolveWorkspaceCwd,
  runCli,
  onModeChanged = null,
  getNowMs = () => Date.now(),
  readFileSyncImpl = fs.readFileSync,
  randomBytesImpl = crypto.randomBytes
}) {
  let panel = null;
  let inFlight = null;
  let lastRenderAtMs = 0;
  const panelSubs = [];

  const clearPanel = () => {
    while (panelSubs.length > 0) {
      panelSubs.pop()?.dispose?.();
    }
    panel = null;
  };

  const renderUnlocked = async () => {
    if (!panel) return;
    lastRenderAtMs = Number(getNowMs() || Date.now());
    const cwd = resolveWorkspaceCwd();
    const nonce = randomBytesImpl(16).toString('hex');
    const res = await runCli(['report', '--target', 'panel', '--nonce', nonce], cwd, { timeoutMs: CLI_TIMEOUT_MS });
    if (!panel) return;

    if (!res || !res.ok) {
      const detail = res?.stderr?.trim() || res?.error || 'Burnoff CLI failed to generate the session report.';
      panel.webview.html = renderFallbackHtml('Session Report Unavailable', detail, INSTALL_HINT);
      return;
    }

    const meta = parsePanelCliOutput(res.stdout);
    if (!meta) {
      panel.webview.html = renderFallbackHtml('Burnoff Update Required', UPGRADE_HINT, INSTALL_HINT);
      return;
    }

    try {
      panel.webview.html = readFileSyncImpl(meta.path, 'utf8');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      panel.webview.html = renderFallbackHtml('Unable to Read Report File', msg, INSTALL_HINT);
    }
  };

  const runLocked = (fn) => {
    if (inFlight) return inFlight;
    const task = Promise.resolve()
      .then(fn)
      .finally(() => {
        if (inFlight === task) inFlight = null;
      });
    inFlight = task;
    return task;
  };

  const refresh = () => {
    if (!panel) return Promise.resolve();
    return runLocked(renderUnlocked);
  };

  const handleMessage = async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'refresh') {
      await refresh();
      return;
    }
    if (msg.type === 'exportFile') {
      await runLocked(async () => {
        const res = await runCli(['report', '--open'], resolveWorkspaceCwd(), { timeoutMs: CLI_TIMEOUT_MS });
        if ((!res || !res.ok) && panel) {
          const detail = res?.stderr?.trim() || res?.error || 'Unable to export report file.';
          vscode.window?.showWarningMessage?.(detail);
        }
      });
      return;
    }
    if (msg.type === 'setMode') {
      if (typeof msg.mode !== 'string' || !Object.hasOwn(ALLOWED_MODES, msg.mode)) return;
      const literalMode = ALLOWED_MODES[msg.mode];
      await runLocked(async () => {
        const res = await runCli(['mode', literalMode], resolveWorkspaceCwd(), { timeoutMs: CLI_TIMEOUT_MS });
        if (!res || !res.ok) {
          if (panel) {
            const detail = res?.stderr?.trim() || res?.error || `Failed to switch mode to ${literalMode}.`;
            panel.webview.html = renderFallbackHtml('Mode Switch Failed', detail, INSTALL_HINT);
          }
          return;
        }
        await onModeChanged?.();
        await renderUnlocked();
      });
    }
  };

  const open = async () => {
    const column = vscode.ViewColumn?.One ?? 1;
    if (!panel) {
      if (typeof vscode.window?.createWebviewPanel !== 'function') {
        vscode.window?.showWarningMessage?.('Session report WebviewPanel API is unavailable in this host.');
        return;
      }
      panel = vscode.window.createWebviewPanel(PANEL_VIEW_TYPE, PANEL_TITLE, column, {
        enableScripts: true,
        localResourceRoots: []
      });
      if (typeof panel.onDidDispose === 'function') {
        panelSubs.push(panel.onDidDispose(clearPanel));
      }
      if (typeof panel.webview?.onDidReceiveMessage === 'function') {
        panelSubs.push(panel.webview.onDidReceiveMessage(handleMessage));
      }
      if (typeof panel.onDidChangeViewState === 'function') {
        panelSubs.push(
          panel.onDidChangeViewState((event) => {
            if (event?.webviewPanel?.visible) refresh();
          })
        );
      }
    } else {
      panel.reveal?.(column);
    }
    await refresh();
  };

  const maybePollRefresh = () => {
    if (!panel || !panel.visible || inFlight) return Promise.resolve(false);
    if (Number(getNowMs() || 0) - lastRenderAtMs < POLL_THROTTLE_MS) return Promise.resolve(false);
    return refresh().then(() => true);
  };

  return {
    open,
    refresh,
    maybePollRefresh,
    dispose: () => {
      const active = panel;
      clearPanel();
      active?.dispose?.();
    }
  };
}
