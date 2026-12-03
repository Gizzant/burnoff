/**
 * @file src/guards/rules/det-07-stdout-flood.mjs
 * `DET-07`: Bash stdout-flood and Read-clamp bypass guard.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_PROSE_DOC_MAX_UNSLICED_BYTES,
  DEFAULT_PROSE_DOC_MAX_UNSLICED_LINES,
  NEVER_TRIM_CODE_HARD_CEILING_BYTES,
  isActiveSourceCodePath,
  isGeneratedOrMinifiedCodePath,
  isLockfilePath,
  isProseDocPath,
  isStructuredDataPath,
  matchesNeverClampExt
} from '../read-clamp.mjs';
import { SHELL_TOOL_REGEX } from '../shell-guard.mjs';
import { walkCommands } from '../shell-walker.mjs';
import { noteSuppressed } from '../../storage/diagnostics.mjs';
import {
  GUARD_DETECTOR_DEFAULTS,
  isVerificationShellCommand,
  pick3,
  resolveGuardDecision
} from './edit-guard-utils.mjs';

export { isVerificationShellCommand };

const BOUNDING_PIPE_BINS = new Set([
  'head',
  'tail',
  'wc',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'jq',
  'awk',
  'sed',
  'cut',
  'sort',
  'uniq',
  'less',
  'more',
  'select-object',
  'measure-object',
  'select-string',
  'out-null',
  'out-file',
  'format-table'
]);

const BOUNDING_PIPE_RE =
  /\|\s*(?:head|tail|wc|grep|egrep|fgrep|rg|jq|awk|sed|cut|sort|uniq|less|more|Select-Object|Measure-Object|Select-String|Out-Null|Out-File|Format-Table)\b/i;

function tokenizeSimpleArgs(segment = '') {
  const tokens = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;
  const text = String(segment || '');

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      hasToken = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      hasToken = true;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (hasToken || current.length > 0) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (hasToken || current.length > 0) tokens.push(current);
  return tokens;
}

function hasBoundingPipeOrRedirect(segment = '') {
  if (BOUNDING_PIPE_RE.test(segment)) return true;
  if (/<</.test(segment)) return true;
  // Strip fd-duplication / stderr redirection before looking for stdout file redirects (`>` / `>>`).
  const scrubbed = segment.replace(/\b[12]?>&[12]\b/g, ' ').replace(/\b2>>?\s*\S+/g, ' ');
  return /(?:^|\s|[^\d])>>?\s*\S+/.test(scrubbed);
}

function collectReadBypassCandidates(matchStr) {
  const tokens = tokenizeSimpleArgs(matchStr);
  const candidates = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok || tok === '|') break;
    if (tok.startsWith('-')) {
      if (/^-(?:n|Encoding|Path|LiteralPath)$/i.test(tok) && tokens[i + 1]) {
        if (/^-(?:Path|LiteralPath)$/i.test(tok)) candidates.push(tokens[i + 1]);
        i += 1;
      }
      continue;
    }
    candidates.push(tok);
  }
  return candidates;
}

function countFileLinesIfSmall(absPath, size, maxBytes) {
  if (size > maxBytes || size > 1_048_576) return { unreadable: false, lineCount: null };
  try {
    const buf = fs.readFileSync(absPath);
    let nl = 0;
    for (let i = 0; i < buf.length; i += 1) {
      if (buf[i] === 10) nl += 1;
    }
    return { unreadable: false, lineCount: buf.length === 0 ? 0 : nl + 1 };
  } catch (err) {
    noteSuppressed('guards:det07_read_bypass_readfile', err);
    return { unreadable: true, lineCount: null };
  }
}

function evaluateReadBypassFile(arg, baseDir, segment, opts) {
  if (/[*?[\]{}]/.test(arg)) return null;
  const absPath = path.isAbsolute(arg) ? path.resolve(arg) : path.resolve(baseDir, arg);
  let stat;
  try {
    if (!fs.existsSync(absPath)) return null;
    stat = fs.statSync(absPath);
  } catch (err) {
    noteSuppressed('guards:det07_read_bypass_stat', err);
    return null;
  }
  if (!stat.isFile()) return null;

  const isArtifactOrLockfile = isLockfilePath(absPath) || isGeneratedOrMinifiedCodePath(absPath);
  const offCliffCode =
    !isArtifactOrLockfile &&
    opts.neverClampCodeOffCliff !== false &&
    isActiveSourceCodePath(absPath) &&
    stat.size <= NEVER_TRIM_CODE_HARD_CEILING_BYTES;
  const exemptStructured =
    !isArtifactOrLockfile &&
    ((isStructuredDataPath(absPath) && stat.size <= NEVER_TRIM_CODE_HARD_CEILING_BYTES) ||
      matchesNeverClampExt(absPath, opts.neverClampExt));
  if (offCliffCode || exemptStructured) return null;

  const isProseDoc = !isArtifactOrLockfile && isProseDocPath(absPath);
  const effectiveMaxBytes = isProseDoc ? Math.max(opts.maxBytes, DEFAULT_PROSE_DOC_MAX_UNSLICED_BYTES) : opts.maxBytes;
  const effectiveMaxLines = isProseDoc ? Math.max(opts.maxLines, DEFAULT_PROSE_DOC_MAX_UNSLICED_LINES) : opts.maxLines;

  const { unreadable, lineCount } = countFileLinesIfSmall(absPath, stat.size, effectiveMaxBytes);
  if (unreadable) return null;

  if (stat.size <= effectiveMaxBytes && (lineCount === null || lineCount <= effectiveMaxLines)) return null;

  const kb = (stat.size / 1024).toFixed(1);
  const estTok = Math.max(1, Math.round(stat.size / 4));
  const tip = isLockfilePath(absPath)
    ? 'Use `npm ls <pkg>`, `cargo tree -i <crate>`, or read package.json/Cargo.toml instead.'
    : isGeneratedOrMinifiedCodePath(absPath)
      ? 'Read the original src/ files or source maps instead of generated/minified bundles.'
      : 'Use bounded Read (offset/limit) or pipe to "| head -n 100".';
  return {
    subType: isArtifactOrLockfile ? 'ARTIFACT_READ_BYPASS' : 'READ_CLAMP_BYPASS',
    filePath: absPath,
    reason:
      `[Burnoff DET-07 Stdout Flood / Read-Clamp Bypass] "${segment.slice(0, 120)}" would dump ` +
      `${path.basename(absPath)} (${kb} KB, ~${estTok.toLocaleString('en-US')} est. tok) to stdout, bypassing DET-06. ${tip}`
  };
}

function inspectReadBypassSegment(segment, opts) {
  if (hasBoundingPipeOrRedirect(segment)) return null;
  const match = segment.match(/^(?:cat|nl|more|type|get-content|gc)\s+([\s\S]+)$/i);
  if (!match) return null;

  if (/^(?:get-content|gc)\b/i.test(segment) && /(?:^|\s)-(?:TotalCount|Head|First|Tail)\b/i.test(segment)) {
    return null;
  }

  const baseDir = opts.cwd ? path.resolve(String(opts.cwd)) : process.cwd();
  for (const arg of collectReadBypassCandidates(match[1])) {
    const hit = evaluateReadBypassFile(arg, baseDir, segment, opts);
    if (hit) return hit;
  }
  return null;
}

function inspectUnboundedGitLog(segment) {
  const logMatch = segment.match(/^(?:git\s+(?:-[Cc]\s+\S+\s+)*log)(?:\s+([\s\S]*))?$/i);
  if (!logMatch) return null;
  const rest = String(logMatch[1] || '');
  const isBounded =
    /(?:^|\s)(?:-n\s*\d+|-\d+\b|--max-count(?:=|\s+)\d+|--since\b|--after\b|--until\b|-S\b|-G\b|--grep\b|--walk-reflogs\b|--shortlog\b)/i.test(
      rest
    ) || /\S+\.\.\S+/.test(rest);
  if (isBounded) return null;
  return {
    subType: 'UNBOUNDED_GIT_OUTPUT',
    defaultAdvisory: /(?:^|\s)--oneline\b/i.test(rest),
    reason:
      `[Burnoff DET-07 Stdout Flood Guard] Unbounded "git log" can dump full commit history to context. ` +
      `Add "-n 20 --oneline" or pipe to "| head -n 50".`
  };
}

function inspectUnboundedGitDiff(segment, cwd) {
  const diffMatch = segment.match(/^(?:git\s+(?:-[Cc]\s+\S+\s+)*diff)(?:\s+([\s\S]*))?$/i);
  if (!diffMatch) return null;
  const rest = String(diffMatch[1] || '');
  const hasStatOrSummary =
    /(?:^|\s)--(?:stat|numstat|shortstat|name-only|name-status|check|quiet|exit-code|summary|dirstat)\b/i.test(rest) ||
    /(?:^|\s)--\s+\S+/.test(rest);
  if (hasStatOrSummary) return null;

  const baseDir = cwd ? path.resolve(String(cwd)) : process.cwd();
  const hasExplicitFileScope = tokenizeSimpleArgs(rest).some((tok) => {
    if (!tok || tok.startsWith('-')) return false;
    if (/^(?:HEAD(?:~\d+|\^\d*)?|main|master|develop|@{[^}]+})$/i.test(tok)) return false;
    if (/\.\./.test(tok)) return false;
    if (cwd) {
      try {
        if (fs.existsSync(path.resolve(baseDir, tok))) return true;
      } catch (err) {
        noteSuppressed('guards:det07_git_diff_path_probe', err);
      }
    }
    if (/^(?:origin|upstream|refs)\//i.test(tok)) return false;
    return tok.includes('/') || /\.[a-zA-Z0-9]{1,10}$/.test(tok);
  });
  if (hasExplicitFileScope) return null;
  return {
    subType: 'UNBOUNDED_GIT_OUTPUT',
    defaultAdvisory: true,
    reason:
      `[Burnoff DET-07 Stdout Flood Guard] Unbounded "git diff" can dump large patch hunks across the repository. ` +
      `Use "git diff --stat" first or scope to a single file path.`
  };
}

function inspectUnboundedGitSegment(segment, cwd) {
  if (hasBoundingPipeOrRedirect(segment)) return null;
  return inspectUnboundedGitLog(segment) || inspectUnboundedGitDiff(segment, cwd);
}

function inspectUnboundedContainerLogSegment(segment) {
  if (hasBoundingPipeOrRedirect(segment)) return null;
  if (!/^(?:docker(?:\s+compose)?|docker-compose|kubectl)\s+logs\b/i.test(segment)) {
    return null;
  }
  const isBounded =
    /(?:^|\s)(?:--tail(?:=|\s+)\S+|-n\s*\d+|--since(?:=|\s+)\S+|--since-time(?:=|\s+)\S+|--limit-bytes(?:=|\s+)\S+)/i.test(
      segment
    );
  if (isBounded) return null;

  return {
    subType: 'UNBOUNDED_CONTAINER_LOGS',
    reason:
      `[Burnoff DET-07 Stdout Flood Guard] Unbounded container/pod logs can flood context with thousands of lines. ` +
      `Add "--tail=100" (or "--tail 100") or pipe through "| tail -n 100".`
  };
}

function inspectUnboundedFindAndListSegment(segment) {
  if (/^find\s+\/(?:\s|$)/i.test(segment) && !/(?:^|\s)-maxdepth\b/i.test(segment)) {
    return {
      subType: 'UNBOUNDED_RECURSIVE_SEARCH',
      reason:
        `[Burnoff DET-07 Stdout Flood Guard] Root filesystem "find /" without -maxdepth can scan huge directory trees. ` +
        `Scope to a workspace subdirectory, add "-maxdepth 3", or use the Glob tool.`
    };
  }
  if (/^find\s+\.(?:\s|$)/i.test(segment) && !/(?:^|\s)-(?:maxdepth|name|iname|path|prune)\b/i.test(segment)) {
    return {
      subType: 'UNBOUNDED_RECURSIVE_SEARCH',
      reason:
        `[Burnoff DET-07 Stdout Flood Guard] Unbounded recursive "find" can enumerate node_modules or entire filesystems. ` +
        `Add "-maxdepth 3" / "-name <pattern>" or use the Glob tool.`
    };
  }
  if (/^ls\b/i.test(segment) && /(?:^|\s)(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive)\b/.test(segment)) {
    return {
      subType: 'UNBOUNDED_RECURSIVE_SEARCH',
      reason:
        `[Burnoff DET-07 Stdout Flood Guard] Recursive "ls -R" can enumerate entire directory trees and flood context. ` +
        `Use a targeted Glob pattern or pipe to "| head -n 100".`
    };
  }
  if (/^tree(?:\s|$)/i.test(segment) && !/(?:^|\s)(?:-L\s*\d+|--level(?:=|\s+)\d+)/.test(segment)) {
    return {
      subType: 'UNBOUNDED_RECURSIVE_SEARCH',
      reason:
        `[Burnoff DET-07 Stdout Flood Guard] Unbounded "tree" without "-L <depth>" can flood context. ` +
        `Pass "-L 2 -I node_modules" or use Glob.`
    };
  }
  return null;
}

function inspectUnboundedSearchSegment(segment) {
  if (hasBoundingPipeOrRedirect(segment)) return null;
  const findOrListHit = inspectUnboundedFindAndListSegment(segment);
  if (findOrListHit) return findOrListHit;

  const grepMatch = segment.match(/^grep\s+([\s\S]+)$/i);
  if (!grepMatch) return null;
  const rest = grepMatch[1];
  const hasRecursive = /(?:^|\s)-(?:[a-zA-Z]*[rR][a-zA-Z]*)\b|(?:^|\s)--recursive\b/.test(rest);
  if (!hasRecursive || /--exclude-dir(?:=|\s)|\s--include(?:=|\s)/i.test(rest)) return null;

  const tokens = tokenizeSimpleArgs(rest);
  const positional = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.startsWith('-')) {
      if (/^-[efmABCD]$|^--(?:regexp|file|exclude|include|exclude-dir)$/i.test(tok)) i += 1;
      continue;
    }
    positional.push(tok);
  }
  const hasExplicitPatternFlag = /(?:^|\s)(?:-e|-f|--regexp|--file)\b/.test(rest);
  const pathArgs = hasExplicitPatternFlag ? positional : positional.slice(1);
  const targetsUnscopedRoot =
    pathArgs.length === 0 || pathArgs.some((p) => p === '.' || p === './' || p === '/' || p === '.\\');
  if (!targetsUnscopedRoot) return null;
  return {
    subType: 'UNBOUNDED_RECURSIVE_SEARCH',
    reason:
      `[Burnoff DET-07 Stdout Flood Guard] Unbounded recursive "grep" at "." or "/" can scan node_modules and .git. ` +
      `Scope to a subdirectory, add "--exclude-dir=node_modules --exclude-dir=.git", or use the Grep tool.`
  };
}

function findCommandOutputViolation(command, toolName, params, maxBytes, maxLines) {
  const cmds = Array.isArray(params.walkedCommands) ? params.walkedCommands : walkCommands(command, { toolName });
  for (const inv of cmds) {
    if (inv.pipedTo && BOUNDING_PIPE_BINS.has(String(inv.pipedTo).toLowerCase())) continue;
    if ((inv.redirects || []).some((r) => /^(?:>>?|1>>?|&>>?)$/.test(String(r?.op || '')))) continue;
    if (/<</.test(String(inv.rawSegment || ''))) continue;
    const segment = inv.bin
      ? [inv.rawBin || inv.bin, ...(inv.rawArgs || [])].join(' ').trim()
      : String(inv.rawSegment || '').trim();
    if (!segment) continue;

    const hit =
      inspectReadBypassSegment(segment, {
        cwd: params.cwd,
        maxBytes,
        maxLines,
        neverClampExt: params.neverClampExt,
        neverClampCodeOffCliff: params.neverClampCodeOffCliff
      }) ||
      inspectUnboundedGitSegment(segment, params.cwd) ||
      inspectUnboundedContainerLogSegment(segment) ||
      inspectUnboundedSearchSegment(segment);
    if (hit) return hit;
  }
  return null;
}

/**
 * DET-07: Bash Stdout-Flood & Read-Clamp Bypass Guard.
 */
export function evaluateDet07CommandOutputGuard(params = {}) {
  const toolName = String(params.toolName || '');
  const command = String(params.command || '').trim();
  const basePass = {
    detectorId: 'DET-07',
    triggered: false,
    decision: 'allow',
    subType: null,
    reason: null,
    additionalContext: null
  };

  if (!command || !SHELL_TOOL_REGEX.test(toolName)) return basePass;

  const guardMode = params.mode ?? params.flightMode ?? 'guard';
  const resolvedDecision = resolveGuardDecision(params.action ?? GUARD_DETECTOR_DEFAULTS.det07Action, guardMode);
  if (resolvedDecision === 'allow') return basePass;

  const maxBytes = Math.max(1024, Number(params.maxBytes ?? GUARD_DETECTOR_DEFAULTS.det07ReadBypassMaxBytes));
  const maxLines = Math.max(20, Number(params.maxLines ?? GUARD_DETECTOR_DEFAULTS.det07ReadBypassMaxLines));
  const hit = findCommandOutputViolation(command, toolName, params, maxBytes, maxLines);
  if (!hit) return basePass;

  const normGuardMode = String(guardMode || 'guard')
    .trim()
    .toUpperCase();
  const isStrictMode = normGuardMode === 'STRICT' || normGuardMode === 'AUTO' || normGuardMode === 'AUTO_PILOT';
  const finalDecision =
    resolvedDecision === 'advisory' || (hit.defaultAdvisory && params.action === undefined && !isStrictMode)
      ? 'allow'
      : resolvedDecision;
  return {
    detectorId: 'DET-07',
    triggered: true,
    decision: finalDecision,
    subType: hit.subType,
    filePath: hit.filePath || null,
    reason: hit.reason,
    additionalContext: finalDecision === 'allow' ? hit.reason : null
  };
}

/** @type {import('../../types.mjs').Rule} */
export const det07StdoutFlood = {
  id: 'DET-07',
  hook: 'PreToolUse',
  stage: 'loop_and_edit',
  tools: SHELL_TOOL_REGEX,
  domain: 'read_clamp',
  category: 'stdout_bypass',
  severity: 'medium',
  defaultAction: 'ask',
  summary: 'Shell stdout-flood and cat/type read-clamp bypass guard',

  evaluate(ctx) {
    const { options, toolName, baseCwd, policy, guardsCfg, command, guardMode, flightMode } = ctx;
    if (guardsCfg.det07Enabled === false || !command) return null;

    const readClamp = policy.readClamp || {};
    const verdict = evaluateDet07CommandOutputGuard({
      toolName,
      command,
      walkedCommands: ctx.getWalkedCommands?.(),
      cwd: baseCwd,
      mode: guardMode,
      flightMode,
      action: pick3(options.det07Action, guardsCfg.det07Action, undefined, GUARD_DETECTOR_DEFAULTS.det07Action),
      maxBytes: pick3(
        options.det07ReadBypassMaxBytes,
        guardsCfg.det07ReadBypassMaxBytes,
        readClamp.maxBytes,
        GUARD_DETECTOR_DEFAULTS.det07ReadBypassMaxBytes
      ),
      maxLines: pick3(
        options.det07ReadBypassMaxLines,
        guardsCfg.det07ReadBypassMaxLines,
        readClamp.maxLines,
        GUARD_DETECTOR_DEFAULTS.det07ReadBypassMaxLines
      ),
      neverClampExt: readClamp.neverClampExt || [],
      neverClampCodeOffCliff: readClamp.neverClampCodeOffCliff !== false
    });
    if (!verdict?.triggered) return null;

    return {
      verdict,
      snoozeTarget: command,
      recordLedgerOnAsk: true,
      recordLedgerOnDeny: true,
      ledgerCategory: 'STDOUT_FLOOD_GUARDED',
      ring0Violation: false
    };
  }
};
