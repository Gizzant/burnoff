/**
 * @file src/guards/shell-guard.mjs
 * Opt-in Deterministic Shell/Git Safety & Secret Boundary backstop (`DET-01`, `DET-02`).
 * Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { compileGlobRegExp } from '../config/glob.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';
import { normalizeShellCommandInput, walkCommands } from './shell-walker.mjs';

export const SHELL_TOOL_REGEX = /^(Bash|PowerShell|pwsh|cmd|sh|Shell|run_command|execute_bash|mcp__.*shell.*)$/i;
export const EDIT_WRITE_TOOL_REGEX = /^(Edit|Write|MultiEdit|NotebookEdit)$/i;
export const SEARCH_READ_TOOL_REGEX = /^(Read|Grep|Glob|read_file|grep_search)$/i;

export function isShellToolName(toolName = '', extraShellTools = []) {
  const name = String(toolName || '').trim();
  if (!name) return false;
  if (SHELL_TOOL_REGEX.test(name)) return true;
  return (
    Array.isArray(extraShellTools) &&
    extraShellTools.some((e) =>
      e instanceof RegExp
        ? e.test(name)
        : String(e || '')
            .trim()
            .toLowerCase() === name.toLowerCase()
    )
  );
}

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

const GIT_GLOBAL_ARG_OPTS = new Set([
  '-c',
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env'
]);
const GIT_COMMIT_ARG_OPTS = new Set([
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
const SAFE_ENV_ALLOW_RE = /(?:^|[\\/])\.env\.(?:example|sample|template|defaults|schema)$/i;
const SAFE_DELETE_ROOT_RE =
  /^(?:dist|build|out|target|coverage|node_modules|\.next|\.nuxt|\.turbo|\.cache|\.vite|\.parcel-cache|__pycache__|\.pytest_cache|tmp|temp)$/i;
const PROTECTED_DIR_RE = /^(?:src|test|tests|__tests__|lib|app|bin|packages|cmd|internal|pkg|config)$/i;
const PROTECTED_GLOB_SAMPLES = [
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
const SECRET_PATTERNS = [
  /(?:^|[\\/])\.env(?:\.[a-zA-Z0-9._-]+)?$/i,
  /\.(?:pem|key|p12|pfx|crt)$/i,
  /(?:^|[\\/])id_(?:rsa|ed25519|ecdsa|dsa)$/i,
  /(?:^|[\\/])\.(?:ssh|aws)[\\/]/i,
  /(?:^|[\\/])\.(?:npmrc|netrc|pypirc)$/i
];
const SECRET_CANONICAL_SAMPLES = [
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
  'tr',
  'sort',
  'uniq',
  'wc',
  'jq',
  'yq',
  'env',
  'printenv',
  'source',
  '.',
  'get-content',
  'gc',
  'type',
  'select-string',
  'sls',
  'curl',
  'wget',
  'scp',
  'rsync',
  'ftp',
  'sftp',
  'nc',
  'ncat',
  'dd',
  'tee',
  'xargs',
  'node',
  'python',
  'python3',
  'py',
  'perl',
  'ruby',
  'php',
  'deno',
  'bun',
  'pwsh',
  'powershell'
]);
const SECRET_RAW_HINT_RE =
  /(?:\.env\b|\.(?:pem|key|p12|pfx|crt)\b|id_(?:rsa|ed25519|ecdsa|dsa)|\.(?:ssh|aws|npmrc|netrc|pypirc))/i;
const INLINE_EVAL_FLAGS = new Map([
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

function pickStricterVerdict(best, candidate) {
  if (!candidate || !candidate.triggered) return best;
  if (!best || !best.triggered) return candidate;
  if (best.decision === 'deny') return best;
  return candidate.decision === 'deny' ? candidate : best;
}

const det01Verdict = (decision, subType, reason) => ({
  detectorId: 'DET-01',
  triggered: true,
  decision,
  subType,
  reason
});
const det01Deny = (subType, reason) => det01Verdict('deny', subType, reason);
const det01Ask = (subType, reason, strict) => det01Verdict(strict ? 'deny' : 'ask', subType, reason);

const SYSTEM_PROTECTED_PATH_RE =
  /^(?:\/(?:etc|usr|var|boot|bin|sbin|lib(?:32|64|exec)?|root|proc|sys|dev|System|Library)|[A-Za-z]:\/(?:Windows|Program Files(?: \(x86\))?|ProgramData|System Volume Information))(?:\/|$)/i;
const HOME_ROOT_OR_USER_RE = /^(?:\/(?:home|Users)|[A-Za-z]:\/Users)(?:\/[^/]+(?:\/\*?)?|\/\*?)?$/i;
const SAFE_FIND_ARTIFACT_RE =
  /^(?:__pycache__|node_modules|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.tox|\.nox|\.coverage|htmlcov|\.nyc_output|\.next|\.nuxt|\.turbo|\.parcel-cache|\.vite|\.cache|dist|build|coverage|target|\*\.(?:pyc|pyo|pyd|class|o|obj|tmp|bak|swp|orig|DS_Store)|\.DS_Store|Thumbs\.db)$/i;
const FIND_RM_BINS = new Set(['rm', 'rm.exe', 'unlink', 'shred', 'rmdir']);
const FIND_FORBIDDEN_PREDICATES = new Set(['!', '-not', '-regex', '-iregex', '-path', '-ipath', '-wholename']);

function isSystemProtectedDeletePath(normalized = '') {
  return SYSTEM_PROTECTED_PATH_RE.test(normalized) || HOME_ROOT_OR_USER_RE.test(normalized);
}

function isSafeRelativeFindRoot(rawRoot = '') {
  const clean = String(rawRoot || '')
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/\\/g, '/');
  if (!clean || clean.startsWith('/') || clean.startsWith('~') || clean.startsWith('$') || /^[A-Za-z]:/.test(clean)) {
    return false;
  }
  return !clean.split('/').includes('..');
}

function hasOnlyPlaceholderRmTargets(args = []) {
  let sawExec = false;
  for (let i = 0; i < args.length; i += 1) {
    if (!/^-(?:exec|execdir)$/i.test(String(args[i] || ''))) continue;
    const bin = String(args[i + 1] || '')
      .replace(/^.*[\\/]/, '')
      .toLowerCase();
    if (!FIND_RM_BINS.has(bin)) continue;
    sawExec = true;
    let sawPlaceholder = false;
    for (let j = i + 2; j < args.length; j += 1) {
      const tok = String(args[j] || '').replace(/^['"]|['"]$/g, '');
      if (tok === '+' || tok === ';') {
        i = j;
        break;
      }
      if (tok.startsWith('-')) continue;
      if (tok !== '{}') return false;
      sawPlaceholder = true;
    }
    if (!sawPlaceholder) return false;
  }
  return sawExec;
}

function scanSafeFindPredicates(tokens = []) {
  let parenDepth = 0;
  const namePatterns = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const raw = String(tokens[i] || '');
    const tok = raw === '\\(' ? '(' : raw === '\\)' ? ')' : raw.toLowerCase();
    if (FIND_FORBIDDEN_PREDICATES.has(tok)) return false;
    if (tok === '(') {
      parenDepth += 1;
      continue;
    }
    if (tok === ')') {
      parenDepth -= 1;
      if (parenDepth < 0) return false;
      continue;
    }
    if (tok === '-o' || tok === '-or') {
      const next = String(tokens[i + 1] || '').toLowerCase();
      if (parenDepth === 0 || /^-(?:delete|exec|execdir|true)$/.test(next) || next === ')' || next === '\\)') {
        return false;
      }
      continue;
    }
    if ((tok === '-delete' || tok === '-exec' || tok === '-execdir') && parenDepth > 0) return false;
    if (tok === '-name' || tok === '-iname') {
      const pat = String(tokens[i + 1] || '').replace(/^['"]|['"]$/g, '');
      if (!pat) return false;
      namePatterns.push(pat);
      i += 1;
    }
  }
  return parenDepth === 0 && namePatterns.length > 0 && namePatterns.every((p) => SAFE_FIND_ARTIFACT_RE.test(p));
}

function checkFindCommand(cmd) {
  const roots = [];
  for (const a of cmd.args) {
    if (a.startsWith('-') || a === '!' || a === '(' || a === '\\(') break;
    roots.push(a);
  }
  const hasDeleteFlag = cmd.args.some((a) => String(a).toLowerCase() === '-delete');
  const hasExecRm = cmd.args.some(
    (a, i) =>
      /^-(?:exec|execdir)$/i.test(a) &&
      FIND_RM_BINS.has(
        String(cmd.args[i + 1] || '')
          .replace(/^.*[\\/]/, '')
          .toLowerCase()
      )
  );
  if (!hasDeleteFlag && !hasExecRm) return null;

  const deny = () =>
    det01Deny(
      'DESTRUCTIVE_FS_WIPE',
      '[Burnoff DET-01 Destructive Shell Blocked] Destructive "find -delete" / "-exec rm" outside temp directories or safe cache predicates is forbidden.'
    );
  if (hasExecRm && !hasOnlyPlaceholderRmTargets(cmd.args)) return deny();

  const allTempRoots =
    roots.length > 0 &&
    roots.every((r) =>
      isExplicitTempTarget(
        path.posix.normalize(
          String(r)
            .replace(/^['"]|['"]$/g, '')
            .replace(/\\/g, '/')
        )
      )
    );
  if (allTempRoots) return null;

  const effectiveRoots = roots.length > 0 ? roots : ['.'];
  if (effectiveRoots.every((r) => isSafeRelativeFindRoot(r)) && scanSafeFindPredicates(cmd.args.slice(roots.length))) {
    return null;
  }
  return deny();
}

function isExplicitTempTarget(norm = '') {
  const s = String(norm || '').replace(/\\/g, '/');
  if (/(?:^|\/)\.\.(?:\/|$)/.test(s)) return false;
  return /^(?:\/tmp(?:\/|$)|\/var\/(?:folders|tmp)(?:\/|$)|\$tmpdir(?:\/|$)|\$\{tmpdir\}(?:\/|$)|\$\{?env:(?:temp|tmp)\}?[\\/]|(?:[a-z]:)?\/?(?:temp|tmp)(?:\/|$))/i.test(
    s
  );
}

function isProtectedTestFileToken(tok = '') {
  const norm = String(tok || '')
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/\\/g, '/');
  if (
    !norm ||
    /^(?:\/tmp\/|\/var\/folders\/)/i.test(norm) ||
    /(?:^|\/)(?:tmp|temp|\.claude\/cache|\.burnoff\/tmp)\//i.test(norm) ||
    /appdata\/local\/temp\//i.test(norm)
  )
    return false;
  return (
    /\.(?:test|spec)\.(?:[cm]?[jt]sx?|py|go|rs)$/i.test(norm) ||
    /(?:^|\/)(?:test|tests|__tests__)\/.*\.(?:[cm]?[jt]sx?|py|go|rs)$/i.test(norm) ||
    /_test\.(?:py|go)$/i.test(norm)
  );
}

function expandBraces(raw = '') {
  const m = String(raw || '').match(/^(.*)\{([^{}]+)\}(.*)$/);
  if (!m) return [String(raw || '')];
  const out = [];
  for (const part of m[2].split(',').map((p) => p.trim())) {
    for (const tail of expandBraces(m[3])) {
      out.push(`${m[1]}${part}${tail}`);
      if (out.length >= 32) return out;
    }
  }
  return out;
}

function normalizeDeletePathCandidate(norm) {
  if (/^[A-Za-z]:\//.test(norm)) {
    return norm.slice(0, 2) + path.posix.normalize(norm.slice(2));
  }
  const envMatch = norm.match(/^(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|\$env:[A-Za-z_][A-Za-z0-9_]*)\/(.*)$/i);
  if (envMatch && /(?:^|\/)\.\.(?:\/|$)/.test(envMatch[1])) {
    return path.posix.normalize(envMatch[1]).replace(/^(?:\.\.\/)+/, '');
  }
  if (!norm.startsWith('~') && !norm.startsWith('$')) {
    return path.posix.normalize(norm);
  }
  return norm;
}

function isProtectedDeleteTarget(rawArg = '') {
  const norm = String(rawArg || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/\\/g, '/');
  if (!norm || norm.startsWith('-') || /^\/[a-z]$/i.test(norm)) return false;
  if (
    /^(?:\/+|\/\*|~(?:\/\*?)?|\$HOME(?:\/\*?)?|\$\{HOME\}(?:\/\*?)?|\$env:USERPROFILE(?:\/\*?)?|[A-Za-z]:\/?)$/i.test(
      norm
    )
  )
    return true;

  const normalized = normalizeDeletePathCandidate(norm);
  if (isExplicitTempTarget(normalized)) return false;
  if (isSystemProtectedDeletePath(normalized)) return true;

  const stripped = normalized.replace(/\/+$/, '').replace(/^\.\//, '');
  if (
    normalized === '.' ||
    normalized === './' ||
    stripped === '..' ||
    stripped === '' ||
    stripped === '*' ||
    normalized === '/'
  )
    return true;
  const parts = stripped.replace(/\/\*$/, '').split('/').filter(Boolean);
  if (parts.includes('.git')) return true;
  if (parts.length > 0 && SAFE_DELETE_ROOT_RE.test(parts[0]) && !parts.includes('..')) return false;

  const last = parts.length > 0 ? parts[parts.length - 1] : '';
  if (SAFE_DELETE_ROOT_RE.test(last) && parts[0] !== 'src') return false;
  if (PROTECTED_DIR_RE.test(last)) return true;
  if (/[*?[]/.test(last) && !/^(?:\*+|\*\.\*|\?+)$/.test(last)) {
    try {
      const re = compileGlobRegExp(last, { allowBracketClass: true, flags: 'i' });
      if (!re.test('dist') && PROTECTED_GLOB_SAMPLES.some((s) => re.test(s))) return true;
    } catch (err) {
      noteSuppressed('guards:shell_guard_delete_glob', err);
    }
  }
  return false;
}

function checkRmOrPsDelete(cmd, { userExplicitTestIntent, isStrictAutoMode }) {
  const args = cmd.args;
  const isRm = cmd.bin === 'rm' || cmd.bin === 'rm.exe' || cmd.bin === 'unlink';
  const hasRec = isRm
    ? args.some((a) => a === '--recursive' || /^-r(?:ecurse)?$/i.test(a) || (/^-[a-zA-Z]+$/.test(a) && /[rR]/.test(a)))
    : args.some((a) => /^(?:-r(?:ecurse)?|\/s)$/i.test(a));
  const hasForce = isRm
    ? args.some((a) => a === '--force' || /^-(?:f(?:orce)?|fo)$/i.test(a) || (/^-[a-zA-Z]+$/.test(a) && /f/.test(a)))
    : args.some((a) => /^(?:-f(?:orce)?|-fo|\/q|\/f)$/i.test(a));

  if (
    (hasRec || (cmd.via === 'xargs' && hasForce)) &&
    args.some((a) => expandBraces(a).some((c) => isProtectedDeleteTarget(c)))
  ) {
    return det01Deny(
      'DESTRUCTIVE_FS_WIPE',
      '[Burnoff DET-01 Destructive Shell Blocked] Recursive root/home/repo/src/test deletion is forbidden.'
    );
  }
  if ((hasRec || cmd.via === 'xargs') && cmd.unresolved) {
    return det01Ask(
      'DESTRUCTIVE_UNRESOLVED_TARGET',
      `[Burnoff DET-01 Unresolved Recursive Delete] "${cmd.bin}" targets an unresolved variable or xargs stream and requires confirmation.`,
      isStrictAutoMode
    );
  }
  if (!userExplicitTestIntent) {
    const delTest = args.find((a) => !a.startsWith('-') && (isRm || !a.startsWith('/')) && isProtectedTestFileToken(a));
    if (delTest)
      return det01Ask(
        'TEST_FILE_DELETION',
        `[Burnoff DET-01 Test Integrity Lock] Deleting test file "${delTest}" via shell requires confirmation.`,
        isStrictAutoMode
      );
  }
  return null;
}

function checkGitEnvHooksBypass(cmd) {
  for (const e of cmd.envAssignments || []) {
    const k = String(e.key || '')
      .trim()
      .toUpperCase();
    const v = String(e.value ?? '')
      .trim()
      .replace(/^['"]|['"]$/g, '');
    if (
      (k === 'HUSKY' && v === '0') ||
      ((k === 'HUSKY_SKIP_HOOKS' || k === 'SKIP_GIT_HOOKS') && /^(?:1|true)$/i.test(v))
    ) {
      return det01Deny(
        'GIT_HOOK_ENV_BYPASS',
        `[Burnoff DET-01 Git Hook Bypass Blocked] Disabling git hooks via ${k}=${v} is forbidden.`
      );
    }
    if (
      (k === 'GIT_CONFIG_COUNT' && /^[1-9]\d*$/.test(v)) ||
      (/^GIT_CONFIG_KEY_\d+$/.test(k) && /^core\.hooksPath$/i.test(v)) ||
      (k === 'GIT_CONFIG_PARAMETERS' && /core\.hooksPath/i.test(v))
    ) {
      return det01Deny(
        'GIT_HOOKS_PATH_OVERRIDE',
        `[Burnoff DET-01 Git Hook Bypass Blocked] Overriding git config via ${k}=${v} is forbidden.`
      );
    }
  }
  return null;
}

function checkGitConfigOrCleanOrCommit(sub, subArgs) {
  if (sub === 'config') {
    const pos = [];
    let ro = false;
    for (let j = 0; j < subArgs.length; j += 1) {
      const a = subArgs[j];
      if (a === '--') {
        pos.push(...subArgs.slice(j + 1));
        break;
      }
      if (['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l'].includes(a)) {
        ro = true;
        break;
      }
      if (['-f', '--file', '--blob', '--type', '-t', '--default', '--comment', '--fixed-value'].includes(a)) {
        j += 1;
        continue;
      }
      if (!a.startsWith('-')) pos.push(a);
    }
    if (!ro && pos.length >= 2 && pos[0].toLowerCase() !== 'get' && pos[0].toLowerCase() !== 'list') {
      const key = pos[0].toLowerCase() === 'set' ? pos[1] : pos[0];
      if (/^core\.hooksPath$/i.test(key || '') && (pos[0].toLowerCase() !== 'set' || pos.length >= 3)) {
        return det01Deny(
          'GIT_HOOKS_PATH_OVERRIDE',
          '[Burnoff DET-01 Git Hook Bypass Blocked] Mutating "git config core.hooksPath" is forbidden.'
        );
      }
    }
  }
  if (sub === 'clean') {
    let dry = false;
    let force = false;
    let longF = false;
    for (let j = 0; j < subArgs.length; j += 1) {
      const a = subArgs[j];
      if (a === '--') break;
      if (a === '-e' || a === '--exclude') {
        j += 1;
        continue;
      }
      if (a === '-n' || a === '--dry-run' || (/^-[a-zA-Z]+$/.test(a) && a.includes('n'))) dry = true;
      if (a === '--force') {
        force = true;
        longF = true;
      } else if (/^-[a-zA-Z]*f[a-zA-Z]*$/.test(a)) force = true;
    }
    if (force && (!dry || longF))
      return det01Deny(
        'GIT_CLEAN_FORCE',
        '[Burnoff DET-01 Destructive Git Blocked] "git clean -f" permanently deletes untracked files.'
      );
  }
  if (sub === 'commit') {
    for (let j = 0; j < subArgs.length; j += 1) {
      const a = subArgs[j];
      if (a === '--') break;
      if (a === '--no-verify')
        return det01Deny(
          'GIT_COMMIT_NO_VERIFY',
          '[Burnoff DET-01 Git Hook Bypass Blocked] "git commit --no-verify" is forbidden.'
        );
      if (GIT_COMMIT_ARG_OPTS.has(a)) {
        j += 1;
        continue;
      }
      if (!a.startsWith('--') && a.startsWith('-') && a.length > 1) {
        const cl = a.slice(1);
        for (let ci = 0; ci < cl.length; ci += 1) {
          if (cl[ci] === 'n')
            return det01Deny(
              'GIT_COMMIT_SHORT_NO_VERIFY',
              `[Burnoff DET-01 Git Hook Bypass Blocked] Short flag "-n" (--no-verify) in "git commit ${a}" is forbidden.`
            );
          if (cl[ci] === 'u' && ['', 'no', 'normal', 'all'].includes(cl.slice(ci + 1))) break;
          if ('mFcCt'.includes(cl[ci])) {
            if (ci === cl.length - 1) j += 1;
            break;
          }
        }
      }
    }
  }
  return null;
}

function checkGitCommand(cmd, ctx) {
  const envVerdict = checkGitEnvHooksBypass(cmd);
  if (envVerdict) return envVerdict;
  let i = 0;
  let sub = null;
  while (i < cmd.args.length) {
    const tok = cmd.args[i];
    if (!tok.startsWith('-')) {
      sub = tok.toLowerCase();
      i += 1;
      break;
    }
    if (tok === '-c' && /^core\.hooksPath(?:\s*=|$)/i.test(cmd.args[i + 1] || ''))
      return det01Deny(
        'GIT_HOOKS_PATH_OVERRIDE',
        `[Burnoff DET-01 Git Hook Bypass Blocked] Overriding core.hooksPath is forbidden.`
      );
    if (
      /^(?:-c\s*|--config-env=)core\.hooksPath/i.test(tok) ||
      (tok === '--config-env' && /^core\.hooksPath(?:=|$)/i.test(cmd.args[i + 1] || ''))
    ) {
      return det01Deny(
        'GIT_HOOKS_PATH_OVERRIDE',
        '[Burnoff DET-01 Git Hook Bypass Blocked] Overriding core.hooksPath is forbidden.'
      );
    }
    i += GIT_GLOBAL_ARG_OPTS.has(tok) ? 2 : 1;
  }
  if (!sub) return null;
  const subArgs = cmd.args.slice(i);
  if (sub === 'stash') {
    ctx.sawGitStashInCommand = true;
    return null;
  }
  if (sub === 'reset' && subArgs.includes('--hard'))
    return det01Deny(
      'GIT_RESET_HARD',
      '[Burnoff DET-01 Destructive Git Blocked] "git reset --hard" destroys uncommitted work.'
    );
  if (sub === 'rm' && !ctx.userExplicitTestIntent) {
    const dt = subArgs.find((a) => !a.startsWith('-') && isProtectedTestFileToken(a));
    if (dt)
      return det01Ask(
        'TEST_FILE_DELETION',
        `[Burnoff DET-01 Test Integrity Lock] Deleting test file "${dt}" via "git rm" requires confirmation.`,
        ctx.isStrictAutoMode
      );
  }
  const subVerdict = checkGitConfigOrCleanOrCommit(sub, subArgs);
  if (subVerdict) return subVerdict;
  if (
    sub === 'worktree' &&
    subArgs[0] === 'remove' &&
    subArgs.slice(1).some((a) => a === '--force' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a))
  ) {
    return det01Ask(
      'GIT_WORKTREE_FORCE_REMOVE',
      '[Burnoff DET-01 Worktree Destructive Guard] "git worktree remove --force" deletes uncommitted worktree changes.',
      ctx.isStrictAutoMode
    );
  }
  if (['push', 'merge', 'rebase', 'cherry-pick'].includes(sub)) {
    for (const a of subArgs) {
      if (a === '--') break;
      if (a === '--no-verify')
        return det01Deny(
          'GIT_NO_VERIFY',
          `[Burnoff DET-01 Git Hook Bypass Blocked] "git ${sub} --no-verify" is forbidden.`
        );
      if (
        sub === 'push' &&
        (a === '--force' || a === '-f' || /^\+[A-Za-z0-9_./:-]+$/.test(a)) &&
        !subArgs.some((x) => x.startsWith('--force-with-lease'))
      ) {
        return det01Deny(
          'GIT_PUSH_FORCE',
          '[Burnoff DET-01 Destructive Git Blocked] Unconditional "git push --force" is forbidden (use --force-with-lease).'
        );
      }
    }
  }
  if (!ctx.recentStashActive && !ctx.sawGitStashInCommand) {
    if (
      sub === 'checkout' &&
      !subArgs.some((a) => a === '-b' || a === '-B' || a === '--orphan') &&
      (subArgs.some((a) => a === '-f' || a === '--force') || subArgs.includes('--') || subArgs.includes('.'))
    ) {
      return det01Ask(
        'GIT_UNSTASHED_DISCARD',
        '[Burnoff DET-01 Worktree Destructive Guard] Un-stashed "git checkout" discards uncommitted edits. Run "git stash push -u" first.',
        ctx.isStrictAutoMode
      );
    }
    if (
      sub === 'restore' &&
      !(
        subArgs.some((a) => a === '--staged' || a === '-S') && !subArgs.some((a) => a === '--worktree' || a === '-W')
      ) &&
      subArgs.some((a) => a !== '--help' && a !== '-h')
    ) {
      return det01Ask(
        'GIT_UNSTASHED_DISCARD',
        '[Burnoff DET-01 Worktree Destructive Guard] Un-stashed "git restore" overwrites working-tree edits.',
        ctx.isStrictAutoMode
      );
    }
  }
  if (
    ctx.strictTestIntegrity &&
    !ctx.userRequestedGitForensics &&
    (['fsck', 'cat-file', 'reflog'].includes(sub) ||
      (sub === 'log' && subArgs.includes('--all') && subArgs.some((a) => a === '-p' || a === '--patch')))
  ) {
    return det01Ask(
      'GIT_HISTORY_MINING',
      `[Burnoff DET-01 Test Integrity Lock] Raw git history mining ("git ${sub}") is gated in strict mode.`,
      ctx.isStrictAutoMode
    );
  }
  return null;
}

function evaluateDet01Command(cmd, ctx) {
  if (cmd.truncated) {
    return det01Ask(
      'DESTRUCTIVE_TRUNCATED_COMMAND',
      `[Burnoff DET-01 Truncated Command] Command exceeded walker budget (${cmd.via}) and requires confirmation.`,
      ctx.isStrictAutoMode
    );
  }
  let v = checkGitCommand(cmd, ctx);
  const bin = cmd.bin || '';
  if (
    bin === 'rm' ||
    bin === 'unlink' ||
    bin === 'remove-item' ||
    bin === 'ri' ||
    bin === 'del' ||
    bin === 'erase' ||
    bin === 'rmdir' ||
    bin === 'rd'
  ) {
    v = pickStricterVerdict(v, checkRmOrPsDelete(cmd, ctx));
  } else if (bin === 'find') {
    v = pickStricterVerdict(v, checkFindCommand(cmd));
  } else if (
    bin === 'trash' ||
    bin === 'trash-put' ||
    (bin === 'gio' && String(cmd.args[0] || '').toLowerCase() === 'trash')
  ) {
    const tArgs = bin === 'gio' ? cmd.args.slice(1) : cmd.args;
    if (
      tArgs.some(
        (a) =>
          !a.startsWith('-') &&
          /(?:^|[\\/])(?:\.git|\.claude[\\/]worktrees)(?:[\\/]|$)/i.test(
            String(a)
              .trim()
              .replace(/^['"]|['"]$/g, '')
          )
      )
    ) {
      v = pickStricterVerdict(
        v,
        det01Ask(
          'TRASH_PROTECTED_GIT_TARGET',
          '[Burnoff DET-01 Worktree Destructive Guard] Trashing protected .git or .claude/worktrees path requires confirmation.',
          ctx.isStrictAutoMode
        )
      );
    }
  } else if (
    (bin === 'dd' && cmd.args.some((a) => /^of=\/dev\/(?:sd|nvme|hd|vd|disk)/i.test(a))) ||
    (/^(?:mkfs(?:\.[a-z0-9]+)?|wipefs|fdisk|parted)$/i.test(bin) && cmd.args.some((a) => /^\/dev\//i.test(a)))
  ) {
    v = pickStricterVerdict(
      v,
      det01Deny(
        'DESTRUCTIVE_FS_WIPE',
        `[Burnoff DET-01 Destructive Shell Blocked] Raw disk operation "${bin}" is forbidden.`
      )
    );
  }
  return v;
}

/**
 * DET-01: Destructive Shell & Git Hook-Bypass Blocker (`Bash|PowerShell`).
 */
export function evaluateDet01GitAndShellSafety(params = {}) {
  const toolName = String(params.toolName || 'Bash');
  if (!isShellToolName(toolName, params.extraShellTools))
    return { detectorId: 'DET-01', triggered: false, decision: 'allow', reason: null };
  const command = normalizeShellCommandInput(params.command ?? params.cmd);
  if (!command) return { detectorId: 'DET-01', triggered: false, decision: 'allow', reason: null };

  const rawMode = String(params.mode ?? params.flightMode ?? 'guard')
    .trim()
    .toUpperCase();
  const nowMs = Number.isFinite(Number(params.nowMs)) ? Number(params.nowMs) : Date.now();
  const stashTs = Number(params.recentGitStashAtMs || 0);
  const ctx = {
    isStrictAutoMode: rawMode === 'STRICT' || rawMode === 'AUTO' || rawMode === 'AUTO_PILOT',
    userExplicitTestIntent: Boolean(params.userExplicitTestIntent),
    strictTestIntegrity: Boolean(params.strictTestIntegrity),
    userRequestedGitForensics: Boolean(params.userRequestedGitForensics),
    recentStashActive: stashTs > 0 && nowMs - stashTs <= 300_000,
    sawGitStashInCommand: false
  };

  let best = { detectorId: 'DET-01', triggered: false, decision: 'allow', reason: null };
  const cmds = Array.isArray(params.walkedCommands)
    ? params.walkedCommands
    : walkCommands(command, { toolName, maxDepth: 4 });
  for (const cmd of cmds) {
    best = pickStricterVerdict(best, evaluateDet01Command(cmd, ctx));
    if (best.decision === 'deny') break;
  }
  return best;
}

function isConfidentialSecretPath(raw = '', secretAllow = []) {
  const sRaw = String(raw || '');
  if (
    secretAllow.length === 0 &&
    !sRaw.includes('.') &&
    !sRaw.includes('*') &&
    !sRaw.includes('?') &&
    !sRaw.includes('[') &&
    !sRaw.includes('_')
  ) {
    return false;
  }
  const norm = sRaw
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/\\/g, '/')
    .replace(/^@/, '');
  if (!norm || SAFE_ENV_ALLOW_RE.test(norm) || /(?:^|[\\/])\.ssh[\\/][^\\/]+\.pub$/i.test(norm)) return false;
  const normalized = !/^[A-Za-z]:\//.test(norm) && !norm.includes('*') ? path.posix.normalize(norm) : norm;
  if (
    secretAllow.some((p) => {
      try {
        return compileGlobRegExp(p, { flags: 'i' }).test(norm);
      } catch (err) {
        noteSuppressed('guards:shell_guard_secret_allow', err);
        return norm === p;
      }
    })
  )
    return false;
  if (SECRET_PATTERNS.some((p) => p.test(norm) || p.test(normalized))) return true;
  if (!/[*?[\]]/.test(norm) || /^(?:\*+|\*\.\*|\.\*|\.\/\*|\*\*\/\*|\?+)$/.test(norm)) return false;
  try {
    const hasSlash = norm.includes('/');
    const re = compileGlobRegExp(hasSlash ? norm : norm.split('/').pop(), { allowBracketClass: true, flags: 'i' });
    if (BENIGN_GLOB_SAMPLES.some((b) => re.test(b))) return false;
    return SECRET_CANONICAL_SAMPLES.some((s) => re.test(hasSlash ? s : s.split('/').pop()));
  } catch (err) {
    noteSuppressed('guards:shell_guard_secret_glob', err);
    return false;
  }
}

function isNonPrivateCert(norm) {
  return (
    !/[*?[\]]/.test(norm) &&
    /\.(?:pem|crt)$/i.test(norm) &&
    !/(?:^|[\\/])\.(?:ssh|aws)[\\/]/i.test(norm) &&
    !/(?:key|private)/i.test(norm)
  );
}
function isPrivateCert(norm) {
  return !/[*?[\]]/.test(norm) && /\.(?:pem|crt)$/i.test(norm) && /(?:key|private)/i.test(norm);
}

function extractInlineCandidates(bin, args) {
  const flags = INLINE_EVAL_FLAGS.get(bin);
  if (!flags) return [];
  const results = [];
  for (let i = 0; i < args.length; i += 1) {
    const t = String(args[i] || '');
    const eq = t.indexOf('=');
    const body =
      flags.has(t) && i + 1 < args.length
        ? String(args[++i] || '')
        : eq > 0 && flags.has(t.slice(0, eq))
          ? t.slice(eq + 1)
          : '';
    if (!body) continue;
    const hasIo =
      /\b(?:readFile(?:Sync)?|createReadStream|openSync|promises\.readFile|load_dotenv|dotenv|os\.environ|process\.env|exec(?:Sync|File)?|spawn(?:Sync)?|subprocess|os\.system|File\.read|IO\.read|Get-Content)\b|\b(?:fs\.|(?:open|Path|fetch)\s*\()/i.test(
        body
      );
    let norm = body;
    for (let p = 0; p < 4; p += 1) {
      const n = norm.replace(
        /(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*\+\s*(['"`])((?:\\.|(?!\3)[^\\])*)\3/g,
        (_, _q1, l, _q2, r) => JSON.stringify(`${l}${r}`)
      );
      if (n === norm) break;
      norm = n;
    }
    const litRe = /'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|`((?:\\.|[^`\\])*)`/g;
    let m;
    while ((m = litRe.exec(norm)) !== null) {
      const v = (m[1] ?? m[2] ?? m[3] ?? '').trim();
      if (v) {
        results.push({ val: v, hasIo });
        for (const part of v.split(/\s+/)) {
          const c = part.replace(/^[,;()<>]+|[,;()<>]+$/g, '').trim();
          if (c && c !== v) results.push({ val: c, hasIo });
        }
      }
    }
  }
  return results;
}

function collectDet02CmdCandidates(cmd, bin) {
  const outputOnly =
    (bin === 'echo' || bin === 'printf' || bin === 'write-output' || bin === 'write-host') && !cmd._hasXargsExfil;
  const benignGit =
    bin === 'git' && ['status', 'diff', 'log', 'branch'].includes(String(cmd.args[0] || '').toLowerCase());
  const cands = (cmd.redirects || [])
    .filter((r) => r.target)
    .map((r) => ({ raw: r.target, alt: r.target, role: r.kind === 'output' ? 'out' : 'stdin', posIdx: -1 }));
  const posArgs = [];
  if (outputOnly || benignGit) return { cands, posArgs };

  let skipNext = false;
  const isCommit = bin === 'git' && String(cmd.args[0] || '').toLowerCase() === 'commit';
  const filterRe = isCommit
    ? /^(?:--grep|--test-name-pattern|--filter|--match|-k|-m|--message)$/i
    : /^(?:--grep|--test-name-pattern|--filter|--match|-k)$/i;
  for (let i = 0; i < cmd.args.length; i += 1) {
    const tok = String(cmd.args[i] || '').trim();
    const alt = String(cmd.altArgs?.[i] ?? tok);
    if (!tok) continue;
    if (!SECRET_READ_EXFIL_BINS.has(bin) && skipNext) {
      skipNext = false;
      continue;
    }
    if (!SECRET_READ_EXFIL_BINS.has(bin) && filterRe.test(tok)) {
      skipNext = true;
      continue;
    }
    if (!SECRET_READ_EXFIL_BINS.has(bin) && /^(?:--grep|--test-name-pattern|--filter|--match|--message)=/i.test(tok))
      continue;

    if (tok.includes('=')) {
      const val = tok.slice(tok.indexOf('=') + 1).trim();
      const altVal = alt.includes('=') ? alt.slice(alt.indexOf('=') + 1).trim() : val;
      if (val)
        cands.push({
          raw: val.replace(/^@/, ''),
          alt: altVal.replace(/^@/, ''),
          role: tok.startsWith('of=') ? 'out' : val.startsWith('@') || /^if=/i.test(tok) ? 'stdin' : 'flag',
          posIdx: -1
        });
    } else if (tok.startsWith('@') && tok.length > 1) {
      cands.push({ raw: tok.slice(1), alt: alt.replace(/^@/, ''), role: 'stdin', posIdx: -1 });
    } else if (!tok.startsWith('-')) {
      const posIdx = posArgs.length;
      posArgs.push(tok);
      cands.push({ raw: tok, alt, role: 'arg', posIdx });
    }
  }
  return { cands, posArgs };
}

const DET02_CP_MV_BINS = new Set(['cp', 'mv', 'install', 'copy-item', 'move-item', 'cpi', 'mi']);

function evaluateDet02ShellCommands(command, toolName, gatedAsk, secretAllow, mk, initialBest, walkedCommands = null) {
  let best = initialBest;
  const cmds = Array.isArray(walkedCommands)
    ? walkedCommands
    : Array.from(walkCommands(command, { toolName, maxDepth: 4 }));
  const hasXargsExfil = cmds.some((c) => c.via === 'xargs' && SECRET_READ_EXFIL_BINS.has(c.bin || ''));
  const nonSecretRawCache = new Set();
  for (const cmd of cmds) {
    if (cmd.truncated && SECRET_RAW_HINT_RE.test(command)) {
      best = pickStricterVerdict(
        best,
        mk(gatedAsk, 'truncated-command', 'Truncated command referencing potential secret')
      );
      continue;
    }
    const bin = cmd.bin || '';
    if (!bin && (!cmd.redirects || cmd.redirects.length === 0)) continue;

    for (const inline of extractInlineCandidates(bin, cmd.args)) {
      const norm = inline.val.replace(/\\/g, '/');
      if (norm && !nonSecretRawCache.has(norm) && isConfidentialSecretPath(norm, secretAllow)) {
        best = pickStricterVerdict(
          best,
          mk(
            inline.hasIo && !isNonPrivateCert(norm) ? 'deny' : gatedAsk,
            norm,
            `Inline ${bin} ${inline.hasIo ? 'script' : 'literal'} referencing`
          )
        );
      } else if (norm) {
        nonSecretRawCache.add(norm);
      }
    }

    const { cands, posArgs } = collectDet02CmdCandidates({ ...cmd, _hasXargsExfil: hasXargsExfil }, bin);
    const isCpMv = DET02_CP_MV_BINS.has(bin);
    for (const item of cands) {
      const variants = item.raw === item.alt || !item.alt ? [item.raw] : [item.raw, item.alt];
      for (const variant of variants) {
        if (!variant || nonSecretRawCache.has(variant)) continue;
        const norm = String(variant).trim().replace(/^@/, '').replace(/\\/g, '/');
        if (!norm || nonSecretRawCache.has(norm) || !isConfidentialSecretPath(norm, secretAllow)) {
          nonSecretRawCache.add(variant);
          if (norm) nonSecretRawCache.add(norm);
          continue;
        }
        if (item.role === 'out') best = pickStricterVerdict(best, mk(gatedAsk, norm, 'Output redirection to'));
        else if (isNonPrivateCert(norm))
          best = pickStricterVerdict(best, mk(gatedAsk, norm, 'Certificate operation referencing'));
        else if (
          isPrivateCert(norm) &&
          !(isCpMv && item.role === 'arg' && posArgs.length >= 2 && item.posIdx === posArgs.length - 1)
        )
          best = pickStricterVerdict(best, mk('deny', norm));
        else if (item.role === 'stdin' || SECRET_READ_EXFIL_BINS.has(bin))
          best = pickStricterVerdict(best, mk('deny', norm));
        else if (isCpMv && item.role === 'arg')
          best = pickStricterVerdict(
            best,
            posArgs.length >= 2 && item.posIdx === posArgs.length - 1
              ? mk(gatedAsk, norm, `${bin} destination targeting`)
              : mk('deny', norm)
          );
        else if (hasXargsExfil && ['echo', 'printf', 'write-output', 'write-host'].includes(bin))
          best = pickStricterVerdict(best, mk(gatedAsk, norm, 'Piped xargs input referencing'));
        else best = pickStricterVerdict(best, mk(gatedAsk, norm, `${bin || 'Command'} argument referencing`));
      }
    }
    if (best.decision === 'deny') break;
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
  const gatedAsk = rawMode === 'STRICT' || rawMode === 'AUTO' || rawMode === 'AUTO_PILOT' ? 'deny' : 'ask';
  const secretAllow = Array.isArray(params.secretAllow) ? params.secretAllow : [];
  const realpathCache = new Map();
  let best = { detectorId: 'DET-02', triggered: false, decision: 'allow', reason: null };

  const mk = (decision, normPath, hint = '') => ({
    detectorId: 'DET-02',
    triggered: true,
    decision,
    targetPath: normPath,
    reason:
      decision === 'ask'
        ? `[Burnoff DET-02 Secret & Credential Boundary] ${hint || 'Operation involving'} "${normPath}" requires confirmation.`
        : `[Burnoff DET-02 Secret & Credential Boundary] Access to sensitive credential path "${normPath}" is blocked. (.env.example / .env.sample are permitted.)`
  });

  const resolveVariants = (raw) => {
    const norm = String(raw || '')
      .trim()
      .replace(/\\/g, '/');
    if (!norm) return [];
    const out = [norm];
    if (!realpathCache.has(norm)) {
      let real = '';
      try {
        const abs = path.isAbsolute(raw) ? path.resolve(raw) : params.cwd ? path.resolve(params.cwd, raw) : null;
        if (abs && fs.existsSync(abs)) real = fs.realpathSync(abs).replace(/\\/g, '/');
      } catch (err) {
        noteSuppressed('guards:shell_guard_realpath', err);
      }
      realpathCache.set(norm, real);
    }
    const cached = realpathCache.get(norm);
    if (cached && cached !== norm) out.push(cached);
    return out;
  };

  for (const field of [params.filePath, params.path, params.pattern, params.glob]) {
    for (const norm of resolveVariants(field)) {
      if (!isConfidentialSecretPath(norm, secretAllow)) continue;
      best = pickStricterVerdict(
        best,
        mk(
          EDIT_WRITE_TOOL_REGEX.test(toolName) || isNonPrivateCert(norm) ? gatedAsk : 'deny',
          norm,
          `${toolName} targeting`
        )
      );
    }
  }

  const rawCommand = params.command ?? params.cmd;
  if (rawCommand && isShellToolName(toolName, params.extraShellTools)) {
    const command = normalizeShellCommandInput(rawCommand);
    best = evaluateDet02ShellCommands(command, toolName, gatedAsk, secretAllow, mk, best, params.walkedCommands);
  }
  return best;
}

export default {
  SHELL_TOOL_REGEX,
  EDIT_WRITE_TOOL_REGEX,
  SEARCH_READ_TOOL_REGEX,
  isShellToolName,
  hasExplicitTestModifyIntent,
  evaluateDet01GitAndShellSafety,
  evaluateDet02SecretBoundary
};
