/**
 * @file hooks/post-tool-use.mjs
 * Thin Tier-2 Command Hook Fast-Shell for `PostToolUse`.
 * Imports strictly `./hook-io.mjs` and `../src/ipc/fast-client.mjs` on the warm/fast path;
 * lazy-imports `../src/guards/post-tool-engine.mjs` only on cold fallback.
 */

import {
  isCliEntrypoint,
  readStdinJsonAsync,
  exitPassThrough,
  exitDiagnosticZero,
  exitWithStdoutJson,
  recordHookTrace,
  tryTier1PostToolFastPath
} from './hook-io.mjs';
import { tryFastDaemonRpc } from '../src/ipc/fast-client.mjs';
import { getClientAdapter, normalizeHookEvent } from '../src/clients/detect.mjs';
import { noteSuppressed } from '../src/storage/diagnostics.mjs';

let _engineMod = null;
if (!isCliEntrypoint(import.meta.url)) {
  _engineMod = await import('../src/guards/post-tool-engine.mjs');
}

export async function runPostToolUseHookAsync(event = {}, options = {}) {
  const fast = tryTier1PostToolFastPath(event, options);
  if (fast) return fast;
  if (!_engineMod) {
    _engineMod = await import('../src/guards/post-tool-engine.mjs');
  }
  return _engineMod.runPostToolUseHook(event, options);
}

export function runPostToolUseHook(event = {}, options = {}) {
  const fast = tryTier1PostToolFastPath(event, options);
  if (fast) return fast;
  if (!_engineMod) {
    throw new Error(
      'post-tool-engine.mjs is not loaded; use runPostToolUseHookAsync() when invoked as CLI entrypoint.'
    );
  }
  return _engineMod.runPostToolUseHook(event, options);
}

async function emitPostToolResult(res, payload, traceBase, pathLabel, ioOverride, hookOptions = {}) {
  if (res && (res.coachFire === true || (res.stdout && pathLabel !== 'tier1_fast'))) {
    try {
      const { recordHookFire } = await import('../src/storage/fire-log.mjs');
      recordHookFire('PostToolUse', res, payload, hookOptions);
    } catch (err) {
      noteSuppressed('post-tool-use:recordHookFire', err);
    }
  }
  if (res.stdout) {
    recordHookTrace('PostToolUse', payload, { ...traceBase, outcome: 'stdout_json', path: pathLabel, exitCode: 0 });
    exitWithStdoutJson(res.stdout, ioOverride);
  } else {
    recordHookTrace('PostToolUse', payload, { ...traceBase, outcome: 'pass_through', path: pathLabel, exitCode: 0 });
    exitPassThrough(ioOverride.exitFn);
  }
}

export async function executePostToolUseCli(cliOptions = {}) {
  const readPayload = cliOptions.readPayload || readStdinJsonAsync;
  const ioOverride = cliOptions.ioOverride || {};
  let payload = {};
  let detectedClient = 'claude-code';
  try {
    payload = await readPayload(cliOptions.timeoutMs);
    const { client, adapter, canonical } = normalizeHookEvent(payload, cliOptions.hookOptions);
    detectedClient = client;
    const hasCustomOptions = Boolean(cliOptions.runHook || cliOptions.hookOptions);
    const traceBase = { tracePath: cliOptions.tracePath };

    if (cliOptions.runHook) {
      const res = cliOptions.runHook(payload, { persistState: true, ...(cliOptions.hookOptions || {}) });
      await emitPostToolResult(res, payload, traceBase, 'custom', ioOverride, cliOptions.hookOptions);
      return;
    }

    if (!hasCustomOptions) {
      const tier1 = tryTier1PostToolFastPath(canonical);
      if (tier1) {
        const rendered = client === 'antigravity' ? adapter.renderPost(tier1) : tier1;
        await emitPostToolResult(rendered, payload, traceBase, 'tier1_fast', ioOverride);
        return;
      }

      const ipcRes = await tryFastDaemonRpc(
        'hook.postToolUse',
        { client, event: payload },
        { ipcPath: cliOptions.ipcPath, cwd: canonical.cwd }
      );
      if (ipcRes && ipcRes.fullVerdict === true) {
        await emitPostToolResult(ipcRes, payload, traceBase, 'daemon_ipc', ioOverride);
        return;
      }
    }

    const { runPostToolUseHook: runCore } = await import('../src/guards/post-tool-engine.mjs');
    const res = runCore(payload, { persistState: true, ...(cliOptions.hookOptions || {}) });
    await emitPostToolResult(res, payload, traceBase, 'core', ioOverride, cliOptions.hookOptions);
  } catch (err) {
    recordHookTrace('PostToolUse', payload, {
      tracePath: cliOptions.tracePath,
      outcome: 'error',
      path: 'fault',
      exitCode: 0,
      error: err?.message || String(err)
    });
    if (detectedClient === 'antigravity') {
      const failRes = getClientAdapter(detectedClient).renderFailOpen(err?.message || String(err), 'PostToolUse');
      const writeStderr =
        ioOverride.stderrWrite || ioOverride.writeStderr || ((s) => globalThis.process?.stderr?.write?.(s));
      writeStderr(failRes.stderr);
      exitWithStdoutJson(failRes.stdout, ioOverride);
      return;
    }
    exitDiagnosticZero(err?.message || String(err), 'PostToolUse', ioOverride);
  }
}

if (isCliEntrypoint(import.meta.url)) {
  executePostToolUseCli().catch((err) => {
    exitDiagnosticZero(err?.message || String(err), 'PostToolUse');
  });
}

export { executePostToolUseCli as main };

export default {
  runPostToolUseHookAsync,
  runPostToolUseHook,
  executePostToolUseCli
};
