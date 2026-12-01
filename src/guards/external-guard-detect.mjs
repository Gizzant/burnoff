/**
 * @file src/guards/external-guard-detect.mjs
 * Detects dedicated safety guard hooks (`dcg`, `cc-safety-net`) in client hook configs
 * so Burnoff DET-01/DET-02 defer to them instead of double-prompting.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getHomeDir } from '../config/paths.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';

const DETECT_CACHE = new Map();
const DETECT_CACHE_TTL_MS = 2000;

const KNOWN_EXTERNAL_GUARDS = Object.freeze([
  { id: 'dcg', pattern: /(?:^|[\s/\\"'=])(?:dcg|destructive[-_]command[-_]guard)(?:$|[\s."'\\/:])/i },
  { id: 'cc-safety-net', pattern: /\b(?:cc-safety-net|safety-net)\b/i }
]);

function collectHookCommandsFromObject(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectHookCommandsFromObject(item, out);
    return;
  }
  if (typeof node.command === 'string' && node.command.trim()) {
    out.push(node.command.trim());
  }
  for (const [k, v] of Object.entries(node)) {
    if (k !== 'burnoff' && v && typeof v === 'object') {
      collectHookCommandsFromObject(v, out);
    }
  }
}

function scanConfigFileForGuards(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const commands = [];
    collectHookCommandsFromObject(parsed?.hooks ?? parsed, commands);
    const matches = [];
    for (const cmd of commands) {
      if (/\bburnoff\b/i.test(cmd)) continue;
      for (const spec of KNOWN_EXTERNAL_GUARDS) {
        if (spec.pattern.test(cmd)) {
          matches.push({ guard: spec.id, filePath });
        }
      }
    }
    return matches;
  } catch (err) {
    noteSuppressed('guards:external_guard_detect_read', err);
    return [];
  }
}

/**
 * Inspects Claude Code and Antigravity hook configs for dedicated guard tools (`dcg`, `cc-safety-net`).
 * @param {{ cwd?: string, homeDir?: string | null, noCache?: boolean }} [options]
 */
export function detectExternalSafetyGuards(options = {}) {
  const cwd = path.resolve(String(options.cwd || process.cwd()));
  const homeDir = options.homeDir || getHomeDir();
  const cacheKey = `${cwd}|${homeDir}`;
  const nowMs = Date.now();
  if (!options.noCache) {
    const cached = DETECT_CACHE.get(cacheKey);
    if (cached && nowMs - cached.ts < DETECT_CACHE_TTL_MS) return cached.value;
  }

  const candidatePaths = [
    path.join(cwd, '.claude', 'settings.local.json'),
    path.join(cwd, '.claude', 'settings.json'),
    path.join(homeDir, '.claude', 'settings.json'),
    path.join(cwd, '.agents', 'hooks.json'),
    path.join(homeDir, '.gemini', 'config', 'hooks.json')
  ];

  const sources = [];
  const guardSet = new Set();
  for (const fp of candidatePaths) {
    for (const hit of scanConfigFileForGuards(fp)) {
      guardSet.add(hit.guard);
      sources.push(hit);
    }
  }

  const value = {
    detected: guardSet.size > 0,
    guards: [...guardSet].sort(),
    sources
  };
  if (DETECT_CACHE.size > 64) DETECT_CACHE.clear();
  DETECT_CACHE.set(cacheKey, { ts: nowMs, value });
  return value;
}

export function clearExternalGuardDetectCache() {
  DETECT_CACHE.clear();
}
