/**
 * @file src/guards/compaction-baton.mjs
 * Bounded `PreCompact` -> post-compaction `STATE` baton (`BO-CMP-01`) stored under Burnoff's
 * per-workspace state directory (`~/.burnoff/state/<wshash>/baton_<sid>.json`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { getWorkspaceStateDir } from '../config/paths.mjs';
import { atomicWriteFileSync } from '../storage/atomic-io.mjs';
import { sanitizeBreakerSessionId } from './loop-breaker.mjs';

export const DEFAULT_BATON_MAX_BYTES = 2048;
export const DEFAULT_BATON_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function getCompactionBatonPath(cwd, sessionId = 'default', options = {}) {
  if (options.batonPath) return path.resolve(String(options.batonPath));
  const resolvedCwd = cwd ? path.resolve(String(cwd)) : process.cwd();
  const sid = sanitizeBreakerSessionId(sessionId);
  return path.join(getWorkspaceStateDir(resolvedCwd, options.homeDir || null), `baton_${sid}.json`);
}

function normalizeStringList(items, maxItems, maxItemLen) {
  if (!Array.isArray(items)) return [];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const clean = String(item || '').trim().replace(/\s+/g, ' ').slice(0, maxItemLen);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

function serializeBoundedBaton(record, maxBytes = DEFAULT_BATON_MAX_BYTES) {
  const limit = Math.max(512, Number(maxBytes) || DEFAULT_BATON_MAX_BYTES);
  const candidate = { ...record };
  let serialized = JSON.stringify(candidate);
  if (Buffer.byteLength(serialized, 'utf8') <= limit) {
    return serialized;
  }

  candidate.activeConstraints = [...(candidate.activeConstraints || [])];
  candidate.recentEditedFiles = [...(candidate.recentEditedFiles || [])];

  while (Buffer.byteLength(serialized, 'utf8') > limit && candidate.activeConstraints.length > 0) {
    candidate.activeConstraints.pop();
    serialized = JSON.stringify(candidate);
  }
  while (Buffer.byteLength(serialized, 'utf8') > limit && candidate.recentEditedFiles.length > 0) {
    candidate.recentEditedFiles.pop();
    serialized = JSON.stringify(candidate);
  }
  if (Buffer.byteLength(serialized, 'utf8') > limit && candidate.recentErrorSignature) {
    candidate.recentErrorSignature = candidate.recentErrorSignature.slice(0, 64);
    serialized = JSON.stringify(candidate);
  }
  if (Buffer.byteLength(serialized, 'utf8') > limit) {
    candidate.recentErrorSignature = '';
    serialized = JSON.stringify(candidate);
  }
  return serialized;
}

/**
 * Formats a compact, <= 1,500-char `[Burnoff BO-CMP-01 Compaction Baton]` summary block.
 */
export function formatCompactionBatonContext(baton = {}) {
  if (!baton || typeof baton !== 'object') return '';
  const metaParts = [];
  if (baton.model) metaParts.push(`model=${baton.model}`);
  if (baton.effort) metaParts.push(`effort=${baton.effort}`);
  if (baton.cacheTtlTier) metaParts.push(`ttl=${baton.cacheTtlTier}`);
  if (Number(baton.promptTokens || 0) > 0) {
    metaParts.push(`preCompactTokens=${Math.round(Number(baton.promptTokens))}`);
  }

  const lines = [
    `[Burnoff BO-CMP-01 Compaction Baton] State restored (${metaParts.join(', ') || 'active session'}):`
  ];
  if (Array.isArray(baton.recentEditedFiles) && baton.recentEditedFiles.length > 0) {
    lines.push(`- Edited files: ${baton.recentEditedFiles.join(', ')}`);
  }
  if (baton.recentErrorSignature) {
    lines.push(`- Last error signature: ${baton.recentErrorSignature}`);
  }
  if (Array.isArray(baton.activeConstraints) && baton.activeConstraints.length > 0) {
    lines.push(`- Active constraints: ${baton.activeConstraints.join(' | ')}`);
  }
  const text = lines.join('\n');
  return text.length > 1500 ? `${text.slice(0, 1497)}...` : text;
}

/**
 * Atomically writes a bounded `PreCompact` state baton for post-compaction re-injection.
 */
export function writeCompactionBatonAtomicSync(cwd, sessionId = 'default', payload = {}, options = {}) {
  const batonPath = getCompactionBatonPath(cwd, sessionId, options);
  const nowMs = Number.isFinite(Number(options.nowMs ?? payload.nowMs))
    ? Number(options.nowMs ?? payload.nowMs)
    : Date.now();
  const maxBytes = Math.max(512, Number(options.maxBytes ?? DEFAULT_BATON_MAX_BYTES));

  const record = {
    schemaVersion: '1.0.0',
    sessionId: String(sessionId || 'default'),
    createdAtMs: nowMs,
    consumed: false,
    model: String(payload.model || '').trim(),
    effort: String(payload.effort || '').trim(),
    cacheTtlTier: String(payload.cacheTtlTier || '5m').trim().toLowerCase(),
    promptTokens: Math.max(0, Math.round(Number(payload.promptTokens || 0) || 0)),
    recentEditedFiles: normalizeStringList(payload.recentEditedFiles, 10, 160),
    recentErrorSignature: String(payload.recentErrorSignature || '').trim().replace(/\s+/g, ' ').slice(0, 160),
    activeConstraints: normalizeStringList(payload.activeConstraints, 5, 140)
  };

  try {
    const serialized = serializeBoundedBaton(record, maxBytes);
    atomicWriteFileSync(batonPath, `${serialized}\n`, { encoding: 'utf8' });
    return {
      written: true,
      path: batonPath,
      bytes: Buffer.byteLength(serialized, 'utf8'),
      baton: JSON.parse(serialized)
    };
  } catch (err) {
    void err; // ignore: fail-open compaction baton write
    return { written: false, path: batonPath, bytes: 0, baton: null };
  }
}

/**
 * One-shot reads and marks `consumed: true` on an unconsumed compaction baton if fresh.
 */
export function consumeCompactionBatonSync(cwd, sessionId = 'default', options = {}) {
  const batonPath = getCompactionBatonPath(cwd, sessionId, options);
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const maxAgeMs = Math.max(60_000, Number(options.maxAgeMs ?? DEFAULT_BATON_MAX_AGE_MS));

  try {
    if (!batonPath || !fs.existsSync(batonPath)) return null;
    const raw = fs.readFileSync(batonPath, 'utf8');
    const baton = JSON.parse(raw);
    if (!baton || typeof baton !== 'object' || baton.consumed === true) {
      return null;
    }
    const createdAtMs = Number(baton.createdAtMs || 0);
    if (createdAtMs > 0 && nowMs - createdAtMs > maxAgeMs) {
      return null;
    }
    const updated = {
      ...baton,
      consumed: true,
      consumedAtMs: nowMs
    };
    atomicWriteFileSync(batonPath, `${JSON.stringify(updated)}\n`, { encoding: 'utf8' });
    return {
      baton: updated,
      context: formatCompactionBatonContext(updated),
      path: batonPath
    };
  } catch (err) {
    void err; // ignore: fail-open compaction baton consumption
    return null;
  }
}

export default {
  DEFAULT_BATON_MAX_BYTES,
  DEFAULT_BATON_MAX_AGE_MS,
  getCompactionBatonPath,
  formatCompactionBatonContext,
  writeCompactionBatonAtomicSync,
  consumeCompactionBatonSync
};
