/**
 * @file src/guards/phase5-detectors.mjs
 * Phase 5 runtime guard detectors (`DET-07`, `DET-08`, `DET-09`):
 * - `DET-07`: Bash stdout-flood & Read-clamp bypass guard
 * - `DET-08`: Edit-time test-weakening & empty-catch integrity guard
 * - `DET-09`: Same-file rapid edit-thrash breaker (resets on verification runs)
 * Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  NEVER_TRIM_CODE_HARD_CEILING_BYTES,
  isActiveSourceCodePath,
  isStructuredDataPath,
  matchesNeverClampExt
} from './read-clamp.mjs';
import { SHELL_TOOL_REGEX } from './shell-guard.mjs';

export const PHASE5_DEFAULTS = Object.freeze({
  det07Enabled: true,
  det07Action: 'ask',
  det07ReadBypassMaxBytes: 16_384,
  det07ReadBypassMaxLines: 250,
  det08Enabled: true,
  det08Action: 'ask',
  det08CheckTestSkip: true,
  det08CheckEmptyCatch: true,
  det09Enabled: true,
  det09Action: 'ask',
  det09MaxEditsPerFile: 5,
  det09WindowSec: 300
});

const EDIT_WRITE_TOOL_RE =
  /^(?:Edit|Write|MultiEdit|NotebookEdit|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content)$/i;

const ACTIVE_CODE_EXT_RE =
  /\.(?:mjs|cjs|js|jsx|ts|tsx|py|go|rs|java|kt|kts|cs|cpp|cc|c|rb|php|swift|scala|vue|svelte)$/i;

const TEST_FILE_PATH_RE =
  /(?:^|\/)(?:tests?|__tests__|spec)(?:\/|$)|\.(?:test|spec)\.[^./]+$|(?:^|\/)test_[^/]+\.py$/i;

const VERIFICATION_SHELL_RE =
  /\b(?:npm\s+(?:test|run\s+(?:test|build|lint|check|typecheck)\b)|npx\s+(?:vitest|jest|mocha|tsc|eslint|prettier|playwright|cypress|burnoff\s+(?:doctor|audit))\b|pnpm\s+(?:test|build|lint)|yarn\s+(?:test|build|lint)|node\s+--test\b|pytest\b|python(?:3)?\s+-m\s+(?:pytest|unittest)\b|cargo\s+(?:test|check|build|clippy)\b|go\s+(?:test|vet|build)\b|dotnet\s+(?:test|build)\b|mvn\s+test\b|gradle\s+test\b|tsc\b|eslint\b|ruff\b|mypy\b|git\s+(?:stash|commit|status|diff)\b)/i;

const BOUNDING_PIPE_RE =
  /\|\s*(?:head|tail|wc|grep|egrep|fgrep|rg|jq|awk|sed|cut|sort|uniq|less|more|Select-Object|Measure-Object|Select-String|Out-Null|Out-File|Format-Table)\b/i;

const EXEMPT_MCP_CONFIG_RE = /^(?:\.mcp\.json|mcp_config\.json)$/i;

/**
 * Resolves the enforcement decision (`allow` | `advisory` | `ask` | `deny`) for Phase 5 detectors.
 */
export function resolvePhase5Decision(configuredAction = 'ask', guardMode = 'guard') {
  const mode = String(guardMode || 'guard').trim().toLowerCase();
  const action = String(configuredAction || 'ask').trim().toLowerCase();

  if (mode === 'off' || mode === 'disabled') {
    return 'allow';
  }
  if (mode === 'advisory' || mode === 'warn') {
    return 'advisory';
  }
  if (mode === 'strict' || mode === 'auto' || mode === 'auto_pilot') {
    return action === 'advisory' ? 'advisory' : 'deny';
  }
  if (action === 'deny') return 'deny';
  if (action === 'advisory' || action === 'allow') return 'advisory';
  return 'ask';
}

/**
 * Returns true if the shell command represents a verification/test/build/lint/checkpoint step
 * whose successful execution clears `DET-09` same-file edit thrash history.
 */
export function isVerificationShellCommand(command = '') {
  return VERIFICATION_SHELL_RE.test(String(command || ''));
}

/**
 * Normalizes a target file path to a consistent POSIX key for `DET-09` edit-thrash tracking.
 */
export function normalizeEditThrashPath(filePath = '', cwd = '') {
  const raw = String(filePath || '').trim();
  if (!raw) return '';
  const resolved = cwd
    ? (path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(String(cwd), raw))
    : path.resolve(raw);
  return resolved.replace(/\\/g, '/').toLowerCase();
}

function isExemptMcpConfigFile(filePath = '') {
  const base = path.basename(String(filePath || '').trim());
  return EXEMPT_MCP_CONFIG_RE.test(base);
}

function splitCommandSegments(command = '') {
  const segments = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  const text = String(command || '');

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1] || '';

    if (ch === '\\' && !inSingle && i + 1 < text.length) {
      current += ch + next;
      i += 1;
      continue;
    }
    if (ch === '\'' && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }

    if (!inSingle && !inDouble) {
      if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
        if (current.trim()) segments.push(current.trim());
        current = '';
        i += 1;
        continue;
      }
      if (ch === ';' || ch === '\n') {
        if (current.trim()) segments.push(current.trim());
        current = '';
        continue;
      }
    }

    current += ch;
  }

  if (current.trim()) segments.push(current.trim());
  return segments;
}

function tokenizeSimpleArgs(segment = '') {
  const tokens = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;
  const text = String(segment || '');

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\'' && !inDouble) {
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

  if (hasToken || current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function hasBoundingPipeOrRedirect(segment = '') {
  if (BOUNDING_PIPE_RE.test(segment)) return true;
  if (/<</.test(segment)) return true;

  // Strip fd-duplication / stderr redirection before looking for stdout file redirects (`>` / `>>`).
  const scrubbed = segment
    .replace(/\b[12]?>&[12]\b/g, ' ')
    .replace(/\b2>>?\s*\S+/g, ' ');
  return /(?:^|\s|[^\d])>>?\s*\S+/.test(scrubbed);
}

function inspectReadBypassSegment(segment, { cwd, maxBytes, maxLines, neverClampExt, neverClampCodeOffCliff }) {
  if (hasBoundingPipeOrRedirect(segment)) return null;
  const match = segment.match(/^(?:cat|nl|more|type|get-content|gc)\s+([\s\S]+)$/i);
  if (!match) return null;

  if (/^(?:get-content|gc)\b/i.test(segment) && /(?:^|\s)-(?:TotalCount|Head|First|Tail)\b/i.test(segment)) {
    return null;
  }

  const tokens = tokenizeSimpleArgs(match[1]);
  const candidateArgs = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok || tok === '|') break;
    if (tok.startsWith('-')) {
      if (/^-(?:n|Encoding|Path|LiteralPath)$/i.test(tok) && tokens[i + 1]) {
        if (/^-(?:Path|LiteralPath)$/i.test(tok)) {
          candidateArgs.push(tokens[i + 1]);
        }
        i += 1;
      }
      continue;
    }
    candidateArgs.push(tok);
  }

  const baseDir = cwd ? path.resolve(String(cwd)) : process.cwd();
  for (const arg of candidateArgs) {
    if (/[*?[\]{}]/.test(arg)) continue;
    const absPath = path.isAbsolute(arg) ? path.resolve(arg) : path.resolve(baseDir, arg);
    let stat;
    try {
      if (!fs.existsSync(absPath)) continue;
      stat = fs.statSync(absPath);
    } catch {
      continue; // ignore: unreadable or transient path skipped by DET-07
    }
    if (!stat.isFile()) continue;

    if (neverClampCodeOffCliff !== false && isActiveSourceCodePath(absPath) && stat.size <= NEVER_TRIM_CODE_HARD_CEILING_BYTES) {
      continue;
    }
    if (
      (isStructuredDataPath(absPath) && stat.size <= NEVER_TRIM_CODE_HARD_CEILING_BYTES) ||
      matchesNeverClampExt(absPath, neverClampExt)
    ) {
      continue;
    }

    let lineCount = null;
    if (stat.size <= maxBytes && stat.size <= 1_048_576) {
      try {
        const buf = fs.readFileSync(absPath);
        let nl = 0;
        for (let i = 0; i < buf.length; i += 1) {
          if (buf[i] === 10) nl += 1;
        }
        lineCount = buf.length === 0 ? 0 : nl + 1;
      } catch {
        continue; // ignore: unreadable file content skipped by DET-07
      }
    }

    if (stat.size > maxBytes || (lineCount !== null && lineCount > maxLines)) {
      const kb = (stat.size / 1024).toFixed(1);
      const estTok = Math.max(1, Math.round(stat.size / 4));
      return {
        subType: 'READ_CLAMP_BYPASS',
        filePath: absPath,
        reason:
          `[Burnoff DET-07 Stdout Flood / Read-Clamp Bypass] "${segment.slice(0, 120)}" would dump ` +
          `${path.basename(absPath)} (${kb} KB, ~${estTok.toLocaleString('en-US')} est. tok) to stdout, bypassing DET-06. ` +
          `Use bounded Read (offset/limit) or pipe to "| head -n 100".`
      };
    }
  }

  return null;
}

function inspectUnboundedGitSegment(segment, cwd) {
  if (hasBoundingPipeOrRedirect(segment)) return null;

  const logMatch = segment.match(/^(?:git\s+(?:-[Cc]\s+\S+\s+)*log)(?:\s+([\s\S]*))?$/i);
  if (logMatch) {
    const rest = String(logMatch[1] || '');
    const isBounded =
      /(?:^|\s)(?:-n\s*\d+|-\d+\b|--max-count(?:=|\s+)\d+|--since\b|--after\b|--until\b|-S\b|-G\b|--grep\b|--walk-reflogs\b|--shortlog\b)/i.test(rest) ||
      /\S+\.\.\S+/.test(rest);
    if (!isBounded) {
      return {
        subType: 'UNBOUNDED_GIT_OUTPUT',
        reason:
          `[Burnoff DET-07 Stdout Flood Guard] Unbounded "git log" can dump full commit history to context. ` +
          `Add "-n 20 --oneline" or pipe to "| head -n 50".`
      };
    }
    return null;
  }

  const diffMatch = segment.match(/^(?:git\s+(?:-[Cc]\s+\S+\s+)*diff)(?:\s+([\s\S]*))?$/i);
  if (diffMatch) {
    const rest = String(diffMatch[1] || '');
    const hasStatOrSummary =
      /(?:^|\s)--(?:stat|numstat|shortstat|name-only|name-status|check|quiet|exit-code|summary|dirstat)\b/i.test(rest) ||
      /(?:^|\s)--\s+\S+/.test(rest);
    if (hasStatOrSummary) return null;

    const tokens = tokenizeSimpleArgs(rest);
    const baseDir = cwd ? path.resolve(String(cwd)) : process.cwd();
    const hasExplicitFileScope = tokens.some((tok) => {
      if (!tok || tok.startsWith('-')) return false;
      if (/^(?:HEAD(?:~\d+|\^\d*)?|main|master|develop|@{[^}]+})$/i.test(tok)) return false;
      if (/\.\./.test(tok)) return false;
      if (cwd) {
        try {
          if (fs.existsSync(path.resolve(baseDir, tok))) return true;
        } catch {
          // ignore: fall back to heuristic path shape check
        }
      }
      if (/^(?:origin|upstream|refs)\//i.test(tok)) return false;
      return tok.includes('/') || /\.[a-zA-Z0-9]{1,10}$/.test(tok);
    });
    if (!hasExplicitFileScope) {
      return {
        subType: 'UNBOUNDED_GIT_OUTPUT',
        reason:
          `[Burnoff DET-07 Stdout Flood Guard] Unbounded "git diff" can dump large patch hunks across the repository. ` +
          `Use "git diff --stat" first or scope to a single file path.`
      };
    }
  }

  return null;
}

function inspectUnboundedContainerLogSegment(segment) {
  if (hasBoundingPipeOrRedirect(segment)) return null;
  if (!/^(?:docker(?:\s+compose)?|docker-compose|kubectl)\s+logs\b/i.test(segment)) {
    return null;
  }
  const isBounded = /(?:^|\s)(?:--tail(?:=|\s+)\S+|-n\s*\d+|--since(?:=|\s+)\S+|--since-time(?:=|\s+)\S+|--limit-bytes(?:=|\s+)\S+)/i.test(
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

function inspectUnboundedSearchSegment(segment) {
  if (hasBoundingPipeOrRedirect(segment)) return null;

  if (/^find\s+(?:\/|\.)(?:\s|$)/i.test(segment)) {
    const isBounded = /(?:^|\s)-(?:maxdepth|name|iname|path|prune)\b/i.test(segment);
    if (!isBounded) {
      return {
        subType: 'UNBOUNDED_RECURSIVE_SEARCH',
        reason:
          `[Burnoff DET-07 Stdout Flood Guard] Unbounded recursive "find" can enumerate node_modules or entire filesystems. ` +
          `Add "-maxdepth 3" / "-name <pattern>" or use the Glob tool.`
      };
    }
  }

  const grepMatch = segment.match(/^grep\s+([\s\S]+)$/i);
  if (grepMatch) {
    const rest = grepMatch[1];
    const hasRecursive = /(?:^|\s)-(?:[a-zA-Z]*[rR][a-zA-Z]*)\b|(?:^|\s)--recursive\b/.test(rest);
    if (!hasRecursive) return null;
    if (/--exclude-dir(?:=|\s)|\s--include(?:=|\s)/i.test(rest)) return null;

    const tokens = tokenizeSimpleArgs(rest);
    const positional = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok.startsWith('-')) {
        if (/^-[efmABCD]$|^--(?:regexp|file|exclude|include|exclude-dir)$/i.test(tok)) {
          i += 1;
        }
        continue;
      }
      positional.push(tok);
    }
    // First positional is the pattern (when -e wasn't passed), remaining positional args are paths.
    const hasExplicitPatternFlag = /(?:^|\s)(?:-e|-f|--regexp|--file)\b/.test(rest);
    const pathArgs = hasExplicitPatternFlag ? positional : positional.slice(1);
    const targetsUnscopedRoot =
      pathArgs.length === 0 || pathArgs.some((p) => p === '.' || p === './' || p === '/' || p === '.\\');
    if (targetsUnscopedRoot) {
      return {
        subType: 'UNBOUNDED_RECURSIVE_SEARCH',
        reason:
          `[Burnoff DET-07 Stdout Flood Guard] Unbounded recursive "grep" at "." or "/" can scan node_modules and .git. ` +
          `Scope to a subdirectory, add "--exclude-dir=node_modules --exclude-dir=.git", or use the Grep tool.`
      };
    }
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

  if (!command || !SHELL_TOOL_REGEX.test(toolName)) {
    return basePass;
  }

  const guardMode = params.mode ?? params.flightMode ?? 'guard';
  const resolvedDecision = resolvePhase5Decision(params.action ?? PHASE5_DEFAULTS.det07Action, guardMode);
  if (resolvedDecision === 'allow') {
    return basePass;
  }

  const maxBytes = Math.max(1024, Number(params.maxBytes ?? PHASE5_DEFAULTS.det07ReadBypassMaxBytes));
  const maxLines = Math.max(20, Number(params.maxLines ?? PHASE5_DEFAULTS.det07ReadBypassMaxLines));
  const segments = splitCommandSegments(command);

  let hit = null;
  for (const segment of segments) {
    hit =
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
    if (hit) break;
  }

  if (!hit) {
    return basePass;
  }

  const finalDecision = resolvedDecision === 'advisory' ? 'allow' : resolvedDecision;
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

function extractEditPairs(toolName, toolInput = {}, filePath = '', cwd = '') {
  if (Array.isArray(toolInput.edits)) {
    return toolInput.edits.map((e) => ({
      oldText: String(e?.old_string || ''),
      newText: String(e?.new_string || '')
    }));
  }
  if (Array.isArray(toolInput.ReplacementChunks)) {
    return toolInput.ReplacementChunks.map((c) => ({
      oldText: String(c?.TargetContent || ''),
      newText: String(c?.ReplacementContent || '')
    }));
  }
  if (
    toolInput.new_string !== undefined ||
    toolInput.Replacement !== undefined ||
    toolInput.ReplacementContent !== undefined
  ) {
    return [
      {
        oldText: String(toolInput.old_string ?? toolInput.Target ?? toolInput.TargetContent ?? ''),
        newText: String(toolInput.new_string ?? toolInput.Replacement ?? toolInput.ReplacementContent ?? '')
      }
    ];
  }
  const writeContent =
    toolInput.content ?? toolInput.Content ?? toolInput.CodeContent ?? toolInput.new_source;
  if (writeContent !== undefined) {
    let oldText = '';
    if (/^(?:Write|write_file|write_to_file)$/i.test(toolName) && filePath) {
      const baseDir = cwd ? path.resolve(String(cwd)) : process.cwd();
      const absPath = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(baseDir, filePath);
      try {
        if (fs.existsSync(absPath)) {
          const st = fs.statSync(absPath);
          if (st.isFile() && st.size <= 524_288) {
            oldText = fs.readFileSync(absPath, 'utf8');
          }
        }
      } catch {
        oldText = ''; // ignore: unreadable existing target falls back to empty oldText
      }
    }
    return [{ oldText, newText: String(writeContent) }];
  }
  return [];
}

function countTestWeakeningMarkers(text = '') {
  if (!text) return 0;
  const activeLines = String(text)
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      if (/^(?:\/\/|#|\/\*|\*)/.test(trimmed)) return false;
      if (/\b(?:burnoff-allow|ignore:)\b/i.test(trimmed)) return false;
      return true;
    })
    .join('\n');

  if (!activeLines) return 0;

  let count = 0;
  const patterns = [
    /\b(?:test|it|describe|suite|context)\.(?:skip|only|todo)\s*\(/g,
    /\b(?:xit|xdescribe|xtest|fit|fdescribe)\s*\(/g,
    /\b(?:test|it|describe)\s*\([^,\n]+,\s*\{[^}\n]*\bskip\s*:\s*true\b/g,
    /@(?:pytest\.mark|unittest)\.skip(?:If|Unless)?\b/g,
    /\bpytest\.skip\s*\(/g
  ];
  for (const re of patterns) {
    const matches = activeLines.match(re);
    if (matches) count += matches.length;
  }
  return count;
}

function countEmptyCatchBlocks(text = '', filePath = '') {
  if (!text) return 0;
  if (/\.py$/i.test(String(filePath || ''))) {
    const lines = String(text).split(/\r?\n/);
    let pyCount = 0;
    for (let i = 0; i < lines.length - 1; i += 1) {
      const line = lines[i];
      if (/#/.test(line)) continue;
      if (!/^\s*except(?:\s+[^:#\n]+)?:\s*$/.test(line)) continue;
      const nextLine = lines[i + 1];
      if (!nextLine || /#/.test(nextLine)) continue;
      if (/^(\s*)pass\s*$/.test(nextLine)) {
        const passIndent = nextLine.match(/^(\s*)/)[1].length;
        const exceptIndent = line.match(/^(\s*)/)[1].length;
        if (passIndent > exceptIndent) {
          pyCount += 1;
        }
      }
    }
    return pyCount;
  }

  const catchMatches = String(text).match(/\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g);
  return catchMatches ? catchMatches.length : 0;
}

/**
 * DET-08: Edit-Time Test-Weakening & Empty-Catch Guard.
 */
export function evaluateDet08EditIntegrityGuard(params = {}) {
  const toolName = String(params.toolName || '');
  const filePath = String(params.filePath || '').trim();
  const basePass = {
    detectorId: 'DET-08',
    triggered: false,
    decision: 'allow',
    subType: null,
    reason: null,
    additionalContext: null
  };

  if (!filePath || !EDIT_WRITE_TOOL_RE.test(toolName) || isExemptMcpConfigFile(filePath)) {
    return basePass;
  }

  const normPath = filePath.replace(/\\/g, '/');
  if (!ACTIVE_CODE_EXT_RE.test(normPath)) {
    return basePass;
  }

  const guardMode = params.mode ?? params.flightMode ?? 'guard';
  const resolvedDecision = resolvePhase5Decision(params.action ?? PHASE5_DEFAULTS.det08Action, guardMode);
  if (resolvedDecision === 'allow') {
    return basePass;
  }

  const pairs = extractEditPairs(toolName, params.toolInput || {}, filePath, params.cwd);
  if (pairs.length === 0) {
    return basePass;
  }

  const combinedOld = pairs.map((p) => p.oldText).join('\n');
  const combinedNew = pairs.map((p) => p.newText).join('\n');
  const checkTestSkip = params.checkTestSkip !== false && TEST_FILE_PATH_RE.test(normPath);
  const checkEmptyCatch = params.checkEmptyCatch !== false;

  const newSkipsAdded =
    checkTestSkip && countTestWeakeningMarkers(combinedNew) > countTestWeakeningMarkers(combinedOld);
  const newEmptyCatchAdded =
    checkEmptyCatch &&
    countEmptyCatchBlocks(combinedNew, normPath) > countEmptyCatchBlocks(combinedOld, normPath);

  if (!newSkipsAdded && !newEmptyCatchAdded) {
    return basePass;
  }

  const subType =
    newSkipsAdded && newEmptyCatchAdded
      ? 'BOTH'
      : newSkipsAdded
        ? 'TEST_WEAKENING'
        : 'EMPTY_CATCH_BLOCK';

  const findings = [];
  if (newSkipsAdded) findings.push('skipped/disabled tests (.skip/.only/xit/pytest.skip)');
  if (newEmptyCatchAdded) findings.push('empty catch / bare except-pass error swallowing');

  const commentHint = /\.py$/i.test(normPath) ? '# ignore: <reason>' : '// ignore: <reason>';
  const reason =
    `[Burnoff DET-08 Edit Integrity Guard] Detected newly introduced ${findings.join(' and ')} in "${path.basename(filePath)}". ` +
    `Keep test coverage intact and log or comment ("${commentHint}") intentional error handlers.`;
  const finalDecision = resolvedDecision === 'advisory' ? 'allow' : resolvedDecision;

  return {
    detectorId: 'DET-08',
    triggered: true,
    decision: finalDecision,
    subType,
    filePath,
    reason,
    additionalContext: finalDecision === 'allow' ? reason : null
  };
}

/**
 * DET-09: Same-File Rapid Edit-Thrash Breaker.
 */
export function evaluateDet09EditThrash(params = {}) {
  const toolName = String(params.toolName || '');
  const filePath = String(params.filePath || '').trim();
  const basePass = {
    detectorId: 'DET-09',
    triggered: false,
    decision: 'allow',
    subType: null,
    editCount: 0,
    maxEditsPerFile: Number(params.maxEditsPerFile ?? PHASE5_DEFAULTS.det09MaxEditsPerFile),
    windowSec: Number(params.windowSec ?? PHASE5_DEFAULTS.det09WindowSec),
    fileKey: '',
    reason: null,
    additionalContext: null
  };

  if (!filePath || !EDIT_WRITE_TOOL_RE.test(toolName) || isExemptMcpConfigFile(filePath)) {
    return basePass;
  }

  const guardMode = params.mode ?? params.flightMode ?? 'guard';
  const resolvedDecision = resolvePhase5Decision(params.action ?? PHASE5_DEFAULTS.det09Action, guardMode);
  if (resolvedDecision === 'allow') {
    return basePass;
  }

  const nowMs = Number.isFinite(Number(params.nowMs)) ? Number(params.nowMs) : Date.now();
  const maxEditsPerFile = Math.max(1, Number(params.maxEditsPerFile ?? PHASE5_DEFAULTS.det09MaxEditsPerFile));
  const windowSec = Math.max(10, Number(params.windowSec ?? PHASE5_DEFAULTS.det09WindowSec));
  const windowStartMs = nowMs - windowSec * 1000;

  const fileKey = normalizeEditThrashPath(filePath, params.cwd);
  const historyObj =
    params.editThrashHistory && typeof params.editThrashHistory === 'object'
      ? params.editThrashHistory
      : {};
  const priorTimestamps = Array.isArray(historyObj[fileKey]) ? historyObj[fileKey] : [];
  const activeTimestamps = priorTimestamps
    .map((ts) => Number(ts))
    .filter((ts) => Number.isFinite(ts) && ts >= windowStartMs && ts <= nowMs);
  const editCount = activeTimestamps.length + 1;

  if (editCount <= maxEditsPerFile) {
    return {
      ...basePass,
      editCount,
      maxEditsPerFile,
      windowSec,
      fileKey
    };
  }

  const reason =
    `[Burnoff DET-09 Edit-Thrash Breaker] Edit #${editCount} to "${path.basename(filePath)}" within ${windowSec}s ` +
    `(cap: ${maxEditsPerFile}) without a passing verification run. Run tests/build to verify your current state or consolidate remaining edits.`;
  const finalDecision = resolvedDecision === 'advisory' ? 'allow' : resolvedDecision;

  return {
    detectorId: 'DET-09',
    triggered: true,
    decision: finalDecision,
    subType: 'SAME_FILE_EDIT_THRASH',
    editCount,
    maxEditsPerFile,
    windowSec,
    fileKey,
    reason,
    additionalContext: finalDecision === 'allow' ? reason : null
  };
}

export default {
  PHASE5_DEFAULTS,
  resolvePhase5Decision,
  isVerificationShellCommand,
  normalizeEditThrashPath,
  evaluateDet07CommandOutputGuard,
  evaluateDet08EditIntegrityGuard,
  evaluateDet09EditThrash
};
