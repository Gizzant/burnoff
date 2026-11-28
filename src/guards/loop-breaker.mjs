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
import { isVerificationShellCommand, normalizeEditThrashPath } from './phase5-detectors.mjs';

export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;
export const DEFAULT_SCOPE_LOCK_TTL_MS = 15 * 60 * 1000;
export const SUBAGENT_TOOL_REGEX = /^(?:Task|Agent|invoke_subagent)$/i;
export const DEFAULT_SUBAGENT_MAX_BURST_COUNT = 4;
export const DEFAULT_SUBAGENT_BURST_WINDOW_SEC = 60;
export const DEFAULT_SUBAGENT_MAX_PROMPT_CHARS = 8000;
const DET04_EXEMPT_READ_TOOLS = /^(?:Read|Grep|Glob)$/i;
const EDIT_THRASH_TOOL_RE =
  /^(?:Edit|Write|MultiEdit|NotebookEdit|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content)$/i;
const EDIT_THRASH_STORAGE_TTL_MS = 60 * 60 * 1000;
const EDIT_THRASH_MAX_FILES = 24;
const EDIT_THRASH_MAX_TIMESTAMPS = 16;
const EXEMPT_MCP_CONFIG_BASENAME_RE = /^(?:\.mcp\.json|mcp_config\.json)$/i;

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
    const normalizedCmd = rawCmd
      .replace(/\s+/g, ' ')
      .replace(/(?:\s*;\s*echo\s+(?:\$\?|\$LASTEXITCODE|\$status)|\s*\|\|\s*true)\s*$/i, '')
      .trim()
      .slice(0, 240);
    return `${normTool}:${normalizedCmd}`;
  }
  const rawFile = String(filePath || '').trim();
  if (rawFile) {
    return `${normTool}:${rawFile.replace(/\\/g, '/')}`;
  }
  return normTool;
}

/**
 * DET-04: Consecutive Tool Failure Breaker (`>= maxConsecutiveFailures` -> gate next attempt).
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
  const rawMode = String(params.mode ?? params.flightMode ?? 'guard').trim().toUpperCase();
  const isStrictAutoMode = rawMode === 'STRICT' || rawMode === 'AUTO' || rawMode === 'AUTO_PILOT';

  if (count >= threshold) {
    return {
      detectorId: 'DET-04',
      triggered: true,
      decision: isStrictAutoMode ? 'deny' : 'ask',
      consecutiveFailures: count,
      lastFailedToolKey: params.lastFailedToolKey || incomingKey || null,
      reason: `[Burnoff DET-04 Consecutive Failure Breaker] ${count} consecutive identical tool failures detected${toolSuffix}. Confirm retry or re-verify assumptions before continuing.`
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
 * Rejects non-string values so objects never stringify into `_object_Object_`.
 */
export function sanitizeBreakerSessionId(sessionId = 'default') {
  if (typeof sessionId !== 'string') return 'default';
  const trimmed = sessionId.trim();
  if (!trimmed) return 'default';
  return trimmed.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'default';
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
    return path.join(getBurnoffRuntimeDir(options.homeDir || null), `burnoff_breaker_state_${safeSid}.json`);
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

      // DET-09: Track successful same-file edits and reset on passing verification runs.
      const prevThrash =
        base.editThrashHistory && typeof base.editThrashHistory === 'object'
          ? { ...base.editThrashHistory }
          : {};
      if (!failed && command && isVerificationShellCommand(command)) {
        next.editThrashHistory = {};
      } else if (
        !failed &&
        EDIT_THRASH_TOOL_RE.test(String(toolName || '')) &&
        filePath &&
        !EXEMPT_MCP_CONFIG_BASENAME_RE.test(path.basename(String(filePath).trim()))
      ) {
        const normKey = normalizeEditThrashPath(filePath, options?.cwd || '');
        if (normKey) {
          const cutoff = nowMs - EDIT_THRASH_STORAGE_TTL_MS;
          const prunedHistory = {};
          const keys = Object.keys(prevThrash).slice(-EDIT_THRASH_MAX_FILES);
          for (const k of keys) {
            const list = Array.isArray(prevThrash[k])
              ? prevThrash[k]
                  .map((v) => Number(v))
                  .filter((v) => Number.isFinite(v) && v >= cutoff && v <= nowMs)
              : [];
            if (list.length > 0) {
              prunedHistory[k] = list.slice(-EDIT_THRASH_MAX_TIMESTAMPS);
            }
          }
          const currentList = prunedHistory[normKey] ? [...prunedHistory[normKey]] : [];
          currentList.push(nowMs);
          prunedHistory[normKey] = currentList.slice(-EDIT_THRASH_MAX_TIMESTAMPS);

          const finalKeys = Object.keys(prunedHistory);
          if (finalKeys.length > EDIT_THRASH_MAX_FILES) {
            for (const dropKey of finalKeys.slice(0, finalKeys.length - EDIT_THRASH_MAX_FILES)) {
              if (dropKey !== normKey) delete prunedHistory[dropKey];
            }
          }
          next.editThrashHistory = prunedHistory;
        }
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

      const mergeOwnerScopes = Boolean(params.mergeOwnerScopes ?? options.mergeOwnerScopes);
      const existingOwner = mergeOwnerScopes
        ? currentLocks.find((l) => l.ownerId === ownerId)
        : null;
      const mergedScopes = existingOwner
        ? [...new Set([...(existingOwner.scopes || []), ...requestedScopes])]
        : requestedScopes;
      const nextRecord = {
        ownerId,
        scopes: mergedScopes,
        acquiredAt: existingOwner?.acquiredAt || nowMs,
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
    {
      ...options,
      fallbackValue: { ok: false, acquired: false, skippedByLockTimeout: true, conflict: null }
    }
  );
}

export function releaseScopeLock(ownerId, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const cwd = getEffectiveCwd(options);
  const filePath = getScopeLocksPath(options);
  const targetOwner = String(ownerId || '').trim();
  const targetScope = options.scope ? normalizeScopePath(options.scope, cwd) : '';

  return withFileLockSync(
    filePath,
    () => {
      const currentLocks = parseLocksFromRaw(readJsonSafe(filePath, { locks: [] }), nowMs);
      let nextLocks;
      if (targetScope) {
        nextLocks = [];
        for (const lock of currentLocks) {
          if (lock.ownerId !== targetOwner) {
            nextLocks.push(lock);
            continue;
          }
          const remainingScopes = (lock.scopes || []).filter(
            (s) => normalizeScopePath(s, cwd).toLowerCase() !== targetScope.toLowerCase()
          );
          if (remainingScopes.length > 0) {
            nextLocks.push({ ...lock, scopes: remainingScopes });
          }
        }
      } else {
        nextLocks = currentLocks.filter((l) => l.ownerId !== targetOwner);
      }

      if (nextLocks.length === 0) {
        if (fs.existsSync(filePath)) {
          try {
            fs.unlinkSync(filePath);
          } catch (err) {
            if (err?.code !== 'ENOENT') {
              void err; // ignore: lock file unlink best-effort when empty
            }
          }
        }
        return { released: true, remainingLocks: 0 };
      }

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
    {
      ...options,
      fallbackValue: { ok: false, released: false, skippedByLockTimeout: true, remainingLocks: 0 }
    }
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

/**
 * DET-05: Subagent Fan-Out & Prompt-Bloat Guard (`Task|Agent|invoke_subagent`).
 * Flags rapid parallel subagent bursts or oversized child prompts that multiply prefill cost.
 */
export function evaluateDet05SubagentFanout(params = {}) {
  const toolName = String(params.toolName || '');
  if (!SUBAGENT_TOOL_REGEX.test(toolName)) {
    return {
      detectorId: 'DET-05',
      triggered: false,
      decision: 'allow',
      subType: null,
      burstCount: 0,
      promptChars: 0,
      reason: null,
      additionalContext: null
    };
  }

  const nowMs = Number.isFinite(Number(params.nowMs)) ? Number(params.nowMs) : Date.now();
  const maxBurstCount = Math.max(1, Number(params.maxBurstCount ?? DEFAULT_SUBAGENT_MAX_BURST_COUNT));
  const burstWindowSec = Math.max(1, Number(params.burstWindowSec ?? DEFAULT_SUBAGENT_BURST_WINDOW_SEC));
  const maxPromptChars = Math.max(256, Number(params.maxPromptChars ?? DEFAULT_SUBAGENT_MAX_PROMPT_CHARS));
  const windowStartMs = nowMs - burstWindowSec * 1000;

  const recentRaw = Array.isArray(params.recentSpawnTimestampsMs) ? params.recentSpawnTimestampsMs : [];
  const pruned = recentRaw
    .map((ts) => Number(ts))
    .filter((ts) => Number.isFinite(ts) && ts >= windowStartMs && ts <= nowMs);
  const burstCount = pruned.length + 1;
  const promptChars = String(params.promptText || '').length;

  const burstExceeded = burstCount > maxBurstCount;
  const promptExceeded = promptChars > maxPromptChars;

  if (!burstExceeded && !promptExceeded) {
    return {
      detectorId: 'DET-05',
      triggered: false,
      decision: 'allow',
      subType: null,
      burstCount,
      promptChars,
      reason: null,
      additionalContext: null
    };
  }

  const subType =
    burstExceeded && promptExceeded
      ? 'BOTH'
      : burstExceeded
        ? 'BURST_FANOUT'
        : 'OVERSIZED_PROMPT';
  const action = String(params.action || 'advisory').trim().toLowerCase();
  const decision = action === 'deny' ? 'deny' : 'allow';

  const parts = [];
  if (burstExceeded) {
    parts.push(`burst spawn ${burstCount} > ${maxBurstCount} within ${burstWindowSec}s`);
  }
  if (promptExceeded) {
    const estTok = Math.ceil(promptChars / 4);
    parts.push(`child prompt ${promptChars.toLocaleString('en-US')} chars (~${estTok.toLocaleString('en-US')} est. tok) > ${maxPromptChars.toLocaleString('en-US')} chars`);
  }
  const reason =
    `[Burnoff DET-05 Subagent Fan-Out Guard] ${parts.join(' and ')} on ${toolName}. ` +
    `Pass narrow targeted task slices instead of full parent transcripts and keep parallel fan-out bounded.`;

  return {
    detectorId: 'DET-05',
    triggered: true,
    decision,
    subType,
    burstCount,
    promptChars,
    reason,
    additionalContext: decision === 'allow' ? reason : null
  };
}

/**
 * Atomically records a subagent spawn timestamp within the active burst window.
 */
export function recordSubagentSpawnAtomicSync(
  sessionId = 'default',
  { nowMs = Date.now(), burstWindowSec = DEFAULT_SUBAGENT_BURST_WINDOW_SEC } = {},
  options = {}
) {
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const winMs = Math.max(1, Number(burstWindowSec || DEFAULT_SUBAGENT_BURST_WINDOW_SEC)) * 1000;
  const cutoff = ts - winMs;
  return updateBreakerStateAtomicSync(
    sessionId,
    (prior) => {
      const base = prior && typeof prior === 'object' ? { ...prior } : {};
      const existing = Array.isArray(base.subagentSpawnTimestampsMs)
        ? base.subagentSpawnTimestampsMs
            .map((v) => Number(v))
            .filter((v) => Number.isFinite(v) && v >= cutoff && v <= ts)
        : [];
      existing.push(ts);
      return {
        ...base,
        schemaVersion: '1.0.0',
        sessionId: String(sessionId || 'default'),
        subagentSpawnTimestampsMs: existing.slice(-32),
        updatedAt: ts
      };
    },
    options
  );
}

export default {
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_SCOPE_LOCK_TTL_MS,
  SUBAGENT_TOOL_REGEX,
  DEFAULT_SUBAGENT_MAX_BURST_COUNT,
  DEFAULT_SUBAGENT_BURST_WINDOW_SEC,
  DEFAULT_SUBAGENT_MAX_PROMPT_CHARS,
  computeToolFailureKey,
  evaluateDet04ConsecutiveFailures,
  evaluateDet05SubagentFanout,
  recordSubagentSpawnAtomicSync,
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
