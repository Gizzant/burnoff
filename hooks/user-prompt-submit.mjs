/**
 * @file hooks/user-prompt-submit.mjs
 * Thin Tier-2 Command Hook Fast-Shell for `UserPromptSubmit`.
 * Fails open (`exitCode: 0`) so user prompts are never blocked by hook errors.
 */

import {
  isCliEntrypoint,
  readStdinJsonAsync,
  exitPassThrough,
  exitDiagnosticZero,
  exitWithStdoutJson,
  recordHookTrace
} from './hook-io.mjs';
import { tryFastDaemonRpc } from '../src/ipc/fast-client.mjs';

let _promptGuardMod = null;
if (!isCliEntrypoint(import.meta.url)) {
  _promptGuardMod = await import('../src/guards/prompt-guard.mjs');
}

export async function runUserPromptSubmitHookAsync(event = {}, options = {}) {
  if (!_promptGuardMod) {
    _promptGuardMod = await import('../src/guards/prompt-guard.mjs');
  }
  return _promptGuardMod.runUserPromptSubmitHook(event, options);
}

export function runUserPromptSubmitHook(event = {}, options = {}) {
  if (!_promptGuardMod) {
    throw new Error('prompt-guard.mjs is not loaded; use runUserPromptSubmitHookAsync() when invoked as CLI.');
  }
  return _promptGuardMod.runUserPromptSubmitHook(event, options);
}

export async function executeUserPromptSubmitCli(cliOptions = {}) {
  const readPayload = cliOptions.readPayload || readStdinJsonAsync;
  const ioOverride = cliOptions.ioOverride || {};
  let payload = {};
  try {
    payload = await readPayload(cliOptions.timeoutMs);
    const traceBase = { tracePath: cliOptions.tracePath };

    if (!cliOptions.hookOptions && !cliOptions.runHook) {
      const ipcRes = await tryFastDaemonRpc(
        'hook.userPromptSubmit',
        { event: payload },
        { ipcPath: cliOptions.ipcPath }
      );
      if (ipcRes && ipcRes.fullVerdict === true) {
        if (ipcRes.stdout) {
          recordHookTrace('UserPromptSubmit', payload, {
            ...traceBase,
            outcome: 'stdout_json',
            path: 'daemon_ipc',
            exitCode: 0
          });
          exitWithStdoutJson(ipcRes.stdout, ioOverride);
        } else {
          recordHookTrace('UserPromptSubmit', payload, {
            ...traceBase,
            outcome: 'pass_through',
            path: 'daemon_ipc',
            exitCode: 0
          });
          exitPassThrough(ioOverride.exitFn);
        }
        return;
      }
    }

    const { runUserPromptSubmitHook: runCore } = await import('../src/guards/prompt-guard.mjs');
    const res = cliOptions.runHook
      ? cliOptions.runHook(payload, { persistState: true, ...(cliOptions.hookOptions || {}) })
      : runCore(payload, { persistState: true, ...(cliOptions.hookOptions || {}) });

    if (res?.stdout) {
      recordHookTrace('UserPromptSubmit', payload, { ...traceBase, outcome: 'stdout_json', path: 'core', exitCode: 0 });
      exitWithStdoutJson(res.stdout, ioOverride);
    } else {
      recordHookTrace('UserPromptSubmit', payload, {
        ...traceBase,
        outcome: 'pass_through',
        path: 'core',
        exitCode: 0
      });
      exitPassThrough(ioOverride.exitFn);
    }
  } catch (err) {
    recordHookTrace('UserPromptSubmit', payload, {
      tracePath: cliOptions.tracePath,
      outcome: 'error',
      path: 'fault',
      exitCode: 0,
      error: err?.message || String(err)
    });
    exitDiagnosticZero(err?.message || String(err), 'UserPromptSubmit', ioOverride);
  }
}

if (isCliEntrypoint(import.meta.url)) {
  executeUserPromptSubmitCli().catch((err) => {
    exitDiagnosticZero(err?.message || String(err), 'UserPromptSubmit');
  });
}

export { executeUserPromptSubmitCli as main };

export default {
  runUserPromptSubmitHookAsync,
  runUserPromptSubmitHook,
  executeUserPromptSubmitCli
};
