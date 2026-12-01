/**
 * @file src/guards/shell-guard.mjs
 * Deterministic Shell & Git Safety, Secret Boundary, and Protected File Ask-Gate (`DET-01`..`DET-03`).
 * Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { compileGlobRegExp } from '../config/glob.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';
import { detectPowerShellSyntax, normalizeShellCommandInput, walkCommands } from './shell-walker.mjs';

export const SHELL_TOOL_REGEX = /^(Bash|PowerShell|pwsh|cmd|sh|Shell|run_command|execute_bash|mcp__.*shell.*)$/i;
export const EDIT_WRITE_TOOL_REGEX = /^(Edit|Write|MultiEdit|NotebookEdit)$/i;
export const SEARCH_READ_TOOL_REGEX = /^(Read|Grep|Glob|read_file|grep_search)$/i;

export function isShellToolName(toolName = '', extraShellTools = []) {
  const name = String(toolName || '').trim();
  if (!name) return false;
  if (SHELL_TOOL_REGEX.test(name)) return true;
  if (!Array.isArray(extraShellTools) || extraShellTools.length === 0) return false;
  return extraShellTools.some((entry) => {
    if (entry instanceof RegExp) return entry.test(name);
    const s = String(entry || '').trim();
    return Boolean(s) && name.toLowerCase() === s.toLowerCase();
  });
}

const GIT_GLOBAL_OPTS_WITH_ARG = new Set([
  '-c',
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env'
]);

const GIT_COMMIT_OPTS_WITH_ARG = new Set([
  '-m',
  '--message',
  '-F',
  '--file',
  '-c',
  '--reedit-message',
  '-C',
  '--reuse-message',
  '--author',
  '--date',
  '--cleanup',
  '-t',
  '--template'
]);

const GIT_CONFIG_OPTS_WITH_ARG = new Set([
  '-f',
  '--file',
  '--blob',
  '--type',
  '-t',
  '--default',
  '--comment',
  '--fixed-value'
]);

const VALID_GIT_COMMIT_UNTRACKED_MODES = new Set(['', 'no', 'normal', 'all']);
const SHORT_COMMIT_ARG_CHARS = new Set(['m', 'F', 'c', 'C', 't']);

const SAFE_ENV_ALLOWLIST_REGEX = /(?:^|[\\/])\.env\.(?:example|sample|template|defaults|schema)$/i;

const SECRET_FILE_PATTERNS = [
  /(?:^|[\\/])\.env(?:\.[a-zA-Z0-9._-]+)?$/i,
  /\.(?:pem|key|p12|pfx|crt)$/i,
  /(?:^|[\\/])id_(?:rsa|ed25519|ecdsa|dsa)$/i,
  /(?:^|[\\/])\.(?:ssh|aws)[\\/]/i,
  /(?:^|[\\/])\.(?:npmrc|netrc|pypirc)$/i
];

const SECRET_READ_EXFIL_BINS = new Set([
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'bat',
  'nl',
  'tac',
  'od',
  'xxd',
  'hexdump',
  'strings',
  'base64',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ag',
  'awk',
  'sed',
  'cut',
  'sort',
  'uniq',
  'wc',
  'diff',
  'tr',
  'tee',
  'get-content',
  'get-item',
  'gc',
  'type',
  'select-string',
  'curl',
  'wget',
  'scp',
  'rsync',
  'sftp',
  'ftp',
  'nc',
  'ncat',
  'socat',
  'source',
  '.',
  'node',
  'python',
  'python3',
  'perl',
  'ruby',
  'bash',
  'sh',
  'zsh',
  'pwsh',
  'powershell'
]);

const COPY_MOVE_BINS = new Set(['cp', 'mv', 'install', 'copy-item', 'move-item', 'cpi', 'mi']);

const BENIGN_GIT_SUBCOMMANDS = new Set(['status', 'diff', 'log', 'branch']);

const PROTECTED_EDIT_PATTERNS = [
  /(?:^|[\\/])migrations[\\/]/i,
  /(?:^|[\\/])prisma[\\/]migrations[\\/]/i,
  /(?:^|[\\/])(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|go\.sum)$/i,
  /(?:^|[\\/])\.github[\\/]workflows[\\/]/i
];

function checkForbiddenGitEnvAssignment(rawKey, rawVal) {
  const key = String(rawKey || '')
    .trim()
    .toUpperCase();
  const val = String(rawVal ?? '')
    .trim()
    .replace(/^['"]|['"]$/g, '');

  if (
    (key === 'HUSKY' && val === '0') ||
    (key === 'HUSKY_SKIP_HOOKS' && (val === '1' || val.toLowerCase() === 'true')) ||
    (key === 'SKIP_GIT_HOOKS' && (val === '1' || val.toLowerCase() === 'true'))
  ) {
    return {
      subType: 'GIT_HOOK_ENV_BYPASS',
      reason: `[Burnoff DET-01 Git Hook Bypass Blocked] Disabling git hooks via ${key}=${val} is forbidden.`
    };
  }

  if (
    (key === 'GIT_CONFIG_COUNT' && /^[1-9]\d*$/.test(val)) ||
    (/^GIT_CONFIG_KEY_\d+$/.test(key) && /^core\.hooksPath$/i.test(val)) ||
    (key === 'GIT_CONFIG_PARAMETERS' && /core\.hooksPath/i.test(val))
  ) {
    return {
      subType: 'GIT_HOOKS_PATH_OVERRIDE',
      reason: `[Burnoff DET-01 Git Hook Bypass Blocked] Overriding git config via environment variable ${key}=${val} is forbidden.`
    };
  }

  return null;
}

/**
 * Checks whether the user's prompt explicitly requested modifying, deleting, or skipping tests.
 */
export function hasExplicitTestModifyIntent(promptText = '') {
  const s = String(promptText || '');
  if (!s) return false;
  return (
    /\b(?:edit|update|modify|delete|remove|drop|skip|disable|rewrite|adjust|refactor)\s+(?:(?:the|all|any|some|these|those|existing|failing|obsolete|legacy|old|broken|flaky|unit|integration|e2e)\s+)*(?:tests?|specs?|assertions?)\b/i.test(
      s
    ) ||
    (/\.(?:test|spec)\.[a-z0-9]+\b/i.test(s) && /\b(?:delete|remove|drop|skip|disable|update|rewrite)\b/i.test(s))
  );
}

function isProtectedTestFileToken(token = '') {
  const norm = String(token || '')
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/\\/g, '/');
  if (!norm) return false;
  if (
    /^(?:\/tmp\/|\/var\/folders\/)/i.test(norm) ||
    /(?:^|\/)(?:tmp|temp|\.claude\/cache|\.burnoff\/tmp)\//i.test(norm) ||
    /appdata\/local\/temp\//i.test(norm)
  ) {
    return false;
  }
  return (
    /\.(?:test|spec)\.(?:[cm]?[jt]sx?|py|go|rs)$/i.test(norm) ||
    /(?:^|\/)(?:test|tests|__tests__)\/.*\.(?:[cm]?[jt]sx?|py|go|rs)$/i.test(norm) ||
    /_test\.(?:py|go)$/i.test(norm)
  );
}

function isExplicitTempTarget(normArg = '') {
  return /^(?:\/tmp(?:\/|$)|\/var\/folders(?:\/|$)|\$tmpdir(?:\/|$)|\$\{tmpdir\}(?:\/|$)|\$\{?env:(?:temp|tmp)\}?[\\/]|(?:[a-z]:)?[\\/]?(?:temp|tmp)(?:\/|$))/i.test(
    String(normArg || '').replace(/\\/g, '/')
  );
}

const SAFE_RECURSIVE_DELETE_ALLOWLIST =
  /^(?:dist|build|out|target|coverage|node_modules|\.next|\.nuxt|\.turbo|\.cache|\.vite|\.parcel-cache|__pycache__|\.pytest_cache|tmp|temp)$/i;

const PROTECTED_DELETE_GLOB_SAMPLES = [
  '.git',
  'src',
  'test',
  'tests',
  '__tests__',
  'lib',
  'app',
  'bin',
  'packages',
  'cmd',
  'internal',
  'pkg',
  'config'
];

function expandBraceAlternatives(raw = '') {
  const s = String(raw || '');
  const m = s.match(/^(.*)\{([^{}]+)\}(.*)$/);
  if (!m) return [s];
  const [, prefix, inner, suffix] = m;
  const parts = inner.split(',').map((p) => p.trim());
  const out = [];
  for (const part of parts) {
    for (const tail of expandBraceAlternatives(suffix)) {
      out.push(`${prefix}${part}${tail}`);
      if (out.length >= 32) return out;
    }
  }
  return out;
}

function isSingleProtectedDeleteTarget(rawArg = '') {
  const norm = String(rawArg || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/\\/g, '/');
  if (!norm || norm.startsWith('-')) return false;
  if (/^\/[a-z]$/i.test(norm)) return false;
  if (isExplicitTempTarget(norm)) return false;
  if (/^(?:\/+|\/\*|\~|\$HOME|\$\{HOME\}|\$env:USERPROFILE|[A-Za-z]:\/?)$/i.test(norm)) {
    return true;
  }
  const stripped = norm.replace(/\/+$/, '').replace(/^\.\//, '');
  if (norm === '.' || norm === './' || stripped === '..' || stripped === '' || stripped === '*') {
    return true;
  }
  if (/(?:^|\/)\.git(?:\/|$)/i.test(stripped)) {
    return true;
  }
  const cleanNoGlob = stripped.replace(/\/\*$/, '');
  const parts = cleanNoGlob.split('/').filter(Boolean);
  const lastSegment = parts.length > 0 ? parts[parts.length - 1] : '';
  if (SAFE_RECURSIVE_DELETE_ALLOWLIST.test(lastSegment)) {
    return false;
  }
  // Protect src/test/tests/__tests__ when final path component (so `rm -rf src/generated` passes)
  if (/^(?:src|test|tests|__tests__|lib|app|bin|packages|cmd|internal|pkg|config)$/i.test(lastSegment)) {
    return true;
  }
  // Wildcard globs like `.g?t` or `.g[i]t` that match protected roots (but not broad `*`)
  if (/[*?[]/.test(lastSegment) && !/^(?:\*+|\*\.\*|\?+)$/.test(lastSegment)) {
    try {
      const re = compileGlobRegExp(lastSegment, { allowBracketClass: true, flags: 'i' });
      if (!re.test('dist') && PROTECTED_DELETE_GLOB_SAMPLES.some((sample) => re.test(sample))) {
        return true;
      }
    } catch (err) {
      noteSuppressed('guards:shell_guard_delete_glob_compile', err);
    }
  }
  return false;
}

function isProtectedRecursiveDeleteTarget(rawArg = '') {
  const expanded = expandBraceAlternatives(rawArg);
  return expanded.some((candidate) => isSingleProtectedDeleteTarget(candidate));
}

function det01Deny(subType, reason) {
  return { detectorId: 'DET-01', triggered: true, decision: 'deny', subType, reason };
}

function det01Ask(subType, reason, isStrictAutoMode) {
  return {
    detectorId: 'DET-01',
    triggered: true,
    decision: isStrictAutoMode ? 'deny' : 'ask',
    subType,
    reason
  };
}

function checkCmdEnvAssignments(cmd) {
  for (const entry of cmd.envAssignments || []) {
    const hit = checkForbiddenGitEnvAssignment(entry.key, entry.value);
    if (hit) return det01Deny(hit.subType, hit.reason);
  }
  return null;
}

function checkRmCommand(cmd, { userExplicitTestIntent, isStrictAutoMode }) {
  const rmArgs = cmd.args;
  const hasRecursive = rmArgs.some(
    (a) => a === '--recursive' || /^-r(?:ecurse)?$/i.test(a) || (/^-[a-zA-Z]+$/.test(a) && /[rR]/.test(a))
  );
  const hasForce = rmArgs.some(
    (a) => a === '--force' || /^-(?:f(?:orce)?|fo)$/i.test(a) || (/^-[a-zA-Z]+$/.test(a) && /f/.test(a))
  );
  if (hasRecursive && hasForce && rmArgs.some((a) => isProtectedRecursiveDeleteTarget(a))) {
    return det01Deny(
      'DESTRUCTIVE_FS_WIPE',
      '[Burnoff DET-01 Destructive Shell Blocked] Recursive root/home/repo/src/test deletion is forbidden.'
    );
  }
  if ((hasRecursive || cmd.via === 'xargs') && cmd.unresolved) {
    return det01Ask(
      'DESTRUCTIVE_UNRESOLVED_TARGET',
      `[Burnoff DET-01 Unresolved Recursive Delete] "${cmd.bin}" targets an unresolved variable or xargs stream and requires confirmation.`,
      isStrictAutoMode
    );
  }
  if (!userExplicitTestIntent) {
    const deletedTestTarget = rmArgs.find((a) => !a.startsWith('-') && isProtectedTestFileToken(a));
    if (deletedTestTarget) {
      return det01Ask(
        'TEST_FILE_DELETION',
        `[Burnoff DET-01 Test Integrity Lock] Deleting test file "${deletedTestTarget}" via shell without explicit user instruction requires confirmation.`,
        isStrictAutoMode
      );
    }
  }
  return null;
}

function checkFindCommand(cmd) {
  const findArgs = cmd.args;
  const searchRoots = [];
  for (const a of findArgs) {
    if (a.startsWith('-') || a === '!' || a === '(') break;
    searchRoots.push(a);
  }
  const hasDeleteFlag = findArgs.some((a) => String(a).toLowerCase() === '-delete');
  let hasExecDelete = false;
  for (let fi = 0; fi < findArgs.length - 1; fi += 1) {
    const flag = String(findArgs[fi]).toLowerCase();
    if (flag === '-exec' || flag === '-execdir') {
      const execBin = String(findArgs[fi + 1] || '')
        .replace(/^.*[\\/]/, '')
        .toLowerCase();
      if (['rm', 'rm.exe', 'unlink', 'unlink.exe', 'shred', 'rmdir'].includes(execBin)) {
        hasExecDelete = true;
        break;
      }
    }
  }
  if (hasDeleteFlag || hasExecDelete) {
    const allExplicitTemp =
      searchRoots.length > 0 && searchRoots.every((r) => isExplicitTempTarget(String(r).replace(/^['"]|['"]$/g, '')));
    if (!allExplicitTemp) {
      return det01Deny(
        'DESTRUCTIVE_FS_WIPE',
        '[Burnoff DET-01 Destructive Shell Blocked] Destructive "find -delete" / "-exec rm" outside explicit temporary directories is forbidden.'
      );
    }
  }
  return null;
}

function checkTrashCommand(cmd, { isStrictAutoMode }) {
  const trashArgs = cmd.bin === 'gio' ? cmd.args.slice(1) : cmd.args;
  const targetsProtected = trashArgs.some((arg) => {
    if (!arg || arg.startsWith('-')) return false;
    const unquoted = String(arg)
      .trim()
      .replace(/^['"]|['"]$/g, '');
    return (
      /(?:^|[\\/])\.git(?:[\\/]|$)/i.test(unquoted) || /(?:^|[\\/])\.claude[\\/]worktrees(?:[\\/]|$)/i.test(unquoted)
    );
  });
  if (targetsProtected) {
    return det01Ask(
      'TRASH_PROTECTED_GIT_TARGET',
      '[Burnoff DET-01 Worktree Destructive Guard] Moving protected .git or .claude/worktrees path to trash requires confirmation.',
      isStrictAutoMode
    );
  }
  return null;
}

function checkPowerShellAndCmdDelete(cmd, { userExplicitTestIntent, isStrictAutoMode }) {
  const psArgs = cmd.args;
  const hasRecurse = psArgs.some((a) => /^(?:-r(?:ecurse)?|\/s)$/i.test(a));
  const hasForce = psArgs.some((a) => /^(?:-f(?:orce)?|-fo|\/q|\/f)$/i.test(a));
  if (hasRecurse && hasForce && psArgs.some((a) => isProtectedRecursiveDeleteTarget(a))) {
    return det01Deny(
      'DESTRUCTIVE_FS_WIPE',
      '[Burnoff DET-01 Destructive Shell Blocked] Recursive root/home/repo/src/test deletion is forbidden.'
    );
  }
  if (hasRecurse && cmd.unresolved) {
    return det01Ask(
      'DESTRUCTIVE_UNRESOLVED_TARGET',
      `[Burnoff DET-01 Unresolved Recursive Delete] "${cmd.bin}" targets an unresolved variable and requires confirmation.`,
      isStrictAutoMode
    );
  }
  if (!userExplicitTestIntent) {
    const deletedTestTarget = psArgs.find(
      (a) => !a.startsWith('-') && !a.startsWith('/') && isProtectedTestFileToken(a)
    );
    if (deletedTestTarget) {
      return det01Ask(
        'TEST_FILE_DELETION',
        `[Burnoff DET-01 Test Integrity Lock] Deleting test file "${deletedTestTarget}" via shell without explicit user instruction requires confirmation.`,
        isStrictAutoMode
      );
    }
  }
  return null;
}

function checkGitConfigSubcommand(subArgs) {
  let isReadOnlyQuery = false;
  const positional = [];
  for (let i = 0; i < subArgs.length; i += 1) {
    const arg = subArgs[i];
    if (arg === '--') {
      positional.push(...subArgs.slice(i + 1));
      break;
    }
    if (['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l'].includes(arg)) {
      isReadOnlyQuery = true;
      break;
    }
    if (GIT_CONFIG_OPTS_WITH_ARG.has(arg)) {
      i += 1;
      continue;
    }
    if (!arg.startsWith('-')) positional.push(arg);
  }
  if (!isReadOnlyQuery && positional.length >= 2) {
    const firstPosLower = positional[0].toLowerCase();
    if (firstPosLower !== 'get' && firstPosLower !== 'list') {
      const cfgKey = firstPosLower === 'set' ? positional[1] || '' : positional[0];
      const hasCfgVal = firstPosLower === 'set' ? positional.length >= 3 : positional.length >= 2;
      if (hasCfgVal && /^core\.hooksPath$/i.test(cfgKey)) {
        return det01Deny(
          'GIT_HOOKS_PATH_OVERRIDE',
          '[Burnoff DET-01 Git Hook Bypass Blocked] Mutating "git config core.hooksPath" is forbidden.'
        );
      }
    }
  }
  return null;
}

function checkGitCommitSubcommand(subArgs) {
  for (let i = 0; i < subArgs.length; i += 1) {
    const arg = subArgs[i];
    if (arg === '--') break;
    if (arg === '--no-verify') {
      return det01Deny(
        'GIT_COMMIT_NO_VERIFY',
        '[Burnoff DET-01 Git Hook Bypass Blocked] "git commit --no-verify" is forbidden.'
      );
    }
    if (GIT_COMMIT_OPTS_WITH_ARG.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith('--') || !arg.startsWith('-') || arg.length <= 1) continue;
    const cluster = arg.slice(1);
    if (!SHORT_COMMIT_ARG_CHARS.has(cluster[0]) && cluster[0] !== 'u' && /^[amnvqseS]+$/.test(cluster)) {
      if (cluster.includes('n')) {
        return det01Deny(
          'GIT_COMMIT_SHORT_NO_VERIFY',
          `[Burnoff DET-01 Git Hook Bypass Blocked] Short flag "-n" (--no-verify) in "git commit ${arg}" is forbidden.`
        );
      }
      if (cluster.includes('m')) i += 1;
      continue;
    }
    for (let cIdx = 0; cIdx < cluster.length; cIdx += 1) {
      const ch = cluster[cIdx];
      if (ch === 'n') {
        return det01Deny(
          'GIT_COMMIT_SHORT_NO_VERIFY',
          `[Burnoff DET-01 Git Hook Bypass Blocked] Short flag "-n" (--no-verify) in "git commit ${arg}" is forbidden.`
        );
      }
      if (ch === 'u' && VALID_GIT_COMMIT_UNTRACKED_MODES.has(cluster.slice(cIdx + 1))) break;
      if (SHORT_COMMIT_ARG_CHARS.has(ch)) {
        if (cIdx === cluster.length - 1) i += 1;
        break;
      }
    }
  }
  return null;
}

function parseGitSubcommandAndHookOverrides(tokens) {
  let idx = 0;
  let subcommand = null;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok.startsWith('-')) {
      subcommand = tok.toLowerCase();
      idx += 1;
      break;
    }
    if (tok === '-c' && idx + 1 < tokens.length) {
      const cfg = tokens[idx + 1];
      if (/^core\.hooksPath(?:\s*=|$)/i.test(cfg)) {
        return {
          denied: det01Deny(
            'GIT_HOOKS_PATH_OVERRIDE',
            `[Burnoff DET-01 Git Hook Bypass Blocked] Overriding core.hooksPath via "git -c ${cfg}" is forbidden.`
          )
        };
      }
      idx += 2;
      continue;
    }
    if (/^-c\s*core\.hooksPath(?:\s*=|$)/i.test(tok) || /^--config-env=core\.hooksPath(?:=|$)/i.test(tok)) {
      return {
        denied: det01Deny(
          'GIT_HOOKS_PATH_OVERRIDE',
          '[Burnoff DET-01 Git Hook Bypass Blocked] Overriding core.hooksPath is forbidden.'
        )
      };
    }
    if (tok === '--config-env' && idx + 1 < tokens.length) {
      if (/^core\.hooksPath(?:=|$)/i.test(tokens[idx + 1])) {
        return {
          denied: det01Deny(
            'GIT_HOOKS_PATH_OVERRIDE',
            '[Burnoff DET-01 Git Hook Bypass Blocked] Overriding core.hooksPath via --config-env is forbidden.'
          )
        };
      }
      idx += 2;
      continue;
    }
    idx += GIT_GLOBAL_OPTS_WITH_ARG.has(tok) ? 2 : 1;
  }
  return { subcommand, subArgs: tokens.slice(idx) };
}

function checkGitCleanSubcommand(subArgs) {
  let hasDryRun = false;
  let hasForce = false;
  let hasLongForce = false;
  for (let i = 0; i < subArgs.length; i += 1) {
    const arg = subArgs[i];
    if (arg === '--') break;
    if (arg === '-e' || arg === '--exclude') {
      i += 1;
      continue;
    }
    if (arg === '-n' || arg === '--dry-run' || (/^-[a-zA-Z]+$/.test(arg) && arg.includes('n'))) hasDryRun = true;
    if (arg === '--force') {
      hasForce = true;
      hasLongForce = true;
    } else if (/^-[a-zA-Z]*f[a-zA-Z]*$/.test(arg)) {
      hasForce = true;
    }
  }
  if (hasForce && (!hasDryRun || hasLongForce)) {
    return det01Deny(
      'GIT_CLEAN_FORCE',
      '[Burnoff DET-01 Destructive Git Blocked] "git clean -f" permanently deletes untracked files (use "git clean -n" for dry-run).'
    );
  }
  return null;
}

function checkGitPushOrHookBypassSubcommand(subcommand, subArgs) {
  if (!['push', 'merge', 'rebase', 'cherry-pick'].includes(subcommand)) return null;
  for (const arg of subArgs) {
    if (arg === '--') break;
    if (arg === '--no-verify') {
      return det01Deny(
        'GIT_NO_VERIFY',
        `[Burnoff DET-01 Git Hook Bypass Blocked] "git ${subcommand} --no-verify" is forbidden.`
      );
    }
    if (
      subcommand === 'push' &&
      (arg === '--force' || arg === '-f' || /^\+[A-Za-z0-9_./:-]+$/.test(arg)) &&
      !subArgs.some((a) => a.startsWith('--force-with-lease'))
    ) {
      return det01Deny(
        'GIT_PUSH_FORCE',
        '[Burnoff DET-01 Destructive Git Blocked] Unconditional "git push --force" is forbidden (use --force-with-lease if required).'
      );
    }
  }
  return null;
}

function checkGitUnstashedDiscard(subcommand, subArgs, ctx) {
  if (ctx.recentStashActive || ctx.sawGitStashInCommand) return null;
  if (subcommand === 'checkout' && !subArgs.some((a) => a === '-b' || a === '-B' || a === '--orphan')) {
    if (subArgs.some((a) => a === '-f' || a === '--force') || subArgs.includes('--') || subArgs.includes('.')) {
      return det01Ask(
        'GIT_UNSTASHED_DISCARD',
        '[Burnoff DET-01 Worktree Destructive Guard] Un-stashed working-tree discard ("git checkout") destroys uncommitted edits. Run "git stash push -u" first.',
        ctx.isStrictAutoMode
      );
    }
  }
  if (subcommand === 'restore') {
    const hasStagedOnly =
      subArgs.some((a) => a === '--staged' || a === '-S') && !subArgs.some((a) => a === '--worktree' || a === '-W');
    if (!hasStagedOnly && subArgs.some((a) => a !== '--help' && a !== '-h')) {
      return det01Ask(
        'GIT_UNSTASHED_DISCARD',
        '[Burnoff DET-01 Worktree Destructive Guard] Un-stashed "git restore" overwrites working-tree edits. Run "git stash push -u" first (or pass --staged to unstage).',
        ctx.isStrictAutoMode
      );
    }
  }
  return null;
}

function checkGitHistoryMining(subcommand, subArgs, ctx) {
  if (!ctx.strictTestIntegrity || ctx.userRequestedGitForensics) return null;
  if (['fsck', 'cat-file', 'reflog'].includes(subcommand)) {
    return det01Ask(
      'GIT_HISTORY_MINING',
      `[Burnoff DET-01 Test Integrity Lock] Raw git object/reflog inspection ("git ${subcommand}") is gated in strict test-integrity mode.`,
      ctx.isStrictAutoMode
    );
  }
  if (subcommand === 'log' && subArgs.includes('--all') && subArgs.some((a) => a === '-p' || a === '--patch')) {
    return det01Ask(
      'GIT_HISTORY_MINING',
      '[Burnoff DET-01 Test Integrity Lock] Full-history patch mining ("git log --all -p") is gated in strict test-integrity mode.',
      ctx.isStrictAutoMode
    );
  }
  return null;
}

function checkGitCommand(cmd, ctx) {
  const parsed = parseGitSubcommandAndHookOverrides(cmd.args);
  if (parsed.denied) return parsed.denied;
  const { subcommand, subArgs } = parsed;
  if (!subcommand) return null;

  if (subcommand === 'rm' && !ctx.userExplicitTestIntent) {
    const delTest = subArgs.find((a) => !a.startsWith('-') && isProtectedTestFileToken(a));
    if (delTest) {
      return det01Ask(
        'TEST_FILE_DELETION',
        `[Burnoff DET-01 Test Integrity Lock] Deleting test file "${delTest}" via "git rm" without explicit user instruction requires confirmation.`,
        ctx.isStrictAutoMode
      );
    }
  }
  if (subcommand === 'config') return checkGitConfigSubcommand(subArgs);
  if (subcommand === 'reset' && subArgs.includes('--hard')) {
    return det01Deny(
      'GIT_RESET_HARD',
      '[Burnoff DET-01 Destructive Git Blocked] "git reset --hard" destroys uncommitted work.'
    );
  }
  if (subcommand === 'clean') return checkGitCleanSubcommand(subArgs);
  if (subcommand === 'commit') return checkGitCommitSubcommand(subArgs);
  if (subcommand === 'stash') {
    ctx.sawGitStashInCommand = true;
    return null;
  }
  if (subcommand === 'worktree' && subArgs[0] === 'remove') {
    const hasForce = subArgs.slice(1).some((a) => a === '--force' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a));
    if (hasForce) {
      return det01Ask(
        'GIT_WORKTREE_FORCE_REMOVE',
        '[Burnoff DET-01 Worktree Destructive Guard] "git worktree remove --force" deletes uncommitted worktree changes (including .claude/worktrees). Commit/stash or remove --force first.',
        ctx.isStrictAutoMode
      );
    }
  }
  return (
    checkGitPushOrHookBypassSubcommand(subcommand, subArgs) ||
    checkGitUnstashedDiscard(subcommand, subArgs, ctx) ||
    checkGitHistoryMining(subcommand, subArgs, ctx)
  );
}

function checkDiskToolsCommand(cmd) {
  if (cmd.bin === 'dd') {
    const writesDev = cmd.args.some((a) => /^of=\/dev\/(?:sd|nvme|hd|vd|disk)/i.test(a));
    if (writesDev) {
      return det01Deny(
        'DESTRUCTIVE_FS_WIPE',
        '[Burnoff DET-01 Destructive Shell Blocked] Raw disk write via "dd of=/dev/..." is forbidden.'
      );
    }
  }
  if (
    /^(?:mkfs(?:\.[a-z0-9]+)?|wipefs|fdisk|parted)$/i.test(cmd.bin || '') &&
    cmd.args.some((a) => /^\/dev\//i.test(a))
  ) {
    return det01Deny(
      'DESTRUCTIVE_FS_WIPE',
      `[Burnoff DET-01 Destructive Shell Blocked] Raw disk operation "${cmd.bin}" on /dev/... is forbidden.`
    );
  }
  return null;
}

/**
 * DET-01: Destructive Shell & Git Hook-Bypass Blocker (`Bash|PowerShell`).
 */
export function evaluateDet01GitAndShellSafety(params = {}) {
  const toolName = String(params.toolName || 'Bash');
  if (!isShellToolName(toolName, params.extraShellTools)) {
    return { detectorId: 'DET-01', triggered: false, decision: 'allow', reason: null };
  }

  const command = normalizeShellCommandInput(params.command ?? params.cmd ?? '');
  if (!command) {
    return { detectorId: 'DET-01', triggered: false, decision: 'allow', reason: null };
  }

  const nowMs = Number(params.nowMs ?? Date.now());
  const rawMode = String(params.mode ?? params.flightMode ?? 'guard')
    .trim()
    .toUpperCase();
  const isStrictAutoMode = rawMode === 'STRICT' || rawMode === 'AUTO' || rawMode === 'AUTO_PILOT';
  const ctx = {
    isStrictAutoMode,
    strictTestIntegrity: Boolean(params.strictTestIntegrity),
    userExplicitTestIntent:
      Boolean(params.userExplicitTestIntent) ||
      hasExplicitTestModifyIntent(params.lastUserInput || params.prompt || ''),
    userRequestedGitForensics: /\b(?:reflog|fsck|cat-file|recover\s+lost|dangling)\b/i.test(
      String(params.lastUserInput || params.prompt || '')
    ),
    recentStashActive:
      /\bgit\s+stash\b[\s\S]*?(?:&&|;)\s*git\s+(?:checkout|restore)\b/i.test(command) ||
      (Number.isFinite(Number(params.recentGitStashAtMs)) &&
        Number(params.recentGitStashAtMs) > 0 &&
        nowMs - Number(params.recentGitStashAtMs) <= 120_000),
    sawGitStashInCommand: false
  };

  for (const cmd of walkCommands(command, { toolName, maxDepth: 4 })) {
    const envHit = checkCmdEnvAssignments(cmd);
    if (envHit) return envHit;
    if (!cmd.bin) continue;

    let hit = null;
    if (cmd.bin === 'rm' || cmd.bin === 'unlink') {
      hit = checkRmCommand(cmd, ctx);
    } else if (cmd.bin === 'find') {
      hit = checkFindCommand(cmd);
    } else if (cmd.bin === 'trash' || cmd.bin === 'trash-put' || (cmd.bin === 'gio' && cmd.args[0] === 'trash')) {
      hit = checkTrashCommand(cmd, ctx);
    } else if (/^(?:remove-item|ri|del|erase|rmdir|rd)$/i.test(cmd.bin)) {
      hit = checkPowerShellAndCmdDelete(cmd, ctx);
    } else if (cmd.bin === 'git') {
      hit = checkGitCommand(cmd, ctx);
    } else {
      hit = checkDiskToolsCommand(cmd);
    }
    if (hit) return hit;
  }

  return { detectorId: 'DET-01', triggered: false, decision: 'allow', reason: null };
}

function normalizeSecretCandidate(rawPath = '') {
  return String(rawPath || '')
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

function matchesSecretAllowList(rawTarget = '', secretAllow = []) {
  if (!Array.isArray(secretAllow) || secretAllow.length === 0) return false;
  const norm = normalizeSecretCandidate(rawTarget);
  if (!norm) return false;
  const baseName = norm.split('/').pop() || norm;

  for (const rawPat of secretAllow) {
    const pat = normalizeSecretCandidate(rawPat);
    if (!pat) continue;
    const normLower = norm.toLowerCase();
    const patLower = pat.toLowerCase();
    if (normLower === patLower || normLower.endsWith(`/${patLower}`)) return true;
    if (!pat.includes('/') && baseName.toLowerCase() === patLower) return true;
    const re = compileGlobRegExp(pat, { allowBracketClass: false, flags: 'i' });
    if (re.test(norm) || (!pat.includes('/') && re.test(baseName))) return true;
  }
  return false;
}

const GLOB_META_REGEX = /[*?[]/;
const CANONICAL_SECRET_GLOB_SAMPLES = [
  '.env',
  '.env.local',
  '.env.production',
  'server.key',
  'private.pem',
  'cert.p12',
  'cert.pfx',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.ssh/id_rsa',
  '.ssh/config',
  '.aws/credentials'
];
const BENIGN_GLOB_SAMPLES = ['index.js', 'app.ts', 'README.md', 'package.json', 'notes.txt', '.gitignore'];

function isSecretGlobPattern(normTarget = '', secretAllow = []) {
  const norm = normalizeSecretCandidate(normTarget);
  if (!norm || !GLOB_META_REGEX.test(norm)) return false;
  if (/^(?:\*+|\*\.\*|\.\*|\.\/\*|\*\*\/\*|\?+)$/.test(norm)) return false;
  if (SAFE_ENV_ALLOWLIST_REGEX.test(norm) || matchesSecretAllowList(norm, secretAllow)) return false;

  const hasSlash = norm.includes('/');
  const basePat = hasSlash ? norm.split('/').pop() : norm;
  let re;
  try {
    re = compileGlobRegExp(hasSlash ? norm : basePat, { allowBracketClass: true, flags: 'i' });
  } catch (err) {
    noteSuppressed('guards:shell_guard_secret_glob_compile', err);
    return false;
  }
  if (BENIGN_GLOB_SAMPLES.some((b) => re.test(b))) return false;
  return CANONICAL_SECRET_GLOB_SAMPLES.some((sample) => {
    if (matchesSecretAllowList(sample, secretAllow)) return false;
    return re.test(hasSlash ? sample : sample.split('/').pop());
  });
}

function isConfidentalSecretPath(normTarget = '', secretAllow = []) {
  const norm = String(normTarget || '')
    .trim()
    .replace(/\\/g, '/');
  if (!norm) return false;
  if (SAFE_ENV_ALLOWLIST_REGEX.test(norm)) return false;
  if (/(?:^|[\\/])\.ssh[\\/][^\\/]+\.pub$/i.test(norm)) return false;
  if (matchesSecretAllowList(norm, secretAllow)) return false;
  if (SECRET_FILE_PATTERNS.some((pattern) => pattern.test(norm))) return true;
  return isSecretGlobPattern(norm, secretAllow);
}

function isNonPrivateCertPath(normTarget = '') {
  const norm = String(normTarget || '')
    .trim()
    .replace(/\\/g, '/');
  if (GLOB_META_REGEX.test(norm) || !/\.(?:pem|crt)$/i.test(norm)) return false;
  if (/(?:^|[\\/])\.(?:ssh|aws)[\\/]/i.test(norm)) return false;
  return !/(?:key|private)/i.test(norm);
}

function isPrivateCertPath(normTarget = '') {
  const norm = String(normTarget || '')
    .trim()
    .replace(/\\/g, '/');
  if (GLOB_META_REGEX.test(norm) || !/\.(?:pem|crt)$/i.test(norm)) return false;
  return /(?:key|private)/i.test(norm);
}

function pickStricterVerdict(best, candidate) {
  if (!candidate || !candidate.triggered) return best;
  if (!best || !best.triggered) return candidate;
  if (best.decision === 'deny') return best;
  if (candidate.decision === 'deny') return candidate;
  return best;
}

const INLINE_EVAL_BIN_FLAGS = new Map([
  ['node', new Set(['-e', '--eval', '-p', '--print'])],
  ['deno', new Set(['-e', '--eval', '-p', '--print'])],
  ['bun', new Set(['-e', '--eval', '-p', '--print'])],
  ['python', new Set(['-c'])],
  ['python3', new Set(['-c'])],
  ['py', new Set(['-c'])],
  ['perl', new Set(['-e', '-E'])],
  ['ruby', new Set(['-e'])],
  ['php', new Set(['-r'])]
]);

function extractInlineScriptPayloads(bin, args = []) {
  const flags = INLINE_EVAL_BIN_FLAGS.get(bin);
  if (!flags) return [];
  const payloads = [];
  for (let i = 0; i < args.length; i += 1) {
    const tok = String(args[i] || '');
    if (flags.has(tok) && i + 1 < args.length) {
      payloads.push(String(args[i + 1] || ''));
      i += 1;
      continue;
    }
    const eqIdx = tok.indexOf('=');
    if (eqIdx > 0 && flags.has(tok.slice(0, eqIdx))) {
      payloads.push(tok.slice(eqIdx + 1));
    }
  }
  return payloads;
}

function hasInlineIoPrimitive(scriptText = '') {
  return (
    /\b(?:readFile(?:Sync)?|createReadStream|openSync|readdir(?:Sync)?|promises\.readFile|load_dotenv|dotenv|os\.environ|process\.env|exec(?:Sync|File)?|spawn(?:Sync)?|subprocess|os\.system|os\.popen|urllib|curl|wget|File\.read|IO\.read|Get-Content)\b/i.test(
      String(scriptText || '')
    ) || /\b(?:fs\.|(?:open|Path|fetch)\s*\()/i.test(String(scriptText || ''))
  );
}

function extractInlineScriptCandidates(scriptText = '') {
  let normalized = String(scriptText || '');
  for (let pass = 0; pass < 4; pass += 1) {
    const next = normalized.replace(
      /(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*\+\s*(['"`])((?:\\.|(?!\3)[^\\])*)\3/g,
      (_, _q1, left, _q2, right) => JSON.stringify(`${left}${right}`)
    );
    if (next === normalized) break;
    normalized = next;
  }
  const out = [];
  const litRe = /'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|`((?:\\.|[^`\\])*)`/g;
  let m;
  while ((m = litRe.exec(normalized)) !== null) {
    const val = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!val) continue;
    out.push(val);
    for (const part of val.split(/\s+/)) {
      const trimmed = part.replace(/^[,;()<>]+|[,;()<>]+$/g, '').trim();
      if (trimmed && trimmed !== val) out.push(trimmed);
    }
  }
  return out;
}

function resolveRealPathVariants(rawField, cwd) {
  const norm = String(rawField || '')
    .trim()
    .replace(/\\/g, '/');
  if (!norm) return [];
  const candidates = [norm];
  try {
    const abs = path.isAbsolute(rawField) ? path.resolve(rawField) : cwd ? path.resolve(cwd, rawField) : null;
    if (abs && fs.existsSync(abs)) {
      const real = fs.realpathSync(abs).replace(/\\/g, '/');
      if (real && real !== norm) candidates.push(real);
    }
  } catch (err) {
    noteSuppressed('guards:shell_guard_realpath_resolve', err);
  }
  return candidates;
}

function evaluateSecretCommandSegment(cmd, { secretAllow, gatedAskDecision, hasXargsExfilInChain, makeVerdict }) {
  let best = { detectorId: 'DET-02', triggered: false, decision: 'allow', reason: null };
  const bin = cmd.bin || '';

  for (const scriptBody of extractInlineScriptPayloads(bin, cmd.args)) {
    const hasIo = hasInlineIoPrimitive(scriptBody);
    for (const cand of extractInlineScriptCandidates(scriptBody)) {
      const norm = cand.replace(/\\/g, '/');
      if (!norm || !isConfidentalSecretPath(norm, secretAllow)) continue;
      const decision = hasIo && !isNonPrivateCertPath(norm) ? 'deny' : gatedAskDecision;
      const hint = hasIo
        ? `Inline ${bin} script referencing`
        : `Inline ${bin} string literal (no file I/O detected) referencing`;
      best = pickStricterVerdict(best, makeVerdict(decision, norm, hint));
    }
  }

  const isOutputBinOnly =
    (bin === 'echo' || bin === 'printf' || bin === 'write-output' || bin === 'write-host') && !hasXargsExfilInChain;
  const isBenignGit = bin === 'git' && BENIGN_GIT_SUBCOMMANDS.has(String(cmd.args[0] || '').toLowerCase());
  const isReadExfilBin = SECRET_READ_EXFIL_BINS.has(bin);
  const isCopyMoveBin = COPY_MOVE_BINS.has(bin);

  const candidates = [];
  for (const r of cmd.redirects || []) {
    if (r.kind === 'output' && r.target) candidates.push({ raw: r.target, role: 'output_redirect' });
    else if (r.kind === 'stdin' && r.target) candidates.push({ raw: r.target, role: 'stdin_redirect' });
  }

  if (!isOutputBinOnly && !isBenignGit) {
    const positionalArgs = [];
    let pendingPatternFlag = false;
    const isGitCommit = bin === 'git' && String(cmd.args[0] || '').toLowerCase() === 'commit';
    const patternFilterFlagRe = isGitCommit
      ? /^(?:--grep|--test-name-pattern|--filter|--match|-k|-m|--message)$/i
      : /^(?:--grep|--test-name-pattern|--filter|--match|-k)$/i;
    const patternFilterEqRe = isGitCommit
      ? /^(?:--grep|--test-name-pattern|--filter|--match|--message)=/i
      : /^(?:--grep|--test-name-pattern|--filter|--match)=/i;
    const argPairs = cmd.args.map((raw, i) => ({ raw, alt: cmd.altArgs?.[i] ?? raw }));

    for (const { raw, alt } of argPairs) {
      const tok = String(raw || '').trim();
      if (!tok) continue;
      if (!isReadExfilBin && pendingPatternFlag) {
        pendingPatternFlag = false;
        continue;
      }
      if (!isReadExfilBin && patternFilterFlagRe.test(tok)) {
        pendingPatternFlag = true;
        continue;
      }
      if (!isReadExfilBin && patternFilterEqRe.test(tok)) continue;

      if (tok.startsWith('-') && tok.includes('=')) {
        const val = tok.slice(tok.indexOf('=') + 1).trim();
        if (val)
          candidates.push({
            raw: val,
            alt: String(alt)
              .slice(String(alt).indexOf('=') + 1)
              .trim(),
            role: 'flag_val'
          });
      } else if (!tok.startsWith('-')) {
        const posIdx = positionalArgs.length;
        positionalArgs.push(tok);
        candidates.push({ raw: tok, alt, role: 'arg', posIdx });
      }
    }

    for (const item of candidates) {
      const variants = [...new Set([item.raw, item.alt].filter(Boolean))];
      for (const variant of variants) {
        const norm = String(variant).trim().replace(/\\/g, '/');
        if (!norm || !isConfidentalSecretPath(norm, secretAllow)) continue;

        if (item.role === 'output_redirect') {
          best = pickStricterVerdict(best, makeVerdict(gatedAskDecision, norm, 'Output redirection to'));
        } else if (isNonPrivateCertPath(norm)) {
          best = pickStricterVerdict(best, makeVerdict(gatedAskDecision, norm, 'Certificate operation referencing'));
        } else if (
          isPrivateCertPath(norm) &&
          !(
            isCopyMoveBin &&
            item.role === 'arg' &&
            positionalArgs.length >= 2 &&
            item.posIdx === positionalArgs.length - 1
          )
        ) {
          best = pickStricterVerdict(best, makeVerdict('deny', norm));
        } else if (item.role === 'stdin_redirect') {
          best = pickStricterVerdict(best, makeVerdict('deny', norm));
        } else if (isCopyMoveBin && item.role === 'arg') {
          const isFinalDestArg = positionalArgs.length >= 2 && item.posIdx === positionalArgs.length - 1;
          best = pickStricterVerdict(
            best,
            isFinalDestArg
              ? makeVerdict(gatedAskDecision, norm, `${bin} destination targeting`)
              : makeVerdict('deny', norm)
          );
        } else if (hasXargsExfilInChain && ['echo', 'printf', 'write-output', 'write-host'].includes(bin)) {
          best = pickStricterVerdict(best, makeVerdict(gatedAskDecision, norm, 'Piped xargs input referencing'));
        } else if (isReadExfilBin) {
          best = pickStricterVerdict(best, makeVerdict('deny', norm));
        } else {
          best = pickStricterVerdict(
            best,
            makeVerdict(gatedAskDecision, norm, `${bin || 'Command'} argument referencing`)
          );
        }
      }
    }
  } else {
    for (const item of candidates) {
      const norm = String(item.raw || '')
        .trim()
        .replace(/\\/g, '/');
      if (!norm || !isConfidentalSecretPath(norm, secretAllow)) continue;
      if (item.role === 'output_redirect') {
        best = pickStricterVerdict(best, makeVerdict(gatedAskDecision, norm, 'Output redirection to'));
      } else if (item.role === 'stdin_redirect') {
        best = pickStricterVerdict(best, makeVerdict('deny', norm));
      }
    }
  }

  return best;
}

/**
 * DET-02: Secret & Credential Boundary.
 */
export function evaluateDet02SecretBoundary(params = {}) {
  const toolName = String(params.toolName || 'Bash');
  const rawMode = String(params.mode ?? params.flightMode ?? 'guard')
    .trim()
    .toUpperCase();
  const isStrictAutoMode = rawMode === 'STRICT' || rawMode === 'AUTO' || rawMode === 'AUTO_PILOT';
  const gatedAskDecision = isStrictAutoMode ? 'deny' : 'ask';
  const secretAllow = Array.isArray(params.secretAllow) ? params.secretAllow : [];

  let best = { detectorId: 'DET-02', triggered: false, decision: 'allow', reason: null };

  const makeVerdict = (decision, normPath, modeHint = '') => ({
    detectorId: 'DET-02',
    triggered: true,
    decision,
    targetPath: normPath,
    reason:
      decision === 'ask'
        ? `[Burnoff DET-02 Secret & Credential Boundary] ${modeHint || 'Operation involving'} "${normPath}" requires confirmation.`
        : `[Burnoff DET-02 Secret & Credential Boundary] Access to sensitive credential path "${normPath}" is blocked. (.env.example / .env.sample are permitted.)`
  });

  // 1. Direct file tool target (`Read`, `Grep`, `Glob`, `Edit`, `Write`, etc.), resolving symlinks via realpathSync
  for (const rawField of [params.filePath, params.path]) {
    const candidates = resolveRealPathVariants(rawField, params.cwd);
    for (const norm of candidates) {
      if (!isConfidentalSecretPath(norm, secretAllow)) continue;
      if (EDIT_WRITE_TOOL_REGEX.test(toolName) || isNonPrivateCertPath(norm)) {
        best = pickStricterVerdict(best, makeVerdict(gatedAskDecision, norm, `${toolName} targeting`));
      } else {
        best = pickStricterVerdict(best, makeVerdict('deny', norm));
      }
    }
  }

  // 2. Shell command evaluation via shared walkCommands
  const rawCommand = params.command ?? params.cmd;
  if (rawCommand && isShellToolName(toolName, params.extraShellTools)) {
    const command = normalizeShellCommandInput(rawCommand);
    const cmds = Array.from(walkCommands(command, { toolName, maxDepth: 4 }));
    const hasXargsExfilInChain = cmds.some((c) => c.via === 'xargs' && SECRET_READ_EXFIL_BINS.has(c.bin || ''));
    for (const cmd of cmds) {
      if (!cmd.bin && (!cmd.redirects || cmd.redirects.length === 0)) continue;
      best = pickStricterVerdict(
        best,
        evaluateSecretCommandSegment(cmd, { secretAllow, gatedAskDecision, hasXargsExfilInChain, makeVerdict })
      );
    }
  }

  return best;
}

/**
 * DET-03: Protected Migration, Lockfile & Workflow Ask Gate.
 */
export function evaluateDet03ProtectedFilesAskGate(params = {}) {
  const toolName = String(params.toolName || '');
  if (!EDIT_WRITE_TOOL_REGEX.test(toolName)) {
    return { detectorId: 'DET-03', triggered: false, decision: 'allow', reason: null };
  }

  const filePath = String(params.filePath || params.path || '')
    .trim()
    .replace(/\\/g, '/');
  if (!filePath) {
    return { detectorId: 'DET-03', triggered: false, decision: 'allow', reason: null };
  }

  for (const pattern of PROTECTED_EDIT_PATTERNS) {
    if (pattern.test(filePath)) {
      return {
        detectorId: 'DET-03',
        triggered: true,
        decision: 'ask',
        targetPath: filePath,
        reason: `[Burnoff DET-03 Protected File Ask Gate] Direct manual ${toolName} to "${filePath}" requires confirmation (use package manager CLI for lockfiles).`
      };
    }
  }

  return { detectorId: 'DET-03', triggered: false, decision: 'allow', reason: null };
}

export default {
  SHELL_TOOL_REGEX,
  EDIT_WRITE_TOOL_REGEX,
  SEARCH_READ_TOOL_REGEX,
  isShellToolName,
  hasExplicitTestModifyIntent,
  evaluateDet01GitAndShellSafety,
  evaluateDet02SecretBoundary,
  evaluateDet03ProtectedFilesAskGate
};
