export const COOLDOWN_MS = 5 * 60 * 1000;

function parseJsonSafe(raw) {
  try {
    return JSON.parse(String(raw ?? ''));
  } catch {
    return null;
  }
}

function getSessionSet(shownBySession, sessionId) {
  let seen = shownBySession.get(sessionId);
  if (!seen) {
    seen = new Set();
    shownBySession.set(sessionId, seen);
  }
  return seen;
}

export function createTipNotifier({
  vscode,
  resolveWorkspaceCwd,
  runCli,
  onOpenReport,
  getNowMs = () => Date.now(),
  cooldownMs = COOLDOWN_MS
}) {
  const shownBySession = new Map();
  let lastNotifiedAtMs = -Infinity;
  let inFlight = null;

  async function runPoll() {
    const cwd = typeof resolveWorkspaceCwd === 'function' ? resolveWorkspaceCwd() : undefined;
    const res = await runCli(['tips', '--json'], cwd).catch(() => null);
    if (!res?.ok) return false;
    const payload = parseJsonSafe(res.stdout);
    const tips = Array.isArray(payload?.tips) ? payload.tips : [];
    if (tips.length === 0) return false;

    const nowMs = getNowMs();
    if (nowMs - lastNotifiedAtMs < cooldownMs) return false;

    for (const tip of tips) {
      const sessionId = String(tip?.sessionId || payload?.sessionId || 'default');
      const seen = getSessionSet(shownBySession, sessionId);
      const tipId = String(tip?.tipId || tip?.id || '').trim();
      const message = String(tip?.message || '').trim();
      if (!tipId || !message || seen.has(tipId)) continue;

      seen.add(tipId);
      lastNotifiedAtMs = nowMs;
      const show = vscode?.window?.showInformationMessage;
      if (typeof show === 'function') {
        const picked = await show(message, 'Open report').catch(() => undefined);
        if (picked === 'Open report' && typeof onOpenReport === 'function') {
          await onOpenReport();
        }
      }
      return true;
    }
    return false;
  }

  return {
    poll() {
      if (inFlight) return inFlight;
      inFlight = runPoll().finally(() => {
        inFlight = null;
      });
      return inFlight;
    }
  };
}
