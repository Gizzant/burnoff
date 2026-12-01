/**
 * @file src/config/glob.mjs
 * Shared glob-to-RegExp compiler for path, scope, and secret boundary matchers.
 */

/**
 * Converts a glob pattern (`*`, `**`, `?`, and optional `[...]` character classes)
 * into a RegExp anchored with `^...$`.
 */
export function compileGlobRegExp(pattern = '', { allowBracketClass = false, flags = 'i' } = {}) {
  const src = String(pattern || '');
  let out = '^';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '*') {
      if (src[i + 1] === '*') {
        out += '.*';
        i += 1;
        if (src[i + 1] === '/') i += 1;
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (allowBracketClass && ch === '[') {
      const closeIdx = src.indexOf(']', i + 1);
      if (closeIdx !== -1) {
        const body = src.slice(i + 1, closeIdx);
        const negated = body.startsWith('!') ? `^${body.slice(1)}` : body;
        out += `[${negated}]`;
        i = closeIdx;
      } else {
        out += '\\[';
      }
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out, flags);
}

export default {
  compileGlobRegExp
};
