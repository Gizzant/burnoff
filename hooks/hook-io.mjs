/**
 * @file hooks/hook-io.mjs
 * Zero-dependency stdin/stdout JSON helper, `realpathSync` entrypoint resolver,
 * conservative bounded-read fast-path check, and Claude Code hook exit-code contract.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getWorkspaceStateDir, normalizePlatformPathKey } from '../src/config/paths.mjs';
import {
  resolveFastToolInput,
  hasInlineBudgetOpt,
  shouldInspectReadOnlyTools,
  hasSensitiveReadOnlyTarget,
  tryTier1PreToolFastPath,
  tryTier1PostToolFastPath
} from '../src/guards/tier1-fast-path.mjs';
import { withFileLockSync } from '../src/storage/file-lock.mjs';
import { atomicWriteJsonSync } from '../src/storage/atomic-io.mjs';
import { noteSuppressed } from '../src/storage/diagnostics.mjs';

export {
  normalizePlatformPathKey,
  hasInlineBudgetOpt,
  shouldInspectReadOnlyTools,
  hasSensitiveReadOnlyTarget,
  tryTier1PreToolFastPath,
  tryTier1PostToolFastPath
};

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

function hasValidFastReadLimits(tIn) {
  const hasLimit = tIn.limit !== undefined && tIn.limit !== null;
  const hasLineRange =
    (tIn.StartLine !== undefined || tIn.start_line !== undefined) &&
    (tIn.EndLine !== undefined || tIn.end_line !== undefined);
  if (!hasLimit && !hasLineRange) return false;
  if (hasLimit) {
    const limitNum = Number(tIn.limit);
    if (!Number.isFinite(limitNum) || limitNum <= 0 || limitNum > 150) return false;
  }
  if (hasLineRange) {
    const startNum = Number(tIn.StartLine ?? tIn.start_line);
    const endNum = Number(tIn.EndLine ?? tIn.end_line);
    if (Number.isFinite(startNum) && Number.isFinite(endNum) && (endNum < startNum || endNum - startNum + 1 > 150)) {
      return false;
    }
  }
  return true;
}

function isSensitiveOrBinaryPath(p) {
  return SENSITIVE_SEGMENT_RE.test(p) || BINARY_OR_MULTIMODAL_EXT_RE.test(p);
}

function resolveSafeFastReadTarget(tIn, baseCwd) {
  const rawPath = String(tIn.file_path || tIn.Path || tIn.AbsolutePath || tIn.path || tIn.TargetFile || '').trim();
  if (!rawPath || rawPath.includes('\0') || TRAVERSAL_SEGMENT_RE.test(rawPath) || isSensitiveOrBinaryPath(rawPath)) {
    return null;
  }
  const absTarget = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseCwd, rawPath);
  if (path.isAbsolute(rawPath)) {
    const rel = path.relative(baseCwd, absTarget);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || isSensitiveOrBinaryPath(rel)) {
      return null;
    }
  }
  // Missing, non-file, or symlink-to-sensitive targets must be handled by the core engine.
  try {
    if (!fs.statSync(absTarget).isFile()) return null;
    if (isSensitiveOrBinaryPath(fs.realpathSync(absTarget))) return null;
  } catch (err) {
    noteSuppressed('hook-io:fastReadStatTarget', err);
    return null;
  }
  return absTarget;
}

function hasBlockingFastReadPolicy(baseCwd) {
  const policyRe =
    /^\s*(?:mode\s*:\s*(?:strict|auto)|readClamp\s*:|secretAllow\s*:|sightseeingClampEnabled\s*:\s*true|budget\s*:)/im;
  for (const policyName of ['.burnoff.yaml', '.burnoff.yml', '.burnoff.json']) {
    const policyPath = path.join(baseCwd, policyName);
    if (!fs.existsSync(policyPath)) continue;
    try {
      const policyText = fs.readFileSync(policyPath, 'utf8');
      if (policyRe.test(policyText) || /"budget"\s*:/i.test(policyText)) return true;
    } catch (err) {
      noteSuppressed('hook-io:fastReadPolicy', err);
      return true;
    }
  }
  return false;
}

function hasBlockingFastReadBreaker(baseCwd, wsStateDir, safeSid) {
  if (
    fs.existsSync(path.join(baseCwd, '.claude', 'locks', 'active_scopes.json')) ||
    fs.existsSync(path.join(wsStateDir, 'active_scopes.json'))
  ) {
    return true;
  }
  const breakerCandidates = [
    path.join(baseCwd, '.claude', 'cache', `burnoff_breaker_state_${safeSid}.json`),
    path.join(wsStateDir, `burnoff_breaker_state_${safeSid}.json`)
  ];
  for (const breakerPath of breakerCandidates) {
    if (!fs.existsSync(breakerPath)) continue;
    try {
      const state = JSON.parse(fs.readFileSync(breakerPath, 'utf8'));
      const pendingCount =
        state?.pendingSubagents && typeof state.pendingSubagents === 'object'
          ? Object.keys(state.pendingSubagents).length
          : 0;
      if (
        !state ||
        typeof state !== 'object' ||
        Number(state.consecutiveFailures || 0) > 0 ||
        state.tripped === true ||
        pendingCount > 0
      ) {
        return true;
      }
    } catch (err) {
      noteSuppressed('hook-io:fastReadBreakerState', err);
      return true;
    }
  }
  return false;
}

function hasOverlappingFastReadSnapshot(baseCwd, wsStateDir, safeSid, absTarget, tIn) {
  const normKey = normalizePlatformPathKey(absTarget);
  const { reqStart, reqEnd } = resolveBoundedReadRange(tIn);
  const snapName = `read_snapshots_${safeSid.slice(0, 64)}.json`;
  for (const snapPath of [path.join(baseCwd, '.claude', 'cache', snapName), path.join(wsStateDir, snapName)]) {
    if (!fs.existsSync(snapPath)) continue;
    try {
      const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
      const intervals = snap?.__readIntervals?.[normKey]?.intervals;
      if (
        Array.isArray(intervals) &&
        intervals.some((iv) => Array.isArray(iv) && iv.length >= 2 && reqStart <= iv[1] && reqEnd >= iv[0])
      ) {
        return true;
      }
    } catch (err) {
      noteSuppressed('hook-io:fastReadSnapshot', err);
      return true;
    }
  }
  return false;
}

function resolveFastReadSessionContext(payload = {}, cwd = '') {
  const ws = Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : '';
  const baseCwd = path.resolve(String(cwd || payload.cwd || ws || payload.workspacePath || process.cwd()));
  const rawSid = String(payload.session_id || payload.sessionId || payload.conversationId || 'default');
  const safeSid = rawSid.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'default';
  return { baseCwd, safeSid };
}

/**
 * Conservative fast-path check for explicitly bounded workspace source file reads.
 * Returns `false` whenever any active guard, lock, breaker failure state, policy file,
 * or read-interval overlap could require full evaluation.
 * @param {Record<string, any>} [payload]
 * @param {{ cwd?: string, homeDir?: string | null, stateDir?: string | null }} [opts]
 */
export function canFastAllowBoundedRead(payload = {}, { cwd = '', homeDir = null, stateDir = null } = {}) {
  if (!payload || typeof payload !== 'object' || stateDir) return false;
  if (payload.shieldForceActive || payload.shieldConfig || payload.consecutiveFailures) return false;
  const toolName = String(payload.tool_name || payload.toolName || payload.toolCall?.name || '');
  if (!BOUNDED_READ_TOOL_RE.test(toolName)) return false;

  const tIn = resolveFastToolInput(payload);
  if (!hasValidFastReadLimits(tIn)) return false;

  const { baseCwd, safeSid } = resolveFastReadSessionContext(payload, cwd);
  const absTarget = resolveSafeFastReadTarget(tIn, baseCwd);
  if (!absTarget || hasBlockingFastReadPolicy(baseCwd)) return false;

  const wsStateDir = getWorkspaceStateDir(baseCwd, homeDir);
  if (hasBlockingFastReadBreaker(baseCwd, wsStateDir, safeSid)) return false;
  return !hasOverlappingFastReadSnapshot(baseCwd, wsStateDir, safeSid, absTarget, tIn);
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
      fs.mkdirSync(path.dirname(snapPath), { recursive: true, mode: 0o700 });
      atomicWriteJsonSync(snapPath, store, { skipFsync: true, mode: 0o600, dirMode: 0o700 });
    });
    return true;
  } catch (err) {
    noteSuppressed('hook-io:recordFastSnapshot', err);
    return false;
  }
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
