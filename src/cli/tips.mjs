/**
 * @file src/cli/tips.mjs
 * `burnoff tips [--session <id>] [--json]` CLI command and unread Coach tip counter.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getHomeDir, getWorkspaceStateDir } from '../config/paths.mjs';
import { formatCoachTipMessage, mapRuleToCoachTip, sanitizeTipLabel } from '../guards/coach-tips.mjs';
import { atomicWriteJsonSync } from '../storage/atomic-io.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';
import { readFireLogEntries } from '../storage/fire-log.mjs';

export const TIPS_SEEN_FILENAME = 'coach_tips_seen.json';

export function getTipsSeenPath(cwd = process.cwd(), options = {}) {
  if (typeof options.tipsSeenPath === 'string' && options.tipsSeenPath.trim()) {
    return path.resolve(options.tipsSeenPath.trim());
  }
  const stateDir = options.stateDir
    ? path.resolve(String(options.stateDir))
    : getWorkspaceStateDir(path.resolve(String(cwd || process.cwd())), options.homeDir || null);
  return path.join(stateDir, TIPS_SEEN_FILENAME);
}

export function readTipsSeenAtMs(cwd = process.cwd(), options = {}) {
  try {
    const filePath = getTipsSeenPath(cwd, options);
    if (!fs.existsSync(filePath)) return 0;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const ts = Number(parsed?.tipsSeenAtMs || 0);
    return Number.isFinite(ts) && ts > 0 ? ts : 0;
  } catch (err) {
    noteSuppressed('cli:read_tips_seen', err);
    return 0;
  }
}

export function markCoachTipsSeen({
  cwd = process.cwd(),
  homeDir = null,
  stateDir = null,
  nowMs = Date.now(),
  tipsSeenPath = null
} = {}) {
  try {
    const filePath = getTipsSeenPath(cwd, { homeDir, stateDir, tipsSeenPath });
    const prev = readTipsSeenAtMs(cwd, { homeDir, stateDir, tipsSeenPath });
    const ts = Math.max(prev, Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now());
    atomicWriteJsonSync(filePath, { schemaVersion: '1.0.0', tipsSeenAtMs: ts });
    return ts;
  } catch (err) {
    noteSuppressed('cli:mark_tips_seen', err);
    return 0;
  }
}

function matchesSessionFilter(entrySessionId, filterSessionId) {
  if (!filterSessionId) return true;
  const es = String(entrySessionId || '').trim();
  const fsId = String(filterSessionId || '').trim();
  if (!es || !fsId) return false;
  return es === fsId || es.startsWith(fsId) || fsId.startsWith(es);
}

function resolveTipIdFromEntry(entry) {
  if (typeof entry?.tipId === 'string' && entry.tipId.trim()) {
    return entry.tipId.trim();
  }
  if (entry?.wouldHave) {
    return mapRuleToCoachTip(entry.ruleId, entry.subType);
  }
  return null;
}

function toTipRecord(entry, cwd, index) {
  if (!entry || typeof entry !== 'object') return null;
  const tipId = resolveTipIdFromEntry(entry);
  if (!tipId) return null;
  const estTokens =
    Number.isFinite(Number(entry.estTokens)) && Number(entry.estTokens) > 0 ? Math.round(Number(entry.estTokens)) : 0;
  const target = entry.target ? sanitizeTipLabel(entry.target, cwd, '') : '';
  const values = {
    file: target,
    N: tipId === 'output-too-long' && estTokens <= 0 ? 4000 : estTokens,
    k: entry.tipCount || 3
  };
  const message = formatCoachTipMessage(tipId, values, { cwd });
  if (!message) return null;
  const ts = Number.isFinite(Number(entry.ts)) ? Number(entry.ts) : 0;
  return {
    id: `${tipId}:${ts}:${index}`,
    tipId,
    ts,
    sessionId: String(entry.sessionId || 'default'),
    shown: entry.shown !== false,
    estTokens: estTokens > 0 ? estTokens : null,
    target,
    message
  };
}

/**
 * Lists Coach tips for `--session <id>` or the most recent session with tips, newest first.
 */
export function listCoachTips({ cwd = process.cwd(), homeDir = null, stateDir = null, sessionId = '' } = {}) {
  const absCwd = path.resolve(String(cwd || process.cwd()));
  const entries = readFireLogEntries(absCwd, { homeDir, stateDir });
  const mapped = entries.map((e, idx) => toTipRecord(e, absCwd, idx)).filter(Boolean);
  if (mapped.length === 0) {
    return { sessionId: sessionId || null, tips: [] };
  }

  let activeSessionId = String(sessionId || '').trim();
  if (!activeSessionId) {
    let latest = mapped[0];
    for (const item of mapped) {
      if (item.ts >= latest.ts) latest = item;
    }
    activeSessionId = latest.sessionId;
  }

  const tips = mapped
    .filter((item) => matchesSessionFilter(item.sessionId, activeSessionId))
    .sort((a, b) => b.ts - a.ts);
  return { sessionId: activeSessionId, tips };
}

/**
 * Counts unread mapped Coach fire-log entries newer than the persisted `tipsSeenAtMs` watermark.
 */
export function readUnreadCoachTipCount({
  cwd = process.cwd(),
  homeDir = null,
  stateDir = null,
  sessionId = '',
  tipsSeenPath = null
} = {}) {
  try {
    const absCwd = path.resolve(String(cwd || process.cwd()));
    const seenAtMs = readTipsSeenAtMs(absCwd, { homeDir, stateDir, tipsSeenPath });
    const entries = readFireLogEntries(absCwd, { homeDir, stateDir });
    let count = 0;
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const tipId = resolveTipIdFromEntry(entry);
      if (!tipId) continue;
      if (sessionId && !matchesSessionFilter(entry.sessionId, sessionId)) continue;
      const ts = Number(entry.ts || 0);
      if (ts > seenAtMs) count += 1;
    }
    return count;
  } catch (err) {
    noteSuppressed('cli:unread_coach_tip_count', err);
    return 0;
  }
}

/**
 * Executes `burnoff tips [--session <id>] [--json]` and returns a process exit code.
 */
export function runTipsCommand(flags = {}, io = { stdout: process.stdout, stderr: process.stderr }) {
  const cwd = path.resolve(String(flags.cwd || process.cwd()));
  const homeDir = flags.home ? path.resolve(String(flags.home)) : getHomeDir();
  const stateDir = typeof flags.stateDir === 'string' && flags.stateDir.trim() ? path.resolve(flags.stateDir) : null;
  const sessionId = typeof flags.session === 'string' ? flags.session.trim() : '';
  const result = listCoachTips({ cwd, homeDir, stateDir, sessionId });

  if (flags.json) {
    io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }

  const maxTipTs = result.tips.reduce((max, t) => Math.max(max, Number(t.ts || 0)), 0);
  markCoachTipsSeen({ cwd, homeDir, stateDir, nowMs: Math.max(Date.now(), maxTipTs) });

  if (result.tips.length === 0) {
    io.stdout.write('No Coach tips yet for this session.\n');
    return 0;
  }

  const lines = result.tips.map((t) =>
    t.estTokens ? `- ${t.message} (about ${t.estTokens.toLocaleString('en-US')} tokens)` : `- ${t.message}`
  );
  io.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

export default {
  TIPS_SEEN_FILENAME,
  getTipsSeenPath,
  listCoachTips,
  markCoachTipsSeen,
  readTipsSeenAtMs,
  readUnreadCoachTipCount,
  runTipsCommand
};
