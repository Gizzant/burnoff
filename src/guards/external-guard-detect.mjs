/**
 * @file src/guards/external-guard-detect.mjs
 * Detects dedicated `PreToolUse` safety guard hooks (`dcg`, `cc-safety-net`) in client hook
 * configs and Claude Code plugins, with JSONC support and per-client scoping.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getHomeDir, canonicalizePath } from '../config/paths.mjs';
import { parseJsoncString } from '../config/jsonc.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';

const DETECT_CACHE = new Map();
const DETECT_CACHE_TTL_MS = 2000;

const KNOWN_EXTERNAL_GUARDS = Object.freeze([
  { id: 'dcg', pattern: /(?:^|[\s/\\"'=])(?:dcg|destructive[-_]command[-_]guard)(?:$|[\s."'\\/:])/i },
  { id: 'cc-safety-net', pattern: /\b(?:cc-safety-net|safety-net)\b/i }
]);

const SAFETY_NET_PLUGIN_KEY_RE = /(?:^|[/\\])(?:cc-)?safety-net(?:@|$)/i;

function collectPreToolCommandsFromNode(node, out) {
  if (!node || typeof node !== 'object') return;
  if (node.enabled === false) return;
  if (Array.isArray(node)) {
    for (const item of node) collectPreToolCommandsFromNode(item, out);
    return;
  }
  if (typeof node.command === 'string' && node.command.trim()) {
    out.push(node.command.trim());
  }
  for (const [k, v] of Object.entries(node)) {
    if (k !== 'burnoff' && v && typeof v === 'object') {
      collectPreToolCommandsFromNode(v, out);
    }
  }
}

function collectPreToolCommandsForFile(parsed, isAntigravity) {
  const commands = [];
  if (!parsed || typeof parsed !== 'object' || parsed.enabled === false) return commands;

  if (!isAntigravity) {
    // Claude Code settings*: strictly inspect hooks.PreToolUse
    if (Array.isArray(parsed?.hooks?.PreToolUse)) {
      collectPreToolCommandsFromNode(parsed.hooks.PreToolUse, commands);
    }
    return commands;
  }

  // Antigravity hooks.json: top-level named integrations `{ "<name>": { enabled?, PreToolUse: [...] } }`
  if (Array.isArray(parsed.PreToolUse)) {
    collectPreToolCommandsFromNode(parsed.PreToolUse, commands);
  }
  for (const [k, v] of Object.entries(parsed)) {
    if (k === 'burnoff' || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    if (v.enabled === false) continue;
    if (Array.isArray(v.PreToolUse)) {
      collectPreToolCommandsFromNode(v.PreToolUse, commands);
    }
  }
  return commands;
}

function scanConfigFileForGuards(filePath, { isAntigravity = false } = {}) {
  if (!filePath || !fs.existsSync(filePath)) return { matches: [], pluginOverrides: new Map() };
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsedRes = parseJsoncString(raw);
    const parsed = parsedRes.ok ? parsedRes.data : JSON.parse(raw);
    const matches = [];
    const pluginOverrides = new Map();

    const commands = collectPreToolCommandsForFile(parsed, isAntigravity);
    for (const cmd of commands) {
      if (/\bburnoff\b/i.test(cmd)) continue;
      for (const spec of KNOWN_EXTERNAL_GUARDS) {
        if (spec.pattern.test(cmd)) {
          matches.push({ guard: spec.id, filePath });
        }
      }
    }

    if (!isAntigravity && parsed?.enabledPlugins && typeof parsed.enabledPlugins === 'object') {
      for (const [pluginKey, flag] of Object.entries(parsed.enabledPlugins)) {
        if (!SAFETY_NET_PLUGIN_KEY_RE.test(pluginKey)) continue;
        pluginOverrides.set(pluginKey, flag !== false);
        if (flag !== false) {
          matches.push({ guard: 'cc-safety-net', filePath, pluginKey });
        }
      }
    }

    return { matches, pluginOverrides };
  } catch (err) {
    noteSuppressed('guards:external_guard_detect_read', err);
    return { matches: [], pluginOverrides: new Map() };
  }
}

function scanInstalledClaudePlugins(homeDir, cwd, pluginOverrides) {
  const installedPath = path.join(homeDir, '.claude', 'plugins', 'installed_plugins.json');
  if (!fs.existsSync(installedPath)) return [];
  try {
    const raw = fs.readFileSync(installedPath, 'utf8');
    const parsedRes = parseJsoncString(raw);
    const data = parsedRes.ok ? parsedRes.data : JSON.parse(raw);
    const pluginMap = data?.plugins && typeof data.plugins === 'object' ? data.plugins : {};
    const cwdCanon = canonicalizePath(cwd);
    const matches = [];

    for (const [pluginKey, entries] of Object.entries(pluginMap)) {
      if (!SAFETY_NET_PLUGIN_KEY_RE.test(pluginKey)) continue;
      if (pluginOverrides.get(pluginKey) === false) continue;
      const list = Array.isArray(entries) ? entries : [entries];
      const relevant = list.some((inst) => {
        if (!inst || typeof inst !== 'object' || inst.enabled === false) return false;
        if (!inst.projectPath || inst.scope === 'user' || inst.scope === 'global') return true;
        return canonicalizePath(String(inst.projectPath)) === cwdCanon;
      });
      if (relevant) {
        matches.push({ guard: 'cc-safety-net', filePath: installedPath, pluginKey });
      }
    }
    return matches;
  } catch (err) {
    noteSuppressed('guards:external_guard_detect_plugins', err);
    return [];
  }
}

/**
 * Inspects Claude Code and/or Antigravity hook configs and Claude Code plugins
 * for dedicated `PreToolUse` safety guards (`dcg`, `cc-safety-net`).
 * @param {{ cwd?: string, homeDir?: string | null, client?: 'claude-code' | 'antigravity' | 'all', noCache?: boolean }} [options]
 */
export function detectExternalSafetyGuards(options = {}) {
  const cwd = path.resolve(String(options.cwd || process.cwd()));
  const homeDir = options.homeDir || getHomeDir();
  const rawClient = String(options.client || 'all')
    .trim()
    .toLowerCase();
  const clientScope =
    rawClient === 'claude-code' || rawClient === 'claude'
      ? 'claude-code'
      : rawClient === 'antigravity' || rawClient === 'ag'
        ? 'antigravity'
        : 'all';
  const cacheKey = `${cwd}|${homeDir}|${clientScope}`;
  const nowMs = Date.now();
  if (!options.noCache) {
    const cached = DETECT_CACHE.get(cacheKey);
    if (cached && nowMs - cached.ts < DETECT_CACHE_TTL_MS) return cached.value;
  }

  const candidateSpecs = [];
  if (clientScope === 'all' || clientScope === 'claude-code') {
    candidateSpecs.push(
      { filePath: path.join(cwd, '.claude', 'settings.local.json'), isAntigravity: false },
      { filePath: path.join(cwd, '.claude', 'settings.json'), isAntigravity: false },
      { filePath: path.join(homeDir, '.claude', 'settings.json'), isAntigravity: false }
    );
  }
  if (clientScope === 'all' || clientScope === 'antigravity') {
    candidateSpecs.push(
      { filePath: path.join(cwd, '.agents', 'hooks.json'), isAntigravity: true },
      { filePath: path.join(homeDir, '.gemini', 'config', 'hooks.json'), isAntigravity: true }
    );
  }

  const sources = [];
  const guardSet = new Set();
  const pluginOverrides = new Map();
  for (const spec of candidateSpecs) {
    const { matches, pluginOverrides: fileOverrides } = scanConfigFileForGuards(spec.filePath, {
      isAntigravity: spec.isAntigravity
    });
    for (const [k, v] of fileOverrides.entries()) {
      pluginOverrides.set(k, v);
    }
    for (const hit of matches) {
      guardSet.add(hit.guard);
      sources.push(hit);
    }
  }

  if (clientScope === 'all' || clientScope === 'claude-code') {
    for (const hit of scanInstalledClaudePlugins(homeDir, cwd, pluginOverrides)) {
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
