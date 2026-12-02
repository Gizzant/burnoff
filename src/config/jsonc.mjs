/**
 * @file src/config/jsonc.mjs
 * Pure JSONC comment/trailing-comma stripper and parser shared across config, guards, and CLI layers.
 */

export function scanAndStripJsonc(raw) {
  const input = String(raw ?? '');
  let out = '';
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;
  let hasLineComment = false;
  let hasBlockComment = false;
  let hasTrailingComma = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];

    if (inLineComment) {
      if (ch === '\n' || ch === '\r') {
        inLineComment = false;
        out += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      } else if (ch === '\n' || ch === '\r') {
        out += ch;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === '/' && next === '/') {
      hasLineComment = true;
      inLineComment = true;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      hasBlockComment = true;
      inBlockComment = true;
      i += 1;
      continue;
    }

    out += ch;
  }

  let cleaned = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i];
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j += 1;
      if (out[j] === '}' || out[j] === ']') {
        hasTrailingComma = true;
        continue;
      }
    }
    cleaned += ch;
  }

  return { cleaned, hasLineComment, hasBlockComment, hasTrailingComma };
}

/**
 * Inspects raw JSON/JSONC text outside string literals to detect non-strict JSON syntax
 * (`//` line comments, `/* ... *\/` block comments, or trailing commas).
 * @param {string} raw
 */
export function inspectJsoncSyntax(raw) {
  const { hasLineComment, hasBlockComment, hasTrailingComma } = scanAndStripJsonc(raw);
  return {
    hasLineComment,
    hasBlockComment,
    hasTrailingComma,
    hasNonStrictSyntax: hasLineComment || hasBlockComment || hasTrailingComma
  };
}

/**
 * Strips JSONC comments (`//` and `/* ... *\/`) and trailing commas outside strings.
 * @param {string} raw
 */
export function parseJsoncString(raw) {
  return JSON.parse(scanAndStripJsonc(raw).cleaned);
}
