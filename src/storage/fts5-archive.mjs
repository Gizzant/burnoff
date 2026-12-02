/**
 * @file src/storage/fts5-archive.mjs
 * Fail-Open CLI Output Compressor & Local SQLite FTS5 Index (`tool_logs_fts5.db`).
 *
 * Strictly FAIL-OPEN: if any exception occurs during SQLite indexing or parsing,
 * returns the raw output untouched so builds and test workflows never break.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getHomeDir, getBurnoffCacheDir } from '../config/paths.mjs';
import { detectLegacyFallbackDb, getDatabaseSyncClass, isSqliteUnavailable, openBurnoffDb } from './sqlite-client.mjs';
import { recordInterventionSavings } from './ledger.mjs';
import { noteSuppressed } from './diagnostics.mjs';
import { redactSecretsPure } from '../config/credential-scrubber.mjs';

export const FTS5_COMPRESSOR_CONSTANTS = Object.freeze({
  MIN_LINES_TO_COMPRESS: 40,
  MIN_BYTES_TO_COMPRESS: 4096,
  MAX_SUMMARY_LINES: 25,
  TARGET_COMMAND_REGEX:
    /(?:(?:^|[\s;|&])@['"]|\b(?:pytest|jest|vitest|cargo\s+(?:test|clippy|check|build)|tsc|go\s+test|eslint|biome|ruff|next\s+build|vite\s+build|(?:mvn|mvnw(?:\.cmd)?|gradle|gradlew(?:\.bat)?|kotlinc)\b|dotnet\s+(?:test|build)\b|make\b|ctest\b|bazel\s+(?:test|build)\b|(?:(?:npx|pnpm(?:\s+exec)?)\s+)?playwright\s+test\b|(?:bundle\s+exec\s+)?rspec\b|phpunit\b|deno\s+test\b|docker\s+(?:build|logs)|kubectl\s+(?:logs|get|describe)|gh\s+(?:pr|run|api|issue|release|workflow)|git\s+(?:diff|log|show|status|grep|ls-files|blame|branch|tag|stash|reflog|cherry-pick)|(?:npm|pnpm|yarn|bun)\s+(?:test|run\s+(?:test|lint|build|typecheck)|install|ci|add|update|audit|outdated|pack|publish)|(?:pip3?|uv|poetry)\s+(?:install|sync|audit|list|show)|node(?:\.exe)?|python3?(?:\.exe)?|select-string|get-childitem|gci|get-content|write-output|powershell|pwsh|rg|ripgrep|grep|find|fd|tree|curl|wget|aws|gcloud|terraform)\b)/i
});

export function getDefaultToolLogsDbPath(homeDir = null) {
  return path.join(getBurnoffCacheDir(homeDir), 'tool_logs_fts5.db');
}

export function isCompressibleCliCommand(command = '') {
  return FTS5_COMPRESSOR_CONSTANTS.TARGET_COMMAND_REGEX.test(String(command || ''));
}

const POWERSHELL_HEREDOC_OR_SEARCH_RE = /(?:(?:^|[\s;|&])@['"]|\b(?:select-string|get-childitem|gci)\b)/i;
const BOUNDED_PIPE_FILTER_RE = /\|\s*(?:head|tail|sed|awk|cut|wc|grep|egrep|fgrep|rg|ripgrep|jq)\b/i;
const INLINE_SCRIPT_OR_HEREDOC_RE =
  /\b(?:node(?:\.exe)?\s+(?:-[ep]\b|--eval\b|--print\b)|python3?(?:\.exe)?\s+(?:-c\b|-\s*<<|<<))|\bcat\s*>\s*\S+[\s\S]*<</i;
const FILE_INSPECTION_SEGMENT_RE =
  /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:(?:\/[\w./-]+)?\/)?(?:cat|head|tail|sed|awk|cut|wc|nl|tac|rev|less|more|bat|jq|stat|file(?=\s+\S)|ls|dir|tree|grep|egrep|fgrep|rg|ripgrep|get-content)(?=\s|$)(?![.\w-])/i;
const GIT_INSPECTION_CMD_RE = /\bgit\s+(?:diff|show|status|blame|log)\b/i;
const NOISY_PRIMARY_RUNNER_RE =
  /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:test|install|ci|run|build|lint|typecheck)|node\s+--test|pytest|jest|vitest|cargo|go\s+test|tsc|eslint|biome|ruff|next\s+build|vite\s+build|mvn|mvnw|gradle|gradlew|kotlinc|dotnet\s+(?:test|build)|make|ctest|bazel\s+(?:test|build)|playwright\s+test|rspec|phpunit|deno\s+test|docker|kubectl)\b/i;

export function classifyShellPostToolPolicy(command = '') {
  const cmd = String(command || '').trim();
  if (!cmd) {
    return { allowFts5: false, allowOffload: true, reason: 'empty_command' };
  }
  if (BOUNDED_PIPE_FILTER_RE.test(cmd)) {
    return { allowFts5: false, allowOffload: false, reason: 'explicitly_bounded_shell_output' };
  }
  const segments = cmd.split(/(?:&&|\|\||;|\||\r?\n)/);
  const hasInspectionSegment = segments.some((seg) => FILE_INSPECTION_SEGMENT_RE.test(seg));
  if (POWERSHELL_HEREDOC_OR_SEARCH_RE.test(cmd) && !hasInspectionSegment) {
    return { allowFts5: true, allowOffload: true, reason: 'eligible_powershell_cli' };
  }
  if (INLINE_SCRIPT_OR_HEREDOC_RE.test(cmd)) {
    return { allowFts5: false, allowOffload: false, reason: 'inline_script_or_heredoc' };
  }
  if (hasInspectionSegment) {
    return { allowFts5: false, allowOffload: false, reason: 'file_inspection_shell_command' };
  }
  if (GIT_INSPECTION_CMD_RE.test(cmd) && !NOISY_PRIMARY_RUNNER_RE.test(cmd)) {
    return { allowFts5: false, allowOffload: false, reason: 'git_inspection_command' };
  }
  return { allowFts5: true, allowOffload: true, reason: 'eligible_cli_output' };
}

export function classifyCliCommandFamily(command = '') {
  const cmd = String(command || '').toLowerCase();
  if (/\bgit\s+(diff|log|show|status)\b/.test(cmd)) return 'git';
  if (/\b(docker|kubectl)\b/.test(cmd) || /\bgh\s+(pr|run)\b/.test(cmd)) return 'infra';
  if (
    /\b(pytest|jest|vitest|cargo\s+test|node\s+--test|(?:npm|pnpm|yarn|bun)\s+(?:test|run\s+(?:test|lint|build|typecheck))|go\s+test|(?:mvn|mvnw(?:\.cmd)?)\s+[^\n]*(?:test|verify)|(?:gradle|gradlew(?:\.bat)?)\s+[^\n]*(?:test|check)|dotnet\s+test|bazel\s+test|playwright\s+test|rspec|phpunit|deno\s+test|ctest|make\s+(?:test|check))\b/.test(
      cmd
    )
  ) {
    return 'test';
  }
  if (
    /\b(eslint|biome|ruff|tsc|cargo\s+(clippy|check|build)|next\s+build|vite\s+build|mvn|mvnw(?:\.cmd)?|gradle|gradlew(?:\.bat)?|kotlinc|dotnet\s+build|bazel\s+build|make)\b/.test(
      cmd
    )
  ) {
    return 'lint_build';
  }
  if (
    /\b(select-string|get-childitem|gci|rg|ripgrep|grep|find|fd|tree)\b/.test(cmd) ||
    /\bgit\s+(grep|ls-files)\b/.test(cmd)
  ) {
    return 'search_list';
  }
  if (/\bgh\b/.test(cmd) && !/\bgh\s+(api|issue|release|workflow)\b/.test(cmd)) return 'infra';
  return 'generic_cli';
}

function pushUniqueBounded(arr, item, maxLen, sliceLen = 140) {
  const cleaned = String(item || '')
    .trim()
    .slice(0, sliceLen);
  if (!cleaned || arr.includes(cleaned) || arr.length >= maxLen) return;
  arr.push(cleaned);
}

/** @param {string[]} out @param {number} maxLines @param {string} queryHandleLine */
function finalizeBoundedSummary(out, maxLines, queryHandleLine) {
  const bounded = out.slice(0, Math.max(1, maxLines - 1));
  bounded.push(queryHandleLine);
  return bounded.slice(0, maxLines).join('\n');
}

/** @param {string[]} lines @param {string} command @param {number|string} exitCode @param {number} maxLines @param {string} queryHandleLine */
function summarizeGitOutput(lines, command, exitCode, maxLines, queryHandleLine) {
  const fileHeaders = [];
  const hunksOrMeta = [];
  const conflictsOrErrors = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(diff --git |\+\+\+ [ab]\/|--- [ab]\/|commit [0-9a-f]{7,})/.test(line)) {
      pushUniqueBounded(fileHeaders, line, 10);
    } else if (/^\s*(M|A|D|R\d*|C\d*|UU|\?\?)\s+\S+/.test(rawLine)) {
      pushUniqueBounded(fileHeaders, line, 10);
    } else if (/^@@\s+.*\s+@@/.test(line) || /^(\d+\s+files?\s+changed|[\w./-]+\s+\|\s+\d+)/.test(line)) {
      pushUniqueBounded(hunksOrMeta, line, 8);
    } else if (/^(<{7}|={7}|>{7}|error:|fatal:)/i.test(line)) {
      pushUniqueBounded(conflictsOrErrors, line, 4);
    }
  }
  const out = [
    `[FTS5 Compressed CLI Output] cmd="${command}" exit_code=${exitCode} raw_lines=${lines.length}`,
    `Git Files & Hunks (${fileHeaders.length} files, ${hunksOrMeta.length} hunks):`
  ];
  for (const f of fileHeaders) out.push(`  ${f}`);
  for (const h of hunksOrMeta) out.push(`  ${h}`);
  for (const c of conflictsOrErrors) out.push(`  ${c}`);
  if (out.length <= 2) {
    for (const tailLine of lines.slice(-6)) {
      if (tailLine.trim()) out.push(`  ${tailLine.trim().slice(0, 140)}`);
    }
  }
  return finalizeBoundedSummary(out, maxLines, queryHandleLine);
}

/** @param {string[]} lines @param {string} command @param {number|string} exitCode @param {number} maxLines @param {string} queryHandleLine */
function summarizeInfraOutput(lines, command, exitCode, maxLines, queryHandleLine) {
  const errors = [];
  const stages = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (
      /\b(ERROR|FATAL|panic:|CrashLoopBackOff|ImagePullBackOff|ErrImagePull|OOMKilled|FAILED|fail)\b/i.test(line) ||
      /^[✗✖X]\s+/.test(line)
    ) {
      pushUniqueBounded(errors, line, 12);
    } else if (/^(#\d+\s+(?:DONE|ERROR)|Step\s+\d+\/\d+|NAME\s+READY|Successfully\s+(?:built|tagged))/i.test(line)) {
      pushUniqueBounded(stages, line, 6);
    }
  }
  const out = [
    `[FTS5 Compressed CLI Output] cmd="${command}" exit_code=${exitCode} raw_lines=${lines.length}`,
    `Infra & Deploy Diagnostics (${errors.length} error(s), ${stages.length} stage(s)):`
  ];
  for (const e of errors) out.push(`  ${e}`);
  for (const s of stages) out.push(`  ${s}`);
  if (errors.length === 0 && stages.length === 0) {
    for (const tailLine of lines.slice(-6)) {
      if (tailLine.trim()) out.push(`  ${tailLine.trim().slice(0, 140)}`);
    }
  }
  return finalizeBoundedSummary(out, maxLines, queryHandleLine);
}

/** @param {string[]} lines @param {string} rawOutput @param {string} command @param {number|string} exitCode @param {number} maxLines @param {string} queryHandleLine */
function summarizeSearchListOutput(lines, rawOutput, command, exitCode, maxLines, queryHandleLine) {
  const groups = new Map();
  const samples = [];
  const errors = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/\b(ERROR|FATAL|Exception|AccessDenied|UnauthorizedAccess)\b/i.test(line)) {
      pushUniqueBounded(errors, line, 4, 140);
      continue;
    }
    const grepMatch = line.match(/^((?:[A-Za-z]:)?[./\\\w-]+?\.[a-zA-Z0-9]{1,8}):(\d+):(.*)$/);
    if (grepMatch) {
      const key = grepMatch[1];
      if (!groups.has(key)) groups.set(key, { count: 0, first: `L${grepMatch[2]}: ${grepMatch[3].trim()}` });
      groups.get(key).count += 1;
    } else {
      pushUniqueBounded(samples, line, 12, 140);
    }
  }
  const safeCommand = redactSecretsPure(String(command || '')).sanitized;
  const rawBytes = Buffer.byteLength(String(rawOutput || ''), 'utf8');
  const out = [
    `[FTS5 Compressed CLI Output] cmd="${safeCommand.slice(0, 80)}" exit_code=${exitCode} raw_lines=${lines.length} raw_bytes=${rawBytes}`,
    `Search/List Summary (${groups.size} matched file(s), ${samples.length} other line(s)):`
  ];
  for (const e of errors) out.push(`  ! ${e}`);
  let shown = 0;
  for (const [fileKey, info] of groups.entries()) {
    shown += 1;
    if (shown > 10) {
      out.push(`  ... +${groups.size - 10} more matched files indexed`);
      break;
    }
    out.push(`  ${fileKey} (${info.count}): ${info.first}`.slice(0, 140));
  }
  if (groups.size === 0) {
    for (const s of samples.slice(0, 10)) out.push(`  ${s}`);
    if (lines.length > 10) out.push(`  ... +${lines.length - 10} more lines indexed`);
  }
  return finalizeBoundedSummary(out, maxLines, queryHandleLine);
}

/** @param {string[]} lines @param {string} rawOutput @param {string} command @param {number|string} exitCode @param {number} maxLines @param {string} queryHandleLine */
function summarizeGenericCliOutput(lines, rawOutput, command, exitCode, maxLines, queryHandleLine) {
  const errors = [];
  const nonEmpty = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (
      /\b(ERROR|FATAL|WARN|WARNING|Exception|AssertionError|TypeError|ReferenceError|SyntaxError|ERR!|FAILED|fail)\b/i.test(
        line
      ) ||
      /^(?:ℹ\s*(?:tests|suites|pass|fail)\b|#\s*(?:tests|suites|pass|fail)\b)/i.test(line)
    ) {
      pushUniqueBounded(errors, line, 10, 240);
    }
    nonEmpty.push(line);
  }
  const safeCommand = redactSecretsPure(String(command || '')).sanitized;
  const rawBytes = Buffer.byteLength(String(rawOutput || ''), 'utf8');
  const out = [
    `[FTS5 Compressed CLI Output] cmd="${safeCommand.slice(0, 80)}" exit_code=${exitCode} raw_lines=${lines.length} raw_bytes=${rawBytes}`,
    `Diagnostics & Head/Tail Preview (${errors.length} error/warn line(s)):`
  ];
  for (const e of errors) out.push(`  ${e}`);
  for (const h of nonEmpty.slice(0, 5)) pushUniqueBounded(out, `  ${h}`, maxLines - 1, 140);
  if (nonEmpty.length > 5) {
    for (const t of nonEmpty.slice(-5)) pushUniqueBounded(out, `  ${t}`, maxLines - 1, 140);
  }
  return finalizeBoundedSummary(out, maxLines, queryHandleLine);
}

const FAILING_TEST_LINE_PATTERNS = [
  /^(FAILED|FAIL|✖|✗|✘|--- FAIL:)\s+/,
  /^[✘✖×]\s+\d+\s+/,
  /^\d+\)\s+(?:\[[^\]]+\]\s+›\s+|\S+)/,
  /^_{3,}\s+.+\s+_{3,}$/,
  /^test\s+[\w:./-]+\s+\.\.\.\s+FAILED/i,
  /^FAIL\t\S+/,
  /^\[ERROR\]\s+(?:Failures:|Errors:|BUILD\s+FAILURE|.+<<<\s*(?:FAILURE|ERROR)!|\S+:\d+\s+)/,
  /^>\s+Task\s+:\S+\s+FAILED/,
  /^.+\s+>\s+.+\s+FAILED$/,
  /^FAILURE:\s+Build\s+failed/,
  /^Execution\s+failed\s+for\s+task\s+':\S+'/i,
  /^Failed\s+\S+/,
  /^make(?:\[\d+\])?:\s*\*\*\*/,
  /^\d+\/\d+\s+Test\s+#\d+:.+\*\*\*Failed/i,
  /^(?:FAIL|ERROR):\s+(?:\/\/)?\S+/,
  /^rspec\s+[\w./\\-]+:\d+/,
  /^(?:FAILURES|ERRORS)!$/,
  /^.+\s+\.\.\.\s+FAILED\s+\(/
];

const TEST_SUMMARY_LINE_RE =
  /^(?:ℹ\s*(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b|#\s*(?:tests|suites|pass|fail|cancelled|skipped|todo|ok)\b|Tests?:|Test Suites?:|Test Files?:|Ran\s+\d+\s+tests?|test result:|===+\s+\d+\s+(?:passed|failed)|\d+\s+(?:passed|passing|failed|failing)\b|PASS(?:\s+\S+)?$|ok\s+\S+\s+[\d.]+s|\[(?:INFO|ERROR)\]\s+(?:Tests\s+run:\s*\d+|BUILD\s+(?:SUCCESS|FAILURE))|\d+\s+tests?\s+completed,\s*\d+\s+failed|BUILD\s+(?:SUCCESSFUL|FAILED)|(?:Failed|Passed)!\s+-\s+Failed:\s*\d+|Build\s+(?:FAILED|succeeded)|\d+%\s+tests?\s+passed,\s*\d+\s+tests?\s+failed|Executed\s+\d+\s+out\s+of\s+\d+\s+tests?:|\d+\s+examples?,\s*\d+\s+failures?|Tests:\s*\d+,\s*Assertions:\s*\d+|OK\s+\(\d+\s+tests?|(?:ok|FAILED)\s+\|\s+\d+\s+passed\s+\|\s+\d+\s+failed)/i;

const FILE_LINE_TRACE_PATTERNS = [
  /\b[A-Za-z0-9_./\\-]+\.(?:py|ts|tsx|js|mjs|cjs|rs|go|java|kt|kts|groovy|scala|rb|php|cs|cpp|cc|cxx|c|h|hpp)(?::\d+(?::\d+)?|\[\d+,\d+\]|(?::\s*)?\(\d+,\s*\d+\)|\s*:\s*line\s+\d+)/i,
  /\b[A-Za-z0-9_./\\-]+\.(?:ts|tsx|cs)\(\d+,\d+\):\s*error\s+(?:TS|CS)\d+/i,
  /\bMakefile:\d+/,
  /^\d+:\d+\s+(?:error|warning)\s+/i,
  /\berror\[E\d+\]:/i
];

const ASSERTION_LINE_RE =
  /^(E\s+|AssertionError:|Error:|Expected\b|Received\b|Actual\b|assert\s+|error\s+|Failed asserting|Caused by:|org\.junit|org\.opentest4j\.|kotlin\.test\.|java\.lang\.AssertionError|AssertionFailedError\b|Assert\.|\[ERROR\]\s+.*error:|>\s+(?:Compilation\s+error|Could\s+not\s+resolve|There\s+were\s+failing\s+tests))/i;

/** @param {string[]} lines @param {string} family */
function scanTestAndBuildOutputLines(lines, family) {
  const failingTests = [];
  const fileLineTraces = [];
  const assertionLines = [];
  const summaryLines = [];
  const warningLines = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const isKotlinWarning = /^w:\s+/.test(line);
    const isKotlinError = /^e:\s+/.test(line);

    if (FAILING_TEST_LINE_PATTERNS.some((re) => re.test(line))) {
      pushUniqueBounded(failingTests, line.replace(/^_{3,}\s*|\s*_{3,}$/g, '').trim(), 6, 160);
    }
    if (TEST_SUMMARY_LINE_RE.test(line)) pushUniqueBounded(summaryLines, line, 8, 200);
    if (/\b(?:WARN|WARNING)\b[:\s]/i.test(line) || isKotlinWarning) pushUniqueBounded(warningLines, line, 4, 240);

    const isLintBuildFile =
      family === 'lint_build' && /^[A-Za-z0-9_./\\-]+\.(?:py|ts|tsx|js|mjs|cjs|rs|go|jsx|java|kt|cs|cpp|c)$/.test(line);
    if (!isKotlinWarning && (FILE_LINE_TRACE_PATTERNS.some((re) => re.test(line)) || isLintBuildFile)) {
      pushUniqueBounded(fileLineTraces, line, 9, 180);
    }
    if (isKotlinError || ASSERTION_LINE_RE.test(line)) pushUniqueBounded(assertionLines, line, 5, 180);
  }
  return { failingTests, fileLineTraces, assertionLines, summaryLines, warningLines };
}

/** @param {string[]} lines @param {string} command @param {number|string} exitCode @param {any} scanned */
function formatTestAndBuildSummary(lines, command, exitCode, scanned) {
  const { failingTests, fileLineTraces, assertionLines, summaryLines, warningLines } = scanned;
  const out = [`[FTS5 Compressed CLI Output] cmd="${command}" exit_code=${exitCode} raw_lines=${lines.length}`];
  if (failingTests.length === 0 && Number(exitCode) === 0) {
    out.push('Result: PASS (0 failing tests)');
    if (warningLines.length > 0) {
      out.push(`Warnings (${warningLines.length}):`);
      for (const w of warningLines) out.push(`  ${w}`);
    }
    out.push('Test Summary:');
    if (summaryLines.length > 0) for (const s of summaryLines) out.push(`  ${s}`);
    else if (fileLineTraces.length > 0) for (const tr of fileLineTraces.slice(0, 8)) out.push(`  ${tr}`);
    else for (const tailLine of lines.slice(-6)) if (tailLine.trim()) out.push(`  ${tailLine.trim().slice(0, 140)}`);
    return out;
  }

  out.push(`Failing Tests (${failingTests.length}):`);
  if (failingTests.length > 0) for (const ft of failingTests.slice(0, 6)) out.push(`  - ${ft}`);
  else out.push(`  - (No structured test header matched; see tracebacks below)`);

  out.push(`File:Line Tracebacks & Assertions:`);
  const combinedTraces = [...new Set([...fileLineTraces, ...assertionLines])].slice(
    0,
    summaryLines.length > 0 ? 8 : 10
  );
  if (combinedTraces.length > 0) for (const tr of combinedTraces) out.push(`  ${tr}`);
  else for (const tailLine of lines.slice(-6)) if (tailLine.trim()) out.push(`  ${tailLine.trim().slice(0, 140)}`);

  if (warningLines.length > 0) {
    out.push(`Warnings (${warningLines.length}):`);
    for (const w of warningLines.slice(0, 2)) out.push(`  ${w}`);
  }
  if (summaryLines.length > 0) {
    out.push('Test Summary:');
    for (const s of summaryLines.slice(0, 4)) out.push(`  ${s}`);
  }
  return out;
}

export function buildDeterministicSummary(
  rawOutput = '',
  { command = 'pytest', exitCode = 1, turnId = 'turn-1', maxLines = FTS5_COMPRESSOR_CONSTANTS.MAX_SUMMARY_LINES } = {}
) {
  const lines = String(rawOutput || '').split(/\r?\n/);
  const family = classifyCliCommandFamily(command);
  const queryHandleLine = `FTS5 Query Handle: npx burnoff search ${turnId} "<keyword>" (full output archived; do not re-run)`;

  if (family === 'git') return summarizeGitOutput(lines, command, exitCode, maxLines, queryHandleLine);
  if (family === 'infra') return summarizeInfraOutput(lines, command, exitCode, maxLines, queryHandleLine);
  if (family === 'search_list') {
    return summarizeSearchListOutput(lines, rawOutput, command, exitCode, maxLines, queryHandleLine);
  }
  if (family === 'generic_cli') {
    return summarizeGenericCliOutput(lines, rawOutput, command, exitCode, maxLines, queryHandleLine);
  }

  const scanned = scanTestAndBuildOutputLines(lines, family);
  const out = formatTestAndBuildSummary(lines, command, exitCode, scanned);
  return finalizeBoundedSummary(out, maxLines, queryHandleLine);
}

/** @param {string} rawStr @param {string[]} rawLines @param {number} rawTokens @param {string|number} turnId @param {Record<string, any>} [extra] */
function buildUncompressedFts5Result(rawStr, rawLines, rawTokens, turnId, extra = {}) {
  return {
    compressed: false,
    failOpen: false,
    output: rawStr,
    lineCount: rawLines.length,
    rawTokens,
    compressedTokens: rawTokens,
    tokensSaved: 0,
    reductionPct: 0,
    turnId: String(turnId),
    queryHandle: null,
    ...extra
  };
}

/** @param {any} db @param {any} row */
function persistFts5ToolLogRow(db, { sessionId, turnId, command, exitCode, rawStr, retentionDays }) {
  db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS tool_logs USING fts5(
        session_id,
        turn_id,
        command,
        exit_code,
        raw_output,
        created_at
      );
      CREATE TABLE IF NOT EXISTS tool_logs_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  const createdAt = new Date().toISOString();
  const safeCommand = redactSecretsPure(String(command || '')).sanitized;
  db.prepare(
    `
      INSERT INTO tool_logs (session_id, turn_id, command, exit_code, raw_output, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `
  ).run(String(sessionId), String(turnId), safeCommand, String(exitCode), rawStr, createdAt);
  try {
    pruneExpiredFts5LogsSync(db, Date.now(), Number(retentionDays ?? 30), { allowVacuum: false });
  } catch (pruneErr) {
    noteSuppressed('fts5:pruneExpired', pruneErr);
  }
}

/** @param {any} ctx */
function maybeRecordFts5LedgerSavings({
  recordLedger,
  tokensSaved,
  DatabaseSync,
  sessionId,
  turnId,
  command,
  rawLines,
  summaryLines,
  homeDir,
  ledgerPath
}) {
  if (!recordLedger || tokensSaved <= 0 || DatabaseSync) return;
  const safeCommand = redactSecretsPure(String(command || '')).sanitized;
  try {
    recordInterventionSavings(
      {
        sessionId: String(sessionId),
        turnId: String(turnId),
        dedupeId: `fts5:${sessionId}:${turnId}:${safeCommand}`,
        category: 'CLI_FTS5_COMPRESSED',
        savedTokens: tokensSaved,
        detail: `FTS5 compressed "${safeCommand.slice(0, 60)}" (${rawLines.length} -> ${summaryLines.length} lines)`
      },
      { homeDir, ledgerPath }
    );
  } catch (err) {
    noteSuppressed('fts5:recordSavings', err);
  }
}

/** @param {string} rawStr @param {string[]} rawLines @param {number} rawBytes @param {number} rawTokens @param {any} opts */
function evaluateFts5Precheck(
  rawStr,
  rawLines,
  rawBytes,
  rawTokens,
  { forceCompress, minBytes, command, exitCode, turnId, dbPath, homeDir, minTokensSaved }
) {
  const meetsMinBytes = minBytes <= 0 || rawBytes >= Number(minBytes);
  const meetsSizeThreshold =
    meetsMinBytes &&
    (rawLines.length > FTS5_COMPRESSOR_CONSTANTS.MIN_LINES_TO_COMPRESS ||
      rawBytes >= FTS5_COMPRESSOR_CONSTANTS.MIN_BYTES_TO_COMPRESS);
  if (!forceCompress && (!meetsSizeThreshold || !isCompressibleCliCommand(command))) {
    return { skipResult: buildUncompressedFts5Result(rawStr, rawLines, rawTokens, turnId) };
  }
  const resolvedDbPath = dbPath || getDefaultToolLogsDbPath(homeDir);
  const summary = buildDeterministicSummary(rawStr, {
    command,
    exitCode,
    turnId,
    maxLines: FTS5_COMPRESSOR_CONSTANTS.MAX_SUMMARY_LINES
  });
  if (!forceCompress && summary.length >= rawStr.length) {
    return { skipResult: buildUncompressedFts5Result(rawStr, rawLines, rawTokens, turnId, { dbPath: resolvedDbPath }) };
  }
  const summaryLines = summary.split(/\r?\n/);
  const compressedTokens = Math.ceil(summary.length / 4);
  const tokensSaved = Math.max(0, rawTokens - compressedTokens);
  if (!forceCompress && minTokensSaved > 0 && tokensSaved < Number(minTokensSaved)) {
    return { skipResult: buildUncompressedFts5Result(rawStr, rawLines, rawTokens, turnId, { dbPath: resolvedDbPath }) };
  }
  return { resolvedDbPath, summary, summaryLines, compressedTokens, tokensSaved };
}

export function compressCliOutputFts5Sync({
  sessionId = 'default-session',
  turnId = 'turn-1',
  command = 'pytest',
  exitCode = 1,
  rawOutput = '',
  dbPath = null,
  homeDir = getHomeDir(),
  DatabaseSync = null,
  forceCompress = false,
  recordLedger = true,
  ledgerPath = null,
  minBytes = 0,
  minTokensSaved = 0,
  retentionDays = 30
} = {}) {
  const safeCommand = redactSecretsPure(String(command || 'pytest')).sanitized;
  const rawStr = redactSecretsPure(String(rawOutput || '')).sanitized;
  const rawLines = rawStr.split(/\r?\n/);
  const rawBytes = Buffer.byteLength(rawStr, 'utf8');
  const rawTokens = Math.ceil(rawStr.length / 4);
  const precheck = evaluateFts5Precheck(rawStr, rawLines, rawBytes, rawTokens, {
    forceCompress,
    minBytes,
    command: safeCommand,
    exitCode,
    turnId,
    dbPath,
    homeDir,
    minTokensSaved
  });
  if (precheck.skipResult) return precheck.skipResult;

  const { resolvedDbPath, summary, summaryLines, compressedTokens, tokensSaved } = precheck;
  let db = null;
  try {
    db = openBurnoffDb(resolvedDbPath, { readOnly: false, DatabaseSync });
    if (isSqliteUnavailable(db)) {
      db = null;
      return buildUncompressedFts5Result(rawStr, rawLines, rawTokens, turnId, {
        failOpen: true,
        unavailable: true,
        reason: 'sqlite_unavailable',
        minNodeVersion: '22.13.0'
      });
    }
    persistFts5ToolLogRow(db, { sessionId, turnId, command: safeCommand, exitCode, rawStr, retentionDays });
    const reductionPct = rawTokens > 0 ? Number(((tokensSaved / rawTokens) * 100).toFixed(1)) : 0;
    maybeRecordFts5LedgerSavings({
      recordLedger,
      tokensSaved,
      DatabaseSync,
      sessionId,
      turnId,
      command: safeCommand,
      rawLines,
      summaryLines,
      homeDir,
      ledgerPath
    });
    return {
      compressed: true,
      failOpen: false,
      dbPath: resolvedDbPath,
      output: summary,
      lineCount: summaryLines.length,
      rawLineCount: rawLines.length,
      rawTokens,
      compressedTokens,
      tokensSaved,
      reductionPct,
      turnId: String(turnId),
      queryHandle: `npx burnoff search ${turnId} "<keyword>"`,
      recallCommand: `npx burnoff search ${turnId} "<keyword>"`
    };
  } catch (err) {
    return buildUncompressedFts5Result(rawStr, rawLines, rawTokens, turnId, {
      failOpen: true,
      error: String(err?.message || err)
    });
  } finally {
    try {
      if (db) db.close();
    } catch (closeErr) {
      noteSuppressed('fts5:closeCompressDb', closeErr);
    }
  }
}

export async function compressCliOutputFts5(options = {}) {
  return compressCliOutputFts5Sync(options);
}

export async function compressToolOutputWithFts5(options = {}) {
  return compressCliOutputFts5Sync(options);
}

/**
 * Prunes FTS5 `tool_logs` entries older than `retentionDays` at most once per 24 hours.
 * Defers synchronous `VACUUM` by default unless `options.allowVacuum` (or `options.force` when
 * `allowVacuum` is omitted) is true; live `PostToolUse` writes mark `vacuum_needed=1` for `doctor --gc`.
 */
export function pruneExpiredFts5LogsSync(db, nowMs = Date.now(), retentionDays = 30, options = {}) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    return { skipped: true, deletedRows: 0, vacuumed: false, vacuumPending: false };
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS tool_logs_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  const metaRow = db.prepare("SELECT value FROM tool_logs_meta WHERE key = 'last_prune_ms'").get();
  const lastPruneMs = metaRow ? Number(metaRow.value) : 0;
  if (!options.force && Number.isFinite(lastPruneMs) && lastPruneMs > 0 && nowMs - lastPruneMs < 86_400_000) {
    return { skipped: true, deletedRows: 0, vacuumed: false, vacuumPending: false };
  }

  const vacuumRow = db.prepare("SELECT value FROM tool_logs_meta WHERE key = 'vacuum_needed'").get();
  const prevVacuumNeeded = vacuumRow?.value === '1';

  const cutoffMs = nowMs - Math.max(1, Number(retentionDays || 30)) * 86_400_000;
  const cutoffIso = new Date(cutoffMs).toISOString();
  const res = db.prepare('DELETE FROM tool_logs WHERE created_at < ?').run(cutoffIso);
  const deletedRows = Number(res?.changes || 0);

  db.prepare("INSERT OR REPLACE INTO tool_logs_meta (key, value) VALUES ('last_prune_ms', ?)").run(String(nowMs));

  const allowVacuum = options.allowVacuum !== undefined ? Boolean(options.allowVacuum) : Boolean(options.force);
  const needsVacuum = deletedRows >= 500 || prevVacuumNeeded;
  let vacuumed = false;
  if (allowVacuum && needsVacuum) {
    db.exec('VACUUM');
    vacuumed = true;
    db.prepare("INSERT OR REPLACE INTO tool_logs_meta (key, value) VALUES ('vacuum_needed', '0')").run();
  } else if (!allowVacuum && deletedRows >= 500) {
    db.prepare("INSERT OR REPLACE INTO tool_logs_meta (key, value) VALUES ('vacuum_needed', '1')").run();
  }

  const vacuumPending = !vacuumed && needsVacuum;
  return { skipped: false, deletedRows, vacuumed, vacuumPending, cutoffIso };
}

export async function searchToolLogsFts5(
  dbPath,
  { turnId = '', keyword = '', limit = 10, homeDir = null, DatabaseSync = null } = {}
) {
  const resolvedDbPath = dbPath || getDefaultToolLogsDbPath(homeDir);
  const legacyFallback = detectLegacyFallbackDb(resolvedDbPath);
  const hasSqlite = Boolean(DatabaseSync || getDatabaseSyncClass());
  if (!hasSqlite) {
    return {
      hits: [],
      matchedLines: [],
      unavailable: true,
      reason: 'sqlite_unavailable',
      minNodeVersion: '22.13.0',
      ...(legacyFallback.exists ? { legacyFallbackPath: legacyFallback.path } : {})
    };
  }
  if (!fs.existsSync(resolvedDbPath)) {
    return {
      hits: [],
      matchedLines: [],
      ...(legacyFallback.exists ? { legacyFallbackPath: legacyFallback.path } : {})
    };
  }

  let db = null;
  try {
    db = openBurnoffDb(resolvedDbPath, { readOnly: true, DatabaseSync });
    if (isSqliteUnavailable(db)) {
      db = null;
      return {
        hits: [],
        matchedLines: [],
        unavailable: true,
        reason: 'sqlite_unavailable',
        minNodeVersion: '22.13.0',
        ...(legacyFallback.exists ? { legacyFallbackPath: legacyFallback.path } : {})
      };
    }
    const cleanKeyword = String(keyword || '')
      .replace(/[^A-Za-z0-9_./:-]/g, ' ')
      .trim();
    const maxLimit = Math.max(1, Number(limit) || 10);
    const cleanTurnId = turnId ? String(turnId) : '';

    let rows = [];
    if (cleanKeyword) {
      const ftsToken = cleanKeyword
        .split(/\s+/)
        .filter(Boolean)
        .map((t) => `"${t}"`)
        .join(' AND ');
      if (cleanTurnId) {
        rows = db
          .prepare(
            `
          SELECT session_id AS sessionId, turn_id AS turnId, command, exit_code AS exitCode, raw_output AS rawOutput, created_at AS createdAt
          FROM tool_logs
          WHERE turn_id = ? AND tool_logs MATCH ?
          LIMIT ?
        `
          )
          .all(cleanTurnId, ftsToken, maxLimit);
      } else {
        rows = db
          .prepare(
            `
          SELECT session_id AS sessionId, turn_id AS turnId, command, exit_code AS exitCode, raw_output AS rawOutput, created_at AS createdAt
          FROM tool_logs
          WHERE tool_logs MATCH ?
          LIMIT ?
        `
          )
          .all(ftsToken, maxLimit);
      }
    } else if (cleanTurnId) {
      rows = db
        .prepare(
          `
        SELECT session_id AS sessionId, turn_id AS turnId, command, exit_code AS exitCode, raw_output AS rawOutput, created_at AS createdAt
        FROM tool_logs
        WHERE turn_id = ?
        LIMIT ?
      `
        )
        .all(cleanTurnId, maxLimit);
    } else {
      rows = db
        .prepare(
          `
        SELECT session_id AS sessionId, turn_id AS turnId, command, exit_code AS exitCode, raw_output AS rawOutput, created_at AS createdAt
        FROM tool_logs
        LIMIT ?
      `
        )
        .all(maxLimit);
    }

    const matchedLines = [];
    const kwLower = String(keyword || '').toLowerCase();
    for (const r of rows) {
      const lines = String(r.rawOutput || '').split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (!kwLower || lines[i].toLowerCase().includes(kwLower)) {
          matchedLines.push({
            turnId: r.turnId,
            lineNumber: i + 1,
            text: lines[i],
            source: 'tool_logs'
          });
          if (matchedLines.length >= 25) break;
        }
      }
      if (matchedLines.length >= 25) break;
    }

    return { hits: rows, matchedLines };
  } catch (err) {
    void err; // ignore: search failure returns empty hits
    return { hits: [], matchedLines: [] };
  } finally {
    try {
      if (db) db.close();
    } catch (closeErr) {
      noteSuppressed('fts5:closeCompressDb', closeErr);
    }
  }
}

export function getFts5CompressionStats(dbPath = null, { DatabaseSync = null, homeDir = null } = {}) {
  const resolvedDbPath = dbPath || getDefaultToolLogsDbPath(homeDir);
  const hasSqlite = Boolean(DatabaseSync || getDatabaseSyncClass());
  if (!hasSqlite) {
    return {
      active: false,
      unavailable: true,
      reason: 'sqlite_unavailable',
      minNodeVersion: '22.13.0',
      logCount: 0,
      savedTokens: 0,
      formattedSavedK: '0.0k'
    };
  }
  if (!fs.existsSync(resolvedDbPath)) {
    return { active: true, logCount: 0, savedTokens: 0, formattedSavedK: '0.0k' };
  }

  let db = null;
  try {
    db = openBurnoffDb(resolvedDbPath, { readOnly: true, DatabaseSync });
    if (isSqliteUnavailable(db)) {
      db = null;
      return {
        active: false,
        unavailable: true,
        reason: 'sqlite_unavailable',
        minNodeVersion: '22.13.0',
        logCount: 0,
        savedTokens: 0,
        formattedSavedK: '0.0k'
      };
    }
    const row = db
      .prepare(
        `
      SELECT count(*) as count, coalesce(sum(length(raw_output)), 0) as totalBytes
      FROM tool_logs
    `
      )
      .get();

    const count = Number(row?.count || 0);
    const totalBytes = Number(row?.totalBytes || 0);
    const rawTokensEst = Math.ceil(totalBytes / 4);
    const summaryTokensEst = count * 300;
    const savedTokens = Math.max(0, rawTokensEst - summaryTokensEst);
    const formattedSavedK = `${(savedTokens / 1000).toFixed(1)}k`;

    return { active: true, logCount: count, savedTokens, formattedSavedK };
  } catch (err) {
    noteSuppressed('fts5:getStats', err);
    return { active: true, logCount: 0, savedTokens: 0, formattedSavedK: '0.0k' };
  } finally {
    try {
      if (db) db.close();
    } catch (closeErr) {
      noteSuppressed('fts5:closeCompressDb', closeErr);
    }
  }
}

export default {
  FTS5_COMPRESSOR_CONSTANTS,
  getDefaultToolLogsDbPath,
  isCompressibleCliCommand,
  classifyShellPostToolPolicy,
  classifyCliCommandFamily,
  buildDeterministicSummary,
  compressCliOutputFts5Sync,
  compressCliOutputFts5,
  compressToolOutputWithFts5,
  pruneExpiredFts5LogsSync,
  searchToolLogsFts5,
  getFts5CompressionStats
};
