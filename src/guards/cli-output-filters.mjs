/**
 * @file src/guards/cli-output-filters.mjs
 * Fast (<2 ms), zero-dependency deterministic CLI output filters for common developer commands
 * (`git`, `pytest`, `jest`/`vitest`/`node --test`, `cargo`, `npm`/`pnpm`/`yarn`).
 * Preserves 100% of failure/error lines, stack frames, assertion diffs, and summary lines verbatim.
 */

const CHARS_PER_TOKEN = 4;
export const DEFAULT_INLINE_FILTER_MAX_TOKENS = 1500;
export const DEFAULT_INLINE_FILTER_MIN_SAVED_TOKENS = 80;

const ERROR_OR_SUMMARY_RE =
  /(?:^|\b)(?:ERR!|ERROR|FAIL(?:ED|URES?)?|AssertionError|SyntaxError|TypeError|ReferenceError|Traceback|panic:|error\[E\d+\]|warning:|ERESOLVE|EEXIST|ENOENT|EPERM|Summary:|Short test summary info|\d+\s+(?:failed|passed|skipped|error))/i;

function extractPrimaryCommand(command = '') {
  const tokens = String(command || '').trim().split(/\s+/).filter(Boolean);
  let idx = 0;
  while (idx < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]) || tokens[idx] === 'env' || tokens[idx] === 'sudo')) {
    idx += 1;
  }
  const bin = (tokens[idx] || '').split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
  const sub = (tokens[idx + 1] || '').toLowerCase();
  return { bin, sub, full: tokens.slice(idx).join(' ') };
}

function filterGitOutput(rawOutput = '', sub = '') {
  const lines = String(rawOutput || '').split(/\r?\n/);
  if (sub === 'diff' || sub === 'show') {
    const out = [];
    let contextStreak = 0;
    let collapsedLines = 0;
    for (const line of lines) {
      if (
        line.startsWith('diff --git ') ||
        line.startsWith('index ') ||
        line.startsWith('--- ') ||
        line.startsWith('+++ ') ||
        line.startsWith('@@ ') ||
        line.startsWith('+') ||
        line.startsWith('-')
      ) {
        if (contextStreak > 4) {
          out.push(`  [... ${contextStreak - 2} unchanged context lines omitted ...]`);
          collapsedLines += contextStreak - 2;
        }
        contextStreak = 0;
        out.push(line);
      } else {
        contextStreak += 1;
        if (contextStreak <= 2) {
          out.push(line);
        }
      }
    }
    if (contextStreak > 4) {
      out.push(`  [... ${contextStreak - 2} unchanged context lines omitted ...]`);
      collapsedLines += contextStreak - 2;
    }
    return { filtered: out.join('\n'), strategy: 'git-diff-context-trim', collapsedLines };
  }

  // git push / pull / fetch / status / log
  const out = [];
  let strippedProgress = 0;
  for (const line of lines) {
    if (
      /^(?:remote:\s*(?:Enumerating|Counting|Compressing)|Receiving objects:|Resolving deltas:|Unpacking objects:)/i.test(
        line
      )
    ) {
      strippedProgress += 1;
      continue;
    }
    out.push(line);
  }
  if (strippedProgress > 0) {
    out.unshift(`[Burnoff git filter: stripped ${strippedProgress} transfer progress lines]`);
  }
  return { filtered: out.join('\n'), strategy: 'git-progress-trim', collapsedLines: strippedProgress };
}

function filterPytestOutput(rawOutput = '') {
  const lines = String(rawOutput || '').split(/\r?\n/);
  const out = [];
  let inFailureSection = false;
  let passedCount = 0;

  for (const line of lines) {
    if (/^={3,}\s*(?:FAILURES|ERRORS|short test summary info)\s*={3,}/i.test(line)) {
      inFailureSection = true;
      out.push(line);
      continue;
    }
    if (inFailureSection) {
      out.push(line);
      continue;
    }
    if (/^\S+::\S+\s+PASSED(?:\s+\[\s*\d+%\])?$/i.test(line) || /^[.\s]+(?:\[\s*\d+%\])?$/.test(line.trim())) {
      passedCount += 1;
      continue;
    }
    if (
      /^collected\s+\d+\s+items/i.test(line) ||
      ERROR_OR_SUMMARY_RE.test(line) ||
      /^={3,}/.test(line)
    ) {
      out.push(line);
    }
  }

  if (passedCount > 0) {
    out.unshift(`[Burnoff pytest filter: ${passedCount} passing test lines/progress dots collapsed]`);
  }
  return { filtered: out.join('\n'), strategy: 'pytest-filter', collapsedLines: passedCount };
}

function filterJsTestOutput(rawOutput = '') {
  const lines = String(rawOutput || '').split(/\r?\n/);
  const out = [];
  let passedCount = 0;
  let inFailBlock = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(?:✖|FAIL\s+|●\s+|not ok\s+\d+)/i.test(trimmed)) {
      inFailBlock = true;
      out.push(line);
      continue;
    }
    if (/^(?:✔|✓|PASS\s+\S+|ok\s+\d+\s+-\s+)/.test(trimmed)) {
      inFailBlock = false;
      passedCount += 1;
      continue;
    }
    if (
      inFailBlock ||
      ERROR_OR_SUMMARY_RE.test(line) ||
      /^(?:ℹ|Test Files|Tests|Duration|Suites|pass|fail)\b/i.test(trimmed)
    ) {
      out.push(line);
    }
  }

  if (passedCount > 0) {
    out.unshift(`[Burnoff test filter: ${passedCount} passing specs collapsed]`);
  }
  return { filtered: out.join('\n'), strategy: 'js-test-filter', collapsedLines: passedCount };
}

function filterCargoOutput(rawOutput = '') {
  const lines = String(rawOutput || '').split(/\r?\n/);
  const out = [];
  let collapsed = 0;

  for (const line of lines) {
    if (
      /^\s*(?:Compiling|Checking|Downloading|Downloaded|Fresh|Locking|Updating)\s+\S+/i.test(line) ||
      /^test\s+\S+\s+\.\.\.\s+ok$/.test(line.trim())
    ) {
      collapsed += 1;
      continue;
    }
    out.push(line);
  }

  if (collapsed > 0) {
    out.unshift(`[Burnoff cargo filter: ${collapsed} build/passing-test lines collapsed]`);
  }
  return { filtered: out.join('\n'), strategy: 'cargo-filter', collapsedLines: collapsed };
}

function filterPackageManagerOutput(rawOutput = '') {
  const lines = String(rawOutput || '').split(/\r?\n/);
  const out = [];
  let collapsed = 0;

  for (const line of lines) {
    if (
      /^\s*(?:npm\s+(?:http|verb|silly|timing|notice)|added\s+\d+\s+packages?|\d+\s+packages?\s+are\s+looking\s+for\s+funding|run\s+`npm fund`|Progress:\s+resolved)/i.test(
        line
      )
    ) {
      collapsed += 1;
      continue;
    }
    out.push(line);
  }

  if (collapsed > 0) {
    out.unshift(`[Burnoff pkg filter: ${collapsed} noisy progress/funding lines collapsed]`);
  }
  return { filtered: out.join('\n'), strategy: 'pkg-filter', collapsedLines: collapsed };
}

/**
 * Applies fast deterministic inline CLI output compression when the command is recognized.
 * Returns `{ applied, output, strategy, originalTokens, filteredTokens, savedTokens, collapsedLines }`.
 */
export function applyDeterministicCliFilter(command = '', rawOutput = '', options = {}) {
  const rawStr = String(rawOutput || '');
  const originalTokens = Math.ceil(rawStr.length / CHARS_PER_TOKEN);
  if (!command || rawStr.length < 256) {
    return {
      applied: false,
      output: rawStr,
      strategy: null,
      originalTokens,
      filteredTokens: originalTokens,
      savedTokens: 0,
      collapsedLines: 0
    };
  }

  const { bin, sub, full } = extractPrimaryCommand(command);
  let res = null;
  if (bin === 'git') {
    res = filterGitOutput(rawStr, sub);
  } else if (bin === 'pytest' || (bin.startsWith('python') && /\bpytest\b/i.test(full))) {
    res = filterPytestOutput(rawStr);
  } else if (
    bin === 'jest' ||
    bin === 'vitest' ||
    (bin === 'node' && /--test\b/.test(full)) ||
    ((bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'npx') && /\b(?:test|jest|vitest)\b/i.test(full))
  ) {
    if (/\b(?:jest|vitest)\b/i.test(full) || /--test\b/.test(full) || /^\s*[✔✓✖]/m.test(rawStr) || /\bTest Files\b/.test(rawStr)) {
      res = filterJsTestOutput(rawStr);
    } else if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn') {
      res = filterPackageManagerOutput(rawStr);
    }
  } else if (bin === 'cargo') {
    res = filterCargoOutput(rawStr);
  } else if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn') {
    res = filterPackageManagerOutput(rawStr);
  }

  if (!res || !res.filtered || res.filtered.length >= rawStr.length) {
    return {
      applied: false,
      output: rawStr,
      strategy: null,
      originalTokens,
      filteredTokens: originalTokens,
      savedTokens: 0,
      collapsedLines: 0
    };
  }

  const filteredTokens = Math.ceil(res.filtered.length / CHARS_PER_TOKEN);
  const savedTokens = Math.max(0, originalTokens - filteredTokens);
  const minSaved = Number(options.minSavedTokens ?? DEFAULT_INLINE_FILTER_MIN_SAVED_TOKENS);
  if (savedTokens < minSaved) {
    return {
      applied: false,
      output: rawStr,
      strategy: res.strategy,
      originalTokens,
      filteredTokens: originalTokens,
      savedTokens: 0,
      collapsedLines: 0
    };
  }

  return {
    applied: true,
    output: res.filtered,
    strategy: res.strategy,
    originalTokens,
    filteredTokens,
    savedTokens,
    collapsedLines: res.collapsedLines || 0
  };
}

export default {
  DEFAULT_INLINE_FILTER_MAX_TOKENS,
  DEFAULT_INLINE_FILTER_MIN_SAVED_TOKENS,
  applyDeterministicCliFilter
};
