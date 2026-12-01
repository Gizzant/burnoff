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
        ageMs
      };
    }
    return {
      stale: ageMs > staleMs,
      pid: null,
      nonce: parsed?.nonce || null,
      ageMs
    };
  } catch {
    try {
      const st = fsMod.statSync(lockPath);
      const ageMs = Date.now() - Number(st.mtimeMs || 0);
      return { stale: ageMs > staleMs, pid: null, nonce: null, ageMs };
    } catch {
      // ignore: lock vanished between EEXIST and stat
      return { stale: false, pid: null, nonce: null, ageMs: 0 };
    }
  }
}

function tryReapStaleLock(lockPath, fsMod, expectedNonce = null) {
  if (expectedNonce) {
    try {
      const current = JSON.parse(fsMod.readFileSync(lockPath, 'utf8'));
      if (current?.nonce !== expectedNonce) return false; // lock changed hands since inspection
    } catch (err) {
      noteSuppressed('file-lock:verifyReapNonce', err);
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

/**
 * Executes `fn()` while holding an exclusive `O_EXCL` advisory lockfile at `${targetPath}.lock`.
 * Reaps stale locks via atomic rename+unlink (TOCTOU-safe) and backs off exponentially with jitter.
 */
export function withFileLockSync(targetPath, fn, options = {}) {
  if (typeof fn !== 'function') {
    throw new TypeError('withFileLockSync requires a callback function');
  }
  if (!targetPath || typeof targetPath !== 'string') {
    return fn();
  }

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

  const resolvedTarget = path.resolve(targetPath);
  const lockPath = `${resolvedTarget}.lock`;
  const parentDir = path.dirname(lockPath);
  try {
    fsMod.mkdirSync(parentDir, { recursive: true });
  } catch (err) {
    noteSuppressed('file-lock:mkdirParent', err);
  }

  const nonce = crypto.randomBytes(8).toString('hex');
  const payload = JSON.stringify({ pid: process.pid, createdAtMs: Date.now(), nonce });
  const deadline = Date.now() + maxWaitMs;
  let acquired = false;
  let attempt = 0;

  while (Date.now() <= deadline) {
    let fd = null;
    try {
      fd = fsMod.openSync(lockPath, 'wx');
      fsMod.writeSync(fd, payload, 0, 'utf8');
      fsMod.closeSync(fd);
      fd = null;
      acquired = true;
      break;
    } catch (err) {
      if (fd !== null) {
        try {
          fsMod.closeSync(fd);
        } catch (closeErr) {
          noteSuppressed('file-lock:closeAbortedFd', closeErr);
        }
      }
      const isContentionErr =
        err?.code === 'EEXIST' ||
        (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES'));
      if (!isContentionErr) {
        if (onTimeout === 'throw') throw err;
        if (onTimeout === 'fail-open') return fn();
        return options.fallbackValue !== undefined ? options.fallbackValue : null;
      }

      const info = inspectLockFile(lockPath, staleMs, fsMod, hardStaleMs);
      if (info.stale) {
        if (tryReapStaleLock(lockPath, fsMod, info.nonce)) {
          continue;
        }
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const baseDelay = Math.min(50, 2 * 2 ** Math.min(attempt, 6));
      const jitter = Math.floor(Math.random() * 6);
      sleepSync(Math.min(remaining, baseDelay + jitter));
      attempt += 1;
    }
  }

  if (!acquired) {
    recordLockTimeout({ targetPath: lockPath, mode: onTimeout });
    if (onTimeout === 'throw') {
      throw new Error(`Timed out waiting for file lock: ${lockPath} (${maxWaitMs}ms)`);
    }
    if (onTimeout === 'fail-open') {
      return fn();
    }
    return options.fallbackValue !== undefined ? options.fallbackValue : null;
  }

  let lastRefreshMs = Date.now();
  const refreshLock = (force = false) => {
    const now = Date.now();
    if (!force && now - lastRefreshMs < hardStaleMs / 3) return false;
    try {
      const currentRaw = fsMod.readFileSync(lockPath, 'utf8');
      const current = JSON.parse(currentRaw);
      if (current?.nonce !== nonce) return false;
      const nextPayload = JSON.stringify({ pid: process.pid, createdAtMs: now, nonce });
      const tmpRefresh = `${lockPath}.ref.${process.pid}.${now}.${Math.random().toString(36).slice(2, 6)}`;
      const rfd = fsMod.openSync(tmpRefresh, 'w');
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

  try {
    return fn({ refreshLock });
  } finally {
    try {
      let currentRaw = null;
      for (let rAttempt = 0; rAttempt < 8; rAttempt += 1) {
        try {
          currentRaw = fsMod.readFileSync(lockPath, 'utf8');
          break;
        } catch (readErr) {
          if (rAttempt < 7 && (readErr?.code === 'EPERM' || readErr?.code === 'EBUSY' || readErr?.code === 'EACCES')) {
            sleepSync(5);
            continue;
          }
          break;
        }
      }
      const current = currentRaw ? JSON.parse(currentRaw) : null;
      if (current?.nonce === nonce) {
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
            if (rAttempt < 9 && (relErr?.code === 'EPERM' || relErr?.code === 'EBUSY' || relErr?.code === 'EACCES')) {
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
              if (
                uAttempt < 7 &&
                (unlinkErr?.code === 'EPERM' || unlinkErr?.code === 'EBUSY' || unlinkErr?.code === 'EACCES')
              ) {
                sleepSync(5);
                continue;
              }
              break;
            }
          }
        }
      }
    } catch (err) {
      noteSuppressed('file-lock:releaseCleanup', err);
    }
  }
}

/**
 * Acquires locks sequentially in canonical sorted order so nested multi-file locks cannot deadlock.
 */
export function withOrderedFileLocksSync(targetPaths, fn, options = {}) {
  if (typeof fn !== 'function') {
    throw new TypeError('withOrderedFileLocksSync requires a callback function');
  }
  const uniquePaths = [...new Set((targetPaths || []).filter(Boolean).map((p) => path.resolve(p)))].sort();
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
