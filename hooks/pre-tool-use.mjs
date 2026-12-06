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
  recordFastBoundedReadSnapshot,
  tryTier1PreToolFastPath
} from './hook-io.mjs';
import { tryFastDaemonRpc, maybeSpawnAutoDaemon } from '../src/ipc/fast-client.mjs';
import { getClientAdapter, normalizeHookEvent } from '../src/clients/detect.mjs';
import { noteSuppressed } from '../src/storage/diagnostics.mjs';

let _engineMod = null;
let _promptMod = null;
if (!isCliEntrypoint(import.meta.url)) {
  _engineMod = await import('../src/guards/pre-tool-engine.mjs');
}

function isUserPromptSubmitEvent(event = {}) {
  return (
    String(event?.hook_event_name || event?.hookEventName || '')
      .trim()
      .toLowerCase() === 'userpromptsubmit'
  );
}

export async function runPreToolUseHookAsync(event = {}, options = {}) {
  if (isUserPromptSubmitEvent(event)) {
    if (!_promptMod) {
      _promptMod = await import('../src/guards/prompt-guard.mjs');
    }
    return _promptMod.runUserPromptSubmitHook(event, options);
  }
  const fast = tryTier1PreToolFastPath(event, options);
  if (fast) return fast;
  if (!_engineMod) {
    _engineMod = await import('../src/guards/pre-tool-engine.mjs');
  }
  return _engineMod.runPreToolUseHook(event, options);
}

export function runPreToolUseHook(event = {}, options = {}) {
  if (isUserPromptSubmitEvent(event)) {
    if (_promptMod) return _promptMod.runUserPromptSubmitHook(event, options);
  }
  const fast = tryTier1PreToolFastPath(event, options);
  if (fast) return fast;
  if (!_engineMod) {
    throw new Error('pre-tool-engine.mjs is not loaded; use runPreToolUseHookAsync() when invoked as CLI entrypoint.');
  }
  return _engineMod.runPreToolUseHook(event, options);
}

function exitOnInternalFault(err, ioOverride = {}, client = 'claude-code') {
  const msg = err?.message || String(err);
  const strict = String(globalThis.process?.env?.BURNOFF_PRETOOL_FAIL_MODE || '').toLowerCase() === 'closed';
  if (client === 'antigravity') {
    const writeStderr =
      ioOverride.stderrWrite || ioOverride.writeStderr || ((s) => globalThis.process?.stderr?.write?.(s));
    if (strict) {
      const reason = `[Burnoff Fail-Closed] Internal pre-tool hook error: ${msg}`;
      writeStderr(`${reason}\n`);
      exitWithStdoutJson({ decision: 'deny', reason }, ioOverride);
      return;
    }
    const adapter = getClientAdapter(client);
    const failRes = adapter.renderFailOpen(msg, 'PreToolUse');
    writeStderr(failRes.stderr);
    exitWithStdoutJson(failRes.stdout, ioOverride);
    return;
  }
  if (strict) {
    exitHardBlockStderr(`[Burnoff Fail-Closed] ${msg}`, 'PreToolUse', ioOverride);
    return;
  }
  exitDiagnosticZero(`internal error, tool call allowed (fail-open): ${msg}`, 'PreToolUse', ioOverride);
}

async function emitPreToolResult(res, payload, traceBase, pathLabel, ioOverride, hookOptions = {}) {
  const isFastAllowPath = pathLabel === 'tier1_fast' || pathLabel === 'bounded_read_fast';
  if (res && (res.exitCode === 2 || res.coachFire === true || (res.stdout && !isFastAllowPath))) {
    try {
      const { recordHookFire } = await import('../src/storage/fire-log.mjs');
      recordHookFire('PreToolUse', res, payload, hookOptions);
    } catch (err) {
      noteSuppressed('pre-tool-use:recordHookFire', err);
    }
  }
  if (res.exitCode === 2) {
    recordHookTrace('PreToolUse', payload, { ...traceBase, outcome: 'block', path: pathLabel, exitCode: 2 });
    exitHardBlockStderr(res.stderr, 'PreToolUse', ioOverride);
  } else if (res.stdout) {
    recordHookTrace('PreToolUse', payload, { ...traceBase, outcome: 'stdout_json', path: pathLabel, exitCode: 0 });
    exitWithStdoutJson(res.stdout, ioOverride);
  } else {
    recordHookTrace('PreToolUse', payload, { ...traceBase, outcome: 'pass_through', path: pathLabel, exitCode: 0 });
    exitPassThrough(ioOverride.exitFn);
  }
}

export async function executePreToolUseCli(cliOptions = {}) {
  const readPayload = cliOptions.readPayload || readStdinJsonAsync;
  const ioOverride = cliOptions.ioOverride || {};
  let payload = {};
  let detectedClient = 'claude-code';
  try {
    payload = await readPayload(cliOptions.timeoutMs);
    if (isUserPromptSubmitEvent(payload)) {
      const { runUserPromptSubmitHook } = await import('../src/guards/prompt-guard.mjs');
      const promptRes = runUserPromptSubmitHook(payload, { persistState: true, ...(cliOptions.hookOptions || {}) });
      await emitPreToolResult(
        promptRes,
        payload,
        { tracePath: cliOptions.tracePath },
        'prompt_delegate',
        ioOverride,
        cliOptions.hookOptions
      );
      return;
    }
    const { client, adapter, canonical } = normalizeHookEvent(payload, cliOptions.hookOptions);
    detectedClient = client;
    const hasCustomOptions = Boolean(cliOptions.runHook || cliOptions.hookOptions);
    const traceBase = { tracePath: cliOptions.tracePath };

    if (cliOptions.runHook) {
      const res = cliOptions.runHook(payload, { persistState: true, ...(cliOptions.hookOptions || {}) });
      await emitPreToolResult(res, payload, traceBase, 'custom', ioOverride, cliOptions.hookOptions);
      return;
    }

    if (!hasCustomOptions) {
      const tier1 = tryTier1PreToolFastPath(canonical);
      if (tier1) {
        const rendered = client === 'antigravity' ? adapter.renderPre(tier1) : tier1;
        await emitPreToolResult(rendered, payload, traceBase, 'tier1_fast', ioOverride);
        return;
      }

      const ipcRes = await tryFastDaemonRpc(
        'hook.preToolUse',
        { client, event: payload },
        { ipcPath: cliOptions.ipcPath, cwd: canonical.cwd }
      );
      if (ipcRes && ipcRes.fullVerdict === true) {
        await emitPreToolResult(ipcRes, payload, traceBase, 'daemon_ipc', ioOverride);
        return;
      }

      if (canonical.cwd) {
        try {
          maybeSpawnAutoDaemon({ cwd: canonical.cwd, ipcPath: cliOptions.ipcPath });
        } catch (err) {
          noteSuppressed('pre-tool-use:spawnAutoDaemon', err);
        }
      }

      if (canFastAllowBoundedRead(payload, { cwd: canonical.cwd })) {
        recordFastBoundedReadSnapshot(payload, { cwd: canonical.cwd, client });
        const fastRes =
          client === 'antigravity'
            ? adapter.renderPre({ exitCode: 0, stdout: '', stderr: '', verdict: { decision: 'allow' } })
            : { exitCode: 0, stdout: '', stderr: '' };
        await emitPreToolResult(fastRes, payload, traceBase, 'bounded_read_fast', ioOverride);
        return;
      }
    }

    const { runPreToolUseHook: runCore } = await import('../src/guards/pre-tool-engine.mjs');
    const res = runCore(payload, { persistState: true, ...(cliOptions.hookOptions || {}) });
    await emitPreToolResult(res, payload, traceBase, 'core', ioOverride, cliOptions.hookOptions);
  } catch (err) {
    // Claude fail-closed exits 2; Antigravity fail-closed emits a JSON deny with exit 0.
    const strictClaude =
      detectedClient !== 'antigravity' &&
      String(globalThis.process?.env?.BURNOFF_PRETOOL_FAIL_MODE || '').toLowerCase() === 'closed';
    recordHookTrace('PreToolUse', payload, {
      tracePath: cliOptions.tracePath,
      outcome: 'error',
      path: 'fault',
      exitCode: strictClaude ? 2 : 0,
      error: err?.message || String(err)
    });
    exitOnInternalFault(err, ioOverride, detectedClient);
  }
}

if (isCliEntrypoint(import.meta.url)) {
  executePreToolUseCli().catch((err) => {
    exitOnInternalFault(err);
  });
}

export { executePreToolUseCli as main };

export default {
  runPreToolUseHookAsync,
  runPreToolUseHook,
  executePreToolUseCli
};
