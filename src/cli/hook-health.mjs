/**
 * @file src/cli/hook-health.mjs
 * Read-only 7-day Burnoff hook health audit across Claude Code transcript attachments,
 * opt-in hook trace logs, and Antigravity conversation SQLite DBs (`burnoff doctor`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { getHomeDir, hasNativeNodeSqlite } from '../config/paths.mjs';
import { getDatabaseSyncClass } from '../storage/sqlite-client.mjs';
import { readBoundedTailUtf8 } from '../storage/jsonl-parser.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';

const HOOK_HEALTH_MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024;

export const BURNOFF_COMMAND_RE =
  /hooks[\\/](?:pre-tool-use|post-tool-use|session-lifecycle)\.mjs|burnoff-hook-shim\.mjs|hook-shim\.mjs|\bburnoff\b/i;

/**
 * Returns true when a hook command or error string belongs to Burnoff.
 */
export function isBurnoffHookCommand(command = '') {
  return BURNOFF_COMMAND_RE.test(String(command || ''));
}

function readVarintNumber(buf, startOffset, endOffset) {
  let result = 0;
  let shift = 0;
  let offset = startOffset;
  while (offset < endOffset) {
    const byte = buf[offset++];
    if (shift < 49) {
      result += (byte & 0x7f) * 2 ** shift;
    }
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: offset, ok: true };
    }
    shift += 7;
    if (shift > 63) {
      return { value: 0, nextOffset: endOffset, ok: false };
    }
  }
  return { value: 0, nextOffset: endOffset, ok: false };
}

function extractProtobufFieldBytes(rawBlob, targetField = 2) {
  if (!rawBlob) return null;
  const buf = Buffer.isBuffer(rawBlob)
    ? rawBlob
    : rawBlob instanceof Uint8Array
      ? Buffer.from(rawBlob.buffer, rawBlob.byteOffset, rawBlob.byteLength)
      : null;
  if (!buf || buf.length === 0) return null;

  let offset = 0;
  const endOffset = buf.length;
  while (offset < endOffset) {
    const tagRes = readVarintNumber(buf, offset, endOffset);
    if (!tagRes.ok || tagRes.value <= 0) break;
    offset = tagRes.nextOffset;
    const fieldNumber = Math.floor(tagRes.value / 8);
    const wireType = tagRes.value % 8;

    if (wireType === 0) {
      const valRes = readVarintNumber(buf, offset, endOffset);
      if (!valRes.ok) break;
      offset = valRes.nextOffset;
    } else if (wireType === 1) {
      offset += 8;
    } else if (wireType === 2) {
      const lenRes = readVarintNumber(buf, offset, endOffset);
      if (!lenRes.ok) break;
      const start = lenRes.nextOffset;
      const stop = Math.min(endOffset, start + lenRes.value);
      if (fieldNumber === targetField) {
        return buf.subarray(start, stop);
      }
      offset = stop;
    } else if (wireType === 5) {
      offset += 4;
    } else {
      break;
    }
  }
  return null;
}

/**
 * Scans one Claude Code JSONL transcript's lines for Burnoff hook `attachment` entries.
 */
export function scanClaudeTranscriptHooks(lines = []) {
  const out = { runs: 0, errors: 0, byEvent: {}, errorSamples: [], durationsMs: [] };
  for (const line of lines) {
    if (!line || !line.includes('"attachment"')) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (err) {
      noteSuppressed('cli:hook_health_parse_transcript_line', err);
      continue;
    }
    const att = obj?.attachment;
    if (obj?.type !== 'attachment' || !att || !String(att.type || '').startsWith('hook_')) {
      continue;
    }
    if (att.type === 'hook_additional_context') continue;
    if (!isBurnoffHookCommand(att.command)) continue;

    out.runs += 1;
    const ev = String(att.hookName || att.hookEvent || 'unknown');
    out.byEvent[ev] = (out.byEvent[ev] || 0) + 1;
    if (Number.isFinite(Number(att.durationMs))) {
      out.durationsMs.push(Number(att.durationMs));
    }
    const failed = att.type !== 'hook_success' || (att.exitCode !== undefined && Number(att.exitCode) !== 0);
    if (failed) {
      out.errors += 1;
      if (out.errorSamples.length < 3) {
        const snippet = String(att.stderr || att.content || att.type)
          .replace(/\s+/g, ' ')
          .slice(0, 160);
        out.errorSamples.push(`${ev}: ${snippet}`);
      }
    }
  }
  return out;
}

/**
 * Scans Burnoff opt-in hook trace JSONL lines for pass-through, active, and error invocations.
 */
export function scanBurnoffHookTrace(lines = []) {
  const out = { runs: 0, errors: 0, passThroughs: 0, active: 0, byEvent: {}, errorSamples: [] };
  for (const line of lines) {
    const trimmed = String(line || '').trim();
    if (!trimmed) continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch (err) {
      noteSuppressed('cli:hook_health_parse_trace_line', err);
      continue;
    }
    if (!rec || typeof rec !== 'object' || typeof rec.event !== 'string' || !rec.event.trim()) {
      continue;
    }
    out.runs += 1;
    const ev = rec.tool ? `${rec.event}:${rec.tool}` : String(rec.event);
    out.byEvent[ev] = (out.byEvent[ev] || 0) + 1;
    const outcome = String(rec.outcome || 'pass_through');
    const code = rec.exitCode !== undefined ? Number(rec.exitCode) : 0;
    const hasUnexpectedExitCode = rec.exitCode !== undefined && Number.isFinite(code) && code !== 0 && code !== 2;

    if (outcome === 'pass_through' && !hasUnexpectedExitCode) {
      out.passThroughs += 1;
    } else if (outcome === 'error' || hasUnexpectedExitCode) {
      out.errors += 1;
      if (out.errorSamples.length < 3) {
        const msg = String(rec.error || (hasUnexpectedExitCode ? `exit_${code}` : 'hook_error')).slice(0, 160);
        out.errorSamples.push(`${ev}: ${msg}`);
      }
    } else {
      out.active += 1;
    }
  }
  return out;
}

/**
 * Merges transcript attachment hook stats with opt-in trace stats without double-counting.
 */
export function mergeHookRunStats(transcriptStats, traceStats) {
  if (!transcriptStats && !traceStats) return null;
  const tBy = transcriptStats?.byEvent || {};
  const trBy = traceStats?.byEvent || {};
  const byEvent = {};
  for (const k of new Set([...Object.keys(tBy), ...Object.keys(trBy)])) {
    byEvent[k] = Math.max(Number(tBy[k] || 0), Number(trBy[k] || 0));
  }
  const transcriptRuns = Number(transcriptStats?.runs || 0);
  const traceRuns = Number(traceStats?.runs || 0);
  const byEventSum = Object.values(byEvent).reduce((a, b) => a + b, 0);
  const runs = Math.max(transcriptRuns, traceRuns, byEventSum);
  const errors = Math.max(Number(transcriptStats?.errors || 0), Number(traceStats?.errors || 0));
  const errorSamples = [];
  const seenErrs = new Set();
  for (const s of [...(transcriptStats?.errorSamples || []), ...(traceStats?.errorSamples || [])]) {
    if (errorSamples.length >= 3) break;
    if (!seenErrs.has(s)) {
      seenErrs.add(s);
      errorSamples.push(s);
    }
  }
  return {
    runs,
    errors,
    byEvent,
    errorSamples,
    transcriptRuns,
    traceRuns,
    passThroughRuns: Number(traceStats?.passThroughs || 0)
  };
}

function median(xs) {
  if (!xs.length) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function listRecentFiles(dirs, ext, sinceMs, limit) {
  const dirList = Array.isArray(dirs) ? dirs : [dirs];
  const found = [];
  const seen = new Set();
  const walk = (d, depth) => {
    if (!d || !fs.existsSync(d)) return;
    let ents;
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch (err) {
      noteSuppressed('cli:hook_health_readdir', err);
      return;
    }
    for (const e of ents) {
      const full = path.resolve(d, e.name);
      if (e.isDirectory() && depth < 2) {
        walk(full, depth + 1);
      } else if (e.isFile() && e.name.toLowerCase().endsWith(ext) && !seen.has(full)) {
        seen.add(full);
        try {
          const m = fs.statSync(full).mtimeMs;
          if (m >= sinceMs) found.push({ file: full, mtimeMs: m });
        } catch (err) {
          noteSuppressed('cli:hook_health_stat_file', err);
        }
      }
    }
  };
  for (const dir of dirList) {
    walk(dir, 0);
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
}

/**
 * Scans Antigravity conversation SQLite DBs strictly read-only for failed Burnoff hook executions.
 */
export function scanAntigravityHookFailures({
  dir = null,
  dirs = null,
  sinceMs = 0,
  DatabaseSyncClass = null,
  limit = 200
} = {}) {
  const out = { databases: 0, failures: 0, errorSamples: [] };
  const targetDirs = Array.isArray(dirs) ? dirs : dir ? [dir] : [];
  if (!DatabaseSyncClass || targetDirs.length === 0) return out;

  for (const { file } of listRecentFiles(targetDirs, '.db', sinceMs, limit)) {
    let db = null;
    try {
      db = new DatabaseSyncClass(file, { readOnly: true });
      try {
        db.exec?.('PRAGMA busy_timeout = 3000;');
      } catch (err) {
        noteSuppressed('cli:hook_health_sqlite_pragma', err);
      }
      out.databases += 1;
      const rows = db.prepare('SELECT error_details FROM steps WHERE status = 7 AND error_details IS NOT NULL').all();
      for (const row of rows) {
        const fieldBytes = extractProtobufFieldBytes(row.error_details, 2);
        const msg = fieldBytes
          ? Buffer.from(fieldBytes).toString('utf8')
          : typeof row.error_details === 'string'
            ? row.error_details
            : '';
        if (!msg || !/hook/i.test(msg) || /denied by (?:a )?pre-tool hook/i.test(msg) || !isBurnoffHookCommand(msg)) {
          continue;
        }
        out.failures += 1;
        if (out.errorSamples.length < 3) {
          out.errorSamples.push(msg.replace(/\s+/g, ' ').slice(0, 160));
        }
      }
    } catch (err) {
      noteSuppressed('cli:hook_health_scan_sqlite_db', err);
    } finally {
      try {
        db?.close();
      } catch (err) {
        noteSuppressed('cli:hook_health_close_sqlite_db', err);
      }
    }
  }
  return out;
}

/**
 * Audits Burnoff hook execution health over the past `days` (default 7) across Claude Code and Antigravity.
 */
export function checkHookHealth({
  homeDir = getHomeDir(),
  days = 7,
  claudeProjectsDir = null,
  conversationsDir = null,
  DatabaseSyncClass = undefined,
  maxTranscripts = 30
} = {}) {
  const windowDays = Math.max(1, Number(days) || 7);
  const sinceMs = Date.now() - windowDays * 86_400_000;
  const ccDir = claudeProjectsDir || path.join(homeDir, '.claude', 'projects');
  const files = fs.existsSync(ccDir) ? listRecentFiles(ccDir, '.jsonl', sinceMs, maxTranscripts) : [];
  const cc = {
    sessions: files.length,
    sessionsWithBurnoff: 0,
    runs: 0,
    errors: 0,
    byEvent: {},
    errorSamples: [],
    medianDurationMs: null,
    postToolFailureSeen: false,
    postToolFailureWarning: false
  };
  const durations = [];

  for (const { file } of files) {
    let lines;
    try {
      lines = readBoundedTailUtf8(file, HOOK_HEALTH_MAX_TRANSCRIPT_BYTES).split(/\r?\n/);
    } catch (err) {
      noteSuppressed('cli:hook_health_read_transcript_tail', err);
      continue;
    }
    const stats = scanClaudeTranscriptHooks(lines);
    if (stats.runs > 0) cc.sessionsWithBurnoff += 1;
    cc.runs += stats.runs;
    cc.errors += stats.errors;
    for (const [k, v] of Object.entries(stats.byEvent)) {
      cc.byEvent[k] = (cc.byEvent[k] || 0) + v;
    }
    for (const errSample of stats.errorSamples) {
      if (cc.errorSamples.length < 3) cc.errorSamples.push(errSample);
    }
    durations.push(...stats.durationsMs);
  }
  cc.medianDurationMs = median(durations);
  cc.postToolFailureSeen = Boolean(
    Object.entries(cc.byEvent).some(([k, count]) => /^PostToolUseFailure$/i.test(k) && count > 0)
  );
  cc.postToolFailureWarning = cc.runs > 0 && !cc.postToolFailureSeen;

  const DbCtor =
    DatabaseSyncClass === undefined ? (hasNativeNodeSqlite() ? getDatabaseSyncClass() : null) : DatabaseSyncClass;

  const agDirs = conversationsDir
    ? [conversationsDir]
    : [
        path.join(homeDir, '.gemini', 'antigravity', 'conversations'),
        path.join(homeDir, '.gemini', 'antigravity-cli', 'conversations'),
        path.join(homeDir, '.gemini', 'antigravity-ide', 'conversations')
      ];
  const ag = scanAntigravityHookFailures({
    dirs: agDirs,
    sinceMs,
    DatabaseSyncClass: DbCtor
  });

  const statusFor = (sessions, ran, errors) =>
    errors > 0 ? 'WARN' : ran > 0 ? 'OK' : sessions > 0 ? 'NOT_SEEN' : 'NO_DATA';

  return {
    days: windowDays,
    claudeCode: {
      ...cc,
      status: statusFor(cc.sessions, cc.runs, cc.errors)
    },
    antigravity: {
      ...ag,
      status: ag.failures > 0 ? 'WARN' : ag.databases > 0 ? 'OK' : 'NO_DATA'
    }
  };
}

/**
 * Formats 7-day hook health audit lines for `formatDoctorReport()`.
 */
export function formatHookHealthLines(health) {
  if (!health || typeof health !== 'object') return [];
  const badge = (s) => (s === 'OK' ? 'PASS' : s === 'NO_DATA' ? 'INFO' : 'WARN');
  const cc = health.claudeCode || {};
  const ag = health.antigravity || {};
  const lines = [];

  const eventParts = Object.entries(cc.byEvent || {})
    .filter(([, count]) => Number(count) > 0)
    .map(([ev, count]) => `${ev}=${count}`);
  const eventSuffix = eventParts.length > 0 ? ` [${eventParts.join(', ')}]` : '';

  const ccDetail =
    cc.status === 'NO_DATA'
      ? `no Claude Code sessions in the last ${health.days}d`
      : cc.status === 'NOT_SEEN'
        ? `${cc.sessions} recent session(s), no Burnoff hook run recorded; run \`npx burnoff init --client claude\``
        : `${cc.runs} hook run(s) in ${cc.sessionsWithBurnoff}/${cc.sessions} session(s), ${cc.errors} error(s)${cc.medianDurationMs !== null ? `, median ${cc.medianDurationMs} ms` : ''}${eventSuffix}`;
  lines.push(`  Hook Audit CC : [${badge(cc.status)}] ${ccDetail}`);

  if (cc.postToolFailureWarning) {
    lines.push('    - [WARN] PostToolUseFailure not seen in recent hook runs (verify PostToolUseFailure wiring)');
  }
  for (const sample of cc.errorSamples || []) {
    lines.push(`    - ${sample}`);
  }

  const agDetail =
    ag.status === 'NO_DATA'
      ? `no Antigravity conversations in the last ${health.days}d`
      : `${ag.failures} Burnoff hook failure(s) in ${ag.databases} conversation(s)`;
  lines.push(`  Hook Audit AG : [${badge(ag.status)}] ${agDetail}`);
  for (const sample of ag.errorSamples || []) {
    lines.push(`    - ${sample}`);
  }

  return lines;
}

export default {
  BURNOFF_COMMAND_RE,
  isBurnoffHookCommand,
  scanClaudeTranscriptHooks,
  scanBurnoffHookTrace,
  mergeHookRunStats,
  scanAntigravityHookFailures,
  checkHookHealth,
  formatHookHealthLines
};
