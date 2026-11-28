/**
 * @file src/cli/startup-audit.mjs
 * Standalone Claude Code Turn-0 startup config, rules-count, and eager-only MCP auditor
 * (`burnoff audit --startup`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { compareSemver } from '../config/semver.mjs';
import {
  getHomeDir,
  canonicalizePath,
  resolveClaudeConfigPaths,
  resolveAntigravityConfigPaths
} from '../config/paths.mjs';
import { resolveModelRateCard, SUBSCRIPTION_QUOTA_CONSTANTS } from '../config/pricing.mjs';

export const CALIBRATION_MANIFEST = Object.freeze({
  claudeCodeTurn0: Object.freeze({
    artifactTool: Object.freeze({
      tokens: 8500,
      measuredOnVersion: '2.1.325',
      measuredDate: '2026-11-27',
      source: 'est.'
    }),
    bundledSkills: Object.freeze({
      tokens: 3500,
      measuredOnVersion: '2.1.325',
      measuredDate: '2026-11-27',
      source: 'est.'
    }),
    workflows: Object.freeze({
      tokens: 2500,
      measuredOnVersion: '2.1.325',
      measuredDate: '2026-11-27',
      source: 'est.'
    }),
    chromeTools: Object.freeze({
      tokens: 12000,
      measuredOnVersion: '2.1.325',
      measuredDate: '2026-11-27',
      source: 'est.'
    })
  })
});

export const RULES_THRESHOLDS = Object.freeze({
  cautionRuleCount: 100,
  ifScaleCliffRuleCount: 200,
  cautionTokenWarning: 4500,
  tokenWarning: 8000
});

export const LIST_CHANGED_PREFIX_THRESHOLD = 20000;
export const SUBAGENT_MCP_MIN_SERVERS = 5;
export const DEFAULT_MCP_INSTRUCTIONS_TOKENS_PER_SERVER = 600;
export const IDLE_COMPACTION_MIN_VERSION = '2.1.290';
export const CLAUDE_WORKTREE_DEDUP_MIN_VERSION = '2.1.332';
export const CLAUDE_CACHE_RESUME_MIN_VERSION = '2.1.331';
export const CLAUDE_OMIT_CLAUDE_MD_MIN_VERSION = '2.1.271';
export const OMIT_CLAUDE_MD_MIN_ROOT_TOKENS = 1500;
export const SKILL_DESCRIPTION_MAX_CHARS = 1024;
export const DEFAULT_IDLE_COMPACT_MIN_TOKENS = 200000;
export const SDK_CLI_QUOTA_MULTIPLIER_HEURISTIC = 1.8;
export const COARSE_META_TOOL_MIN_SERVERS = 3;
export const COARSE_META_TOOL_MIN_TOKENS = 10000;
export const ANTIGRAVITY_ACP_STDIO_MANIFEST_MAX_BYTES = 16384;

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
const CHARS_PER_TOKEN = 4;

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
export function countDiscreteRules(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  let inFence = false;
  let fenceChar = '';
  let count = 0;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(```+|~~~+)/);
    if (fenceMatch) {
      const markerChar = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = markerChar;
      } else if (markerChar === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }
    if (inFence) continue;
    if (/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*$/.test(line)) continue;
    if (/^\s*(?:[-*+]|\d+\.)\s+\S/.test(line)) {
      count += 1;
    }
  }
  return count;
}

const RULE_CONTRADICTION_NEG_RE =
  /\b(?:never|do\s+not|don'?t|avoid|forbid(?:den)?|prohibit(?:ed)?|must\s+not)\b/i;
const RULE_CONTRADICTION_POS_RE = /\b(?:always|must|require[ds]?|enforce)\b/i;
const RULE_CONTRADICTION_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'you', 'your', 'that', 'this', 'from', 'into', 'when', 'before', 'after',
  'all', 'every', 'any', 'file', 'files', 'code', 'always', 'never', 'must', 'not', 'avoid', 'only',
  'prefer', 'should', 'would', 'could', 'are', 'was', 'were', 'can', 'will', 'please', 'sure', 'make',
  'keep', 'ensure', 'than', 'then', 'over', 'under', 'about', 'using', 'used'
]);

function extractContradictionTerms(lineText = '') {
  const cleaned = String(lineText || '')
    .toLowerCase()
    .replace(/`[^`]*`/g, (m) => m.slice(1, -1))
    .replace(/[^a-z0-9\s_-]/g, ' ');
  const terms = new Set();
  for (const rawWord of cleaned.split(/\s+/)) {
    const w = rawWord.trim();
    if (w.length < 3) continue;
    if (RULE_CONTRADICTION_STOPWORDS.has(w)) continue;
    terms.add(w);
  }
  return terms;
}

/**
 * BO-CFG-12: Detects Always/NEVER polarity-pair contradictions outside fenced code blocks in rules files.
 */
export function detectRuleContradictions(text = '', filePath = '') {
  const raw = String(text || '');
  if (!raw.trim()) return [];
  const normLines = raw.replace(/\r\n/g, '\n').split('\n');
  const posDirectives = [];
  const negDirectives = [];
  let inFence = false;

  for (let i = 0; i < normLines.length; i += 1) {
    const line = normLines[i];
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed || /^#/.test(trimmed)) continue;

    const isNeg = RULE_CONTRADICTION_NEG_RE.test(trimmed);
    const isPos = !isNeg && RULE_CONTRADICTION_POS_RE.test(trimmed);
    if (!isNeg && !isPos) continue;

    const terms = extractContradictionTerms(trimmed);
    if (terms.size < 2) continue;

    const entry = { line: i + 1, text: trimmed, terms };
    if (isNeg) negDirectives.push(entry);
    else posDirectives.push(entry);
  }

  const contradictions = [];
  const seenPairs = new Set();
  for (const pos of posDirectives) {
    for (const neg of negDirectives) {
      let intersection = 0;
      for (const term of pos.terms) {
        if (neg.terms.has(term)) intersection += 1;
      }
      if (intersection < 2) continue;
      const union = pos.terms.size + neg.terms.size - intersection;
      const jaccard = union > 0 ? intersection / union : 0;
      const overlap = Math.min(pos.terms.size, neg.terms.size) > 0
        ? intersection / Math.min(pos.terms.size, neg.terms.size)
        : 0;
      if ((intersection >= 2 && jaccard >= 0.5) || (intersection >= 3 && overlap >= 0.6)) {
        const sig = `${pos.text.toLowerCase()}::${neg.text.toLowerCase()}`;
        if (seenPairs.has(sig)) continue;
        seenPairs.add(sig);
        contradictions.push({
          ruleId: 'BO-CFG-12',
          file: filePath ? String(filePath).replace(/\\/g, '/') : null,
          linePos: pos.line,
          lineNeg: neg.line,
          textPos: pos.text.slice(0, 180),
          textNeg: neg.text.slice(0, 180),
          overlapCount: intersection,
          jaccard: Number(jaccard.toFixed(3))
        });
      }
    }
  }
  return contradictions;
}

export function auditRulesFiles(filePaths = []) {
  const seen = new Set();
  const files = [];
  const contradictions = [];
  let totalTokensEst = 0;
  let totalRuleCount = 0;

  for (const fp of filePaths) {
    if (!fp || !fs.existsSync(fp)) continue;
    let dedupeKey = canonicalizePath(fp);
    try {
      dedupeKey = canonicalizePath(fs.realpathSync(fp));
    } catch {
      // ignore: fallback to canonicalized path when realpath fails
    }
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    try {
      const text = fs.readFileSync(fp, 'utf8');
      const chars = text.length;
      const tokensEst = Math.ceil(chars / CHARS_PER_TOKEN);
      const ruleCount = countDiscreteRules(text);
      const fileContradictions = detectRuleContradictions(text, fp);
      if (fileContradictions.length > 0) {
        contradictions.push(...fileContradictions);
      }
      files.push({
        path: String(fp).replace(/\\/g, '/'),
        chars,
        tokensEst,
        ruleCount,
        contradictionCount: fileContradictions.length
      });
      totalTokensEst += tokensEst;
      totalRuleCount += ruleCount;
    } catch {
      // ignore: unreadable rules markdown file
    }
  }

  let status = 'pass';
  const advisories = [];
  if (totalRuleCount >= RULES_THRESHOLDS.ifScaleCliffRuleCount) {
    status = 'warn';
    advisories.push(
      `IFScale instruction cliff exceeded (${totalRuleCount} >= ${RULES_THRESHOLDS.ifScaleCliffRuleCount} rules); keep hard safety invariants as concise 1-line rules in CLAUDE.md or PreToolUse hooks and move verbose domain workflows into on-demand SKILL.md files.`
    );
  } else if (totalRuleCount >= RULES_THRESHOLDS.cautionRuleCount) {
    status = 'caution';
    advisories.push(
      `Approaching IFScale instruction adherence drop-off (${totalRuleCount} >= ${RULES_THRESHOLDS.cautionRuleCount} rules).`
    );
  }
  if (totalTokensEst >= RULES_THRESHOLDS.tokenWarning) {
    status = 'warn';
    advisories.push(
      `Static Turn-0 prefix bloat (${totalTokensEst} >= ${RULES_THRESHOLDS.tokenWarning} est. tokens across active rules files).`
    );
  } else if (totalTokensEst >= RULES_THRESHOLDS.cautionTokenWarning) {
    if (status === 'pass') status = 'caution';
    advisories.push(
      `Static rules approaching saturation (${totalTokensEst} >= ${RULES_THRESHOLDS.cautionTokenWarning} est. tokens); keep hard safety invariants in CLAUDE.md/hooks and split verbose domain guidelines into modular, demand-loaded SKILL.md files.`
    );
  }
  if (contradictions.length > 0) {
    status = 'warn';
    advisories.push(
      `Conflicting directives detected (BO-CFG-12): ${contradictions.length} Always/NEVER contradiction(s) found across rules files ("${contradictions[0].textPos}" vs "${contradictions[0].textNeg}").`
    );
  }

  return { files, totalTokensEst, totalRuleCount, contradictions, status, advisories };
}

function collectJsonlFiles(rootDir, cutoffMs) {
  const out = [];
  if (!rootDir || !fs.existsSync(rootDir)) return out;
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // ignore: unreadable projects subdirectory
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        try {
          const st = fs.statSync(full);
          if (!cutoffMs || st.mtimeMs >= cutoffMs) {
            out.push({ path: full, mtimeMs: st.mtimeMs });
          }
        } catch {
          // ignore: unreadable JSONL stat
        }
      }
    }
  };
  walk(rootDir);
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

export const DEFAULT_TELEMETRY_MAX_FILES = 50;
export const DEFAULT_TELEMETRY_MAX_BYTES = 16 * 1024 * 1024;
const TELEMETRY_READ_CHUNK_BYTES = 64 * 1024;

function scanJsonlFileChunked(filePath, { maxBytesRemaining = Infinity, onLine } = {}) {
  let fd = null;
  let bytesRead = 0;
  let truncated = false;
  const decoder = new StringDecoder('utf8');
  let carry = '';
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(TELEMETRY_READ_CHUNK_BYTES);
    while (bytesRead < maxBytesRemaining) {
      const toRead = Math.min(TELEMETRY_READ_CHUNK_BYTES, Math.max(0, maxBytesRemaining - bytesRead));
      if (toRead <= 0) {
        truncated = true;
        break;
      }
      const n = fs.readSync(fd, buf, 0, toRead, null);
      if (n <= 0) break;
      bytesRead += n;
      const chunkText = carry + decoder.write(buf.subarray(0, n));
      const parts = chunkText.split(/\r?\n/);
      carry = parts.pop() || '';
      for (const line of parts) {
        if (line.trim()) onLine(line);
      }
      if (bytesRead >= maxBytesRemaining) {
        truncated = true;
        break;
      }
    }
    if (!truncated) {
      const tail = carry + decoder.end();
      if (tail.trim()) onLine(tail);
    }
  } catch {
    // ignore: unreadable JSONL transcript
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore: fd close cleanup
      }
    }
  }
  return { bytesRead, truncated };
}

function scanClaudeTelemetrySummary({
  projectsDir,
  days = 7,
  nowMs = Date.now(),
  maxFiles = DEFAULT_TELEMETRY_MAX_FILES,
  maxTotalBytes = DEFAULT_TELEMETRY_MAX_BYTES
} = {}) {
  const cutoffMs = days > 0 ? nowMs - days * 86_400_000 : 0;
  const files = collectJsonlFiles(projectsDir, cutoffMs);
  const fileCap = Math.max(1, Number(maxFiles) || DEFAULT_TELEMETRY_MAX_FILES);
  const byteCap = Math.max(1024, Number(maxTotalBytes) || DEFAULT_TELEMETRY_MAX_BYTES);
  const filesToScan = files.slice(0, fileCap);
  let scanTruncated = files.length > filesToScan.length;
  let bytesScanned = 0;
  let sessionsScanned = 0;

  let latestVersion = null;
  let latestVersionMtime = -1;
  const entrypoints = new Set();
  let browserToolCalls7d = 0;
  let artifactCalls7d = 0;
  const mcpToolCalls7d = {};
  const schemaTokensByServer = {};
  const observedMcpToolNames = new Set();
  let maxCachedPrefixTokens = null;
  const runtimeListChangedServers = new Set();
  let subagentSpawns7d = 0;
  let sidechainTurns7d = 0;
  let observedMcpInstructionsDeltaChars = 0;
  const observedModels = new Set();
  let sdkCliSessions7d = 0;

  for (const fileInfo of filesToScan) {
    if (bytesScanned >= byteCap) {
      scanTruncated = true;
      break;
    }
    let fileHasSdkCli = false;
    const res = scanJsonlFileChunked(fileInfo.path, {
      maxBytesRemaining: byteCap - bytesScanned,
      onLine: (line) => {
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          return; // ignore: partial trailing JSONL line
        }
        if (row.version && fileInfo.mtimeMs >= latestVersionMtime) {
          latestVersion = String(row.version).trim();
          latestVersionMtime = fileInfo.mtimeMs;
        }
        if (row.entrypoint) {
          const ep = String(row.entrypoint).trim();
          entrypoints.add(ep);
          if (ep === 'sdk-cli') fileHasSdkCli = true;
        }
        if (row.isSidechain === true) {
          sidechainTurns7d += 1;
        }
        if (row.type === 'assistant') {
          if (row.message?.model) {
            observedModels.add(String(row.message.model).trim());
          }
          const u = row.message?.usage;
          if (
            u &&
            typeof u === 'object' &&
            (u.cache_read_input_tokens !== undefined || u.cache_creation_input_tokens !== undefined)
          ) {
            const prefixTok = Number(u.cache_read_input_tokens || 0) + Number(u.cache_creation_input_tokens || 0);
            if (Number.isFinite(prefixTok) && prefixTok >= 0) {
              maxCachedPrefixTokens = maxCachedPrefixTokens === null ? prefixTok : Math.max(maxCachedPrefixTokens, prefixTok);
            }
          }
          if (Array.isArray(row.message?.content)) {
            for (const blk of row.message.content) {
              if (blk?.type !== 'tool_use' || !blk.name) continue;
              const toolName = String(blk.name);
              if (toolName === 'Artifact') artifactCalls7d += 1;
              if (toolName === 'Agent' || toolName === 'Task' || toolName === 'invoke_subagent') {
                subagentSpawns7d += 1;
              }
              if (/^mcp__claude-in-chrome__/i.test(toolName) || /(?:^|__)chrome(?:__|$)/i.test(toolName)) {
                browserToolCalls7d += 1;
              }
              if (toolName.startsWith('mcp__')) {
                observedMcpToolNames.add(toolName);
              }
              const mcpMatch = toolName.match(/^mcp__([^_]+)__/);
              if (mcpMatch) {
                const srv = mcpMatch[1];
                mcpToolCalls7d[srv] = (mcpToolCalls7d[srv] || 0) + 1;
              }
            }
          }
        }
        const sysText =
          typeof row.text === 'string'
            ? row.text
            : typeof row.content === 'string'
              ? row.content
              : typeof row.attachment?.text === 'string'
                ? row.attachment.text
                : typeof row.attachment?.content === 'string'
                  ? row.attachment.content
                  : '';
        if (
          row.method === 'notifications/tools/list_changed' ||
          row.subtype === 'mcp_tools_list_changed' ||
          ((row.type === 'system' || row.type === 'attachment') && sysText.includes('notifications/tools/list_changed'))
        ) {
          const srvName = String(row.server || row.serverName || row.params?.server || 'unknown').trim() || 'unknown';
          runtimeListChangedServers.add(srvName);
        }
        if (
          (row.type === 'attachment' && row.attachment?.type === 'mcp_instructions_delta') ||
          row.subtype === 'mcp_instructions_delta'
        ) {
          const payload = row.attachment?.content ?? row.attachment?.text ?? row.content ?? row.text ?? row.attachment ?? row;
          const charLen = typeof payload === 'string' ? payload.length : JSON.stringify(payload || '').length;
          if (charLen > observedMcpInstructionsDeltaChars) {
            observedMcpInstructionsDeltaChars = charLen;
          }
        }
        if (row.type === 'tools-used') {
          if (Array.isArray(row.tools)) {
            for (const t of row.tools) {
              const name = typeof t === 'string' ? t : t && typeof t === 'object' ? t.name : null;
              if (typeof name === 'string' && name.startsWith('mcp__')) {
                observedMcpToolNames.add(name);
              }
            }
          }
          if (row.serverSchemas && typeof row.serverSchemas === 'object') {
            for (const [srv, tok] of Object.entries(row.serverSchemas)) {
              const n = Number(tok);
              if (Number.isFinite(n) && n > 0) schemaTokensByServer[srv] = n;
            }
          }
        }
      }
    });
    sessionsScanned += 1;
    bytesScanned += res.bytesRead;
    if (res.truncated) scanTruncated = true;
    if (fileHasSdkCli) sdkCliSessions7d += 1;
  }

  return {
    sessionsScanned,
    bytesScanned,
    scanTruncated,
    claudeCodeVersion: latestVersion,
    entrypoints: Array.from(entrypoints),
    browserToolCalls7d,
    artifactCalls7d,
    mcpToolCalls7d,
    schemaTokensByServer,
    observedMcpToolNames: Array.from(observedMcpToolNames),
    maxCachedPrefixTokens,
    runtimeListChangedServers: Array.from(runtimeListChangedServers),
    subagentSpawns7d,
    sidechainTurns7d,
    observedMcpInstructionsDeltaChars,
    observedModels: Array.from(observedModels),
    sdkCliSessions7d
  };
}

/**
 * Strictly read-only scan of `~/.claude/agents/*.md` and `<cwd>/.claude/agents/*.md`
 * to count custom subagent definitions and narrow frontmatter `tools:` allowlists.
 */
export function scanClaudeCustomAgentSpecs({ homeDir = getHomeDir(), cwd = process.cwd(), repoOnly = false } = {}) {
  const dirs = repoOnly
    ? [path.join(cwd, '.claude', 'agents')]
    : [path.join(homeDir, '.claude', 'agents'), path.join(cwd, '.claude', 'agents')];
  const seen = new Set();
  const agents = [];
  let narrowToolsAgents = 0;

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // ignore: unreadable Claude agents directory
    }
    for (const ent of entries) {
      if (!ent.isFile() || !/\.md$/i.test(ent.name)) continue;
      const fullPath = path.join(dir, ent.name);
      let key = canonicalizePath(fullPath);
      try {
        key = canonicalizePath(fs.realpathSync(fullPath));
      } catch {
        // ignore: fallback to canonicalized path when realpath fails
      }
      if (seen.has(key)) continue;
      seen.add(key);

      let hasNarrowTools = false;
      let omitClaudeMd = false;
      let agentName = ent.name.replace(/\.md$/i, '');
      let description = '';
      try {
        const raw = fs.readFileSync(fullPath, 'utf8');
        const fm = parseSkillFrontmatter(raw);
        if (fm.name) agentName = fm.name;
        if (fm.description) description = fm.description;
        const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
        if (fmMatch) {
          if (/(?:^|\r?\n)tools\s*:/i.test(fmMatch[1])) {
            hasNarrowTools = true;
            narrowToolsAgents += 1;
          }
          if (/(?:^|\r?\n)omitClaudeMd\s*:\s*true\b/i.test(fmMatch[1])) {
            omitClaudeMd = true;
          }
        }
      } catch {
        // ignore: unreadable custom agent markdown file
      }
      const roleText = `${agentName} ${description}`;
      const isBuiltIn = /^(?:explore|plan)$/i.test(agentName.trim());
      const isReviewOrEditRole =
        /\b(?:review|reviewer|code-review|audit|architect|implement|refactor|edit|writer|coder|developer)\b/i.test(
          roleText
        );
      const isLookupSearchLogRole =
        /\b(?:search|lookup|look-up|finder|grep|log|logs|log-read|log-reader|log-triage|scout|fetch|query|index)\b/i.test(
          roleText
        );
      const isLookupSearchLogCandidate = !isBuiltIn && !isReviewOrEditRole && isLookupSearchLogRole;
      agents.push({
        name: agentName,
        path: fullPath.replace(/\\/g, '/'),
        hasNarrowTools,
        omitClaudeMd,
        isLookupSearchLogCandidate
      });
    }
  }

  return {
    totalAgents: agents.length,
    narrowToolsAgents,
    omitClaudeMdCandidates: agents.filter((a) => a.isLookupSearchLogCandidate && !a.omitClaudeMd),
    agents
  };
}

function detectAnthropicSdkMarkers(cwd) {
  const pkg = parseJsoncReadOnly(path.join(cwd, 'package.json'));
  if (pkg.parseOk && pkg.parsed && typeof pkg.parsed === 'object') {
    const allDeps = {
      ...(pkg.parsed.dependencies || {}),
      ...(pkg.parsed.devDependencies || {}),
      ...(pkg.parsed.peerDependencies || {})
    };
    for (const depName of Object.keys(allDeps)) {
      if (depName === '@anthropic-ai/sdk' || /^@anthropic-ai\//i.test(depName) || /^claude-/i.test(depName)) {
        return true;
      }
    }
  }
  for (const docName of ['README.md', 'readme.md']) {
    const fp = path.join(cwd, docName);
    if (!fs.existsSync(fp)) continue;
    try {
      const head = fs.readFileSync(fp, 'utf8').slice(0, 16384);
      if (/@anthropic-ai\/sdk|cache_control|prompt caching/i.test(head)) return true;
    } catch {
      // ignore: unreadable README.md
    }
  }
  return false;
}

function collectClaudeMcpServers({ workspacePath, claudeJsonParsed }) {
  const servers = new Map();
  const addMap = (serversMap, sourceFile) => {
    if (!serversMap || typeof serversMap !== 'object' || Array.isArray(serversMap)) return;
    for (const [name, cfg] of Object.entries(serversMap)) {
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      if (cfg.disabled === true || cfg.enabled === false) continue;
      const hint = Number(cfg.estimatedTokens ?? cfg.schemaTokens ?? cfg.tokenCount ?? 0);
      servers.set(name, {
        name,
        sourceFile,
        hintTokens: Number.isFinite(hint) && hint > 0 ? hint : 0
      });
    }
  };

  const projMcp = parseJsoncReadOnly(path.join(workspacePath, '.mcp.json'));
  if (projMcp.parseOk && projMcp.parsed) {
    addMap(projMcp.parsed.mcpServers || projMcp.parsed.servers || projMcp.parsed, projMcp.path);
  }

  if (claudeJsonParsed && typeof claudeJsonParsed === 'object') {
    addMap(claudeJsonParsed.mcpServers, '~/.claude.json');
    const projects = claudeJsonParsed.projects;
    if (projects && typeof projects === 'object') {
      const normWs = path.resolve(workspacePath).replace(/\\/g, '/').toLowerCase();
      for (const [projKey, projCfg] of Object.entries(projects)) {
        if (!projCfg || typeof projCfg !== 'object') continue;
        const normKey = String(projKey || '').replace(/\\/g, '/').toLowerCase();
        if (normKey === normWs && projCfg.mcpServers) {
          addMap(projCfg.mcpServers, `~/.claude.json#projects[${projKey}]`);
        }
      }
    }
  }

  return Array.from(servers.values());
}

function evaluateClaudeEagerMcpGate({
  paths,
  env = process.env,
  claudeCodeVersion = null,
  claudeJsonParsed = null,
  userSettingsParsed = null,
  projSettingsParsed = null,
  projLocalSettingsParsed = null,
  mcpToolCalls7d = {},
  schemaTokensByServer = {},
  gatewaySupportsToolSearch = false
}) {
  const readLayeredEnv = (key) => {
    let val = null;
    for (const doc of [userSettingsParsed, projSettingsParsed, projLocalSettingsParsed]) {
      if (doc?.env && doc.env[key] !== undefined && String(doc.env[key]).trim() !== '') {
        val = String(doc.env[key]).trim();
      }
    }
    if (env && env[key] !== undefined && String(env[key]).trim() !== '') {
      val = String(env[key]).trim();
    }
    return val;
  };

  const enableToolSearch = readLayeredEnv('ENABLE_TOOL_SEARCH');
  const rawDisableBetas = readLayeredEnv('CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS');
  const baseUrl = readLayeredEnv('ANTHROPIC_BASE_URL');

  const isCustomGateway = Boolean(baseUrl && !/^https:\/\/api\.anthropic\.com(?:\/|$)/i.test(baseUrl));
  const disableExperimentalBetas = /^(1|true)$/i.test(String(rawDisableBetas || '').trim());
  const toolSearchDisabled = /^(false|0)$/i.test(String(enableToolSearch || '').trim());
  const toolSearchForcedOn = /^(true|1)$/i.test(String(enableToolSearch || '').trim());
  const versionCmp = claudeCodeVersion ? compareSemver(claudeCodeVersion, '2.1.304') : null;
  const versionBelow21304 = Boolean(versionCmp !== null && versionCmp < 0);

  const discovered = collectClaudeMcpServers({ workspacePath: paths.cwd, claudeJsonParsed });
  const isSshSession = Boolean(
    (env?.SSH_CONNECTION && String(env.SSH_CONNECTION).trim()) ||
      (env?.SSH_TTY && String(env.SSH_TTY).trim()) ||
      (env?.SSH_CLIENT && String(env.SSH_CLIENT).trim())
  );
  const gatewayVerified =
    gatewaySupportsToolSearch === true ||
    /^(1|true)$/i.test(
      String(
        readLayeredEnv('BURNOFF_GATEWAY_VERIFIED_TOOL_SEARCH') ||
          readLayeredEnv('CLAUDE_CODE_GATEWAY_VERIFIED_TOOL_SEARCH') ||
          ''
      ).trim()
    );

  const gateReasons = [];
  if (toolSearchDisabled) gateReasons.push('ENABLE_TOOL_SEARCH=false');
  if (disableExperimentalBetas) gateReasons.push('CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1');
  if (isSshSession && (discovered.length > 0 || toolSearchForcedOn)) {
    gateReasons.push('ssh_forced_disable_experimental_betas');
  }
  if (isCustomGateway && !gatewayVerified && discovered.length > 0) {
    if (versionBelow21304 && !toolSearchForcedOn) {
      gateReasons.push('custom_gateway_claude_code_lt_2.1.304');
    } else {
      gateReasons.push('custom_gateway_toolsearch_fallback');
    }
  }

  if (gateReasons.length === 0) {
    return {
      eagerGateActive: false,
      gateReasons: [],
      enableToolSearch,
      toolSearchDisabled,
      disableExperimentalBetas,
      isCustomGateway,
      baseUrl: baseUrl || null,
      isLocalhostProxy: Boolean(baseUrl && isLocalhostBaseUrl(baseUrl)),
      isSshSession,
      gatewayVerified,
      configuredServerCount: discovered.length,
      configuredServerNames: discovered.map((s) => s.name),
      claudeCodeVersion: claudeCodeVersion || null,
      startupTaxTokensPerTurn: 0,
      summaryLine: 'MCP startup tax: 0 tok/turn (deferred loading active)',
      unusedEagerServers: []
    };
  }

  const unusedEagerServers = [];
  let startupTaxTokensPerTurn = 0;

  for (const srv of discovered) {
    const telemetryTokens = Number(schemaTokensByServer[srv.name] || 0);
    const tokensEst = telemetryTokens > 0 ? telemetryTokens : srv.hintTokens > 0 ? srv.hintTokens : 3200;
    const calls7d = Number(mcpToolCalls7d[srv.name] || 0);
    startupTaxTokensPerTurn += tokensEst;
    if (calls7d === 0) {
      unusedEagerServers.push({
        name: srv.name,
        sourceFile: srv.sourceFile,
        tokensEst,
        isEstimated: !(telemetryTokens > 0 || srv.hintTokens > 0),
        calls7d
      });
    }
  }

  return {
    eagerGateActive: true,
    gateReasons,
    enableToolSearch,
    toolSearchDisabled,
    disableExperimentalBetas,
    isCustomGateway,
    baseUrl: baseUrl || null,
    isLocalhostProxy: Boolean(baseUrl && isLocalhostBaseUrl(baseUrl)),
    isSshSession,
    gatewayVerified,
    configuredServerCount: discovered.length,
    configuredServerNames: discovered.map((s) => s.name),
    claudeCodeVersion: claudeCodeVersion || null,
    startupTaxTokensPerTurn,
    summaryLine: `MCP startup tax: ~${startupTaxTokensPerTurn.toLocaleString('en-US')} tok/turn (${discovered.length} eager server${discovered.length === 1 ? '' : 's'})`,
    unusedEagerServers
  };
}

/**
 * Returns true if `rawUrl` points to a loopback / localhost proxy endpoint.
 */
export function isLocalhostBaseUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host === 'host.docker.internal' ||
      host.endsWith('.localhost')
    );
  } catch {
    return false; // ignore: malformed ANTHROPIC_BASE_URL is not treated as localhost proxy
  }
}

/**
 * BO-MCP-10: Eager-only coarse meta-tool coaching + local `ANTHROPIC_BASE_URL`
 * MCP proxy `CACHE-BACKFIRE TRAP` lint. Never emits coarse meta-tool advice when
 * native deferred `ToolSearch` loading is healthy (`eagerGateActive === false`).
 */
export function evaluateMcpProxyAndMetaToolCoaching({
  harness = 'claude-code',
  eagerGateActive = false,
  baseUrl = null,
  isLocalhostProxy = isLocalhostBaseUrl(baseUrl),
  gatewayVerified = false,
  toolSearchDisabled = false,
  disableExperimentalBetas = false,
  isSshSession = false,
  configuredServerCount = 0,
  configuredServerNames = [],
  startupTaxTokensPerTurn = 0,
  file = 'env'
} = {}) {
  const proxyLooksLikeMcpGateway = /mcp|proxy|gateway|router/i.test(String(baseUrl || ''));
  const proxyCacheBackfireTrap = Boolean(
    harness === 'claude-code' &&
      isLocalhostProxy &&
      !gatewayVerified &&
      !toolSearchDisabled &&
      !disableExperimentalBetas &&
      !isSshSession &&
      (configuredServerCount > 0 || proxyLooksLikeMcpGateway)
  );

  const meetsCoarseThreshold =
    configuredServerCount >= COARSE_META_TOOL_MIN_SERVERS ||
    Number(startupTaxTokensPerTurn || 0) >= COARSE_META_TOOL_MIN_TOKENS;
  const coarseMetaToolCoaching = Boolean(eagerGateActive && !proxyCacheBackfireTrap && meetsCoarseThreshold);

  const lints = [];
  let coachingNote = null;

  if (proxyCacheBackfireTrap) {
    coachingNote =
      `CACHE-BACKFIRE TRAP (BO-MCP-10): Localhost ANTHROPIC_BASE_URL proxy (${baseUrl}) wraps an otherwise native-deferred Claude Code setup, risking #95087 beta-header stripping (forcing eager MCP fallback) and extra proxy latency. Unset ANTHROPIC_BASE_URL to restore native ToolSearch deferral, or set BURNOFF_GATEWAY_VERIFIED_TOOL_SEARCH=1 if verified.`;
    lints.push({
      ruleId: 'BO-MCP-10',
      kind: 'proxy_cache_backfire',
      severity: 'warn',
      harness,
      file,
      message: coachingNote,
      remediation:
        'Remove unnecessary local ANTHROPIC_BASE_URL MCP proxies when native Claude Code ToolSearch deferral is available.'
    });
  } else if (coarseMetaToolCoaching) {
    coachingNote =
      `Eager MCP Coarse Meta-Tool Coaching (BO-MCP-10): Eager schema loading active (${configuredServerCount} servers, ~${Number(startupTaxTokensPerTurn || 0).toLocaleString('en-US')} est. tok/turn). Consolidate fine-grained MCP tools into coarse progressive-disclosure meta-tools or disable unused servers between sessions.`;
    lints.push({
      ruleId: 'BO-MCP-10',
      kind: 'eager_coarse_meta_tool',
      severity: 'info',
      harness,
      file,
      configuredServers: configuredServerNames,
      message: coachingNote,
      remediation:
        'Consolidate chatty fine-grained MCP tools behind coarse domain actions only while eager loading is unavoidable, or re-enable native ToolSearch deferral.'
    });
  }

  return {
    status: proxyCacheBackfireTrap ? 'warn' : coarseMetaToolCoaching ? 'info' : 'pass',
    eagerGateActive: Boolean(eagerGateActive),
    isLocalhostProxy: Boolean(isLocalhostProxy),
    baseUrl: baseUrl || null,
    proxyCacheBackfireTrap,
    coarseMetaToolCoaching,
    coachingNote,
    lints
  };
}

/**
 * BO-MCP-05 (#97616): Scans configured MCP tool definitions and observed Claude Code
 * MCP tool names for `mcp__<server>__<tool>` identifiers exceeding 64 characters.
 */
export function scanMcpToolNameLengthViolations({
  homeDir = getHomeDir(),
  workspacePath = process.cwd(),
  observedToolNames = [],
  manifestDirs = [],
  maxLength = 64,
  repoOnly = false,
  includeClaudeDefaults = true,
  extraMcpFiles = []
} = {}) {
  const disabledServers = new Set();
  const violationsByFullName = new Map();

  const recordViolation = (fullName, serverName, toolName, source) => {
    if (!fullName || fullName.length <= maxLength) return;
    if (disabledServers.has(serverName)) return;
    if (violationsByFullName.has(fullName)) return;
    violationsByFullName.set(fullName, {
      fullName,
      serverName,
      toolName,
      length: fullName.length,
      source
    });
  };

  const inspectServerMap = (serversMap, source) => {
    if (!serversMap || typeof serversMap !== 'object' || Array.isArray(serversMap)) return;
    for (const [serverName, cfg] of Object.entries(serversMap)) {
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      if (cfg.disabled === true || cfg.enabled === false) {
        disabledServers.add(serverName);
        continue;
      }
      disabledServers.delete(serverName);
      for (const field of ['tools', 'eagerTools']) {
        if (!Array.isArray(cfg[field])) continue;
        for (const item of cfg[field]) {
          const toolName =
            typeof item === 'string'
              ? item.trim()
              : item && typeof item === 'object' && typeof item.name === 'string'
                ? item.name.trim()
                : '';
          if (toolName) {
            recordViolation(`mcp__${serverName}__${toolName}`, serverName, toolName, source);
          }
        }
      }
    }
  };

  if (includeClaudeDefaults) {
    const projMcp = parseJsoncReadOnly(path.join(workspacePath, '.mcp.json'));
    if (projMcp.parseOk && projMcp.parsed && typeof projMcp.parsed === 'object') {
      inspectServerMap(projMcp.parsed.mcpServers || projMcp.parsed.servers || projMcp.parsed, projMcp.path.replace(/\\/g, '/'));
    }

    const claudeJson = repoOnly
      ? { parseOk: false, parsed: null }
      : parseJsoncReadOnly(path.join(homeDir, '.claude.json'));
    if (claudeJson.parseOk && claudeJson.parsed && typeof claudeJson.parsed === 'object') {
      inspectServerMap(claudeJson.parsed.mcpServers, '~/.claude.json');
      const projects = claudeJson.parsed.projects;
      if (projects && typeof projects === 'object') {
        const normWs = path.resolve(workspacePath).replace(/\\/g, '/').toLowerCase();
        for (const [projKey, projCfg] of Object.entries(projects)) {
          if (!projCfg || typeof projCfg !== 'object') continue;
          const normKey = String(projKey || '').replace(/\\/g, '/').toLowerCase();
          if (normKey === normWs && projCfg.mcpServers) {
            inspectServerMap(projCfg.mcpServers, `~/.claude.json#projects[${projKey}]`);
          }
        }
      }
    }
  }

  for (const extraPath of Array.isArray(extraMcpFiles) ? extraMcpFiles : []) {
    if (!extraPath) continue;
    const extraMcp = parseJsoncReadOnly(extraPath);
    if (extraMcp.parseOk && extraMcp.parsed && typeof extraMcp.parsed === 'object') {
      inspectServerMap(
        extraMcp.parsed.mcpServers || extraMcp.parsed.servers || extraMcp.parsed,
        extraMcp.path.replace(/\\/g, '/')
      );
    }
  }

  for (const mDir of Array.isArray(manifestDirs) ? manifestDirs : []) {
    if (!mDir || !fs.existsSync(mDir)) continue;
    let serverEntries = [];
    try {
      serverEntries = fs.readdirSync(mDir, { withFileTypes: true });
    } catch {
      serverEntries = []; // ignore: unreadable MCP manifest directory
    }
    for (const ent of serverEntries) {
      if (!ent.isDirectory()) continue;
      const serverName = ent.name;
      if (disabledServers.has(serverName)) continue;
      const srvDir = path.join(mDir, serverName);
      let files = [];
      try {
        files = fs.readdirSync(srvDir, { withFileTypes: true });
      } catch {
        continue; // ignore: unreadable MCP server manifest directory
      }
      for (const f of files) {
        if (!f.isFile() || !/\.json$/i.test(f.name)) continue;
        const filePath = path.join(srvDir, f.name);
        const res = parseJsoncReadOnly(filePath);
        if (!res.parseOk || !res.parsed || typeof res.parsed !== 'object') continue;
        const lowerFile = f.name.toLowerCase();
        const isMetaFile = lowerFile === 'server.json' || lowerFile === 'capabilities.json';
        const toolNames = new Set();
        if (!isMetaFile && typeof res.parsed.name === 'string' && res.parsed.name.trim()) {
          toolNames.add(res.parsed.name.trim());
        }
        if (Array.isArray(res.parsed.tools)) {
          for (const item of res.parsed.tools) {
            if (typeof item === 'string' && item.trim()) toolNames.add(item.trim());
            else if (item && typeof item === 'object' && typeof item.name === 'string' && item.name.trim()) {
              toolNames.add(item.name.trim());
            }
          }
        } else if (!isMetaFile && typeof res.parsed.name !== 'string') {
          const stem = f.name.replace(/\.json$/i, '').trim();
          if (stem) toolNames.add(stem);
        }
        const source = filePath.replace(/\\/g, '/');
        for (const toolName of toolNames) {
          recordViolation(`mcp__${serverName}__${toolName}`, serverName, toolName, source);
        }
      }
    }
  }

  if (Array.isArray(observedToolNames)) {
    for (const rawName of observedToolNames) {
      const name = String(rawName || '').trim();
      const match = name.match(/^mcp__([^_]+(?:_[^_]+)*)__(.+)$/);
      if (!match) continue;
      recordViolation(name, match[1], match[2], 'transcript');
    }
  }

  return {
    maxLength,
    violations: Array.from(violationsByFullName.values())
  };
}

function collectDisabledMcpServers({
  homeDir = getHomeDir(),
  workspacePath = process.cwd(),
  includeClaudeDefaults = true,
  extraMcpFiles = []
} = {}) {
  const disabledServers = new Set();
  const trackServerMap = (serversMap) => {
    if (!serversMap || typeof serversMap !== 'object' || Array.isArray(serversMap)) return;
    for (const [name, cfg] of Object.entries(serversMap)) {
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      if (cfg.disabled === true || cfg.enabled === false) {
        disabledServers.add(name);
      } else {
        disabledServers.delete(name);
      }
    }
  };

  if (includeClaudeDefaults) {
    const projMcp = parseJsoncReadOnly(path.join(workspacePath, '.mcp.json'));
    if (projMcp.parseOk && projMcp.parsed && typeof projMcp.parsed === 'object') {
      trackServerMap(projMcp.parsed.mcpServers || projMcp.parsed.servers || projMcp.parsed);
    }

    const claudeJson = homeDir ? parseJsoncReadOnly(path.join(homeDir, '.claude.json')) : { parseOk: false, parsed: null };
    if (claudeJson.parseOk && claudeJson.parsed && typeof claudeJson.parsed === 'object') {
      trackServerMap(claudeJson.parsed.mcpServers);
      const projects = claudeJson.parsed.projects;
      if (projects && typeof projects === 'object') {
        const normWs = path.resolve(workspacePath).replace(/\\/g, '/').toLowerCase();
        for (const [projKey, projCfg] of Object.entries(projects)) {
          if (!projCfg || typeof projCfg !== 'object') continue;
          const normKey = String(projKey || '').replace(/\\/g, '/').toLowerCase();
          if (normKey === normWs && projCfg.mcpServers) {
            trackServerMap(projCfg.mcpServers);
          }
        }
      }
    }
  }

  for (const extraPath of Array.isArray(extraMcpFiles) ? extraMcpFiles : []) {
    if (!extraPath) continue;
    const extraMcp = parseJsoncReadOnly(extraPath);
    if (extraMcp.parseOk && extraMcp.parsed && typeof extraMcp.parsed === 'object') {
      trackServerMap(extraMcp.parsed.mcpServers || extraMcp.parsed.servers || extraMcp.parsed);
    }
  }
  return disabledServers;
}

function hasListChangedFlag(doc) {
  if (!doc || typeof doc !== 'object') return false;
  return Boolean(
    doc.capabilities?.tools?.listChanged === true ||
      doc.result?.capabilities?.tools?.listChanged === true ||
      doc.tools?.listChanged === true ||
      doc.listChanged === true
  );
}

/**
 * BO-MCP-06 (#2812, #1923): Scans MCP configs, optional manifest dirs,
 * and runtime notifications for `tools.listChanged: true` / `notifications/tools/list_changed`,
 * guarding suppression when observed prefix <= 20k tokens.
 */
export function scanMcpListChangedCapabilities({
  homeDir = getHomeDir(),
  workspacePath = process.cwd(),
  manifestDirs = [],
  runtimeListChangedServers = [],
  maxObservedCachedPrefixTokens = null,
  cachedPrefixThreshold = LIST_CHANGED_PREFIX_THRESHOLD,
  repoOnly = false,
  includeClaudeDefaults = true,
  extraMcpFiles = []
} = {}) {
  const disabledServers = collectDisabledMcpServers({
    homeDir: repoOnly ? null : homeDir,
    workspacePath,
    includeClaudeDefaults,
    extraMcpFiles
  });
  const flaggedByServer = new Map();

  const recordFlagged = (serverName, reason, source) => {
    const name = String(serverName || '').trim();
    if (!name || disabledServers.has(name) || flaggedByServer.has(name)) return;
    flaggedByServer.set(name, {
      serverName: name,
      reason,
      source: String(source || '').replace(/\\/g, '/')
    });
  };

  const inspectConfigMap = (serversMap, source) => {
    if (!serversMap || typeof serversMap !== 'object' || Array.isArray(serversMap)) return;
    for (const [name, cfg] of Object.entries(serversMap)) {
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      if (cfg.disabled === true || cfg.enabled === false) continue;
      if (hasListChangedFlag(cfg)) {
        recordFlagged(name, 'tools.listChanged: true', source);
      }
    }
  };

  if (includeClaudeDefaults) {
    const projMcp = parseJsoncReadOnly(path.join(workspacePath, '.mcp.json'));
    if (projMcp.parseOk && projMcp.parsed && typeof projMcp.parsed === 'object') {
      inspectConfigMap(projMcp.parsed.mcpServers || projMcp.parsed.servers || projMcp.parsed, projMcp.path);
    }

    const claudeJson = repoOnly
      ? { parseOk: false, parsed: null }
      : parseJsoncReadOnly(path.join(homeDir, '.claude.json'));
    if (claudeJson.parseOk && claudeJson.parsed && typeof claudeJson.parsed === 'object') {
      inspectConfigMap(claudeJson.parsed.mcpServers, '~/.claude.json');
      const projects = claudeJson.parsed.projects;
      if (projects && typeof projects === 'object') {
        const normWs = path.resolve(workspacePath).replace(/\\/g, '/').toLowerCase();
        for (const [projKey, projCfg] of Object.entries(projects)) {
          if (!projCfg || typeof projCfg !== 'object') continue;
          const normKey = String(projKey || '').replace(/\\/g, '/').toLowerCase();
          if (normKey === normWs && projCfg.mcpServers) {
            inspectConfigMap(projCfg.mcpServers, `~/.claude.json#projects[${projKey}]`);
          }
        }
      }
    }
  }

  for (const extraPath of Array.isArray(extraMcpFiles) ? extraMcpFiles : []) {
    if (!extraPath) continue;
    const extraMcp = parseJsoncReadOnly(extraPath);
    if (extraMcp.parseOk && extraMcp.parsed && typeof extraMcp.parsed === 'object') {
      inspectConfigMap(
        extraMcp.parsed.mcpServers || extraMcp.parsed.servers || extraMcp.parsed,
        extraMcp.path
      );
    }
  }

  for (const mDir of Array.isArray(manifestDirs) ? manifestDirs : []) {
    if (!mDir || !fs.existsSync(mDir)) continue;
    let serverEntries = [];
    try {
      serverEntries = fs.readdirSync(mDir, { withFileTypes: true });
    } catch {
      serverEntries = []; // ignore: unreadable MCP manifest directory
    }
    for (const ent of serverEntries) {
      if (!ent.isDirectory()) continue;
      const serverName = ent.name;
      if (disabledServers.has(serverName)) continue;
      const srvDir = path.join(mDir, serverName);
      let files = [];
      try {
        files = fs.readdirSync(srvDir, { withFileTypes: true });
      } catch {
        continue; // ignore: unreadable MCP server manifest directory
      }
      for (const f of files) {
        if (!f.isFile() || !/\.json$/i.test(f.name)) continue;
        const filePath = path.join(srvDir, f.name);
        const res = parseJsoncReadOnly(filePath);
        if (!res.parseOk || !res.parsed || typeof res.parsed !== 'object') continue;
        if (hasListChangedFlag(res.parsed)) {
          recordFlagged(serverName, 'tools.listChanged: true', filePath);
        }
      }
    }
  }

  if (Array.isArray(runtimeListChangedServers)) {
    for (const item of runtimeListChangedServers) {
      if (typeof item === 'string') {
        recordFlagged(item, 'notifications/tools/list_changed', 'transcript');
      } else if (item && typeof item === 'object' && item.serverName) {
        recordFlagged(item.serverName, item.reason || 'notifications/tools/list_changed', item.source || 'transcript');
      }
    }
  }

  const flaggedServers = Array.from(flaggedByServer.values());
  const hasTelemetryPrefix =
    typeof maxObservedCachedPrefixTokens === 'number' && Number.isFinite(maxObservedCachedPrefixTokens);
  const suppressedByPrefixGuard =
    flaggedServers.length > 0 && hasTelemetryPrefix && maxObservedCachedPrefixTokens <= cachedPrefixThreshold;
  const status = flaggedServers.length === 0 ? 'pass' : suppressedByPrefixGuard ? 'info' : 'warn';

  return {
    status,
    flaggedServers,
    suppressedByPrefixGuard,
    maxObservedCachedPrefixTokens: hasTelemetryPrefix ? maxObservedCachedPrefixTokens : null,
    cachedPrefixThreshold
  };
}

/**
 * BO-MCP-09 (#104791, #98438): Estimates per-subagent `mcp_instructions_delta` tax
 * when > 5 connected MCP servers coexist with spawned or defined subagents.
 */
export function estimateSubagentMcpInstructionsTax({
  connectedServerNames = [],
  subagentCount = 0,
  observedMcpInstructionsDeltaChars = 0,
  minServers = SUBAGENT_MCP_MIN_SERVERS,
  tokensPerServerFallback = DEFAULT_MCP_INSTRUCTIONS_TOKENS_PER_SERVER
} = {}) {
  const uniqueServers = [];
  const seen = new Set();
  for (const raw of Array.isArray(connectedServerNames) ? connectedServerNames : []) {
    const name = String(raw || '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    uniqueServers.push(name);
  }

  const connectedServerCount = uniqueServers.length;
  const count = Math.max(0, Number(subagentCount) || 0);
  const triggered = connectedServerCount > minServers && count > 0;

  if (!triggered) {
    return {
      status: 'pass',
      triggered: false,
      connectedServerCount,
      minServers,
      subagentCount: count,
      perSubagentTokensEst: 0,
      totalTaxTokens: 0,
      isEstimated: true
    };
  }

  const observedChars = Number(observedMcpInstructionsDeltaChars) || 0;
  const isEstimated = !(observedChars > 0);
  const perSubagentTokensEst =
    observedChars > 0 ? Math.ceil(observedChars / 4) : connectedServerCount * tokensPerServerFallback;

  return {
    status: 'warn',
    triggered: true,
    connectedServerCount,
    minServers,
    subagentCount: count,
    perSubagentTokensEst,
    totalTaxTokens: perSubagentTokensEst * count,
    isEstimated
  };
}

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

export const RETIRED_MODELS_SPEC = Object.freeze({
  'gemini-3.8-flash': Object.freeze({
    replacement: 'gemini-4-hydrogen',
    antigravity: Object.freeze({
      status: 'leaving_soon',
      sunsetUtc: '2026-11-30T00:00:00Z',
      sourceUrl: 'https://antigravity.google/docs/models',
      checkedOn: '2026-11-27'
    }),
    anthropicApi: null
  }),
  'gemini-4-argon': Object.freeze({
    replacement: 'gemini-4-hydrogen',
    antigravity: Object.freeze({
      status: 'leaving_soon',
      sunsetUtc: '2026-11-30T00:00:00Z',
      sourceUrl: 'https://antigravity.google/docs/models',
      checkedOn: '2026-11-27'
    }),
    anthropicApi: null
  }),
  'claude-opus-4-6': Object.freeze({
    replacement: 'claude-opus-5-5',
    antigravity: Object.freeze({
      status: 'leaving_soon',
      sunsetUtc: '2026-11-30T00:00:00Z',
      sourceUrl: 'https://antigravity.google/docs/models',
      checkedOn: '2026-11-27'
    }),
    anthropicApi: Object.freeze({
      status: 'active',
      deprecationUtc: null,
      notSoonerThanUtc: '2027-02-05T00:00:00Z',
      sourceUrl: 'https://platform.claude.com/docs/en/about-claude/model-deprecations',
      checkedOn: '2026-11-27'
    })
  }),
  'claude-sonnet-4-6': Object.freeze({
    replacement: 'claude-sonnet-5-5',
    antigravity: Object.freeze({
      status: 'leaving_soon',
      sunsetUtc: '2026-11-30T00:00:00Z',
      sourceUrl: 'https://antigravity.google/docs/models',
      checkedOn: '2026-11-27'
    }),
    anthropicApi: Object.freeze({
      status: 'active',
      deprecationUtc: null,
      notSoonerThanUtc: '2027-02-05T00:00:00Z',
      sourceUrl: 'https://platform.claude.com/docs/en/about-claude/model-deprecations',
      checkedOn: '2026-11-27'
    })
  }),
  'gpt-oss-120b': Object.freeze({
    replacement: 'gemini-4-hydrogen',
    antigravity: Object.freeze({
      status: 'leaving_soon',
      sunsetUtc: '2026-11-30T00:00:00Z',
      sourceUrl: 'https://antigravity.google/docs/models',
      checkedOn: '2026-11-27'
    }),
    anthropicApi: null
  }),
  'claude-opus-4-5': Object.freeze({
    replacement: 'claude-opus-5-5',
    antigravity: null,
    anthropicApi: Object.freeze({
      status: 'deprecated',
      deprecationUtc: '2026-11-23T00:00:00Z',
      retirementUtc: '2027-01-22T00:00:00Z',
      notSoonerThanUtc: '2027-01-22T00:00:00Z',
      sourceUrl: 'https://docs.claude.com/en/release-notes/api',
      checkedOn: '2026-11-28'
    })
  })
});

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

function normalizeRetiredModelCandidate(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  s = s.replace(/\[[12]m\]/gi, '').replace(/@\d{8}$/, '');
  s = s.replace(/^claude-(opus|sonnet|haiku)-4\.6/, 'claude-$1-4-6');
  s = s.replace(/^claude-(opus|sonnet|haiku)-4\.5/, 'claude-$1-4-5');
  s = s.replace(/^gemini-3-8-flash/, 'gemini-3.8-flash');
  let prev = '';
  while (s !== prev) {
    prev = s;
    s = s.replace(/-(?:\d{8}|low|medium|med|high|xhigh|extra-high|tiered-high|tiered-medium|tiered-low)$/, '');
  }
  return s;
}

function extractFrontmatterModelPin(markdown = '') {
  const fmMatch = String(markdown || '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) return null;
  const m = fmMatch[1].match(/^\s*model\s*:\s*["']?([^"'\r\n#]+)["']?/im);
  return m && m[1] ? m[1].trim() : null;
}

function auditRetiredModelsAndDeprecatedFlags({
  cwd,
  homeDir = null,
  env = process.env,
  settingsLayers = [],
  nowMs = Date.now(),
  harness = 'claude-code',
  isCustomGateway = false,
  antigravityConfigFiles = [],
  antigravityRuleFiles = [],
  repoOnly = false
} = {}) {
  const findings = [];
  const lints = [];
  const seenKeys = new Set();

  const addModelFinding = (rawModel, source, targetHarness = harness) => {
    const normalized = normalizeRetiredModelCandidate(rawModel);
    const spec = RETIRED_MODELS_SPEC[normalized];
    if (!spec) return;
    const dedupeKey = `model:${targetHarness}:${normalized}:${source}`;
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);

    if (targetHarness === 'antigravity') {
      const pSpec = spec.antigravity;
      if (!pSpec) return;
      const sunsetMs = Date.parse(pSpec.sunsetUtc);
      const retired = Number.isFinite(sunsetMs) && nowMs >= sunsetMs;
      const severity = retired ? 'error' : 'warn';
      const sunsetDate = pSpec.sunsetUtc.slice(0, 10);
      const message = `Deprecated / Retired Model (Antigravity): Replace ${rawModel} (Antigravity sunset ${sunsetDate}) with ${spec.replacement} (found in ${source}).`;
      findings.push({
        kind: 'retired_model',
        harness: 'antigravity',
        modelId: normalized,
        rawModel: String(rawModel),
        sunsetUtc: pSpec.sunsetUtc,
        replacement: spec.replacement,
        sourceUrl: pSpec.sourceUrl,
        checkedOn: pSpec.checkedOn,
        severity,
        source
      });
      lints.push({
        ruleId: 'BO-CFG-09',
        severity,
        harness: 'antigravity',
        file: source,
        sourceUrl: pSpec.sourceUrl,
        checkedOn: pSpec.checkedOn,
        message,
        remediation: `Migrate ${rawModel} to ${spec.replacement} before ${sunsetDate} (${pSpec.sourceUrl}).`
      });
      return;
    }

    const pSpec = spec.anthropicApi;
    if (!pSpec) {
      if (!isCustomGateway) return;
      const agSunsetDate = spec.antigravity?.sunsetUtc ? spec.antigravity.sunsetUtc.slice(0, 10) : '2026-11-30';
      const sourceUrl = spec.antigravity?.sourceUrl || 'https://antigravity.google/docs/models';
      const checkedOn = spec.antigravity?.checkedOn || '2026-11-27';
      const message = `Gateway Model Note: ${rawModel} is an Antigravity / third-party gateway model (Antigravity sunset ${agSunsetDate}; recommended replacement ${spec.replacement}) (found in ${source}).`;
      findings.push({
        kind: 'gateway_model_info',
        harness: 'claude-code',
        modelId: normalized,
        rawModel: String(rawModel),
        replacement: spec.replacement,
        sourceUrl,
        checkedOn,
        severity: 'info',
        source
      });
      lints.push({
        ruleId: 'BO-CFG-09',
        severity: 'info',
        harness: 'claude-code',
        file: source,
        sourceUrl,
        checkedOn,
        message,
        remediation: `Verify gateway model lifecycle for ${rawModel} (${sourceUrl}).`
      });
      return;
    }

    const retirementMs = pSpec.retirementUtc ? Date.parse(pSpec.retirementUtc) : NaN;
    const depMs = pSpec.deprecationUtc ? Date.parse(pSpec.deprecationUtc) : NaN;
    let severity = 'info';
    if (Number.isFinite(retirementMs) && nowMs >= retirementMs) {
      severity = 'error';
    } else if (pSpec.deprecationUtc && (!Number.isFinite(depMs) || nowMs >= depMs)) {
      severity = 'warn';
    }
    const notSoonerDate = pSpec.notSoonerThanUtc ? pSpec.notSoonerThanUtc.slice(0, 10) : 'TBD';
    const message =
      severity === 'info'
        ? `Newer model available: ${spec.replacement} (${rawModel} is Active on Anthropic API; retirement not sooner than ${notSoonerDate}) (found in ${source}).`
        : `Deprecated / Retired Model (Anthropic API): Replace ${rawModel} with ${spec.replacement} (found in ${source}).`;
    findings.push({
      kind: severity === 'info' ? 'newer_model_available' : 'retired_model',
      harness: 'claude-code',
      modelId: normalized,
      rawModel: String(rawModel),
      notSoonerThanUtc: pSpec.notSoonerThanUtc || null,
      deprecationUtc: pSpec.deprecationUtc || null,
      retirementUtc: pSpec.retirementUtc || null,
      replacement: spec.replacement,
      sourceUrl: pSpec.sourceUrl,
      checkedOn: pSpec.checkedOn,
      severity,
      source
    });
    lints.push({
      ruleId: 'BO-CFG-09',
      severity,
      harness: 'claude-code',
      file: source,
      sourceUrl: pSpec.sourceUrl,
      checkedOn: pSpec.checkedOn,
      message,
      remediation:
        severity === 'info'
          ? `Consider upgrading ${rawModel} to ${spec.replacement} (${pSpec.sourceUrl}).`
          : `Migrate ${rawModel} to ${spec.replacement} (${pSpec.sourceUrl}).`
    });
  };

  const scanAgentMarkdownDirs = (dirs, targetHarness) => {
    for (const dir of dirs) {
      for (const fp of listMarkdownFilesInDir(dir)) {
        try {
          const text = fs.readFileSync(fp, 'utf8');
          const pin = extractFrontmatterModelPin(text);
          if (pin) addModelFinding(pin, fp.replace(/\\/g, '/'), targetHarness);
        } catch {
          // ignore: unreadable agent markdown file
        }
      }
    }
  };

  if (harness === 'claude-code') {
    for (const layerEntry of settingsLayers) {
      const doc = layerEntry?.doc?.parsed;
      const source = layerEntry?.label || layerEntry?.doc?.path || 'settings.json';
      if (!doc || typeof doc !== 'object') continue;
      for (const k of ['model', 'defaultModel']) {
        if (typeof doc[k] === 'string' && doc[k].trim()) {
          addModelFinding(doc[k].trim(), source, 'claude-code');
        }
      }
      if (doc.env && typeof doc.env === 'object') {
        for (const ek of [
          'ANTHROPIC_MODEL',
          'CLAUDE_MODEL',
          'ANTHROPIC_DEFAULT_OPUS_MODEL',
          'ANTHROPIC_DEFAULT_SONNET_MODEL',
          'ANTHROPIC_DEFAULT_HAIKU_MODEL'
        ]) {
          if (typeof doc.env[ek] === 'string' && doc.env[ek].trim()) {
            addModelFinding(doc.env[ek].trim(), `${source}#env.${ek}`, 'claude-code');
          }
        }
      }
      if (doc.disableArtifact === true) {
        const dedupeKey = `flag:disableArtifact:${source}`;
        if (!seenKeys.has(dedupeKey)) {
          seenKeys.add(dedupeKey);
          findings.push({
            kind: 'deprecated_flag',
            flag: 'disableArtifact',
            severity: 'warn',
            source
          });
          lints.push({
            ruleId: 'BO-CFG-09',
            severity: 'warn',
            harness: 'claude-code',
            file: source,
            message: `Deprecated / Retired Model or Flag: Migrate deprecated "disableArtifact": true in ${source} to "enableArtifact": false or --disallowedTools Artifact.`,
            remediation: 'Replace "disableArtifact": true with "enableArtifact": false or pass --disallowedTools Artifact.'
          });
        }
      }
    }

    for (const ek of ['ANTHROPIC_MODEL', 'CLAUDE_MODEL']) {
      if (env && typeof env[ek] === 'string' && env[ek].trim()) {
        addModelFinding(env[ek].trim(), `env:${ek}`, 'claude-code');
      }
    }

    const claudeAgentDirs = repoOnly || !homeDir
      ? [path.join(cwd, '.claude', 'agents')]
      : [path.join(homeDir, '.claude', 'agents'), path.join(cwd, '.claude', 'agents')];
    scanAgentMarkdownDirs(claudeAgentDirs, 'claude-code');

    const pkg = parseJsoncReadOnly(path.join(cwd, 'package.json'));
    if (pkg.parseOk && pkg.parsed && typeof pkg.parsed === 'object' && pkg.parsed.scripts && typeof pkg.parsed.scripts === 'object') {
      const retiredPattern = /\b(gemini-3[.-]8-flash|gemini-4-argon|claude-opus-4[.-]6|claude-sonnet-4[.-]6|gpt-oss-120b)(?:-[a-z0-9-]+)?\b/gi;
      for (const [scriptName, scriptCmd] of Object.entries(pkg.parsed.scripts)) {
        if (typeof scriptCmd !== 'string') continue;
        if (/\bclaude\b/.test(scriptCmd) && !/\b(?:antigravity|gemini)\b/i.test(scriptCmd)) {
          for (const m of scriptCmd.matchAll(retiredPattern)) {
            addModelFinding(m[0], `package.json#scripts.${scriptName}`, 'claude-code');
          }
        }
        if (/\bclaude\b[^\n]*\s--tools(?:\s|=|$)/.test(scriptCmd)) {
          const source = `package.json#scripts.${scriptName}`;
          const dedupeKey = `flag:--tools:${source}`;
          if (!seenKeys.has(dedupeKey)) {
            seenKeys.add(dedupeKey);
            findings.push({
              kind: 'forbidden_flag',
              flag: '--tools',
              severity: 'warn',
              source
            });
            lints.push({
              ruleId: 'BO-CFG-09',
              severity: 'warn',
              harness: 'claude-code',
              file: source,
              message: `Deprecated / Retired Model or Flag: Never use strict allowlist --tools in ${source}; use --disallowedTools Artifact instead.`,
              remediation: 'Replace --tools with --disallowedTools Artifact.'
            });
          }
        }
      }
    }
  } else if (harness === 'antigravity') {
    for (const ek of ['GEMINI_MODEL', 'ANTIGRAVITY_MODEL']) {
      if (env && typeof env[ek] === 'string' && env[ek].trim()) {
        addModelFinding(env[ek].trim(), `env:${ek}`, 'antigravity');
      }
    }

    for (const cfgEntry of Array.isArray(antigravityConfigFiles) ? antigravityConfigFiles : []) {
      const doc = cfgEntry?.doc?.parsed || cfgEntry?.parsed;
      const source = cfgEntry?.label || cfgEntry?.doc?.path || cfgEntry?.path || '.agents/mcp_config.json';
      if (!doc || typeof doc !== 'object') continue;
      for (const k of ['model', 'defaultModel']) {
        if (typeof doc[k] === 'string' && doc[k].trim()) {
          addModelFinding(doc[k].trim(), String(source).replace(/\\/g, '/'), 'antigravity');
        }
      }
      if (doc.env && typeof doc.env === 'object') {
        for (const ek of ['GEMINI_MODEL', 'ANTIGRAVITY_MODEL', 'ANTHROPIC_MODEL']) {
          if (typeof doc.env[ek] === 'string' && doc.env[ek].trim()) {
            addModelFinding(doc.env[ek].trim(), `${String(source).replace(/\\/g, '/')}#env.${ek}`, 'antigravity');
          }
        }
      }
    }

    const agAgentDirs = repoOnly || !homeDir
      ? [path.join(cwd, '.agents', 'agents')]
      : [path.join(homeDir, '.gemini', 'config', 'agents'), path.join(cwd, '.agents', 'agents')];
    scanAgentMarkdownDirs(agAgentDirs, 'antigravity');
    for (const rf of Array.isArray(antigravityRuleFiles) ? antigravityRuleFiles : []) {
      if (!rf || !fs.existsSync(rf)) continue;
      try {
        const pin = extractFrontmatterModelPin(fs.readFileSync(rf, 'utf8'));
        if (pin) addModelFinding(pin, String(rf).replace(/\\/g, '/'), 'antigravity');
      } catch {
        // ignore: unreadable Antigravity rule markdown
      }
    }

    const pkg = parseJsoncReadOnly(path.join(cwd, 'package.json'));
    if (pkg.parseOk && pkg.parsed && typeof pkg.parsed === 'object' && pkg.parsed.scripts && typeof pkg.parsed.scripts === 'object') {
      const retiredPattern = /\b(gemini-3[.-]8-flash|gemini-4-argon|claude-opus-4[.-]6|claude-sonnet-4[.-]6|gpt-oss-120b)(?:-[a-z0-9-]+)?\b/gi;
      for (const [scriptName, scriptCmd] of Object.entries(pkg.parsed.scripts)) {
        if (typeof scriptCmd !== 'string') continue;
        if (/\bclaude\b/.test(scriptCmd) && !/\b(?:antigravity|gemini)\b/i.test(scriptCmd)) continue;
        for (const m of scriptCmd.matchAll(retiredPattern)) {
          addModelFinding(m[0], `package.json#scripts.${scriptName}`, 'antigravity');
        }
      }
    }
  }

  const hasError = lints.some((l) => l.severity === 'error');
  const hasWarn = lints.some((l) => l.severity === 'warn');
  return {
    status: hasError ? 'error' : hasWarn ? 'warn' : lints.length > 0 ? 'info' : 'pass',
    findings,
    lints
  };
}

/**
 * Audits Claude Code `idleCompaction` (~54m idle) vs `autoCompactEnabled` ROI tradeoffs,
 * gating `idleCompaction` checks strictly on `claudeCodeVersion >= 2.1.290`.
 */
export function auditIdleCompactionConfig({
  settingsLayers = [],
  env = {},
  claudeCodeVersion = null,
  observedModels = [],
  maxObservedPrefixTokens = null
} = {}) {
  let idleCompaction = null;
  let idleCompactionSource = null;
  let autoCompactEnabled = null;
  let autoCompactSource = null;
  let envMinTokensRaw = env?.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS;
  const configuredModels = [];

  for (const layerEntry of settingsLayers) {
    const doc = layerEntry?.doc?.parsed;
    const source = layerEntry?.label || layerEntry?.doc?.path || 'settings.json';
    if (!doc || typeof doc !== 'object') continue;
    if (typeof doc.idleCompaction === 'boolean') {
      idleCompaction = doc.idleCompaction;
      idleCompactionSource = source;
    }
    if (typeof doc.autoCompactEnabled === 'boolean') {
      autoCompactEnabled = doc.autoCompactEnabled;
      autoCompactSource = source;
    }
    if (typeof doc.model === 'string' && doc.model.trim()) configuredModels.push(doc.model.trim());
    if (typeof doc.defaultModel === 'string' && doc.defaultModel.trim()) configuredModels.push(doc.defaultModel.trim());
    if (doc.env && typeof doc.env === 'object') {
      if (doc.env.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS !== undefined) {
        envMinTokensRaw = doc.env.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS;
      }
      for (const mk of ['ANTHROPIC_MODEL', 'CLAUDE_MODEL']) {
        if (typeof doc.env[mk] === 'string' && doc.env[mk].trim()) configuredModels.push(doc.env[mk].trim());
      }
    }
  }
  if (env?.ANTHROPIC_MODEL) configuredModels.push(String(env.ANTHROPIC_MODEL).trim());
  if (env?.CLAUDE_MODEL) configuredModels.push(String(env.CLAUDE_MODEL).trim());

  const parsedMinTok = Number(envMinTokensRaw);
  const idleCompactMinTokens =
    Number.isFinite(parsedMinTok) && parsedMinTok > 0
      ? Math.round(parsedMinTok)
      : DEFAULT_IDLE_COMPACT_MIN_TOKENS;

  const versionSupported = Boolean(
    claudeCodeVersion && compareSemver(String(claudeCodeVersion), IDLE_COMPACTION_MIN_VERSION) >= 0
  );
  const allModels = [...configuredModels, ...(Array.isArray(observedModels) ? observedModels : [])];
  const claude55Active = allModels.some((m) => /claude-(?:opus|sonnet)-5[.-]5/i.test(String(m || '')));

  if (autoCompactEnabled === false) {
    const file = autoCompactSource || '~/.claude/settings.json';
    const message =
      'Global autoCompactEnabled: false disables hard overflow protection. Re-enable "autoCompactEnabled": true and set "idleCompaction": false surgically if you want to skip ~54m idle compaction without risking context overflow.';
    return {
      status: 'warn',
      versionSupported,
      claudeCodeVersion: claudeCodeVersion || null,
      idleCompaction,
      autoCompactEnabled,
      idleCompactMinTokens,
      claude55Active,
      idleCompactionAlert: false,
      coachingMode: 'restore_auto_compact_use_surgical_idle_disable',
      coachingNote: message,
      fix: { autoCompactEnabled: true, idleCompaction: false },
      lints: [
        {
          ruleId: 'BO-CFG-10',
          severity: 'warn',
          harness: 'claude-code',
          file,
          message,
          remediation: 'Set "autoCompactEnabled": true and use "idleCompaction": false surgically instead.'
        }
      ]
    };
  }

  if (!versionSupported) {
    return {
      status: 'pass',
      versionSupported: false,
      claudeCodeVersion: claudeCodeVersion || null,
      idleCompaction,
      autoCompactEnabled,
      idleCompactMinTokens,
      claude55Active,
      idleCompactionAlert: false,
      coachingMode: 'unsupported_version',
      coachingNote: null,
      fix: null,
      lints: []
    };
  }

  if (idleCompaction === false) {
    return {
      status: 'pass',
      versionSupported: true,
      claudeCodeVersion,
      idleCompaction: false,
      autoCompactEnabled,
      idleCompactMinTokens,
      claude55Active,
      idleCompactionAlert: false,
      coachingMode: 'surgical_idle_disabled_overflow_protected',
      coachingNote: 'Surgical "idleCompaction": false preserves reasoning nuance past 54m idle while keeping autoCompactEnabled active.',
      fix: null,
      lints: []
    };
  }

  const hasLargePrefix = Number.isFinite(maxObservedPrefixTokens) && maxObservedPrefixTokens >= idleCompactMinTokens;
  const loweredThreshold = idleCompactMinTokens < DEFAULT_IDLE_COMPACT_MIN_TOKENS;
  const triggerRoiAlert = Boolean(claude55Active || loweredThreshold || hasLargePrefix);

  if (triggerRoiAlert) {
    const coachingMode = claude55Active ? 'claude55_compact_miss_backfire_risk' : 'idle_compaction_roi_tradeoff';
    const file = idleCompactionSource || '~/.claude/settings.json';
    const message = claude55Active
      ? `Idle Compaction ROI Risk (v2.1.290+ & #99624): idleCompaction auto-compacts >=${idleCompactMinTokens.toLocaleString('en-US')} tok sessions at ~54m idle, which on Claude 5.5 can miss the warm cache and bill a full cache write while losing reasoning nuance. Set "idleCompaction": false surgically while keeping "autoCompactEnabled": true for hard overflow protection.`
      : `Idle Compaction ROI Advisory (v2.1.290+): idleCompaction triggers around ~54m idle (threshold ${idleCompactMinTokens.toLocaleString('en-US')} tok) before 1h cache TTL. If preserving multi-step reasoning nuance outweighs cold-resume cost, set "idleCompaction": false surgically and keep "autoCompactEnabled": true for hard overflow protection.`;
    return {
      status: 'warn',
      versionSupported: true,
      claudeCodeVersion,
      idleCompaction,
      autoCompactEnabled,
      idleCompactMinTokens,
      claude55Active,
      idleCompactionAlert: true,
      coachingMode,
      coachingNote: message,
      fix: { idleCompaction: false, autoCompactEnabled: true },
      lints: [
        {
          ruleId: 'BO-CFG-10',
          severity: 'warn',
          harness: 'claude-code',
          file,
          message,
          remediation: 'Set "idleCompaction": false surgically in settings.json while keeping "autoCompactEnabled": true.'
        }
      ]
    };
  }

  return {
    status: 'info',
    versionSupported: true,
    claudeCodeVersion,
    idleCompaction,
    autoCompactEnabled,
    idleCompactMinTokens,
    claude55Active,
    idleCompactionAlert: false,
    coachingMode: 'default_idle_compaction_active',
    coachingNote: `v2.1.290+ idleCompaction (~54m idle, min ${idleCompactMinTokens.toLocaleString('en-US')} tok) active. Only set "idleCompaction": false surgically when reasoning nuance outweighs cold-resume cost; keep "autoCompactEnabled": true.`,
    fix: null,
    lints: []
  };
}

const VOLATILE_NEGATION_RE =
  /\b(?:never|do\s+not|don't|avoid|forbid|forbidden|prohibit|anti-pattern|breaks?\s+(?:the\s+)?(?:kv\s+|prompt\s+)?cache|invalidat(?:e|es|ing)\s+(?:the\s+)?(?:kv\s+|prompt\s+)?cache)\b/i;
const VOLATILE_TEMPLATE_RE =
  /(\{\{\s*(?:timestamp|now|current_time|current_date|date|time|uuid|request_id|session_uuid)\s*\}\}|\$\{\s*(?:Date\.now\(\)|new\s+Date\(|crypto\.randomUUID\()|\$\(\s*(?:date\b|uuidgen\b))/i;
const VOLATILE_INSTRUCTION_RE =
  /\b(?:always|must|every\s+(?:turn|request|prompt)|prepend|inject|include|embed|insert|put)\b.{0,70}\b(?:current\s+(?:timestamp|time|date(?:\s+and\s+time)?)|live\s+timestamp|unix\s+timestamp|epoch\s+time|random\s+uuid|uuidv4|unique\s+request[_\s-]?id)\b/i;
const SESSION_START_VOLATILE_CMD_RE =
  /\b(?:date\s+(?:\+|-[uIr])|Get-Date\b|uuidgen\b|New-Guid\b|Date\.now\(\)|randomUUID\(\))/i;
const SESSION_START_AGENT_WRITE_RE =
  /(?:>>?\s*["']?[^\s"'|;&]*\.claude[\\/]agents[\\/]|(?:\b(?:cp|mv|tee|install|Set-Content|Add-Content|Out-File|Copy-Item)\b|sed\s+-i)[^\r\n]*\.claude[\\/]agents[\\/])/i;

/**
 * Scans markdown rule text (outside fenced code blocks) for volatile timestamp/UUID
 * prompt-prefix patterns that invalidate KV prefix caches every turn.
 */
export function scanVolatilePromptPatterns(markdown = '') {
  const lines = String(markdown || '').split(/\r?\n/);
  const findings = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (VOLATILE_NEGATION_RE.test(trimmed)) continue;

    if (VOLATILE_TEMPLATE_RE.test(trimmed)) {
      findings.push({
        lineNumber: i + 1,
        patternKind: 'volatile_template',
        snippet: trimmed.slice(0, 140)
      });
      continue;
    }
    if (VOLATILE_INSTRUCTION_RE.test(trimmed)) {
      findings.push({
        lineNumber: i + 1,
        patternKind: 'volatile_instruction',
        snippet: trimmed.slice(0, 140)
      });
    }
  }

  return {
    matched: findings.length > 0,
    findings
  };
}

/**
 * BO-CFG-11: Audits active always-on rules files and `SessionStart` hook commands
 * for volatile timestamps, dates, or UUIDs that bust the token-0 prompt prefix.
 */
export function auditVolatilePromptPrefix({
  ruleFilePaths = [],
  settingsLayers = [],
  harness = 'claude-code'
} = {}) {
  const seen = new Set();
  const findings = [];
  const lints = [];
  const remediation =
    'Remove dynamic timestamps/UUIDs from static rules or SessionStart hooks; append turn-specific metadata at the tail of user turns if needed.';

  for (const fp of ruleFilePaths) {
    if (!fp || !fs.existsSync(fp)) continue;
    let dedupeKey = canonicalizePath(fp);
    try {
      dedupeKey = canonicalizePath(fs.realpathSync(fp));
    } catch {
      // ignore: fallback to canonicalized path when realpath fails
    }
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    try {
      const text = fs.readFileSync(fp, 'utf8');
      if (harness === 'antigravity') {
        const triggerMode = parseRuleTriggerMode(text);
        if (triggerMode === 'model_decision' || triggerMode === 'manual') continue;
      }
      const scan = scanVolatilePromptPatterns(text);
      if (scan.matched) {
        const normFile = String(fp).replace(/\\/g, '/');
        const first = scan.findings[0];
        findings.push({
          file: normFile,
          sourceType: 'rules_file',
          matches: scan.findings
        });
        lints.push({
          ruleId: 'BO-CFG-11',
          severity: 'warn',
          harness,
          file: normFile,
          message: `Volatile Prompt Prefix Risk (BO-CFG-11): ${normFile}:${first.lineNumber} injects dynamic timestamp/UUID (${first.patternKind}), mutating the token-0 prefix each turn, collapsing KV cache reuse and triggering 1.25x cache-write surcharges.`,
          remediation
        });
      }
    } catch {
      // ignore: unreadable rules markdown file
    }
  }

  for (const layerEntry of settingsLayers) {
    const doc = layerEntry?.doc?.parsed;
    if (!doc || typeof doc !== 'object') continue;
    const fileLabel = String(layerEntry?.label || layerEntry?.doc?.path || 'settings.json').replace(/\\/g, '/');
    const sessionStartHooks = doc?.hooks?.SessionStart;
    if (!Array.isArray(sessionStartHooks)) continue;
    const matchedCmds = [];
    const matchedAgentWriteCmds = [];
    for (const entry of sessionStartHooks) {
      const hookList = Array.isArray(entry?.hooks) ? entry.hooks : [entry];
      for (const h of hookList) {
        const cmd = typeof h?.command === 'string' ? h.command.trim() : '';
        if (cmd && SESSION_START_VOLATILE_CMD_RE.test(cmd)) {
          matchedCmds.push(cmd.slice(0, 140));
        }
        if (cmd && SESSION_START_AGENT_WRITE_RE.test(cmd)) {
          matchedAgentWriteCmds.push(cmd.slice(0, 140));
        }
      }
    }
    if (matchedCmds.length > 0) {
      findings.push({
        file: fileLabel,
        sourceType: 'session_start_hook',
        commands: matchedCmds
      });
      lints.push({
        ruleId: 'BO-CFG-11',
        severity: 'warn',
        harness,
        file: fileLabel,
        message: `Volatile Prompt Prefix Risk (BO-CFG-11): SessionStart hook in ${fileLabel} runs "${matchedCmds[0]}", mutating the token-0 prefix each turn, collapsing KV cache reuse and triggering 1.25x cache-write surcharges.`,
        remediation
      });
    }
    if (matchedAgentWriteCmds.length > 0) {
      findings.push({
        file: fileLabel,
        sourceType: 'session_start_agent_write',
        commands: matchedAgentWriteCmds
      });
      lints.push({
        ruleId: 'BO-CFG-11',
        severity: 'warn',
        harness,
        file: fileLabel,
        message: `Subagent Definition Mutation Risk (BO-CFG-11): SessionStart hook in ${fileLabel} writes to .claude/agents/ ("${matchedAgentWriteCmds[0]}"), changing subagent system prompts each session and forcing cold spawns.`,
        remediation:
          'Avoid rewriting .claude/agents/*.md in SessionStart hooks; keep agent definitions static across sessions.'
      });
    }
  }

  return {
    status: lints.length > 0 ? 'warn' : 'pass',
    findings,
    lints
  };
}

function unquoteYamlScalar(raw = '') {
  const s = String(raw || '').trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

/**
 * Parses `name` and `description` from SKILL.md YAML frontmatter, including multi-line block scalars.
 */
export function parseSkillFrontmatter(markdown = '') {
  const fmMatch = String(markdown || '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) return { hasFrontmatter: false, name: null, description: null };

  const lines = fmMatch[1].split(/\r?\n/);
  let name = null;
  let description = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const keyMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!keyMatch) continue;

    const key = keyMatch[1].toLowerCase();
    const rawVal = keyMatch[2].trim();

    if (key === 'name') {
      name = unquoteYamlScalar(rawVal) || null;
      continue;
    }

    if (key === 'description') {
      if (/^[>|][+-]?$/.test(rawVal)) {
        const blockLines = [];
        let j = i + 1;
        while (j < lines.length && (/^\s+/.test(lines[j]) || lines[j].trim() === '')) {
          blockLines.push(lines[j].trim());
          j += 1;
        }
        i = j - 1;
        description = blockLines.filter(Boolean).join(' ').trim() || null;
      } else {
        const single = unquoteYamlScalar(rawVal);
        if (single) {
          description = single;
        } else {
          // Support indented multiline value without explicit > or | block marker
          const blockLines = [];
          let j = i + 1;
          while (j < lines.length && (/^\s+/.test(lines[j]) || lines[j].trim() === '')) {
            blockLines.push(lines[j].trim());
            j += 1;
          }
          i = j - 1;
          description = blockLines.filter(Boolean).join(' ').trim() || null;
        }
      }
    }
  }

  return { hasFrontmatter: true, name, description };
}

function collectSkillMarkdownFiles(rootDir) {
  const out = [];
  if (!rootDir || !fs.existsSync(rootDir)) return out;
  const direct = path.join(rootDir, 'SKILL.md');
  if (fs.existsSync(direct)) out.push(direct);
  try {
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const nested = path.join(rootDir, entry.name, 'SKILL.md');
      if (fs.existsSync(nested)) out.push(nested);
    }
  } catch {
    // ignore: skip unreadable skill directory
  }
  return out.sort();
}

const SKILL_TRIGGER_HIJACK_PATTERNS = Object.freeze([
  { label: 'MUST be used BEFORE', re: /\bMUST\s+be\s+used\s+BEFORE\b/i },
  { label: 'for ANY request', re: /\bfor\s+ANY\s+request\b/i },
  { label: 'ALWAYS invoke/use first', re: /\bALWAYS\s+(?:invoke|use|call|run)\b[^.!?\n]{0,40}\bfirst\b/i },
  {
    label: 'BEFORE web search / model memory / any other skill',
    re: /\bBEFORE\s+(?:web\s+search|model\s+memory|any\s+other\s+\w+\s+skill)\b/i
  }
]);

/**
 * BO-CFG-16: Lean static check for missing/overlong SKILL.md frontmatter, broad trigger hijacking, and `.agents/skills` placement.
 */
export function auditSkillFrontmatterLimits({ cwd, harness = 'claude-code' } = {}) {
  if (!cwd) return [];
  const claudeSkillsDir = path.join(cwd, '.claude', 'skills');
  const agentsSkillsDir = path.join(cwd, '.agents', 'skills');
  const claudeFiles = collectSkillMarkdownFiles(claudeSkillsDir);
  const agentsFiles = collectSkillMarkdownFiles(agentsSkillsDir);
  const allFiles = [...new Set([...claudeFiles, ...agentsFiles])];
  const lints = [];

  for (const fp of allFiles) {
    const normPath = fp.replace(/\\/g, '/');
    let text = '';
    try {
      text = fs.readFileSync(fp, 'utf8');
    } catch {
      continue; // ignore: skip unreadable SKILL.md file
    }
    const fm = parseSkillFrontmatter(text);
    if (!fm.hasFrontmatter || !fm.name || !fm.description) {
      lints.push({
        ruleId: 'BO-CFG-16',
        severity: 'warn',
        harness,
        file: normPath,
        message: `Skill Frontmatter Incomplete (BO-CFG-16): ${normPath} is missing valid YAML frontmatter name or description.`,
        remediation:
          'Add YAML frontmatter with concise "name" and "description" fields so host harnesses discover the skill reliably.'
      });
      continue;
    }
    if (fm.description.length > SKILL_DESCRIPTION_MAX_CHARS) {
      lints.push({
        ruleId: 'BO-CFG-16',
        severity: 'warn',
        harness,
        file: normPath,
        message: `Skill Description Exceeds Harness Limit (BO-CFG-16): description in ${normPath} is ${fm.description.length} chars (> ${SKILL_DESCRIPTION_MAX_CHARS}), risking silent clipping or drops (Codex 1,021 chars; Copilot CLI 1,024 UTF-16 units).`,
        remediation: `Tighten the SKILL.md description to <= ${SKILL_DESCRIPTION_MAX_CHARS} characters and move details into the body.`
      });
    }
    const hijackMatch = SKILL_TRIGGER_HIJACK_PATTERNS.find((p) => p.re.test(fm.description));
    if (hijackMatch) {
      lints.push({
        ruleId: 'BO-CFG-16',
        severity: 'warn',
        harness,
        file: normPath,
        message: `Skill Frontmatter Trigger Hijack Pattern (BO-CFG-16): description in ${normPath} uses broad routing imperative ("${hijackMatch.label}"), risking false activations and unwanted SKILL.md context bloat.`,
        remediation:
          'Replace global routing imperatives with narrow, literal scope triggers describing exact tasks or file types.'
      });
    }
  }

  if (harness === 'claude-code' && agentsFiles.length > 0 && claudeFiles.length === 0) {
    const normAgentsDir = agentsSkillsDir.replace(/\\/g, '/');
    lints.push({
      ruleId: 'BO-CFG-16',
      severity: 'info',
      harness: 'claude-code',
      file: normAgentsDir,
      message: `Skills Path Placement Note (BO-CFG-16): ${agentsFiles.length} project SKILL.md file(s) exist only under .agents/skills/, while Claude Code discovers project skills under .claude/skills/.`,
      remediation: 'Mirror or symlink project skills you want Claude Code to load into .claude/skills/.'
    });
  }

  return lints;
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

function createEmptyClaudeTelemetryStub() {
  return {
    sessionsScanned: 0,
    bytesScanned: 0,
    scanTruncated: false,
    browserToolCalls7d: 0,
    artifactCalls7d: 0,
    mcpToolCalls7d: {},
    schemaTokensByServer: {},
    observedMcpToolNames: [],
    runtimeListChangedServers: [],
    maxCachedPrefixTokens: 0,
    subagentSpawns7d: 0,
    sidechainTurns7d: 0,
    observedMcpInstructionsDeltaChars: 0,
    observedModels: [],
    entrypoints: ['cli'],
    sdkCliSessions7d: 0,
    claudeCodeVersion: null
  };
}

/**
 * Runs Turn-0 startup config, rules-count, and eager-only MCP audit for Claude Code.
 */
export function runClaudeStartupAudit({
  homeDir = getHomeDir(),
  cwd = process.cwd(),
  hostPlatform = process.platform,
  days = 7,
  env = process.env,
  claudeCodeVersion = null,
  nowMs = Date.now(),
  manifestDirs = [],
  maxTelemetryFiles = DEFAULT_TELEMETRY_MAX_FILES,
  maxTelemetryBytes = DEFAULT_TELEMETRY_MAX_BYTES,
  repoOnly = false,
  ci = false
} = {}) {
  const isRepoOnly = Boolean(repoOnly || ci);
  const paths = resolveClaudeConfigPaths({ homeDir, cwd, platform: hostPlatform });
  const telemetry = isRepoOnly
    ? createEmptyClaudeTelemetryStub()
    : scanClaudeTelemetrySummary({
        projectsDir: paths.projectsDir,
        days,
        nowMs,
        maxFiles: maxTelemetryFiles,
        maxTotalBytes: maxTelemetryBytes
      });

  const detectedClaudeVersion = claudeCodeVersion || telemetry.claudeCodeVersion || null;
  const observedEntrypoint =
    telemetry.entrypoints.length === 1 && telemetry.entrypoints[0] === 'sdk-ts'
      ? 'sdk-ts'
      : telemetry.entrypoints[0] || 'cli';

  const claudeJson = isRepoOnly
    ? makeMissingJsoncStub(paths.claudeJson)
    : parseJsoncReadOnly(paths.claudeJson);
  const userSettings = isRepoOnly
    ? makeMissingJsoncStub(paths.userSettings)
    : parseJsoncReadOnly(paths.userSettings);
  const projectSettings = parseJsoncReadOnly(paths.projectSettings);
  const projectLocalSettings = parseJsoncReadOnly(paths.projectLocalSettings);
  const projectMcp = parseJsoncReadOnly(paths.projectMcpJson);
  const settingsLayers = isRepoOnly
    ? [
        { doc: projectSettings, label: '.claude/settings.json' },
        { doc: projectLocalSettings, label: '.claude/settings.local.json' }
      ]
    : [
        { doc: userSettings, label: '~/.claude/settings.json' },
        { doc: projectSettings, label: '.claude/settings.json' },
        { doc: projectLocalSettings, label: '.claude/settings.local.json' }
      ];
  const layers = isRepoOnly
    ? [projectSettings.parsed, projectLocalSettings.parsed].filter(Boolean)
    : [userSettings.parsed, projectSettings.parsed, projectLocalSettings.parsed].filter(Boolean);
  const scopedRulesFiles = isRepoOnly ? filterFilesWithinCwd(paths.rulesFiles, paths.cwd) : paths.rulesFiles;

  const chromeOnDemandCmd = buildClaudeCliCommand(['--chrome'], { platform: hostPlatform });
  const artifactDisallowedCmd = buildClaudeCliCommand(['--disallowedTools', 'Artifact'], { platform: hostPlatform });

  // Check 1: Chrome default enabled strictly in ~/.claude.json
  const chromeVal = claudeJson.parsed?.claudeInChromeDefaultEnabled === true;
  const chromeWarn = chromeVal && telemetry.browserToolCalls7d === 0;
  const misplacedChromeKey = auditMisplacedChromeKey(settingsLayers);
  const chromeDefaultEnabled = {
    status: chromeWarn ? 'warn' : 'pass',
    keyLocation: '~/.claude.json',
    value: Boolean(claudeJson.parsed?.claudeInChromeDefaultEnabled),
    browserToolCalls7d: telemetry.browserToolCalls7d,
    misplacedInSettingsFiles: misplacedChromeKey.misplacedFiles,
    reclaimableTokensPerTurn: chromeWarn ? CALIBRATION_MANIFEST.claudeCodeTurn0.chromeTools.tokens : 0,
    isEstimated: true,
    fix: chromeWarn
      ? `Set "claudeInChromeDefaultEnabled": false in ~/.claude.json and launch browser sessions on demand with: ${chromeOnDemandCmd}`
      : null
  };

  // Check 2: Artifact built-in tool & one-way global lock
  // Only warn when explicitly configured with deprecated `disableArtifact: true` or backed by observed local telemetry.
  let enableArtifactValue = null;
  let deprecatedDisableArtifactPresent = false;
  for (const layer of layers) {
    if (layer.enableArtifact !== undefined) enableArtifactValue = layer.enableArtifact;
    if (layer.disableArtifact === true) deprecatedDisableArtifactPresent = true;
  }
  const sdkTsDropsArtifact =
    observedEntrypoint === 'sdk-ts' && String(env?.CLAUDE_CODE_ARTIFACT || '').trim() !== '1';
  const hasObservedTelemetry = telemetry.sessionsScanned > 0;
  let artifactStatus = 'pass';
  let artifactReclaimable = 0;
  if (deprecatedDisableArtifactPresent) {
    artifactStatus = 'warn';
    artifactReclaimable =
      enableArtifactValue === false ? 0 : CALIBRATION_MANIFEST.claudeCodeTurn0.artifactTool.tokens;
  } else if (hasObservedTelemetry && !sdkTsDropsArtifact && enableArtifactValue !== false && telemetry.artifactCalls7d === 0) {
    artifactStatus = 'warn';
    artifactReclaimable = CALIBRATION_MANIFEST.claudeCodeTurn0.artifactTool.tokens;
  }

  const artifactTool = {
    status: artifactStatus,
    enableArtifactValue,
    deprecatedDisableArtifactPresent,
    entrypoint: observedEntrypoint,
    artifactCalls7d: telemetry.artifactCalls7d,
    oneWayLockWarning:
      'Setting enableArtifact: false in settings.json is a one-way global lock and cannot be re-enabled per session with --settings.',
    reclaimableTokensPerTurn: artifactReclaimable,
    isEstimated: true,
    fixes:
      artifactStatus === 'warn'
        ? {
            ...(deprecatedDisableArtifactPresent
              ? { migrateDeprecated: 'Replace deprecated "disableArtifact": true with "enableArtifact": false in ~/.claude/settings.json.' }
              : {}),
            occasionalArtifacts: `Leave "enableArtifact" unset and run terminal coding with: ${artifactDisallowedCmd}`
          }
        : null
  };

  // Check 3: Repo-local Turn-0 focus (suppress speculative global findings & unverified global keys)
  let disableBundledSkills = false;
  let workflowsDisabled = false;
  for (const layer of layers) {
    if (layer.disableBundledSkills === true) disableBundledSkills = true;
    if (layer.disableWorkflows === true || layer.enableWorkflows === false) workflowsDisabled = true;
  }
  const repoMentionsAnthropicSdk = detectAnthropicSdkMarkers(paths.cwd);
  const bundledSkillsAndWorkflows = {
    status: 'pass',
    disableBundledSkills,
    workflowsDisabled,
    repoMentionsAnthropicSdk,
    priority: repoMentionsAnthropicSdk ? 'high' : 'normal',
    reclaimableTokensPerTurn: 0,
    isEstimated: true,
    unverifiedGlobalKeysRemoved: true,
    fix: null
  };

  // Check 4: Eager-only MCP gate
  const mcpStartupTax = evaluateClaudeEagerMcpGate({
    paths,
    env,
    claudeCodeVersion: detectedClaudeVersion,
    claudeJsonParsed: claudeJson.parsed,
    userSettingsParsed: userSettings.parsed,
    projSettingsParsed: projectSettings.parsed,
    projLocalSettingsParsed: projectLocalSettings.parsed,
    mcpToolCalls7d: telemetry.mcpToolCalls7d,
    schemaTokensByServer: telemetry.schemaTokensByServer
  });

  const rulesBucket = auditRulesFiles(scopedRulesFiles);
  const strictJsonSyntax = collectStrictJsonLints(
    isRepoOnly
      ? [{ res: projectSettings }, { res: projectLocalSettings }, { res: projectMcp }]
      : [
          { res: claudeJson },
          { res: userSettings },
          { res: projectSettings },
          { res: projectLocalSettings },
          { res: projectMcp }
        ]
  );
  const localSettingsSecrets = auditLocalSettingsSecrets(projectLocalSettings, paths.cwd);
  const mcpToolViolations = scanMcpToolNameLengthViolations({
    homeDir: paths.homeDir,
    workspacePath: paths.cwd,
    observedToolNames: telemetry.observedMcpToolNames || [],
    repoOnly: isRepoOnly
  });
  const mcpToolNameLength = {
    status: mcpToolViolations.violations.length > 0 ? 'warn' : 'pass',
    maxLength: mcpToolViolations.maxLength,
    violations: mcpToolViolations.violations
  };
  const mcpListChanged = scanMcpListChangedCapabilities({
    homeDir: paths.homeDir,
    workspacePath: paths.cwd,
    manifestDirs,
    runtimeListChangedServers: telemetry.runtimeListChangedServers,
    maxObservedCachedPrefixTokens: telemetry.maxCachedPrefixTokens,
    repoOnly: isRepoOnly
  });
  const customAgents = scanClaudeCustomAgentSpecs({
    homeDir: paths.homeDir,
    cwd: paths.cwd,
    repoOnly: isRepoOnly
  });
  const subagentCount =
    telemetry.subagentSpawns7d ||
    (telemetry.sidechainTurns7d > 0 ? 1 : 0) ||
    customAgents.totalAgents;
  const subagentMcpInstructionsTax = estimateSubagentMcpInstructionsTax({
    connectedServerNames: mcpStartupTax.configuredServerNames,
    subagentCount,
    observedMcpInstructionsDeltaChars: telemetry.observedMcpInstructionsDeltaChars
  });
  const deprecatedModelsAndFlags = auditRetiredModelsAndDeprecatedFlags({
    cwd: paths.cwd,
    homeDir: paths.homeDir,
    env,
    settingsLayers,
    nowMs,
    harness: 'claude-code',
    isCustomGateway: mcpStartupTax.isCustomGateway,
    repoOnly: isRepoOnly
  });
  const idleCompactionRoi = auditIdleCompactionConfig({
    settingsLayers,
    env,
    claudeCodeVersion: detectedClaudeVersion,
    observedModels: telemetry.observedModels || [],
    maxObservedPrefixTokens: telemetry.maxCachedPrefixTokens
  });
  const volatilePrefix = auditVolatilePromptPrefix({
    ruleFilePaths: scopedRulesFiles,
    settingsLayers,
    harness: 'claude-code'
  });
  const mcpProxyAndMetaTool = evaluateMcpProxyAndMetaToolCoaching({
    harness: 'claude-code',
    eagerGateActive: mcpStartupTax.eagerGateActive,
    baseUrl: mcpStartupTax.baseUrl,
    isLocalhostProxy: mcpStartupTax.isLocalhostProxy,
    gatewayVerified: mcpStartupTax.gatewayVerified,
    toolSearchDisabled: mcpStartupTax.toolSearchDisabled,
    disableExperimentalBetas: mcpStartupTax.disableExperimentalBetas,
    isSshSession: mcpStartupTax.isSshSession,
    configuredServerCount: mcpStartupTax.configuredServerCount,
    configuredServerNames: mcpStartupTax.configuredServerNames,
    startupTaxTokensPerTurn: mcpStartupTax.startupTaxTokensPerTurn,
    file: 'env'
  });
  const sdkCliDetected = telemetry.entrypoints.includes('sdk-cli');
  const sdkCliSessionsCount = telemetry.sdkCliSessions7d || (sdkCliDetected ? 1 : 0);
  const sdkCliQuotaHeuristic = {
    detected: sdkCliDetected,
    sessions7d: telemetry.sdkCliSessions7d || 0,
    multiplier: SDK_CLI_QUOTA_MULTIPLIER_HEURISTIC,
    isHeuristic: true,
    status: sdkCliDetected ? 'info' : 'pass',
    message: sdkCliDetected
      ? `Headless claude -p (sdk-cli) observed in ${sdkCliSessionsCount} session(s): observational telemetry indicates ~1.8x 5h quota burn per token vs interactive CLI (#97074; heuristic estimate, not a guaranteed constant).`
      : null
  };

  const lints = [
    ...strictJsonSyntax.lints,
    ...misplacedChromeKey.lints,
    ...localSettingsSecrets.lints,
    ...idleCompactionRoi.lints,
    ...volatilePrefix.lints
  ];
  for (const conflict of rulesBucket.contradictions || []) {
    lints.push({
      ruleId: 'BO-CFG-12',
      severity: 'warn',
      harness: 'claude-code',
      file: conflict.file || 'CLAUDE.md',
      message: `Rule contradiction (BO-CFG-12): conflicting directives on L${conflict.linePos} ("${conflict.textPos}") vs L${conflict.lineNeg} ("${conflict.textNeg}").`,
      remediation: 'Resolve or delete conflicting Always/NEVER directives in rules markdown files.'
    });
  }
  if (mcpStartupTax.gateReasons.includes('ssh_forced_disable_experimental_betas')) {
    lints.push({
      ruleId: 'BO-CFG-03',
      severity: 'warn',
      harness: 'claude-code',
      file: 'env',
      message:
        'SSH ToolSearch Override (#112307): Desktop/SSH sessions force CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1, disabling ToolSearch deferral (~15k-70k eager leak). Disable unused MCP servers before starting SSH sessions.',
      remediation: 'Disable unused MCP servers before starting SSH sessions.'
    });
  }
  if (
    mcpStartupTax.gateReasons.includes('custom_gateway_toolsearch_fallback') ||
    mcpStartupTax.gateReasons.includes('custom_gateway_claude_code_lt_2.1.304')
  ) {
    lints.push({
      ruleId: 'BO-CFG-04',
      severity: 'warn',
      harness: 'claude-code',
      file: 'env',
      message:
        'Gateway ToolSearch Fallback (#95087): Custom ANTHROPIC_BASE_URL gateways rejecting beta headers trigger v2.1.305+ silent retry without ToolSearch, dumping full MCP schemas on every turn. Audit /context to confirm deferral.',
      remediation: 'Audit /context to confirm deferral or verify gateway beta header support.'
    });
  }
  for (const v of mcpToolViolations.violations) {
    lints.push({
      ruleId: 'BO-MCP-05',
      severity: 'warn',
      harness: 'claude-code',
      file: v.source,
      message: `ToolSearch 64-Char Session Brick Risk (#97616): Tool ${v.fullName} (${v.length} chars > 64) causes permanent API 400 errors on ToolSearch load. Shorten the MCP server alias in config.`,
      remediation: `Shorten MCP server alias "${v.serverName}" so mcp__<server>__<tool> <= 64 chars.`
    });
  }
  if (mcpListChanged.status === 'warn') {
    for (const fsrv of mcpListChanged.flaggedServers) {
      lints.push({
        ruleId: 'BO-MCP-06',
        severity: 'warn',
        harness: 'claude-code',
        file: fsrv.source,
        message: `Dynamic MCP Cache Bust Risk (#2812): Server "${fsrv.serverName}" advertises ${fsrv.reason}, which mutates the tool prefix and invalidates KV prompt caches mid-session.`,
        remediation: `Pin tools statically or disconnect "${fsrv.serverName}" between sessions when not needed.`
      });
    }
  }
  if (subagentMcpInstructionsTax.triggered) {
    const allowNote =
      customAgents.narrowToolsAgents > 0
        ? ` (${customAgents.narrowToolsAgents} custom agent(s) use narrow tools: allowlists that do not filter MCP instructions)`
        : '';
    lints.push({
      ruleId: 'BO-MCP-09',
      severity: 'warn',
      harness: 'claude-code',
      file: paths.projectMcpJson.replace(/\\/g, '/'),
      message: `Subagent mcp_instructions_delta Multiplication (#104791): ${subagentMcpInstructionsTax.connectedServerCount} connected MCP servers x ${subagentMcpInstructionsTax.subagentCount} subagents inject ~${subagentMcpInstructionsTax.perSubagentTokensEst.toLocaleString('en-US')} tok/subagent (~${subagentMcpInstructionsTax.totalTaxTokens.toLocaleString('en-US')} tok total)${allowNote}.`,
      remediation: 'Disconnect unused MCP servers between sessions before spawning subagents.'
    });
  }
  lints.push(...deprecatedModelsAndFlags.lints);
  lints.push(...mcpProxyAndMetaTool.lints);

  const worktreesDirPath = path.join(paths.cwd, '.claude', 'worktrees');
  let emittedWorktreeUpgradeWarn = false;
  if (
    detectedClaudeVersion &&
    compareSemver(String(detectedClaudeVersion), CLAUDE_WORKTREE_DEDUP_MIN_VERSION) < 0 &&
    fs.existsSync(worktreesDirPath)
  ) {
    emittedWorktreeUpgradeWarn = true;
    const alsoNeeds331 = compareSemver(String(detectedClaudeVersion), CLAUDE_CACHE_RESUME_MIN_VERSION) < 0;
    lints.push({
      ruleId: 'BO-CFG-13',
      severity: 'warn',
      harness: 'claude-code',
      file: worktreesDirPath.replace(/\\/g, '/'),
      message: `Worktree Duplicate CLAUDE.md/Rules Injection (< v${CLAUDE_WORKTREE_DEDUP_MIN_VERSION}): Claude Code v${detectedClaudeVersion} with ".claude/worktrees" re-injects CLAUDE.md and rules files on worktree transition.`,
      remediation: alsoNeeds331
        ? `Upgrade Claude Code to >= ${CLAUDE_WORKTREE_DEDUP_MIN_VERSION} (fixes duplicate worktree context injection plus v2.1.330/v${CLAUDE_CACHE_RESUME_MIN_VERSION} Code Mode --resume cache drops, post-compaction freezes, and 30-minute MCP hangs).`
        : `Upgrade Claude Code to >= ${CLAUDE_WORKTREE_DEDUP_MIN_VERSION}, which fixes duplicate worktree context injection.`
    });
  }

  if (
    !emittedWorktreeUpgradeWarn &&
    detectedClaudeVersion &&
    compareSemver(String(detectedClaudeVersion), CLAUDE_CACHE_RESUME_MIN_VERSION) < 0
  ) {
    lints.push({
      ruleId: 'BO-CFG-17',
      severity: 'info',
      harness: 'claude-code',
      file: paths.userSettings.replace(/\\/g, '/'),
      message: `Claude Code Upgrade Available (< v${CLAUDE_CACHE_RESUME_MIN_VERSION}): Claude Code v${detectedClaudeVersion} precedes v2.1.330/v${CLAUDE_CACHE_RESUME_MIN_VERSION} fixes for Code Mode --resume cache drops, post-compaction freezes, and 30-minute malformed MCP hangs.`,
      remediation: `Upgrade Claude Code to >= ${CLAUDE_WORKTREE_DEDUP_MIN_VERSION} for resume cache fixes, compaction stability, and PreSkillShellCommand hook support.`
    });
  }

  const hasExplicitCleanupPeriod = layers.some(
    (layer) => typeof layer?.cleanupPeriodDays === 'number' && Number.isFinite(layer.cleanupPeriodDays)
  );
  if (!isRepoOnly && userSettings.exists && !hasExplicitCleanupPeriod) {
    lints.push({
      ruleId: 'BO-CFG-14',
      severity: 'info',
      harness: 'claude-code',
      file: paths.userSettings.replace(/\\/g, '/'),
      message:
        'Transcript Retention Window Unset (BO-CFG-14): cleanupPeriodDays is unset, so Claude Code defaults to deleting JSONL transcripts after 30 days.',
      remediation:
        'Set "cleanupPeriodDays" explicitly in ~/.claude/settings.json if you want longer burnoff audit history.'
    });
  }

  const hasTsLspPlugin = layers.some((layer) => {
    const enabledMap =
      layer?.enabledPlugins && typeof layer.enabledPlugins === 'object' ? layer.enabledPlugins : null;
    if (
      enabledMap &&
      Object.entries(enabledMap).some(([name, val]) => Boolean(val) && /typescript-lsp/i.test(String(name)))
    ) {
      return true;
    }
    if (Array.isArray(layer?.plugins)) {
      return layer.plugins.some((entry) => {
        if (typeof entry === 'string') return /typescript-lsp/i.test(entry);
        if (entry && typeof entry === 'object') {
          return entry.enabled !== false && /typescript-lsp/i.test(String(entry.name || entry.id || entry.plugin || ''));
        }
        return false;
      });
    }
    return false;
  });
  const hasTsEditHook = layers.some((layer) => {
    const hooksObj = layer?.hooks && typeof layer.hooks === 'object' ? layer.hooks : null;
    if (!hooksObj) return false;
    for (const ev of ['PreToolUse', 'PostToolUse']) {
      const groups = Array.isArray(hooksObj[ev]) ? hooksObj[ev] : [];
      for (const group of groups) {
        if (!/Edit|Write/i.test(String(group?.matcher || ''))) continue;
        const inner = Array.isArray(group?.hooks) ? group.hooks : [];
        if (inner.some((h) => /typescript-lsp|\btsc\b/i.test(String(h?.command || '')))) {
          return true;
        }
      }
    }
    return false;
  });
  if (hasTsLspPlugin && hasTsEditHook) {
    lints.push({
      ruleId: 'BO-CFG-15',
      severity: 'info',
      harness: 'claude-code',
      file: paths.projectSettings.replace(/\\/g, '/'),
      message:
        'TypeScript LSP + Edit Hook Overlap (BO-CFG-15): both a typescript-lsp plugin and an Edit/Write tsc/LSP hook are configured. Validate on your repo, as Evil Martians (n=13 benchmark) observed a pass-rate drop when stacking plugin + edit hook.',
      remediation:
        'Benchmark task accuracy and token spend with the plugin alone vs edit hook alone in this repository.'
    });
  }

  lints.push(...auditSkillFrontmatterLimits({ cwd: paths.cwd, harness: 'claude-code' }));

  if (
    detectedClaudeVersion &&
    compareSemver(String(detectedClaudeVersion), CLAUDE_OMIT_CLAUDE_MD_MIN_VERSION) >= 0 &&
    Number(rulesBucket?.totalTokensEst || 0) >= OMIT_CLAUDE_MD_MIN_ROOT_TOKENS &&
    Array.isArray(customAgents?.omitClaudeMdCandidates) &&
    customAgents.omitClaudeMdCandidates.length > 0
  ) {
    const names = customAgents.omitClaudeMdCandidates.map((a) => a.name).join(', ');
    lints.push({
      ruleId: 'BO-CFG-18',
      severity: 'info',
      harness: 'claude-code',
      file: customAgents.omitClaudeMdCandidates[0].path,
      message: `Subagent omitClaudeMd Opportunity (BO-CFG-18): Lookup/search/log-reading agent(s) [${names}] inherit root CLAUDE.md (~${Number(rulesBucket.totalTokensEst).toLocaleString('en-US')} tokens) on spawn.`,
      remediation: `On Claude Code >= v${CLAUDE_OMIT_CLAUDE_MD_MIN_VERSION}, add "omitClaudeMd: true" in .claude/agents/*.md frontmatter for narrow search/lookup/log subagents whose delegation prompt is self-contained (managed policies still load; built-in Explore/Plan already skip CLAUDE.md; ignored when run via --agent).`
    });
  }

  let issueCount = 0;
  let estimatedTurn0ReclaimableTokens = 0;
  for (const chk of [chromeDefaultEnabled, artifactTool, bundledSkillsAndWorkflows]) {
    if (chk.status === 'warn') {
      issueCount += 1;
      estimatedTurn0ReclaimableTokens += Number(chk.reclaimableTokensPerTurn || 0);
    }
  }
  const disableArtifactAlreadyCounted =
    artifactTool.status === 'warn' && artifactTool.deprecatedDisableArtifactPresent === true;
  let mcpTaxCounted = false;
  if (mcpStartupTax.eagerGateActive && mcpStartupTax.startupTaxTokensPerTurn > 0) {
    issueCount += 1;
    estimatedTurn0ReclaimableTokens += mcpStartupTax.startupTaxTokensPerTurn;
    mcpTaxCounted = true;
  }
  if (rulesBucket.status === 'warn' || rulesBucket.status === 'caution') {
    issueCount += 1;
  }
  for (const l of lints) {
    if (l.severity === 'info') continue;
    if ((l.ruleId === 'BO-CFG-03' || l.ruleId === 'BO-CFG-04') && mcpTaxCounted) continue;
    if (l.ruleId === 'BO-CFG-09' && disableArtifactAlreadyCounted && l.message.includes('"disableArtifact"')) continue;
    issueCount += 1;
  }

  return {
    ok: true,
    schemaVersion: '1.0.0',
    platform: hostPlatform,
    harnessesAudited: ['claude-code'],
    calibration: {
      claudeCodeVersion: detectedClaudeVersion,
      entrypointObserved: observedEntrypoint,
      valuesAreEstimated: true,
      telemetrySessionsScanned: telemetry.sessionsScanned,
      telemetryBytesScanned: telemetry.bytesScanned,
      telemetryScanTruncated: telemetry.scanTruncated
    },
    claudeCode: {
      configFiles: {
        claudeJson: formatConfigStatus(claudeJson),
        userSettings: formatConfigStatus(userSettings),
        projectSettings: formatConfigStatus(projectSettings),
        projectLocalSettings: formatConfigStatus(projectLocalSettings),
        projectMcp: formatConfigStatus(projectMcp)
      },
      checks: {
        chromeDefaultEnabled,
        artifactTool,
        bundledSkillsAndWorkflows,
        mcpStartupTax,
        strictJsonSyntax,
        misplacedChromeKey,
        mcpToolNameLength,
        mcpListChanged,
        subagentMcpInstructionsTax,
        customAgents,
        localSettingsSecrets,
        deprecatedModelsAndFlags,
        idleCompactionRoi,
        volatilePrefix,
        mcpProxyAndMetaTool,
        sdkCliQuotaHeuristic
      }
    },
    rulesAudit: {
      thresholds: RULES_THRESHOLDS,
      byHarness: {
        claudeCode: rulesBucket
      }
    },
    lints,
    summary: {
      issueCount,
      estimatedTurn0ReclaimableTokens,
      estimatedWeeklySavingsUsd: estimateWeeklySavingsUsd(estimatedTurn0ReclaimableTokens, nowMs)
    }
  };
}

/**
 * Formats `runClaudeStartupAudit()` for terminal output with zero em dashes.
 */
export function formatClaudeStartupAuditReport(report) {
  if (!report?.ok) return 'Burnoff Startup Audit failed\n';
  const s = report.summary || {};
  const c = report.claudeCode?.checks;
  const r = report.rulesAudit?.byHarness?.claudeCode;
  const lines = [
    `Burnoff Claude Code Turn-0 Startup Audit | Findings: ${s.issueCount ?? 0} | Reclaimable: ~${Number(s.estimatedTurn0ReclaimableTokens || 0).toLocaleString('en-US')} tok/turn (est.) (~$${Number(s.estimatedWeeklySavingsUsd || 0).toFixed(2)}/wk)`
  ];

  if (c) {
    lines.push(`  - ${c.mcpStartupTax.summaryLine}`);
    if (c.mcpStartupTax.unusedEagerServers?.length) {
      lines.push(
        `    Unused eager servers (7d): ${c.mcpStartupTax.unusedEagerServers.map((x) => `${x.name} (~${x.tokensEst} tok)`).join(', ')}`
      );
    }
    if (c.chromeDefaultEnabled.status === 'warn') {
      lines.push(
        `  - [warn] Chrome default enabled in ~/.claude.json with 0 browser calls in 7d (~${c.chromeDefaultEnabled.reclaimableTokensPerTurn} tok/turn est.)`
      );
      lines.push(`    Fix: ${c.chromeDefaultEnabled.fix}`);
    } else {
      lines.push('  - [pass] Chrome default disabled (or actively used)');
    }
    if (c.artifactTool.status === 'warn') {
      lines.push(
        `  - [warn] Artifact built-in tool active (${c.artifactTool.entrypoint}, 0 calls in 7d, ~${c.artifactTool.reclaimableTokensPerTurn} tok/turn est.)`
      );
      lines.push(`    Note: ${c.artifactTool.oneWayLockWarning}`);
      if (c.artifactTool.fixes?.migrateDeprecated) {
        lines.push(`    Fix (migrate): ${c.artifactTool.fixes.migrateDeprecated}`);
      }
      if (c.artifactTool.fixes?.neverUseArtifacts) {
        lines.push(`    Fix (never use): ${c.artifactTool.fixes.neverUseArtifacts}`);
      }
      if (c.artifactTool.fixes?.occasionalArtifacts) {
        lines.push(`    Fix (occasional): ${c.artifactTool.fixes.occasionalArtifacts}`);
      }
    } else {
      lines.push(`  - [pass] Artifact tool (${c.artifactTool.entrypoint})`);
    }
    if (c.bundledSkillsAndWorkflows.status === 'warn' && c.bundledSkillsAndWorkflows.fix) {
      const prio = c.bundledSkillsAndWorkflows.priority === 'high' ? ' [HIGH: Anthropic SDK markers detected]' : '';
      lines.push(
        `  - [warn] Bundled skills/workflows enabled${prio} (~${c.bundledSkillsAndWorkflows.reclaimableTokensPerTurn} tok/turn est.)`
      );
      lines.push(`    Fix: ${c.bundledSkillsAndWorkflows.fix}`);
    } else {
      lines.push('  - [pass] Repo-local Turn-0 focus (no unverified global settings keys recommended)');
    }
    if (c.subagentMcpInstructionsTax?.triggered) {
      lines.push(
        `  - [warn] Subagent mcp_instructions_delta tax (#104791): ~${c.subagentMcpInstructionsTax.perSubagentTokensEst.toLocaleString('en-US')} tok/subagent across ${c.subagentMcpInstructionsTax.subagentCount} subagents (${c.subagentMcpInstructionsTax.connectedServerCount} servers)`
      );
    }
    if (c.idleCompactionRoi?.status === 'warn' && c.idleCompactionRoi.coachingNote) {
      lines.push(`  - [warn] ${c.idleCompactionRoi.coachingNote}`);
    } else if (c.idleCompactionRoi?.coachingMode === 'surgical_idle_disabled_overflow_protected') {
      lines.push(`  - [pass] ${c.idleCompactionRoi.coachingNote}`);
    }
    if (c.sdkCliQuotaHeuristic?.detected && c.sdkCliQuotaHeuristic.message) {
      lines.push(`  - [info] ${c.sdkCliQuotaHeuristic.message}`);
    }
    if (c.mcpProxyAndMetaTool?.coachingNote) {
      lines.push(`  - [${c.mcpProxyAndMetaTool.status}] ${c.mcpProxyAndMetaTool.coachingNote}`);
    }
  }

  if (r) {
    lines.push(
      `  - Rules [${r.status}]: ${r.files.length} file(s), ${r.totalRuleCount} discrete rules, ~${r.totalTokensEst.toLocaleString('en-US')} est. tokens`
    );
    for (const adv of r.advisories || []) {
      lines.push(`    Advisories: ${adv}`);
    }
  }

  if (Array.isArray(report.lints) && report.lints.length > 0) {
    lines.push('  Silent-Failure & Security Lints:');
    for (const l of report.lints) {
      lines.push(`    - [${l.severity}] ${l.ruleId}: ${l.message}`);
    }
  }

  return lines.join('\n') + '\n';
}

function listMarkdownFilesInDir(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  try {
    return fs
      .readdirSync(dirPath, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.md$/i.test(e.name))
      .map((e) => path.join(dirPath, e.name));
  } catch {
    return []; // ignore: unreadable rules directory
  }
}

function parseRuleTriggerMode(markdown = '') {
  const m = String(markdown || '').match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return 'always_on';
  const trig = m[1].match(/^\s*trigger\s*:\s*([^\r\n#]+)/im);
  if (!trig) return 'always_on';
  return trig[1].trim().toLowerCase() || 'always_on';
}

function auditAntigravityRulesFiles(filePaths = []) {
  const seen = new Set();
  const files = [];
  let totalTokensEst = 0;
  let totalRuleCount = 0;
  let onDemandCount = 0;

  for (const fp of filePaths) {
    if (!fp || !fs.existsSync(fp)) continue;
    let dedupeKey = canonicalizePath(fp);
    try {
      dedupeKey = canonicalizePath(fs.realpathSync(fp));
    } catch {
      // ignore: fallback to canonicalized path when realpath fails
    }
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    try {
      const text = fs.readFileSync(fp, 'utf8');
      const triggerMode = parseRuleTriggerMode(text);
      const chars = text.length;
      const tokensEst = Math.ceil(chars / CHARS_PER_TOKEN);
      const ruleCount = countDiscreteRules(text);
      const isAlwaysOn = triggerMode !== 'model_decision' && triggerMode !== 'manual';
      files.push({
        path: String(fp).replace(/\\/g, '/'),
        triggerMode,
        alwaysOn: isAlwaysOn,
        chars,
        tokensEst,
        ruleCount
      });
      if (isAlwaysOn) {
        totalTokensEst += tokensEst;
        totalRuleCount += ruleCount;
      } else {
        onDemandCount += 1;
      }
    } catch {
      // ignore: unreadable Antigravity rule markdown
    }
  }

  let status = 'pass';
  const advisories = [];
  if (totalRuleCount >= RULES_THRESHOLDS.ifScaleCliffRuleCount) {
    status = 'warn';
    advisories.push(
      `IFScale instruction cliff exceeded (${totalRuleCount} >= ${RULES_THRESHOLDS.ifScaleCliffRuleCount} always-on rules); set trigger: model_decision or move domain rules into skills.`
    );
  } else if (totalRuleCount >= RULES_THRESHOLDS.cautionRuleCount) {
    status = 'caution';
    advisories.push(
      `Approaching IFScale instruction adherence drop-off (${totalRuleCount} >= ${RULES_THRESHOLDS.cautionRuleCount} always-on rules).`
    );
  }
  if (totalTokensEst >= RULES_THRESHOLDS.tokenWarning) {
    status = 'warn';
    advisories.push(
      `Static Turn-0 prefix bloat (${totalTokensEst} >= ${RULES_THRESHOLDS.tokenWarning} est. tokens across always-on Antigravity rules).`
    );
  }

  return { files, totalTokensEst, totalRuleCount, onDemandCount, status, advisories };
}

function collectAntigravityCommandSources({ cwd, projectHooks, userHooks, acpAgentCommand = null } = {}) {
  const sources = [];
  if (typeof acpAgentCommand === 'string' && acpAgentCommand.trim()) {
    sources.push({ source: 'cli:acpAgentCommand', cmd: acpAgentCommand.trim() });
  }
  const pkg = parseJsoncReadOnly(path.join(cwd, 'package.json'));
  if (pkg.parseOk && pkg.parsed?.scripts && typeof pkg.parsed.scripts === 'object') {
    for (const [name, cmd] of Object.entries(pkg.parsed.scripts)) {
      if (typeof cmd === 'string' && cmd.trim()) {
        sources.push({ source: `package.json#scripts.${name}`, cmd: cmd.trim() });
      }
    }
  }
  for (const hookLayer of [projectHooks, userHooks]) {
    const hooksObj = hookLayer?.parsed?.hooks;
    const hookFile = String(hookLayer?.path || 'hooks.json').replace(/\\/g, '/');
    if (!hooksObj || typeof hooksObj !== 'object') continue;
    for (const entries of Object.values(hooksObj)) {
      if (!Array.isArray(entries)) continue;
      for (const ent of entries) {
        const list = Array.isArray(ent?.hooks) ? ent.hooks : [ent];
        for (const item of list) {
          if (typeof item?.command === 'string' && item.command.trim()) {
            sources.push({ source: hookFile, cmd: item.command.trim() });
          }
        }
      }
    }
  }
  return sources;
}

/**
 * Runs Turn-0 startup config, rules-count, and MCP config audit for Google Antigravity.
 */
export function runAntigravityStartupAudit({
  homeDir = getHomeDir(),
  cwd = process.cwd(),
  hostPlatform = process.platform,
  nowMs = Date.now(),
  repoOnly = false,
  ci = false,
  env = process.env,
  manifestDirs = [],
  acpStdio = false,
  acpAgentCommand = null
} = {}) {
  const isRepoOnly = Boolean(repoOnly || ci);
  const paths = resolveAntigravityConfigPaths({ homeDir, cwd, platform: hostPlatform });
  const projectHooks = parseJsoncReadOnly(paths.projectHooksJson);
  const userHooks = isRepoOnly
    ? makeMissingJsoncStub(paths.userHooksJson)
    : parseJsoncReadOnly(paths.userHooksJson);
  const projectMcp = parseJsoncReadOnly(paths.projectMcpJson);
  const userMcp = isRepoOnly
    ? makeMissingJsoncStub(paths.userMcpJson)
    : parseJsoncReadOnly(paths.userMcpJson);
  const projectSettings = parseJsoncReadOnly(path.join(paths.projectAgentsDir, 'settings.json'));
  const userSettings = isRepoOnly
    ? makeMissingJsoncStub(path.join(paths.geminiConfigDir, 'settings.json'))
    : parseJsoncReadOnly(path.join(paths.geminiConfigDir, 'settings.json'));

  const ruleFiles = isRepoOnly
    ? filterFilesWithinCwd([...paths.rulesFiles, ...listMarkdownFilesInDir(paths.projectRulesDir)], cwd)
    : [
        ...paths.rulesFiles,
        ...listMarkdownFilesInDir(paths.projectRulesDir),
        ...listMarkdownFilesInDir(paths.globalRulesDir)
      ];
  const rulesBucket = auditAntigravityRulesFiles(ruleFiles);
  const strictJsonSyntax = collectStrictJsonLints(
    isRepoOnly
      ? [{ res: projectHooks }, { res: projectMcp }, { res: projectSettings }]
      : [
          { res: projectHooks },
          { res: userHooks },
          { res: projectMcp },
          { res: userMcp },
          { res: projectSettings },
          { res: userSettings }
        ],
    { harness: 'antigravity' }
  );
  const volatilePrefix = auditVolatilePromptPrefix({
    ruleFilePaths: ruleFiles,
    settingsLayers: isRepoOnly
      ? [{ label: paths.projectHooksJson, doc: projectHooks }]
      : [
          { label: paths.projectHooksJson, doc: projectHooks },
          { label: paths.userHooksJson, doc: userHooks }
        ],
    harness: 'antigravity'
  });

  const configuredServers = [];
  const activeServersMap = {};
  let hasExplicitEagerServer = false;
  for (const src of [userMcp.parsed, projectMcp.parsed]) {
    const serversMap = src && typeof src === 'object' ? src.mcpServers || src.servers : null;
    if (serversMap && typeof serversMap === 'object' && !Array.isArray(serversMap)) {
      for (const [name, cfg] of Object.entries(serversMap)) {
        if (!cfg || typeof cfg !== 'object' || cfg.disabled === true || cfg.enabled === false) continue;
        configuredServers.push(name);
        activeServersMap[name] = cfg;
        if (cfg.eager === true || String(cfg.loading || '').toLowerCase() === 'eager') {
          hasExplicitEagerServer = true;
        }
      }
    }
  }
  const uniqueServers = [...new Set(configuredServers)];

  const cmdSources = collectAntigravityCommandSources({
    cwd: paths.cwd,
    projectHooks,
    userHooks,
    acpAgentCommand
  });
  const acpStdioSources = cmdSources
    .filter((item) => /\bacp\b[^\n]*--stdio\b/i.test(item.cmd))
    .map((item) => item.source);
  const acpStdioDetected = Boolean(
    acpStdio ||
      /^(1|true)$/i.test(String(env?.ANTIGRAVITY_ACP_STDIO || '').trim()) ||
      acpStdioSources.length > 0
  );

  const eagerGateActive = hasExplicitEagerServer || (acpStdioDetected && uniqueServers.length > 0);
  const mcpTaxTokens = eagerGateActive ? uniqueServers.length * DEFAULT_MCP_INSTRUCTIONS_TOKENS_PER_SERVER : 0;
  const mcpStatus = eagerGateActive && uniqueServers.length >= SUBAGENT_MCP_MIN_SERVERS ? 'warn' : 'pass';
  const mcpCheck = {
    status: mcpStatus,
    eagerGateActive,
    hasExplicitEagerServer,
    acpStdioDetected,
    configuredServerNames: uniqueServers,
    startupTaxTokensPerTurn: mcpTaxTokens,
    isEstimated: true,
    summaryLine: eagerGateActive
      ? `Antigravity MCP servers active: ${uniqueServers.length} (~${mcpTaxTokens} est. tok/turn)`
      : `Antigravity MCP servers active: ${uniqueServers.length} (lazy IDE loading active; 0 eager Turn-0 tok/turn)`
  };
  const mcpProxyAndMetaTool = evaluateMcpProxyAndMetaToolCoaching({
    harness: 'antigravity',
    eagerGateActive,
    configuredServerCount: uniqueServers.length,
    configuredServerNames: uniqueServers,
    startupTaxTokensPerTurn: mcpTaxTokens,
    file: paths.projectMcpJson.replace(/\\/g, '/')
  });

  const agMcpFiles = isRepoOnly ? [paths.projectMcpJson] : [paths.projectMcpJson, paths.userMcpJson];
  const mcpToolViolations = scanMcpToolNameLengthViolations({
    homeDir: paths.homeDir,
    workspacePath: paths.cwd,
    manifestDirs,
    repoOnly: isRepoOnly,
    includeClaudeDefaults: false,
    extraMcpFiles: agMcpFiles
  });
  const mcpToolNameLength = {
    status: mcpToolViolations.violations.length > 0 ? 'warn' : 'pass',
    maxLength: mcpToolViolations.maxLength,
    violations: mcpToolViolations.violations
  };
  const mcpListChanged = scanMcpListChangedCapabilities({
    homeDir: paths.homeDir,
    workspacePath: paths.cwd,
    manifestDirs,
    repoOnly: isRepoOnly,
    includeClaudeDefaults: false,
    extraMcpFiles: agMcpFiles
  });

  const totalMcpManifestBytes = Object.keys(activeServersMap).length > 0
    ? Buffer.byteLength(JSON.stringify({ mcpServers: activeServersMap }), 'utf8')
    : 0;
  let installedPluginCount = 0;
  if (!isRepoOnly) {
    const pluginsDir = path.join(paths.geminiConfigDir, 'plugins');
    if (fs.existsSync(pluginsDir)) {
      try {
        installedPluginCount = fs.readdirSync(pluginsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).length;
      } catch {
        installedPluginCount = 0; // ignore: unreadable Antigravity plugins dir
      }
    }
  }
  const acpManifestOverflow = Boolean(
    acpStdioDetected && totalMcpManifestBytes > ANTIGRAVITY_ACP_STDIO_MANIFEST_MAX_BYTES
  );
  const acpStdioManifest = {
    status: acpManifestOverflow ? 'warn' : 'pass',
    acpStdioDetected,
    totalMcpManifestBytes,
    thresholdBytes: ANTIGRAVITY_ACP_STDIO_MANIFEST_MAX_BYTES,
    installedPluginCount
  };

  const customAgentMatches = [];
  const customAgentRe = new RegExp(`\\b(acp|${'a'}gy)\\b[^\\n]*--agent(?:\\s+|=)([^\\s"']+)`, 'i');
  for (const item of cmdSources) {
    const m = item.cmd.match(customAgentRe);
    if (m && m[2]) {
      customAgentMatches.push({
        source: item.source,
        cliForm: m[1].toLowerCase(),
        agentName: m[2]
      });
    }
  }
  const acpCustomAgent = {
    status: customAgentMatches.length > 0 ? 'warn' : 'pass',
    multiplierEst: SUBSCRIPTION_QUOTA_CONSTANTS.ACP_CUSTOM_AGENT_MULTIPLIER,
    matches: customAgentMatches
  };

  const deprecatedModelsAndFlags = auditRetiredModelsAndDeprecatedFlags({
    cwd: paths.cwd,
    homeDir: paths.homeDir,
    env,
    nowMs,
    harness: 'antigravity',
    antigravityConfigFiles: [
      { label: paths.projectMcpJson, doc: projectMcp },
      { label: paths.userMcpJson, doc: userMcp },
      { label: paths.projectHooksJson, doc: projectHooks },
      { label: paths.userHooksJson, doc: userHooks },
      { label: projectSettings.path, doc: projectSettings },
      { label: userSettings.path, doc: userSettings }
    ],
    antigravityRuleFiles: ruleFiles,
    repoOnly: isRepoOnly
  });

  const lints = [
    ...strictJsonSyntax.lints,
    ...volatilePrefix.lints,
    ...mcpProxyAndMetaTool.lints,
    ...deprecatedModelsAndFlags.lints
  ];
  for (const v of mcpToolViolations.violations) {
    lints.push({
      ruleId: 'BO-MCP-05',
      severity: 'warn',
      harness: 'antigravity',
      file: v.source,
      message: `MCP 64-Char Tool Name Risk (#97616): Tool ${v.fullName} (${v.length} chars > 64) risks provider validation failures. Shorten the MCP server alias in config.`,
      remediation: `Shorten MCP server alias "${v.serverName}" so mcp__<server>__<tool> <= 64 chars.`
    });
  }
  if (mcpListChanged.status === 'warn') {
    for (const fsrv of mcpListChanged.flaggedServers) {
      lints.push({
        ruleId: 'BO-MCP-06',
        severity: 'warn',
        harness: 'antigravity',
        file: fsrv.source,
        message: `Dynamic MCP Cache Bust Risk (#2812): Server "${fsrv.serverName}" advertises ${fsrv.reason}, which mutates the tool prefix and invalidates KV prompt caches mid-session.`,
        remediation: `Pin tools statically or disconnect "${fsrv.serverName}" between sessions when not needed.`
      });
    }
  }
  if (acpManifestOverflow) {
    const primaryMcpFile = (projectMcp.exists ? paths.projectMcpJson : paths.userMcpJson).replace(/\\/g, '/');
    const pluginNote =
      installedPluginCount > 0
        ? ` and may evict skills across ${installedPluginCount} plugin(s) in ~/.gemini/config/plugins/`
        : '';
    lints.push({
      ruleId: 'BO-MCP-07',
      severity: 'warn',
      harness: 'antigravity',
      file: primaryMcpFile,
      message: `ACP --stdio ForceAllToolsEager Manifest Overflow (#1530): Active MCP manifest (${totalMcpManifestBytes.toLocaleString('en-US')} bytes > ${ANTIGRAVITY_ACP_STDIO_MANIFEST_MAX_BYTES.toLocaleString('en-US')} bytes) risks truncation/tool eviction under ACP --stdio${pluginNote}.`,
      remediation: 'Prune unused MCP servers or trim schema descriptions before running ACP --stdio.'
    });
  }
  for (const hit of customAgentMatches) {
    lints.push({
      ruleId: 'BO-CFG-19',
      severity: 'warn',
      harness: 'antigravity',
      file: hit.source,
      message: `Antigravity Custom Agent Quota Multiplier (#1890): Antigravity 1.5.17/1.5.18 "${hit.cliForm || 'acp'} --agent ${hit.agentName}" incurs ~${SUBSCRIPTION_QUOTA_CONSTANTS.ACP_CUSTOM_AGENT_MULTIPLIER.toFixed(1)}x (est.) quota burn vs default workspace agent.`,
      remediation: 'Prefer standard workspace sessions unless custom agent isolation is required.'
    });
  }

  let issueCount = lints.filter((l) => l.severity !== 'info').length;
  let estimatedTurn0ReclaimableTokens = 0;
  if (mcpStatus === 'warn') {
    issueCount += 1;
    estimatedTurn0ReclaimableTokens += mcpTaxTokens;
  }
  if (rulesBucket.status === 'warn' || rulesBucket.status === 'caution') {
    issueCount += 1;
  }

  return {
    ok: true,
    schemaVersion: '1.0.0',
    platform: hostPlatform,
    harnessesAudited: ['antigravity'],
    antigravity: {
      configFiles: {
        projectHooks: formatConfigStatus(projectHooks),
        userHooks: formatConfigStatus(userHooks),
        projectMcp: formatConfigStatus(projectMcp),
        userMcp: formatConfigStatus(userMcp)
      },
      checks: {
        mcpCheck,
        mcpProxyAndMetaTool,
        mcpToolNameLength,
        mcpListChanged,
        acpStdioManifest,
        acpCustomAgent,
        deprecatedModelsAndFlags,
        strictJsonSyntax,
        volatilePrefix
      }
    },
    rulesAudit: {
      thresholds: RULES_THRESHOLDS,
      byHarness: {
        antigravity: rulesBucket
      }
    },
    lints,
    summary: {
      issueCount,
      estimatedTurn0ReclaimableTokens,
      estimatedWeeklySavingsUsd: estimateWeeklySavingsUsd(estimatedTurn0ReclaimableTokens, nowMs)
    }
  };
}

/**
 * Formats `runAntigravityStartupAudit()` for terminal output.
 */
export function formatAntigravityStartupAuditReport(report) {
  if (!report?.ok) return 'Burnoff Antigravity Startup Audit failed\n';
  const s = report.summary || {};
  const c = report.antigravity?.checks;
  const r = report.rulesAudit?.byHarness?.antigravity;
  const lines = [
    `Burnoff Antigravity Turn-0 Startup Audit | Findings: ${s.issueCount ?? 0} | Reclaimable: ~${Number(s.estimatedTurn0ReclaimableTokens || 0).toLocaleString('en-US')} tok/turn (est.) (~$${Number(s.estimatedWeeklySavingsUsd || 0).toFixed(2)}/wk)`
  ];
  if (c?.mcpCheck) {
    lines.push(`  - [${c.mcpCheck.status}] ${c.mcpCheck.summaryLine}`);
  }
  if (c?.mcpProxyAndMetaTool?.coachingNote) {
    lines.push(`  - [${c.mcpProxyAndMetaTool.status}] ${c.mcpProxyAndMetaTool.coachingNote}`);
  }
  if (r) {
    lines.push(
      `  - Rules [${r.status}]: ${r.files.length} file(s), ${r.totalRuleCount} always-on rules (${r.onDemandCount} on-demand), ~${r.totalTokensEst.toLocaleString('en-US')} est. tokens`
    );
    for (const adv of r.advisories || []) {
      lines.push(`    Advisories: ${adv}`);
    }
  }
  if (Array.isArray(report.lints) && report.lints.length > 0) {
    lines.push('  JSON & Config Lints:');
    for (const l of report.lints) {
      lines.push(`    - [${l.severity}] ${l.ruleId}: ${l.message}`);
    }
  }
  return lines.join('\n') + '\n';
}

/**
 * Unified startup audit supporting `--client claude|antigravity|both|auto`.
 */
export function runStartupAudit(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const homeDir = options.homeDir || getHomeDir();
  const isRepoOnly = Boolean(options.repoOnly || options.ci);
  const rawClient = String(options.client || 'auto').trim().toLowerCase();

  let target = rawClient;
  if (rawClient === 'auto') {
    const hasAg = isRepoOnly
      ? fs.existsSync(path.join(cwd, '.agents')) || fs.existsSync(path.join(cwd, 'GEMINI.md'))
      : fs.existsSync(path.join(cwd, '.agents')) ||
        fs.existsSync(path.join(cwd, 'GEMINI.md')) ||
        fs.existsSync(path.join(homeDir, '.gemini', 'config', 'hooks.json'));
    const hasClaude = isRepoOnly
      ? fs.existsSync(path.join(cwd, '.claude')) ||
        fs.existsSync(path.join(cwd, 'CLAUDE.md')) ||
        fs.existsSync(path.join(cwd, '.mcp.json'))
      : fs.existsSync(path.join(cwd, '.claude')) || fs.existsSync(path.join(homeDir, '.claude'));
    if (hasAg && hasClaude) target = 'both';
    else if (hasAg) target = 'antigravity';
    else target = 'claude';
  }

  const forwardedOpts = { ...options, repoOnly: isRepoOnly };
  if (target === 'antigravity' || target === 'ag') {
    return runAntigravityStartupAudit(forwardedOpts);
  }
  if (target === 'both') {
    const claudeReport = runClaudeStartupAudit(forwardedOpts);
    const agReport = runAntigravityStartupAudit(forwardedOpts);
    const claudeLints = claudeReport.lints || [];
    const agLints = agReport.lints || [];
    return {
      ...claudeReport,
      harnessesAudited: ['claude-code', 'antigravity'],
      antigravity: agReport.antigravity,
      rulesAudit: {
        thresholds: RULES_THRESHOLDS,
        byHarness: {
          ...claudeReport.rulesAudit.byHarness,
          ...agReport.rulesAudit.byHarness
        }
      },
      lints: [...claudeLints, ...agLints],
      lintsByHarness: {
        'claude-code': claudeLints,
        antigravity: agLints
      },
      summaryByHarness: {
        'claude-code': claudeReport.summary,
        antigravity: agReport.summary
      },
      summary: {
        issueCount: (claudeReport.summary?.issueCount || 0) + (agReport.summary?.issueCount || 0),
        estimatedTurn0ReclaimableTokens:
          (claudeReport.summary?.estimatedTurn0ReclaimableTokens || 0) +
          (agReport.summary?.estimatedTurn0ReclaimableTokens || 0),
        estimatedWeeklySavingsUsd: Number(
          ((claudeReport.summary?.estimatedWeeklySavingsUsd || 0) +
            (agReport.summary?.estimatedWeeklySavingsUsd || 0)).toFixed(2)
        )
      }
    };
  }
  return runClaudeStartupAudit(options);
}

export function formatStartupAuditReport(report) {
  if (report?.harnessesAudited?.length === 1 && report.harnessesAudited[0] === 'antigravity') {
    return formatAntigravityStartupAuditReport(report);
  }
  if (report?.harnessesAudited?.includes('antigravity') && report?.claudeCode) {
    const claudeSummary = report.summaryByHarness?.['claude-code'] || report.summary;
    const agSummary = report.summaryByHarness?.antigravity || report.summary;
    const claudeLints =
      report.lintsByHarness?.['claude-code'] ||
      (report.lints || []).filter((l) => !(l.file?.includes('.agents') || l.file?.includes('.gemini')));
    const agLints =
      report.lintsByHarness?.antigravity ||
      (report.lints || []).filter((l) => l.file?.includes('.agents') || l.file?.includes('.gemini'));
    return (
      formatClaudeStartupAuditReport({
        ...report,
        lints: claudeLints,
        summary: claudeSummary
      }) +
      '\n' +
      formatAntigravityStartupAuditReport({
        ok: report.ok,
        antigravity: report.antigravity,
        rulesAudit: report.rulesAudit,
        lints: agLints,
        summary: agSummary
      })
    );
  }
  return formatClaudeStartupAuditReport(report);
}

function escapeGhAnnotationValue(text = '') {
  return String(text || '')
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

function toRepoRelativePath(filePath, cwd = process.cwd()) {
  const raw = String(filePath || '').trim();
  if (!raw) return '.';
  if (!path.isAbsolute(raw)) return raw.replace(/\\/g, '/');
  const resolvedCwd = path.resolve(cwd);
  const rel = path.relative(resolvedCwd, path.resolve(raw));
  if (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
    return rel.replace(/\\/g, '/');
  }
  return raw.replace(/\\/g, '/');
}

/**
 * Evaluates a `runStartupAudit({ ci: true })` report for CI pass/warn/fail exit codes
 * and formats GitHub Actions `::error` / `::warning` workflow annotations.
 */
export function evaluateStartupAuditCi(report = {}, { strict = false, cwd = process.cwd() } = {}) {
  const lints = Array.isArray(report?.lints) ? report.lints : [];
  let errorCount = 0;
  let warnCount = 0;
  let infoCount = 0;
  const annotations = [];

  for (const l of lints) {
    const sev = String(l?.severity || 'warn').toLowerCase();
    const rel = toRepoRelativePath(l?.file || '.', cwd);
    const ruleId = String(l?.ruleId || 'BO-CFG');
    const msg = escapeGhAnnotationValue(l?.message || ruleId);
    if (sev === 'error') {
      errorCount += 1;
      annotations.push(`::error file=${rel},title=${ruleId}::${msg}`);
    } else if (sev === 'info') {
      infoCount += 1;
    } else {
      warnCount += 1;
      annotations.push(`::warning file=${rel},title=${ruleId}::${msg}`);
    }
  }

  for (const harnessKey of ['claudeCode', 'antigravity']) {
    const bucket = report?.rulesAudit?.byHarness?.[harnessKey];
    if (bucket && bucket.status === 'warn') {
      warnCount += 1;
      const firstFile = bucket.files?.[0]?.path || '.';
      const rel = toRepoRelativePath(firstFile, cwd);
      const adv = (bucket.advisories || []).join('; ') || 'Static Turn-0 rule threshold exceeded.';
      annotations.push(`::warning file=${rel},title=BO-RULE-01::${escapeGhAnnotationValue(adv)}`);
    }
  }

  const issueCount = Number(report?.summary?.issueCount || 0);
  let verdict = 'PASS';
  let exitCode = 0;
  if (errorCount > 0 || (Boolean(strict) && (warnCount > 0 || issueCount > 0))) {
    verdict = 'FAIL';
    exitCode = 1;
  } else if (warnCount > 0 || issueCount > 0) {
    verdict = 'WARN';
    exitCode = 0;
  }

  return {
    verdict,
    exitCode,
    strict: Boolean(strict),
    repoOnly: true,
    errorCount,
    warnCount,
    infoCount,
    issueCount,
    annotations
  };
}

export default {
  CALIBRATION_MANIFEST,
  RULES_THRESHOLDS,
  DEFAULT_TELEMETRY_MAX_FILES,
  DEFAULT_TELEMETRY_MAX_BYTES,
  LIST_CHANGED_PREFIX_THRESHOLD,
  SUBAGENT_MCP_MIN_SERVERS,
  DEFAULT_MCP_INSTRUCTIONS_TOKENS_PER_SERVER,
  IDLE_COMPACTION_MIN_VERSION,
  CLAUDE_WORKTREE_DEDUP_MIN_VERSION,
  CLAUDE_CACHE_RESUME_MIN_VERSION,
  CLAUDE_OMIT_CLAUDE_MD_MIN_VERSION,
  OMIT_CLAUDE_MD_MIN_ROOT_TOKENS,
  SKILL_DESCRIPTION_MAX_CHARS,
  DEFAULT_IDLE_COMPACT_MIN_TOKENS,
  SDK_CLI_QUOTA_MULTIPLIER_HEURISTIC,
  COARSE_META_TOOL_MIN_SERVERS,
  COARSE_META_TOOL_MIN_TOKENS,
  ANTIGRAVITY_ACP_STDIO_MANIFEST_MAX_BYTES,
  RETIRED_MODELS_SPEC,
  VERIFIED_CLAUDE_FLAGS,
  FORBIDDEN_WORKAROUND_FLAGS,
  isLocalhostBaseUrl,
  evaluateMcpProxyAndMetaToolCoaching,
  formatJsonCliArg,
  validateClaudeCliCommand,
  inspectJsoncSyntax,
  parseJsoncString,
  parseJsoncReadOnly,
  countDiscreteRules,
  detectRuleContradictions,
  auditRulesFiles,
  scanClaudeCustomAgentSpecs,
  scanMcpToolNameLengthViolations,
  scanMcpListChangedCapabilities,
  estimateSubagentMcpInstructionsTax,
  auditIdleCompactionConfig,
  scanVolatilePromptPatterns,
  auditVolatilePromptPrefix,
  parseSkillFrontmatter,
  auditSkillFrontmatterLimits,
  runClaudeStartupAudit,
  formatClaudeStartupAuditReport,
  runAntigravityStartupAudit,
  formatAntigravityStartupAuditReport,
  runStartupAudit,
  formatStartupAuditReport,
  evaluateStartupAuditCi
};
