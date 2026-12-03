/**
 * @file src/guards/shell-walker.mjs
 * Shared shell command parser & walker for DET-01, DET-02, and DET-07.
 * Zero external dependencies.
 */

export const MAX_WALK_INPUT_CHARS = 32_768;
export const MAX_WALK_INVOCATIONS = 256;

const MAX_FOR_ITEMS = 32;
const WRAPPER_OPTS = new Map([
  [
    'sudo',
    {
      flags: new Set([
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
      env: true
    }
  ],
  ['doas', { flags: new Set(['-u', '-C']) }],
  ['command', { flags: new Set() }],
  ['builtin', { flags: new Set() }],
  ['exec', { flags: new Set(['-a']) }],
  ['nohup', { flags: new Set() }],
  ['setsid', { flags: new Set() }],
  [
    'env',
    {
      flags: new Set(['-u', '--unset', '-C', '--chdir']),
      splitFlag: /^(?:-[a-zA-Z]*S(.*)|--split-string(?:=(.*))?)$/,
      env: true
    }
  ],
  ['nice', { flags: new Set(['-n', '--adjustment']) }],
  ['ionice', { flags: new Set(['-c', '--class', '-n', '--classdata', '-p', '--pid', '-P', '--pgid', '-u', '--uid']) }],
  ['time', { flags: new Set(['-f', '--format', '-o', '--output']) }],
  ['timeout', { flags: new Set(['-k', '--kill-after', '-s', '--signal']), pos: 1 }],
  ['stdbuf', { flags: new Set(['-i', '--input', '-o', '--output', '-e', '--error']) }],
  ['watch', { flags: new Set(['-n', '--interval']) }],
  ['chrt', { flags: new Set(), pos: 1 }],
  ['busybox', { flags: new Set() }]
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
const SHELL_CONSUMERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'pwsh', 'powershell', 'cmd', 'eval']);
const CONTROL_KW = new Set([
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
const SPECIAL_ENV = new Set(['HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP']);
const UNRESOLVED = Symbol('unresolved');

export function normalizeShellCommandInput(command) {
  if (Array.isArray(command)) {
    return command
      .map((part) => {
        const s = String(part ?? '');
        if (!s) return '""';
        return /[\s"'\\$`;&|<>(){}]/.test(s) ? `'${s.replace(/'/g, `'\\''`)}'` : s;
      })
      .join(' ')
      .trim();
  }
  return String(command || '').trim();
}

export function detectPowerShellSyntax(toolName = 'Bash', command = '') {
  if (/^(?:PowerShell|pwsh)$/i.test(String(toolName || ''))) return true;
  const str = String(command || '');
  if (!str.includes('&') && !str.includes('`') && !str.includes('$')) return false;
  // Match PowerShell `& <cmd>` call operator (never Bash `&&` or redirections like `2>&1`), `$env:VAR`, or backtick flags
  return (
    /(?:^|[;\r\n])\s*&\s*(?=['"A-Za-z_.\\/])(?!&|>)/.test(str) ||
    /[^&<>|\d\s]\s+&\s+(?:['"]|\.\\|[A-Za-z]:\\)/.test(str) ||
    /(?:\$env:[A-Za-z_])|(?:`--|`-[A-Za-z])/i.test(str)
  );
}

export function isWindowsPathToken(token = '') {
  const s = String(token || '')
    .trim()
    .replace(/^['"]|['"]$/g, '');
  return /^(?:[A-Za-z]:\\|\\\\|\.\.?\\)/.test(s);
}

export function isWindowsCommandContext(toolName = 'Bash', command = '') {
  if (process.platform === 'win32') return true;
  if (/^(?:run_command|PowerShell|pwsh|cmd(?:\.exe)?)$/i.test(String(toolName || '').trim())) return true;
  const str = String(command || '');
  return (
    /(?:^|[\s"'=])(?:[A-Za-z]:\\|\.\\|\.\.\\|\\\\)/.test(str) ||
    /\b(?:Get-Content|Remove-Item|Set-Content|Copy-Item|Move-Item)\b/i.test(str)
  );
}

export function unescapePosixToken(token = '') {
  const str = String(token || '');
  let out = '';
  let q = null;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (q === "'") {
      if (ch === "'") q = null;
      else out += ch;
    } else if (q === '"') {
      if (ch === '\\' && i + 1 < str.length && ['"', '\\', '$', '`'].includes(str[i + 1])) {
        out += str[++i];
      } else if (ch === '"') q = null;
      else out += ch;
    } else if (ch === '"' || ch === "'") q = ch;
    else if (ch === '\\' && i + 1 < str.length) out += str[++i];
    else out += ch;
  }
  return out;
}

export function hasUnquotedBraceOrGlob(str = '') {
  return /[*?[\]{}]/.test(str);
}

function normalizeBinName(raw = '') {
  return String(raw || '')
    .replace(/^.*[\\/]/, '')
    .toLowerCase()
    .replace(/\.exe$/i, '');
}

function isAsciiAlphaCode(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isWinDrivePrefixAt(s, offset) {
  return (
    offset + 2 < s.length && isAsciiAlphaCode(s.charCodeAt(offset)) && s[offset + 1] === ':' && s[offset + 2] === '\\'
  );
}

function isCurWindowsPath(s = '') {
  if (!s) return false;
  const start = s[0] === '"' || s[0] === "'" ? 1 : 0;
  if (s.length - start < 2) return false;
  if (s[start] === '\\' && s[start + 1] === '\\') return true;
  if (s[start] === '.' && (s[start + 1] === '\\' || (s[start + 1] === '.' && s[start + 2] === '\\'))) return true;
  return isWinDrivePrefixAt(s, start);
}

function tokenizeShellSegment(segment = '', options = {}) {
  const tokens = [];
  const str = String(segment || '').trim();
  const isPs = Boolean(options?.isPowerShell);
  const preserve = options?.preserveWindowsBackslash ?? isPs;
  let cur = '';
  let curStartsWinPath = false;
  let q = null;
  const keepBs = (idx) => {
    if (preserve === true) return true;
    if (preserve !== 'auto') return false;
    if (curStartsWinPath) return true;
    if (cur === '') {
      if (
        str[idx + 1] === '\\' ||
        (str[idx] === '.' && (str[idx + 1] === '\\' || (str[idx + 1] === '.' && str[idx + 2] === '\\'))) ||
        isWinDrivePrefixAt(str, idx)
      ) {
        curStartsWinPath = true;
        return true;
      }
      return false;
    }
    if (cur.length > 4) return false;
    const start = cur[0] === '"' || cur[0] === "'" ? 1 : 0;
    const n = cur.length - start;
    if (
      (n === 1 && cur[start] === '.') ||
      (n === 2 && cur[start] === '.' && cur[start + 1] === '.') ||
      (n === 2 && isAsciiAlphaCode(cur.charCodeAt(start)) && cur[start + 1] === ':')
    ) {
      if (str[idx] === '\\') {
        curStartsWinPath = true;
        return true;
      }
      return false;
    }
    if (isCurWindowsPath(cur)) {
      curStartsWinPath = true;
      return true;
    }
    return false;
  };
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (q === "'") {
      if (ch === "'") {
        if (isPs && str[i + 1] === "'") {
          cur += "'";
          i += 1;
        } else q = null;
      } else cur += ch;
    } else if (q === '"') {
      if (isPs && ch === '`' && i + 1 < str.length) {
        const n = str[++i];
        cur += n === 'n' ? '\n' : n === 'r' ? '\r' : n === 't' ? '\t' : n;
      } else if (
        ch === '\\' &&
        !isPs &&
        i + 1 < str.length &&
        ['"', '\\', '$', '`'].includes(str[i + 1]) &&
        !keepBs(i)
      ) {
        cur += str[++i];
      } else if (ch === '\\' && str[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') q = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") q = ch;
    else if (isPs && ch === '`' && i + 1 < str.length) {
      const n = str[++i];
      cur += n === 'n' ? '\n' : n === 'r' ? '\r' : n === 't' ? '\t' : n;
    } else if (ch === '\\' && !isPs && i + 1 < str.length && !keepBs(i)) cur += str[++i];
    else if (cur.length === 0 && ch === '&' && str[i + 1] !== '&' && str[i + 1] !== '>') tokens.push('&');
    else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
        curStartsWinPath = false;
      }
    } else cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

/**
 * Single-pass O(N) stack-based extractor for `$(...)`, `<(...)`, `>(...)`, and backtick substitutions.
 */
export function extractCommandSubstitutions(commandLine = '', options = {}) {
  const extracted = [];
  const str = String(commandLine || '');
  const isPs = Boolean(options?.isPowerShell);
  /** @type {Array<{ kind: 'sub' | 'paren', startIdx: number, quoteChar: string | null }>} */
  const frames = [];
  let q = null;
  let btStart = -1;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (btStart !== -1) {
      if (ch === '\\' && i + 1 < str.length) {
        i += 1;
        continue;
      }
      if (ch === '`') {
        const inner = str.slice(btStart, i).trim();
        if (inner && !inner.startsWith('-')) extracted.push(inner);
        btStart = -1;
      }
      continue;
    }
    if (q === "'") {
      if (ch === "'") q = null;
      continue;
    }
    if (q === '"') {
      if ((ch === '\\' || (isPs && ch === '`')) && i + 1 < str.length) {
        i += 1;
        continue;
      }
      if (ch === '"') {
        q = null;
        continue;
      }
    } else if (ch === "'" || ch === '"') {
      q = ch;
      continue;
    } else if ((ch === '\\' || (isPs && ch === '`')) && i + 1 < str.length) {
      i += 1;
      continue;
    }
    if (ch === '$' && str[i + 1] === '(') {
      frames.push({ kind: 'sub', startIdx: i + 2, quoteChar: q });
      q = null;
      i += 1;
      continue;
    }
    if (!q && !isPs && (ch === '<' || ch === '>') && str[i + 1] === '(') {
      frames.push({ kind: 'sub', startIdx: i + 2, quoteChar: q });
      q = null;
      i += 1;
      continue;
    }
    if (!q && frames.length > 0 && ch === '(') {
      frames.push({ kind: 'paren', startIdx: -1, quoteChar: q });
      q = null;
      continue;
    }
    if (!q && frames.length > 0 && ch === ')') {
      const f = frames.pop();
      q = f.quoteChar;
      if (f.kind === 'sub') {
        const inner = str.slice(f.startIdx, i).trim();
        if (inner) extracted.push(inner);
      }
      continue;
    }
    if (!isPs && ch === '`') btStart = i + 1;
  }
  return extracted;
}

function splitCommandSegmentsWithMeta(commandLine = '', { isPowerShell = false } = {}) {
  const isPs = Boolean(isPowerShell);
  const str = String(commandLine || '');
  const segs = [];
  let cur = '';
  let hasNonWs = false;
  let q = null;
  let subDepth = 0;
  const push = (pipedToNext) => {
    const t = cur.trim();
    if (t) segs.push({ text: t, pipedToNext });
    cur = '';
    hasNonWs = false;
  };
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (q === "'") {
      cur += ch;
      if (ch === "'") {
        if (isPs && str[i + 1] === "'") cur += str[++i];
        else q = null;
      }
      hasNonWs = true;
      continue;
    }
    if (q === '"') {
      cur += ch;
      if ((ch === '\\' || (isPs && ch === '`')) && i + 1 < str.length) cur += str[++i];
      else if (ch === '"') q = null;
      hasNonWs = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
      hasNonWs = true;
      continue;
    }
    if ((ch === '\\' || (isPs && ch === '`')) && i + 1 < str.length) {
      cur += ch + str[++i];
      hasNonWs = true;
      continue;
    }
    if (ch === '$' && str[i + 1] === '(') {
      subDepth += 1;
      cur += '$(';
      i += 1;
      hasNonWs = true;
      continue;
    }
    if (subDepth > 0) {
      if (ch === '(') subDepth += 1;
      else if (ch === ')') subDepth -= 1;
      cur += ch;
      if (ch !== ' ' && ch !== '\t') hasNonWs = true;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      push(false);
      continue;
    }
    if ((ch === '&' && str[i + 1] === '&') || (ch === '|' && str[i + 1] === '|')) {
      push(false);
      i += 1;
      continue;
    }
    if (ch === '|') {
      push(true);
      if (str[i + 1] === '&') i += 1;
      continue;
    }
    const prev = i > 0 ? str[i - 1] : '';
    const next = i + 1 < str.length ? str[i + 1] : '';
    if (ch === '&' && hasNonWs && prev !== '>' && prev !== '<' && next !== '>' && next !== '&') {
      push(false);
      continue;
    }
    cur += ch;
    if (ch !== ' ' && ch !== '\t') hasNonWs = true;
  }
  push(false);
  return segs;
}

function stripOuterGroupTokens(seg = '', isPs = false) {
  let cur = String(seg || '').trim();
  let changed = false;
  for (let pass = 0; pass < 6; pass += 1) {
    let step = false;
    if (cur.startsWith('{') && /\s/.test(cur[1] || '')) {
      cur = cur.slice(1).trimStart();
      step = true;
    } else if (cur.startsWith('(') && !cur.startsWith('$((')) {
      cur = cur.slice(1).trimStart();
      step = true;
    } else if (cur.endsWith(')')) {
      let bal = 0;
      let q = null;
      for (let i = 0; i < cur.length; i += 1) {
        const c = cur[i];
        if (q === "'") {
          if (c === "'") q = null;
          continue;
        }
        if (q === '"') {
          if ((c === '\\' || (isPs && c === '`')) && i + 1 < cur.length) i += 1;
          else if (c === '"') q = null;
          continue;
        }
        if (c === '"' || c === "'") {
          q = c;
          continue;
        }
        if (c === '(') bal += 1;
        else if (c === ')') bal -= 1;
      }
      if (bal < 0) {
        cur = cur.slice(0, -1).trimEnd();
        step = true;
      }
    } else if (/[\s;]\}$/.test(cur)) {
      cur = cur.slice(0, -1).trimEnd();
      step = true;
    }
    if (!step) break;
    changed = true;
  }
  return { text: cur, changed };
}

function expandGroupedSegmentsWithMeta(commandLine = '', options = {}) {
  const queue = splitCommandSegmentsWithMeta(commandLine, options).map((s) => ({ ...s, depth: 0 }));
  const out = [];
  while (queue.length > 0) {
    const item = queue.shift();
    const { text, changed } = stripOuterGroupTokens(item.text, Boolean(options?.isPowerShell));
    if (!text) continue;
    if (changed && item.depth < 6) {
      const sub = splitCommandSegmentsWithMeta(text, options);
      if (sub.length > 1 || (sub.length === 1 && sub[0].text !== item.text)) {
        for (let i = sub.length - 1; i >= 0; i -= 1) {
          const last = i === sub.length - 1;
          queue.unshift({
            text: sub[i].text,
            pipedToNext: last ? item.pipedToNext || sub[i].pipedToNext : sub[i].pipedToNext,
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

function extractHeredocs(commandText = '') {
  const str = String(commandText || '');
  if (!str.includes('<<') || !str.includes('\n')) return { cleanedCommand: str, heredocsByLine: new Map() };
  const kept = [];
  const heredocsByLine = new Map();
  let active = null;
  for (const line of str.split(/\r?\n/)) {
    if (active) {
      const check = active.stripTabs ? line.replace(/^\t+/, '') : line;
      if (check === active.tag) {
        const list = heredocsByLine.get(active.lineIdx) || [];
        list.push({ tag: active.tag, body: active.body.join('\n') });
        heredocsByLine.set(active.lineIdx, list);
        active = null;
      } else active.body.push(line);
      continue;
    }
    const lineIdx = kept.length;
    kept.push(line);
    const m = line.match(/(?:^|[^<])<<(-?)\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][A-Za-z0-9_.-]*))/);
    const tag = m && (m[2] ?? m[3] ?? m[4]);
    if (tag) active = { tag, stripTabs: m[1] === '-', lineIdx, body: [] };
  }
  if (active) {
    const list = heredocsByLine.get(active.lineIdx) || [];
    list.push({ tag: active.tag, body: active.body.join('\n') });
    heredocsByLine.set(active.lineIdx, list);
  }
  return { cleanedCommand: kept.join('\n'), heredocsByLine };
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
    if (!s.includes('>') && !s.includes('<')) {
      cleanArgs.push(tok);
      continue;
    }
    if (/^(?:&>>?|(?:\d*)>>?|\d*>\|)$/.test(s)) {
      pending = 'output';
      continue;
    }
    const outInl = s.match(/^(?:&>>?|(?:\d*)>>?|\d*>\|)(.+)$/);
    if (outInl && !outInl[1].startsWith('&')) {
      redirects.push({ kind: 'output', target: outInl[1].trim(), raw: s });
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
    const inInl = s.match(/^0?<(.+)$/);
    if (inInl && !inInl[1].startsWith('<') && !inInl[1].startsWith('&')) {
      redirects.push({ kind: 'stdin', target: inInl[1].trim(), raw: s });
      continue;
    }
    cleanArgs.push(tok);
  }
  return { cleanArgs, redirects };
}

function splitEnvKeyVal(token = '') {
  const m = String(token || '').match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s);
  return m ? { key: m[1], value: m[2] } : null;
}

const PS_ENV_STICKY_RE = /\$\{?env:([A-Za-z_][A-Za-z0-9_]*)\}?/iy;
const BRACED_VAR_STICKY_RE = /([A-Za-z_][A-Za-z0-9_]*)\}/y;
const SIMPLE_VAR_STICKY_RE = /([A-Za-z_][A-Za-z0-9_]*)/y;

function expandSegmentVars(segment = '', literalEnv = new Map(), isPs = false) {
  let unresolved = false;
  const unresolvedArgs = [];
  let out = '';
  let q = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (q === "'") {
      if (ch === "'") q = null;
      out += ch;
      continue;
    }
    if (q === '"') {
      if ((ch === '\\' || (isPs && ch === '`')) && i + 1 < segment.length) {
        out += ch + segment[++i];
        continue;
      }
      if (ch === '"') q = null;
    } else if (ch === "'" || ch === '"') q = ch;
    else if ((ch === '\\' || (isPs && ch === '`')) && i + 1 < segment.length) {
      out += ch + segment[++i];
      continue;
    }
    if (ch === '$') {
      const nextCh = segment[i + 1];
      if (nextCh === '(') {
        unresolved = true;
        if (unresolvedArgs.length < 32) unresolvedArgs.push('$(...)');
        out += ch;
        continue;
      }
      if (nextCh === 'e' || nextCh === 'E' || nextCh === '{') {
        PS_ENV_STICKY_RE.lastIndex = i;
        const psEnv = PS_ENV_STICKY_RE.exec(segment);
        if (psEnv) {
          if (!SPECIAL_ENV.has(psEnv[1].toUpperCase())) {
            unresolved = true;
            if (unresolvedArgs.length < 32) unresolvedArgs.push(psEnv[0]);
          }
          out += psEnv[0];
          i += psEnv[0].length - 1;
          continue;
        }
      }
      const braced = nextCh === '{';
      const stickyRe = braced ? BRACED_VAR_STICKY_RE : SIMPLE_VAR_STICKY_RE;
      stickyRe.lastIndex = braced ? i + 2 : i + 1;
      const m = stickyRe.exec(segment);
      if (m) {
        const name = m[1];
        const rawRef = braced ? `\${${name}}` : `$${name}`;
        if (SPECIAL_ENV.has(name.toUpperCase())) {
          out += rawRef;
          i += rawRef.length - 1;
          continue;
        }
        if (literalEnv.has(name)) {
          const val = literalEnv.get(name);
          if (val === UNRESOLVED) {
            unresolved = true;
            if (unresolvedArgs.length < 32) unresolvedArgs.push(rawRef);
            out += rawRef;
          } else out += String(val);
          i += rawRef.length - 1;
          continue;
        }
        unresolved = true;
        if (unresolvedArgs.length < 32) unresolvedArgs.push(rawRef);
        out += rawRef;
        i += rawRef.length - 1;
        continue;
      }
    }
    out += ch;
  }
  return { text: out, unresolved, unresolvedArgs };
}

function expandSegmentVariants(segText, literalEnv, multiLoopEnv, isPs) {
  let texts = [segText];
  for (const [varName, vals] of multiLoopEnv.entries()) {
    const refRe = new RegExp(`\\$\\{?${varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\}?`);
    if (!refRe.test(segText)) continue;
    const next = [];
    for (const v of vals) {
      for (const t of texts) {
        next.push(t.replace(new RegExp(`\\$(?:\\{${varName}\\}|${varName})(?=[^A-Za-z0-9_]|$)`, 'g'), String(v)));
        if (next.length >= MAX_FOR_ITEMS) break;
      }
      if (next.length >= MAX_FOR_ITEMS) break;
    }
    if (next.length > 0) texts = next;
  }
  return texts.map((t) => expandSegmentVars(t, literalEnv, isPs));
}

function consumePrefixesAndBuiltins(tokens, literalEnv, multiLoopEnv, envAssignments) {
  let idx = 0;
  while (idx < tokens.length) {
    const t = tokens[idx];
    const low = t.toLowerCase();
    if (t === '&' || CONTROL_KW.has(low)) {
      if (low === 'case') {
        idx += 1;
        while (idx < tokens.length && tokens[idx].toLowerCase() !== 'in') idx += 1;
        if (tokens[idx]?.toLowerCase() === 'in') idx += 1;
        while (idx < tokens.length && !tokens[idx].endsWith(')')) idx += 1;
        idx += tokens[idx]?.endsWith(')') ? 1 : 0;
      } else idx += low === 'function' && idx + 1 < tokens.length ? 2 : 1;
      continue;
    }
    const psEnv = t.match(/^\$env:([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?$/is);
    if (psEnv) {
      let val = psEnv[2];
      let adv = 1;
      if (val === undefined && tokens[idx + 1] === '=') {
        val = tokens[idx + 2] ?? '';
        adv = 3;
      } else if (val === undefined && tokens[idx + 1]?.startsWith('=')) {
        val = tokens[idx + 1].slice(1) || (tokens[idx + 2] ?? '');
        adv = tokens[idx + 1].length > 1 ? 2 : 3;
      }
      if (val !== undefined) {
        envAssignments.push({ key: psEnv[1], value: val, source: 'ps_env' });
        idx += adv;
        continue;
      }
    }
    const kv = splitEnvKeyVal(t);
    if (!kv) break;
    envAssignments.push({ key: kv.key, value: kv.value, source: 'inline' });
    const clean = kv.value.replace(/^['"]|['"]$/g, '');
    literalEnv.set(kv.key, /\$\(|^\$/.test(clean) ? UNRESOLVED : clean);
    idx += 1;
  }
  if (idx >= tokens.length) return { idx, done: true };
  const head = tokens[idx].toLowerCase();
  if (head === 'export' || head === 'set') {
    for (let j = idx + 1; j < tokens.length; j += 1) {
      const kv = splitEnvKeyVal(tokens[j]);
      if (kv) {
        envAssignments.push({ key: kv.key, value: kv.value, source: head });
        const clean = kv.value.replace(/^['"]|['"]$/g, '');
        literalEnv.set(kv.key, /\$\(|^\$/.test(clean) ? UNRESOLVED : clean);
      }
    }
    return { idx: tokens.length, done: true };
  }
  if ((head === 'set-item' || head === 'si') && tokens[idx + 1]) {
    const m = tokens[idx + 1].match(/^env:[\\/]?([A-Za-z_][A-Za-z0-9_]*)$/i);
    if (m) {
      envAssignments.push({ key: m[1], value: tokens[idx + 2] ?? '', source: 'set_item' });
      return { idx: tokens.length, done: true };
    }
  }
  if (head === 'for' && idx + 2 < tokens.length && tokens[idx + 2].toLowerCase() === 'in') {
    const loopVar = tokens[idx + 1];
    const loopVals = tokens.slice(idx + 3);
    if (loopVals.length > 0 && loopVals.length <= MAX_FOR_ITEMS && loopVals.every((v) => !/^\$|\$\(|\*/.test(v))) {
      const cleaned = loopVals.map((v) => v.replace(/^['"]|['"]$/g, ''));
      if (cleaned.length === 1) literalEnv.set(loopVar, cleaned[0]);
      else multiLoopEnv.set(loopVar, cleaned);
    } else literalEnv.set(loopVar, UNRESOLVED);
    return { idx: tokens.length, done: true };
  }
  return { idx, done: false };
}

function unwrapCommand(tokens, literalEnv, multiLoopEnv, envAssignments) {
  const pre = consumePrefixesAndBuiltins(tokens, literalEnv, multiLoopEnv, envAssignments);
  if (pre.done) return { binIdx: pre.idx, bin: null, rawBin: null, isXargs: false, unresolved: false, extraCmds: [] };
  let idx = pre.idx;
  const extraCmds = [];
  while (idx < tokens.length) {
    const rawBin = tokens[idx];
    const bin = normalizeBinName(rawBin);
    if (bin === 'xargs') {
      let k = idx + 1;
      while (k < tokens.length) {
        if (tokens[k] === '--') {
          k += 1;
          break;
        }
        if (XARGS_OPTS_WITH_ARG.has(tokens[k])) {
          k += 2;
          continue;
        }
        if (tokens[k].startsWith('-')) {
          k += 1;
          continue;
        }
        break;
      }
      const targetRaw = k < tokens.length ? tokens[k] : 'echo';
      return {
        binIdx: k < tokens.length ? k : tokens.length,
        bin: normalizeBinName(targetRaw),
        rawBin: targetRaw,
        isXargs: true,
        unresolved: true,
        extraCmds
      };
    }
    const spec = WRAPPER_OPTS.get(bin);
    if (!spec) return { binIdx: idx, bin, rawBin, isXargs: false, unresolved: false, extraCmds };
    let k = idx + 1;
    let skipped = 0;
    while (k < tokens.length) {
      const a = tokens[k];
      if (a === '--') {
        k += 1;
        break;
      }
      const sm = spec.splitFlag && a.match(spec.splitFlag);
      if (sm) {
        const inlineRaw = sm[1] !== undefined ? sm[1] : sm[2];
        const inlineVal = inlineRaw !== undefined ? inlineRaw.replace(/^=/, '') : '';
        const splitStr = inlineVal !== '' ? inlineVal : tokens[++k];
        if (splitStr) extraCmds.push({ cmd: splitStr, toolName: 'Bash' });
        k += 1;
        continue;
      }
      if (spec.flags.has(a)) {
        k += 2;
        continue;
      }
      if (a.startsWith('-')) {
        k += 1;
        continue;
      }
      if (spec.env) {
        const kv = splitEnvKeyVal(a);
        if (kv) {
          envAssignments.push({ key: kv.key, value: kv.value, source: `${bin}_cmd` });
          k += 1;
          continue;
        }
      }
      if (skipped < (spec.pos || 0)) {
        skipped += 1;
        k += 1;
        continue;
      }
      break;
    }
    idx = k;
  }
  return { binIdx: idx, bin: null, rawBin: null, isXargs: false, unresolved: false, extraCmds };
}

function resolveNestedShell(bin, cleanArgs, rawArgs) {
  if (bin === 'eval' && cleanArgs.length > 0) return { cmd: cleanArgs.join(' '), toolName: 'Bash' };
  if (['bash', 'sh', 'zsh', 'dash', 'ash', 'ksh'].includes(bin)) {
    const c = rawArgs.findIndex((t) => t === '-c' || /^-[a-zA-Z]*c$/.test(t));
    if (c === -1) return null;
    const targetIdx = rawArgs[c + 1] === '--' ? c + 2 : c + 1;
    return rawArgs[targetIdx] ? { cmd: rawArgs[targetIdx], toolName: 'Bash' } : null;
  }
  if (bin === 'cmd') {
    const c = rawArgs.findIndex((t) => /^\/[ck]$/i.test(String(t || '')));
    return c !== -1 && c + 1 < rawArgs.length ? { cmd: rawArgs.slice(c + 1).join(' '), toolName: 'cmd' } : null;
  }
  if (['powershell', 'pwsh'].includes(bin)) {
    const c = rawArgs.findIndex((t) => /^-(?:c|command)$/i.test(String(t || '')));
    if (c === -1) return null;
    const targetIdx = rawArgs[c + 1] === '--' ? c + 2 : c + 1;
    return targetIdx < rawArgs.length ? { cmd: rawArgs.slice(targetIdx).join(' '), toolName: 'PowerShell' } : null;
  }
  return null;
}

function makeTruncatedEntry(reason, depth, rawSegment) {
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
    via: reason,
    truncated: true,
    unresolved: true,
    unresolvedArgs: [],
    pipedTo: null,
    rawSegment
  };
}

function* walkLineBlock(block, state) {
  const { isPowerShell, preserveWinSetting, literalEnv, multiLoopEnv, depth, via, budget, maxDepth, maxInputChars } =
    state;
  const segments = expandGroupedSegmentsWithMeta(block.line, { isPowerShell });
  let blockConsumerIsShell = false;

  for (let sIdx = 0; sIdx < segments.length; sIdx += 1) {
    const seg = segments[sIdx];
    const variants = expandSegmentVariants(seg.text, literalEnv, multiLoopEnv, isPowerShell);
    for (const expanded of variants) {
      if (budget.capped) return;
      if (budget.remaining <= 0) {
        budget.capped = true;
        yield makeTruncatedEntry('step-cap', depth, seg.text);
        return;
      }
      const rawTokensAll = tokenizeShellSegment(expanded.text, {
        isPowerShell,
        preserveWindowsBackslash: preserveWinSetting
      });
      if (rawTokensAll.length === 0) continue;
      // Separate leading/inline redirections before unwrapping binary (catches `$(<.env)` and `< .env rm`)
      const { cleanArgs: nonRedirectTokens, redirects: leadingOrAllRedirects } = parseRedirectTokens(rawTokensAll);
      const envAssignments = [];
      const unwrapped = unwrapCommand(nonRedirectTokens, literalEnv, multiLoopEnv, envAssignments);
      if (unwrapped.bin && SHELL_CONSUMERS.has(unwrapped.bin)) blockConsumerIsShell = true;
      const rawArgs = unwrapped.bin ? nonRedirectTokens.slice(unwrapped.binIdx + 1) : [];
      const { cleanArgs, redirects: argRedirects } = parseRedirectTokens(rawArgs);
      const redirects = nonRedirectTokens.length === rawTokensAll.length ? argRedirects : leadingOrAllRedirects;
      const altArgs =
        !isPowerShell && expanded.text.includes('\\')
          ? cleanArgs.map((t) => (t.includes('\\') && !/^(?:[A-Za-z]:\\|\\\\)/.test(t) ? unescapePosixToken(t) : t))
          : cleanArgs;
      let pipedTo = null;
      if (seg.pipedToNext && segments[sIdx + 1]) {
        const expNext = expandSegmentVars(segments[sIdx + 1].text, new Map(literalEnv), isPowerShell);
        const nxtTokens = tokenizeShellSegment(expNext.text, {
          isPowerShell,
          preserveWindowsBackslash: preserveWinSetting
        });
        pipedTo = unwrapCommand(nxtTokens, new Map(literalEnv), new Map(), []).bin || null;
      }
      budget.remaining -= 1;
      yield {
        bin: unwrapped.bin,
        rawBin: unwrapped.rawBin,
        args: cleanArgs,
        altArgs,
        rawArgs,
        rawTokens: unwrapped.bin ? nonRedirectTokens.slice(unwrapped.binIdx) : rawTokensAll,
        redirects,
        envAssignments,
        depth,
        via: unwrapped.isXargs ? 'xargs' : via,
        truncated: false,
        unresolved: expanded.unresolved || unwrapped.unresolved,
        unresolvedArgs: expanded.unresolvedArgs,
        pipedTo,
        rawSegment: seg.text
      };

      for (const nestedSpec of [
        ...unwrapped.extraCmds,
        resolveNestedShell(unwrapped.bin || '', cleanArgs, rawArgs)
      ].filter(Boolean)) {
        yield* walkCommands(nestedSpec.cmd, {
          toolName: nestedSpec.toolName,
          maxDepth,
          maxInputChars,
          _budget: budget,
          _depth: depth + 1,
          _via: 'nested-shell',
          _literalEnv: new Map(literalEnv)
        });
      }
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
  const multiLoopEnv = new Map();
  const rawStr = normalizeShellCommandInput(commandLine);
  if (!rawStr || budget.capped) return;
  if (rawStr.length > maxInputChars) {
    yield makeTruncatedEntry('length-cap', depth, rawStr.slice(0, 256));
    return;
  }
  if (depth > maxDepth) {
    yield makeTruncatedEntry('depth-cap', depth, rawStr);
    return;
  }

  const isPowerShell = detectPowerShellSyntax(toolName, rawStr);
  const { cleanedCommand, heredocsByLine } = extractHeredocs(rawStr);
  const preserveWinSetting =
    isPowerShell || /^(?:cmd(?:\.exe)?|run_command)$/i.test(toolName)
      ? true
      : isWindowsCommandContext(toolName, cleanedCommand)
        ? 'auto'
        : false;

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
      ? cleanedCommand.split(/\r?\n/).map((line, i) => ({ line, heredocs: heredocsByLine.get(i) || [] }))
      : [{ line: cleanedCommand, heredocs: [] }];

  const state = {
    isPowerShell,
    preserveWinSetting,
    literalEnv,
    multiLoopEnv,
    depth,
    via,
    budget,
    maxDepth,
    maxInputChars
  };
  for (const block of lineBlocks) yield* walkLineBlock(block, state);
}
