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
  exitWithStdoutJson
} from './hook-io.mjs';
import { runSessionLifecycleHook } from '../src/guards/session-hook.mjs';

export async function executeSessionLifecycleCli(cliOptions = {}) {
  const readPayload = cliOptions.readPayload || readStdinJsonAsync;
  const ioOverride = cliOptions.ioOverride || {};
  try {
    const payload = await readPayload(cliOptions.timeoutMs);
    const res = runSessionLifecycleHook(payload, cliOptions.hookOptions || {});
    if (res.stdout) {
      exitWithStdoutJson(res.stdout, ioOverride);
    } else {
      exitPassThrough(ioOverride.exitFn);
    }
  } catch (err) {
    exitDiagnosticZero(err?.message || String(err), 'SessionStart', ioOverride);
  }
}

if (isCliEntrypoint(import.meta.url)) {
  executeSessionLifecycleCli().catch((err) => {
    exitDiagnosticZero(err?.message || String(err), 'SessionStart');
  });
}

export default {
  executeSessionLifecycleCli
};
