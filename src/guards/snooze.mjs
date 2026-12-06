/**
 * @file src/guards/snooze.mjs
 * Session- and workspace-scoped `allow-once` / timed snooze grants for interactive `ask` gates.
 * Security invariant: grants NEVER bypass `deny` / `exitCode: 2` Ring-0 hard blocks.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  containsBurnoffHookCommand,
  getBurnoffRuntimeDir,
  getHomeDir,
  getWorkspaceStateDir
} from '../config/paths.mjs';
import { atomicWriteJsonSync } from '../storage/atomic-io.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';
import { withFileLockSync } from '../storage/file-lock.mjs';
import { normalizeModeValue } from '../config/mode.mjs';
import { getBreakerStateFilePath, sanitizeBreakerSessionId } from './loop-breaker.mjs';

export const ALLOWED_SNOOZE_DETECTORS = Object.freeze([
  'DET-01',
  'DET-02',
  'DET-04',
  'DET-07',
  'DET-09',
  'DET-10',
  'DET-20',
  '*'
]);

export const DEFAULT_ALLOW_ONCE_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_SNOOZE_TTL_MS = 15 * 60 * 1000;
const MAX_SNOOZES_STORED = 32;

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback; // ignore: corrupt or missing snooze file falls back cleanly
  }
}

const SNOOZE_HUMAN_SLUGS = Object.freeze({
  'SHELL-SAFETY': 'DET-01',
  'DESTRUCTIVE-SHELL': 'DET-01',
  'SECRET-GUARD': 'DET-02',
  'SECRET-BOUNDARY': 'DET-02',
  'LOOP-BREAKER': 'DET-04',
  'GIT-OUTPUT-GUARD': 'DET-07',
  'STDOUT-GUARD': 'DET-07',
  'EDIT-THRASH': 'DET-09',
  'FULL-REWRITE': 'DET-10',
  'EDIT-LOCK': 'DET-20',
  'SCOPE-LOCK': 'DET-20'
});

/**
 * Normalizes a detector identifier or human-friendly slug for ask snooze grants
 * (`DET-01`, `DET-02`, `DET-04`, `DET-07`, `DET-09`, `DET-10`, `DET-20`, human slugs like `edit-lock`, or `*`).
 * Returns `null` for unsupported or invalid IDs (such as `DET-05`, `DET-06`, or invalid input).
 */
export function normalizeSnoozeDetectorId(raw = '*') {
  if (raw === undefined || raw === null || raw === '') return '*';
  const s = String(raw).trim().toUpperCase();
  if (!s || s === '*' || s === 'ALL') return '*';
  if (/^DET-(?:0[12479]|10|20)$/.test(s)) return s;
  const slugKey = s.replace(/[\s_]+/g, '-');
  if (SNOOZE_HUMAN_SLUGS[slugKey]) return SNOOZE_HUMAN_SLUGS[slugKey];
  return null;
}

function jsonFileMentionsBurnoff(filePath, { key = null } = {}) {
  try {
    if (!fs.existsSync(filePath)) return false;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (key) return Boolean(parsed && typeof parsed === 'object' && parsed[key]);
    return containsBurnoffHookCommand(parsed?.hooks || {});
  } catch (err) {
    noteSuppressed('guards:snooze_probe_hook_config', err);
    return false;
  }
}

/**
 * Resolves which clients an `allow-once` / `snooze` command should write to.
 * Explicit `claude` / `antigravity` / `both` win; `auto` (or omitted) targets every client with
 * Burnoff hooks installed (project or global), falling back to `claude-code`.
 */
export function resolveSnoozeTargetClients(clientFlag = 'auto', { cwd = process.cwd(), homeDir = null } = {}) {
  const raw = String(clientFlag ?? 'auto')
    .trim()
    .toLowerCase();
  if (raw === 'claude' || raw === 'claude-code') return ['claude-code'];
  if (raw === 'antigravity' || raw === 'ag') return ['antigravity'];
  if (raw === 'both' || raw === 'all') return ['claude-code', 'antigravity'];

  const baseCwd = path.resolve(String(cwd || process.cwd()));
  const home = homeDir || getHomeDir();
  const claudeActive =
    jsonFileMentionsBurnoff(path.join(baseCwd, '.claude', 'settings.local.json')) ||
    jsonFileMentionsBurnoff(path.join(home, '.claude', 'settings.json'));
  const agActive =
    jsonFileMentionsBurnoff(path.join(baseCwd, '.agents', 'hooks.json'), { key: 'burnoff' }) ||
    jsonFileMentionsBurnoff(path.join(home, '.gemini', 'config', 'hooks.json'), { key: 'burnoff' }) ||
    fs.existsSync(getWorkspaceStateDir(baseCwd, home));

  const targets = [];
  if (claudeActive) targets.push('claude-code');
  if (agActive) targets.push('antigravity');
  return targets.length > 0 ? targets : ['claude-code'];
}

/**
 * Resolves workspace-wide snooze store path `<cacheDir>/burnoff_snoozes.json`.
 */
export function getWorkspaceSnoozeFilePath(options = {}) {
  if (options?.snoozeFilePath) {
    return path.resolve(String(options.snoozeFilePath));
  }
  if (options?.stateDir) {
    return path.join(path.resolve(String(options.stateDir)), 'breaker', 'burnoff_snoozes.json');
  }
  if (options?.client === 'antigravity') {
    const wsCwd = options?.cwd ? path.resolve(String(options.cwd)) : process.cwd();
    return path.join(getWorkspaceStateDir(wsCwd, options.homeDir), 'burnoff_snoozes.json');
  }
  if (options?.cwd) {
    return path.join(path.resolve(String(options.cwd)), '.claude', 'cache', 'burnoff_snoozes.json');
  }
  if (options?.useRuntimeDir) {
    return path.join(getBurnoffRuntimeDir(options.homeDir || null), 'burnoff_snoozes.json');
  }
  return path.join(process.cwd(), '.claude', 'cache', 'burnoff_snoozes.json');
}

/**
 * Removes expired (`expiresAtMs <= nowMs`) or exhausted (`remaining <= 0`) snooze entries.
 */
export function pruneExpiredSnoozes(snoozes = [], nowMs = Date.now()) {
  if (!Array.isArray(snoozes)) return [];
  return snoozes.filter((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const expiresAt = Number(entry.expiresAtMs || 0);
    if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) return false;
    if (entry.remaining !== null && entry.remaining !== undefined) {
      const rem = Number(entry.remaining);
      if (!Number.isFinite(rem) || rem <= 0) return false;
    }
    return true;
  });
}

function normalizeScopeString(val = '') {
  return String(val || '')
    .replace(/\\/g, '/')
    .trim()
    .toLowerCase();
}

/**
 * Returns true if an active snooze entry matches the detector and optional target scope.
 * @param {Record<string, any>} entry
 * @param {{ detectorId?: string, target?: string, nowMs?: number }} [matchOpts]
 */
export function matchesSnoozeEntry(entry, { detectorId = '*', target = '', nowMs = Date.now() } = {}) {
  if (!entry || typeof entry !== 'object') return false;
  const det = normalizeSnoozeDetectorId(detectorId);
  if (!det || det === '*') return false;

  const expiresAt = Number(entry.expiresAtMs || 0);
  if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) return false;
  if (entry.remaining !== null && entry.remaining !== undefined) {
    const rem = Number(entry.remaining);
    if (!Number.isFinite(rem) || rem <= 0) return false;
  }

  const entryDet = normalizeSnoozeDetectorId(entry.detectorId || '*');
  if (!entryDet || (entryDet !== '*' && entryDet !== det)) return false;

  const scope = normalizeScopeString(entry.scope || '*');
  if (!scope || scope === '*') return true;

  const normTarget = normalizeScopeString(target);
  return normTarget.includes(scope);
}

function normalizeGrantInput({
  detectorId = '*',
  scope = '*',
  count = 1,
  ttlMs = DEFAULT_ALLOW_ONCE_TTL_MS,
  reason = '',
  nowMs = Date.now()
} = {}) {
  const normalizedDet = normalizeSnoozeDetectorId(detectorId);
  if (!normalizedDet) {
    throw new Error(`Unsupported detectorId "${detectorId}". Allowed: ${ALLOWED_SNOOZE_DETECTORS.join(', ')}`);
  }
  const finiteTtl = Number(ttlMs);
  const safeTtlMs = Number.isFinite(finiteTtl) && finiteTtl > 0 ? finiteTtl : DEFAULT_ALLOW_ONCE_TTL_MS;
  const remaining = count === null || count === undefined ? null : Math.max(1, Math.floor(Number(count) || 1));

  return {
    id: crypto.randomUUID(),
    detectorId: normalizedDet,
    scope: String(scope || '*').trim() || '*',
    remaining,
    reason: String(reason || '').trim(),
    createdAtMs: nowMs,
    expiresAtMs: nowMs + safeTtlMs
  };
}

/**
 * Atomically grants an `allow-once` or timed snooze override.
 * Stores inside `burnoff_breaker_state_<sessionId>.json` when `sessionId` is supplied,
 * otherwise inside workspace-scoped `burnoff_snoozes.json`.
 */
export function grantAskSnoozeAtomicSync(
  {
    sessionId = null,
    detectorId = '*',
    scope = '*',
    count = 1,
    ttlMs = DEFAULT_ALLOW_ONCE_TTL_MS,
    reason = '',
    nowMs = Date.now()
  } = {},
  options = {}
) {
  const grant = normalizeGrantInput({ detectorId, scope, count, ttlMs, reason, nowMs });
  const hasSession = typeof sessionId === 'string' && sessionId.trim().length > 0;
  const targetPath = hasSession ? getBreakerStateFilePath(sessionId, options) : getWorkspaceSnoozeFilePath(options);

  withFileLockSync(
    targetPath,
    () => {
      const prior = readJsonSafe(targetPath, null);
      const base = prior && typeof prior === 'object' ? { ...prior } : {};
      const pruned = pruneExpiredSnoozes(base.snoozes || [], nowMs);
      const nextSnoozes = [...pruned, grant].slice(-MAX_SNOOZES_STORED);
      const next = hasSession
        ? {
            schemaVersion: '1.0.0',
            ...base,
            sessionId: sanitizeBreakerSessionId(sessionId),
            snoozes: nextSnoozes,
            updatedAt: nowMs
          }
        : {
            schemaVersion: '1.0.0',
            ...base,
            snoozes: nextSnoozes,
            updatedAt: nowMs
          };
      atomicWriteJsonSync(targetPath, next, {
        mode: 0o600,
        dirMode: 0o700,
        ...options,
        maxRetries: Math.max(10, Number(options?.maxRetries || 10))
      });
    },
    { onTimeout: 'throw', ...options }
  );

  return {
    ok: true,
    target: hasSession ? 'session' : 'workspace',
    path: targetPath,
    grant
  };
}

/**
 * Lists currently active (non-expired, non-exhausted) snoozes for session and/or workspace.
 */
export function listActiveSnoozes({ sessionId = null, nowMs = Date.now() } = {}, options = {}) {
  const entries = [];
  if (typeof sessionId === 'string' && sessionId.trim().length > 0) {
    const sessPath = getBreakerStateFilePath(sessionId, options);
    const sessDoc = readJsonSafe(sessPath, null);
    for (const entry of pruneExpiredSnoozes(sessDoc?.snoozes || [], nowMs)) {
      entries.push({ ...entry, source: 'session', path: sessPath });
    }
  }
  const wsPath = getWorkspaceSnoozeFilePath(options);
  const wsDoc = readJsonSafe(wsPath, null);
  for (const entry of pruneExpiredSnoozes(wsDoc?.snoozes || [], nowMs)) {
    entries.push({ ...entry, source: 'workspace', path: wsPath });
  }
  return entries;
}

/**
 * Atomically clears snoozes from session and/or workspace stores.
 */
export function clearAskSnoozesAtomicSync({ sessionId = null, detectorId = null } = {}, options = {}) {
  const filterDet = detectorId ? normalizeSnoozeDetectorId(detectorId) : null;
  if (detectorId && !filterDet) {
    throw new Error(`Unsupported detectorId "${detectorId}". Allowed: ${ALLOWED_SNOOZE_DETECTORS.join(', ')}`);
  }

  let clearedCount = 0;
  const targets = [getWorkspaceSnoozeFilePath(options)];
  if (typeof sessionId === 'string' && sessionId.trim().length > 0) {
    targets.unshift(getBreakerStateFilePath(sessionId, options));
  }

  for (const targetPath of targets) {
    if (!fs.existsSync(targetPath)) continue;
    withFileLockSync(
      targetPath,
      () => {
        const prior = readJsonSafe(targetPath, null);
        if (!prior || !Array.isArray(prior.snoozes) || prior.snoozes.length === 0) return;
        const kept =
          !filterDet || filterDet === '*'
            ? []
            : prior.snoozes.filter((e) => normalizeSnoozeDetectorId(e?.detectorId || '*') !== filterDet);
        clearedCount += prior.snoozes.length - kept.length;
        if (kept.length !== prior.snoozes.length) {
          atomicWriteJsonSync(
            targetPath,
            { ...prior, snoozes: kept, updatedAt: Date.now() },
            { mode: 0o600, dirMode: 0o700, ...options, maxRetries: Math.max(10, Number(options?.maxRetries || 10)) }
          );
        }
      },
      { onTimeout: 'throw', ...options }
    );
  }

  return { ok: true, clearedCount };
}

function tryConsumeFromFileSync(filePath, sourceLabel, { detectorId, target = '', nowMs = Date.now() }, options = {}) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  // Quick lock-free pre-check on parsed JSON so non-snoozed files skip lock overhead cleanly
  const quickSnap = readJsonSafe(filePath, null);
  const quickList = pruneExpiredSnoozes(quickSnap?.snoozes || [], nowMs);
  if (!quickList.some((entry) => matchesSnoozeEntry(entry, { detectorId, target, nowMs }))) {
    return null;
  }

  let consumed = null;
  withFileLockSync(
    filePath,
    () => {
      const prior = readJsonSafe(filePath, null);
      if (!prior || typeof prior !== 'object') return;
      const active = pruneExpiredSnoozes(prior.snoozes || [], nowMs);
      const idx = active.findIndex((entry) => matchesSnoozeEntry(entry, { detectorId, target, nowMs }));
      if (idx === -1) return;

      const matchedEntry = { ...active[idx] };
      const nextList = [...active];
      if (matchedEntry.remaining !== null && matchedEntry.remaining !== undefined) {
        const nextRemaining = Number(matchedEntry.remaining) - 1;
        if (nextRemaining <= 0) {
          nextList.splice(idx, 1);
        } else {
          nextList[idx] = { ...matchedEntry, remaining: nextRemaining };
        }
      }

      atomicWriteJsonSync(
        filePath,
        {
          ...prior,
          snoozes: nextList,
          updatedAt: nowMs
        },
        { mode: 0o600, dirMode: 0o700, ...options, maxRetries: Math.max(10, Number(options?.maxRetries || 10)) }
      );
      consumed = matchedEntry;
    },
    options
  );

  return consumed ? { matched: true, source: sourceLabel, grant: consumed } : null;
}

/**
 * Checks session breaker state first and workspace snooze store second for an active grant
 * matching an `ask` verdict. Atomically consumes one use when `remaining` is finite.
 * @param {{ sessionId?: string, detectorId?: string, target?: string, nowMs?: number }} [query]
 * @param {Record<string, any>} [options]
 */
export function consumeMatchingAskSnoozeAtomicSync(
  { sessionId = 'default', detectorId = '*', target = '', nowMs = Date.now() } = {},
  options = {}
) {
  const det = normalizeSnoozeDetectorId(detectorId);
  if (!det || det === '*') {
    return { matched: false };
  }

  if (typeof sessionId === 'string' && sessionId.trim().length > 0) {
    const sessPath = getBreakerStateFilePath(sessionId, options);
    const sessMatch = tryConsumeFromFileSync(sessPath, 'session', { detectorId: det, target, nowMs }, options);
    if (sessMatch) return sessMatch;
  }

  const wsPath = getWorkspaceSnoozeFilePath(options);
  const wsMatch = tryConsumeFromFileSync(wsPath, 'workspace', { detectorId: det, target, nowMs }, options);
  if (wsMatch) return wsMatch;

  return { matched: false };
}

/**
 * Parses a human-readable duration (`15m`, `1h`, `30s`, or bare minutes `15`) into milliseconds.
 * Returns `null` when invalid or non-positive.
 */
export function parseDurationMs(raw = '15m') {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw * 60 * 1000) : null;
  }
  const str = String(raw || '')
    .trim()
    .toLowerCase();
  if (!str) return null;
  const m = str.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = m[2] || 'm';
  const mult = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  return Math.round(val * mult);
}

/**
 * Sets a timed soft pause on non-Ring-0 `ask` gates, read clamps, and coaches for a workspace.
 * Ring-0 hard blocks (`DET-01`/`DET-02` `deny` / `exitCode: 2`) are NEVER paused.
 */
export function setWorkspacePauseAtomicSync(
  { durationMs = DEFAULT_SNOOZE_TTL_MS, reason = '', nowMs = Date.now() } = {},
  options = {}
) {
  const safeMs =
    Number.isFinite(Number(durationMs)) && Number(durationMs) > 0
      ? Math.round(Number(durationMs))
      : DEFAULT_SNOOZE_TTL_MS;
  const targetPath = getWorkspaceSnoozeFilePath(options);
  const pauseRecord = {
    createdAtMs: nowMs,
    expiresAtMs: nowMs + safeMs,
    durationMs: safeMs,
    reason: String(reason || '').trim()
  };

  withFileLockSync(
    targetPath,
    () => {
      const prior = readJsonSafe(targetPath, null);
      const base = prior && typeof prior === 'object' ? { ...prior } : {};
      atomicWriteJsonSync(
        targetPath,
        {
          schemaVersion: '1.0.0',
          ...base,
          softPause: pauseRecord,
          updatedAt: nowMs
        },
        { mode: 0o600, dirMode: 0o700, ...options, maxRetries: Math.max(10, Number(options?.maxRetries || 10)) }
      );
    },
    { onTimeout: 'throw', ...options }
  );

  return { ok: true, path: targetPath, pause: pauseRecord };
}

/**
 * Reads the workspace snooze document once and returns both `softPause` and `modeOverride`.
 * Avoids extra disk reads on hot hook paths.
 */
export function readWorkspaceControlState({ nowMs = Date.now() } = {}, options = {}) {
  const targetPath = getWorkspaceSnoozeFilePath(options);
  const doc = readJsonSafe(targetPath, null);
  const p = doc?.softPause;
  const expiresAtMs = p && typeof p === 'object' ? Number(p.expiresAtMs || 0) : 0;
  const softPause =
    p && typeof p === 'object' && Number.isFinite(expiresAtMs) && expiresAtMs > nowMs
      ? {
          active: true,
          path: targetPath,
          expiresAtMs,
          remainingMs: expiresAtMs - nowMs,
          reason: p.reason || ''
        }
      : { active: false, path: targetPath, expiresAtMs: null, remainingMs: 0 };
  const modeOverride = doc && typeof doc === 'object' ? (doc.modeOverride ?? null) : null;
  return { path: targetPath, softPause, modeOverride, doc };
}

/**
 * Returns the active workspace soft-pause status (`{ active: false }` if absent or expired).
 */
export function getWorkspacePauseStatus({ nowMs = Date.now() } = {}, options = {}) {
  return readWorkspaceControlState({ nowMs }, options).softPause;
}

export function patchWorkspaceControlStateAtomicSync(patcher, options = {}) {
  const targetPath = getWorkspaceSnoozeFilePath(options);
  let nextDoc = null;
  withFileLockSync(
    targetPath,
    () => {
      const prior = readJsonSafe(targetPath, null);
      const base = prior && typeof prior === 'object' ? { ...prior } : {};
      const patched = typeof patcher === 'function' ? patcher(base) : { ...base, ...(patcher || {}) };
      nextDoc = { schemaVersion: '1.0.0', ...base, ...(patched || {}), updatedAt: Date.now() };
      atomicWriteJsonSync(targetPath, nextDoc, {
        mode: 0o600,
        dirMode: 0o700,
        ...options,
        maxRetries: Math.max(10, Number(options?.maxRetries || 10))
      });
    },
    { onTimeout: 'throw', ...options }
  );
  return { ok: true, path: targetPath, doc: nextDoc };
}

/**
 * Atomically sets the workspace mode override (`off` | `coach` | `auto`) inside `burnoff_snoozes.json`.
 * @param {{ mode?: unknown, nowMs?: number }} [input]
 * @param {Record<string, any>} [options]
 */
export function setWorkspaceModeOverrideAtomicSync({ mode = undefined, nowMs = Date.now() } = {}, options = {}) {
  const norm = normalizeModeValue(mode);
  if (!norm.valid || !norm.value) {
    throw new Error(`Invalid Burnoff mode "${mode}". Expected off, coach, or auto.`);
  }
  const targetPath = getWorkspaceSnoozeFilePath(options);
  const overrideRecord = { mode: norm.value, updatedAtMs: nowMs };

  withFileLockSync(
    targetPath,
    () => {
      const prior = readJsonSafe(targetPath, null);
      const base = prior && typeof prior === 'object' ? { ...prior } : {};
      atomicWriteJsonSync(
        targetPath,
        {
          schemaVersion: '1.0.0',
          ...base,
          modeOverride: overrideRecord,
          updatedAt: nowMs
        },
        { mode: 0o600, dirMode: 0o700, ...options, maxRetries: Math.max(10, Number(options?.maxRetries || 10)) }
      );
    },
    { onTimeout: 'throw', ...options }
  );

  return { ok: true, path: targetPath, mode: norm.value };
}

/**
 * Atomically clears any workspace mode override from `burnoff_snoozes.json`.
 */
export function clearWorkspaceModeOverrideAtomicSync(options = {}) {
  const targetPath = getWorkspaceSnoozeFilePath(options);
  if (!fs.existsSync(targetPath)) {
    return { ok: true, cleared: false, path: targetPath };
  }
  let cleared = false;
  withFileLockSync(
    targetPath,
    () => {
      const prior = readJsonSafe(targetPath, null);
      if (!prior || prior.modeOverride === undefined) return;
      cleared = true;
      const next = { ...prior, updatedAt: Date.now() };
      delete next.modeOverride;
      atomicWriteJsonSync(targetPath, next, {
        mode: 0o600,
        dirMode: 0o700,
        ...options,
        maxRetries: Math.max(10, Number(options?.maxRetries || 10))
      });
    },
    { onTimeout: 'throw', ...options }
  );
  return { ok: true, cleared, path: targetPath };
}

/**
 * Clears any active workspace soft pause immediately.
 */
export function clearWorkspacePauseAtomicSync(options = {}) {
  const targetPath = getWorkspaceSnoozeFilePath(options);
  if (!fs.existsSync(targetPath)) {
    return { ok: true, cleared: false, path: targetPath };
  }
  let cleared = false;
  withFileLockSync(
    targetPath,
    () => {
      const prior = readJsonSafe(targetPath, null);
      if (!prior || !prior.softPause) return;
      cleared = true;
      const next = { ...prior, updatedAt: Date.now() };
      delete next.softPause;
      atomicWriteJsonSync(targetPath, next, {
        mode: 0o600,
        dirMode: 0o700,
        ...options,
        maxRetries: Math.max(10, Number(options?.maxRetries || 10))
      });
    },
    { onTimeout: 'throw', ...options }
  );
  return { ok: true, cleared, path: targetPath };
}

export default {
  ALLOWED_SNOOZE_DETECTORS,
  DEFAULT_ALLOW_ONCE_TTL_MS,
  DEFAULT_SNOOZE_TTL_MS,
  normalizeSnoozeDetectorId,
  getWorkspaceSnoozeFilePath,
  pruneExpiredSnoozes,
  matchesSnoozeEntry,
  grantAskSnoozeAtomicSync,
  listActiveSnoozes,
  clearAskSnoozesAtomicSync,
  consumeMatchingAskSnoozeAtomicSync,
  parseDurationMs,
  setWorkspacePauseAtomicSync,
  readWorkspaceControlState,
  getWorkspacePauseStatus,
  clearWorkspacePauseAtomicSync,
  setWorkspaceModeOverrideAtomicSync,
  clearWorkspaceModeOverrideAtomicSync
};
