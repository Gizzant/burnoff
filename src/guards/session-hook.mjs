/**
 * @file src/guards/session-hook.mjs
 * Session lifecycle handler for Claude Code `SessionStart` and `PreCompact` hooks.
 * Invalidates stale per-session read snapshots (`read_snapshots_<sid>.json`) across compaction,
 * resume, clear, and startup, and emits a 1-line last-session savings receipt on `SessionStart`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getHomeDir } from '../config/paths.mjs';
import { classifyLedgerBucket, LEDGER_BUCKETS, readLedgerEntries } from '../storage/ledger.mjs';
import { getReadSnapFilePath } from './read-clamp.mjs';

function normalizeCwdKey(cwdPath = '') {
  const raw = String(cwdPath || '').trim();
  if (!raw) return '';
  return path.resolve(raw).replace(/\\/g, '/').toLowerCase();
}

function formatTokenCount(tokens) {
  const n = Math.max(0, Math.round(Number(tokens) || 0));
  if (n >= 1000) {
    return `~${(n / 1000).toFixed(1)}k tokens`;
  }
  return `~${n} tokens`;
}

/**
 * Deletes the cached read-interval snapshot file for `sessionId` so post-compaction,
 * resumed, or cleared sessions start with a fresh view of loaded file intervals.
 */
export function invalidateReadSnapshots(cwd, sessionId = 'default', options = {}) {
  if (!cwd) return { removed: false, path: null };
  const sid = String(sessionId || 'default').trim() || 'default';
  const snapPath = getReadSnapFilePath(cwd, sid, options);
  if (!snapPath) return { removed: false, path: null };

  try {
    if (fs.existsSync(snapPath)) {
      fs.unlinkSync(snapPath);
      return { removed: true, path: snapPath };
    }
    return { removed: false, path: snapPath };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      // ignore: snapshot file already absent
      return { removed: false, path: snapPath };
    }
    void err; // ignore: fail-open snapshot invalidation
    return { removed: false, path: snapPath };
  }
}

/**
 * Summarizes the most recent prior session's Burnoff guard activity from the ledger into a single
 * concise status line for the `SessionStart` `systemMessage`, or `null` when nothing occurred.
 */
export function buildLastSessionReceipt(cwd, currentSessionId = '', options = {}) {
  const homeDir = options.homeDir || getHomeDir(options);
  const allEntries = readLedgerEntries({
    ...options,
    homeDir
  });
  if (!Array.isArray(allEntries) || allEntries.length === 0) {
    return null;
  }

  const curSid = String(currentSessionId || '').trim();
  const normCwd = cwd ? normalizeCwdKey(cwd) : '';
  const sessions = new Map();

  for (const entry of allEntries) {
    if (!entry || typeof entry !== 'object') continue;
    const sid = String(entry.sessionId || '').trim();
    if (!sid || (curSid && sid === curSid)) continue;
    if (normCwd && entry.cwd && normalizeCwdKey(entry.cwd) !== normCwd) continue;

    let agg = sessions.get(sid);
    if (!agg) {
      agg = {
        sessionId: sid,
        latestTs: 0,
        readsBounded: 0,
        loopsStopped: 0,
        guardsBlocked: 0,
        tokensNotLoaded: 0
      };
      sessions.set(sid, agg);
    }
    const ts = Number(entry.timestamp || 0);
    if (Number.isFinite(ts) && ts > agg.latestTs) {
      agg.latestTs = ts;
    }

    const cat = String(entry.category || '').trim().toUpperCase();
    const detectorId = String(entry.detectorId || '').trim().toUpperCase();
    if (cat === 'BOUNDED_READ_ENFORCED' || cat === 'READ_CLAMPED') {
      agg.readsBounded += 1;
    } else if (
      cat === 'LOOP_TURN_PREVENTED' ||
      cat === 'DET_04_LOOP_BREAKER' ||
      (cat === 'RING0_VIOLATION_BLOCKED' && detectorId === 'DET-04')
    ) {
      agg.loopsStopped += 1;
    } else if (
      cat === 'RING0_VIOLATION_BLOCKED' ||
      cat === 'SUBAGENT_FANOUT_BLOCKED' ||
      cat === 'SCOPE_QUOTA_BRAKE'
    ) {
      agg.guardsBlocked += 1;
    }

    if (classifyLedgerBucket(entry) === LEDGER_BUCKETS.AVOIDED_WRITE) {
      agg.tokensNotLoaded += Math.max(0, Math.round(Number(entry.savedTokens || 0)));
    }
  }

  const candidates = [...sessions.values()]
    .filter(
      (s) =>
        s.readsBounded > 0 ||
        s.loopsStopped > 0 ||
        s.guardsBlocked > 0 ||
        s.tokensNotLoaded > 0
    )
    .sort((a, b) => b.latestTs - a.latestTs);

  if (candidates.length === 0) {
    return null;
  }

  const latest = candidates[0];
  const parts = [];
  if (latest.readsBounded > 0) {
    parts.push(`${latest.readsBounded} read${latest.readsBounded === 1 ? '' : 's'} bounded`);
  }
  if (latest.loopsStopped > 0) {
    parts.push(`${latest.loopsStopped} loop${latest.loopsStopped === 1 ? '' : 's'} stopped`);
  }
  if (latest.guardsBlocked > 0) {
    parts.push(`${latest.guardsBlocked} guard${latest.guardsBlocked === 1 ? '' : 's'} blocked`);
  }

  const tokPart =
    latest.tokensNotLoaded > 0
      ? `${formatTokenCount(latest.tokensNotLoaded)} kept out of context`
      : '';

  if (parts.length > 0 && tokPart) {
    return `Burnoff: Last session — ${parts.join(', ')} (${tokPart})`;
  }
  if (parts.length > 0) {
    return `Burnoff: Last session — ${parts.join(', ')}`;
  }
  if (tokPart) {
    return `Burnoff: Last session — ${tokPart}`;
  }
  return null;
}

/**
 * Evaluates a `SessionStart` or `PreCompact` lifecycle hook payload.
 */
export function runSessionLifecycleHook(event = {}, options = {}) {
  const hookEventName = String(
    event.hook_event_name || event.hookEventName || options.hookEventName || ''
  ).trim();
  const source = String(event.source || options.source || '').trim().toLowerCase();
  const sessionId = String(event.session_id || event.sessionId || options.sessionId || 'default');
  const cwd = path.resolve(String(event.cwd || options.cwd || process.cwd()));

  const invalidated = invalidateReadSnapshots(cwd, sessionId, options);
  const isCompactEvent = /^PreCompact$/i.test(hookEventName) || source === 'compact';

  if (isCompactEvent) {
    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
      invalidated
    };
  }

  const receipt = buildLastSessionReceipt(cwd, sessionId, options);
  if (!receipt) {
    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
      invalidated
    };
  }

  return {
    exitCode: 0,
    stdout: JSON.stringify({ systemMessage: receipt }),
    stderr: '',
    systemMessage: receipt,
    invalidated
  };
}

export default {
  invalidateReadSnapshots,
  buildLastSessionReceipt,
  runSessionLifecycleHook
};
