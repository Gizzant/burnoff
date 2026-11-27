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
    throw new Error('post-tool-engine.mjs is not loaded; use runPostToolUseHookAsync() when invoked as CLI entrypoint.');
  }
  return _engineMod.runPostToolUseHook(event, options);
}

export async function executePostToolUseCli(cliOptions = {}) {
  const readPayload = cliOptions.readPayload || readStdinJsonAsync;
  const ioOverride = cliOptions.ioOverride || {};
  let payload = {};
  try {
    payload = await readPayload(cliOptions.timeoutMs);
    const hasCustomOptions = Boolean(cliOptions.runHook || cliOptions.hookOptions);
    const traceBase = { tracePath: cliOptions.tracePath };

    if (cliOptions.runHook) {
      const res = cliOptions.runHook(payload, { persistState: true, ...(cliOptions.hookOptions || {}) });
      if (res.stdout) {
        recordHookTrace('PostToolUse', payload, { ...traceBase, outcome: 'stdout_json', path: 'custom', exitCode: 0 });
        exitWithStdoutJson(res.stdout, ioOverride);
      } else {
        recordHookTrace('PostToolUse', payload, { ...traceBase, outcome: 'pass_through', path: 'custom', exitCode: 0 });
        exitPassThrough(ioOverride.exitFn);
      }
      return;
    }

    if (!hasCustomOptions) {
      if (tryTier1PostToolFastPath(payload)) {
        recordHookTrace('PostToolUse', payload, { ...traceBase, outcome: 'pass_through', path: 'tier1_fast', exitCode: 0 });
        exitPassThrough(ioOverride.exitFn);
        return;
      }

      const ipcRes = await tryFastDaemonRpc(
        'hook.claude.postToolUse',
        { event: payload },
        { ipcPath: cliOptions.ipcPath }
      );
      if (ipcRes && ipcRes.fullVerdict === true) {
        if (ipcRes.stdout) {
          recordHookTrace('PostToolUse', payload, { ...traceBase, outcome: 'stdout_json', path: 'daemon_ipc', exitCode: 0 });
          exitWithStdoutJson(ipcRes.stdout, ioOverride);
        } else {
          recordHookTrace('PostToolUse', payload, { ...traceBase, outcome: 'pass_through', path: 'daemon_ipc', exitCode: 0 });
          exitPassThrough(ioOverride.exitFn);
        }
        return;
      }
    }

    const { runPostToolUseHook: runCore } = await import('../src/guards/post-tool-engine.mjs');
    const res = runCore(payload, { persistState: true, ...(cliOptions.hookOptions || {}) });
    if (res.stdout) {
      recordHookTrace('PostToolUse', payload, { ...traceBase, outcome: 'stdout_json', path: 'core', exitCode: 0 });
      exitWithStdoutJson(res.stdout, ioOverride);
    } else {
      recordHookTrace('PostToolUse', payload, { ...traceBase, outcome: 'pass_through', path: 'core', exitCode: 0 });
      exitPassThrough(ioOverride.exitFn);
    }
  } catch (err) {
    recordHookTrace('PostToolUse', payload, {
      tracePath: cliOptions.tracePath,
      outcome: 'error',
      path: 'fault',
      exitCode: 0,
      error: err?.message || String(err)
    });
    exitDiagnosticZero(err?.message || String(err), 'PostToolUse', ioOverride);
  }
}

if (isCliEntrypoint(import.meta.url)) {
  executePostToolUseCli().catch((err) => {
    exitDiagnosticZero(err?.message || String(err), 'PostToolUse');
  });
}

export default {
  runPostToolUseHookAsync,
  runPostToolUseHook,
  executePostToolUseCli
};
