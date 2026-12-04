import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { recordLockTimeout, sleepSync } from './atomic-io.mjs';
import { noteSuppressed } from './diagnostics.mjs';

/**
 * Global Lock Acquisition Order (Deadlock Prevention):
 *   1. breaker_state_<sid>.json
 *   2. read_snapshots_<sid>.json
 *   3. <sid>.sidecar.json
 *   4. ledger.jsonl.dedupe.json
 *   5. ledger.jsonl
 * Never acquire an outer lock while holding a higher-indexed lock.
 */
export const LOCK_ORDER_DOC = Object.freeze(['breaker_state', 'read_snapshots', 'sidecar', 'ledger_dedupe', 'ledger']);

const DEFAULT_MAX_WAIT_MS = 2500;
const DEFAULT_STALE_MS = 5000;
const MIN_STALE_MS = 5000;
const HARD_STALE_MS = 60_000;
// A holder whose PID is gone is only reaped once the lock is older than this grace window. Without it a
// waiter can read a live holder's lock, lose the race to the holder's release+exit, see a dead PID, and
// then reap the NEXT holder's fresh lock (two writers in the critical section => lost updates).
const PID_DEAD_GRACE_MS = 1000;

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM') return true;
    return false;
  }
}

function inspectLockFile(lockPath, staleMs, fsMod, hardStaleMs = HARD_STALE_MS) {
  let st;
  try {
    st = fsMod.statSync(lockPath);
  } catch {
    return { stale: false, pid: null, nonce: null, ageMs: 0, mtimeMs: null, ino: null };
  }
  const statMtimeMs = Number.isFinite(Number(st.mtimeMs)) ? Number(st.mtimeMs) : null;
  const statIno = Number(st.ino) > 0 ? Number(st.ino) : null;
  try {
    const raw = fsMod.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    const createdAtMs = Number(parsed?.createdAtMs ?? parsed?.createdAt ?? 0);
    const pid = Number(parsed?.pid || 0);
    const ageMs = createdAtMs > 0 ? Date.now() - createdAtMs : Infinity;
    if (Number.isInteger(pid) && pid > 0) {
      const staleByPid = ageMs > PID_DEAD_GRACE_MS && !isPidAlive(pid);
      const staleByHardCeiling = ageMs > hardStaleMs;
      return {
        stale: staleByPid || staleByHardCeiling,
        pid,
        nonce: parsed?.nonce || null,
        ageMs,
        mtimeMs: statMtimeMs,
        ino: statIno
      };
    }
    return {
      stale: ageMs > staleMs,
      pid: null,
      nonce: parsed?.nonce || null,
      ageMs,
      mtimeMs: statMtimeMs,
      ino: statIno
    };
  } catch {
    const ageMs = statMtimeMs !== null ? Date.now() - statMtimeMs : 0;
    return { stale: ageMs > staleMs, pid: null, nonce: null, ageMs, mtimeMs: statMtimeMs, ino: statIno };
  }
}

function tryReapStaleLock(lockPath, fsMod, expected = null, staleMs = DEFAULT_STALE_MS) {
  const expectedObj =
    expected && typeof expected === 'object'
      ? expected
      : { nonce: typeof expected === 'string' ? expected : null, mtimeMs: null, ino: null };
  if (expectedObj.nonce) {
    try {
      const current = JSON.parse(fsMod.readFileSync(lockPath, 'utf8'));
      if (current?.nonce !== expectedObj.nonce) return false; // lock changed hands since inspection
    } catch (err) {
      noteSuppressed('file-lock:verifyReapNonce', err);
      return false;
    }
  } else {
    // Nonce-less or corrupt/empty lock: verify it is still nonce-less, still stale, and unchanged in place.
    try {
      const st = fsMod.statSync(lockPath);
      const curRaw = fsMod.readFileSync(lockPath, 'utf8');
      try {
        const curParsed = JSON.parse(curRaw);
        if (curParsed && typeof curParsed === 'object' && curParsed.nonce) {
          return false; // live holder wrote/replaced the lock with a valid nonce
        }
      } catch (parseErr) {
        noteSuppressed('file-lock:verifyReapParseNoNonce', parseErr);
      }
      const curMtimeMs = Number(st.mtimeMs || 0);
      if (Date.now() - curMtimeMs <= staleMs) return false;
      if (expectedObj.mtimeMs != null && curMtimeMs !== expectedObj.mtimeMs) return false;
      const curIno = Number(st.ino || 0);
      if (Number(expectedObj.ino) > 0 && curIno > 0 && curIno !== Number(expectedObj.ino)) return false;
    } catch (err) {
      noteSuppressed('file-lock:verifyReapNoNonce', err);
      return false;
    }
  }
  const reapPath = `${lockPath}.reap.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  try {
    fsMod.renameSync(lockPath, reapPath);
    try {
      fsMod.unlinkSync(reapPath);
    } catch (unlinkErr) {
      noteSuppressed('file-lock:unlinkReapTemp', unlinkErr);
    }
    return true;
  } catch (err) {
    noteSuppressed('file-lock:renameReapLock', err);
    return false;
  }
}

/** @param {any} err */
function isWindowsRetryableLockErr(err) {
  return process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES');
}

/** @param {any} fsMod @param {string} lockPath @param {string} payload */
function tryCreateExclusiveLockFile(fsMod, lockPath, payload) {
  let fd = null;
  try {
    fd = fsMod.openSync(lockPath, 'wx', 0o600);
    fsMod.writeSync(fd, payload, 0, 'utf8');
    fsMod.closeSync(fd);
    return null;
  } catch (err) {
    if (fd !== null) {
      try {
        fsMod.closeSync(fd);
      } catch (closeErr) {
        noteSuppressed('file-lock:closeAbortedFd', closeErr);
      }
    }
    return err;
  }
}

/** @param {string} lockPath @param {string} payload @param {any} opts */
function acquireExclusiveLockLoop(
  lockPath,
  payload,
  { fsMod, deadline, staleMs, hardStaleMs, onTimeout, fallbackValue, fn }
) {
  let attempt = 0;
  while (Date.now() <= deadline) {
    const err = tryCreateExclusiveLockFile(fsMod, lockPath, payload);
    if (!err) return { acquired: true, hasEarlyReturn: false, earlyReturn: null };

    const isContentionErr = err?.code === 'EEXIST' || isWindowsRetryableLockErr(err);
    if (!isContentionErr) {
      if (onTimeout === 'throw') throw err;
      return {
        acquired: false,
        hasEarlyReturn: true,
        earlyReturn: onTimeout === 'fail-open' ? fn() : fallbackValue !== undefined ? fallbackValue : null
      };
    }

    const info = inspectLockFile(lockPath, staleMs, fsMod, hardStaleMs);
    if (
      info.stale &&
      tryReapStaleLock(lockPath, fsMod, { nonce: info.nonce, mtimeMs: info.mtimeMs, ino: info.ino }, staleMs)
    ) {
      continue;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const baseDelay = Math.min(50, 2 * 2 ** Math.min(attempt, 6));
    sleepSync(Math.min(remaining, baseDelay + Math.floor(Math.random() * 6)));
    attempt += 1;
  }
  return { acquired: false, hasEarlyReturn: false, earlyReturn: null };
}

/** @param {string} lockPath @param {string} nonce @param {any} fsMod @param {number} hardStaleMs */
function createLockRefresher(lockPath, nonce, fsMod, hardStaleMs) {
  let lastRefreshMs = Date.now();
  return (force = false) => {
    const now = Date.now();
    if (!force && now - lastRefreshMs < hardStaleMs / 3) return false;
    try {
      const current = JSON.parse(fsMod.readFileSync(lockPath, 'utf8'));
      if (current?.nonce !== nonce) return false;
      const nextPayload = JSON.stringify({ pid: process.pid, createdAtMs: now, nonce });
      const tmpRefresh = `${lockPath}.ref.${process.pid}.${now}.${Math.random().toString(36).slice(2, 6)}`;
      const rfd = fsMod.openSync(tmpRefresh, 'w', 0o600);
      try {
        fsMod.writeSync(rfd, nextPayload, 0, 'utf8');
      } finally {
        fsMod.closeSync(rfd);
      }
      fsMod.renameSync(tmpRefresh, lockPath);
      lastRefreshMs = now;
      return true;
    } catch (err) {
      noteSuppressed('file-lock:refreshLock', err);
      return false;
    }
  };
}

/** @param {string} lockPath @param {any} fsMod */
function readLockFileWithRetry(lockPath, fsMod) {
  for (let rAttempt = 0; rAttempt < 8; rAttempt += 1) {
    try {
      return fsMod.readFileSync(lockPath, 'utf8');
    } catch (readErr) {
      if (rAttempt < 7 && isWindowsRetryableLockErr(readErr)) {
        sleepSync(5);
        continue;
      }
      break;
    }
  }
  return null;
}

/** @param {string} lockPath @param {string} nonce @param {any} fsMod */
function releaseExclusiveLock(lockPath, nonce, fsMod) {
  try {
    const currentRaw = readLockFileWithRetry(lockPath, fsMod);
    const current = currentRaw ? JSON.parse(currentRaw) : null;
    if (current?.nonce !== nonce) return;

    const relPath = `${lockPath}.rel.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
    let released = false;
    for (let rAttempt = 0; rAttempt < 10; rAttempt += 1) {
      try {
        fsMod.renameSync(lockPath, relPath);
        released = true;
        try {
          fsMod.unlinkSync(relPath);
        } catch (unlinkErr) {
          noteSuppressed('file-lock:unlinkReleaseTombstone', unlinkErr);
        }
        break;
      } catch (relErr) {
        if (relErr?.code === 'ENOENT') {
          released = true;
          break;
        }
        if (rAttempt < 9 && isWindowsRetryableLockErr(relErr)) {
          sleepSync(5);
          continue;
        }
        break;
      }
    }
    if (!released) {
      for (let uAttempt = 0; uAttempt < 8; uAttempt += 1) {
        try {
          fsMod.unlinkSync(lockPath);
          break;
        } catch (unlinkErr) {
          if (uAttempt < 7 && isWindowsRetryableLockErr(unlinkErr)) {
            sleepSync(5);
            continue;
          }
          break;
        }
      }
    }
  } catch (err) {
    noteSuppressed('file-lock:releaseCleanup', err);
  }
}

/**
 * Executes `fn()` while holding an exclusive `O_EXCL` advisory lockfile at `${targetPath}.lock`.
 * Reaps stale locks via atomic rename+unlink (TOCTOU-safe) and backs off exponentially with jitter.
 */
export function withFileLockSync(targetPath, fn, options = {}) {
  if (typeof fn !== 'function') throw new TypeError('withFileLockSync requires a callback function');
  if (!targetPath || typeof targetPath !== 'string') return fn();

  const fsMod = options.fsModule || fs;
  const maxWaitMs = Math.max(50, Number(options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS));
  const rawStaleMs = Number(options.staleMs ?? options.staleLockAgeMs ?? DEFAULT_STALE_MS);
  const staleMs = Math.max(MIN_STALE_MS, Number.isFinite(rawStaleMs) ? rawStaleMs : DEFAULT_STALE_MS);
  const rawHardStaleMs = Number(options.hardStaleMs ?? HARD_STALE_MS);
  const hardStaleMs = Math.max(
    staleMs,
    Number.isFinite(rawHardStaleMs) && rawHardStaleMs > 0 ? rawHardStaleMs : HARD_STALE_MS
  );
  const onTimeout = options.onTimeout === 'throw' || options.onTimeout === 'fail-open' ? options.onTimeout : 'skip';

  const lockPath = `${path.resolve(targetPath)}.lock`;
  try {
    fsMod.mkdirSync(path.dirname(lockPath), { recursive: true });
  } catch (err) {
    noteSuppressed('file-lock:mkdirParent', err);
  }

  const nonce = crypto.randomBytes(8).toString('hex');
  const payload = JSON.stringify({ pid: process.pid, createdAtMs: Date.now(), nonce });
  const loopRes = acquireExclusiveLockLoop(lockPath, payload, {
    fsMod,
    deadline: Date.now() + maxWaitMs,
    staleMs,
    hardStaleMs,
    onTimeout,
    fallbackValue: options.fallbackValue,
    fn
  });
  if (loopRes.hasEarlyReturn) return loopRes.earlyReturn;
  if (!loopRes.acquired) {
    recordLockTimeout({ targetPath: lockPath, mode: onTimeout });
    if (onTimeout === 'throw') throw new Error(`Timed out waiting for file lock: ${lockPath} (${maxWaitMs}ms)`);
    if (onTimeout === 'fail-open') return fn();
    return options.fallbackValue !== undefined ? options.fallbackValue : null;
  }

  const refreshLock = createLockRefresher(lockPath, nonce, fsMod, hardStaleMs);
  try {
    return fn({ refreshLock });
  } finally {
    releaseExclusiveLock(lockPath, nonce, fsMod);
  }
}

function getLockOrderRank(resolvedPath) {
  const base = path.basename(String(resolvedPath || '')).toLowerCase();
  if (base.includes('breaker_state')) return 0;
  if (base.includes('read_snapshots')) return 1;
  if (base.endsWith('.sidecar.json')) return 2;
  if (base.endsWith('.dedupe.json')) return 3;
  if (base.includes('ledger.jsonl')) return 4;
  return 5;
}

/**
 * Acquires locks sequentially in canonical sorted order so nested multi-file locks cannot deadlock.
 */
export function withOrderedFileLocksSync(targetPaths, fn, options = {}) {
  if (typeof fn !== 'function') {
    throw new TypeError('withOrderedFileLocksSync requires a callback function');
  }
  const uniquePaths = [...new Set((targetPaths || []).filter(Boolean).map((p) => path.resolve(p)))].sort(
    (a, b) => getLockOrderRank(a) - getLockOrderRank(b) || (a < b ? -1 : a > b ? 1 : 0)
  );
  if (uniquePaths.length === 0) return fn();

  const runNext = (idx) => {
    if (idx >= uniquePaths.length) return fn();
    return withFileLockSync(uniquePaths[idx], () => runNext(idx + 1), options);
  };
  return runNext(0);
}

export default {
  LOCK_ORDER_DOC,
  withFileLockSync,
  withOrderedFileLocksSync
};
