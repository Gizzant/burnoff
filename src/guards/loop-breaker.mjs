/**
 * @file src/guards/loop-breaker.mjs
 * Runaway Consecutive Failure Breaker (`DET-04`), Atomic Breaker State Store,
 * and Concurrent Multi-Agent File-Scope Lockfile & Quota Hard Brake (`DET-20`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { withFileLockSync } from '../storage/file-lock.mjs';
import { atomicWriteJsonSync, sleepSync } from '../storage/atomic-io.mjs';
import { getBurnoffRuntimeDir, getHomeDir, getWorkspaceStateDir } from '../config/paths.mjs';

export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;
export const DEFAULT_SCOPE_LOCK_TTL_MS = 15 * 60 * 1000;
const DET04_EXEMPT_READ_TOOLS = /^(?:Read|Grep|Glob)$/i;

function readJsonSafe(filePath, fallback = null) {
  if (!filePath) return fallback;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      if (!fs.existsSync(filePath)) return fallback;
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
      if (
        attempt < 11 &&
        (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES')
      ) {
        sleepSync(5);
        continue;
      }
      return fallback;
    }
  }
  return fallback;
}

function getEffectiveCwd(options = {}) {
  return options?.cwd ? path.resolve(String(options.cwd)) : process.cwd();
}

export function computeToolFailureKey({ toolName = '', command = '', filePath = '' } = {}) {
  const normTool = String(toolName || '').trim() || 'unknown';
  const rawCmd = String(command || '').trim();
  if (rawCmd) {
    const cmdPrefix = rawCmd.split(/\s+/).slice(0, 2).join(' ');
    return `${normTool}:${cmdPrefix}`;
  }
  const rawFile = String(filePath || '').trim();
  if (rawFile) {
    return `${normTool}:${rawFile.replace(/\\/g, '/')}`;
  }
  return normTool;
}

/**
 * DET-04: Consecutive Tool Failure Breaker (`>= maxConsecutiveFailures` -> block next attempt).
 */
export function evaluateDet04ConsecutiveFailures(params = {}) {
  const toolName = String(params.toolName || '');
  const command = String(params.command || '');
  if (DET04_EXEMPT_READ_TOOLS.test(toolName) || /\bgit\s+stash\b/i.test(command)) {
    return {
      detectorId: 'DET-04',
      triggered: false,
      decision: 'allow',
      consecutiveFailures: 0,
      lastFailedToolKey: params.lastFailedToolKey || null,
      reason: null
    };
  }

  const hasIncomingIdentity = Boolean(
    params.toolKey || params.toolName || params.command || params.filePath
  );
  const incomingKey =
    params.toolKey ||
    computeToolFailureKey({
      toolName,
      command,
      filePath: params.filePath
    });
  const sameTool =
    !params.lastFailedToolKey ||
    !hasIncomingIdentity ||
    incomingKey === params.lastFailedToolKey;
  const count = sameTool ? Math.max(0, Number(params.consecutiveFailures || 0)) : 0;
  const threshold = Math.max(1, Number(params.maxConsecutiveFailures ?? params.threshold ?? DEFAULT_MAX_CONSECUTIVE_FAILURES));
  const toolSuffix = params.toolName ? ` on ${params.toolName}` : '';

  if (count >= threshold) {
    return {
      detectorId: 'DET-04',
      triggered: true,
      decision: 'deny',
      consecutiveFailures: count,
      lastFailedToolKey: params.lastFailedToolKey || incomingKey || null,
      reason: `[Burnoff DET-04 Consecutive Failure Breaker] ${count} consecutive identical tool failures detected${toolSuffix}. Halting next attempt to prevent retry churn; re-verify assumptions before retrying.`
    };
  }

  return {
    detectorId: 'DET-04',
    triggered: false,
    decision: 'allow',
    consecutiveFailures: count,
    lastFailedToolKey: params.lastFailedToolKey || null,
    reason: null
  };
}

/**
 * Sanitizes a session ID for `burnoff_breaker_state_<sessionId>.json`.
 */
export function sanitizeBreakerSessionId(sessionId = 'default') {
  return String(sessionId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'default';
}

/**
 * Resolves `<cwd>/.claude/cache/burnoff_breaker_state_<sessionId>.json` (or `BURNOFF_HOME/runtime/` when no cwd is given).
 */
export function getBreakerStateFilePath(sessionId = 'default', options = {}) {
  if (options?.breakerStatePath) {
    return path.resolve(String(options.breakerStatePath));
  }
  const safeSid = sanitizeBreakerSessionId(sessionId);
  if (options?.client === 'antigravity') {
    const wsCwd = options?.cwd ? path.resolve(String(options.cwd)) : getEffectiveCwd(options);
    return path.join(getWorkspaceStateDir(wsCwd, options.homeDir), `burnoff_breaker_state_${safeSid}.json`);
  }
  if (options?.cwd) {
    return path.join(path.resolve(String(options.cwd)), '.claude', 'cache', `burnoff_breaker_state_${safeSid}.json`);
  }
  if (options?.useRuntimeDir) {
    return path.join(getBurnoffRuntimeDir(options.homeDir || getHomeDir()), `burnoff_breaker_state_${safeSid}.json`);
  }
  return path.join(getEffectiveCwd(options), '.claude', 'cache', `burnoff_breaker_state_${safeSid}.json`);
}

export function readBreakerStateSnapshot(sessionId = 'default', options = {}) {
  return readJsonSafe(getBreakerStateFilePath(sessionId, options), null);
}

export function writeBreakerStateSnapshot(sessionId = 'default', snapshot = {}, options = {}) {
  const filePath = getBreakerStateFilePath(sessionId, options);
  atomicWriteJsonSync(filePath, snapshot, options);
  return true;
}

/**
 * Performs a locked read-modify-write update on a session's breaker snapshot.
 */
export function updateBreakerStateAtomicSync(sessionId = 'default', mutatorFn, options = {}) {
  if (typeof mutatorFn !== 'function') {
    throw new TypeError('updateBreakerStateAtomicSync requires a mutator function');
  }
  const filePath = getBreakerStateFilePath(sessionId, options);
  return withFileLockSync(
    filePath,
    () => {
      const prior = readJsonSafe(filePath, null);
      const next = mutatorFn(prior);
      if (next && typeof next === 'object') {
        atomicWriteJsonSync(filePath, next, {
          ...options,
          maxRetries: Math.max(10, Number(options?.maxRetries || 10))
        });
      }
      return next;
    },
    options
  );
}

/**
 * Atomically records a completed tool outcome (`failed` true/false and optional `git stash` timestamp).
 */
export function recordToolOutcomeAtomicSync(
  sessionId = 'default',
  { toolName = '', command = '', filePath = '', failed = false, nowMs = Date.now() } = {},
  options = {}
) {
  const isStashPush =
    !failed &&
    Boolean(command) &&
    /\bgit\s+stash\b/i.test(String(command)) &&
    !/\bgit\s+stash\s+(?:pop|drop|clear|apply|list|show)\b/i.test(String(command));
  const toolKey = computeToolFailureKey({ toolName, command, filePath });

  return updateBreakerStateAtomicSync(
    sessionId,
    (prior) => {
      const base = prior && typeof prior === 'object' ? { ...prior } : {};
      const prevFailures = Math.max(0, Number(base.consecutiveFailures || 0));
      const sameTool = !base.lastFailedToolKey || base.lastFailedToolKey === toolKey;
      const nextFailures = failed ? (sameTool ? prevFailures + 1 : 1) : 0;
      const next = {
        ...base,
        schemaVersion: '1.0.0',
        sessionId: String(sessionId || 'default'),
        consecutiveFailures: nextFailures,
        lastFailedToolKey: failed ? toolKey : null,
        updatedAt: nowMs
      };
      if (isStashPush) {
        next.lastGitStashAtMs = nowMs;
      }
      return next;
    },
    options
  );
}

export function recordGitStashTimestampAtomicSync(sessionId = 'default', nowMs = Date.now(), options = {}) {
  return updateBreakerStateAtomicSync(
    sessionId,
    (prior) => ({
      ...(prior && typeof prior === 'object' ? prior : {}),
      schemaVersion: '1.0.0',
      sessionId: String(sessionId || 'default'),
      lastGitStashAtMs: Number(nowMs || Date.now()),
      updatedAt: Number(nowMs || Date.now())
    }),
    options
  );
}

/**
 * Normalizes a file path or glob pattern to POSIX forward slashes.
 */
export function normalizeScopePath(rawPath = '', cwd = '') {
  let cleaned = String(rawPath || '').trim().replace(/\\/g, '/');
  if (!cleaned) return '';

  if (cwd) {
    const normCwd = String(cwd).trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (normCwd && cleaned.toLowerCase().startsWith(normCwd.toLowerCase() + '/')) {
      cleaned = cleaned.slice(normCwd.length + 1);
    }
  }

  return cleaned.replace(/^(\.\/)+/, '').replace(/\/+/g, '/');
}

/**
 * Converts a scope glob pattern (supporting dotfiles like `.github/*`, `.claude/**`, `.env*`) into a RegExp.
 */
export function globToDotfileRegex(pattern = '') {
  const norm = normalizeScopePath(pattern);
  if (!norm) return /^$/;

  if (norm.endsWith('/')) {
    const escapedDir = norm.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escapedDir}.+$`, 'i');
  }

  let regexStr = '^';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        regexStr += '.*';
        i += 1;
        if (norm[i + 1] === '/') {
          i += 1;
        }
      } else {
        regexStr += '[^/]*';
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr, 'i');
}

export function matchesScopePattern(targetFilePath, scopePattern, cwd = '') {
  const normTarget = normalizeScopePath(targetFilePath, cwd);
  const normPattern = normalizeScopePath(scopePattern, cwd);
  if (!normTarget || !normPattern) return false;

  if (normTarget.toLowerCase() === normPattern.toLowerCase()) {
    return true;
  }

  if (normPattern.endsWith('/*') && !normPattern.endsWith('/**')) {
    const prefix = normPattern.slice(0, -1).toLowerCase();
    if (normTarget.toLowerCase().startsWith(prefix)) {
      return true;
    }
  }

  return globToDotfileRegex(normPattern).test(normTarget);
}

export function getScopeLocksPath(options = {}) {
  if (options?.locksFilePath) return path.resolve(String(options.locksFilePath));
  if (options?.client === 'antigravity') {
    return path.join(getWorkspaceStateDir(getEffectiveCwd(options), options.homeDir), 'active_scopes.json');
  }
  return path.join(getEffectiveCwd(options), '.claude', 'locks', 'active_scopes.json');
}

function normalizeScopeLockEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const ownerId = String(
    entry.ownerId || entry.agent_id || entry.session_id || entry.sessionId || ''
  ).trim();
  const rawScopes = Array.isArray(entry.scopes)
    ? entry.scopes
    : Array.isArray(entry.files_locked)
      ? entry.files_locked
      : [];
  const scopes = rawScopes.map((s) => String(s || '').trim()).filter(Boolean);
  if (!ownerId || scopes.length === 0) return null;

  const acquiredAt =
    typeof entry.acquiredAt === 'number' && Number.isFinite(entry.acquiredAt)
      ? entry.acquiredAt
      : 0;
  const expiresAt =
    typeof entry.expiresAt === 'number' && Number.isFinite(entry.expiresAt)
      ? entry.expiresAt
      : 0;

  return { ownerId, scopes, acquiredAt, expiresAt };
}

function parseLocksFromRaw(raw, nowMs) {
  const locks = [];
  const seen = new Set();
  for (const item of Array.isArray(raw?.locks) ? raw.locks : []) {
    const norm = normalizeScopeLockEntry(item);
    if (!norm) continue;
    if (norm.expiresAt && norm.expiresAt <= nowMs) continue;
    const key = `${norm.ownerId}::${norm.scopes.join('|')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    locks.push(norm);
  }
  return locks;
}

export function readActiveScopeLocks(options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const filePath = getScopeLocksPath(options);
  const raw = readJsonSafe(filePath, { schemaVersion: '1.0.0', locks: [] });
  return {
    version: 1,
    schemaVersion: '1.0.0',
    locks: parseLocksFromRaw(raw, nowMs)
  };
}

export function acquireScopeLock(params = {}, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const cwd = getEffectiveCwd(options);
  const ownerId = String(params.ownerId || 'default').trim();
  const requestedScopes = Array.isArray(params.scopes)
    ? params.scopes.map((s) => normalizeScopePath(s, cwd)).filter(Boolean)
    : [];
  const ttlMs = Number(params.ttlMs ?? DEFAULT_SCOPE_LOCK_TTL_MS);
  const filePath = getScopeLocksPath(options);

  return withFileLockSync(
    filePath,
    () => {
      const currentLocks = parseLocksFromRaw(readJsonSafe(filePath, { locks: [] }), nowMs);
      for (const existing of currentLocks) {
        if (existing.ownerId === ownerId) continue;
        for (const existingScope of existing.scopes) {
          for (const reqScope of requestedScopes) {
            if (
              matchesScopePattern(reqScope, existingScope, cwd) ||
              matchesScopePattern(existingScope, reqScope, cwd)
            ) {
              return {
                acquired: false,
                conflict: {
                  ownerId: existing.ownerId,
                  conflictingScope: existingScope,
                  requestedScope: reqScope,
                  expiresAt: existing.expiresAt
                }
              };
            }
          }
        }
      }

      const nextRecord = {
        ownerId,
        scopes: requestedScopes,
        acquiredAt: nowMs,
        expiresAt: nowMs + ttlMs
      };
      const nextLocks = [
        ...currentLocks.filter((l) => l.ownerId !== ownerId),
        nextRecord
      ];
      atomicWriteJsonSync(
        filePath,
        {
          version: 1,
          schemaVersion: '1.0.0',
          updatedAt: nowMs,
          locks: nextLocks
        },
        options
      );
      return { acquired: true, lock: nextRecord, conflict: null };
    },
    options
  );
}

export function releaseScopeLock(ownerId, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const filePath = getScopeLocksPath(options);
  return withFileLockSync(
    filePath,
    () => {
      const currentLocks = parseLocksFromRaw(readJsonSafe(filePath, { locks: [] }), nowMs);
      const nextLocks = currentLocks.filter((l) => l.ownerId !== ownerId);
      atomicWriteJsonSync(
        filePath,
        {
          version: 1,
          schemaVersion: '1.0.0',
          updatedAt: nowMs,
          locks: nextLocks
        },
        options
      );
      return { released: true, remainingLocks: nextLocks.length };
    },
    options
  );
}

/**
 * DET-20: Checks rate-limit/spend exhaustion and active concurrent file-scope locks.
 */
export function evaluateScopeAndQuotaBrake(params = {}, options = {}) {
  const nowMs = options.nowMs ?? params.nowMs ?? Date.now();
  const cwd = options.cwd || process.cwd();
  const ownerId = String(
    params.ownerId || params.agentId || params.agent_id || params.sessionId || params.session_id || 'default'
  ).trim();
  const targetFilePath = normalizeScopePath(
    params.targetFilePath || params.filePath || params.file_path || params.path || '',
    cwd
  );
  const rateLimits = params.rateLimits || {};

  const fiveHour = rateLimits.fiveHour || rateLimits.five_hour || null;
  const spendLimit = rateLimits.spendLimit || rateLimits.spend_limit || null;

  if (fiveHour) {
    const remPct =
      typeof fiveHour.remaining_pct === 'number'
        ? fiveHour.remaining_pct
        : typeof fiveHour.limit === 'number' && fiveHour.limit > 0
          ? ((fiveHour.limit - Number(fiveHour.used || 0)) / fiveHour.limit) * 100
          : 100;
    if (remPct <= 0) {
      return {
        detectorId: 'DET-20',
        triggered: true,
        decision: 'deny',
        subType: 'QUOTA_FIVE_HOUR_EXHAUSTED',
        reason: '[Burnoff DET-20 Quota Hard Brake] 5-hour rate limit window is exhausted (0% remaining). Halting tool execution to prevent failed turn loops.'
      };
    }
  }

  if (spendLimit) {
    const remUsd =
      typeof spendLimit.remaining_usd === 'number'
        ? spendLimit.remaining_usd
        : typeof spendLimit.limit_usd === 'number'
          ? spendLimit.limit_usd - Number(spendLimit.spent_usd || 0)
          : Infinity;
    if (remUsd <= 0) {
      return {
        detectorId: 'DET-20',
        triggered: true,
        decision: 'deny',
        subType: 'QUOTA_SPEND_LIMIT_EXHAUSTED',
        reason: '[Burnoff DET-20 Quota Hard Brake] Session USD spend limit reached ($0.00 remaining). Halting tool execution.'
      };
    }
  }

  if (targetFilePath) {
    const isRead = Boolean(params.isRead || /^(read|read_file|view_file)$/i.test(String(params.toolName || '')));
    const state = readActiveScopeLocks({ ...options, nowMs });
    for (const lock of state.locks) {
      if (lock.ownerId === ownerId) continue;
      for (const scopePattern of lock.scopes || []) {
        if (matchesScopePattern(targetFilePath, scopePattern, cwd)) {
          if (isRead) {
            return {
              detectorId: 'DET-20',
              triggered: true,
              decision: 'allow',
              advisory: true,
              subType: 'DUPLICATE_READ_SCOPE',
              conflictingOwner: lock.ownerId,
              conflictingScope: scopePattern,
              targetFilePath,
              additionalContext: `[Burnoff DET-20 Concurrent Read Notice] File "${targetFilePath}" is claimed by active worker "${lock.ownerId}" (scope "${scopePattern}"). Keep reads bounded.`,
              reason: `[Burnoff DET-20 Concurrent Read Notice] File "${targetFilePath}" is claimed by active worker "${lock.ownerId}" (scope "${scopePattern}").`
            };
          }
          return {
            detectorId: 'DET-20',
            triggered: true,
            decision: 'deny',
            subType: 'SCOPE_LOCK_CONFLICT',
            conflictingOwner: lock.ownerId,
            conflictingScope: scopePattern,
            targetFilePath,
            reason:
              `[Burnoff DET-20 Concurrent Scope Lock] File "${targetFilePath}" is locked by active worker "${lock.ownerId}" ` +
              `(scope "${scopePattern}"). Wait for lock release before editing.`
          };
        }
      }
    }
  }

  return {
    detectorId: 'DET-20',
    triggered: false,
    decision: 'allow',
    subType: null,
    reason: null
  };
}

export default {
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_SCOPE_LOCK_TTL_MS,
  computeToolFailureKey,
  evaluateDet04ConsecutiveFailures,
  sanitizeBreakerSessionId,
  getBreakerStateFilePath,
  readBreakerStateSnapshot,
  writeBreakerStateSnapshot,
  updateBreakerStateAtomicSync,
  recordToolOutcomeAtomicSync,
  recordGitStashTimestampAtomicSync,
  normalizeScopePath,
  globToDotfileRegex,
  matchesScopePattern,
  getScopeLocksPath,
  readActiveScopeLocks,
  acquireScopeLock,
  releaseScopeLock,
  evaluateScopeAndQuotaBrake
};
