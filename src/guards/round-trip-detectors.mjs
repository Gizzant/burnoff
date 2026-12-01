/**
 * @file src/guards/round-trip-detectors.mjs
 * Deterministic detectors for round-trip waste patterns:
 * - `BO-CMD-01`: Repeated heavy-command re-filtering without intermediate workspace edits
 * - `BO-EXIT-01`: Masked exit codes on test/build/lint/typecheck commands
 * - `BO-POL-01`: Repeated sleep-and-check poll loops across turns
 * - `BO-TTL-05`: Single foreground sleep meeting or exceeding active prompt-cache TTL
 * Zero external dependencies.
 */

import { isVerificationShellCommand } from './phase5-detectors.mjs';
import { detectPowerShellSyntax, normalizeShellCommandInput } from './shell-walker.mjs';

export const DEFAULT_CMD_REFILTER_THRESHOLD = 3;
export const DEFAULT_SLEEP_POLL_THRESHOLD = 3;

const TRAILING_FILTER_STAGE_RE =
  /^\s*(?:grep|egrep|fgrep|rg|ag|head|tail|awk|sed|cut|sort|uniq|wc|jq|less|more|Select-String|Select-Object|Measure-Object|Out-String|Format-Table|Format-List|findstr)\b/i;

const STATIC_FILE_READ_CMD_RE =
  /^(?:cat|type|Get-Content|gc|head|tail|less|more|bat|nl)\b/i;

const EXTRA_HEAVY_CMD_RE =
  /\b(?:docker\s+logs|kubectl\s+logs|make\b|cmake\b|bazel\b|ninja\b|ms?build\b|nx\s+(?:test|build|lint)|turbo\s+(?:test|build|lint)|xcodebuild\b|flutter\s+test\b|bundle\s+exec\s+(?:rspec|rake)\b)\b/i;

const LEADING_CD_PREFIX_RE =
  /^(?:cd|pushd|Set-Location)\s+(?:"[^"]+"|'[^']+'|\S+)\s*(?:&&|;)\s*/i;

const LEADING_ENV_ASSIGN_RE =
  /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"(?:[^"\\]|\\.)*"|'(?:[^']*)'|\S*)\s+|\$env:[A-Za-z_][A-Za-z0-9_]*\s*=\s*(?:"[^"]*"|'[^']*'|\S+)\s*;\s*)/i;

const STDERR_REDIR_RE =
  /(?:^|\s)(?:2>&1|1>&2|2>\s*\/dev\/null|2>\s*\$null|2>\s*nul)\b/gi;

const TEMP_OR_LOG_REDIR_TARGET_RE =
  /^(?:\/dev\/null|nul|\$null|&[12]|(?:\/tmp\/.*|\$TMPDIR\/.*|\$TEMP\/.*|\$env:TEMP.*|%TEMP%.*|.*?\.(?:log|out|tmp)))$/i;

/**
 * Splits a shell pipeline on unquoted single `|` (or `|&`), ignoring `||`,
 * quoted pipes (`"a|b"`, `'a|b'`), and pipes nested inside `$(...)` or backticks.
 */
export function splitPipelineStagesQuoteAware(command = '') {
  const text = String(command || '');
  if (!text.trim()) return [];

  const stages = [];
  let current = '';
  const stack = [{ type: 'root', inSingle: false, inDouble: false, inBacktick: false }];

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1] || '';
    const top = stack[stack.length - 1];

    if (ch === '\\' && !top.inSingle && i + 1 < text.length) {
      current += ch + next;
      i += 1;
      continue;
    }

    if (top.inSingle) {
      if (ch === "'") top.inSingle = false;
      current += ch;
      continue;
    }

    if (ch === "'" && !top.inDouble && !top.inBacktick) {
      top.inSingle = true;
      current += ch;
      continue;
    }

    if (ch === '"' && !top.inBacktick) {
      top.inDouble = !top.inDouble;
      current += ch;
      continue;
    }

    if (ch === '`') {
      top.inBacktick = !top.inBacktick;
      current += ch;
      continue;
    }

    if (ch === '$' && next === '(' && !top.inBacktick) {
      stack.push({ type: 'subshell', inSingle: false, inDouble: false, inBacktick: false });
      current += '$(';
      i += 1;
      continue;
    }

    if (ch === ')' && stack.length > 1 && !top.inDouble && !top.inBacktick) {
      stack.pop();
      current += ch;
      continue;
    }

    if (
      stack.length === 1 &&
      !top.inDouble &&
      !top.inBacktick &&
      ch === '|'
    ) {
      if (next === '|') {
        current += '||';
        i += 1;
        continue;
      }
      stages.push(current.trim());
      current = '';
      if (next === '&') {
        i += 1;
      }
      continue;
    }

    current += ch;
  }

  if (current.trim() || stages.length > 0) {
    stages.push(current.trim());
  }
  return stages.filter(Boolean);
}

/**
 * Strips trailing output-filter pipe stages, leading `cd` / env prefixes, and `2>&1`
 * redirections to produce a canonical base command key for `BO-CMD-01`.
 */
export function normalizeBaseShellCommand(command = '') {
  const raw = String(command || '').trim();
  if (!raw) {
    return {
      baseCommand: '',
      hasTrailingFilter: false,
      isHeavyVerification: false,
      isStaticFileRead: false
    };
  }

  const stages = splitPipelineStagesQuoteAware(raw);
  let trimmedCount = 0;
  while (stages.length > 1 && TRAILING_FILTER_STAGE_RE.test(stages[stages.length - 1])) {
    stages.pop();
    trimmedCount += 1;
  }

  let base = stages.join(' | ').trim();
  base = base.replace(STDERR_REDIR_RE, ' ').trim();

  let changed = true;
  while (changed) {
    changed = false;
    const afterCd = base.replace(LEADING_CD_PREFIX_RE, '');
    if (afterCd !== base) {
      base = afterCd.trim();
      changed = true;
      continue;
    }
    const afterEnv = base.replace(LEADING_ENV_ASSIGN_RE, '');
    if (afterEnv !== base) {
      base = afterEnv.trim();
      changed = true;
    }
  }

  base = base.replace(/\s+/g, ' ').trim();
  const isStaticFileRead = STATIC_FILE_READ_CMD_RE.test(base);
  const isHeavyVerification =
    !isStaticFileRead &&
    (isVerificationShellCommand(base) || EXTRA_HEAVY_CMD_RE.test(base));

  return {
    baseCommand: base,
    hasTrailingFilter: trimmedCount > 0,
    isHeavyVerification,
    isStaticFileRead
  };
}

/**
 * Returns `true` when a Bash/PowerShell command performs a workspace file edit in-place
 * (e.g., `sed -i`, `git apply`, `patch`, or `>` to a source file), while explicitly
 * ignoring temp/log/null redirections (`> build.log`, `> /dev/null`, `2>&1`).
 */
export function isBashWorkspaceEditCommand(command = '') {
  const str = String(command || '');
  if (!str.trim()) return false;

  if (
    /\bsed\s+(?:-[a-zA-Z]*i|--in-place)\b/i.test(str) ||
    /\bperl\s+(?:-[a-zA-Z]*p[a-zA-Z]*i|-[a-zA-Z]*i[a-zA-Z]*p)\b/i.test(str) ||
    /\b(?:git\s+apply|patch|Set-Content|Add-Content)\b/i.test(str)
  ) {
    return true;
  }

  // Strip quoted strings so '>' inside grep patterns or echo strings isn't misread as redirection.
  const unquoted = str
    .replace(/'[^']*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/\b[12]>&[12]\b/g, ' ');

  const redirRe = /(?:^|[^0-9&<>])>>?\s*([^\s;&|'"`]+)/g;
  let match;
  while ((match = redirRe.exec(unquoted)) !== null) {
    const target = String(match[1] || '').trim();
    if (!target) continue;
    if (TEMP_OR_LOG_REDIR_TARGET_RE.test(target)) continue;
    return true;
  }

  return false;
}

/**
 * Evaluates `BO-CMD-01`: flags repeated runs of the same heavy/verification (or previously
 * archived) command without an intervening file edit, even when trailing pipe filters vary.
 */
export function evaluateRepeatedCommandFilter({
  command = '',
  priorState = null,
  threshold = DEFAULT_CMD_REFILTER_THRESHOLD
} = {}) {
  const minRepeats = Math.max(2, Number(threshold || DEFAULT_CMD_REFILTER_THRESHOLD));
  const { baseCommand, isHeavyVerification, isStaticFileRead } = normalizeBaseShellCommand(command);
  const priorTracker =
    priorState?.cmdRerunTracker && typeof priorState.cmdRerunTracker === 'object'
      ? priorState.cmdRerunTracker
      : null;

  const archivedMap =
    priorState?.archivedCommandKeys && typeof priorState.archivedCommandKeys === 'object'
      ? priorState.archivedCommandKeys
      : null;
  const archivedTurnId = baseCommand && archivedMap ? String(archivedMap[baseCommand] || '').trim() : '';

  if (!baseCommand || isStaticFileRead || (!isHeavyVerification && !archivedTurnId)) {
    return {
      finding: null,
      nextTracker: priorTracker
    };
  }

  const sameBase = priorTracker?.baseCommand === baseCommand;
  const count = sameBase ? Math.max(0, Number(priorTracker.count || 0)) + 1 : 1;
  let lastWarnedCount = sameBase ? Math.max(0, Number(priorTracker.lastWarnedCount || 0)) : 0;

  let finding = null;
  if (count >= minRepeats && (lastWarnedCount === 0 || count - lastWarnedCount >= minRepeats)) {
    lastWarnedCount = count;
    const actionAdvice = archivedTurnId
      ? `Its full output is already archived; query it with \`npx burnoff search ${archivedTurnId} "<keyword>"\` instead of re-running.`
      : 'Run it once into a temp log with exit-code capture (e.g. `cmd > /tmp/run.log 2>&1; echo "exit=$?"`) and inspect that log, or run a single targeted test.';

    finding = {
      detectorId: 'BO-CMD-01',
      triggered: true,
      decision: 'allow',
      subType: 'REPEATED_COMMAND_REFILTER',
      baseCommand,
      count,
      archivedTurnId: archivedTurnId || null,
      reason:
        `[Burnoff BO-CMD-01 Repeated Command Re-Filter] "${baseCommand}" ran ${count} times with no workspace edits in between. ` +
        actionAdvice
    };
  }

  return {
    finding,
    nextTracker: {
      baseCommand,
      count,
      lastWarnedCount
    }
  };
}

/**
 * Parses POSIX and Windows/PowerShell sleep/poll constructs from a shell command.
 */
export function parseSleepPollCommand(command = '') {
  const str = String(command || '');
  if (!str.trim()) {
    return { hasSleep: false, maxSleepSeconds: 0, isLoopInCommand: false };
  }

  let hasSleep = false;
  let maxSleepSeconds = 0;

  // 1. POSIX `sleep N[s|m|h|d]`
  const posixSleepRe = /(?:^|[;&|(\s])sleep\s+(\d+(?:\.\d+)?)\s*([smhd])?\b/gi;
  let m;
  while ((m = posixSleepRe.exec(str)) !== null) {
    const val = Number(m[1]);
    if (!Number.isFinite(val) || val < 0) continue;
    const unit = String(m[2] || 's').toLowerCase();
    const mult = unit === 'm' ? 60 : unit === 'h' ? 3600 : unit === 'd' ? 86400 : 1;
    hasSleep = true;
    maxSleepSeconds = Math.max(maxSleepSeconds, val * mult);
  }

  // 2. PowerShell `Start-Sleep` (direct or via `powershell -c "Start-Sleep ..."`)
  const psSleepRe =
    /\bStart-Sleep\b(?:\s+-(?:Seconds|s)\s+(\d+(?:\.\d+)?)|\s+-(?:Milliseconds|ms|m)\s+(\d+(?:\.\d+)?)|\s+(\d+(?:\.\d+)?))?/gi;
  while ((m = psSleepRe.exec(str)) !== null) {
    hasSleep = true;
    const secs = m[1]
      ? Number(m[1])
      : (m[2] ? Number(m[2]) / 1000 : (m[3] ? Number(m[3]) : 0));
    if (Number.isFinite(secs) && secs > 0) {
      maxSleepSeconds = Math.max(maxSleepSeconds, secs);
    }
  }

  // 3. Windows `timeout [/t] N` (excluding GNU `timeout N <command>` wrappers)
  const winTimeoutRe =
    /(?:^|[;&|(\s])timeout(?:\.exe)?\s+(?:\/t\s+(\d+)(?:\s+\/nobreak)?|(\d+)(?:\s+\/nobreak)?\s*(?=$|[;&|\r\n]))/gi;
  while ((m = winTimeoutRe.exec(str)) !== null) {
    const secs = Number(m[1] ?? m[2]);
    if (Number.isFinite(secs) && secs >= 0) {
      hasSleep = true;
      maxSleepSeconds = Math.max(maxSleepSeconds, secs);
    }
  }

  // 4. Windows `ping -n N 127.0.0.1` / `localhost` / `::1` delay idiom
  const pingLoopRe = /(?:^|[;&|(\s])ping(?:\.exe)?\b([^;&|\r\n]*)/gi;
  while ((m = pingLoopRe.exec(str)) !== null) {
    const args = String(m[1] || '');
    const countMatch = /\s-n\s+(\d+)\b/i.exec(args);
    const localTarget = /\b(?:127\.0\.0\.1|localhost)\b|::1\b/i.test(args);
    if (countMatch && localTarget) {
      const n = Number(countMatch[1]);
      if (Number.isFinite(n) && n >= 2) {
        hasSleep = true;
        maxSleepSeconds = Math.max(maxSleepSeconds, n - 1);
      }
    }
  }

  const isLoopInCommand =
    hasSleep && /\b(?:while|until)\b[\s\S]*?\b(?:sleep|Start-Sleep|timeout|ping)\b/i.test(str);

  return {
    hasSleep,
    maxSleepSeconds,
    isLoopInCommand
  };
}

/**
 * Evaluates `BO-TTL-05` (single sleep outliving active prompt-cache TTL) and
 * `BO-POL-01` (repeated sleep-and-check poll turns re-sending the full context).
 */
export function evaluateSleepAndPoll({
  command = '',
  priorState = null,
  effectiveTtlMs = 5 * 60 * 1000,
  threshold = DEFAULT_SLEEP_POLL_THRESHOLD
} = {}) {
  const minRepeats = Math.max(2, Number(threshold || DEFAULT_SLEEP_POLL_THRESHOLD));
  const priorStreak = Math.max(0, Number(priorState?.sleepPollStreak || 0));
  const priorWarnCount = Math.max(0, Number(priorState?.lastSleepPollWarnCount || 0));

  const parsed = parseSleepPollCommand(command);
  if (!parsed.hasSleep) {
    return {
      findings: [],
      nextSleepPollStreak: priorStreak,
      nextLastSleepPollWarnCount: priorWarnCount
    };
  }

  const findings = [];
  const ttlMs = Math.max(60_000, Number(effectiveTtlMs || 5 * 60 * 1000));
  const ttlLabel = ttlMs >= 60 * 60 * 1000 ? '1h' : '5m';

  if (parsed.maxSleepSeconds > 0 && parsed.maxSleepSeconds * 1000 >= ttlMs) {
    findings.push({
      detectorId: 'BO-TTL-05',
      triggered: true,
      decision: 'allow',
      subType: 'LONG_SLEEP_CACHE_EXPIRY',
      sleepSeconds: parsed.maxSleepSeconds,
      ttlTier: ttlLabel,
      reason:
        `[Burnoff BO-TTL-05 Long Sleep Cache Expiry] A ${Math.round(parsed.maxSleepSeconds)}s foreground sleep meets/exceeds the active ${ttlLabel} prompt-cache TTL; ` +
        'the cached prefix will expire before the next turn and force a cold cache rebuild. Run the job with `run_in_background: true` (or `Monitor` in Claude Code >= 2.1.310) instead.'
    });
  }

  const nextStreak = priorStreak + 1;
  let nextWarnCount = priorWarnCount;

  if (nextStreak >= minRepeats && (priorWarnCount === 0 || nextStreak - priorWarnCount >= minRepeats)) {
    nextWarnCount = nextStreak;
    findings.push({
      detectorId: 'BO-POL-01',
      triggered: true,
      decision: 'allow',
      subType: 'SLEEP_POLL_LOOP',
      streak: nextStreak,
      reason:
        `[Burnoff BO-POL-01 Sleep Poll Loop] ${nextStreak} sleep-and-check calls in a row without workspace edits. ` +
        'Waiting itself is free, but each extra poll turn re-sends the entire conversation context. ' +
        'Start the job with `run_in_background: true` (or `Monitor` in Claude Code >= 2.1.310) and wait for completion once.'
    });
  }

  return {
    findings,
    nextSleepPollStreak: nextStreak,
    nextLastSleepPollWarnCount: nextWarnCount
  };
}

const LEADING_SHELL_WRAPPER_RE =
  /^(?:env|command|builtin|nohup|time|sudo(?:\s+-\S+(?:\s+\S+)?)*)\s+/i;

const GIT_INSPECTION_ONLY_RE = /^git\s+(?:stash|commit|status|diff)\b/i;

const FORCED_SUCCESS_NOOP_RE = /^(?:true|:|exit\s+0|return\s+0)$/i;

const REDIR_STRIP_RE = /(?:^|\s)(?:\d*>>?\s*\S+|\d*>&\d+|&>\s*\S+)/g;

const BASH_PIPEFAIL_ON_RE = /(?:^|\s)set\s+(?:[^#\r\n]*?\s)?-[A-Za-z]*o\s+pipefail\b/i;
const BASH_PIPEFAIL_OFF_RE = /(?:^|\s)set\s+(?:[^#\r\n]*?\s)?\+o\s+pipefail\b/i;
const BASH_EXIT_CAPTURE_RE = /\$\?|\$\{?PIPESTATUS\b/;
const BASH_PIPE_CAPTURE_RE = /\$\{?PIPESTATUS\b/;
const PS_EXIT_CAPTURE_RE = /\$LASTEXITCODE\b|\$\?/i;

/**
 * Splits a shell command line into top-level segments paired with the operator
 * that follows each segment (`|`, `|&`, `||`, `&&`, `;`, `\n`, `&`, or `''`).
 * Respects quotes, escapes, backtick command substitutions, and `$(...)` subshells.
 */
export function splitCommandChainWithOps(commandLine = '', options = {}) {
  const str = String(commandLine || '');
  if (!str.trim()) return [];

  const isPowerShell = Boolean(options?.isPowerShell);
  const segments = [];
  let current = '';
  const stack = [{ inSingle: false, inDouble: false, inBacktick: false }];

  const pushSegment = (opAfter) => {
    const trimmed = current.trim();
    current = '';
    if (!trimmed || trimmed.startsWith('#')) return;
    segments.push({ text: trimmed, opAfter });
  };

  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    const next = str[i + 1] || '';
    const top = stack[stack.length - 1];

    if (top.inSingle) {
      current += ch;
      if (ch === "'") {
        if (isPowerShell && next === "'") {
          current += "'";
          i += 1;
        } else {
          top.inSingle = false;
        }
      }
      continue;
    }

    if ((ch === '\\' || (isPowerShell && ch === '`')) && i + 1 < str.length) {
      current += ch + next;
      i += 1;
      continue;
    }

    if (top.inDouble) {
      if (ch === '"') top.inDouble = false;
      current += ch;
      continue;
    }

    if (!isPowerShell && ch === '`') {
      top.inBacktick = !top.inBacktick;
      current += ch;
      continue;
    }

    if (top.inBacktick) {
      current += ch;
      continue;
    }

    if (ch === "'" || ch === '"') {
      if (ch === "'") top.inSingle = true;
      else top.inDouble = true;
      current += ch;
      continue;
    }

    if (ch === '$' && next === '(') {
      stack.push({ inSingle: false, inDouble: false, inBacktick: false });
      current += '$(';
      i += 1;
      continue;
    }

    if (ch === ')' && stack.length > 1) {
      stack.pop();
      current += ch;
      continue;
    }

    if (stack.length > 1) {
      current += ch;
      continue;
    }

    if (ch === ';') {
      pushSegment(';');
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && next === '\n') i += 1;
      pushSegment('\n');
      continue;
    }
    if (ch === '&' && next === '&') {
      pushSegment('&&');
      i += 1;
      continue;
    }
    if (ch === '|' && next === '|') {
      pushSegment('||');
      i += 1;
      continue;
    }
    if (ch === '|' && next === '&') {
      pushSegment('|&');
      i += 1;
      continue;
    }
    if (ch === '|') {
      pushSegment('|');
      continue;
    }

    const prevChar = i > 0 ? str[i - 1] : '';
    if (
      ch === '&' &&
      current.trim().length > 0 &&
      prevChar !== '>' &&
      prevChar !== '<' &&
      next !== '>' &&
      next !== '&'
    ) {
      pushSegment('&');
      continue;
    }

    current += ch;
  }

  pushSegment('');
  return segments;
}

function stripSegmentPrefixes(segText = '') {
  let s = String(segText || '').trim();
  let changed = true;
  while (changed) {
    changed = false;
    const afterEnv = s.replace(LEADING_ENV_ASSIGN_RE, '').trim();
    if (afterEnv !== s) {
      s = afterEnv;
      changed = true;
      continue;
    }
    const afterWrapper = s.replace(LEADING_SHELL_WRAPPER_RE, '').trim();
    if (afterWrapper !== s) {
      s = afterWrapper;
      changed = true;
    }
  }
  return s;
}

function isExitCheckedVerificationSegment(segText = '') {
  const stripped = stripSegmentPrefixes(segText);
  if (!stripped) return false;
  if (STATIC_FILE_READ_CMD_RE.test(stripped)) return false;
  if (GIT_INSPECTION_ONLY_RE.test(stripped)) return false;
  return isVerificationShellCommand(stripped);
}

function isForcedSuccessNoop(segText = '') {
  const cleaned = String(segText || '')
    .replace(REDIR_STRIP_RE, ' ')
    .replace(/^[({\s]+|[)}\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return FORCED_SUCCESS_NOOP_RE.test(cleaned);
}

function hasExitCaptureAfter(segments, startIdx, pattern) {
  for (let j = startIdx; j < segments.length; j += 1) {
    if (pattern.test(segments[j].text)) return true;
  }
  return false;
}

function buildMaskedExitReason(maskKind, isPowerShell) {
  const detail =
    maskKind === 'pipe'
      ? 'piping a test/build/lint command without `pipefail` hides its non-zero exit code behind the downstream filter'
      : maskKind === 'forced-success'
        ? 'a forced-success suffix (`|| true`, `|| :`, `exit 0`) hides a non-zero test/build/lint exit code'
        : 'a trailing command after `;` or newline overwrites the test/build/lint exit code with the last command\'s status';

  const suggestion = isPowerShell
    ? 'Preserve `$LASTEXITCODE` instead: `npm test > build.log 2>&1; $rc = $LASTEXITCODE; Get-Content build.log -Tail 40; exit $rc` or `npm test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`.'
    : 'Preserve the exit status instead: `set -o pipefail; npm test 2>&1 | tail -40` or `npm test > build.log 2>&1; echo "exit=$?"; tail -40 build.log`.';

  return `[Burnoff BO-EXIT-01 Masked Exit Code] ${detail}, so failures can look like passes. ${suggestion}`;
}

/**
 * Evaluates `BO-EXIT-01`: detects test/build/lint/typecheck commands whose exit
 * status cannot reach the tool result because of an unguarded pipe (Bash),
 * forced-success suffix, or trailing command without exit-code capture.
 */
export function evaluateMaskedExitGuard({ toolName = 'Bash', command = '' } = {}) {
  const raw = normalizeShellCommandInput(command);
  if (!raw) return null;

  const tool = String(toolName || 'Bash').trim();
  const isPowerShell = !/^Bash$/i.test(tool) && detectPowerShellSyntax(tool, raw);
  const segments = splitCommandChainWithOps(raw, { isPowerShell });
  if (segments.length <= 1) return null;

  const captureRe = isPowerShell ? PS_EXIT_CAPTURE_RE : BASH_EXIT_CAPTURE_RE;
  let pipefailActive = false;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!isPowerShell) {
      if (BASH_PIPEFAIL_ON_RE.test(seg.text)) pipefailActive = true;
      else if (BASH_PIPEFAIL_OFF_RE.test(seg.text)) pipefailActive = false;
    }

    if (!isExitCheckedVerificationSegment(seg.text)) continue;

    let pipeEndIdx = i;
    while (
      pipeEndIdx < segments.length - 1 &&
      (segments[pipeEndIdx].opAfter === '|' || segments[pipeEndIdx].opAfter === '|&')
    ) {
      pipeEndIdx += 1;
    }

    // 1. Pipe masking (Bash only when pipefail is off; PowerShell preserves $LASTEXITCODE across pipes per P1).
    if (pipeEndIdx > i && !isPowerShell && !pipefailActive) {
      if (!hasExitCaptureAfter(segments, pipeEndIdx + 1, BASH_PIPE_CAPTURE_RE)) {
        return {
          detectorId: 'BO-EXIT-01',
          triggered: true,
          decision: 'allow',
          subType: 'MASKED_EXIT_CODE',
          maskKind: 'pipe',
          isPowerShell,
          reason: buildMaskedExitReason('pipe', isPowerShell)
        };
      }
      i = pipeEndIdx;
      continue;
    }

    // Walk across any `&&` / `||` chain from the pipeline end to see if a forced-success
    // or `;`/`\n` trailing command downstream overwrites the verification exit status.
    let cursor = pipeEndIdx;
    while (cursor < segments.length - 1) {
      const op = segments[cursor].opAfter;
      const nextIdx = cursor + 1;

      if (op === '||') {
        if (
          isForcedSuccessNoop(segments[nextIdx].text) &&
          !hasExitCaptureAfter(segments, nextIdx + 1, captureRe)
        ) {
          return {
            detectorId: 'BO-EXIT-01',
            triggered: true,
            decision: 'allow',
            subType: 'MASKED_EXIT_CODE',
            maskKind: 'forced-success',
            isPowerShell,
            reason: buildMaskedExitReason('forced-success', isPowerShell)
          };
        }
        cursor = nextIdx;
        continue;
      }

      if (op === '&&') {
        cursor = nextIdx;
        continue;
      }

      if ((op === ';' || op === '\n' || op === '&') && nextIdx < segments.length) {
        if (!hasExitCaptureAfter(segments, nextIdx, captureRe)) {
          let hasForced = false;
          for (let k = nextIdx; k < segments.length; k += 1) {
            if (isForcedSuccessNoop(segments[k].text)) {
              hasForced = true;
              break;
            }
          }
          const maskKind = hasForced ? 'forced-success' : 'trailing-command';
          return {
            detectorId: 'BO-EXIT-01',
            triggered: true,
            decision: 'allow',
            subType: 'MASKED_EXIT_CODE',
            maskKind,
            isPowerShell,
            reason: buildMaskedExitReason(maskKind, isPowerShell)
          };
        }
      }
      break;
    }

    i = pipeEndIdx;
  }

  return null;
}
