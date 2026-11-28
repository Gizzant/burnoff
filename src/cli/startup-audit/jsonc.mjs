/**
 * @file src/cli/startup-audit/jsonc.mjs
 * JSONC syntax inspection, strict parser, CLI arg builders, and secret/path helpers.
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveModelRateCard, SUBSCRIPTION_QUOTA_CONSTANTS } from '../../config/pricing.mjs';

export const CHARS_PER_TOKEN = 4;

export const VERIFIED_CLAUDE_FLAGS = Object.freeze([
  '--chrome',
  '--no-chrome',
  '--disallowedTools',
  '--settings',
  '--mcp-config',
  '--strict-mcp-config',
  '--model'
]);

export const FORBIDDEN_WORKAROUND_FLAGS = Object.freeze(['--tools']);

const VERIFIED_SET = new Set(VERIFIED_CLAUDE_FLAGS);
const FORBIDDEN_SET = new Set(FORBIDDEN_WORKAROUND_FLAGS);

/**
 * Formats a JSON object as a shell-safe CLI argument for win32 PowerShell or POSIX shells.
 */
export function formatJsonCliArg(obj, platform = process.platform) {
  const json = JSON.stringify(obj);
  if (platform === 'win32') {
    return `'${json.replace(/"/g, '\\"')}'`;
  }
  return `'${json.replace(/'/g, "'\\''")}'`;
}

/**
 * Validates a `claude ...` command against verified flags, forbidden `--tools`, and zero em dashes.
 */
export function validateClaudeCliCommand(cmd) {
  const str = String(cmd || '');
  const hasEmDash = str.includes('\u2014');
  const stripped = str
    .replace(/'(?:\\.|[^'\\])*'/g, ' ')
    .replace(/"(?:\\.|[^"\\])*"/g, ' ');

  const flags = [];
  const unverifiedFlags = [];
  const forbiddenFlags = [];

  for (const m of stripped.matchAll(/(?:^|\s)(--[A-Za-z0-9-]+)(?:=|\s|$)/g)) {
    const flag = m[1];
    flags.push(flag);
    if (FORBIDDEN_SET.has(flag)) {
      forbiddenFlags.push(flag);
    } else if (!VERIFIED_SET.has(flag)) {
      unverifiedFlags.push(flag);
    }
  }

  return {
    ok: unverifiedFlags.length === 0 && forbiddenFlags.length === 0 && !hasEmDash,
    flags,
    unverifiedFlags,
    forbiddenFlags,
    hasEmDash
  };
}

function buildClaudeCliCommand(parts = [], { platform = process.platform } = {}) {
  const tokens = ['claude'];
  for (const part of parts) {
    if (part === null || part === undefined) continue;
    if (typeof part === 'object' && !Array.isArray(part)) {
      tokens.push(formatJsonCliArg(part, platform));
    } else {
      const s = String(part).trim();
      if (!s) continue;
      if (FORBIDDEN_SET.has(s)) {
        throw new Error(`Forbidden Claude CLI flag "${s}" cannot be emitted in fix templates.`);
      }
      if (s.startsWith('--') && !VERIFIED_SET.has(s)) {
        throw new Error(`Unverified Claude CLI flag "${s}" is not in VERIFIED_CLAUDE_FLAGS.`);
      }
      tokens.push(s);
    }
  }
  const cmd = tokens.join(' ');
  const check = validateClaudeCliCommand(cmd);
  if (!check.ok) {
    throw new Error(`Invalid Claude CLI command: ${cmd}`);
  }
  return cmd;
}

/**
 * Inspects raw JSON/JSONC text outside string literals to detect non-strict JSON syntax
 * (`//` line comments, `/* ... *\/` block comments, or trailing commas).
 */

/**
 * Inspects raw JSON/JSONC text outside string literals to detect non-strict JSON syntax
 * (`//` line comments, `/* ... *\/` block comments, or trailing commas).
 */
export function inspectJsoncSyntax(raw) {
  const input = String(raw ?? '');
  let out = '';
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;
  let hasLineComment = false;
  let hasBlockComment = false;
  let hasTrailingComma = false;

  for (let i = 0; i < input.length; i++) {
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

  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === '}' || out[j] === ']') {
        hasTrailingComma = true;
        break;
      }
    }
  }

  return {
    hasLineComment,
    hasBlockComment,
    hasTrailingComma,
    hasNonStrictSyntax: hasLineComment || hasBlockComment || hasTrailingComma
  };
}

/**
 * Strips JSONC comments (`//` and `/* ... *\/`) and trailing commas outside strings.
 */
export function parseJsoncString(raw) {
  const input = String(raw ?? '');
  let out = '';
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < input.length; i++) {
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
      inLineComment = true;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }

    out += ch;
  }

  let cleaned = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i++) {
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
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === '}' || out[j] === ']') {
        continue;
      }
    }
    cleaned += ch;
  }

  return JSON.parse(cleaned);
}

/**
 * Reads and parses a JSON/JSONC file strictly read-only without throwing.
 */
export function parseJsoncReadOnly(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return {
      path: filePath || '',
      exists: false,
      parseOk: false,
      parsed: null,
      strictJsonValid: false,
      strict_json_syntax_warning: null,
      error: null
    };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw || !raw.trim()) {
      return {
        path: filePath,
        exists: true,
        parseOk: false,
        parsed: null,
        strictJsonValid: false,
        strict_json_syntax_warning: null,
        error: 'empty file'
      };
    }
    const parsed = parseJsoncString(raw);
    const syntax = inspectJsoncSyntax(raw);
    const displayPath = String(filePath).replace(/\\/g, '/');
    const strictJsonValid = !syntax.hasNonStrictSyntax;
    const strict_json_syntax_warning = syntax.hasNonStrictSyntax
      ? `Strict JSON warning: comments or trailing commas in ${displayPath} fail harnesses using strict JSON.parse(). Strip comments for cross-tool portability.`
      : null;
    return {
      path: filePath,
      exists: true,
      parseOk: true,
      parsed,
      strictJsonValid,
      strict_json_syntax_warning,
      error: null
    };
  } catch (err) {
    return {
      path: filePath,
      exists: true,
      parseOk: false,
      parsed: null,
      strictJsonValid: false,
      strict_json_syntax_warning: null,
      error: err?.message || 'parse error'
    };
  }
}

/**
 * Counts discrete imperative bullets and numbered rules in markdown, ignoring fenced code blocks
 * and markdown table separator rows.
 */

function estimateWeeklySavingsUsd(turn0ReclaimableTokens, nowMs) {
  if (!turn0ReclaimableTokens || turn0ReclaimableTokens <= 0) return 0;
  const rateCard = resolveModelRateCard({
    model: 'claude-sonnet-5-5',
    timestampMs: nowMs
  });
  const inputPer1M = Number(rateCard?.inputPer1M || 2.0);
  const cachedWeight = Number(rateCard?.cachedReadWeight || 0.05);
  const uncachedEquivUnits = turn0ReclaimableTokens * (10 + 500 * cachedWeight);
  return Number(((uncachedEquivUnits / 1_000_000) * inputPer1M).toFixed(2));
}

function formatConfigStatus(res) {
  return {
    path: String(res.path || '').replace(/\\/g, '/'),
    exists: Boolean(res.exists),
    parseOk: Boolean(res.parseOk),
    strictJsonValid: Boolean(res.strictJsonValid),
    strict_json_syntax_warning: res.strict_json_syntax_warning || null
  };
}

const SECRET_ALLOW_PATTERNS = Object.freeze([
  { name: 'password_flag', regex: /--password(?:=|\s+)([^\s]+)/i, captureGroup: 1 },
  { name: 'bearer_token', regex: /\bBearer\s+([A-Za-z0-9._-]{8,})/i, captureGroup: 1 },
  { name: 'api_key_sk', regex: /\b(sk-[A-Za-z0-9_-]{12,})\b/, captureGroup: 1 },
  { name: 'google_api_key', regex: /\b(AIza[0-9A-Za-z_-]{20,})\b/, captureGroup: 1 },
  { name: 'github_pat', regex: /\b((?:ghp_|gho_|github_pat_)[A-Za-z0-9_]{16,})\b/, captureGroup: 1 },
  { name: 'url_credentials', regex: /[a-z][a-z0-9+.-]*:\/\/[^:\s/]+:([^@\s/]+)@/i, captureGroup: 1 }
]);


function isPlaceholderSecretValue(val) {
  const s = String(val || '').trim();
  if (!s) return true;
  if (/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(s)) return true;
  if (/^<[A-Za-z0-9_-]+>$/.test(s)) return true;
  if (/^\*{3,}$/.test(s)) return true;
  return false;
}

function collectStrictJsonLints(entries = [], { harness = 'claude-code' } = {}) {
  const warnings = [];
  const lints = [];
  for (const entry of entries) {
    const res = entry?.res;
    if (!res?.exists || !res?.parseOk || !res?.strict_json_syntax_warning) continue;
    const file = String(res.path || '').replace(/\\/g, '/');
    warnings.push({ file, warning: res.strict_json_syntax_warning });
    lints.push({
      ruleId: 'BO-CFG-01',
      severity: 'warn',
      harness,
      file,
      message: res.strict_json_syntax_warning,
      remediation: res.strict_json_syntax_warning
    });
  }
  return {
    status: warnings.length > 0 ? 'warn' : 'pass',
    warnings,
    lints
  };
}

function auditMisplacedChromeKey(settingsEntries = []) {
  const misplaced = [];
  const lints = [];
  for (const entry of settingsEntries) {
    const doc = entry?.doc;
    if (!doc?.parseOk || !doc.parsed || typeof doc.parsed !== 'object') continue;
    if (!Object.prototype.hasOwnProperty.call(doc.parsed, 'claudeInChromeDefaultEnabled')) continue;
    const file = String(doc.path || '').replace(/\\/g, '/');
    const label = entry.label || file;
    misplaced.push({ file, label });
    lints.push({
      ruleId: 'BO-CFG-02',
      severity: 'warn',
      harness: 'claude-code',
      file,
      message: `Misplaced key: claudeInChromeDefaultEnabled in ${label} is ignored by Claude Code. Move to ~/.claude.json or launch with --no-chrome.`,
      remediation: 'Move claudeInChromeDefaultEnabled to ~/.claude.json or launch with --no-chrome.'
    });
  }
  return {
    status: misplaced.length > 0 ? 'warn' : 'pass',
    misplacedFiles: misplaced.map((x) => x.file),
    lints
  };
}

function resolveGitDir(cwd) {
  const repoDir = path.resolve(cwd || process.cwd());
  const dotGit = path.join(repoDir, '.git');
  if (!fs.existsSync(dotGit)) return null;
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) return dotGit;
    if (st.isFile()) {
      const m = fs.readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)$/im);
      if (m && m[1]) {
        const target = m[1].trim();
        return path.isAbsolute(target) ? target : path.resolve(repoDir, target);
      }
    }
  } catch {
    // ignore: unreadable .git pointer falls back to .gitignore check only
  }
  return null;
}

function hasSettingsLocalIgnoreEntry(ignoreFilePath) {
  if (!ignoreFilePath || !fs.existsSync(ignoreFilePath)) return false;
  let raw = '';
  try {
    raw = fs.readFileSync(ignoreFilePath, 'utf8');
  } catch {
    return false; // ignore: unreadable ignore file
  }
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const norm = line.replace(/^\/+/, '').replace(/\/+$/, '');
    if (
      norm === 'settings.local.json' ||
      norm === '.claude/settings.local.json' ||
      norm === '.claude/*.local.json' ||
      norm === '*.local.json' ||
      norm === '.claude' ||
      norm === '.claude/*' ||
      norm === '**/.claude/settings.local.json' ||
      norm === '**/settings.local.json'
    ) {
      return true;
    }
  }
  return false;
}

function isSettingsLocalGitignored(cwd) {
  if (hasSettingsLocalIgnoreEntry(path.join(cwd, '.gitignore'))) return true;
  const gitDir = resolveGitDir(cwd);
  if (gitDir && hasSettingsLocalIgnoreEntry(path.join(gitDir, 'info', 'exclude'))) {
    return true;
  }
  return false;
}

function auditLocalSettingsSecrets(projectLocalSettings, cwd) {
  const allowRules = Array.isArray(projectLocalSettings?.parsed?.permissions?.allow)
    ? projectLocalSettings.parsed.permissions.allow
    : [];
  const matches = [];

  for (let i = 0; i < allowRules.length; i++) {
    const rule = allowRules[i];
    if (typeof rule !== 'string' || !rule) continue;
    for (const pat of SECRET_ALLOW_PATTERNS) {
      const m = rule.match(pat.regex);
      if (!m) continue;
      const captured = m[pat.captureGroup] || '';
      if (isPlaceholderSecretValue(captured)) continue;
      matches.push({
        ruleIndex: i,
        patternName: pat.name,
        preview: '[redacted]'
      });
    }
  }

  const gitignored = isSettingsLocalGitignored(cwd);
  const missingGitignore = Boolean(projectLocalSettings?.exists && allowRules.length > 0 && !gitignored);
  const status = matches.length > 0 || missingGitignore ? 'warn' : 'pass';
  const file = String(projectLocalSettings?.path || path.join(cwd, '.claude', 'settings.local.json')).replace(/\\/g, '/');

  const lints = [];
  if (status === 'warn') {
    const message =
      matches.length > 0
        ? `Credential Leak Risk in settings.local.json: Literal command allow-rules contain ${matches.length} credential pattern(s) [redacted]${!gitignored ? ' and file is missing from .gitignore or .git/info/exclude' : ''}. Replace inline secrets with env vars.`
        : `Unignored settings.local.json: .claude/settings.local.json defines ${allowRules.length} permissions.allow rule(s) and is missing from .gitignore and .git/info/exclude. Add it so local approvals are never committed.`;
    lints.push({
      ruleId: 'BO-SEC-08',
      severity: 'warn',
      harness: 'claude-code',
      file,
      message,
      remediation:
        matches.length > 0
          ? 'Remove inline secrets from .claude/settings.local.json permissions.allow, use env vars, and exclude .claude/settings.local.json in .gitignore or .git/info/exclude.'
          : 'Run `burnoff init` or add .claude/settings.local.json to .gitignore or .git/info/exclude.'
    });
  }

  return {
    status,
    fileExists: Boolean(projectLocalSettings?.exists),
    allowRuleCount: allowRules.length,
    secretMatchCount: matches.length,
    matches,
    gitignored,
    lints
  };
}


function makeMissingJsoncStub(filePath = '') {
  return {
    path: filePath,
    exists: false,
    parseOk: false,
    parsed: null,
    strictJsonValid: false,
    strict_json_syntax_warning: null,
    error: null
  };
}

function filterFilesWithinCwd(filePaths = [], cwd = process.cwd()) {
  const resolvedCwd = path.resolve(cwd);
  return (Array.isArray(filePaths) ? filePaths : []).filter((fp) => {
    if (!fp) return false;
    const rel = path.relative(resolvedCwd, path.resolve(fp));
    return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  });
}


export {
  buildClaudeCliCommand,
  estimateWeeklySavingsUsd,
  formatConfigStatus,
  collectStrictJsonLints,
  auditMisplacedChromeKey,
  auditLocalSettingsSecrets,
  makeMissingJsoncStub,
  filterFilesWithinCwd
};
