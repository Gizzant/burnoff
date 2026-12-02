/**
 * @file hooks/hook-io.mjs
 * Zero-dependency stdin/stdout JSON helper, `realpathSync` entrypoint resolver,
 * conservative bounded-read fast-path check, and Claude Code hook exit-code contract.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getWorkspaceStateDir } from '../src/config/paths.mjs';
import { withFileLockSync } from '../src/storage/file-lock.mjs';
import { atomicWriteJsonSync } from '../src/storage/atomic-io.mjs';
import { noteSuppressed } from '../src/storage/diagnostics.mjs';

const BOUNDED_READ_TOOL_RE = /^(?:Read|read_file|view_file)$/i;
const SENSITIVE_SEGMENT_RE =
  /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.git|\.ssh|\.aws|\.gnupg|\.npmrc|\.pypirc|\.netrc|id_rsa(?:\..*)?|id_dsa(?:\..*)?|id_ecdsa(?:\..*)?|id_ed25519(?:\..*)?|oauth_creds\.json|credentials\.json|[^\\/]*(?:secret|credential|token)[^\\/]*|CLAUDE\.md|AGENTS\.md)(?:[\\/]|$)/i;
const BINARY_OR_MULTIMODAL_EXT_RE =
  /\.(?:pem|key|pfx|p12|kdbx|keystore|jks|crt|cer|der|ipynb|pdf|png|jpe?g|gif|webp|bmp|ico|mp4|mov|wav|mp3|zip|tar|gz|7z|sqlite3?|db)$/i;
const TRAVERSAL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

/**
 * Returns true when `importMetaUrl` is the process entrypoint. When the generated npx hook shim
 * (`burnoff-hook-shim.mjs` / `hook-shim.mjs`) dynamically imports a hook, `argv[1]` is the shim, so the
 * shim publishes the exact hook path via `BURNOFF_SHIM_TARGET`; only that one module matches.
 */
export function isCliEntrypoint(importMetaUrl, argv1 = globalThis.process?.argv?.[1]) {
  if (!importMetaUrl) return false;
  const targets = [];
  if (argv1) targets.push(String(argv1));
  const shimTarget = globalThis.process?.env?.BURNOFF_SHIM_TARGET;
  if (shimTarget && argv1 === globalThis.process?.argv?.[1]) {
    targets.push(String(shimTarget));
  }
  if (targets.length === 0) return false;
  try {
    const modulePath = fileURLToPath(importMetaUrl);
    let realModule = null;
    try {
      realModule = fs.realpathSync(modulePath);
    } catch {
      realModule = null; // ignore: unresolvable module path falls back to normalized compare
    }
    for (const rawTarget of targets) {
      const targetPath = path.resolve(rawTarget);
      try {
        if (realModule && realModule === fs.realpathSync(targetPath)) return true;
      } catch {
        if (path.normalize(modulePath) === path.normalize(targetPath)) return true;
      }
    }
    return false;
  } catch (err) {
    noteSuppressed('hook-io:isCliEntrypoint', err);
    return false;
  }
}

/**
 * Case-folds a POSIX-style path key only on Windows (case-insensitive FS); preserves case elsewhere
 * so `Config.js` and `config.js` never collide on Linux/macOS.
 */
export function normalizePlatformPathKey(filePath = '') {
  const posix = String(filePath || '').replace(/\\/g, '/');
  return globalThis.process?.platform === 'win32' ? posix.toLowerCase() : posix;
}

export function readStdinJson(options = {}) {
  if (globalThis.process?.stdin?.isTTY) return {};
  let raw;
  try {
    raw = fs.readFileSync(0, 'utf8').trim();
  } catch {
    return {};
  }
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      if (options?.allowMalformed) return {};
      throw new SyntaxError('Stdin JSON payload must be a JSON object');
    }
    return parsed;
  } catch (err) {
    if (options?.allowMalformed) return {};
    throw err;
  }
}

export function readStdinJsonAsync(timeoutMs = 2000, stdinStream = globalThis.process?.stdin, options = {}) {
  return new Promise((resolve, reject) => {
    if (!stdinStream || stdinStream.isTTY) {
      resolve({});
      return;
    }

    let raw = '';
    let settled = false;

    const cleanupStream = () => {
      clearTimeout(timer);
      try {
        stdinStream.removeListener('data', onData);
        stdinStream.removeListener('end', onEnd);
        stdinStream.removeListener('error', onError);
        if (typeof stdinStream.pause === 'function') stdinStream.pause();
        if (typeof stdinStream.unref === 'function') stdinStream.unref();
      } catch (err) {
        noteSuppressed('hook-io:cleanupStdinStream', err);
      }
    };

    const finishResolve = (parsedValue) => {
      if (settled) return;
      settled = true;
      cleanupStream();
      resolve(parsedValue);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanupStream();
      reject(err);
    };

    const settleFromRaw = () => {
      const trimmed = raw.trim();
      if (!trimmed) {
        finishResolve({});
        return;
      }
      try {
        const obj = JSON.parse(trimmed);
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
          if (options?.allowMalformed) {
            finishResolve({});
            return;
          }
          finishReject(new SyntaxError('Malformed stdin JSON payload: expected JSON object'));
          return;
        }
        finishResolve(obj);
      } catch (err) {
        if (options?.allowMalformed) {
          finishResolve({});
          return;
        }
        finishReject(new SyntaxError(`Malformed stdin JSON payload: ${err?.message || String(err)}`));
      }
    };

    const onData = (chunk) => {
      raw += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    };
    const onEnd = () => settleFromRaw();
    const onError = () => finishResolve({});

    const timer = setTimeout(
      () => {
        settleFromRaw();
      },
      Math.max(10, Number(timeoutMs) || 2000)
    );

    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    try {
      if (typeof stdinStream.setEncoding === 'function') {
        stdinStream.setEncoding('utf8');
      }
      stdinStream.on('data', onData);
      stdinStream.on('end', onEnd);
      stdinStream.on('error', onError);
      if (typeof stdinStream.resume === 'function') {
        stdinStream.resume();
      }
    } catch {
      finishResolve({});
    }
  });
}

export function readStdinFastWithMeta({ maxTimeoutMs = 2000, chunkDeadlineMs = 2000, settleMs = 2 } = {}) {
  if (process.stdin.isTTY || process.stdin.readableEnded) {
    return Promise.resolve({ data: {}, empty: true, timedOut: false, malformed: false });
  }
  return new Promise((resolve) => {
    let raw = '';
    let settled = false;
    let sawChunk = false;
    let settleTimer = null;
    const startedAt = Date.now();
    const hardCapMs = Math.max(maxTimeoutMs, chunkDeadlineMs);

    const finish = (meta) => {
      if (settled) return;
      settled = true;
      clearTimeout(maxTimer);
      if (settleTimer) clearTimeout(settleTimer);
      try {
        process.stdin.pause();
      } catch (err) {
        noteSuppressed('hook-io:pauseFastStdin', err);
      }
      resolve(meta);
    };

    const tryParse = (timedOut = false) => {
      const trimmed = raw.trim();
      if (!trimmed) {
        return { data: {}, empty: true, timedOut, malformed: false };
      }
      try {
        return { data: JSON.parse(trimmed), empty: false, timedOut, malformed: false };
      } catch (err) {
        try {
          process.stderr.write(
            `[Burnoff hook] Malformed stdin JSON; failing open (${err?.message || 'parse error'}).\n`
          );
        } catch (writeErr) {
          noteSuppressed('hook-io:writeMalformedDiagnostic', writeErr);
        }
        return { data: {}, empty: false, timedOut, malformed: true };
      }
    };

    let maxTimer = setTimeout(() => finish(tryParse(true)), maxTimeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      raw += chunk;
      if (!sawChunk && raw.length > 0) {
        sawChunk = true;
        clearTimeout(maxTimer);
        const remaining = Math.max(10, hardCapMs - (Date.now() - startedAt));
        maxTimer = setTimeout(() => finish(tryParse(true)), remaining);
      }
      if (settleTimer) clearTimeout(settleTimer);
      if (raw.trim().endsWith('}')) {
        settleTimer = setTimeout(() => {
          try {
            finish({ data: JSON.parse(raw), empty: false, timedOut: false, malformed: false });
          } catch (chunkErr) {
            noteSuppressed('hook-io:partialStdinChunk', chunkErr, { persist: false });
          }
        }, settleMs);
      }
    });
    process.stdin.on('end', () => finish(tryParse(false)));
    process.stdin.on('error', () => finish({ data: {}, empty: true, timedOut: false, malformed: true }));
  });
}

export function readStdinFast(options = {}) {
  return readStdinFastWithMeta(options).then((meta) => meta.data);
}

export function exitPassThrough(exitFn = globalThis.process?.exit) {
  exitFn?.(0);
}

export function exitDiagnosticZero(reason, hookEventName = 'Hook', ioOverride = {}) {
  const writeStderr =
    ioOverride.stderrWrite || ioOverride.writeStderr || ((s) => globalThis.process?.stderr?.write?.(s));
  const exitFn = ioOverride.exitFn || globalThis.process?.exit;
  const msg = String(reason || 'Unexpected hook diagnostic').trim();
  writeStderr(`[Burnoff ${hookEventName} Diagnostic] ${msg}\n`);
  exitFn?.(0);
}

export function exitHardBlockStderr(reason, hookEventName = 'PreToolUse', ioOverride = {}) {
  const writeStderr =
    ioOverride.stderrWrite || ioOverride.writeStderr || ((s) => globalThis.process?.stderr?.write?.(s));
  const exitFn = ioOverride.exitFn || globalThis.process?.exit;

  if (hookEventName === 'WorktreeCreate' || hookEventName === 'PermissionRequest') {
    exitPassThrough(exitFn);
    return;
  }
  const msg = String(reason || 'Blocked by Burnoff circuit breaker').trim();
  writeStderr(`${msg}\n`);
  exitFn?.(2);
}

export function exitWithStdoutJson(payload, ioOverride = {}) {
  const writeStdout =
    ioOverride.stdoutWrite || ioOverride.writeStdout || ((s) => globalThis.process?.stdout?.write?.(s));
  const exitFn = ioOverride.exitFn || globalThis.process?.exit;
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
  writeStdout(`${serialized}\n`);
  exitFn?.(0);
}

export function exitWithHookSpecificOutput(hookSpecificOutput, ioOverride = {}) {
  exitWithStdoutJson({ hookSpecificOutput }, ioOverride);
}

export function writeHookStdoutJsonAndExit(payload = {}) {
  let line;
  try {
    line = `${JSON.stringify(payload ?? {})}\n`;
  } catch {
    line = '{}\n';
  }
  try {
    fs.writeSync(1, Buffer.from(line, 'utf8'));
  } catch (err) {
    noteSuppressed('hook-io:writeStdoutFd', err);
  }
  process.exit(0);
}

let _cliHookGuardsInstalled = false;

export function installCliHookProcessGuards(getFallbackPayload = () => ({})) {
  if (_cliHookGuardsInstalled) return;
  _cliHookGuardsInstalled = true;

  try {
    process.stdout?.on?.('error', () => {
      // ignore: closed stdout EPIPE
    });
  } catch (err) {
    noteSuppressed('hook-io:stdoutErrorListener', err);
  }

  const formatArg = (a) => {
    if (typeof a === 'string') return a;
    if (a instanceof Error) return a.stack || a.message || String(a);
    try {
      return JSON.stringify(a);
    } catch {
      return String(a);
    }
  };
  const redirectToStderr = (...args) => {
    try {
      process.stderr.write(`${args.map(formatArg).join(' ')}\n`);
    } catch (err) {
      noteSuppressed('hook-io:redirectStderr', err);
    }
  };
  console.log = redirectToStderr;
  console.info = redirectToStderr;
  console.debug = redirectToStderr;

  let failingOpen = false;
  const failOpen = (kind, err) => {
    if (failingOpen) return;
    failingOpen = true;
    try {
      const msg = String(err?.stack || err?.message || err || 'unknown error').slice(0, 400);
      process.stderr.write(`[Burnoff hook] ${kind}; failing open: ${msg}\n`);
    } catch (writeErr) {
      noteSuppressed('hook-io:failOpenStderr', writeErr);
    }
    let fallback;
    try {
      fallback = typeof getFallbackPayload === 'function' ? getFallbackPayload() : {};
    } catch {
      fallback = {};
    }
    writeHookStdoutJsonAndExit(fallback);
  };

  process.on('uncaughtException', (err) => failOpen('uncaughtException', err));
  process.on('unhandledRejection', (err) => failOpen('unhandledRejection', err));
}

export function recordHookTrace(eventName, payload = {}, details = {}) {
  const tracePath = details.tracePath || globalThis.process?.env?.BURNOFF_HOOK_TRACE_PATH || '';
  if (!tracePath) return;
  const entry = {
    ts: Date.now(),
    event: String(eventName || 'Hook'),
    tool: String(payload?.tool_name || payload?.toolName || ''),
    outcome: String(details.outcome || 'pass_through'),
    path: String(details.path || 'core'),
    exitCode: Number.isFinite(Number(details.exitCode)) ? Number(details.exitCode) : 0
  };
  if (details.error) {
    entry.error = String(details.error).replace(/\s+/g, ' ').slice(0, 160);
  }
  const line = `${JSON.stringify(entry)}\n`;
  try {
    fs.appendFileSync(tracePath, line, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      try {
        fs.mkdirSync(path.dirname(tracePath), { recursive: true });
        fs.appendFileSync(tracePath, line, 'utf8');
      } catch (retryErr) {
        noteSuppressed('hook-io:recordHookTraceRetry', retryErr);
      }
    } else {
      noteSuppressed('hook-io:recordHookTrace', err);
    }
  }
}

/** Resolves the inclusive 1-based line range requested by a bounded Read/view_file call. */
function resolveBoundedReadRange(tIn = {}) {
  const hasSliceOffset = tIn.offset !== undefined || tIn.StartLine !== undefined || tIn.start_line !== undefined;
  const hasSliceEnd = tIn.EndLine !== undefined || tIn.end_line !== undefined;
  const hasSliceLimit = tIn.limit !== undefined && tIn.limit !== null;
  const reqStart = Math.max(1, Math.floor(Number(tIn.offset ?? tIn.StartLine ?? tIn.start_line ?? 1)));
  const reqLimit = Number(tIn.limit);
  const reqEnd =
    Number.isFinite(reqLimit) && reqLimit > 0
      ? reqStart + Math.floor(reqLimit) - 1
      : hasSliceEnd
        ? Math.max(reqStart, Math.floor(Number(tIn.EndLine ?? tIn.end_line ?? reqStart)))
        : !hasSliceOffset && !hasSliceLimit
          ? Number.MAX_SAFE_INTEGER
          : reqStart;
  return { reqStart, reqEnd };
}

/**
 * Conservative fast-path check for explicitly bounded workspace source file reads.
 * Returns `false` whenever any active guard, lock, breaker failure state, policy file,
 * or read-interval overlap could require full evaluation.
 * @param {Record<string, any>} [payload]
 * @param {{ cwd?: string, homeDir?: string | null, stateDir?: string | null }} [opts]
 */
export function canFastAllowBoundedRead(payload = {}, { cwd = '', homeDir = null, stateDir = null } = {}) {
  if (!payload || typeof payload !== 'object') return false;
  if (stateDir) return false;
  if (payload.shieldForceActive || payload.shieldConfig || payload.consecutiveFailures) {
    return false;
  }

  const toolName = String(payload.tool_name || payload.toolName || payload.toolCall?.name || '');
  if (!BOUNDED_READ_TOOL_RE.test(toolName)) return false;

  const tIn =
    payload.tool_input || payload.toolInput || payload.args || payload.toolArgs || payload.toolCall?.args || {};
  if (!tIn || typeof tIn !== 'object') return false;

  const hasUpperLimit =
    (tIn.limit !== undefined && tIn.limit !== null) ||
    ((tIn.StartLine !== undefined || tIn.start_line !== undefined) &&
      (tIn.EndLine !== undefined || tIn.end_line !== undefined));
  if (!hasUpperLimit) return false;

  const limitNum = Number(tIn.limit);
  const startNum = Number(tIn.StartLine ?? tIn.start_line);
  const endNum = Number(tIn.EndLine ?? tIn.end_line);
  if (
    (tIn.limit !== undefined &&
      tIn.limit !== null &&
      (!Number.isFinite(limitNum) || limitNum <= 0 || limitNum > 150)) ||
    (Number.isFinite(startNum) && Number.isFinite(endNum) && (endNum < startNum || endNum - startNum + 1 > 150))
  ) {
    return false;
  }

  const rawPath = String(tIn.file_path || tIn.Path || tIn.AbsolutePath || tIn.path || tIn.TargetFile || '').trim();
  if (!rawPath || rawPath.includes('\0') || TRAVERSAL_SEGMENT_RE.test(rawPath)) {
    return false;
  }
  if (SENSITIVE_SEGMENT_RE.test(rawPath) || BINARY_OR_MULTIMODAL_EXT_RE.test(rawPath)) {
    return false;
  }

  const rawCwd =
    cwd ||
    payload.cwd ||
    (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) ||
    payload.workspacePath ||
    process.cwd();
  const baseCwd = path.resolve(String(rawCwd || process.cwd()));

  if (path.isAbsolute(rawPath)) {
    const resolvedTarget = path.resolve(rawPath);
    const rel = path.relative(baseCwd, resolvedTarget);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return false;
    }
    if (SENSITIVE_SEGMENT_RE.test(rel) || BINARY_OR_MULTIMODAL_EXT_RE.test(rel)) {
      return false;
    }
  }

  // Missing, non-file, or symlink-to-sensitive targets must be handled by the core engine.
  try {
    const absExisting = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseCwd, rawPath);
    if (!fs.statSync(absExisting).isFile()) return false;
    const realTarget = fs.realpathSync(absExisting);
    if (SENSITIVE_SEGMENT_RE.test(realTarget) || BINARY_OR_MULTIMODAL_EXT_RE.test(realTarget)) {
      return false;
    }
  } catch (err) {
    noteSuppressed('hook-io:fastReadStatTarget', err);
    return false;
  }

  for (const policyName of ['.burnoff.yaml', '.burnoff.yml', '.burnoff.json']) {
    const policyPath = path.join(baseCwd, policyName);
    if (!fs.existsSync(policyPath)) continue;
    try {
      const policyText = fs.readFileSync(policyPath, 'utf8');
      if (
        /^\s*(?:mode\s*:\s*(?:strict|auto)|readClamp\s*:|secretAllow\s*:|sightseeingClampEnabled\s*:\s*true|budget\s*:)/im.test(
          policyText
        ) ||
        /"budget"\s*:/i.test(policyText)
      ) {
        return false;
      }
    } catch (err) {
      noteSuppressed('hook-io:fastReadPolicy', err);
      return false;
    }
  }

  const wsStateDir = getWorkspaceStateDir(baseCwd, homeDir);
  if (
    fs.existsSync(path.join(baseCwd, '.claude', 'locks', 'active_scopes.json')) ||
    fs.existsSync(path.join(wsStateDir, 'active_scopes.json'))
  ) {
    return false;
  }

  const sessionId = String(payload.session_id || payload.sessionId || payload.conversationId || 'default');
  const safeSid = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'default';
  const breakerCandidates = [
    path.join(baseCwd, '.claude', 'cache', `burnoff_breaker_state_${safeSid}.json`),
    path.join(wsStateDir, `burnoff_breaker_state_${safeSid}.json`)
  ];
  for (const breakerPath of breakerCandidates) {
    if (!fs.existsSync(breakerPath)) continue;
    try {
      const state = JSON.parse(fs.readFileSync(breakerPath, 'utf8'));
      const pendingSubagents =
        state?.pendingSubagents && typeof state.pendingSubagents === 'object'
          ? Object.keys(state.pendingSubagents).length
          : 0;
      if (
        !state ||
        typeof state !== 'object' ||
        Number(state.consecutiveFailures || 0) > 0 ||
        state.tripped === true ||
        pendingSubagents > 0
      ) {
        return false;
      }
    } catch (err) {
      noteSuppressed('hook-io:fastReadBreakerState', err);
      return false;
    }
  }

  const snapCandidates = [
    path.join(baseCwd, '.claude', 'cache', `read_snapshots_${safeSid.slice(0, 64)}.json`),
    path.join(wsStateDir, `read_snapshots_${safeSid.slice(0, 64)}.json`)
  ];
  for (const snapPath of snapCandidates) {
    if (!fs.existsSync(snapPath)) continue;
    try {
      const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
      const absTarget = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseCwd, rawPath);
      const normKey = normalizePlatformPathKey(absTarget);
      const entry = snap?.__readIntervals?.[normKey];
      if (entry && Array.isArray(entry.intervals) && entry.intervals.length > 0) {
        const { reqStart, reqEnd } = resolveBoundedReadRange(tIn);
        const hasOverlap = entry.intervals.some(
          (iv) => Array.isArray(iv) && iv.length >= 2 && reqStart <= iv[1] && reqEnd >= iv[0]
        );
        if (hasOverlap) {
          return false;
        }
      }
    } catch (err) {
      noteSuppressed('hook-io:fastReadSnapshot', err);
      return false;
    }
  }

  return true;
}

function mergeFastIntervals(intervals = []) {
  const sorted = intervals
    .filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) && p[1] >= p[0])
    .map((p) => [Math.max(1, Math.floor(p[0])), Math.floor(p[1])])
    .sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  const merged = [];
  for (const cur of sorted) {
    const last = merged[merged.length - 1];
    if (last && cur[0] <= last[1] + 1) last[1] = Math.max(last[1], cur[1]);
    else merged.push([cur[0], cur[1]]);
  }
  return merged;
}

/**
 * Persists a minimal bounded-read snapshot under `.claude/cache/` so tier-1 fast-allowed
 * edits satisfy the DET-07/DET-08 read-before-edit checks. Best-effort: never throws.
 * @param {Record<string, any>} [payload]
 * @param {{ cwd?: string, homeDir?: string | null, client?: string, stateDir?: string | null }} [opts]
 */
export function recordFastBoundedReadSnapshot(
  payload = {},
  { cwd = '', homeDir = null, client = 'claude-code', stateDir = null } = {}
) {
  try {
    const tIn =
      payload.tool_input || payload.toolInput || payload.args || payload.toolArgs || payload.toolCall?.args || {};
    const rawPath = String(tIn.file_path || tIn.Path || tIn.AbsolutePath || tIn.path || tIn.TargetFile || '').trim();
    if (!rawPath) return false;
    const rawCwd =
      cwd ||
      payload.cwd ||
      (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) ||
      payload.workspacePath ||
      process.cwd();
    const baseCwd = path.resolve(String(rawCwd || process.cwd()));
    const absTarget = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseCwd, rawPath);
    const st = fs.statSync(absTarget);
    if (!st.isFile()) return false;
    const { reqStart, reqEnd } = resolveBoundedReadRange(tIn);
    if (!(reqEnd >= reqStart) || reqEnd === Number.MAX_SAFE_INTEGER) return false;

    const sessionId = String(payload.session_id || payload.sessionId || payload.conversationId || 'default');
    const safeSid = (sessionId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'default').slice(0, 64);
    const snapPath = stateDir
      ? path.join(path.resolve(String(stateDir)), 'read-snaps', `read_snapshots_${safeSid}.json`)
      : client === 'antigravity'
        ? path.join(getWorkspaceStateDir(baseCwd, homeDir), `read_snapshots_${safeSid}.json`)
        : path.join(baseCwd, '.claude', 'cache', `read_snapshots_${safeSid}.json`);
    const normKey = normalizePlatformPathKey(absTarget);

    withFileLockSync(snapPath, () => {
      /** @type {Record<string, any>} */
      let store = {};
      try {
        const parsed = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) store = parsed;
      } catch {
        store = {}; // ignore: missing or corrupt snapshot store resets cleanly
      }
      if (!store.__readIntervals || typeof store.__readIntervals !== 'object') store.__readIntervals = {};
      const prev = store.__readIntervals[normKey];
      const sameStat = prev && Number(prev.mtimeMs) === Number(st.mtimeMs) && Number(prev.size) === Number(st.size);
      const existing = sameStat && Array.isArray(prev.intervals) ? prev.intervals : [];
      store.__readIntervals[normKey] = {
        mtimeMs: Number(st.mtimeMs),
        size: Number(st.size),
        recordedAt: Date.now(),
        intervals: mergeFastIntervals([...existing, [reqStart, reqEnd]])
      };
      const keys = Object.keys(store.__readIntervals);
      if (keys.length > 200) {
        keys
          .sort(
            (a, b) =>
              Number(store.__readIntervals[a]?.recordedAt || 0) - Number(store.__readIntervals[b]?.recordedAt || 0)
          )
          .slice(0, keys.length - 200)
          .forEach((k) => delete store.__readIntervals[k]);
      }
      fs.mkdirSync(path.dirname(snapPath), { recursive: true });
      atomicWriteJsonSync(snapPath, store, { skipFsync: true });
    });
    return true;
  } catch (err) {
    noteSuppressed('hook-io:recordFastSnapshot', err);
    return false;
  }
}

const READ_ONLY_FAST_ALLOW_TOOL_RE = /^(?:Grep|Glob|WebFetch)$/i;
const READ_ONLY_TOOL_ALIASES = Object.freeze({
  grep_search: 'Grep',
  find_by_name: 'Glob',
  list_dir: 'Glob',
  read_url_content: 'WebFetch'
});
const READ_ONLY_SENSITIVE_TARGET_RE =
  /(?:\.env(?:\b|\.(?!example\b|sample\b|template\b|dist\b))|\.en(?:[?*[\]]|[a-z]*[?*])|id_rsa|id_ed25519|id_ecdsa|id_dsa|\.pem\b|\.key\b|credentials|\.aws|\.ssh|\.npmrc|\.pypirc|\.netrc|secret|private|\.claude[\\/]projects)/i;
const READ_ONLY_TARGET_FIELDS = [
  'file_path',
  'path',
  'glob',
  'pattern',
  'SearchPath',
  'SearchDirectory',
  'DirectoryPath',
  'Query',
  'Pattern',
  'target_directory',
  'directory'
];

function resolveFastToolName(event = {}) {
  const raw = String(event?.tool_name || event?.toolName || event?.toolCall?.name || '').trim();
  if (!raw) return '';
  return READ_ONLY_TOOL_ALIASES[raw.toLowerCase()] || raw;
}

function resolveFastToolInput(event = {}) {
  if (event?.tool_input && typeof event.tool_input === 'object') return event.tool_input;
  if (event?.toolInput && typeof event.toolInput === 'object') return event.toolInput;
  if (event?.toolCall?.args && typeof event.toolCall.args === 'object') return event.toolCall.args;
  if (event?.args && typeof event.args === 'object') return event.args;
  return {};
}

/** @param {Record<string, any>} [budget] */
export function hasInlineBudgetOpt(budget = {}) {
  if (!budget || typeof budget !== 'object') return false;
  return [
    budget.maxSessionUsd,
    budget.maxSessionTokens,
    budget.maxDailyUsd ?? budget.perUserDailyUsd,
    budget.maxDailyTokens ?? budget.perUserDailyTokens
  ].some((v) => Number.isFinite(Number(v)) && Number(v) > 0);
}

function shouldInspectReadOnlyTools(event = {}, options = {}) {
  if (options?.inspectReadOnlyTools === true) return true;
  if (options?.policy?.guards?.inspectReadOnlyTools === true) return true;
  if (hasInlineBudgetOpt(options?.budget) || hasInlineBudgetOpt(options?.policy?.budget)) return true;
  if (globalThis.process?.env?.BURNOFF_INSPECT_READONLY_TOOLS === '1') return true;

  const firstWs =
    Array.isArray(event?.workspacePaths) && event.workspacePaths[0] ? String(event.workspacePaths[0]) : '';
  const rawCwd = String(event?.cwd || options?.cwd || event?.toolCall?.args?.Cwd || firstWs || '').trim();
  if (!rawCwd) return false;

  for (const name of ['.burnoff.yaml', '.burnoff.yml', '.burnoff.json']) {
    const candidate = path.join(rawCwd, name);
    try {
      if (!fs.existsSync(candidate)) continue;
      const content = fs.readFileSync(candidate, 'utf8');
      if (/^\s*(?:inspectReadOnlyTools\s*:\s*true\b|budget\s*:)/m.test(content) || /"budget"\s*:/i.test(content)) {
        return true;
      }
      return false;
    } catch (err) {
      noteSuppressed('hook-io:shouldInspectReadOnlyPolicy', err);
    }
  }
  return false;
}

export function hasSensitiveReadOnlyTarget(toolName = '', toolInput = {}) {
  if (!/^(?:Grep|Glob)$/i.test(String(toolName || ''))) return false;
  if (!toolInput || typeof toolInput !== 'object') return false;
  for (const field of READ_ONLY_TARGET_FIELDS) {
    const val = toolInput[field];
    if (typeof val === 'string' && val.trim() && READ_ONLY_SENSITIVE_TARGET_RE.test(val)) {
      return true;
    }
  }
  return false;
}

export function tryTier1PreToolFastPath(event = {}, options = {}) {
  if (options?.noFastPath === true || options?.disableFastPath === true || options?.stateDir) {
    return null;
  }
  const toolName = resolveFastToolName(event);
  if (!READ_ONLY_FAST_ALLOW_TOOL_RE.test(toolName)) {
    return null;
  }
  if (shouldInspectReadOnlyTools(event, options)) {
    return null;
  }
  const toolInput = resolveFastToolInput(event);
  if (hasSensitiveReadOnlyTarget(toolName, toolInput)) {
    return null;
  }

  // Track Grep/Glob discovery calls toward DET-15 exploration budget only when
  // an explicit session ID and cwd are present and persistence is enabled.
  if (/^(?:Grep|Glob)$/i.test(toolName) && options?.persistState !== false) {
    const rawSid = String(event?.session_id || event?.sessionId || event?.conversationId || '').trim();
    const firstWs =
      Array.isArray(event?.workspacePaths) && event.workspacePaths[0] ? String(event.workspacePaths[0]) : '';
    const rawCwd = String(event?.cwd || options?.cwd || event?.toolCall?.args?.Cwd || firstWs || '').trim();
    if (rawSid && rawCwd) {
      const budgetThreshold = Math.max(
        1,
        Number(options?.explorationBudgetCalls ?? options?.policy?.guards?.explorationBudgetCalls ?? 10)
      );
      const safeSid = rawSid.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'default';
      const baseCwd = path.resolve(rawCwd);
      const isAgClient = Boolean(
        event?.conversationId ||
        Array.isArray(event?.workspacePaths) ||
        options?.client === 'antigravity' ||
        globalThis.process?.env?.BURNOFF_CLIENT === 'antigravity'
      );
      const breakerPath = options?.breakerStatePath
        ? path.resolve(String(options.breakerStatePath))
        : isAgClient
          ? path.join(getWorkspaceStateDir(baseCwd, options?.homeDir), `burnoff_breaker_state_${safeSid}.json`)
          : path.join(baseCwd, '.claude', 'cache', `burnoff_breaker_state_${safeSid}.json`);
      let fallThroughToEngine = false;
      try {
        // Serialize the read-modify-write so parallel Grep/Glob hooks never lose increments.
        withFileLockSync(breakerPath, () => {
          let cur = {};
          if (fs.existsSync(breakerPath)) {
            const parsed = JSON.parse(fs.readFileSync(breakerPath, 'utf8'));
            if (parsed && typeof parsed === 'object') cur = parsed;
          }
          const prevSince = Math.max(0, Number(cur.discoveryCallsSinceLastMutation || 0));
          if (prevSince + 1 >= budgetThreshold) {
            fallThroughToEngine = true; // DET-15 budget enforcement belongs to the core engine
            return;
          }
          const prevTotal = Math.max(0, Number(cur.discoveryCallsTotal || 0));
          const nextSnap = {
            ...cur,
            schemaVersion: cur.schemaVersion || '1.0.0',
            sessionId: rawSid,
            discoveryCallsTotal: prevTotal + 1,
            discoveryCallsSinceLastMutation: prevSince + 1,
            updatedAt: Date.now()
          };
          fs.mkdirSync(path.dirname(breakerPath), { recursive: true });
          atomicWriteJsonSync(breakerPath, nextSnap, { skipFsync: true });
        });
      } catch (err) {
        noteSuppressed('hook-io:tier1DiscoveryIncrement', err);
      }
      if (fallThroughToEngine) return null;
    }
  }

  const tier1Active = Boolean(
    options?.tier1Active || event?.tier1Active || globalThis.process?.env?.BURNOFF_TIER1_ACTIVE === '1'
  );
  return {
    exitCode: 0,
    stdout: '',
    stderr: '',
    fastPath: tier1Active ? 'tier1_active' : 'readonly_fast_allow',
    verdict: {
      triggered: false,
      decision: 'allow',
      reason: tier1Active
        ? 'Handled via Tier-1 fast path'
        : 'Read-only tool fast-allowed by PreToolUse Tier-1 fast path'
    }
  };
}

function extractFastPostToolText(event = {}) {
  const resp = event.tool_response ?? event.tool_output ?? event.toolOutput ?? event.output;
  if (typeof resp === 'string') return resp;
  if (resp && typeof resp === 'object') {
    const parts = [resp.stdout, resp.stderr, resp.output, resp.content, resp.error].filter(
      (x) => typeof x === 'string' && x.length > 0
    );
    if (parts.length > 0) return parts.join('\n');
    return '';
  }
  return resp !== undefined && resp !== null ? String(resp) : '';
}

function didFastToolExecutionFail(event = {}) {
  if (
    event.is_error === true ||
    event.isError === true ||
    event.succeeded === false ||
    Boolean(event.tool_error || event.error) ||
    (typeof event.exit_code === 'number' && event.exit_code !== 0) ||
    (typeof event.exitCode === 'number' && event.exitCode !== 0)
  ) {
    return true;
  }
  const resp = event.tool_response;
  if (resp && typeof resp === 'object') {
    if (
      resp.is_error === true ||
      resp.isError === true ||
      resp.succeeded === false ||
      resp.status === 'error' ||
      resp.status === 'failed' ||
      Boolean(resp.error) ||
      (typeof resp.exit_code === 'number' && resp.exit_code !== 0) ||
      (typeof resp.exitCode === 'number' && resp.exitCode !== 0) ||
      (typeof resp.returncode === 'number' && resp.returncode !== 0)
    ) {
      return true;
    }
  }
  return false;
}

export function tryTier1PostToolFastPath(event = {}, options = {}) {
  const toolName = String(event?.tool_name || event?.toolName || 'Bash');
  const tier1Active = Boolean(
    options?.tier1Active || event?.tier1Active || globalThis.process?.env?.BURNOFF_TIER1_ACTIVE === '1'
  );
  const fastText = tier1Active && /^(?:Grep|Glob)$/i.test(toolName) ? extractFastPostToolText(event) : '';
  if (
    tier1Active &&
    /^(?:Grep|Glob)$/i.test(toolName) &&
    fastText.length < 16_000 &&
    !didFastToolExecutionFail(event) &&
    !/\bcch=(?!0+\b)[0-9a-f]{5,16}\b/i.test(fastText)
  ) {
    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
      fastPath: 'tier1_active',
      sanitized: { modified: false, offloaded: false, savedTokens: 0 }
    };
  }
  return null;
}

export default {
  isCliEntrypoint,
  readStdinJson,
  readStdinJsonAsync,
  readStdinFastWithMeta,
  readStdinFast,
  exitPassThrough,
  exitDiagnosticZero,
  exitHardBlockStderr,
  exitWithStdoutJson,
  exitWithHookSpecificOutput,
  writeHookStdoutJsonAndExit,
  installCliHookProcessGuards,
  recordHookTrace,
  canFastAllowBoundedRead,
  shouldInspectReadOnlyTools,
  hasSensitiveReadOnlyTarget,
  tryTier1PreToolFastPath,
  tryTier1PostToolFastPath
};
