/**
 * @file src/storage/diagnostics.mjs
 * Fail-open suppressed error counters and capped local diagnostics log (`~/.burnoff/diagnostics.jsonl`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { getBurnoffHomeDir } from '../config/paths.mjs';

export const EXPECTED_BENIGN_ERROR_CODES = Object.freeze(new Set(['ENOENT', 'EEXIST', 'ESRCH', 'ENOTDIR']));
export const DIAGNOSTICS_MAX_BYTES = 256 * 1024;
const DIAGNOSTICS_MAX_READ_BYTES = 512 * 1024;
const DIAGNOSTICS_FILENAME = 'diagnostics.jsonl';
const DIAGNOSTICS_ROTATED_FILENAME = 'diagnostics.1.jsonl';

/** @type {Map<string, { count: number, lastCode: string | null, lastMessage: string, lastAtMs: number }>} */
const suppressedBySite = new Map();

/**
 * @param {string | null} [homeDir]
 * @returns {string}
 */
export function getDiagnosticsLogPath(homeDir = null) {
  return path.join(getBurnoffHomeDir(homeDir), DIAGNOSTICS_FILENAME);
}

/**
 * @param {string} logPath
 * @param {number} maxBytes
 */
function rotateDiagnosticsIfNeeded(logPath, maxBytes) {
  if (!fs.existsSync(logPath)) return;
  const st = fs.statSync(logPath);
  if (st.size < maxBytes) return;
  const rotatedPath = path.join(path.dirname(logPath), DIAGNOSTICS_ROTATED_FILENAME);
  if (fs.existsSync(rotatedPath)) {
    fs.unlinkSync(rotatedPath);
  }
  fs.renameSync(logPath, rotatedPath);
}

/**
 * @param {string} logPath
 * @param {Record<string, any>} record
 * @param {number} maxBytes
 */
function appendDiagnosticsRecord(logPath, record, maxBytes) {
  const parentDir = path.dirname(logPath);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  rotateDiagnosticsIfNeeded(logPath, maxBytes);
  const fd = fs.openSync(logPath, 'a', 0o600);
  try {
    fs.writeSync(fd, `${JSON.stringify(record)}\n`, undefined, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Records a suppressed error from a fail-open path without ever throwing.
 * Writes to `diagnostics.jsonl` (`0600`) only when `BURNOFF_DEBUG=1` or the error code is
 * outside the expected-absence allowlist (`ENOENT`, `EEXIST`, `ESRCH`, `ENOTDIR`).
 * @param {string} site
 * @param {unknown} err
 * @param {Record<string, any>} [options]
 */
export function noteSuppressed(site, err, options = {}) {
  try {
    const key = String(site || 'unknown').trim() || 'unknown';
    /** @type {any} */
    const errObj = err && typeof err === 'object' ? err : null;
    const code = errObj && typeof errObj.code === 'string' ? errObj.code : null;
    const rawMsg = errObj && typeof errObj.message === 'string' ? errObj.message : String(err ?? 'unknown error');
    const message = rawMsg.replace(/[\r\n]+/g, ' ').slice(0, 240);
    const nowMs = Date.now();

    const prev = suppressedBySite.get(key);
    if (prev) {
      prev.count += 1;
      prev.lastCode = code;
      prev.lastMessage = message;
      prev.lastAtMs = nowMs;
    } else {
      suppressedBySite.set(key, { count: 1, lastCode: code, lastMessage: message, lastAtMs: nowMs });
    }

    if (options.persist === false) return;
    const debugEnabled = globalThis.process?.env?.BURNOFF_DEBUG === '1';
    const isExpectedBenign = Boolean(code && EXPECTED_BENIGN_ERROR_CODES.has(code));
    if (!debugEnabled && isExpectedBenign) return;

    const logPath =
      typeof options.logPath === 'string' && options.logPath.trim()
        ? options.logPath.trim()
        : getDiagnosticsLogPath(options.homeDir || null);
    const maxBytes =
      Number.isFinite(Number(options.maxBytes)) && Number(options.maxBytes) > 0
        ? Number(options.maxBytes)
        : DIAGNOSTICS_MAX_BYTES;
    appendDiagnosticsRecord(logPath, { ts: nowMs, site: key, code, message }, maxBytes);
  } catch {
    // intentional fail-safe boundary: diagnostics sink must never throw into callers
    return;
  }
}

/**
 * Returns a snapshot of in-memory suppressed error counts grouped by site.
 * @returns {{ total: number, bySite: Record<string, { count: number, lastCode: string | null, lastMessage: string, lastAtMs: number }> }}
 */
export function getSuppressedDiagnosticsSnapshot() {
  /** @type {Record<string, { count: number, lastCode: string | null, lastMessage: string, lastAtMs: number }>} */
  const bySite = {};
  let total = 0;
  for (const [site, entry] of [...suppressedBySite.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    bySite[site] = { ...entry };
    total += entry.count;
  }
  return { total, bySite };
}

/**
 * Reads persisted diagnostics counts from `diagnostics.jsonl` (and `.1.jsonl` if present).
 * @param {Record<string, any>} [options]
 * @returns {{ total: number, bySite: Record<string, number>, logPath: string }}
 */
export function readPersistedDiagnosticsSummary(options = {}) {
  const logPath =
    typeof options.logPath === 'string' && options.logPath.trim()
      ? options.logPath.trim()
      : getDiagnosticsLogPath(options.homeDir || null);
  /** @type {Record<string, number>} */
  const bySite = {};
  let total = 0;

  for (const candidate of [path.join(path.dirname(logPath), DIAGNOSTICS_ROTATED_FILENAME), logPath]) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const st = fs.statSync(candidate);
      if (!st.isFile() || st.size === 0) continue;
      const raw =
        st.size <= DIAGNOSTICS_MAX_READ_BYTES
          ? fs.readFileSync(candidate, 'utf8')
          : fs.readFileSync(candidate, 'utf8').slice(-DIAGNOSTICS_MAX_READ_BYTES);
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          const site = String(parsed?.site || 'unknown');
          bySite[site] = (bySite[site] || 0) + 1;
          total += 1;
        } catch (parseErr) {
          if (!(parseErr instanceof SyntaxError)) throw parseErr;
        }
      }
    } catch (err) {
      /** @type {any} */
      const errObj = err;
      if (errObj?.code !== 'ENOENT') {
        noteSuppressed('diagnostics:readSummary', err, { persist: false });
      }
    }
  }
  return { total, bySite, logPath };
}

export function resetSuppressedDiagnostics() {
  suppressedBySite.clear();
}

export default {
  EXPECTED_BENIGN_ERROR_CODES,
  DIAGNOSTICS_MAX_BYTES,
  getDiagnosticsLogPath,
  noteSuppressed,
  getSuppressedDiagnosticsSnapshot,
  readPersistedDiagnosticsSummary,
  resetSuppressedDiagnostics
};
