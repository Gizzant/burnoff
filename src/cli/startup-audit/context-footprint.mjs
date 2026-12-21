/**
 * @file src/cli/startup-audit/context-footprint.mjs
 * Read-only helpers that measure Claude Code Turn-0 context the rules audit could not see before:
 * files pulled in by `@path` imports inside CLAUDE.md / rules files, and the auto-memory `MEMORY.md` index.
 *
 * Behaviour mirrors https://code.claude.com/docs/en/memory (checked 2026-12-21):
 * - imports resolve relative to the importing file, expand `~/`, recurse up to four hops, and are skipped
 *   inside Markdown code spans and fenced code blocks; imported files load in full with their CLAUDE.md;
 * - auto memory loads the first 200 lines or 25 KB of `<config dir>/projects/<project>/memory/MEMORY.md`,
 *   whichever comes first, unless `autoMemoryEnabled: false` or `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { noteSuppressed } from '../../storage/diagnostics.mjs';

export const CLAUDE_MD_IMPORT_MAX_HOPS = 4;
export const AUTO_MEMORY_MAX_LINES = 200;
export const AUTO_MEMORY_MAX_BYTES = 25 * 1024;

const CHARS_PER_TOKEN = 4;
const MAX_IMPORT_FILE_BYTES = 4 * 1024 * 1024;
const MAX_IMPORT_FILES = 200;
const IMPORT_RE = /(?:^|[\s(])@((?:\\ |[^\s`"'<>()\\@])+)/g;

function stripMarkdownCode(markdown = '') {
  const out = [];
  let fence = '';
  for (const line of String(markdown || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(```+|~~~+)/);
    if (m) {
      if (!fence) fence = m[1][0];
      else if (m[1][0] === fence) fence = '';
      continue;
    }
    if (!fence) out.push(line.replace(/`[^`\n]*`/g, ' '));
  }
  return out.join('\n');
}

/**
 * Lists the raw `@path` import targets in a memory file, in order, ignoring code spans and fenced blocks.
 * @param {string} markdown
 * @returns {string[]}
 */
export function extractClaudeMdImportPaths(markdown = '') {
  const found = [];
  for (const m of stripMarkdownCode(markdown).matchAll(IMPORT_RE)) {
    const raw = m[1].replace(/\\ /g, ' ').replace(/[.,;:!?]+$/, '');
    if (raw) found.push(raw);
  }
  return found;
}

function realKey(fp) {
  try {
    return fs.realpathSync(fp);
  } catch (err) {
    noteSuppressed('cli:context_footprint_realpath', err);
    return path.resolve(fp);
  }
}

function isWithin(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveImportTarget(raw, fromFile, homeDir) {
  if (/^~(?=$|[\\/])/.test(raw)) return homeDir ? path.join(homeDir, raw.slice(1)) : '';
  return path.isAbsolute(raw) ? raw : path.resolve(path.dirname(fromFile), raw);
}

function readImportableFile(fp) {
  try {
    const stat = fs.statSync(fp);
    if (!stat.isFile() || stat.size > MAX_IMPORT_FILE_BYTES) return null;
    return fs.readFileSync(fp, 'utf8');
  } catch (err) {
    noteSuppressed('cli:context_footprint_read_import', err);
    return null;
  }
}

/**
 * Follows `@path` imports from the given always-on memory files and returns every imported file once,
 * with its size. Root files themselves are not returned (the rules audit already counts them).
 * @param {string[]} rootFiles
 * @param {{ homeDir?: string, cwd?: string, repoOnly?: boolean }} [options]
 */
export function collectClaudeMdImports(rootFiles = [], { homeDir = '', cwd = '', repoOnly = false } = {}) {
  const files = [];
  const seen = new Set();
  const queue = [];
  for (const fp of rootFiles) {
    if (!fp || !fs.existsSync(fp)) continue;
    seen.add(realKey(fp));
    queue.push({ file: fp, hops: 0 });
  }
  const repoRoot = repoOnly && cwd ? realKey(cwd) : '';
  while (queue.length > 0 && files.length < MAX_IMPORT_FILES) {
    const { file, hops } = queue.shift();
    if (hops >= CLAUDE_MD_IMPORT_MAX_HOPS) continue;
    const text = readImportableFile(file);
    if (text === null) continue;
    for (const raw of extractClaudeMdImportPaths(text)) {
      const target = resolveImportTarget(raw, file, homeDir);
      if (!target || !fs.existsSync(target)) continue;
      const key = realKey(target);
      if (seen.has(key) || (repoRoot && !isWithin(key, repoRoot))) continue;
      const body = readImportableFile(target);
      if (body === null) continue;
      seen.add(key);
      files.push({
        path: String(target).replace(/\\/g, '/'),
        importedBy: String(file).replace(/\\/g, '/'),
        hops: hops + 1,
        chars: body.length,
        tokensEst: Math.ceil(body.length / CHARS_PER_TOKEN)
      });
      queue.push({ file: target, hops: hops + 1 });
    }
  }
  return { files, totalTokensEst: files.reduce((sum, f) => sum + f.tokensEst, 0) };
}

function isTruthyFlag(val) {
  return /^(?:1|true|yes)$/i.test(String(val ?? '').trim());
}

function readMemorySettings(settingsLayers, env) {
  const merged = { enabled: true, directory: '', configDir: '' };
  const applyEnv = (e) => {
    if (!e || typeof e !== 'object') return;
    if (isTruthyFlag(e.CLAUDE_CODE_DISABLE_AUTO_MEMORY)) merged.enabled = false;
    if (typeof e.CLAUDE_CONFIG_DIR === 'string' && e.CLAUDE_CONFIG_DIR.trim())
      merged.configDir = e.CLAUDE_CONFIG_DIR.trim();
  };
  for (const layer of settingsLayers) {
    const parsed = layer?.doc?.parsed;
    if (!parsed || typeof parsed !== 'object') continue;
    if (typeof parsed.autoMemoryEnabled === 'boolean') merged.enabled = parsed.autoMemoryEnabled;
    if (typeof parsed.autoMemoryDirectory === 'string' && parsed.autoMemoryDirectory.trim()) {
      merged.directory = parsed.autoMemoryDirectory.trim();
    }
    applyEnv(parsed.env);
  }
  applyEnv(env);
  return merged;
}

function findRepoRoot(cwd) {
  let dir = path.resolve(cwd);
  for (let i = 0; i < 64; i += 1) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(cwd);
}

const slugKey = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

function findProjectMemoryDir(projectsDir, cwd) {
  const wanted = new Set([slugKey(findRepoRoot(cwd)), slugKey(path.resolve(cwd))]);
  try {
    for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && wanted.has(slugKey(entry.name))) {
        const candidate = path.join(projectsDir, entry.name, 'memory');
        if (fs.existsSync(path.join(candidate, 'MEMORY.md'))) return candidate;
      }
    }
  } catch (err) {
    noteSuppressed('cli:context_footprint_list_projects', err);
  }
  return '';
}

/**
 * Resolves the auto-memory index Claude Code loads at session start for this project and measures the part
 * that is actually loaded (first 200 lines or 25 KB). Returns `null` when auto memory is off, in repo-only
 * (CI) runs, or when the project has no `MEMORY.md`.
 * @param {{ homeDir?: string, cwd?: string, settingsLayers?: any[], env?: Record<string, any>, repoOnly?: boolean }} [options]
 */
export function resolveAutoMemoryIndex({
  homeDir = '',
  cwd = '',
  settingsLayers = [],
  env = {},
  repoOnly = false
} = {}) {
  if (repoOnly || !homeDir || !cwd) return null;
  const cfg = readMemorySettings(settingsLayers, env);
  if (!cfg.enabled) return null;
  const expand = (p) => path.resolve(String(p).replace(/^~(?=$|[\\/])/, homeDir));
  const configDir = cfg.configDir ? expand(cfg.configDir) : path.join(homeDir, '.claude');
  const memoryDir = cfg.directory ? expand(cfg.directory) : findProjectMemoryDir(path.join(configDir, 'projects'), cwd);
  if (!memoryDir) return null;
  const indexPath = path.join(memoryDir, 'MEMORY.md');
  const text = readImportableFile(indexPath);
  if (text === null) return null;
  const lines = text.split('\n');
  let loaded = lines.slice(0, AUTO_MEMORY_MAX_LINES).join('\n');
  if (lines.length > AUTO_MEMORY_MAX_LINES) loaded += '\n';
  if (Buffer.byteLength(loaded, 'utf8') > AUTO_MEMORY_MAX_BYTES) {
    loaded = Buffer.from(loaded, 'utf8').subarray(0, AUTO_MEMORY_MAX_BYTES).toString('utf8');
  }
  return {
    path: indexPath.replace(/\\/g, '/'),
    chars: loaded.length,
    tokensEst: Math.ceil(loaded.length / CHARS_PER_TOKEN),
    truncated: loaded.length < text.length,
    totalChars: text.length
  };
}

export default { extractClaudeMdImportPaths, collectClaudeMdImports, resolveAutoMemoryIndex };
