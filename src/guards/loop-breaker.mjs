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
import { isOpenAiModel } from './prefix-guard.mjs';
import { redactSecretsPure } from './credential-scrubber.mjs';
import { resolveModelRateCard, resolveSubscriptionQuotaWeight } from '../config/pricing.mjs';

export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;
export const RECENT_COMMANDS_MAX = 8;
export const RECENT_COMMAND_MAX_CHARS = 140;
export const DEFAULT_SCOPE_LOCK_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_READ_SCOPE_TTL_MS = 120 * 1000;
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
      reason: `[Burnoff DET-04 Consecutive Failure Breaker] ${count} consecutive identical tool failures detected${toolSuffix}. Confirm retry, re-verify assumptions, or /rewind to the last clean checkpoint (warm prefix) before continuing.`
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
  atomicWriteJsonSync(filePath, snapshot, { skipFsync: true, ...options });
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
          skipFsync: true,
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
 * Extracts a normalized top module directory (up to 2 relative path segments) for thread-rot tracking.
 */
export function extractModuleDir(filePath = '', cwd = '') {
  const norm = normalizeScopePath(filePath, cwd);
  if (!norm) return '';
  const parts = norm.split('/').filter(Boolean);
  if (parts.length <= 1) return '.';
  if (parts.length === 2) return parts[0];
  return `${parts[0]}/${parts[1]}`;
}

/**
 * Atomically records a completed tool outcome (`failed` true/false and optional `git stash` / `git commit` timestamp).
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
  const isGitCommit =
    !failed &&
    Boolean(command) &&
    /\bgit\s+commit\b/i.test(String(command)) &&
    !/--dry-run\b/i.test(String(command));
  const toolKey = computeToolFailureKey({ toolName, command, filePath });

  return updateBreakerStateAtomicSync(
    sessionId,
    (prior) => {
      const base = prior && typeof prior === 'object' ? { ...prior } : {};
      const prevFailures = Math.max(0, Number(base.consecutiveFailures || 0));
      const sameTool = !base.lastFailedToolKey || base.lastFailedToolKey === toolKey;
      const nextFailures = failed ? (sameTool ? prevFailures + 1 : 1) : 0;
      const prevEditedModules = Array.isArray(base.editedModuleDirs)
        ? base.editedModuleDirs.filter((m) => typeof m === 'string' && m.length > 0)
        : [];
      const next = {
        ...base,
        schemaVersion: '1.0.0',
        sessionId: String(sessionId || 'default'),
        consecutiveFailures: nextFailures,
        lastFailedToolKey: failed ? toolKey : null,
        lastTurnAtMs: nowMs,
        updatedAt: nowMs
      };
      if (isStashPush) {
        next.lastGitStashAtMs = nowMs;
      }
      if (isGitCommit) {
        next.lastGitCommitAtMs = nowMs;
        next.preCommitModuleDirs = [...prevEditedModules];
        next.det19WarnedCommitTs = null;
      }

      // BO-CMP-01: Maintain bounded ring buffer of recent scrubbed shell commands with pass/fail status.
      const prevCommands = Array.isArray(base.recentCommands) ? [...base.recentCommands] : [];
      if (typeof command === 'string' && command.trim().length > 0) {
        const collapsedCmd = String(command).replace(/\s+/g, ' ').trim();
        const scrubbedRaw = redactSecretsPure(collapsedCmd).sanitized;
        const scrubbedCmd =
          scrubbedRaw.length > RECENT_COMMAND_MAX_CHARS
            ? `${scrubbedRaw.slice(0, RECENT_COMMAND_MAX_CHARS - 3)}...`
            : scrubbedRaw;
        if (scrubbedCmd) {
          const nextStatus = failed ? 'failed' : 'passed';
          const lastEntry = prevCommands[prevCommands.length - 1];
          if (!lastEntry || lastEntry.status !== nextStatus || lastEntry.command !== scrubbedCmd) {
            prevCommands.push({
              status: nextStatus,
              command: scrubbedCmd,
              ts: nowMs
            });
          } else {
            prevCommands[prevCommands.length - 1] = {
              ...lastEntry,
              ts: nowMs
            };
          }
          next.recentCommands = prevCommands.slice(-RECENT_COMMANDS_MAX);
        }
      }

      // DET-09 & DET-19: Track successful same-file edits and edited module directories.
      const prevThrash =
        base.editThrashHistory && typeof base.editThrashHistory === 'object'
          ? { ...base.editThrashHistory }
          : {};
      if (!failed && command && isVerificationShellCommand(command)) {
        next.editThrashHistory = {};
      } else if (
        !failed &&
        EDIT_THRASH_TOOL_RE.test(String(toolName || '')) &&
        filePath
      ) {
        const modDir = extractModuleDir(filePath, options?.cwd || '');
        if (modDir) {
          const updatedModules = prevEditedModules.includes(modDir)
            ? prevEditedModules
            : [...prevEditedModules, modDir].slice(-32);
          next.editedModuleDirs = updatedModules;
        }
        if (!EXEMPT_MCP_CONFIG_BASENAME_RE.test(path.basename(String(filePath).trim()))) {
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

function parseReadScopesFromRaw(raw, nowMs) {
  const out = {};
  const src = raw?.readScopes && typeof raw.readScopes === 'object' ? raw.readScopes : {};
  for (const [rawKey, entries] of Object.entries(src)) {
    const key = String(rawKey || '').trim().toLowerCase();
    if (!key || !Array.isArray(entries)) continue;
    const valid = [];
    const seenOwners = new Set();
    for (const item of entries) {
      if (!item || typeof item !== 'object') continue;
      const ownerId = String(item.ownerId || '').trim();
      if (!ownerId || seenOwners.has(ownerId)) continue;
      const readAt = Number(item.readAt || 0);
      const expiresAt = Number(item.expiresAt || 0);
      if (expiresAt && expiresAt <= nowMs) continue;
      seenOwners.add(ownerId);
      valid.push({ ownerId, readAt, expiresAt });
    }
    if (valid.length > 0) {
      out[key] = valid.slice(-16);
    }
  }
  return out;
}

export function readActiveScopeLocks(options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const filePath = getScopeLocksPath(options);
  const raw = readJsonSafe(filePath, { schemaVersion: '1.0.0', locks: [], readScopes: {} });
  return {
    version: 1,
    schemaVersion: '1.0.0',
    locks: parseLocksFromRaw(raw, nowMs),
    readScopes: parseReadScopesFromRaw(raw, nowMs)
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
      const raw = readJsonSafe(filePath, { locks: [], readScopes: {} });
      const currentLocks = parseLocksFromRaw(raw, nowMs);
      const readScopes = parseReadScopesFromRaw(raw, nowMs);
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
          locks: nextLocks,
          ...(Object.keys(readScopes).length > 0 ? { readScopes } : {})
        },
        { skipFsync: true, ...options }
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
      const raw = readJsonSafe(filePath, { locks: [], readScopes: {} });
      const currentLocks = parseLocksFromRaw(raw, nowMs);
      const readScopes = parseReadScopesFromRaw(raw, nowMs);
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

      if (nextLocks.length === 0 && Object.keys(readScopes).length === 0) {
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
          locks: nextLocks,
          ...(Object.keys(readScopes).length > 0 ? { readScopes } : {})
        },
        { skipFsync: true, ...options }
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
          const strictDeny = options.scopeLockStrictDeny === true;
          return {
            detectorId: 'DET-20',
            triggered: true,
            decision: strictDeny ? 'deny' : 'ask',
            subType: 'SCOPE_LOCK_CONFLICT',
            conflictingOwner: lock.ownerId,
            conflictingScope: scopePattern,
            targetFilePath,
            reason:
              `[Burnoff DET-20 Concurrent Scope Lock] File "${targetFilePath}" is locked by worker "${lock.ownerId}" ` +
              `(scope "${scopePattern}"). Approve to continue, or run "burnoff allow-once DET-20" / "burnoff pause 15m" if that worker is inactive.`
          };
        }
      }
    }

    if (isRead && params.isSubagent && options.persistReadScope !== false) {
      const readKey = targetFilePath.toLowerCase();
      const readScopeTtlMs = Math.max(1000, Number(params.readScopeTtlMs ?? options.readScopeTtlMs ?? DEFAULT_READ_SCOPE_TTL_MS));
      const filePath = getScopeLocksPath(options);
      const dupRead = withFileLockSync(
        filePath,
        () => {
          const raw = readJsonSafe(filePath, { locks: [], readScopes: {} });
          const locks = parseLocksFromRaw(raw, nowMs);
          const readScopes = parseReadScopesFromRaw(raw, nowMs);
          const existingReaders = Array.isArray(readScopes[readKey]) ? readScopes[readKey] : [];
          const otherReader = existingReaders.find((entry) => entry.ownerId && entry.ownerId !== ownerId);
          const updatedReaders = [
            ...existingReaders.filter((entry) => entry.ownerId !== ownerId),
            { ownerId, readAt: nowMs, expiresAt: nowMs + readScopeTtlMs }
          ].slice(-16);
          readScopes[readKey] = updatedReaders;
          atomicWriteJsonSync(
            filePath,
            {
              version: 1,
              schemaVersion: '1.0.0',
              updatedAt: nowMs,
              locks,
              readScopes
            },
            { skipFsync: true, ...options }
          );
          return otherReader || null;
        },
        { ...options, fallbackValue: null }
      );
      if (dupRead) {
        return {
          detectorId: 'DET-20',
          triggered: true,
          decision: 'allow',
          advisory: true,
          subType: 'DUPLICATE_COLD_READ',
          conflictingOwner: dupRead.ownerId,
          targetFilePath,
          additionalContext:
            `[Burnoff DET-20 Duplicate Subagent Read] "${targetFilePath}" was already read in this wave by worker "${dupRead.ownerId}". ` +
            `Share a compact parent digest/summary instead of repeating cold reads across multiple subagents.`,
          reason: `[Burnoff DET-20 Duplicate Subagent Read] "${targetFilePath}" was already read in this wave by worker "${dupRead.ownerId}".`
        };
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

function hasFrontVolatileEnvelope(rawText = '') {
  const head = String(rawText || '').trim().slice(0, 120);
  if (!head) return false;
  if (/\b20\d{2}-\d{2}-\d{2}[T\s]\d{2}:\d{2}/.test(head)) return true;
  if (/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.test(head)) return true;
  if (/\b1[6-9]\d{8,11}\b/.test(head)) return true;
  if (/(?:^|\s)(?:task|worker|job|run|request)[-_#:= ]+[a-z0-9_-]{2,}/i.test(head)) return true;
  if (/^[\s`"'(]*(?:[\w.-]+\/)+[\w.-]+\.[a-z0-9]{1,8}\b/i.test(head)) return true;
  return false;
}

function longestCommonPrefixLen(a = '', b = '') {
  const len = Math.min(a.length, b.length);
  let i = 0;
  while (i < len && a.charCodeAt(i) === b.charCodeAt(i)) {
    i += 1;
  }
  return i;
}

function hashNormalizedPrompt(str = '') {
  let h1 = 2166136261;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 16777619);
    h2 ^= (code + i) & 0xffff;
    h2 = Math.imul(h2, 2654435761);
  }
  return `${(h1 >>> 0).toString(16)}-${(h2 >>> 0).toString(16)}`;
}

function extractPromptScopeSignals(promptText = '') {
  const raw = String(promptText || '');
  const normalized = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  // Hash full normalized prompt so sibling subagents sharing a >=120-char static prefix keep distinct tails.
  const promptSig = normalized ? `${normalized.length}:${hashNormalizedPrompt(normalized)}` : '';
  const promptHead = normalized.slice(0, 240);
  const hasFrontVolatile = hasFrontVolatileEnvelope(raw);
  const paths = [];
  const seen = new Set();
  for (const m of raw.matchAll(/(?:^|[\s`"'(])((?:[\w.-]+\/)+[\w.-]+(?:\.[a-z0-9]{1,8})?)/gi)) {
    const p = String(m[1] || '').trim().replace(/\\/g, '/').toLowerCase();
    if (p && !seen.has(p)) {
      seen.add(p);
      paths.push(p);
      if (paths.length >= 16) break;
    }
  }
  return { promptSig, promptHead, hasFrontVolatile, targetPaths: paths };
}

/**
 * DET-05: Subagent Fan-Out & Prompt-Bloat Guard (`Task|Agent|invoke_subagent`).
 * Flags rapid parallel subagent bursts, duplicate/unscoped swarm waves, divergent sibling prefixes, or oversized child prompts.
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
  const baseMaxBurstCount = Math.max(1, Number(params.maxBurstCount ?? DEFAULT_SUBAGENT_MAX_BURST_COUNT));
  const openAiActive = isOpenAiModel(params.model);
  const openaiMaxBurstCount = Math.max(1, Number(params.openaiMaxBurstCount ?? 2));
  const maxBurstCount = openAiActive ? Math.min(baseMaxBurstCount, openaiMaxBurstCount) : baseMaxBurstCount;
  const burstWindowSec = Math.max(1, Number(params.burstWindowSec ?? DEFAULT_SUBAGENT_BURST_WINDOW_SEC));
  const maxPromptChars = Math.max(256, Number(params.maxPromptChars ?? DEFAULT_SUBAGENT_MAX_PROMPT_CHARS));
  const windowStartMs = nowMs - burstWindowSec * 1000;

  const recentRaw = Array.isArray(params.recentSpawnTimestampsMs) ? params.recentSpawnTimestampsMs : [];
  const pruned = recentRaw
    .map((ts) => Number(ts))
    .filter((ts) => Number.isFinite(ts) && ts >= windowStartMs && ts <= nowMs);
  const recentSpawns = (Array.isArray(params.recentSpawns) ? params.recentSpawns : [])
    .filter((s) => s && Number.isFinite(Number(s.ts)) && Number(s.ts) >= windowStartMs && Number(s.ts) <= nowMs);

  const burstCount = Math.max(pruned.length, recentSpawns.length) + 1;
  const promptChars = String(params.promptText || '').length;
  const currentSignals = extractPromptScopeSignals(params.promptText || '');
  const subagentType = String(params.subagentType || params.subagent_type || '').trim().toLowerCase();

  const matchingPromptCount = currentSignals.promptSig
    ? recentSpawns.filter((s) => s.promptSig === currentSignals.promptSig).length + 1
    : 0;
  const overlappingPath = currentSignals.targetPaths.length > 0 && recentSpawns.some((s) =>
    Array.isArray(s.targetPaths) && s.targetPaths.some((p) => currentSignals.targetPaths.includes(p))
  );
  const redundantScope = matchingPromptCount >= 2 || overlappingPath;
  const unscopedGeneralCount = subagentType === 'general-purpose'
    ? recentSpawns.filter((s) => s.subagentType === 'general-purpose').length + 1
    : 0;
  const unscopedGeneral = unscopedGeneralCount >= maxBurstCount;

  const prefixCheckEnabled = params.prefixCheckEnabled !== false;
  const minSharedPrefixChars = Math.max(16, Number(params.minSharedPrefixChars ?? 64));
  const siblingSpawns = recentSpawns.filter((s) => String(s.subagentType || '') === subagentType);
  const divergentSiblingPrefix = Boolean(
    prefixCheckEnabled &&
      siblingSpawns.length >= 1 &&
      (currentSignals.hasFrontVolatile ||
        siblingSpawns.some((s) => {
          const sibLen = Number(s.promptLen ?? String(s.promptHead || '').length);
          return (
            s.promptHead &&
            currentSignals.promptHead &&
            sibLen >= 200 &&
            promptChars >= 200 &&
            s.promptSig !== currentSignals.promptSig &&
            longestCommonPrefixLen(currentSignals.promptHead, s.promptHead) < minSharedPrefixChars
          );
        }))
  );

  const burstExceeded = burstCount > maxBurstCount;
  const promptExceeded = promptChars > maxPromptChars;

  if (!burstExceeded && !promptExceeded && !redundantScope && !unscopedGeneral && !divergentSiblingPrefix) {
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
        : promptExceeded
          ? 'OVERSIZED_PROMPT'
          : redundantScope
            ? 'REDUNDANT_SWARM_SCOPE'
            : divergentSiblingPrefix
              ? 'DIVERGENT_SIBLING_PREFIX'
              : 'UNSCOPED_GENERAL_SWARM';
  const action = String(params.action || 'advisory').trim().toLowerCase();
  const decision = action === 'deny' ? 'deny' : 'allow';

  const parts = [];
  if (burstExceeded) {
    const providerNote = openAiActive
      ? ` (OpenAI TPM limit counts cached input tokens 100%; tight cap ${maxBurstCount})`
      : '';
    parts.push(`burst spawn ${burstCount} > ${maxBurstCount} within ${burstWindowSec}s${providerNote}`);
  }
  if (promptExceeded) {
    const estTok = Math.ceil(promptChars / 4);
    parts.push(`child prompt ${promptChars.toLocaleString('en-US')} chars (~${estTok.toLocaleString('en-US')} est. tok) > ${maxPromptChars.toLocaleString('en-US')} chars`);
  }
  if (redundantScope) {
    parts.push('duplicate or overlapping subagent scope in active burst window');
  }
  if (divergentSiblingPrefix) {
    parts.push('sibling subagent prompts diverge at token index 0 (front-loaded volatile ID/timestamp/path)');
  }
  if (unscopedGeneral) {
    parts.push(`${unscopedGeneralCount} concurrent general-purpose subagents without narrow disjoint file slices`);
  }
  const suffix = divergentSiblingPrefix && !burstExceeded && !promptExceeded && !redundantScope
    ? 'Keep invariant shared instructions/context at token index 0 and append per-worker slice/path/ID at the tail to share KV prefix cache.'
    : 'Assign disjoint file slices, share a compact parent digest, or use a specialized read-only worker instead of overlapping general-purpose spawns.';
  const reason =
    `[Burnoff DET-05 Subagent Fan-Out Guard] ${parts.join(' and ')} on ${toolName}. ${suffix}`;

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
 * Evaluates whether a subagent spawn omits an explicit model (or sets `inherit`) while the
 * parent session is running a high-tier model, returning a non-blocking advisory.
 */
export function evaluateSubagentModelInheritance(params = {}) {
  const toolName = String(params.toolName || '');
  if (!SUBAGENT_TOOL_REGEX.test(toolName)) {
    return {
      detectorId: 'DET-05',
      triggered: false,
      decision: 'allow',
      advisory: false,
      subType: null,
      reason: null,
      additionalContext: null
    };
  }

  const child = String(params.childModel || '').trim().toLowerCase();
  if (child && child !== 'inherit') {
    return {
      detectorId: 'DET-05',
      triggered: false,
      decision: 'allow',
      advisory: false,
      subType: null,
      reason: null,
      additionalContext: null
    };
  }

  const parent = String(params.parentModel || '').trim();
  if (!parent) {
    return {
      detectorId: 'DET-05',
      triggered: false,
      decision: 'allow',
      advisory: false,
      subType: null,
      reason: null,
      additionalContext: null
    };
  }

  const quota = resolveSubscriptionQuotaWeight({ model: parent });
  const card = resolveModelRateCard({ model: parent });
  const isHighTierParent =
    quota.subscriptionQuotaWeightPerUsd > 1 ||
    (!card?.unmappedModel && Number(card?.inputPer1M || 0) >= 3.0) ||
    (card?.unmappedModel && /\b(?:carbon|argon|neon|opus|fable)\b/i.test(parent));

  if (!isHighTierParent) {
    return {
      detectorId: 'DET-05',
      triggered: false,
      decision: 'allow',
      advisory: false,
      subType: null,
      reason: null,
      additionalContext: null
    };
  }

  const isAntigravityCall =
    String(params.client || '').trim().toLowerCase() === 'antigravity' ||
    String(params.rawToolName || '').trim().toLowerCase() === 'invoke_subagent';
  const roleLabel = String(params.subagentRole || '').trim();
  const roleTag = roleLabel ? ` (${roleLabel})` : '';
  const childTag = child === 'inherit' ? 'sets model="inherit"' : 'omits explicit model (defaults to inherit)';
  const recommendation = isAntigravityCall
    ? 'Pass Model: "flash" (documented Antigravity tiers: inherit, flash, or pro) for read-only/lookup subagents.'
    : 'Pass model: "haiku" (or "sonnet") for read-only/lookup subagents.';
  const reason =
    `[Burnoff DET-05 Subagent Model Inherit] Subagent call${roleTag} on high-tier parent "${parent}" ${childTag}. ${recommendation}`;

  return {
    detectorId: 'DET-05',
    triggered: true,
    decision: 'allow',
    advisory: true,
    subType: 'SUBAGENT_MODEL_INHERIT',
    parentModel: card?.modelId || parent,
    reason,
    additionalContext: reason
  };
}

/**
 * Atomically records a subagent spawn timestamp and scope metadata within the active burst window.
 */
export function recordSubagentSpawnAtomicSync(
  sessionId = 'default',
  { nowMs = Date.now(), burstWindowSec = DEFAULT_SUBAGENT_BURST_WINDOW_SEC, promptText = '', subagentType = '' } = {},
  options = {}
) {
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const winMs = Math.max(1, Number(burstWindowSec || DEFAULT_SUBAGENT_BURST_WINDOW_SEC)) * 1000;
  const cutoff = ts - winMs;
  const signals = extractPromptScopeSignals(promptText);
  const promptLen = String(promptText || '').length;
  const normSubagentType = String(subagentType || '').trim().toLowerCase();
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
      const existingSpawns = Array.isArray(base.recentSpawns)
        ? base.recentSpawns.filter(
            (s) => s && Number.isFinite(Number(s.ts)) && Number(s.ts) >= cutoff && Number(s.ts) <= ts
          )
        : [];
      existingSpawns.push({
        ts,
        promptSig: signals.promptSig,
        promptHead: signals.promptHead,
        promptLen,
        targetPaths: signals.targetPaths,
        subagentType: normSubagentType
      });
      return {
        ...base,
        schemaVersion: '1.0.0',
        sessionId: String(sessionId || 'default'),
        subagentSpawnTimestampsMs: existing.slice(-32),
        recentSpawns: existingSpawns.slice(-32),
        updatedAt: ts
      };
    },
    options
  );
}

export default {
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_SCOPE_LOCK_TTL_MS,
  DEFAULT_READ_SCOPE_TTL_MS,
  SUBAGENT_TOOL_REGEX,
  DEFAULT_SUBAGENT_MAX_BURST_COUNT,
  DEFAULT_SUBAGENT_BURST_WINDOW_SEC,
  DEFAULT_SUBAGENT_MAX_PROMPT_CHARS,
  computeToolFailureKey,
  extractModuleDir,
  evaluateDet04ConsecutiveFailures,
  evaluateDet05SubagentFanout,
  evaluateSubagentModelInheritance,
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
