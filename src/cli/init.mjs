/**
 * @file src/cli/init.mjs
 * Safe, idempotent Claude Code hook installer (`init` / `uninstall`).
 * Targets `.claude/settings.local.json` and `<gitDir>/info/exclude` exclusively
 * so `.claude/settings.json`, `.gitignore`, and `git status` stay spotless.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureDirSync, getBurnoffHomeDir, getHomeDir, getWorkspaceStateDir, resolveGitDir } from '../config/paths.mjs';
import { loadBurnoffPolicy } from '../config/policy.mjs';
import { compareSemver } from '../config/semver.mjs';
import { atomicWriteFileSync, atomicWriteJsonSync } from '../storage/atomic-io.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';
import { parseJsoncString } from './startup-audit/jsonc.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = path.resolve(__dirname, '../..');
export const CLAUDE_PRE_SKILL_SHELL_MIN_VERSION = '2.1.332';

export const PRE_TOOL_MATCHER =
  'Bash|PowerShell|Edit|MultiEdit|Write|NotebookEdit|Read|Grep|Glob|Task|Agent|WebFetch|mcp__.*';
export const POST_TOOL_MATCHER = 'Bash|PowerShell|Edit|MultiEdit|Write|NotebookEdit|Task|Agent|WebFetch|mcp__.*';
export const SESSION_START_MATCHER = 'startup|resume|clear|compact';
export const ANTIGRAVITY_PRE_TOOL_MATCHER =
  'run_command|read_file|view_file|write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|grep_search|find_by_name|list_dir|invoke_subagent|read_url_content|call_mcp_tool|mcp_.*';
export const ANTIGRAVITY_POST_TOOL_MATCHER =
  'run_command|read_file|view_file|write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|grep_search|find_by_name|invoke_subagent|read_url_content|call_mcp_tool|mcp_.*';

const EXCLUDE_START_MARKER = '# burnoff-managed:start';
const EXCLUDE_END_MARKER = '# burnoff-managed:end';
const CLAUDE_EXCLUDE_PATTERNS = Object.freeze([
  '.claude/settings.local.json',
  '.claude/settings.local.json.burnoff-bak',
  '.claude/burnoff-hook-shim.mjs',
  '.claude/cache/',
  '.claude/locks/',
  '.burnoff/'
]);
const ANTIGRAVITY_EXCLUDE_PATTERNS = Object.freeze([
  '.agents/hooks.json',
  '.agents/hooks.json.burnoff-bak',
  '.burnoff/'
]);

export function isEphemeralNpxPath(pkgRoot = PACKAGE_ROOT) {
  const norm = String(pkgRoot || '').replace(/\\/g, '/');
  return /(?:^|\/)_npx(?:\/|$)|(?:^|\/)npm-cache\/_npx(?:\/|$)/i.test(norm);
}

function normalizeCommandPath(filePath) {
  return path.resolve(filePath).replace(/\\/g, '/');
}

function isBurnoffCommand(command = '') {
  const cmd = String(command || '').replace(/\\/g, '/');
  if (!cmd) return false;
  if (/\.claude\/burnoff-hook-shim\.mjs/i.test(cmd)) return true;
  if (
    /(?:^|[/"'\s])scripts\/burnoff-statusline\.mjs(?:["'\s]|$)/i.test(cmd) &&
    (/burnoff/i.test(cmd) || cmd.includes(normalizeCommandPath(path.join(PACKAGE_ROOT, 'scripts'))))
  ) {
    return true;
  }
  return (
    /(?:^|[/"'\s])hooks\/(?:(?:pre|post)-tool-use|session-lifecycle|user-prompt-submit)\.mjs(?:["'\s]|$)/i.test(cmd) &&
    (/burnoff/i.test(cmd) || cmd.includes(normalizeCommandPath(path.join(PACKAGE_ROOT, 'hooks'))))
  );
}

/**
 * Returns `true` when `relativePath` is already tracked in the Git index for `cwd`.
 * `.git/info/exclude` and `.gitignore` have no effect on tracked files (`BUG-35`).
 */
export function isGitTrackedFile(cwd, relativePath, options = {}) {
  const repoDir = path.resolve(cwd || process.cwd());
  const gitDir = resolveGitDir(repoDir);
  if (!gitDir) return false;
  const exec = options.execFileSyncFn || execFileSync;
  if (!options.execFileSyncFn && !fs.existsSync(path.join(gitDir, 'index'))) {
    return false;
  }
  const rel = String(relativePath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  if (!rel) return false;
  try {
    exec('git', ['ls-files', '--error-unmatch', '--', rel], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
      windowsHide: true
    });
    return true;
  } catch (err) {
    noteSuppressed('cli:init_git_ls_files', err);
    return false;
  }
}

function buildExcludeBlock(patterns = CLAUDE_EXCLUDE_PATTERNS) {
  return [EXCLUDE_START_MARKER, ...patterns, EXCLUDE_END_MARKER].join('\n');
}

function upsertExcludeBlock(existingContent = '', patterns = CLAUDE_EXCLUDE_PATTERNS) {
  const block = buildExcludeBlock(patterns);
  const blockRe = new RegExp(`${EXCLUDE_START_MARKER}[\\s\\S]*?${EXCLUDE_END_MARKER}\\r?\\n?`, 'g');
  const stripped = String(existingContent || '')
    .replace(blockRe, '')
    .replace(/\s+$/, '');
  if (!stripped) return `${block}\n`;
  return `${stripped}\n\n${block}\n`;
}

function removeExcludeBlock(existingContent = '') {
  const blockRe = new RegExp(`(?:\\r?\\n)*${EXCLUDE_START_MARKER}[\\s\\S]*?${EXCLUDE_END_MARKER}\\r?\\n?`, 'g');
  const next = String(existingContent || '')
    .replace(blockRe, '')
    .replace(/\s+$/, '');
  return next ? `${next}\n` : '';
}

function filterOutBurnoffMatcherGroups(groups) {
  if (!Array.isArray(groups)) return [];
  const kept = [];
  for (const group of groups) {
    if (!group || typeof group !== 'object') continue;
    if (!Array.isArray(group.hooks)) {
      if (!isBurnoffCommand(group.command)) kept.push(group);
      continue;
    }
    const remainingHooks = group.hooks.filter((h) => !isBurnoffCommand(h?.command));
    if (remainingHooks.length > 0) {
      kept.push({ ...group, hooks: remainingHooks });
    }
  }
  return kept;
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Reads and parses a settings file strictly first, then JSONC read-only fallback.
 * Never returns `{}` on parse errors so callers cannot overwrite damaged user files.
 */
function readSettingsFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return { status: 'missing' };
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const stripped = raw.replace(/^\uFEFF/, '');
  let strictErr = null;
  try {
    const parsed = JSON.parse(stripped);
    if (isPlainObject(parsed)) {
      return { status: 'ok', data: parsed, raw };
    }
    return { status: 'not-object', raw };
  } catch (err) {
    strictErr = err;
  }

  try {
    const jsoncParsed = parseJsoncString(stripped);
    if (isPlainObject(jsoncParsed)) {
      return { status: 'jsonc-readonly', data: jsoncParsed, raw, error: strictErr };
    }
    return { status: 'not-object', raw };
  } catch {
    return { status: 'unparseable', error: strictErr, raw };
  }
}

function validateManagedHooksShape(data, managedEvents) {
  if (!isPlainObject(data)) return 'top-level settings value must be a JSON object';
  if (data.hooks === undefined) return null;
  if (!isPlainObject(data.hooks)) return '"hooks" must be a JSON object';
  for (const evt of managedEvents) {
    if (data.hooks[evt] !== undefined && !Array.isArray(data.hooks[evt])) {
      return `"hooks.${evt}" must be a JSON array`;
    }
  }
  return null;
}

function formatSettingsRefusal(filePath, readRes, shapeError, isGlobal) {
  let detail;
  if (shapeError) {
    detail = `${filePath} has invalid hook shape (${shapeError})`;
  } else if (readRes.status === 'jsonc-readonly') {
    detail = `${filePath} uses JSONC comments or trailing commas and is treated as read-only (${readRes.error?.message || 'non-strict JSON'})`;
  } else if (readRes.status === 'not-object') {
    detail = `${filePath} must contain a JSON object at top level`;
  } else {
    detail = `${filePath} failed to parse as JSON (${readRes.error?.message || 'invalid JSON'})`;
  }
  const suggestion = isGlobal
    ? 'Fix the file or install locally without --global (.claude/settings.local.json).'
    : 'Fix the file before re-running burnoff.';
  return `${detail}. ${suggestion}`;
}

function getCreatedSettingsManifestPath({ cwd, homeDir, isGlobal }) {
  const baseDir = isGlobal ? getBurnoffHomeDir(homeDir) : getWorkspaceStateDir(cwd, homeDir);
  return path.join(baseDir, 'created_settings_manifest.json');
}

function readCreatedSettingsManifest(manifestPath) {
  if (!fs.existsSync(manifestPath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function markSettingsCreatedByBurnoff(manifestPath, targetPath, dryRun) {
  if (dryRun) return;
  const resolved = path.resolve(targetPath);
  const manifest = readCreatedSettingsManifest(manifestPath);
  if (manifest[resolved] === true) return;
  manifest[resolved] = true;
  ensureDirSync(path.dirname(manifestPath), 0o700);
  atomicWriteJsonSync(manifestPath, manifest, { mode: 0o600 });
}

function isSettingsCreatedByBurnoff(manifestPath, targetPath) {
  const resolved = path.resolve(targetPath);
  const manifest = readCreatedSettingsManifest(manifestPath);
  return manifest[resolved] === true;
}

function clearSettingsCreatedByBurnoff(manifestPath, targetPath, dryRun) {
  if (dryRun || !fs.existsSync(manifestPath)) return;
  const resolved = path.resolve(targetPath);
  const manifest = readCreatedSettingsManifest(manifestPath);
  if (!Object.prototype.hasOwnProperty.call(manifest, resolved)) return;
  delete manifest[resolved];
  atomicWriteJsonSync(manifestPath, manifest, { mode: 0o600 });
}

function backupSettingsFile(filePath, raw, dryRun) {
  const backupPath = `${filePath}.burnoff-bak`;
  if (!dryRun) {
    atomicWriteFileSync(backupPath, raw, { encoding: 'utf8', mode: 0o600 });
  }
  return backupPath;
}

/**
 * Detects the installed Claude Code CLI version (e.g. `2.1.332`), or `null` when unavailable.
 * Explicit `options.claudeVersion` / `options.claudeCodeVersion` takes precedence for deterministic tests.
 */
export function detectInstalledClaudeCodeVersion(options = {}) {
  const explicit = options.claudeVersion ?? options.claudeCodeVersion ?? null;
  if (typeof explicit === 'string' && explicit.trim()) {
    return explicit.trim().match(/(\d+\.\d+\.\d+)/)?.[1] || null;
  }
  if (options.detectClaudeVersion === false) return null;
  try {
    const exec = options.execFileSyncFn || execFileSync;
    const raw = exec('claude', ['--version'], {
      encoding: 'utf8',
      timeout: 800,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return String(raw || '').match(/(\d+\.\d+\.\d+)/)?.[1] || null;
  } catch (err) {
    noteSuppressed('cli:init_detect_claude_version', err);
    return null;
  }
}

function buildHookShimSource(fallbackPackageRoot, options = {}) {
  const fallback = normalizeCommandPath(fallbackPackageRoot);
  const extraGlobalDirs = Array.isArray(options.globalNodeModules)
    ? options.globalNodeModules.map((d) => String(d || '').trim()).filter(Boolean)
    : [];
  return `import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const hookArgMap = {
  post: ['hooks', 'post-tool-use.mjs'],
  session: ['hooks', 'session-lifecycle.mjs'],
  prompt: ['hooks', 'user-prompt-submit.mjs'],
  statusline: ['scripts', 'burnoff-statusline.mjs'],
  pre: ['hooks', 'pre-tool-use.mjs']
};
const targetKey = hookArgMap[process.argv[2]] ? process.argv[2] : 'pre';
const targetParts = hookArgMap[targetKey];
const cwd = process.cwd();
const parentDir = path.dirname(cwd);
const shimDir = path.dirname(fileURLToPath(import.meta.url));
const candidates = [
  path.join(cwd, 'node_modules', 'burnoff', ...targetParts),
  path.join(parentDir, 'node_modules', 'burnoff', ...targetParts),
  path.join(shimDir, '..', 'node_modules', 'burnoff', ...targetParts)
];

for (const baseDir of [cwd, parentDir, path.join(shimDir, '..')]) {
  try {
    const req = createRequire(path.join(baseDir, 'package.json'));
    const pkgPath = req.resolve('burnoff/package.json');
    candidates.push(path.join(path.dirname(pkgPath), ...targetParts));
  } catch (err) {
    if (process.env.BURNOFF_DEBUG === '1') {
      process.stderr.write('[burnoff] hook shim require probe failed: ' + (err?.message || String(err)) + '\\n');
    }
  }
}

candidates.push(path.join(${JSON.stringify(fallback)}, ...targetParts));

// Deterministic zero-spawn global npm node_modules probes (never spawns npm inside hooks)
const globalNodeModules = [...${JSON.stringify(extraGlobalDirs)}];
if (process.env.APPDATA) {
  globalNodeModules.push(path.join(process.env.APPDATA, 'npm', 'node_modules'));
}
if (process.env.NPM_CONFIG_PREFIX) {
  globalNodeModules.push(
    path.join(process.env.NPM_CONFIG_PREFIX, 'lib', 'node_modules'),
    path.join(process.env.NPM_CONFIG_PREFIX, 'node_modules')
  );
}
if (process.execPath) {
  const execDir = path.dirname(process.execPath);
  globalNodeModules.push(
    path.resolve(execDir, '..', 'lib', 'node_modules'),
    path.join(execDir, 'node_modules')
  );
}
if (process.env.NODE_PATH) {
  for (const seg of process.env.NODE_PATH.split(path.delimiter)) {
    if (seg && seg.trim()) globalNodeModules.push(seg.trim());
  }
}
for (const gm of globalNodeModules) {
  if (gm) candidates.push(path.join(gm, 'burnoff', ...targetParts));
}

const resolved = candidates.find((p) => {
  try {
    return fs.existsSync(p);
  } catch (err) {
    if (process.env.BURNOFF_DEBUG === '1') {
      process.stderr.write('[burnoff] hook shim path probe failed: ' + (err?.message || String(err)) + '\\n');
    }
    return false;
  }
});

if (!resolved) {
  const failClosedPre =
    targetKey === 'pre' &&
    String(process.env.BURNOFF_PRETOOL_FAIL_MODE || '').trim().toLowerCase() === 'closed';
  process.stderr.write(
    '[burnoff] Hook target missing (ephemeral npx cache cleared). Install persistently: npm i -g burnoff or npm i -D burnoff.\\n'
  );
  process.exit(failClosedPre ? 2 : 0);
}

// Hooks gate their CLI entrypoint on argv[1]; publish the real hook path so the dynamic import runs it.
process.env.BURNOFF_SHIM_TARGET = resolved;
await import(pathToFileURL(resolved).href);
`;
}

/**
 * Builds the Claude Code `"statusLine"` shell command pointing to Burnoff's
 * zero-dependency status-line script (or hook shim when installed from npx).
 */
export function buildBurnoffStatuslineCommand({ packageRoot = PACKAGE_ROOT, shimPath = null } = {}) {
  if (shimPath) {
    return `node "${normalizeCommandPath(shimPath)}" statusline`;
  }
  const root = path.resolve(packageRoot || PACKAGE_ROOT);
  return `node "${normalizeCommandPath(path.join(root, 'scripts', 'burnoff-statusline.mjs'))}"`;
}

function makeClaudeHookGroup(command, timeout, matcher = null) {
  return [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command, timeout }] }];
}

/**
 * Builds Claude Code hook definitions pointing to Burnoff's fast-shell hooks.
 * Emits the 6 core events (`PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `SessionStart`,
 * `PreCompact`, `SubagentStop`) by default; opt-in/version-gated events (`PreSkillShellCommand`,
 * `UserPromptSubmit`, `PreModelSwitch`, `PostModelSwitch`) are added only when enabled.
 */
export function buildClaudeHooksConfig(options = {}) {
  const pluginRoot =
    typeof options.pluginRoot === 'string' && options.pluginRoot.trim()
      ? options.pluginRoot.trim().replace(/[\\/]+$/, '')
      : '';
  const root = path.resolve(options.packageRoot || PACKAGE_ROOT);
  const cmdForHook = (shimKey, hookFile) => {
    if (options.shimPath) return `node "${normalizeCommandPath(options.shimPath)}" ${shimKey}`;
    if (pluginRoot) return `node "${pluginRoot}/hooks/${hookFile}"`;
    return `node "${normalizeCommandPath(path.join(root, 'hooks', hookFile))}"`;
  };
  const preCmd = cmdForHook('pre', 'pre-tool-use.mjs');
  const postCmd = cmdForHook('post', 'post-tool-use.mjs');
  const sessionCmd = cmdForHook('session', 'session-lifecycle.mjs');
  const promptCmd = cmdForHook('prompt', 'user-prompt-submit.mjs');
  const timeout = Number.isFinite(Number(options.timeout)) ? Number(options.timeout) : 5;
  const includeAll = options.includeAllOptionalHooks === true;

  const hooks = {
    PreToolUse: makeClaudeHookGroup(preCmd, timeout, options.preMatcher || PRE_TOOL_MATCHER),
    PostToolUse: makeClaudeHookGroup(postCmd, timeout, options.postMatcher || POST_TOOL_MATCHER),
    PostToolUseFailure: makeClaudeHookGroup(postCmd, timeout, options.postMatcher || POST_TOOL_MATCHER),
    SessionStart: makeClaudeHookGroup(sessionCmd, timeout, options.sessionStartMatcher || SESSION_START_MATCHER),
    PreCompact: makeClaudeHookGroup(sessionCmd, timeout),
    PermissionDenied: makeClaudeHookGroup(sessionCmd, timeout),
    Stop: makeClaudeHookGroup(sessionCmd, timeout)
  };
  if (options.includeSubagentStop !== false) hooks.SubagentStop = makeClaudeHookGroup(sessionCmd, timeout);
  if (includeAll || options.includePreSkillShellCommand === true) {
    hooks.PreSkillShellCommand = makeClaudeHookGroup(preCmd, timeout);
  }
  if (includeAll || options.includeModelSwitchHooks === true) {
    hooks.PreModelSwitch = makeClaudeHookGroup(sessionCmd, timeout);
    hooks.PostModelSwitch = makeClaudeHookGroup(sessionCmd, timeout);
  }
  if (includeAll || options.includeUserPromptSubmit === true) {
    hooks.UserPromptSubmit = makeClaudeHookGroup(promptCmd, timeout);
  }
  return hooks;
}

/**
 * Builds the Claude Code plugin manifest (`hooks/hooks.json`) directly from `buildClaudeHooksConfig()`
 * so shipped plugin defaults stay locked to `burnoff init` defaults.
 */
export function buildClaudePluginHooksManifest(options = {}) {
  return {
    hooks: buildClaudeHooksConfig({
      pluginRoot: '${CLAUDE_PLUGIN_ROOT}',
      ...options
    })
  };
}

/**
 * Returns true if an Antigravity hook command contains single or double quotes.
 * Antigravity splits hook commands on whitespace without a shell, passing quotes literally.
 */
export function hasQuotedAntigravityPath(command = '') {
  return /["']/.test(String(command || ''));
}

function computeAntigravityWorkspaceHash(cwd = process.cwd()) {
  return crypto
    .createHash('sha1')
    .update(path.resolve(cwd || process.cwd()).toLowerCase())
    .digest('hex')
    .slice(0, 10);
}

function isAncestorWritable(targetPath) {
  let cur = path.dirname(path.resolve(targetPath));
  while (cur) {
    if (fs.existsSync(cur)) {
      try {
        fs.accessSync(cur, fs.constants.W_OK);
        return true;
      } catch (err) {
        noteSuppressed('cli:init_check_ancestor_writable', err);
        return false;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

/** True when a path contains no whitespace and can be embedded unquoted in an Antigravity hook command. */
function isSpaceFreeCommandPath(filePath) {
  const norm = normalizeCommandPath(filePath);
  return Boolean(norm) && !/\s/.test(norm);
}

/**
 * Resolves a space-free Node executable path for shell-less hook runners (like Antigravity).
 * On Windows, resolves the 8.3 short path (e.g., `C:/PROGRA~1/nodejs/node.exe`) when `execPath`
 * contains whitespace; falls back to `'node'` only if 8.3 short names are unavailable.
 */
export function resolveSpaceFreeNodeBinary(execPath = process.execPath) {
  const candidate = String(execPath || '').trim();
  if (!candidate) return 'node';
  if (isSpaceFreeCommandPath(candidate)) {
    return normalizeCommandPath(candidate);
  }
  if (process.platform === 'win32' && !/["%&|^<>!\r\n]/.test(candidate)) {
    try {
      const shortRaw = execFileSync('cmd.exe', ['/d', '/s', '/c', `"for %I in ("${candidate}") do @echo %~sI"`], {
        encoding: 'utf8',
        timeout: 1500,
        windowsVerbatimArguments: true,
        windowsHide: true
      }).trim();
      if (shortRaw && isSpaceFreeCommandPath(shortRaw) && fs.existsSync(shortRaw)) {
        return normalizeCommandPath(shortRaw);
      }
    } catch (err) {
      noteSuppressed('cli:init_win32_short_node_path', err);
    }
  }
  return 'node';
}

/**
 * Chooses where the Antigravity hook shim lives so the emitted command is always an
 * absolute, unquoted, space-free path (eliminating cwd ambiguity across `.agents/` vs workspace root).
 */
export function planAntigravityShim({
  useShim = false,
  isGlobal = false,
  cwd,
  homeDir,
  pkgRoot,
  claudeShimPath = null
} = {}) {
  const warnings = [];
  const hookTargets = ['pre-tool-use.mjs', 'post-tool-use.mjs'].map((f) => path.join(pkgRoot, 'hooks', f));
  const homeShim = path.join(homeDir, '.burnoff', 'bin', 'hook-shim.mjs');
  const cwdShim = path.join(cwd, '.burnoff', 'hook-shim.mjs');

  if (!useShim && hookTargets.every(isSpaceFreeCommandPath)) {
    return { shimPath: null, relativeShim: null, warnings };
  }

  const preferred = useShim ? claudeShimPath || (isGlobal ? homeShim : cwdShim) : null;
  if (preferred && isSpaceFreeCommandPath(preferred)) {
    return { shimPath: preferred, relativeShim: null, warnings };
  }
  if (isSpaceFreeCommandPath(homeShim)) {
    return { shimPath: homeShim, relativeShim: null, warnings };
  }
  if (!isGlobal && isSpaceFreeCommandPath(cwdShim)) {
    return { shimPath: cwdShim, relativeShim: null, warnings };
  }

  const wsHash = computeAntigravityWorkspaceHash(cwd);
  const shimFileName = isGlobal ? 'hook-shim.mjs' : `${wsHash}-hook-shim.mjs`;
  const tmpShim = path.join(os.tmpdir(), 'burnoff', 'bin', shimFileName);
  if (isSpaceFreeCommandPath(tmpShim)) {
    warnings.push(
      `Workspace/home path contains whitespace; installed the Antigravity hook shim under ${normalizeCommandPath(tmpShim)} (absolute, space-free). Re-run "burnoff init --client antigravity${isGlobal ? ' --global' : ''}" if the OS clears the temp directory.`
    );
    return { shimPath: tmpShim, relativeShim: null, warnings };
  }

  const platformFallback =
    process.platform === 'win32'
      ? path.join(process.env.PUBLIC || 'C:\\Users\\Public', '.burnoff', 'bin', shimFileName)
      : path.posix.join('/tmp', 'burnoff', 'bin', shimFileName);
  if (isSpaceFreeCommandPath(platformFallback) && isAncestorWritable(platformFallback)) {
    warnings.push(
      `Home and temp paths contain whitespace; installed the Antigravity hook shim under ${normalizeCommandPath(platformFallback)} (absolute, space-free).`
    );
    return { shimPath: platformFallback, relativeShim: null, warnings };
  }

  warnings.push(
    'Package, workspace, home, and temp directories all contain whitespace; Antigravity splits hook commands on whitespace, so the hook may fail to spawn.'
  );
  return { shimPath: isGlobal ? homeShim : cwdShim, relativeShim: null, warnings };
}

function resolveAntigravityHookCommand(hookFileName, shimArg, options = {}) {
  const root = path.resolve(options.packageRoot || PACKAGE_ROOT);
  const absTarget = options.shimPath ? path.resolve(options.shimPath) : path.join(root, 'hooks', hookFileName);
  const suffix = options.shimPath ? ` ${shimArg}` : '';
  const normAbs = normalizeCommandPath(absTarget);
  const nodeBin =
    typeof options.nodeBinary === 'string' && isSpaceFreeCommandPath(options.nodeBinary)
      ? normalizeCommandPath(options.nodeBinary)
      : resolveSpaceFreeNodeBinary(options.execPath || process.execPath);
  return `${nodeBin} ${normAbs}${suffix}`;
}

/**
 * Builds Google Antigravity `hooks.json` `"burnoff"` entry supporting both Antigravity 2.0 and IDE v1.
 */
export function buildAntigravityHooksConfig(options = {}) {
  const preCmd = resolveAntigravityHookCommand('pre-tool-use.mjs', 'pre', options);
  const postCmd = resolveAntigravityHookCommand('post-tool-use.mjs', 'post', options);
  const timeout = Number.isFinite(Number(options.timeout)) ? Number(options.timeout) : 5;

  return {
    enabled: true,
    PreToolUse: [
      {
        matcher: options.preMatcher || ANTIGRAVITY_PRE_TOOL_MATCHER,
        hooks: [
          {
            type: 'command',
            command: preCmd,
            timeout
          }
        ]
      }
    ],
    PostToolUse: [
      {
        matcher: options.postMatcher || ANTIGRAVITY_POST_TOOL_MATCHER,
        hooks: [
          {
            type: 'command',
            command: postCmd,
            timeout
          }
        ]
      }
    ]
  };
}

export function resolveInitClients(clientOpt = 'claude', { cwd = process.cwd(), homeDir = getHomeDir() } = {}) {
  const raw = String(clientOpt || 'claude')
    .trim()
    .toLowerCase();
  if (raw === 'antigravity' || raw === 'ag') return ['antigravity'];
  if (raw === 'both' || raw === 'all') return ['claude', 'antigravity'];
  if (raw === 'auto') {
    const detected = [];
    if (fs.existsSync(path.join(cwd, '.claude'))) detected.push('claude');
    if (fs.existsSync(path.join(cwd, '.agents')) || fs.existsSync(path.join(homeDir, '.gemini', 'config'))) {
      detected.push('antigravity');
    }
    return detected.length > 0 ? detected : ['claude'];
  }
  return ['claude'];
}

const MANAGED_CLAUDE_HOOK_EVENTS = Object.freeze([
  'PreToolUse',
  'PreSkillShellCommand',
  'PostToolUse',
  'PostToolUseFailure',
  'SessionStart',
  'PreCompact',
  'PermissionDenied',
  'Stop',
  'SubagentStop',
  'PreModelSwitch',
  'PostModelSwitch',
  'UserPromptSubmit'
]);

function checkTrackedFilesForInit({
  cwd,
  installClaude,
  installAntigravity,
  force,
  dryRun,
  clients,
  isGlobal,
  options,
  warnings
}) {
  if (isGlobal) return null;
  const trackedAntigravity = installAntigravity && isGitTrackedFile(cwd, '.agents/hooks.json', options);
  const trackedClaudeLocal = installClaude && isGitTrackedFile(cwd, '.claude/settings.local.json', options);
  if ((trackedAntigravity || trackedClaudeLocal) && !force) {
    const relTarget = trackedAntigravity ? '.agents/hooks.json' : '.claude/settings.local.json';
    const trackedPath = path.join(cwd, ...relTarget.split('/'));
    const globalHint = trackedAntigravity ? 'burnoff init --client antigravity --global' : 'burnoff init --global';
    const message =
      `Refusing to write machine-local absolute paths into git-tracked ${relTarget} (.git/info/exclude cannot ignore tracked files, so "git commit -a" would commit your local paths). ` +
      `Install globally with "${globalHint}", untrack first with "git rm --cached ${relTarget}", or pass --force to write anyway.`;
    return {
      ok: false,
      error: trackedAntigravity ? 'TRACKED_ANTIGRAVITY_HOOKS' : 'TRACKED_CLAUDE_SETTINGS_LOCAL',
      message,
      dryRun,
      cwd,
      clients,
      global: isGlobal,
      trackedPath,
      warnings: [message]
    };
  }
  if (trackedAntigravity) {
    warnings.push(
      '.agents/hooks.json is tracked in git (.git/info/exclude has no effect on tracked files); avoid "git commit -a" or run "git rm --cached .agents/hooks.json" so your machine-local paths are not committed.'
    );
  }
  if (trackedClaudeLocal) {
    warnings.push(
      '.claude/settings.local.json is tracked in git (.git/info/exclude has no effect on tracked files); run "git rm --cached .claude/settings.local.json" so your machine-local paths are not committed.'
    );
  }
  return null;
}

function buildInitClaudeHookOptions(cwd, options, pkgRoot, shimPath) {
  const policy = options.policy || loadBurnoffPolicy(cwd);
  const detectedClaudeVersion = detectInstalledClaudeCodeVersion(options);
  const includePreSkillShellCommand =
    options.includeAllOptionalHooks === true ||
    options.includePreSkillShellCommand === true ||
    (Boolean(detectedClaudeVersion) && compareSemver(detectedClaudeVersion, CLAUDE_PRE_SKILL_SHELL_MIN_VERSION) >= 0);
  const includeUserPromptSubmit =
    options.includeAllOptionalHooks === true ||
    options.includeUserPromptSubmit === true ||
    policy.guards?.promptCoachEnabled === true;
  const includeModelSwitchHooks =
    options.includeAllOptionalHooks === true ||
    options.includeModelSwitchHooks === true ||
    (Boolean(policy.guards?.modelSwitchAction) && policy.guards.modelSwitchAction !== 'allow');
  return buildClaudeHooksConfig({
    ...options,
    packageRoot: pkgRoot,
    includePreSkillShellCommand,
    includeUserPromptSubmit,
    includeModelSwitchHooks,
    ...(shimPath ? { shimPath } : {})
  });
}

function installClaudeHooksForInit({
  cwd,
  settingsPath,
  pkgRoot,
  shimPath,
  manifestPath,
  isGlobal,
  dryRun,
  explicitMultiClient,
  options,
  backups,
  refusedFiles,
  dryRunMeta
}) {
  const readRes = readSettingsFile(settingsPath);
  const shapeError =
    readRes.status === 'ok' ? validateManagedHooksShape(readRes.data, MANAGED_CLAUDE_HOOK_EVENTS) : null;
  if (
    readRes.status === 'unparseable' ||
    readRes.status === 'not-object' ||
    readRes.status === 'jsonc-readonly' ||
    shapeError
  ) {
    const msg = formatSettingsRefusal(settingsPath, readRes, shapeError, isGlobal);
    refusedFiles.push({ path: settingsPath, status: shapeError ? 'invalid-hooks' : readRes.status, message: msg });
    if (!explicitMultiClient) {
      return {
        hooks: null,
        statusLineWired: false,
        installed: false,
        earlyRefusal: {
          ok: false,
          error: 'SETTINGS_PARSE_REFUSED',
          message: msg,
          ...dryRunMeta,
          settingsPath,
          refusedFiles,
          backups
        }
      };
    }
    return { hooks: null, statusLineWired: false, installed: false, earlyRefusal: null };
  }

  const current = readRes.status === 'ok' ? readRes.data : {};
  const hooks = buildInitClaudeHookOptions(cwd, options, pkgRoot, shimPath);
  const nextHooks = isPlainObject(current.hooks) ? { ...current.hooks } : {};
  for (const evt of MANAGED_CLAUDE_HOOK_EVENTS) {
    const prev = filterOutBurnoffMatcherGroups(nextHooks[evt]);
    const added = Array.isArray(hooks[evt]) ? hooks[evt] : null;
    if (added) nextHooks[evt] = [...prev, ...added];
    else if (prev.length > 0) nextHooks[evt] = prev;
    else delete nextHooks[evt];
  }

  const nextSettings = { ...current, hooks: nextHooks };
  let statusLineWired = false;
  if (!current.statusLine && !options.noStatusline) {
    nextSettings.statusLine = {
      type: 'command',
      command: buildBurnoffStatuslineCommand({ packageRoot: pkgRoot, shimPath })
    };
    statusLineWired = true;
  }
  if (readRes.status === 'ok') backups.push(backupSettingsFile(settingsPath, readRes.raw, dryRun));
  else if (readRes.status === 'missing') markSettingsCreatedByBurnoff(manifestPath, settingsPath, dryRun);
  if (!dryRun) {
    if (shimPath) atomicWriteFileSync(shimPath, buildHookShimSource(pkgRoot, options), { encoding: 'utf8' });
    atomicWriteJsonSync(settingsPath, nextSettings);
  }
  return { hooks, statusLineWired, installed: true, earlyRefusal: null };
}

function installAntigravityHooksForInit({
  cwd,
  homeDir,
  pkgRoot,
  shimPath,
  agShimPath,
  agPlan,
  manifestPath,
  isGlobal,
  dryRun,
  options,
  backups,
  refusedFiles
}) {
  const antigravityHooksPath = isGlobal
    ? path.join(homeDir, '.gemini', 'config', 'hooks.json')
    : path.join(cwd, '.agents', 'hooks.json');
  const readAg = readSettingsFile(antigravityHooksPath);
  if (readAg.status === 'unparseable' || readAg.status === 'not-object' || readAg.status === 'jsonc-readonly') {
    const msg = formatSettingsRefusal(antigravityHooksPath, readAg, null, isGlobal);
    refusedFiles.push({ path: antigravityHooksPath, status: readAg.status, message: msg });
    return { antigravityHooksPath, antigravityHooks: null, installed: false };
  }
  const antigravityHooks = buildAntigravityHooksConfig({
    ...options,
    cwd,
    homeDir,
    hooksDir: path.dirname(antigravityHooksPath),
    global: isGlobal,
    packageRoot: pkgRoot,
    ...(agShimPath ? { shimPath: agShimPath } : {}),
    ...(agPlan.relativeShim ? { relativeShim: agPlan.relativeShim } : {})
  });
  const currentAg = readAg.status === 'ok' ? readAg.data : {};
  const nextAg = { ...currentAg, burnoff: antigravityHooks };
  if (readAg.status === 'ok') backups.push(backupSettingsFile(antigravityHooksPath, readAg.raw, dryRun));
  else if (readAg.status === 'missing') markSettingsCreatedByBurnoff(manifestPath, antigravityHooksPath, dryRun);
  if (!dryRun) {
    if (agShimPath && agShimPath !== shimPath) {
      atomicWriteFileSync(agShimPath, buildHookShimSource(pkgRoot, options), { encoding: 'utf8' });
    }
    atomicWriteJsonSync(antigravityHooksPath, nextAg);
  }
  return { antigravityHooksPath, antigravityHooks, installed: true };
}

function updateGitExcludeForInit(cwd, isGlobal, claudeInstalled, antigravityInstalled, dryRun) {
  // Global installs never touch a project's .git/info/exclude.
  const gitDir = !isGlobal && (claudeInstalled || antigravityInstalled) ? resolveGitDir(cwd) : null;
  if (!gitDir) return { excludePath: null, excludeUpdated: false };
  const excludePath = path.join(gitDir, 'info', 'exclude');
  const prevExclude = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
  const patterns = [
    ...(claudeInstalled ? CLAUDE_EXCLUDE_PATTERNS : []),
    ...(antigravityInstalled ? ANTIGRAVITY_EXCLUDE_PATTERNS : [])
  ].filter((p, idx, arr) => arr.indexOf(p) === idx);
  const nextExclude = upsertExcludeBlock(prevExclude, patterns);
  let excludeUpdated = false;
  if (nextExclude !== prevExclude) {
    excludeUpdated = true;
    if (!dryRun) atomicWriteFileSync(excludePath, nextExclude, { encoding: 'utf8' });
  }
  return { excludePath, excludeUpdated };
}

function formatInitBurnoffResponse({
  dryRun,
  cwd,
  clients,
  isGlobal,
  settingsPath,
  claudeRes,
  agRes,
  shimPath,
  agShimPath,
  ephemeralNpx,
  backups,
  warnings,
  excludePath,
  excludeUpdated,
  refusedFiles,
  options
}) {
  const rawPreset = String(options?.preset || 'core')
    .trim()
    .toLowerCase();
  const preset = rawPreset === 'all' ? 'all' : 'core';
  const baseResult = {
    dryRun,
    cwd,
    clients,
    global: isGlobal,
    preset,
    settingsPath,
    statusLineWired: claudeRes.statusLineWired,
    antigravityHooksPath: agRes.antigravityHooksPath,
    shimPath: shimPath || agShimPath,
    ephemeralNpx,
    backups,
    warnings,
    excludePath,
    excludeUpdated,
    hooks: claudeRes.hooks,
    antigravityHooks: agRes.antigravityHooks
  };
  if (refusedFiles.length > 0) {
    return {
      ok: false,
      error: 'SETTINGS_PARSE_REFUSED',
      message: refusedFiles.map((r) => r.message).join(' '),
      ...baseResult,
      refusedFiles
    };
  }
  return { ok: true, ...baseResult };
}

function prepareInitShimPlans({
  installClaude,
  installAntigravity,
  useShim,
  isGlobal,
  cwd,
  homeDir,
  pkgRoot,
  ephemeralNpx,
  warnings
}) {
  // Global Claude installs live in ~/.claude (settings.json); project installs stay in <cwd>/.claude.
  const claudeDir = isGlobal ? path.join(homeDir, '.claude') : path.join(cwd, '.claude');
  const shimPath = installClaude && useShim ? path.join(claudeDir, 'burnoff-hook-shim.mjs') : null;
  const agPlan = installAntigravity
    ? planAntigravityShim({ useShim, isGlobal, cwd, homeDir, pkgRoot, claudeShimPath: shimPath })
    : { shimPath: null, relativeShim: null, warnings: [] };
  const agShimPath = agPlan.shimPath;
  warnings.push(...agPlan.warnings);
  if (ephemeralNpx) {
    const label = agShimPath && !shimPath ? '.burnoff/hook-shim.mjs' : '.claude/burnoff-hook-shim.mjs';
    warnings.push(
      `Ephemeral npx cache path detected; wrote ${label}. Install persistently with "npm i -D burnoff" or "npm i -g burnoff".`
    );
  }
  return { shimPath, agPlan, agShimPath };
}

/**
 * Installs Burnoff hooks for Claude Code (`.claude/settings.local.json`) and/or
 * Google Antigravity (`.agents/hooks.json` or `--global` `~/.gemini/config/hooks.json`).
 */
export function initBurnoff(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const homeDir = options.homeDir || getHomeDir();
  const dryRun = Boolean(options.dryRun);
  const isGlobal = Boolean(options.global);
  const pkgRoot = path.resolve(options.packageRoot || PACKAGE_ROOT);
  const ephemeralNpx = isEphemeralNpxPath(pkgRoot);
  const useShim = Boolean(options.useShim || ephemeralNpx);
  const clients = resolveInitClients(options.client || 'claude', { cwd, homeDir });
  const installClaude = clients.includes('claude');
  const installAntigravity = clients.includes('antigravity');
  const warnings = [];
  const baseCtx = { cwd, homeDir, dryRun, isGlobal, pkgRoot, clients, warnings, options };

  const trackedRefusal = checkTrackedFilesForInit({
    ...baseCtx,
    installClaude,
    installAntigravity,
    force: Boolean(options.force)
  });
  if (trackedRefusal) return trackedRefusal;

  const { shimPath, agPlan, agShimPath } = prepareInitShimPlans({
    ...baseCtx,
    installClaude,
    installAntigravity,
    useShim,
    ephemeralNpx
  });
  const manifestPath = getCreatedSettingsManifestPath({ cwd, homeDir, isGlobal });
  const explicitMultiClient = ['both', 'all'].includes(
    String(options.client || '')
      .trim()
      .toLowerCase()
  );
  const backups = [];
  const refusedFiles = [];
  const settingsPath = isGlobal
    ? path.join(homeDir, '.claude', 'settings.json')
    : path.join(cwd, '.claude', 'settings.local.json');
  const sharedInstall = {
    ...baseCtx,
    settingsPath,
    shimPath,
    manifestPath,
    explicitMultiClient,
    backups,
    refusedFiles
  };

  const claudeRes = installClaude
    ? installClaudeHooksForInit({ ...sharedInstall, dryRunMeta: { dryRun, cwd, clients, global: isGlobal, warnings } })
    : { hooks: null, statusLineWired: false, installed: false, earlyRefusal: null };
  if (claudeRes.earlyRefusal) return claudeRes.earlyRefusal;

  const agRes = installAntigravity
    ? installAntigravityHooksForInit({ ...sharedInstall, agShimPath, agPlan })
    : { antigravityHooksPath: null, antigravityHooks: null, installed: false };

  const { excludePath, excludeUpdated } = updateGitExcludeForInit(
    cwd,
    isGlobal,
    claudeRes.installed,
    agRes.installed,
    dryRun
  );
  return formatInitBurnoffResponse({
    ...sharedInstall,
    claudeRes,
    agRes,
    agShimPath,
    ephemeralNpx,
    excludePath,
    excludeUpdated
  });
}

function removeEmptyDirSafely(dirPath, isGlobal, errTag) {
  try {
    if (!isGlobal && fs.existsSync(dirPath) && fs.readdirSync(dirPath).length === 0) {
      fs.rmdirSync(dirPath);
    }
  } catch (err) {
    noteSuppressed(errTag, err);
  }
}

function stripBurnoffFromClaudeSettings(current) {
  const nextHooks = isPlainObject(current.hooks) ? { ...current.hooks } : {};
  for (const evt of MANAGED_CLAUDE_HOOK_EVENTS) {
    if (!nextHooks[evt]) continue;
    const kept = filterOutBurnoffMatcherGroups(nextHooks[evt]);
    if (kept.length > 0) nextHooks[evt] = kept;
    else delete nextHooks[evt];
  }
  const nextSettings = { ...current };
  if (Object.keys(nextHooks).length > 0) nextSettings.hooks = nextHooks;
  else delete nextSettings.hooks;
  if (
    nextSettings.statusLine &&
    typeof nextSettings.statusLine === 'object' &&
    isBurnoffCommand(nextSettings.statusLine.command)
  ) {
    delete nextSettings.statusLine;
  }
  return nextSettings;
}

function uninstallClaudeHooksForUninstall({
  cwd,
  homeDir,
  settingsPath,
  manifestPath,
  isGlobal,
  dryRun,
  backups,
  refusedFiles
}) {
  const readRes = readSettingsFile(settingsPath);
  const shapeError =
    readRes.status === 'ok' ? validateManagedHooksShape(readRes.data, MANAGED_CLAUDE_HOOK_EVENTS) : null;
  if (
    readRes.status === 'unparseable' ||
    readRes.status === 'not-object' ||
    readRes.status === 'jsonc-readonly' ||
    shapeError
  ) {
    const msg = formatSettingsRefusal(settingsPath, readRes, shapeError, isGlobal);
    refusedFiles.push({ path: settingsPath, status: shapeError ? 'invalid-hooks' : readRes.status, message: msg });
    return { removedSettings: false, updatedSettings: false, claudeRefused: true };
  }

  const shimPath = isGlobal
    ? path.join(homeDir, '.claude', 'burnoff-hook-shim.mjs')
    : path.join(cwd, '.claude', 'burnoff-hook-shim.mjs');
  if (fs.existsSync(shimPath) && !dryRun) {
    try {
      fs.unlinkSync(shimPath);
    } catch (err) {
      noteSuppressed('cli:init_unlink_claude_shim', err);
    }
  }
  if (readRes.status !== 'ok') return { removedSettings: false, updatedSettings: false, claudeRefused: false };

  const current = readRes.data;
  const nextSettings = stripBurnoffFromClaudeSettings(current);
  const canUnlink = Object.keys(nextSettings).length === 0 && isSettingsCreatedByBurnoff(manifestPath, settingsPath);
  if (canUnlink) {
    if (!dryRun) {
      fs.unlinkSync(settingsPath);
      clearSettingsCreatedByBurnoff(manifestPath, settingsPath, dryRun);
      removeEmptyDirSafely(path.dirname(settingsPath), isGlobal, 'cli:init_rmdir_empty_claude');
    }
    return { removedSettings: true, updatedSettings: false, claudeRefused: false };
  }
  if (JSON.stringify(nextSettings) !== JSON.stringify(current)) {
    backups.push(backupSettingsFile(settingsPath, readRes.raw, dryRun));
    if (!dryRun) atomicWriteJsonSync(settingsPath, nextSettings);
    return { removedSettings: false, updatedSettings: true, claudeRefused: false };
  }
  return { removedSettings: false, updatedSettings: false, claudeRefused: false };
}

function collectAntigravityShimPaths(cwd, homeDir, isGlobal) {
  const wsHash = computeAntigravityWorkspaceHash(cwd);
  const agShimPaths = [
    path.join(cwd, '.burnoff', 'hook-shim.mjs'),
    path.join(homeDir, '.burnoff', 'bin', 'hook-shim.mjs'),
    path.join(os.tmpdir(), 'burnoff', 'bin', `${wsHash}-hook-shim.mjs`)
  ];
  if (isGlobal) agShimPaths.push(path.join(os.tmpdir(), 'burnoff', 'bin', 'hook-shim.mjs'));
  if (process.platform === 'win32') {
    const pubRoot = process.env.PUBLIC || 'C:\\Users\\Public';
    agShimPaths.push(path.join(pubRoot, '.burnoff', 'bin', isGlobal ? 'hook-shim.mjs' : `${wsHash}-hook-shim.mjs`));
  } else {
    agShimPaths.push(path.posix.join('/tmp', 'burnoff', 'bin', isGlobal ? 'hook-shim.mjs' : `${wsHash}-hook-shim.mjs`));
  }
  return agShimPaths;
}

function uninstallAntigravityHooksForUninstall({
  cwd,
  homeDir,
  antigravityHooksPath,
  manifestPath,
  isGlobal,
  dryRun,
  backups,
  refusedFiles
}) {
  const readAg = readSettingsFile(antigravityHooksPath);
  if (readAg.status === 'unparseable' || readAg.status === 'not-object' || readAg.status === 'jsonc-readonly') {
    const msg = formatSettingsRefusal(antigravityHooksPath, readAg, null, isGlobal);
    refusedFiles.push({ path: antigravityHooksPath, status: readAg.status, message: msg });
    return { removedAntigravityHooks: false, updatedAntigravityHooks: false };
  }
  for (const agShimPath of collectAntigravityShimPaths(cwd, homeDir, isGlobal)) {
    if (fs.existsSync(agShimPath) && !dryRun) {
      try {
        fs.unlinkSync(agShimPath);
      } catch (err) {
        noteSuppressed('cli:init_unlink_ag_shim', err);
      }
    }
  }
  if (readAg.status !== 'ok' || !Object.prototype.hasOwnProperty.call(readAg.data, 'burnoff')) {
    return { removedAntigravityHooks: false, updatedAntigravityHooks: false };
  }
  const nextAg = { ...readAg.data };
  delete nextAg.burnoff;
  const canUnlinkAg =
    Object.keys(nextAg).length === 0 && isSettingsCreatedByBurnoff(manifestPath, antigravityHooksPath);
  if (canUnlinkAg) {
    if (!dryRun) {
      fs.unlinkSync(antigravityHooksPath);
      clearSettingsCreatedByBurnoff(manifestPath, antigravityHooksPath, dryRun);
      removeEmptyDirSafely(path.dirname(antigravityHooksPath), isGlobal, 'cli:init_rmdir_empty_agents');
    }
    return { removedAntigravityHooks: true, updatedAntigravityHooks: false };
  }
  backups.push(backupSettingsFile(antigravityHooksPath, readAg.raw, dryRun));
  if (!dryRun) atomicWriteJsonSync(antigravityHooksPath, nextAg);
  return { removedAntigravityHooks: false, updatedAntigravityHooks: true };
}

function cleanGitExcludeForUninstall(cwd, isGlobal, hasRefusals, dryRun) {
  const gitDir = isGlobal || hasRefusals ? null : resolveGitDir(cwd);
  if (!gitDir) return { excludePath: null, excludeUpdated: false };
  const excludePath = path.join(gitDir, 'info', 'exclude');
  if (!fs.existsSync(excludePath)) return { excludePath, excludeUpdated: false };
  const prevExclude = fs.readFileSync(excludePath, 'utf8');
  const nextExclude = removeExcludeBlock(prevExclude);
  if (nextExclude === prevExclude) return { excludePath, excludeUpdated: false };
  if (!dryRun) atomicWriteFileSync(excludePath, nextExclude, { encoding: 'utf8' });
  return { excludePath, excludeUpdated: true };
}

/**
 * Removes Burnoff hooks for Claude Code and/or Google Antigravity and cleans `<gitDir>/info/exclude`.
 */
export function uninstallBurnoff(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const homeDir = options.homeDir || getHomeDir();
  const dryRun = Boolean(options.dryRun);
  const isGlobal = Boolean(options.global);
  const clients = options.client ? resolveInitClients(options.client, { cwd, homeDir }) : ['claude', 'antigravity'];
  const uninstallClaude = clients.includes('claude');
  const uninstallAntigravity = clients.includes('antigravity');

  const manifestPath = getCreatedSettingsManifestPath({ cwd, homeDir, isGlobal });
  const explicitMultiClient = ['both', 'all'].includes(
    String(options.client || '')
      .trim()
      .toLowerCase()
  );
  const backups = [];
  const refusedFiles = [];
  const settingsPath = isGlobal
    ? path.join(homeDir, '.claude', 'settings.json')
    : path.join(cwd, '.claude', 'settings.local.json');

  const claudeRes = uninstallClaude
    ? uninstallClaudeHooksForUninstall({
        cwd,
        homeDir,
        settingsPath,
        manifestPath,
        isGlobal,
        dryRun,
        backups,
        refusedFiles
      })
    : { removedSettings: false, updatedSettings: false, claudeRefused: false };

  const antigravityHooksPath = isGlobal
    ? path.join(homeDir, '.gemini', 'config', 'hooks.json')
    : path.join(cwd, '.agents', 'hooks.json');
  const shouldUninstallAg =
    uninstallAntigravity && (!claudeRes.claudeRefused || explicitMultiClient || !options.client);
  const agRes = shouldUninstallAg
    ? uninstallAntigravityHooksForUninstall({
        cwd,
        homeDir,
        antigravityHooksPath,
        manifestPath,
        isGlobal,
        dryRun,
        backups,
        refusedFiles
      })
    : { removedAntigravityHooks: false, updatedAntigravityHooks: false };

  const { excludePath, excludeUpdated } = cleanGitExcludeForUninstall(cwd, isGlobal, refusedFiles.length > 0, dryRun);
  const baseResult = {
    dryRun,
    cwd,
    clients,
    global: isGlobal,
    settingsPath,
    removedSettings: claudeRes.removedSettings,
    updatedSettings: claudeRes.updatedSettings,
    antigravityHooksPath,
    removedAntigravityHooks: agRes.removedAntigravityHooks,
    updatedAntigravityHooks: agRes.updatedAntigravityHooks,
    backups,
    excludePath,
    excludeUpdated
  };
  if (refusedFiles.length > 0) {
    return {
      ok: false,
      error: 'SETTINGS_PARSE_REFUSED',
      message: refusedFiles.map((r) => r.message).join(' '),
      ...baseResult,
      refusedFiles
    };
  }
  return { ok: true, ...baseResult };
}

export default {
  PACKAGE_ROOT,
  CLAUDE_PRE_SKILL_SHELL_MIN_VERSION,
  PRE_TOOL_MATCHER,
  POST_TOOL_MATCHER,
  SESSION_START_MATCHER,
  ANTIGRAVITY_PRE_TOOL_MATCHER,
  ANTIGRAVITY_POST_TOOL_MATCHER,
  detectInstalledClaudeCodeVersion,
  buildBurnoffStatuslineCommand,
  buildClaudeHooksConfig,
  buildClaudePluginHooksManifest,
  buildAntigravityHooksConfig,
  planAntigravityShim,
  hasQuotedAntigravityPath,
  isGitTrackedFile,
  resolveInitClients,
  initBurnoff,
  uninstallBurnoff
};
