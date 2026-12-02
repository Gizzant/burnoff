/**
 * @file src/config/mtime-cache.mjs
 * Bounded LRU mtime+size file cache and chunked newline line counter for daemon/hook hot paths.
 * Zero storage/guard imports to preserve layering (`eslint.config.mjs`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { debugConfigSuppressed } from './paths.mjs';

const MAX_CACHE_ENTRIES = 256;
const LINE_COUNT_CHUNK_BYTES = 64 * 1024;
const DEFAULT_MAX_TEXT_BYTES = 2 * 1024 * 1024;

const textCache = new Map();
const jsonCache = new Map();
const tailCache = new Map();
const lineCountCache = new Map();

function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function lruSet(map, key, value) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function statFileCached(filePath) {
  const raw = String(filePath || '').trim();
  if (!raw) return null;
  const absPath = path.resolve(raw);
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile()) return null;
    return {
      absPath,
      mtimeMs: Number(st.mtimeMs || 0),
      ctimeMs: Number(st.ctimeMs || 0),
      size: Number(st.size || 0)
    };
  } catch (err) {
    debugConfigSuppressed('mtime-cache:stat', err);
    return null;
  }
}

/**
 * Reads a bounded UTF-8 text file cached by `(mtimeMs, ctimeMs, size)`.
 * @param {string} filePath
 * @param {{ maxBytes?: number }} [options]
 */
export function readCachedText(filePath, options = {}) {
  const maxBytes = Number.isFinite(Number(options.maxBytes)) ? Number(options.maxBytes) : DEFAULT_MAX_TEXT_BYTES;
  const meta = statFileCached(filePath);
  if (!meta || meta.size > maxBytes) return null;

  const hit = lruGet(textCache, meta.absPath);
  if (hit && hit.mtimeMs === meta.mtimeMs && hit.ctimeMs === meta.ctimeMs && hit.size === meta.size) {
    return hit.value;
  }

  try {
    const value = fs.readFileSync(meta.absPath, 'utf8');
    lruSet(textCache, meta.absPath, { mtimeMs: meta.mtimeMs, ctimeMs: meta.ctimeMs, size: meta.size, value });
    return value;
  } catch (err) {
    debugConfigSuppressed('mtime-cache:readText', err);
    return null;
  }
}

/**
 * Reads and parses a JSON file cached by `(mtimeMs, ctimeMs, size)`.
 * @param {string} filePath
 * @param {{ maxBytes?: number }} [options]
 */
export function readCachedJson(filePath, options = {}) {
  const maxBytes = Number.isFinite(Number(options.maxBytes)) ? Number(options.maxBytes) : DEFAULT_MAX_TEXT_BYTES;
  const meta = statFileCached(filePath);
  if (!meta || meta.size > maxBytes) return null;

  const hit = lruGet(jsonCache, meta.absPath);
  if (hit && hit.mtimeMs === meta.mtimeMs && hit.ctimeMs === meta.ctimeMs && hit.size === meta.size) {
    return hit.value;
  }

  try {
    const raw = fs.readFileSync(meta.absPath, 'utf8');
    const parsed = JSON.parse(raw);
    const value = parsed && typeof parsed === 'object' ? parsed : null;
    if (value) {
      lruSet(jsonCache, meta.absPath, { mtimeMs: meta.mtimeMs, ctimeMs: meta.ctimeMs, size: meta.size, value });
    }
    return value;
  } catch (err) {
    debugConfigSuppressed('mtime-cache:json', err);
    return null;
  }
}

/**
 * Performs a bounded reverse-tail UTF-8 read (`tailBytes` from EOF) cached by `(mtimeMs, ctimeMs, size)`.
 * @param {string} filePath
 * @param {number} [tailBytes]
 */
export function readCachedTailUtf8(filePath, tailBytes = 65_536) {
  const limit = Math.max(1, Number(tailBytes || 65_536));
  const raw = String(filePath || '').trim();
  if (!raw) return '';
  const absPath = path.resolve(raw);

  const cacheKey = `${absPath}|${limit}`;
  let fd = null;
  try {
    fd = fs.openSync(absPath, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile() || !(st.size > 0)) return '';
    const mtimeMs = Number(st.mtimeMs || 0);
    const ctimeMs = Number(st.ctimeMs || 0);
    const size = Number(st.size || 0);

    const hit = lruGet(tailCache, cacheKey);
    if (hit && hit.mtimeMs === mtimeMs && hit.ctimeMs === ctimeMs && hit.size === size) {
      return hit.value;
    }

    const startOffset = Math.max(0, size - limit);
    const bytesToRead = size - startOffset;
    const buf = Buffer.allocUnsafe(bytesToRead);
    const n = fs.readSync(fd, buf, 0, bytesToRead, startOffset);
    const value = n > 0 ? buf.subarray(0, n).toString('utf8') : '';
    lruSet(tailCache, cacheKey, { mtimeMs, ctimeMs, size, value });
    return value;
  } catch (err) {
    debugConfigSuppressed('mtime-cache:tail', err);
    return '';
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        debugConfigSuppressed('mtime-cache:closeTailFd', closeErr);
      }
    }
  }
}

/**
 * Counts exact newline-delimited lines (`0` if empty, else `1 + count(0x0a)`) matching
 * `raw.replace(/\\r\\n/g, '\\n').split('\\n').length` without UTF-8 decode or array allocation.
 * @param {string} filePath
 * @param {{ mtimeMs?: number, ctimeMs?: number, size?: number } | null} [statOpt]
 */
export function countFileLinesCached(filePath, statOpt = null) {
  const raw = String(filePath || '').trim();
  if (!raw) return 0;
  const absPath = path.resolve(raw);

  let mtimeMs = Number(statOpt?.mtimeMs);
  let ctimeMs = Number(statOpt?.ctimeMs);
  let size = Number(statOpt?.size);
  if (!Number.isFinite(mtimeMs) || !Number.isFinite(ctimeMs) || !Number.isFinite(size)) {
    const meta = statFileCached(absPath);
    if (!meta) return 0;
    mtimeMs = meta.mtimeMs;
    ctimeMs = meta.ctimeMs;
    size = meta.size;
  }
  if (size <= 0) return 0;

  const hit = lruGet(lineCountCache, absPath);
  if (hit && hit.mtimeMs === mtimeMs && hit.ctimeMs === ctimeMs && hit.size === size) {
    return hit.lines;
  }

  let fd = null;
  let newlines = 0;
  try {
    fd = fs.openSync(absPath, 'r');
    const buf = Buffer.allocUnsafe(Math.min(LINE_COUNT_CHUNK_BYTES, size));
    let offset = 0;
    while (offset < size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - offset), offset);
      if (n <= 0) break;
      let pos = 0;
      while (pos < n) {
        const idx = buf.indexOf(0x0a, pos);
        if (idx === -1 || idx >= n) break;
        newlines += 1;
        pos = idx + 1;
      }
      offset += n;
    }
    const lines = newlines + 1;
    lruSet(lineCountCache, absPath, { mtimeMs, ctimeMs, size, lines });
    return lines;
  } catch (err) {
    debugConfigSuppressed('mtime-cache:countLines', err);
    return 0;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        debugConfigSuppressed('mtime-cache:closeCountFd', closeErr);
      }
    }
  }
}

export function clearMtimeCache() {
  textCache.clear();
  jsonCache.clear();
  tailCache.clear();
  lineCountCache.clear();
}

export default {
  readCachedText,
  readCachedJson,
  readCachedTailUtf8,
  countFileLinesCached,
  clearMtimeCache
};
