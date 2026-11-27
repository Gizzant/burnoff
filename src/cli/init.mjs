/**
 * @file src/cli/init.mjs
 * Safe, idempotent Claude Code hook installer (`init` / `uninstall`).
 * Targets `.claude/settings.local.json` and `<gitDir>/info/exclude` exclusively
 * so `.claude/settings.json`, `.gitignore`, and `git status` stay spotless.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFileSync, atomicWriteJsonSync } from '../storage/atomic-io.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = path.resolve(__dirname, '../..');

export const PRE_TOOL_MATCHER =
  'Bash|PowerShell|Edit|MultiEdit|Write|NotebookEdit|Read|Grep|Glob|Task|Agent|WebFetch|mcp__.*';
export const POST_TOOL_MATCHER =
  'Bash|PowerShell|Grep|Glob|Task|Agent|WebFetch|mcp__.*';

const EXCLUDE_START_MARKER = '# burnoff-managed:start';
const EXCLUDE_END_MARKER = '# burnoff-managed:end';
const EXCLUDE_PATTERNS = Object.freeze([
  '.claude/settings.local.json',
  '.claude/burnoff-hook-shim.mjs',
  '.claude/cache/',
  '.claude/locks/',
  '.burnoff/',
  '.burnoff-ci/'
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
  return (
    /(?:^|[/"'\s])hooks\/(?:pre|post)-tool-use\.mjs(?:["'\s]|$)/i.test(cmd) &&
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

function buildExcludeBlock() {
  return [EXCLUDE_START_MARKER, ...EXCLUDE_PATTERNS, EXCLUDE_END_MARKER].join('\n');
}

function upsertExcludeBlock(existingContent = '') {
  const block = buildExcludeBlock();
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
import { pathToFileURL } from 'node:url';

const hookArg = process.argv[2] === 'post' ? 'post-tool-use.mjs' : 'pre-tool-use.mjs';
const cwd = process.cwd();
const candidates = [
  path.join(cwd, 'node_modules', 'burnoff', 'hooks', hookArg)
];

try {
  const req = createRequire(path.join(cwd, 'package.json'));
  const pkgPath = req.resolve('burnoff/package.json');
  candidates.push(path.join(path.dirname(pkgPath), 'hooks', hookArg));
} catch {
  // ignore: local/global resolution miss falls back to bundled path
}

candidates.push(path.join(${JSON.stringify(fallback)}, 'hooks', hookArg));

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

await import(pathToFileURL(resolved).href);
`;
}

/**
 * Builds Claude Code `PreToolUse` and `PostToolUse` hook definitions pointing to Burnoff's fast-shell hooks.
 */
export function buildClaudeHooksConfig(options = {}) {
  const root = path.resolve(options.packageRoot || PACKAGE_ROOT);
  const preCmd = options.shimPath
    ? `node "${normalizeCommandPath(options.shimPath)}" pre`
    : `node "${normalizeCommandPath(path.join(root, 'hooks', 'pre-tool-use.mjs'))}"`;
  const postCmd = options.shimPath
    ? `node "${normalizeCommandPath(options.shimPath)}" post`
    : `node "${normalizeCommandPath(path.join(root, 'hooks', 'post-tool-use.mjs'))}"`;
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
    ]
  };
}

/**
 * Installs Burnoff hooks into `<cwd>/.claude/settings.local.json` and adds local state paths
 * to `<gitDir>/info/exclude` without touching `.claude/settings.json` or `.gitignore`.
 */
export function initBurnoff(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const dryRun = Boolean(options.dryRun);
  const pkgRoot = path.resolve(options.packageRoot || PACKAGE_ROOT);
  const ephemeralNpx = isEphemeralNpxPath(pkgRoot);
  const useShim = Boolean(options.useShim || ephemeralNpx);
  const shimPath = useShim ? path.join(cwd, '.claude', 'burnoff-hook-shim.mjs') : null;
  const warnings = [];
  if (ephemeralNpx) {
    warnings.push(
      'Ephemeral npx cache path detected; wrote .claude/burnoff-hook-shim.mjs. Install persistently with "npm i -D burnoff" or "npm i -g burnoff".'
    );
  }
  const settingsPath = path.join(cwd, '.claude', 'settings.local.json');
  const hooks = buildClaudeHooksConfig({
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
  const prevPost = filterOutBurnoffMatcherGroups(existingHooks.PostToolUse);

  const nextSettings = {
    ...current,
    hooks: {
      ...existingHooks,
      PreToolUse: [...prevPre, ...hooks.PreToolUse],
      PostToolUse: [...prevPost, ...hooks.PostToolUse]
    }
  };

  if (!dryRun) {
    if (shimPath) {
      atomicWriteFileSync(shimPath, buildHookShimSource(pkgRoot), { encoding: 'utf8' });
    }
    atomicWriteJsonSync(settingsPath, nextSettings);
  }

  let excludePath = null;
  let excludeUpdated = false;
  const gitDir = resolveGitDir(cwd);
  if (gitDir) {
    excludePath = path.join(gitDir, 'info', 'exclude');
    const prevExclude = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    const nextExclude = upsertExcludeBlock(prevExclude);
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
    settingsPath,
    shimPath,
    ephemeralNpx,
    warnings,
    excludePath,
    excludeUpdated,
    hooks
  };
}

/**
 * Removes Burnoff hooks from `<cwd>/.claude/settings.local.json` and cleans `<gitDir>/info/exclude`.
 */
export function uninstallBurnoff(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const dryRun = Boolean(options.dryRun);
  const settingsPath = path.join(cwd, '.claude', 'settings.local.json');
  let removedSettings = false;
  let updatedSettings = false;

  const shimPath = path.join(cwd, '.claude', 'burnoff-hook-shim.mjs');
  let removedShim = false;
  if (fs.existsSync(shimPath)) {
    removedShim = true;
    if (!dryRun) {
      try {
        fs.unlinkSync(shimPath);
      } catch (err) {
        void err; // ignore: shim unlink best-effort
      }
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
    if (nextHooks.PostToolUse) {
      const keptPost = filterOutBurnoffMatcherGroups(nextHooks.PostToolUse);
      if (keptPost.length > 0) nextHooks.PostToolUse = keptPost;
      else delete nextHooks.PostToolUse;
    }

    const nextSettings = { ...current };
    if (Object.keys(nextHooks).length > 0) {
      nextSettings.hooks = nextHooks;
    } else {
      delete nextSettings.hooks;
    }

    if (Object.keys(nextSettings).length === 0) {
      removedSettings = true;
      if (!dryRun) {
        fs.unlinkSync(settingsPath);
        const claudeDir = path.dirname(settingsPath);
        try {
          if (fs.existsSync(claudeDir) && fs.readdirSync(claudeDir).length === 0) {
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

  let excludePath = null;
  let excludeUpdated = false;
  const gitDir = resolveGitDir(cwd);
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
    settingsPath,
    removedSettings,
    updatedSettings,
    excludePath,
    excludeUpdated
  };
}

export default {
  PACKAGE_ROOT,
  PRE_TOOL_MATCHER,
  POST_TOOL_MATCHER,
  buildClaudeHooksConfig,
  initBurnoff,
  uninstallBurnoff
};
