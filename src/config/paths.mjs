import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MIN_NODE_VERSION = '20.19.0';
export const NATIVE_SQLITE_NODE_VERSION = '22.13.0';

/**
 * Suppresses Node.js `ExperimentalWarning: SQLite is an experimental feature` on CLI and daemon entrypoints.
 */
export function suppressSqliteExperimentalWarning() {
  /** @type {any} */
  const proc = typeof process !== 'undefined' ? process : null;
  if (!proc || proc.__burnoffSqliteWarningSuppressed) return;
  proc.__burnoffSqliteWarningSuppressed = true;
  if (typeof process.emitWarning === 'function') {
    const origEmitWarning = process.emitWarning.bind(process);
    process.emitWarning = function (warning, ...args) {
      const msg = typeof warning === 'string' ? warning : (warning && warning.message) || '';
      const type = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].type) || (warning && warning.name) || '';
      if ((type === 'ExperimentalWarning' && /SQLite/i.test(msg)) || /SQLite is an experimental feature/i.test(msg)) {
        return;
      }
      return origEmitWarning(warning, ...args);
    };
  }
}

suppressSqliteExperimentalWarning();

export function parseNodeVersion(versionStr = (typeof process !== 'undefined' && process.versions?.node) || '0.0.0') {
  const parts = String(versionStr || '0.0.0')
    .replace(/^v/i, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  return { major: parts[0] || 0, minor: parts[1] || 0, patch: parts[2] || 0 };
}

export function isSupportedNodeVersion(
  versionStr = (typeof process !== 'undefined' && process.versions?.node) || '0.0.0'
) {
  const { major, minor } = parseNodeVersion(versionStr);
  return major > 20 || (major === 20 && minor >= 19);
}

export function hasNativeNodeSqlite(
  versionStr = (typeof process !== 'undefined' && process.versions?.node) || '0.0.0'
) {
  if (typeof process !== 'undefined' && process.env?.BURNOFF_FORCE_NO_SQLITE === '1') {
    return false;
  }
  const { major, minor } = parseNodeVersion(versionStr);
  return major > 22 || (major === 22 && minor >= 13);
}

/**
 * Emits a suppressed config-layer diagnostic to stderr only when `BURNOFF_DEBUG=1`.
 * Keeps `src/config/` free of upward imports into `src/storage/`.
 * @param {string} site
 * @param {unknown} err
 */
export function debugConfigSuppressed(site, err) {
  if (globalThis.process?.env?.BURNOFF_DEBUG !== '1') return;
  const msg = err && typeof err === 'object' && 'message' in err ? err.message : String(err ?? 'unknown');
  globalThis.process?.stderr?.write?.(`[burnoff:config] ${site}: ${msg}\n`);
}

/**
 * Normalizes Windows & POSIX paths and file:// URIs into a canonical forward-slash path.
 */
export function canonicalizePath(input) {
  if (!input || typeof input !== 'string') return '';
  let str = input.trim();
  try {
    str = decodeURIComponent(str);
  } catch (err) {
    debugConfigSuppressed('paths:canonicalizePath', err);
  }

  str = str.replace(/^file:\/\/\/?/i, '');
  str = str.replace(/\\+/g, '/');

  if (/^\/[a-zA-Z]:/.test(str)) {
    str = str.slice(1);
  }

  if (str.length > 3 && str.endsWith('/')) {
    str = str.replace(/\/+$/, '');
  }

  if (process.platform === 'win32' || /^[a-zA-Z]:\//.test(str)) {
    str = str.toLowerCase();
  }

  return str;
}

/**
 * Case-folds a POSIX-style path key only on Windows (case-insensitive FS); preserves case elsewhere
 * so `Config.js` and `config.js` never collide on Linux/macOS.
 * @param {string} [filePath]
 */
export function normalizePlatformPathKey(filePath = '') {
  const posix = String(filePath || '').replace(/\\/g, '/');
  return globalThis.process?.platform === 'win32' ? posix.toLowerCase() : posix;
}

/**
 * Resolves user home directory dynamically so isolated tests overriding HOME/USERPROFILE work without reload.
 */
export function getHomeDir() {
  if (process.platform === 'win32') {
    return process.env.USERPROFILE || process.env.HOME || os.homedir() || path.resolve('/');
  }
  return process.env.HOME || process.env.USERPROFILE || os.homedir() || path.resolve('/');
}

/**
 * Resolves `~/.burnoff/` (or `BURNOFF_HOME` override) dynamically on every call.
 * Explicit `homeDirOverride` takes precedence over `process.env.BURNOFF_HOME`.
 */
export function getBurnoffHomeDir(homeDirOverride = null) {
  if (typeof homeDirOverride === 'string' && homeDirOverride.trim()) {
    return path.join(path.resolve(homeDirOverride.trim()), '.burnoff');
  }
  const envOverride =
    typeof process !== 'undefined' && process.env?.BURNOFF_HOME ? String(process.env.BURNOFF_HOME).trim() : '';
  if (envOverride) return path.resolve(envOverride);
  return path.join(getHomeDir(), '.burnoff');
}

export function getBurnoffCacheDir(homeDirOverride = null) {
  return path.join(getBurnoffHomeDir(homeDirOverride), 'cache');
}

export function getBurnoffRuntimeDir(homeDirOverride = null) {
  return path.join(getBurnoffHomeDir(homeDirOverride), 'runtime');
}

export function getBurnoffLedgerDir(homeDirOverride = null) {
  return path.join(getBurnoffHomeDir(homeDirOverride), 'ledger');
}

export function getBurnoffRunDir(homeDirOverride = null) {
  return path.join(getBurnoffHomeDir(homeDirOverride), 'run');
}

/**
 * Computes a deterministic 10-char SHA-1 workspace hash matching IPC pipe naming.
 */
export function getWorkspaceHash(cwd = process.cwd()) {
  const wsTarget = path.resolve(String(cwd || process.cwd()));
  return crypto.createHash('sha1').update(wsTarget.toLowerCase()).digest('hex').slice(0, 10);
}

/**
 * Resolves `~/.burnoff/state/<wshash>/` for per-workspace runtime state isolation.
 */
export function getWorkspaceStateDir(cwd = process.cwd(), homeDirOverride = null) {
  return path.join(getBurnoffHomeDir(homeDirOverride), 'state', getWorkspaceHash(cwd));
}

export function getClaudeProjectsDir(homeDirOverride = null) {
  const home = homeDirOverride || getHomeDir();
  return path.join(home, '.claude', 'projects');
}

/**
 * Resolves Google Antigravity configuration, rules, MCP, and transcript paths for a workspace.
 */
export function resolveAntigravityConfigPaths({
  homeDir = getHomeDir(),
  cwd = process.cwd(),
  platform = process.platform
} = {}) {
  const resolvedHome = homeDir || getHomeDir();
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const geminiConfigDir = path.join(resolvedHome, '.gemini', 'config');
  const geminiRootDir = path.join(resolvedHome, '.gemini');
  return {
    homeDir: resolvedHome,
    cwd: resolvedCwd,
    platform,
    geminiConfigDir,
    userHooksJson: path.join(geminiConfigDir, 'hooks.json'),
    userMcpJson: path.join(geminiConfigDir, 'mcp_config.json'),
    projectAgentsDir: path.join(resolvedCwd, '.agents'),
    projectHooksJson: path.join(resolvedCwd, '.agents', 'hooks.json'),
    projectMcpJson: path.join(resolvedCwd, '.agents', 'mcp_config.json'),
    projectRulesDir: path.join(resolvedCwd, '.agents', 'rules'),
    globalRulesDir: path.join(geminiConfigDir, 'rules'),
    brainDirs: [
      path.join(geminiRootDir, 'antigravity', 'brain'),
      path.join(geminiRootDir, 'antigravity-cli', 'brain'),
      path.join(geminiRootDir, 'antigravity-ide', 'brain')
    ],
    rulesFiles: [
      path.join(geminiConfigDir, 'GEMINI.md'),
      path.join(geminiConfigDir, 'AGENTS.md'),
      path.join(resolvedCwd, 'GEMINI.md'),
      path.join(resolvedCwd, 'AGENTS.md')
    ]
  };
}

/**
 * Resolves Claude Code configuration, rules, MCP, and transcript paths for a workspace.
 */
export function resolveClaudeConfigPaths({
  homeDir = getHomeDir(),
  cwd = process.cwd(),
  platform = process.platform
} = {}) {
  const resolvedHome = homeDir || getHomeDir();
  const resolvedCwd = path.resolve(cwd || process.cwd());
  return {
    homeDir: resolvedHome,
    cwd: resolvedCwd,
    platform,
    claudeJson: path.join(resolvedHome, '.claude.json'),
    userSettings: path.join(resolvedHome, '.claude', 'settings.json'),
    projectSettings: path.join(resolvedCwd, '.claude', 'settings.json'),
    projectLocalSettings: path.join(resolvedCwd, '.claude', 'settings.local.json'),
    projectMcpJson: path.join(resolvedCwd, '.mcp.json'),
    projectsDir: path.join(resolvedHome, '.claude', 'projects'),
    projectRulesDir: path.join(resolvedCwd, '.claude', 'rules'),
    userRulesDir: path.join(resolvedHome, '.claude', 'rules'),
    rulesFiles: [
      path.join(resolvedHome, '.claude', 'CLAUDE.md'),
      path.join(resolvedCwd, 'CLAUDE.md'),
      path.join(resolvedCwd, 'CLAUDE.local.md'),
      path.join(resolvedCwd, '.claude', 'CLAUDE.md'),
      path.join(resolvedCwd, 'AGENTS.md')
    ]
  };
}

export function ensureDirSync(dirPath, mode = 0o700) {
  if (!dirPath) return '';
  const resolved = path.resolve(dirPath);
  if (!fs.existsSync(resolved)) {
    fs.mkdirSync(resolved, { recursive: true, mode });
  }
  return resolved;
}

export function formatNodeUpgradeHint(
  versionStr = (typeof process !== 'undefined' && process.versions?.node) || '0.0.0'
) {
  const cleanVer = String(versionStr || '0.0.0').replace(/^v/i, '');
  if (!isSupportedNodeVersion(versionStr)) {
    return [
      `Burnoff requires Node.js >= ${MIN_NODE_VERSION} (detected v${cleanVer}; Node.js >= ${NATIVE_SQLITE_NODE_VERSION} recommended for built-in FTS5).`,
      '  Upgrade: nvm install 22 && nvm use 22'
    ].join('\n');
  }
  return [
    `Burnoff running on Node.js v${cleanVer} in JSONL fallback mode (upgrade to Node.js >= ${NATIVE_SQLITE_NODE_VERSION} for native built-in FTS5 SQLite).`,
    '  Upgrade: nvm install 22 && nvm use 22'
  ].join('\n');
}

export function ensureSupportedNodeVersion({
  exitOnUnsupported = false,
  stream = process.stderr,
  versionStr = process.versions?.node,
  quietFallback = false
} = {}) {
  if (!isSupportedNodeVersion(versionStr)) {
    const message = formatNodeUpgradeHint(versionStr);
    if (stream && typeof stream.write === 'function') {
      stream.write(message + '\n');
    }
    if (exitOnUnsupported && typeof process !== 'undefined' && typeof process.exit === 'function') {
      process.exit(1);
    }
    return { supported: false, nativeSqlite: false, fallbackMode: false, message };
  }

  const nativeSqlite = hasNativeNodeSqlite(versionStr);
  if (!nativeSqlite) {
    const message = formatNodeUpgradeHint(versionStr);
    const isJsonOutput =
      typeof process !== 'undefined' && Array.isArray(process.argv) && process.argv.includes('--json');
    /** @type {any} */
    const proc = typeof process !== 'undefined' ? process : null;
    const alreadyWarned = Boolean(proc && proc.__burnoffNodeFallbackWarned);
    if (!quietFallback && !isJsonOutput && !alreadyWarned && stream && typeof stream.write === 'function') {
      stream.write(message + '\n');
      if (proc) proc.__burnoffNodeFallbackWarned = true;
    }
    return { supported: true, nativeSqlite: false, fallbackMode: true, message };
  }

  return { supported: true, nativeSqlite: true, fallbackMode: false, message: '' };
}

/**
 * Resolves the `.git` directory for `cwd`, following `gitdir:` pointers in worktrees and submodules.
 */
export function resolveGitDir(cwd = process.cwd()) {
  const repoDir = path.resolve(cwd || process.cwd());
  const dotGit = path.join(repoDir, '.git');
  if (!fs.existsSync(dotGit)) return null;
  try {
    const stat = fs.statSync(dotGit);
    if (stat.isDirectory()) return dotGit;
    if (stat.isFile()) {
      const content = fs.readFileSync(dotGit, 'utf8');
      const m = content.match(/^gitdir:\s*(.+)$/im);
      if (m && m[1]) {
        const target = m[1].trim();
        return path.isAbsolute(target) ? target : path.resolve(repoDir, target);
      }
    }
  } catch (err) {
    debugConfigSuppressed('paths:resolveGitDir', err);
  }
  return null;
}

/**
 * Returns `true` when a hook command or URL belongs to Burnoff (direct script,
 * Claude/Antigravity shim, statusline script, or localhost HTTP hook endpoint).
 */
export function isBurnoffCommand(command = '', packageRoot = null) {
  const cmd = String(command || '')
    .replace(/\\/g, '/')
    .trim();
  if (!cmd) return false;
  if (
    /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/(?:hook\/(?:pre|post|session|prompt)|hooks\/(?:pre-tool-use|post-tool-use|post-tool-use-failure|user-prompt-submit))\b/i.test(
      cmd
    )
  ) {
    return true;
  }
  if (/(?:^|[/"'\s])(?:bin\/burnoff\.mjs|burnoff)(?:["'\s]|$)/i.test(cmd) && /\bdaemon\s+ensure\b/i.test(cmd)) {
    return true;
  }
  if (/\.claude\/burnoff-hook-shim\.mjs/i.test(cmd)) return true;
  if (
    /(?:^|[/"'\s])(?:[0-9a-f]{6,}-)?hook-shim\.mjs(?:["'\s]|$)/i.test(cmd) &&
    (/(?:^|\/)\.burnoff(?:\/|$)/i.test(cmd) || /\/burnoff\/bin\//i.test(cmd) || /burnoff/i.test(cmd))
  ) {
    return true;
  }
  const pkgScriptsNorm = packageRoot ? path.resolve(packageRoot, 'scripts').replace(/\\/g, '/') : '';
  if (
    /(?:^|[/"'\s])scripts\/burnoff-statusline\.mjs(?:["'\s]|$)/i.test(cmd) &&
    (/burnoff/i.test(cmd) || (pkgScriptsNorm && cmd.includes(pkgScriptsNorm)))
  ) {
    return true;
  }
  const pkgHooksNorm = packageRoot ? path.resolve(packageRoot, 'hooks').replace(/\\/g, '/') : '';
  return (
    /(?:^|[/"'\s])hooks\/(?:(?:pre|post)-tool-use|session-lifecycle|user-prompt-submit)\.mjs(?:["'\s]|$)/i.test(cmd) &&
    (/burnoff/i.test(cmd) || (pkgHooksNorm && cmd.includes(pkgHooksNorm)))
  );
}

/**
 * Returns `true` if a parsed Claude hook config object contains any Burnoff hook command or URL.
 */
export function containsBurnoffHookCommand(hooksObj = {}, packageRoot = null) {
  if (!hooksObj || typeof hooksObj !== 'object') return false;
  const walk = (node) => {
    if (!node || typeof node !== 'object') return false;
    if (Array.isArray(node)) return node.some(walk);
    if (typeof node.command === 'string' && isBurnoffCommand(node.command, packageRoot)) return true;
    if (typeof node.url === 'string' && isBurnoffCommand(node.url, packageRoot)) return true;
    return Object.values(node).some(walk);
  };
  return walk(hooksObj);
}

export default {
  MIN_NODE_VERSION,
  NATIVE_SQLITE_NODE_VERSION,
  suppressSqliteExperimentalWarning,
  parseNodeVersion,
  isSupportedNodeVersion,
  hasNativeNodeSqlite,
  canonicalizePath,
  normalizePlatformPathKey,
  getHomeDir,
  getBurnoffHomeDir,
  getBurnoffCacheDir,
  getBurnoffRuntimeDir,
  getBurnoffLedgerDir,
  getBurnoffRunDir,
  getWorkspaceHash,
  getWorkspaceStateDir,
  getClaudeProjectsDir,
  resolveClaudeConfigPaths,
  resolveAntigravityConfigPaths,
  resolveGitDir,
  isBurnoffCommand,
  containsBurnoffHookCommand,
  ensureDirSync,
  formatNodeUpgradeHint,
  ensureSupportedNodeVersion
};
