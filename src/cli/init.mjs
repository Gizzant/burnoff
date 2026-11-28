/**
 * @file src/cli/init.mjs
 * Safe, idempotent Claude Code hook installer (`init` / `uninstall`).
 * Targets `.claude/settings.local.json` and `<gitDir>/info/exclude` exclusively
 * so `.claude/settings.json`, `.gitignore`, and `git status` stay spotless.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHomeDir } from '../config/paths.mjs';
import { atomicWriteFileSync, atomicWriteJsonSync } from '../storage/atomic-io.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = path.resolve(__dirname, '../..');

export const PRE_TOOL_MATCHER =
  'Bash|PowerShell|Edit|MultiEdit|Write|NotebookEdit|Read|Grep|Glob|Task|Agent|WebFetch|mcp__.*';
export const POST_TOOL_MATCHER =
  'Bash|PowerShell|Edit|MultiEdit|Write|NotebookEdit|Task|Agent|WebFetch|mcp__.*';
export const SESSION_START_MATCHER = 'startup|resume|clear|compact';
export const ANTIGRAVITY_PRE_TOOL_MATCHER =
  'run_command|read_file|view_file|write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|grep_search|find_by_name|list_dir|invoke_subagent|read_url_content|call_mcp_tool|mcp_.*';
export const ANTIGRAVITY_POST_TOOL_MATCHER =
  'run_command|read_file|view_file|write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|grep_search|find_by_name|invoke_subagent|read_url_content|call_mcp_tool|mcp_.*';

const EXCLUDE_START_MARKER = '# burnoff-managed:start';
const EXCLUDE_END_MARKER = '# burnoff-managed:end';
const CLAUDE_EXCLUDE_PATTERNS = Object.freeze([
  '.claude/settings.local.json',
  '.claude/burnoff-hook-shim.mjs',
  '.claude/cache/',
  '.claude/locks/',
  '.burnoff/'
]);
const ANTIGRAVITY_EXCLUDE_PATTERNS = Object.freeze([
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
    (/burnoff/i.test(cmd) ||
      cmd.includes(normalizeCommandPath(path.join(PACKAGE_ROOT, 'hooks'))))
  );
}

function resolveGitDir(cwd) {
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
    void err; // ignore: unreadable .git metadata skips info/exclude management
  }
  return null;
}

function buildExcludeBlock(patterns = CLAUDE_EXCLUDE_PATTERNS) {
  return [EXCLUDE_START_MARKER, ...patterns, EXCLUDE_END_MARKER].join('\n');
}

function upsertExcludeBlock(existingContent = '', patterns = CLAUDE_EXCLUDE_PATTERNS) {
  const block = buildExcludeBlock(patterns);
  const blockRe = new RegExp(
    `${EXCLUDE_START_MARKER}[\\s\\S]*?${EXCLUDE_END_MARKER}\\r?\\n?`,
    'g'
  );
  const stripped = String(existingContent || '').replace(blockRe, '').replace(/\s+$/, '');
  if (!stripped) return `${block}\n`;
  return `${stripped}\n\n${block}\n`;
}

function removeExcludeBlock(existingContent = '') {
  const blockRe = new RegExp(
    `(?:\\r?\\n)*${EXCLUDE_START_MARKER}[\\s\\S]*?${EXCLUDE_END_MARKER}\\r?\\n?`,
    'g'
  );
  const next = String(existingContent || '').replace(blockRe, '').replace(/\s+$/, '');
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

function readJsonObjectSafe(filePath) {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch (err) {
    void err; // ignore: malformed settings.local.json replaced cleanly
  }
  return {};
}

function buildHookShimSource(fallbackPackageRoot) {
  const fallback = normalizeCommandPath(fallbackPackageRoot);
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
const targetParts = hookArgMap[process.argv[2]] || hookArgMap.pre;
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
  } catch {
    // ignore: local/global resolution miss falls back to bundled path
  }
}

candidates.push(path.join(${JSON.stringify(fallback)}, ...targetParts));

const resolved = candidates.find((p) => {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
});

if (!resolved) {
  process.stderr.write(
    '[burnoff] Hook target missing (ephemeral npx cache cleared). Install persistently: npm i -D burnoff or npm i -g burnoff.\\n'
  );
  process.exit(0);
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

/**
 * Builds Claude Code `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `SessionStart`,
 * `PreCompact`, and `UserPromptSubmit` hook definitions pointing to Burnoff's fast-shell hooks.
 */
export function buildClaudeHooksConfig(options = {}) {
  const root = path.resolve(options.packageRoot || PACKAGE_ROOT);
  const preCmd = options.shimPath
    ? `node "${normalizeCommandPath(options.shimPath)}" pre`
    : `node "${normalizeCommandPath(path.join(root, 'hooks', 'pre-tool-use.mjs'))}"`;
  const postCmd = options.shimPath
    ? `node "${normalizeCommandPath(options.shimPath)}" post`
    : `node "${normalizeCommandPath(path.join(root, 'hooks', 'post-tool-use.mjs'))}"`;
  const sessionCmd = options.shimPath
    ? `node "${normalizeCommandPath(options.shimPath)}" session`
    : `node "${normalizeCommandPath(path.join(root, 'hooks', 'session-lifecycle.mjs'))}"`;
  const promptCmd = options.shimPath
    ? `node "${normalizeCommandPath(options.shimPath)}" prompt`
    : `node "${normalizeCommandPath(path.join(root, 'hooks', 'user-prompt-submit.mjs'))}"`;
  const timeout = Number.isFinite(Number(options.timeout)) ? Number(options.timeout) : 5;

  return {
    PreToolUse: [
      {
        matcher: options.preMatcher || PRE_TOOL_MATCHER,
        hooks: [
          {
            type: 'command',
            command: preCmd,
            timeout
          }
        ]
      }
    ],
    PreSkillShellCommand: [
      {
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
        matcher: options.postMatcher || POST_TOOL_MATCHER,
        hooks: [
          {
            type: 'command',
            command: postCmd,
            timeout
          }
        ]
      }
    ],
    PostToolUseFailure: [
      {
        matcher: options.postMatcher || POST_TOOL_MATCHER,
        hooks: [
          {
            type: 'command',
            command: postCmd,
            timeout
          }
        ]
      }
    ],
    SessionStart: [
      {
        matcher: options.sessionStartMatcher || SESSION_START_MATCHER,
        hooks: [
          {
            type: 'command',
            command: sessionCmd,
            timeout
          }
        ]
      }
    ],
    PreCompact: [
      {
        hooks: [
          {
            type: 'command',
            command: sessionCmd,
            timeout
          }
        ]
      }
    ],
    PreModelSwitch: [
      {
        hooks: [
          {
            type: 'command',
            command: sessionCmd,
            timeout
          }
        ]
      }
    ],
    PostModelSwitch: [
      {
        hooks: [
          {
            type: 'command',
            command: sessionCmd,
            timeout
          }
        ]
      }
    ],
    UserPromptSubmit: [
      {
        hooks: [
          {
            type: 'command',
            command: promptCmd,
            timeout
          }
        ]
      }
    ]
  };
}

/**
 * Returns true if an Antigravity hook command contains single or double quotes.
 * Antigravity splits hook commands on whitespace without a shell, passing quotes literally.
 */
export function hasQuotedAntigravityPath(command = '') {
  return /["']/.test(String(command || ''));
}

/** True when a path is safe to embed unquoted in an Antigravity hook command (no whitespace, not an ephemeral mount). */
function isSpaceFreeCommandPath(filePath) {
  const norm = normalizeCommandPath(filePath);
  return !/\s/.test(norm) && !/^\/(?:sessions|mnt|workspaces?)\//i.test(norm);
}

/**
 * Chooses where the Antigravity hook shim lives so the emitted command never contains whitespace.
 * Antigravity splits hook commands on whitespace (no shell) and spawns them from the workspace root,
 * so relative commands are resolved from `cwd`, never from `.agents/`.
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
  if (!isGlobal) {
    if (isSpaceFreeCommandPath(cwdShim)) {
      return { shimPath: cwdShim, relativeShim: null, warnings };
    }
    return { shimPath: cwdShim, relativeShim: '.burnoff/hook-shim.mjs', warnings };
  }
  const tmpShim = path.join(os.tmpdir(), 'burnoff', 'bin', 'hook-shim.mjs');
  if (isSpaceFreeCommandPath(tmpShim)) {
    warnings.push(
      `Home directory contains whitespace; installed the Antigravity hook shim under ${normalizeCommandPath(tmpShim)} (space-free). Re-run "burnoff init --global" if the OS clears the temp directory.`
    );
    return { shimPath: tmpShim, relativeShim: null, warnings };
  }
  warnings.push(
    'Home directory and temp directory both contain whitespace; Antigravity splits hook commands on whitespace, so the global hook may fail to spawn. Prefer a project-local install (burnoff init --client antigravity).'
  );
  return { shimPath: homeShim, relativeShim: null, warnings };
}

function resolveAntigravityHookCommand(hookFileName, shimArg, options = {}) {
  if (options.relativeShim) {
    return `node ${options.relativeShim} ${shimArg}`;
  }
  const root = path.resolve(options.packageRoot || PACKAGE_ROOT);
  const absTarget = options.shimPath
    ? path.resolve(options.shimPath)
    : path.join(root, 'hooks', hookFileName);
  const suffix = options.shimPath ? ` ${shimArg}` : '';
  const normAbs = normalizeCommandPath(absTarget);

  if (isSpaceFreeCommandPath(absTarget)) {
    return `node ${normAbs}${suffix}`;
  }

  // Direct callers without a planned shim: Antigravity spawns hooks from the workspace root.
  if (!options.global && options.cwd) {
    const relPath = path.relative(path.resolve(options.cwd), absTarget).replace(/\\/g, '/');
    if (relPath && !/\s/.test(relPath)) return `node ${relPath}${suffix}`;
  }
  return `node ${normAbs}${suffix}`;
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
  const raw = String(clientOpt || 'claude').trim().toLowerCase();
  if (raw === 'antigravity' || raw === 'ag') return ['antigravity'];
  if (raw === 'both' || raw === 'all') return ['claude', 'antigravity'];
  if (raw === 'auto') {
    const detected = [];
    if (fs.existsSync(path.join(cwd, '.claude'))) detected.push('claude');
    if (
      fs.existsSync(path.join(cwd, '.agents')) ||
      fs.existsSync(path.join(homeDir, '.gemini', 'config'))
    ) {
      detected.push('antigravity');
    }
    return detected.length > 0 ? detected : ['claude'];
  }
  return ['claude'];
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
  // Global Claude installs live in ~/.claude (settings.json); project installs stay in <cwd>/.claude.
  const claudeDir = isGlobal ? path.join(homeDir, '.claude') : path.join(cwd, '.claude');
  const shimPath = installClaude && useShim ? path.join(claudeDir, 'burnoff-hook-shim.mjs') : null;
  const agPlan = installAntigravity
    ? planAntigravityShim({ useShim, isGlobal, cwd, homeDir, pkgRoot, claudeShimPath: shimPath })
    : { shimPath: null, relativeShim: null, warnings: [] };
  const agShimPath = agPlan.shimPath;
  warnings.push(...agPlan.warnings);

  if (ephemeralNpx) {
    warnings.push(
      `Ephemeral npx cache path detected; wrote ${agShimPath && !shimPath ? '.burnoff/hook-shim.mjs' : '.claude/burnoff-hook-shim.mjs'}. Install persistently with "npm i -D burnoff" or "npm i -g burnoff".`
    );
  }

  const settingsPath = isGlobal
    ? path.join(homeDir, '.claude', 'settings.json')
    : path.join(cwd, '.claude', 'settings.local.json');
  let hooks = null;
  let statusLineWired = false;
  if (installClaude) {
    hooks = buildClaudeHooksConfig({
      ...options,
      packageRoot: pkgRoot,
      ...(shimPath ? { shimPath } : {})
    });

    const current = readJsonObjectSafe(settingsPath);
    const existingHooks =
      current.hooks && typeof current.hooks === 'object' && !Array.isArray(current.hooks)
        ? { ...current.hooks }
        : {};

    const prevPre = filterOutBurnoffMatcherGroups(existingHooks.PreToolUse);
    const prevPreSkillShell = filterOutBurnoffMatcherGroups(existingHooks.PreSkillShellCommand);
    const prevPost = filterOutBurnoffMatcherGroups(existingHooks.PostToolUse);
    const prevPostFail = filterOutBurnoffMatcherGroups(existingHooks.PostToolUseFailure);
    const prevSessionStart = filterOutBurnoffMatcherGroups(existingHooks.SessionStart);
    const prevPreCompact = filterOutBurnoffMatcherGroups(existingHooks.PreCompact);
    const prevPreModelSwitch = filterOutBurnoffMatcherGroups(existingHooks.PreModelSwitch);
    const prevPostModelSwitch = filterOutBurnoffMatcherGroups(existingHooks.PostModelSwitch);
    const prevUserPrompt = filterOutBurnoffMatcherGroups(existingHooks.UserPromptSubmit);

    const nextSettings = {
      ...current,
      hooks: {
        ...existingHooks,
        PreToolUse: [...prevPre, ...hooks.PreToolUse],
        PreSkillShellCommand: [...prevPreSkillShell, ...hooks.PreSkillShellCommand],
        PostToolUse: [...prevPost, ...hooks.PostToolUse],
        PostToolUseFailure: [...prevPostFail, ...hooks.PostToolUseFailure],
        SessionStart: [...prevSessionStart, ...hooks.SessionStart],
        PreCompact: [...prevPreCompact, ...hooks.PreCompact],
        PreModelSwitch: [...prevPreModelSwitch, ...hooks.PreModelSwitch],
        PostModelSwitch: [...prevPostModelSwitch, ...hooks.PostModelSwitch],
        UserPromptSubmit: [...prevUserPrompt, ...hooks.UserPromptSubmit]
      }
    };
    if (!current.statusLine && !options.noStatusline) {
      nextSettings.statusLine = {
        type: 'command',
        command: buildBurnoffStatuslineCommand({ packageRoot: pkgRoot, shimPath })
      };
      statusLineWired = true;
    }

    if (!dryRun) {
      if (shimPath) {
        atomicWriteFileSync(shimPath, buildHookShimSource(pkgRoot), { encoding: 'utf8' });
      }
      atomicWriteJsonSync(settingsPath, nextSettings);
    }
  }

  let antigravityHooksPath = null;
  let antigravityHooks = null;
  if (installAntigravity) {
    antigravityHooksPath = isGlobal
      ? path.join(homeDir, '.gemini', 'config', 'hooks.json')
      : path.join(cwd, '.agents', 'hooks.json');
    antigravityHooks = buildAntigravityHooksConfig({
      ...options,
      cwd,
      homeDir,
      hooksDir: path.dirname(antigravityHooksPath),
      global: isGlobal,
      packageRoot: pkgRoot,
      ...(agShimPath ? { shimPath: agShimPath } : {}),
      ...(agPlan.relativeShim ? { relativeShim: agPlan.relativeShim } : {})
    });

    const currentAg = readJsonObjectSafe(antigravityHooksPath);
    const nextAg = {
      ...currentAg,
      burnoff: antigravityHooks
    };

    if (!dryRun) {
      if (agShimPath && agShimPath !== shimPath) {
        atomicWriteFileSync(agShimPath, buildHookShimSource(pkgRoot), { encoding: 'utf8' });
      }
      atomicWriteJsonSync(antigravityHooksPath, nextAg);
    }
  }

  let excludePath = null;
  let excludeUpdated = false;
  // Global installs never touch a project's .git/info/exclude.
  const gitDir = !isGlobal ? resolveGitDir(cwd) : null;
  if (gitDir) {
    excludePath = path.join(gitDir, 'info', 'exclude');
    const prevExclude = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    const patterns = installClaude ? CLAUDE_EXCLUDE_PATTERNS : ANTIGRAVITY_EXCLUDE_PATTERNS;
    const nextExclude = upsertExcludeBlock(prevExclude, patterns);
    if (nextExclude !== prevExclude) {
      excludeUpdated = true;
      if (!dryRun) {
        atomicWriteFileSync(excludePath, nextExclude, { encoding: 'utf8' });
      }
    }
  }

  return {
    ok: true,
    dryRun,
    cwd,
    clients,
    global: isGlobal,
    settingsPath,
    statusLineWired,
    antigravityHooksPath,
    shimPath: shimPath || agShimPath,
    ephemeralNpx,
    warnings,
    excludePath,
    excludeUpdated,
    hooks,
    antigravityHooks
  };
}

/**
 * Removes Burnoff hooks for Claude Code and/or Google Antigravity and cleans `<gitDir>/info/exclude`.
 */
export function uninstallBurnoff(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const homeDir = options.homeDir || getHomeDir();
  const dryRun = Boolean(options.dryRun);
  const isGlobal = Boolean(options.global);
  const clients = options.client
    ? resolveInitClients(options.client, { cwd, homeDir })
    : ['claude', 'antigravity'];
  const uninstallClaude = clients.includes('claude');
  const uninstallAntigravity = clients.includes('antigravity');

  const settingsPath = isGlobal
    ? path.join(homeDir, '.claude', 'settings.json')
    : path.join(cwd, '.claude', 'settings.local.json');
  let removedSettings = false;
  let updatedSettings = false;

  if (uninstallClaude) {
    const shimPath = isGlobal
      ? path.join(homeDir, '.claude', 'burnoff-hook-shim.mjs')
      : path.join(cwd, '.claude', 'burnoff-hook-shim.mjs');
    if (fs.existsSync(shimPath) && !dryRun) {
      try {
        fs.unlinkSync(shimPath);
      } catch (err) {
        void err; // ignore: shim unlink best-effort
      }
    }

    if (fs.existsSync(settingsPath)) {
      const current = readJsonObjectSafe(settingsPath);
      const nextHooks =
        current.hooks && typeof current.hooks === 'object' && !Array.isArray(current.hooks)
          ? { ...current.hooks }
          : {};

      if (nextHooks.PreToolUse) {
        const keptPre = filterOutBurnoffMatcherGroups(nextHooks.PreToolUse);
        if (keptPre.length > 0) nextHooks.PreToolUse = keptPre;
        else delete nextHooks.PreToolUse;
      }
      if (nextHooks.PreSkillShellCommand) {
        const keptPreSkillShell = filterOutBurnoffMatcherGroups(nextHooks.PreSkillShellCommand);
        if (keptPreSkillShell.length > 0) nextHooks.PreSkillShellCommand = keptPreSkillShell;
        else delete nextHooks.PreSkillShellCommand;
      }
      if (nextHooks.PostToolUse) {
        const keptPost = filterOutBurnoffMatcherGroups(nextHooks.PostToolUse);
        if (keptPost.length > 0) nextHooks.PostToolUse = keptPost;
        else delete nextHooks.PostToolUse;
      }
      if (nextHooks.PostToolUseFailure) {
        const keptPostFail = filterOutBurnoffMatcherGroups(nextHooks.PostToolUseFailure);
        if (keptPostFail.length > 0) nextHooks.PostToolUseFailure = keptPostFail;
        else delete nextHooks.PostToolUseFailure;
      }
      if (nextHooks.SessionStart) {
        const keptSessionStart = filterOutBurnoffMatcherGroups(nextHooks.SessionStart);
        if (keptSessionStart.length > 0) nextHooks.SessionStart = keptSessionStart;
        else delete nextHooks.SessionStart;
      }
      if (nextHooks.PreCompact) {
        const keptPreCompact = filterOutBurnoffMatcherGroups(nextHooks.PreCompact);
        if (keptPreCompact.length > 0) nextHooks.PreCompact = keptPreCompact;
        else delete nextHooks.PreCompact;
      }
      for (const modelSwitchEvent of ['PreModelSwitch', 'PostModelSwitch']) {
        if (nextHooks[modelSwitchEvent]) {
          const keptModelSwitch = filterOutBurnoffMatcherGroups(nextHooks[modelSwitchEvent]);
          if (keptModelSwitch.length > 0) nextHooks[modelSwitchEvent] = keptModelSwitch;
          else delete nextHooks[modelSwitchEvent];
        }
      }
      if (nextHooks.UserPromptSubmit) {
        const keptUserPrompt = filterOutBurnoffMatcherGroups(nextHooks.UserPromptSubmit);
        if (keptUserPrompt.length > 0) nextHooks.UserPromptSubmit = keptUserPrompt;
        else delete nextHooks.UserPromptSubmit;
      }

      const nextSettings = { ...current };
      if (Object.keys(nextHooks).length > 0) {
        nextSettings.hooks = nextHooks;
      } else {
        delete nextSettings.hooks;
      }
      if (
        nextSettings.statusLine &&
        typeof nextSettings.statusLine === 'object' &&
        isBurnoffCommand(nextSettings.statusLine.command)
      ) {
        delete nextSettings.statusLine;
      }

      if (Object.keys(nextSettings).length === 0) {
        removedSettings = true;
        if (!dryRun) {
          fs.unlinkSync(settingsPath);
          const claudeDir = path.dirname(settingsPath);
          try {
            if (!isGlobal && fs.existsSync(claudeDir) && fs.readdirSync(claudeDir).length === 0) {
              fs.rmdirSync(claudeDir);
            }
          } catch (err) {
            void err; // ignore: non-empty or locked .claude directory left intact
          }
        }
      } else {
        updatedSettings = true;
        if (!dryRun) {
          atomicWriteJsonSync(settingsPath, nextSettings);
        }
      }
    }
  }

  const antigravityHooksPath = isGlobal
    ? path.join(homeDir, '.gemini', 'config', 'hooks.json')
    : path.join(cwd, '.agents', 'hooks.json');
  let removedAntigravityHooks = false;
  let updatedAntigravityHooks = false;

  if (uninstallAntigravity) {
    const agShimPaths = [path.join(cwd, '.burnoff', 'hook-shim.mjs')];
    if (isGlobal) {
      agShimPaths.push(
        path.join(homeDir, '.burnoff', 'bin', 'hook-shim.mjs'),
        path.join(os.tmpdir(), 'burnoff', 'bin', 'hook-shim.mjs')
      );
    }
    for (const agShimPath of agShimPaths) {
      if (fs.existsSync(agShimPath) && !dryRun) {
        try {
          fs.unlinkSync(agShimPath);
        } catch (err) {
          void err; // ignore: Antigravity shim unlink best-effort
        }
      }
    }

    if (fs.existsSync(antigravityHooksPath)) {
      const currentAg = readJsonObjectSafe(antigravityHooksPath);
      if (Object.prototype.hasOwnProperty.call(currentAg, 'burnoff')) {
        const nextAg = { ...currentAg };
        delete nextAg.burnoff;
        if (Object.keys(nextAg).length === 0) {
          removedAntigravityHooks = true;
          if (!dryRun) {
            fs.unlinkSync(antigravityHooksPath);
            const agDir = path.dirname(antigravityHooksPath);
            try {
              if (!isGlobal && fs.existsSync(agDir) && fs.readdirSync(agDir).length === 0) {
                fs.rmdirSync(agDir);
              }
            } catch (err) {
              void err; // ignore: non-empty or locked .agents directory left intact
            }
          }
        } else {
          updatedAntigravityHooks = true;
          if (!dryRun) {
            atomicWriteJsonSync(antigravityHooksPath, nextAg);
          }
        }
      }
    }
  }

  let excludePath = null;
  let excludeUpdated = false;
  const gitDir = isGlobal ? null : resolveGitDir(cwd);
  if (gitDir) {
    excludePath = path.join(gitDir, 'info', 'exclude');
    if (fs.existsSync(excludePath)) {
      const prevExclude = fs.readFileSync(excludePath, 'utf8');
      const nextExclude = removeExcludeBlock(prevExclude);
      if (nextExclude !== prevExclude) {
        excludeUpdated = true;
        if (!dryRun) {
          atomicWriteFileSync(excludePath, nextExclude, { encoding: 'utf8' });
        }
      }
    }
  }

  return {
    ok: true,
    dryRun,
    cwd,
    clients,
    global: isGlobal,
    settingsPath,
    removedSettings,
    updatedSettings,
    antigravityHooksPath,
    removedAntigravityHooks,
    updatedAntigravityHooks,
    excludePath,
    excludeUpdated
  };
}

export default {
  PACKAGE_ROOT,
  PRE_TOOL_MATCHER,
  POST_TOOL_MATCHER,
  SESSION_START_MATCHER,
  ANTIGRAVITY_PRE_TOOL_MATCHER,
  ANTIGRAVITY_POST_TOOL_MATCHER,
  buildBurnoffStatuslineCommand,
  buildClaudeHooksConfig,
  buildAntigravityHooksConfig,
  planAntigravityShim,
  hasQuotedAntigravityPath,
  resolveInitClients,
  initBurnoff,
  uninstallBurnoff
};
