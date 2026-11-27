/**
 * @file hooks/pre-tool-use.mjs
 * Thin Tier-2 Command Hook Fast-Shell for `PreToolUse`.
 * Imports strictly `./hook-io.mjs` and `../src/ipc/fast-client.mjs` on the warm/fast path;
 * lazy-imports `../src/guards/pre-tool-engine.mjs` only on cold fallback.
 */

import {
  isCliEntrypoint,
  readStdinJsonAsync,
  exitPassThrough,
  exitDiagnosticZero,
  exitHardBlockStderr,
  exitWithStdoutJson,
  recordHookTrace,
  canFastAllowBoundedRead,
  tryTier1PreToolFastPath
} from './hook-io.mjs';
import { tryFastDaemonRpc } from '../src/ipc/fast-client.mjs';

let _engineMod = null;
if (!isCliEntrypoint(import.meta.url)) {
  _engineMod = await import('../src/guards/pre-tool-engine.mjs');
}

export async function runPreToolUseHookAsync(event = {}, options = {}) {
  const fast = tryTier1PreToolFastPath(event, options);
  if (fast) return fast;
  if (!_engineMod) {
    _engineMod = await import('../src/guards/pre-tool-engine.mjs');
  }
  return _engineMod.runPreToolUseHook(event, options);
}

export function runPreToolUseHook(event = {}, options = {}) {
  const fast = tryTier1PreToolFastPath(event, options);
  if (fast) return fast;
  if (!_engineMod) {
    throw new Error('pre-tool-engine.mjs is not loaded; use runPreToolUseHookAsync() when invoked as CLI entrypoint.');
  }
  return _engineMod.runPreToolUseHook(event, options);
}

function exitOnInternalFault(err, ioOverride = {}) {
  const msg = err?.message || String(err);
  const strict =
    String(globalThis.process?.env?.BURNOFF_PRETOOL_FAIL_MODE || '').toLowerCase() === 'closed';
  if (strict) {
    exitHardBlockStderr(`[Burnoff Fail-Closed] ${msg}`, 'PreToolUse', ioOverride);
    return;
  }
  exitDiagnosticZero(`internal error, tool call allowed (fail-open): ${msg}`, 'PreToolUse', ioOverride);
}

export async function executePreToolUseCli(cliOptions = {}) {
  const readPayload = cliOptions.readPayload || readStdinJsonAsync;
  const ioOverride = cliOptions.ioOverride || {};
  let payload = {};
  try {
    payload = await readPayload(cliOptions.timeoutMs);
    const hasCustomOptions = Boolean(cliOptions.runHook || cliOptions.hookOptions);
    const traceBase = { tracePath: cliOptions.tracePath };

    if (cliOptions.runHook) {
      const res = cliOptions.runHook(payload, { persistState: true, ...(cliOptions.hookOptions || {}) });
      if (res.exitCode === 2) {
        recordHookTrace('PreToolUse', payload, { ...traceBase, outcome: 'block', path: 'custom', exitCode: 2 });
        exitHardBlockStderr(res.stderr, 'PreToolUse', ioOverride);
      } else if (res.stdout) {
        recordHookTrace('PreToolUse', payload, { ...traceBase, outcome: 'stdout_json', path: 'custom', exitCode: 0 });
        exitWithStdoutJson(res.stdout, ioOverride);
      } else {
        recordHookTrace('PreToolUse', payload, { ...traceBase, outcome: 'pass_through', path: 'custom', exitCode: 0 });
        exitPassThrough(ioOverride.exitFn);
      }
      return;
    }

    if (!hasCustomOptions) {
      if (tryTier1PreToolFastPath(payload)) {
        recordHookTrace('PreToolUse', payload, { ...traceBase, outcome: 'pass_through', path: 'tier1_fast', exitCode: 0 });
        exitPassThrough(ioOverride.exitFn);
        return;
      }

      const ipcRes = await tryFastDaemonRpc(
        'hook.claude.preToolUse',
        { event: payload },
        { ipcPath: cliOptions.ipcPath }
      );
      if (ipcRes && ipcRes.fullVerdict === true) {
        if (ipcRes.exitCode === 2) {
          recordHookTrace('PreToolUse', payload, { ...traceBase, outcome: 'block', path: 'daemon_ipc', exitCode: 2 });
          exitHardBlockStderr(ipcRes.stderr, 'PreToolUse', ioOverride);
        } else if (ipcRes.stdout) {
          recordHookTrace('PreToolUse', payload, { ...traceBase, outcome: 'stdout_json', path: 'daemon_ipc', exitCode: 0 });
          exitWithStdoutJson(ipcRes.stdout, ioOverride);
        } else {
          recordHookTrace('PreToolUse', payload, { ...traceBase, outcome: 'pass_through', path: 'daemon_ipc', exitCode: 0 });
          exitPassThrough(ioOverride.exitFn);
        }
        return;
      }

      if (canFastAllowBoundedRead(payload, { cwd: payload?.cwd })) {
        recordHookTrace('PreToolUse', payload, { ...traceBase, outcome: 'pass_through', path: 'bounded_read_fast', exitCode: 0 });
        exitPassThrough(ioOverride.exitFn);
        return;
      }
    }

    const { runPreToolUseHook: runCore } = await import('../src/guards/pre-tool-engine.mjs');
    const res = runCore(payload, { persistState: true, ...(cliOptions.hookOptions || {}) });

    if (res.exitCode === 2) {
      recordHookTrace('PreToolUse', payload, { ...traceBase, outcome: 'block', path: 'core', exitCode: 2 });
      exitHardBlockStderr(res.stderr, 'PreToolUse', ioOverride);
    } else if (res.stdout) {
      recordHookTrace('PreToolUse', payload, { ...traceBase, outcome: 'stdout_json', path: 'core', exitCode: 0 });
      exitWithStdoutJson(res.stdout, ioOverride);
    } else {
      recordHookTrace('PreToolUse', payload, { ...traceBase, outcome: 'pass_through', path: 'core', exitCode: 0 });
      exitPassThrough(ioOverride.exitFn);
    }
  } catch (err) {
    const strict =
      String(globalThis.process?.env?.BURNOFF_PRETOOL_FAIL_MODE || '').toLowerCase() === 'closed';
    recordHookTrace('PreToolUse', payload, {
      tracePath: cliOptions.tracePath,
      outcome: 'error',
      path: 'fault',
      exitCode: strict ? 2 : 0,
      error: err?.message || String(err)
    });
    exitOnInternalFault(err, ioOverride);
  }
}

if (isCliEntrypoint(import.meta.url)) {
  executePreToolUseCli().catch((err) => {
    exitOnInternalFault(err);
  });
}

export default {
  runPreToolUseHookAsync,
  runPreToolUseHook,
  executePreToolUseCli
};
