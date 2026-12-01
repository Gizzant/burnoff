/**
 * @file hooks/session-lifecycle.mjs
 * Thin Tier-2 command hook entrypoint for `SessionStart` and `PreCompact`.
 * Fails open (`exitCode: 0`) so session startup or compaction is never blocked.
 */

import {
  isCliEntrypoint,
  readStdinJsonAsync,
  exitPassThrough,
  exitDiagnosticZero,
  exitWithStdoutJson,
  exitHardBlockStderr
} from './hook-io.mjs';
import { runSessionLifecycleHook } from '../src/guards/session-hook.mjs';
import { maybeSpawnAutoDaemon } from '../src/ipc/fast-client.mjs';
import { noteSuppressed } from '../src/storage/diagnostics.mjs';

export async function executeSessionLifecycleCli(cliOptions = {}) {
  const readPayload = cliOptions.readPayload || readStdinJsonAsync;
  const ioOverride = cliOptions.ioOverride || {};
  let eventName = 'SessionStart';
  try {
    const payload = await readPayload(cliOptions.timeoutMs);
    eventName = String(payload?.hook_event_name || payload?.hookEventName || 'SessionStart');
    if (eventName.toLowerCase() === 'sessionstart' && !cliOptions.hookOptions) {
      try {
        const ws =
          payload?.cwd ||
          (Array.isArray(payload?.workspacePaths) && payload.workspacePaths[0]) ||
          payload?.workspacePath;
        if (ws) {
          maybeSpawnAutoDaemon({ cwd: ws, ipcPath: cliOptions.ipcPath });
        }
      } catch (err) {
        noteSuppressed('session-lifecycle:spawnAutoDaemon', err);
      }
    }
    const res = runSessionLifecycleHook(payload, cliOptions.hookOptions || {});
    if (res.exitCode === 2) {
      exitHardBlockStderr(res.stderr, eventName, ioOverride);
    } else if (res.stdout) {
      exitWithStdoutJson(res.stdout, ioOverride);
    } else {
      exitPassThrough(ioOverride.exitFn);
    }
  } catch (err) {
    exitDiagnosticZero(err?.message || String(err), eventName, ioOverride);
  }
}

if (isCliEntrypoint(import.meta.url)) {
  executeSessionLifecycleCli().catch((err) => {
    exitDiagnosticZero(err?.message || String(err), 'SessionStart');
  });
}

export { executeSessionLifecycleCli as main };

export default {
  executeSessionLifecycleCli
};
