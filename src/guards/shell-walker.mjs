/**
 * @file src/guards/shell-walker.mjs
 * Shared shell command parser & walker for DET-01, DET-02, and DET-07.
 * Zero external dependencies.
 */

export const MAX_WALK_INPUT_CHARS = 32_768;
export const MAX_WALK_INVOCATIONS = 256;

export function normalizeShellCommandInput(command) {
  if (Array.isArray(command)) {
    return command
      .map((part) => {
        const s = String(part ?? '');
        if (!s) return '""';
        if (/[\s"'\\$`;&|<>(){}]/.test(s)) {
          return `'${s.replace(/'/g, `'\\''`)}'`;
        }
        return s;
      })
      .join(' ')
      .trim();
  }
  return String(command || '').trim();
}

export function detectPowerShellSyntax(toolName = 'Bash', command = '') {
  if (/^(?:PowerShell|pwsh)$/i.test(String(toolName || ''))) {
    return true;
  }
  const str = String(command || '');
  return /(?:^|[;|&\r\n]\s*)&\s*['"A-Za-z0-9_.\\/]|(?:\$env:[A-Za-z_])|(?:`--|`-[A-Za-z])/i.test(str);
}

/**
 * Returns true when a shell token represents a Windows backslash path (`C:\...`, `\\server\...`, `.\...`, `..\...`).
 */
export function isWindowsPathToken(token = '') {
  const s = String(token || '')
    .trim()
    .replace(/^['"]|['"]$/g, '');
  return /^(?:[A-Za-z]:\\|\\\\|\.\.?\\)/.test(s);
}

export function isWindowsCommandContext(toolName = 'Bash', command = '') {
  if (process.platform === 'win32') return true;
  if (/^(?:run_command|PowerShell|pwsh|cmd(?:\.exe)?)$/i.test(String(toolName || '').trim())) {
    return true;
  }
  const str = String(command || '');
  return (
    /(?:^|[\s"'=])(?:[A-Za-z]:\\|\.\\|\.\.\\|\\\\)/.test(str) ||
    /\b(?:Get-Content|Remove-Item|Set-Content|Copy-Item|Move-Item)\b/i.test(str)
  );
}

function unescapePosixToken(token = '') {
  const str = String(token || '');
  let out = '';
  let quoteChar = null;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (quoteChar === "'") {
      if (ch === "'") quoteChar = null;
      else out += ch;
    } else if (quoteChar === '"') {
      if (ch === '\\' && i + 1 < str.length && ['"', '\\', '$', '`'].includes(str[i + 1])) {
        out += str[i + 1];
        i += 1;
      } else if (ch === '"') {
        quoteChar = null;
      } else {
        out += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quoteChar = ch;
    } else if (ch === '\\' && i + 1 < str.length) {
      out += str[i + 1];
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Tokenizes a shell command line into tokens while preserving quoted strings as single tokens.
 * Supports both POSIX backslash escapes and PowerShell backtick escapes / `&` call operator.
 * When `preserveWindowsBackslash === 'auto'`, Windows drive/UNC/relative paths preserve `\` per token.
 */
function tokenizeShellSegment(commandSegment = '', options = {}) {
  const tokens = [];
  const str = String(commandSegment || '').trim();
  const isPowerShell = Boolean(options?.isPowerShell);
  const preserveSetting = options?.preserveWindowsBackslash ?? isPowerShell;
  let current = '';
  let quoteChar = null;

  const shouldPreserveBackslashAt = (idx) => {
    if (preserveSetting === true) return true;
    if (preserveSetting !== 'auto') return false;
    // Preserve backslashes inside Windows drive (`C:\`), UNC (`\\`), or relative (`.\`, `..\`) tokens
    const rest = str.slice(idx);
    if (current === '' && /^(?:\\\\|\.\.?\\|[A-Za-z]:\\)/.test(rest)) return true;
    if (/^(?:\.\.?|[A-Za-z]:)$/.test(current) && str[idx] === '\\') return true;
    return isWindowsPathToken(current);
  };

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quoteChar === "'") {
      if (ch === "'") {
        if (isPowerShell && str[i + 1] === "'") {
          current += "'";
          i += 1;
        } else {
          quoteChar = null;
        }
      } else {
        current += ch;
      }
    } else if (quoteChar === '"') {
      if (isPowerShell && ch === '`' && i + 1 < str.length) {
        const next = str[i + 1];
        current += next === 'n' ? '\n' : next === 'r' ? '\r' : next === 't' ? '\t' : next;
        i += 1;
      } else if (
        !isPowerShell &&
        !shouldPreserveBackslashAt(i) &&
        ch === '\\' &&
        i + 1 < str.length &&
        ['"', '\\', '$', '`'].includes(str[i + 1])
      ) {
        current += str[i + 1];
        i += 1;
      } else if (ch === '\\' && str[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === '"') {
        quoteChar = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quoteChar = ch;
    } else if (isPowerShell && ch === '`' && i + 1 < str.length) {
      const next = str[i + 1];
      current += next === 'n' ? '\n' : next === 'r' ? '\r' : next === 't' ? '\t' : next;
      i += 1;
    } else if (!isPowerShell && !shouldPreserveBackslashAt(i) && ch === '\\' && i + 1 < str.length) {
      current += str[i + 1];
      i += 1;
    } else if (current.length === 0 && ch === '&' && str[i + 1] !== '&' && str[i + 1] !== '>') {
      tokens.push('&');
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function scanBalancedParens(str = '', openParenIdx = 0) {
  let depth = 1;
  let j = openParenIdx + 1;
  let innerQuote = null;
  while (j < str.length && depth > 0) {
    const c = str[j];
    if (innerQuote === "'") {
      if (c === "'") innerQuote = null;
    } else if (innerQuote === '"') {
      if (c === '\\' && j + 1 < str.length) {
        j += 1;
      } else if (c === '"') {
        innerQuote = null;
      }
    } else if (c === "'" || c === '"') {
      innerQuote = c;
    } else if (c === '(') {
      depth += 1;
    } else if (c === ')') {
      depth -= 1;
      if (depth === 0) break;
    }
    j += 1;
  }
  if (depth !== 0) return null;
  return { inner: str.slice(openParenIdx + 1, j).trim(), closeIdx: j };
}

export function extractCommandSubstitutions(commandLine = '', options = {}) {
  const extracted = [];
  const str = String(commandLine || '');
  const isPowerShell = Boolean(options?.isPowerShell);
  let quoteChar = null;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quoteChar === "'") {
      if (ch === "'") quoteChar = null;
      continue;
    }
    if (quoteChar === '"') {
      if ((ch === '\\' || (isPowerShell && ch === '`')) && i + 1 < str.length) {
        i += 1;
        continue;
      }
      if (ch === '"') {
        quoteChar = null;
        continue;
      }
    } else if (ch === "'" || ch === '"') {
      quoteChar = ch;
      continue;
    } else if ((ch === '\\' || (isPowerShell && ch === '`')) && i + 1 < str.length) {
      i += 1;
      continue;
    }

    if (ch === '$' && str[i + 1] === '(') {
      const paren = scanBalancedParens(str, i + 1);
      if (paren) {
        if (paren.inner) extracted.push(paren.inner);
        i = paren.closeIdx;
      }
      continue;
    }

    if (!quoteChar && !isPowerShell && (ch === '<' || ch === '>') && str[i + 1] === '(') {
      const paren = scanBalancedParens(str, i + 1);
      if (paren) {
        if (paren.inner) extracted.push(paren.inner);
        i = paren.closeIdx;
      }
      continue;
    }

    if (!isPowerShell && ch === '`') {
      let j = i + 1;
      while (j < str.length) {
        if (str[j] === '\\' && j + 1 < str.length) {
          j += 2;
          continue;
        }
        if (str[j] === '`') break;
        j += 1;
      }
      if (j < str.length && str[j] === '`') {
        const inner = str.slice(i + 1, j).trim();
        if (inner && !inner.startsWith('-')) {
          extracted.push(inner);
        }
        i = j;
      }
    }
  }

  return extracted;
}

function splitCommandSegmentsWithMeta(commandLine = '', options = {}) {
  const segments = [];
  const str = String(commandLine || '');
  const isPowerShell = Boolean(options?.isPowerShell);
  const splitPipes = options?.splitPipes !== false;
  let current = '';
  let quoteChar = null;
  let subshellDepth = 0;

  const pushSeg = (pipedToNext = false) => {
    const trimmed = current.trim();
    if (trimmed) {
      segments.push({ text: trimmed, pipedToNext });
    }
    current = '';
  };

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quoteChar === "'") {
      current += ch;
      if (ch === "'") {
        if (isPowerShell && str[i + 1] === "'") {
          current += "'";
          i += 1;
        } else {
          quoteChar = null;
        }
      }
      continue;
    }
    if (quoteChar === '"') {
      current += ch;
      if ((ch === '\\' || (isPowerShell && ch === '`')) && i + 1 < str.length) {
        current += str[i + 1];
        i += 1;
      } else if (ch === '"') {
        quoteChar = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quoteChar = ch;
      current += ch;
      continue;
    }

    if ((ch === '\\' || (isPowerShell && ch === '`')) && i + 1 < str.length) {
      current += ch + str[i + 1];
      i += 1;
      continue;
    }

    if (ch === '$' && str[i + 1] === '(') {
      subshellDepth += 1;
      current += '$(';
      i += 1;
      continue;
    }
    if (subshellDepth > 0) {
      if (ch === '(') subshellDepth += 1;
      else if (ch === ')') subshellDepth -= 1;
      current += ch;
      continue;
    }

    if (ch === ';' || ch === '\n' || ch === '\r') {
      pushSeg(false);
      continue;
    }

    if ((ch === '&' && str[i + 1] === '&') || (ch === '|' && str[i + 1] === '|')) {
      pushSeg(false);
      i += 1;
      continue;
    }

    if (ch === '|' && splitPipes) {
      pushSeg(true);
      if (str[i + 1] === '&') i += 1;
      continue;
    }

    const prevChar = i > 0 ? str[i - 1] : '';
    const nextChar = i + 1 < str.length ? str[i + 1] : '';
    if (
      splitPipes &&
      ch === '&' &&
      current.trim().length > 0 &&
      prevChar !== '>' &&
      prevChar !== '<' &&
      nextChar !== '>' &&
      nextChar !== '&'
    ) {
      pushSeg(false);
      continue;
    }

    current += ch;
  }

  pushSeg(false);
  return segments;
}

function countUnquotedParenBalance(str = '', options = {}) {
  const isPowerShell = Boolean(options?.isPowerShell);
  let balance = 0;
  let quoteChar = null;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (quoteChar === "'") {
      if (ch === "'") {
        if (isPowerShell && str[i + 1] === "'") i += 1;
        else quoteChar = null;
      }
      continue;
    }
    if (quoteChar === '"') {
      if ((ch === '\\' || (isPowerShell && ch === '`')) && i + 1 < str.length) {
        i += 1;
      } else if (ch === '"') {
        quoteChar = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quoteChar = ch;
      continue;
    }
    if ((ch === '\\' || (isPowerShell && ch === '`')) && i + 1 < str.length) {
      i += 1;
      continue;
    }
    if (ch === '(') balance += 1;
    else if (ch === ')') balance -= 1;
  }
  return balance;
}

function stripOuterGroupTokens(segment = '', options = {}) {
  let cur = String(segment || '').trim();
  let changed = false;
  for (let pass = 0; pass < 8 && cur; pass += 1) {
    let didStep = false;
    if (cur.startsWith('(')) {
      cur = cur.slice(1).trimStart();
      didStep = true;
    } else if (cur === '{') {
      cur = '';
      didStep = true;
    } else if (cur.startsWith('{') && /\s/.test(cur[1] || '')) {
      cur = cur.slice(1).trimStart();
      didStep = true;
    }

    if (cur === '}') {
      cur = '';
      didStep = true;
    } else if (cur.endsWith(')') && countUnquotedParenBalance(cur, options) < 0) {
      cur = cur.slice(0, -1).trimEnd();
      didStep = true;
    } else if (/[\s;]\}$/.test(cur)) {
      cur = cur.slice(0, -1).trimEnd();
      didStep = true;
    }

    if (!didStep) break;
    changed = true;
  }
  return { text: cur, changed };
}

function expandGroupedSegmentsWithMeta(commandLine = '', options = {}) {
  const queue = splitCommandSegmentsWithMeta(commandLine, options).map((s) => ({ ...s, depth: 0 }));
  const out = [];
  while (queue.length > 0) {
    const item = queue.shift();
    const { text, changed } = stripOuterGroupTokens(item.text, options);
    if (!text) continue;
    if (changed && item.depth < 6) {
      const subSegments = splitCommandSegmentsWithMeta(text, options);
      if (subSegments.length > 1 || (subSegments.length === 1 && subSegments[0].text !== item.text)) {
        for (let i = subSegments.length - 1; i >= 0; i -= 1) {
          const isLastSub = i === subSegments.length - 1;
          queue.unshift({
            text: subSegments[i].text,
            pipedToNext: isLastSub ? item.pipedToNext || subSegments[i].pipedToNext : subSegments[i].pipedToNext,
            depth: item.depth + 1
          });
        }
        continue;
      }
    }
    out.push({ text, pipedToNext: item.pipedToNext });
  }
  return out;
}

export function expandGroupedSegments(commandLine = '', options = {}) {
  return expandGroupedSegmentsWithMeta(commandLine, options).map((s) => s.text);
}

/**
 * Strips heredoc bodies from a multi-line script and returns `{ cleanedCommand, heredocs }`
 * where each heredoc entry maps to the line index where `<<TAG` appeared.
 */
function extractHeredocs(commandText = '') {
  const str = String(commandText || '');
  if (!str.includes('<<') || !str.includes('\n')) {
    return { cleanedCommand: str, heredocsByLine: new Map() };
  }
  const lines = str.split(/\r?\n/);
  const keptLines = [];
  const heredocsByLine = new Map();
  let active = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (active) {
      const checkLine = active.stripTabs ? line.replace(/^\t+/, '') : line;
      if (checkLine === active.tag) {
        const list = heredocsByLine.get(active.headerLineIdx) || [];
        list.push({ tag: active.tag, body: active.bodyLines.join('\n') });
        heredocsByLine.set(active.headerLineIdx, list);
        active = null;
      } else {
        active.bodyLines.push(line);
      }
      continue;
    }

    const headerIdx = keptLines.length;
    keptLines.push(line);
    // Match `<<EOF`, `<<-EOF`, `<<'EOF'`, `<<"EOF"` (not `<<<` here-strings)
    const m = line.match(/(?:^|[^<])<<(-?)\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][A-Za-z0-9_.-]*))/);
    if (m) {
      const tag = m[2] ?? m[3] ?? m[4];
      if (tag) {
        active = {
          tag,
          stripTabs: m[1] === '-',
          headerLineIdx: headerIdx,
          bodyLines: []
        };
      }
    }
  }

  if (active) {
    // Unterminated heredoc: still capture body so shells can be checked and non-shells skipped
    const list = heredocsByLine.get(active.headerLineIdx) || [];
    list.push({ tag: active.tag, body: active.bodyLines.join('\n') });
    heredocsByLine.set(active.headerLineIdx, list);
  }

  return { cleanedCommand: keptLines.join('\n'), heredocsByLine };
}

const CONTROL_FLOW_KEYWORDS = new Set([
  'if',
  'then',
  'elif',
  'else',
  'fi',
  'while',
  'until',
  'do',
  'done',
  'case',
  'esac',
  '{',
  '}',
  '!',
  'function'
]);

const WRAPPER_OPT_SPECS = new Map([
  [
    'sudo',
    {
      flagsWithArg: new Set([
        '-u',
        '-g',
        '-C',
        '-p',
        '-r',
        '-t',
        '-h',
        '-U',
        '--user',
        '--group',
        '--prompt',
        '--role',
        '--type',
        '--host',
        '--other-user',
        '--close-from'
      ]),
      takesEnvAssignments: true
    }
  ],
  ['doas', { flagsWithArg: new Set(['-u', '-C']) }],
  ['command', { flagsWithArg: new Set() }],
  ['builtin', { flagsWithArg: new Set() }],
  ['exec', { flagsWithArg: new Set(['-a']) }],
  ['nohup', { flagsWithArg: new Set() }],
  ['setsid', { flagsWithArg: new Set() }],
  [
    'env',
    { flagsWithArg: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']), takesEnvAssignments: true }
  ],
  ['nice', { flagsWithArg: new Set(['-n', '--adjustment']) }],
  [
    'ionice',
    { flagsWithArg: new Set(['-c', '--class', '-n', '--classdata', '-p', '--pid', '-P', '--pgid', '-u', '--uid']) }
  ],
  ['time', { flagsWithArg: new Set(['-f', '--format', '-o', '--output']) }],
  ['timeout', { flagsWithArg: new Set(['-k', '--kill-after', '-s', '--signal']), positionalPrefixCount: 1 }],
  ['stdbuf', { flagsWithArg: new Set(['-i', '--input', '-o', '--output', '-e', '--error']) }],
  ['watch', { flagsWithArg: new Set(['-n', '--interval']) }],
  ['chrt', { flagsWithArg: new Set(), positionalPrefixCount: 1 }],
  ['busybox', { flagsWithArg: new Set() }]
]);

const XARGS_OPTS_WITH_ARG = new Set([
  '-I',
  '-L',
  '-n',
  '-P',
  '-d',
  '-E',
  '-s',
  '-a',
  '--max-args',
  '--max-procs',
  '--delimiter',
  '--eof',
  '--replace',
  '--arg-file'
]);

const SHELL_CONSUMER_BINS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'pwsh', 'powershell', 'cmd', 'eval']);

const SPECIAL_ENV_VARS = new Set(['HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP']);
const UNRESOLVED_SENTINEL = Symbol('unresolved');

function splitEnvKeyValToken(token = '') {
  const m = String(token || '').match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s);
  if (!m) return null;
  return { key: m[1], value: m[2] };
}

function hasUnquotedBraceOrGlob(str = '') {
  return /[*?[\]{}]/.test(str);
}

/**
 * Expands literal `$NAME` / `${NAME}` references from `literalEnv` outside single quotes.
 * Unknown unquoted/double-quoted variable references mark `unresolved = true`.
 */
function expandVariablesInSegment(segment = '', literalEnv = new Map(), isPowerShell = false) {
  let out = '';
  let quoteChar = null;
  let unresolved = false;
  const unresolvedArgs = [];

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (quoteChar === "'") {
      out += ch;
      if (ch === "'") {
        if (isPowerShell && segment[i + 1] === "'") {
          out += "'";
          i += 1;
        } else {
          quoteChar = null;
        }
      }
      continue;
    }
    if (ch === '"' && quoteChar === null) {
      quoteChar = '"';
      out += ch;
      continue;
    }
    if (ch === '"' && quoteChar === '"') {
      quoteChar = null;
      out += ch;
      continue;
    }
    if ((ch === '\\' || (isPowerShell && ch === '`')) && i + 1 < segment.length) {
      out += ch + segment[i + 1];
      i += 1;
      continue;
    }
    if (ch === '$' && i + 1 < segment.length) {
      if (segment[i + 1] === '(') {
        unresolved = true;
        unresolvedArgs.push('$(...)');
        out += ch;
        continue;
      }
      const psEnvMatch = segment.slice(i).match(/^\$\{?env:([A-Za-z_][A-Za-z0-9_]*)\}?/i);
      if (psEnvMatch) {
        const psName = psEnvMatch[1];
        if (!SPECIAL_ENV_VARS.has(psName.toUpperCase())) {
          unresolved = true;
          unresolvedArgs.push(psEnvMatch[0]);
        }
        out += psEnvMatch[0];
        i += psEnvMatch[0].length - 1;
        continue;
      }
      const braced = segment[i + 1] === '{';
      const match = braced
        ? segment.slice(i + 2).match(/^([A-Za-z_][A-Za-z0-9_]*)\}/)
        : segment.slice(i + 1).match(/^([A-Za-z_][A-Za-z0-9_]*)/);
      if (match) {
        const varName = match[1];
        const rawRef = braced ? `\${${varName}}` : `$${varName}`;
        if (SPECIAL_ENV_VARS.has(varName.toUpperCase())) {
          out += rawRef;
          i += rawRef.length - 1;
          continue;
        }
        if (literalEnv.has(varName)) {
          const val = literalEnv.get(varName);
          if (val === UNRESOLVED_SENTINEL) {
            unresolved = true;
            unresolvedArgs.push(rawRef);
            out += rawRef;
          } else {
            out += String(val);
          }
          i += rawRef.length - 1;
          continue;
        }
        unresolved = true;
        unresolvedArgs.push(rawRef);
        out += rawRef;
        i += rawRef.length - 1;
        continue;
      }
    }
    out += ch;
  }

  return { text: out, unresolved, unresolvedArgs };
}

function parseRedirectTokens(tokens = []) {
  const cleanArgs = [];
  const redirects = [];
  let pending = null;

  for (const tok of tokens) {
    const s = String(tok || '').trim();
    if (!s) continue;
    if (pending) {
      redirects.push({ kind: pending, target: s.replace(/^[<>&]+/, ''), raw: s });
      pending = null;
      continue;
    }
    if (/^(?:&>>?|(?:\d*)>>?|\d*>\|)$/.test(s)) {
      pending = 'output';
      continue;
    }
    const outInline = s.match(/^(?:&>>?|(?:\d*)>>?|\d*>\|)(.+)$/);
    if (outInline && !outInline[1].startsWith('&')) {
      redirects.push({ kind: 'output', target: outInline[1].trim(), raw: s });
      continue;
    }
    if (/^<<<?$/.test(s)) {
      pending = 'heredoc';
      continue;
    }
    if (s === '<' || /^0<$/.test(s)) {
      pending = 'stdin';
      continue;
    }
    if (/^<<[^<]/.test(s)) {
      redirects.push({ kind: 'heredoc', target: '', raw: s });
      continue;
    }
    const inInline = s.match(/^(?:0?<)(.+)$/);
    if (inInline && !inInline[1].startsWith('<') && !inInline[1].startsWith('&')) {
      redirects.push({ kind: 'stdin', target: inInline[1].trim(), raw: s });
      continue;
    }
    cleanArgs.push(tok);
  }
  return { cleanArgs, redirects };
}

function tryConsumeControlFlowPrefix(tokens, idx) {
  const t = tokens[idx];
  const lower = t.toLowerCase();
  if (t !== '&' && !CONTROL_FLOW_KEYWORDS.has(lower)) return idx;
  if (lower === 'case') {
    let nextIdx = idx + 1;
    while (nextIdx < tokens.length && tokens[nextIdx].toLowerCase() !== 'in') nextIdx += 1;
    if (tokens[nextIdx]?.toLowerCase() === 'in') nextIdx += 1;
    while (nextIdx < tokens.length && !tokens[nextIdx].endsWith(')')) nextIdx += 1;
    return tokens[nextIdx]?.endsWith(')') ? nextIdx + 1 : nextIdx;
  }
  return lower === 'function' && idx + 1 < tokens.length ? idx + 2 : idx + 1;
}

function tryConsumePsEnvPrefix(tokens, idx, envAssignments) {
  const psEnv = tokens[idx].match(/^\$env:([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?$/is);
  if (!psEnv) return idx;
  let val = psEnv[2];
  let advance = 1;
  if (val === undefined && tokens[idx + 1] === '=') {
    val = tokens[idx + 2] ?? '';
    advance = 3;
  } else if (val === undefined && tokens[idx + 1]?.startsWith('=')) {
    val = tokens[idx + 1].slice(1) || (tokens[idx + 2] ?? '');
    advance = tokens[idx + 1].length > 1 ? 2 : 3;
  }
  if (val === undefined) return idx;
  envAssignments.push({ key: psEnv[1], value: val, source: 'ps_env' });
  return idx + advance;
}

function consumeControlFlowAndEnvPrefixes(tokens, literalEnv, envAssignments) {
  let idx = 0;
  while (idx < tokens.length) {
    const afterCf = tryConsumeControlFlowPrefix(tokens, idx);
    if (afterCf !== idx) {
      idx = afterCf;
      continue;
    }
    const afterPs = tryConsumePsEnvPrefix(tokens, idx, envAssignments);
    if (afterPs !== idx) {
      idx = afterPs;
      continue;
    }
    const kv = splitEnvKeyValToken(tokens[idx]);
    if (!kv) break;
    envAssignments.push({ key: kv.key, value: kv.value, source: 'inline' });
    const cleanVal = kv.value.replace(/^['"]|['"]$/g, '');
    literalEnv.set(kv.key, /\$\(|^\$/.test(cleanVal) ? UNRESOLVED_SENTINEL : cleanVal);
    idx += 1;
  }
  return idx;
}

function handleShellBuiltinStatement(tokens, idx, literalEnv, envAssignments, unresolved, unresolvedArgs) {
  const headLower = tokens[idx].toLowerCase();
  if (headLower === 'export' || headLower === 'set') {
    for (let eIdx = idx + 1; eIdx < tokens.length; eIdx += 1) {
      const kv = splitEnvKeyValToken(tokens[eIdx]);
      if (kv) {
        envAssignments.push({ key: kv.key, value: kv.value, source: headLower });
        const cleanVal = kv.value.replace(/^['"]|['"]$/g, '');
        literalEnv.set(kv.key, /\$\(|^\$/.test(cleanVal) ? UNRESOLVED_SENTINEL : cleanVal);
      }
    }
    return { binIdx: tokens.length, bin: null, rawBin: null, isXargs: false, unresolved, unresolvedArgs };
  }
  if ((headLower === 'set-item' || headLower === 'si') && tokens[idx + 1]) {
    const envPathMatch = tokens[idx + 1].match(/^env:[\\/]?([A-Za-z_][A-Za-z0-9_]*)$/i);
    if (envPathMatch) {
      envAssignments.push({ key: envPathMatch[1], value: tokens[idx + 2] ?? '', source: 'set_item' });
      return { binIdx: tokens.length, bin: null, rawBin: null, isXargs: false, unresolved, unresolvedArgs };
    }
  }
  if (headLower === 'for' && idx + 2 < tokens.length && tokens[idx + 2].toLowerCase() === 'in') {
    const loopVar = tokens[idx + 1];
    const loopVals = tokens.slice(idx + 3);
    if (loopVals.length === 1 && !/^\$|\*|\$\(/.test(loopVals[0])) {
      literalEnv.set(loopVar, loopVals[0].replace(/^['"]|['"]$/g, ''));
    } else if (loopVals.length > 0 && loopVals.every((v) => !/^\$|\$\(/.test(v))) {
      literalEnv.set(loopVar, loopVals[0].replace(/^['"]|['"]$/g, ''));
    } else {
      literalEnv.set(loopVar, UNRESOLVED_SENTINEL);
    }
    return { binIdx: tokens.length, bin: null, rawBin: null, isXargs: false, unresolved, unresolvedArgs };
  }
  return null;
}

function unwrapXargsTarget(tokens, idx, unresolvedArgs) {
  let k = idx + 1;
  while (k < tokens.length) {
    const arg = tokens[k];
    if (arg === '--') {
      k += 1;
      break;
    }
    if (XARGS_OPTS_WITH_ARG.has(arg)) {
      k += 2;
      continue;
    }
    if (arg.startsWith('-')) {
      k += 1;
      continue;
    }
    break;
  }
  if (k < tokens.length) {
    const tRaw = tokens[k];
    const tBin = tRaw
      .replace(/^.*[\\/]/, '')
      .toLowerCase()
      .replace(/\.exe$/i, '');
    return { binIdx: k, bin: tBin, rawBin: tRaw, isXargs: true, unresolved: true, unresolvedArgs };
  }
  return { binIdx: tokens.length, bin: 'echo', rawBin: 'echo', isXargs: true, unresolved: true, unresolvedArgs };
}

function advanceWrapperSpecArgs(tokens, idx, bin, spec, envAssignments) {
  let k = idx + 1;
  let positionalSkipped = 0;
  const neededPositionals = spec.positionalPrefixCount || 0;
  while (k < tokens.length) {
    const arg = tokens[k];
    if (arg === '--') return k + 1;
    if (spec.flagsWithArg.has(arg)) {
      k += 2;
      continue;
    }
    if (arg.startsWith('-')) {
      k += 1;
      continue;
    }
    if (spec.takesEnvAssignments) {
      const kv = splitEnvKeyValToken(arg);
      if (kv) {
        envAssignments.push({ key: kv.key, value: kv.value, source: `${bin}_cmd` });
        k += 1;
        continue;
      }
    }
    if (positionalSkipped < neededPositionals) {
      positionalSkipped += 1;
      k += 1;
      continue;
    }
    break;
  }
  return k;
}

function unwrapWrappersAndPrefixes(tokens, literalEnv, envAssignments) {
  const unresolved = false;
  const unresolvedArgs = [];
  let idx = consumeControlFlowAndEnvPrefixes(tokens, literalEnv, envAssignments);

  // Handle `export` / `set` / `Set-Item env:KEY VAL` / `for VAR in ...`
  if (idx < tokens.length) {
    const builtinRes = handleShellBuiltinStatement(tokens, idx, literalEnv, envAssignments, unresolved, unresolvedArgs);
    if (builtinRes) return builtinRes;
  }

  // Unwrap chained wrappers (`sudo`, `timeout`, `nice`, `env`, `doas`, `busybox`, ...)
  while (idx < tokens.length) {
    const rawBin = tokens[idx];
    const bin = rawBin
      .replace(/^.*[\\/]/, '')
      .toLowerCase()
      .replace(/\.exe$/i, '');
    const spec = WRAPPER_OPT_SPECS.get(bin);
    if (!spec) {
      if (bin === 'xargs') {
        return unwrapXargsTarget(tokens, idx, unresolvedArgs);
      }
      return { binIdx: idx, bin, rawBin, isXargs: false, unresolved, unresolvedArgs };
    }
    idx = advanceWrapperSpecArgs(tokens, idx, bin, spec, envAssignments);
  }

  return { binIdx: idx, bin: null, rawBin: null, isXargs: false, unresolved, unresolvedArgs };
}

function makeUnresolvedEntry(via, depth, rawSegment) {
  return {
    bin: null,
    rawBin: null,
    args: [],
    altArgs: [],
    rawArgs: [],
    rawTokens: [],
    redirects: [],
    envAssignments: [],
    depth,
    via,
    unresolved: true,
    unresolvedArgs: [],
    pipedTo: null,
    rawSegment
  };
}

function peekPipedTargetBin(nextSeg, literalEnv, isPowerShell, preserveWinSetting) {
  if (!nextSeg?.text) return null;
  const expanded = expandVariablesInSegment(nextSeg.text, new Map(literalEnv), isPowerShell);
  const rawTokens = tokenizeShellSegment(expanded.text, {
    isPowerShell,
    preserveWindowsBackslash: preserveWinSetting
  });
  if (rawTokens.length === 0) return null;
  return unwrapWrappersAndPrefixes(rawTokens, new Map(literalEnv), []).bin || null;
}

function resolveNestedShellSpec(unwrapped, cleanArgs, rawArgs) {
  const bin = unwrapped.bin || '';
  if (bin === 'eval' && cleanArgs.length > 0) {
    return { cmd: cleanArgs.join(' '), toolName: 'Bash' };
  }
  if (['bash', 'sh', 'zsh', 'dash', 'ash', 'ksh'].includes(bin)) {
    const cPos = rawArgs.findIndex((t) => t === '-c' || /^-[a-zA-Z]*c$/.test(t));
    return cPos !== -1 && rawArgs[cPos + 1] ? { cmd: rawArgs[cPos + 1], toolName: 'Bash' } : null;
  }
  if (bin === 'cmd') {
    const cPos = rawArgs.findIndex((t) => /^\/[ck]$/i.test(String(t || '')));
    return cPos !== -1 && cPos + 1 < rawArgs.length
      ? { cmd: rawArgs.slice(cPos + 1).join(' '), toolName: 'cmd' }
      : null;
  }
  if (['powershell', 'pwsh'].includes(bin)) {
    const cPos = rawArgs.findIndex((t) => /^-(?:c|command)$/i.test(String(t || '')));
    return cPos !== -1 && cPos + 1 < rawArgs.length
      ? { cmd: rawArgs.slice(cPos + 1).join(' '), toolName: 'PowerShell' }
      : null;
  }
  return null;
}

function buildWalkedCommandEntry(segItem, segIdx, segments, literalEnv, isPowerShell, preserveWinSetting, depth, via) {
  const expanded = expandVariablesInSegment(segItem.text, literalEnv, isPowerShell);
  const rawTokens = tokenizeShellSegment(expanded.text, {
    isPowerShell,
    preserveWindowsBackslash: preserveWinSetting
  });
  if (rawTokens.length === 0) return null;

  const envAssignments = [];
  const unwrapped = unwrapWrappersAndPrefixes(rawTokens, literalEnv, envAssignments);
  const rawArgs = unwrapped.bin ? rawTokens.slice(unwrapped.binIdx + 1) : [];
  const { cleanArgs, redirects } = parseRedirectTokens(rawArgs);
  const altArgs = !isPowerShell
    ? cleanArgs.map((t) => (t.includes('\\') && !/^(?:[A-Za-z]:\\|\\\\)/.test(t) ? unescapePosixToken(t) : t))
    : cleanArgs;
  const pipedTo = segItem.pipedToNext
    ? peekPipedTargetBin(segments[segIdx + 1], literalEnv, isPowerShell, preserveWinSetting)
    : null;

  return {
    unwrapped,
    cleanArgs,
    rawArgs,
    entry: {
      bin: unwrapped.bin,
      rawBin: unwrapped.rawBin,
      args: cleanArgs,
      altArgs,
      rawArgs,
      rawTokens: unwrapped.bin ? rawTokens.slice(unwrapped.binIdx) : rawTokens,
      redirects,
      envAssignments,
      depth,
      via: unwrapped.isXargs ? 'xargs' : via,
      unresolved: expanded.unresolved || unwrapped.unresolved,
      unresolvedArgs: [...expanded.unresolvedArgs, ...unwrapped.unresolvedArgs],
      pipedTo,
      rawSegment: segItem.text
    }
  };
}

function resolvePreserveWinSetting(isPowerShell, toolName, cleanedCommand) {
  if (isPowerShell || /^(?:cmd(?:\.exe)?|run_command)$/i.test(toolName)) return true;
  return isWindowsCommandContext(toolName, cleanedCommand) ? 'auto' : false;
}

function* walkLineBlock(block, state) {
  const { isPowerShell, preserveWinSetting, literalEnv, depth, via, budget, maxDepth, maxInputChars } = state;
  const segments = expandGroupedSegmentsWithMeta(block.line, { isPowerShell });
  let blockConsumerIsShell = false;

  for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
    if (budget.capped) return;
    if (budget.remaining <= 0) {
      budget.capped = true;
      yield makeUnresolvedEntry('step-cap', depth, segments[segIdx].text);
      return;
    }
    const built = buildWalkedCommandEntry(
      segments[segIdx],
      segIdx,
      segments,
      literalEnv,
      isPowerShell,
      preserveWinSetting,
      depth,
      via
    );
    if (!built) continue;
    if (built.unwrapped.bin && SHELL_CONSUMER_BINS.has(built.unwrapped.bin)) {
      blockConsumerIsShell = true;
    }
    budget.remaining -= 1;
    yield built.entry;

    const nested = resolveNestedShellSpec(built.unwrapped, built.cleanArgs, built.rawArgs);
    if (nested) {
      yield* walkCommands(nested.cmd, {
        toolName: nested.toolName,
        maxDepth,
        maxInputChars,
        _budget: budget,
        _depth: depth + 1,
        _via: 'nested-shell',
        _literalEnv: new Map(literalEnv)
      });
    }
  }

  if (block.heredocs.length > 0 && blockConsumerIsShell && !budget.capped) {
    for (const hd of block.heredocs) {
      yield* walkCommands(hd.body, {
        toolName: isPowerShell ? 'PowerShell' : 'Bash',
        maxDepth,
        maxInputChars,
        _budget: budget,
        _depth: depth + 1,
        _via: 'heredoc',
        _literalEnv: new Map(literalEnv)
      });
    }
  }
}

/**
 * Generator yielding normalized command invocations across substitutions, pipes/chains,
 * control-flow keywords, wrappers (`sudo`/`timeout`/`nice`/`env`/`doas`/`busybox`/`xargs`),
 * nested shells (`sh -c`/`cmd /c`/`powershell -c`/`eval`), and heredocs.
 */
export function* walkCommands(commandLine, options = {}) {
  const toolName = String(options.toolName || 'Bash');
  const maxDepth = Number.isInteger(options.maxDepth) ? options.maxDepth : 4;
  const maxInputChars = Number.isInteger(options.maxInputChars) ? options.maxInputChars : MAX_WALK_INPUT_CHARS;
  const budget = options._budget || {
    remaining: Number.isInteger(options.maxInvocations) ? options.maxInvocations : MAX_WALK_INVOCATIONS,
    capped: false
  };
  const depth = Number.isInteger(options._depth) ? options._depth : 0;
  const via = options._via || 'direct';
  const literalEnv = options._literalEnv || new Map(Object.entries(options.env || {}));
  const rawStr = normalizeShellCommandInput(commandLine);
  if (!rawStr || budget.capped) return;

  if (rawStr.length > maxInputChars) {
    yield makeUnresolvedEntry('length-cap', depth, rawStr.slice(0, 256));
    return;
  }
  if (depth > maxDepth) {
    yield makeUnresolvedEntry('depth-cap', depth, rawStr);
    return;
  }

  const isPowerShell = detectPowerShellSyntax(toolName, rawStr);
  const { cleanedCommand, heredocsByLine } = extractHeredocs(rawStr);
  const preserveWinSetting = resolvePreserveWinSetting(isPowerShell, toolName, cleanedCommand);

  for (const subCmd of extractCommandSubstitutions(cleanedCommand, { isPowerShell })) {
    if (budget.capped) return;
    yield* walkCommands(subCmd, {
      toolName: isPowerShell ? 'PowerShell' : toolName,
      maxDepth,
      maxInputChars,
      _budget: budget,
      _depth: depth + 1,
      _via: 'substitution',
      _literalEnv: new Map(literalEnv)
    });
  }

  const lineBlocks =
    heredocsByLine.size > 0
      ? cleanedCommand.split(/\r?\n/).map((line, lineIdx) => ({ line, heredocs: heredocsByLine.get(lineIdx) || [] }))
      : [{ line: cleanedCommand, heredocs: [] }];

  const state = { isPowerShell, preserveWinSetting, literalEnv, depth, via, budget, maxDepth, maxInputChars };
  for (const block of lineBlocks) {
    yield* walkLineBlock(block, state);
  }
}

export { unescapePosixToken, hasUnquotedBraceOrGlob };
