/**
 * @file src/guards/post-tool-engine.mjs
 * Pure ESM orchestrator for Claude Code `PostToolUse` evaluation.
 * Atomically updates `DET-04` failure counters and `git stash` timestamps, strips ANSI/spinners,
 * compresses eligible CLI logs via SQLite FTS5 (`npx burnoff search`), offloads >4,000-token blobs
 * while preserving 100% of critical error lines, and replaces tool outputs in native host shapes.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getClientAdapter, normalizeHookEvent } from '../clients/detect.mjs';
import { loadBurnoffPolicy } from '../config/policy.mjs';
import { resolveEffectiveMode } from '../config/mode.mjs';
import { getBurnoffCacheDir, getHomeDir } from '../config/paths.mjs';
import { computeTotalPromptTokens } from '../config/loader.mjs';
import { resolveModelRateCard } from '../config/pricing.mjs';
import { atomicWriteFileSync } from '../storage/atomic-io.mjs';
import {
  compressCliOutputFts5Sync,
  classifyShellPostToolPolicy,
  getDefaultToolLogsDbPath
} from '../storage/fts5-archive.mjs';
import { recordSavingsReceipt, rotateMonthlyLedger, LEDGER_BUCKETS } from '../storage/ledger.mjs';
import { pruneFireLog } from '../storage/fire-log.mjs';
import {
  SUBAGENT_TOOL_REGEX,
  readBreakerStateSnapshot,
  recordToolOutcomeAtomicSync,
  releaseScopeLock,
  updateBreakerStateAtomicSync
} from './loop-breaker.mjs';
import { resolveObservedTtlTier } from './prefix-guard.mjs';
import { redactSecretsPure } from './credential-scrubber.mjs';
import { compareSemver } from '../config/semver.mjs';
import { applyDeterministicCliFilter, DEFAULT_INLINE_FILTER_MAX_TOKENS } from './cli-output-filters.mjs';
import { readWorkspaceControlState } from './snooze.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';
import { renderCoachHookOutput, resolveCoachTipDecision } from './coach-delivery.mjs';

const STATIC_READ_CMD_RE = /^(?:cat|type|Get-Content|gc|head|tail|less|more|bat|nl)\b/i;

function normalizeBaseShellCommand(command = '') {
  const base = String(command || '')
    .trim()
    .replace(/^(?:(?:cd|pushd|Set-Location)\s+\S+\s*(?:&&|;)\s*)+/i, '')
    .replace(/(?:^|\s)(?:2>&1|1>&2|2>\s*\/dev\/null|2>\s*\$null|2>\s*nul)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { baseCommand: base, isStaticFileRead: STATIC_READ_CMD_RE.test(base) };
}

export const OFFLOAD_TOKEN_THRESHOLD = 4000;
export const DEFAULT_WEBFETCH_MAX_TOKENS = 4000;
/**
 * First Claude Code release that saves large Bash output to disk instead of truncating it inline.
 * Source: official changelog, 2.1.2 — "Changed large bash command outputs to be saved to disk instead of
 * truncated, allowing Claude to read the full content" (https://code.claude.com/docs/en/changelog).
 * Note: `bashOutputMaxChars` (configurable inline ceiling) arrived later in 2.1.261 and is NOT this cutoff.
 * The hook payload carries no Claude Code version, so this legacy branch only runs when
 * `claudeCodeVersion` is supplied via policy/options; otherwise the modern path always applies.
 */
export const LEGACY_INLINE_TRUNC_CUTOFF = '2.1.2';
export const HOST_SHELL_OUTPUT_DEFAULT_CAP = 30_000;
export const HOST_SHELL_OUTPUT_MIN_CAP = 4_000;
export const HOST_SHELL_OUTPUT_MAX_CAP = 128_000;
export const CHARS_PER_TOKEN_ESTIMATE = 4;
export const DEFAULT_ARTIFACT_MAX_FILES = 200;
export const DEFAULT_ARTIFACT_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
export const OPPORTUNISTIC_GC_INTERVAL_MS = 24 * 60 * 60 * 1000;

export const CRITICAL_ERROR_REGEX =
  /(Error|Exception|FAIL|error\[E\d+\]|panic:|ERR!|ERESOLVE|AssertionError|SyntaxError)/i;

// eslint-disable-next-line no-control-regex
const ANSI_CSI_OSC_REGEX = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

const DOWNLOAD_NOISE_LINE_REGEX =
  /^\s*(?:npm\s+(?:http|verb|silly|timing|notice)\b|Progress:\s+resolved\s+\d+|Downloading\s+\S+\s+\[[=#>-]+\s*\]|\d+%\s+\[[=#>-]+\s*\]|Receiving objects:\s+\d+%|Resolving deltas:\s+\d+%)/i;

const PASSING_TEST_LINE_REGEX = /^\s*(?:✔|✓|PASS\s+\S+|ok\s+\d+\s+-\s+)/;

const HTML_BOILERPLATE_START_RE = /<(nav|footer|script|style|svg|noscript)\b[^>]*>/gi;

function stripHtmlBoilerplateBlocks(text = '') {
  const str = String(text || '');
  HTML_BOILERPLATE_START_RE.lastIndex = 0;
  if (!HTML_BOILERPLATE_START_RE.test(str)) return str;

  const lower = str.toLowerCase();
  HTML_BOILERPLATE_START_RE.lastIndex = 0;
  const missingClose = new Set();
  let out = '';
  let cursor = 0;
  let m;
  while ((m = HTML_BOILERPLATE_START_RE.exec(str)) !== null) {
    if (m.index < cursor) continue;
    const tag = m[1].toLowerCase();
    if (missingClose.has(tag)) continue;
    const closeIdx = lower.indexOf(`</${tag}`, HTML_BOILERPLATE_START_RE.lastIndex);
    if (closeIdx === -1) {
      missingClose.add(tag);
      continue;
    }
    const closeEnd = str.indexOf('>', closeIdx + 2 + tag.length);
    if (closeEnd === -1) {
      missingClose.add(tag);
      continue;
    }
    out += str.slice(cursor, m.index);
    cursor = closeEnd + 1;
    HTML_BOILERPLATE_START_RE.lastIndex = cursor;
  }
  if (cursor === 0) return str;
  return out + str.slice(cursor);
}

const SHELL_TOOL_NAME_RE = /^(?:Bash|PowerShell|pwsh|cmd|sh|run_command|execute_bash)$/i;
const PROTECTED_WORKSPACE_TOOL_RE =
  /^(?:Read|read_file|view_file|View|Edit|edit_file|Write|write_file|replace_file_content|MultiEdit|NotebookEdit)$/i;
const EDIT_WRITE_SCOPE_LOCK_REGEX = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/i;
const ELIGIBLE_POST_TOOL_RE =
  /^(?:Bash|PowerShell|pwsh|cmd|sh|run_command|execute_bash|WebFetch|Grep|Glob|Task|Agent|mcp__.+)$/i;

export function stripAnsiAndSpinners(rawText = '') {
  const withoutAnsi = String(rawText || '').replace(ANSI_CSI_OSC_REGEX, '');
  const lines = withoutAnsi.split(/\n/);
  const resolvedLines = lines.map((line) => {
    const trimmedCr = line.replace(/\r$/, '');
    if (!trimmedCr.includes('\r')) return trimmedCr;
    const segments = trimmedCr.split('\r').filter((seg) => seg.trim().length > 0);
    return segments.length > 0 ? segments[segments.length - 1] : '';
  });
  return resolvedLines.join('\n');
}

export function extractCriticalErrorLines(cleanText = '') {
  return String(cleanText || '')
    .split(/\r?\n/)
    .filter((line) => CRITICAL_ERROR_REGEX.test(line));
}

export function extractPostToolText(event = {}) {
  const resp = event.tool_response ?? event.tool_output ?? event.toolOutput ?? event.output;
  if (typeof resp === 'string') return resp;
  if (resp && typeof resp === 'object') {
    if (Array.isArray(resp.content)) {
      const blockText = resp.content
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.length > 0)
        .map((b) => b.text)
        .join('\n');
      if (blockText.length > 0) return blockText;
    }
    const parts = [resp.stdout, resp.stderr, resp.output, resp.content, resp.result, resp.error].filter(
      (x) => typeof x === 'string' && x.length > 0
    );
    if (parts.length > 0) return parts.join('\n');
    for (const arrKey of ['filenames', 'files']) {
      if (
        Array.isArray(resp[arrKey]) &&
        resp[arrKey].length > 0 &&
        resp[arrKey].every((item) => typeof item === 'string')
      ) {
        return resp[arrKey].join('\n');
      }
    }
    return '';
  }
  return resp !== undefined && resp !== null ? String(resp) : '';
}

/**
 * Builds a replacement `tool_response` in the exact shape the host sent (`updatedToolOutput`).
 * Returns `{ ok: false }` for unrecognized object shapes so no phantom savings are recorded.
 */
export function buildReplacementToolOutput(event = {}, finalOutput = '') {
  const resp = event.tool_response ?? event.tool_output ?? event.toolOutput ?? event.output;
  if (typeof resp === 'string') return { ok: true, value: finalOutput };
  if (resp && typeof resp === 'object' && !Array.isArray(resp)) {
    if (Array.isArray(resp.content)) {
      const hasTextBlock = resp.content.some((b) => b && b.type === 'text' && typeof b.text === 'string');
      const hasNonTextBlock = resp.content.some((b) => !b || b.type !== 'text');
      if (hasTextBlock && !hasNonTextBlock) {
        return { ok: true, value: { ...resp, content: [{ type: 'text', text: finalOutput }] } };
      }
    }
    const textKeys = ['stdout', 'output', 'content', 'result', 'error', 'stderr'];
    const primary = textKeys.find((k) => typeof resp[k] === 'string' && resp[k].length > 0);
    if (primary) {
      const next = { ...resp };
      for (const k of textKeys) {
        if (typeof next[k] === 'string') next[k] = k === primary ? finalOutput : '';
      }
      if (primary === 'content' && typeof next.numLines === 'number') {
        next.numLines = finalOutput ? String(finalOutput).split(/\r?\n/).length : 0;
      }
      return { ok: true, value: next };
    }
    const arrayKeys = ['filenames', 'files'];
    const primaryArr = arrayKeys.find(
      (k) => Array.isArray(resp[k]) && resp[k].length > 0 && resp[k].every((item) => typeof item === 'string')
    );
    if (primaryArr) {
      const nextItems = String(finalOutput || '')
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .filter((line) => line.length > 0);
      const next = { ...resp, [primaryArr]: nextItems };
      if (typeof next.numFiles === 'number') {
        const pathCount = nextItems.filter((line) => !/^\[/.test(line.trim())).length;
        next.numFiles = pathCount > 0 ? pathCount : nextItems.length;
      }
      if (typeof next.truncated === 'boolean') {
        next.truncated = true;
      }
      return { ok: true, value: next };
    }
    return { ok: false };
  }
  return { ok: false };
}

const FETCH_MCP_TOOL_PART_RE = /(?:fetch|scrape|browse|get_?page|read_?url|crawl)/i;

/**
 * True for the native `WebFetch` tool and raw web/docs MCP fetch tools
 * (`mcp__<server>__<tool>` where `<tool>` looks like fetch/scrape/browse/get_page/read_url/crawl).
 */
export function isFetchLikeTool(toolName = '') {
  const name = String(toolName || '');
  if (/^WebFetch$/i.test(name)) return true;
  const m = name.match(/^mcp__(.+?)__(.+)$/i);
  return Boolean(m && FETCH_MCP_TOOL_PART_RE.test(m[2]));
}

function readJsonFileSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (err) {
    noteSuppressed('guards:post_tool_read_settings_json', err);
    return null;
  }
}

function coerceBashOutputMaxChars(value) {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(HOST_SHELL_OUTPUT_MAX_CAP, Math.max(HOST_SHELL_OUTPUT_MIN_CAP, Math.floor(n)));
}

/**
 * Resolves Claude Code's inline Bash output cap. `bashOutputMaxChars` from settings wins
 * (`.claude/settings.local.json` -> `.claude/settings.json` -> `~/.claude/settings.json`, clamped to
 * [4,000, 128,000]); only when unset does `BASH_MAX_OUTPUT_LENGTH` (default 30,000) apply.
 * `settings` may be passed directly to bypass file lookup.
 * @param {{ cwd?: string, homeDir?: string, env?: any, settings?: Record<string, any> | null }} [opts]
 */
export function resolveHostShellOutputCap({
  cwd = undefined,
  homeDir = undefined,
  env = undefined,
  settings = undefined
} = {}) {
  const sources = [];
  if (settings && typeof settings === 'object') {
    sources.push(settings);
  } else {
    const baseDir = cwd ? path.resolve(String(cwd)) : '';
    let home = homeDir || '';
    if (!home) {
      try {
        home = getHomeDir();
      } catch (err) {
        noteSuppressed('guards:post_tool_get_home_dir', err);
      }
    }
    if (baseDir) {
      sources.push(readJsonFileSafe(path.join(baseDir, '.claude', 'settings.local.json')));
      sources.push(readJsonFileSafe(path.join(baseDir, '.claude', 'settings.json')));
    }
    if (home) sources.push(readJsonFileSafe(path.join(home, '.claude', 'settings.json')));
  }
  for (const src of sources) {
    const cap = coerceBashOutputMaxChars(src?.bashOutputMaxChars);
    if (cap !== null) return cap;
  }
  const activeEnv = env && typeof env === 'object' ? env : globalThis.process?.env;
  const n = Number(activeEnv?.BASH_MAX_OUTPUT_LENGTH);
  return Number.isFinite(n) && n > 0 ? n : HOST_SHELL_OUTPUT_DEFAULT_CAP;
}

function isLegacyInlineTruncationHost(opts = {}) {
  if (opts.legacyInlineTruncation === true) return true;
  if (!opts.claudeCodeVersion) return false;
  const cmp = compareSemver(String(opts.claudeCodeVersion), LEGACY_INLINE_TRUNC_CUTOFF);
  return cmp !== null && cmp < 0;
}

/**
 * Modern Claude Code persists oversized Bash output to a file and hands the model a small preview, so
 * a long inline `tool_response` is complete (not host-truncated) and is compressed normally. Only an
 * explicitly legacy host (`opts.legacyInlineTruncation` or `opts.claudeCodeVersion` below
 * `LEGACY_INLINE_TRUNC_CUTOFF`) still truncates inline at the cap, where `length >= cap - 100` skips.
 * Hook point: add a fixture-backed persisted-output preview check here once a real >30K sample exists.
 */
export function isHostTruncatedShellOutput(toolName, rawOutput, opts = {}) {
  if (!/^(?:Bash|PowerShell)$/i.test(String(toolName || ''))) return false;
  if (!isLegacyInlineTruncationHost(opts || {})) return false;
  return String(rawOutput || '').length >= resolveHostShellOutputCap(opts || {}) - 100;
}

export function didToolExecutionFail(event = {}, toolNameHint = '', preExtractedText = null) {
  const hookEventName = String(event.hook_event_name || event.hookEventName || '');
  if (hookEventName === 'PostToolUseFailure') {
    return true;
  }
  if (
    event.is_error === true ||
    event.isError === true ||
    event.succeeded === false ||
    Boolean(event.tool_error || event.error) ||
    (typeof event.exit_code === 'number' && event.exit_code !== 0) ||
    (typeof event.exitCode === 'number' && event.exitCode !== 0)
  ) {
    return true;
  }
  const resp = event.tool_response;
  if (resp && typeof resp === 'object') {
    if (
      resp.is_error === true ||
      resp.isError === true ||
      resp.succeeded === false ||
      resp.status === 'error' ||
      resp.status === 'failed' ||
      Boolean(resp.error) ||
      (typeof resp.exit_code === 'number' && resp.exit_code !== 0) ||
      (typeof resp.exitCode === 'number' && resp.exitCode !== 0) ||
      (typeof resp.returncode === 'number' && resp.returncode !== 0)
    ) {
      return true;
    }
  }

  const rawTool = String(
    toolNameHint || event.tool_name || event.toolName || event.toolCall?.name || event.name || ''
  ).trim();
  const isShellLike = !rawTool || SHELL_TOOL_NAME_RE.test(rawTool) || /^(?:Shell|Command)$/i.test(rawTool);
  if (isShellLike) {
    const extracted = preExtractedText !== null ? preExtractedText : extractPostToolText(event);
    if (extracted && (extracted.includes('\x1b') || /(?:exit|status)/i.test(extracted))) {
      const rawText = stripAnsiAndSpinners(extracted);
      if (rawText && /(?:exit|status)/i.test(rawText)) {
        const exitMarkerRe =
          /(?:^|\r?\n)\s*(?:exit\s+(?:code|status)|command\s+exited\s+with\s+(?:code|status)|process\s+exited\s+with\s+(?:code|status)|returned\s+non-zero\s+exit\s+status)\s*[:=]?\s*(-?\d+)\b/gim;
        for (const m of rawText.matchAll(exitMarkerRe)) {
          const code = Number(m[1]);
          if (Number.isFinite(code) && code !== 0) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

export function resolvePostOutputMode(policyPost = {}) {
  const envRaw = String(globalThis.process?.env?.BURNOFF_POST_OUTPUT_MODE || '')
    .trim()
    .toLowerCase();
  if (envRaw === 'context' || envRaw === 'additionalcontext') return 'context';
  if (envRaw === 'replace' || envRaw === 'updatedtooloutput') return 'replace';
  if (envRaw === 'auto') return 'auto';
  const cfgMode = String(policyPost.outputMode || 'replace')
    .trim()
    .toLowerCase();
  if (cfgMode === 'context' || cfgMode === 'additionalcontext') return 'context';
  if (cfgMode === 'auto') return 'auto';
  return 'replace';
}

export function enforceArtifactDirCap(
  artifactsDir,
  { maxFiles = DEFAULT_ARTIFACT_MAX_FILES, maxTotalBytes = DEFAULT_ARTIFACT_MAX_TOTAL_BYTES, keepPath = null } = {}
) {
  if (!artifactsDir || !fs.existsSync(artifactsDir)) {
    return { removedFiles: 0, reclaimedBytes: 0 };
  }
  const keepAbs = keepPath ? path.resolve(keepPath) : null;
  let entries;
  try {
    entries = fs.readdirSync(artifactsDir, { withFileTypes: true });
  } catch (err) {
    void err; // ignore: unreadable artifacts dir skips cap
    return { removedFiles: 0, reclaimedBytes: 0 };
  }

  const files = [];
  let totalBytes = 0;
  for (const ent of entries) {
    if (!ent.isFile() || !/^burnoff_.*\.txt$/i.test(ent.name)) continue;
    const full = path.join(artifactsDir, ent.name);
    try {
      const st = fs.statSync(full);
      files.push({ full, abs: path.resolve(full), mtimeMs: st.mtimeMs || 0, size: st.size || 0 });
      totalBytes += st.size || 0;
    } catch (err) {
      noteSuppressed('guards:post_tool_stat_artifact', err);
    }
  }

  if (files.length <= maxFiles && totalBytes <= maxTotalBytes) {
    return { removedFiles: 0, reclaimedBytes: 0 };
  }

  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let remainingFiles = files.length;
  let remainingBytes = totalBytes;
  let removedFiles = 0;
  let reclaimedBytes = 0;

  for (const f of files) {
    if (remainingFiles <= maxFiles && remainingBytes <= maxTotalBytes) break;
    if (keepAbs && f.abs === keepAbs) continue;
    try {
      fs.unlinkSync(f.full);
      remainingFiles -= 1;
      remainingBytes -= f.size;
      removedFiles += 1;
      reclaimedBytes += f.size;
    } catch (err) {
      noteSuppressed('guards:post_tool_unlink_artifact', err);
    }
  }

  return { removedFiles, reclaimedBytes };
}

function reapStaleFilesInDir(dirPath, cutoffMs, skipNames = new Set()) {
  if (!dirPath || !fs.existsSync(dirPath)) {
    return { removedFiles: 0, reclaimedBytes: 0 };
  }
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (err) {
    noteSuppressed('guards:post_tool_readdir_cache', err);
    return { removedFiles: 0, reclaimedBytes: 0 };
  }
  let removedFiles = 0;
  let reclaimedBytes = 0;
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    if (
      skipNames.has(ent.name) ||
      ent.name.startsWith('tool_logs_fts5.db') ||
      ent.name.startsWith('tool_logs_fallback.json')
    ) {
      continue;
    }
    const full = path.join(dirPath, ent.name);
    try {
      const st = fs.statSync(full);
      if (st.mtimeMs < cutoffMs) {
        fs.unlinkSync(full);
        removedFiles += 1;
        reclaimedBytes += st.size;
      }
    } catch (err) {
      noteSuppressed('guards:post_tool_reap_cache_file', err);
    }
  }
  return { removedFiles, reclaimedBytes };
}

/**
 * Throttled (<= 1x per 24h) cache reap, artifact cap enforcement, and monthly ledger rotation.
 */
export function runOpportunisticPostToolGc({
  baseCwd = null,
  homeDir = null,
  maxCacheAgeDays = 14,
  nowMs = Date.now(),
  force = false,
  artifactMaxFiles = DEFAULT_ARTIFACT_MAX_FILES,
  artifactMaxBytes = DEFAULT_ARTIFACT_MAX_TOTAL_BYTES
} = {}) {
  const cacheDir = getBurnoffCacheDir(homeDir);
  const stampPath = path.join(cacheDir, 'burnoff_last_gc.json');
  const skipNames = new Set(['burnoff_last_gc.json']);

  if (!force && fs.existsSync(stampPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
      const lastGcMs = Number(raw?.lastGcMs || 0);
      if (lastGcMs > 0 && nowMs - lastGcMs < OPPORTUNISTIC_GC_INTERVAL_MS) {
        return { skipped: true, reason: 'throttled_24h', lastGcMs };
      }
    } catch (err) {
      noteSuppressed('guards:post_tool_read_gc_stamp', err);
    }
  }

  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    atomicWriteFileSync(stampPath, JSON.stringify({ lastGcMs: nowMs }) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
      dirMode: 0o700
    });
  } catch (err) {
    noteSuppressed('guards:post_tool_write_gc_stamp', err);
  }

  const cutoffMs = nowMs - Math.max(1, Number(maxCacheAgeDays || 14)) * 24 * 60 * 60 * 1000;
  const homeReap = reapStaleFilesInDir(cacheDir, cutoffMs, skipNames);
  const wsCacheReap = baseCwd
    ? reapStaleFilesInDir(path.join(baseCwd, '.claude', 'cache'), cutoffMs, skipNames)
    : { removedFiles: 0, reclaimedBytes: 0 };
  const artifactsDir = baseCwd ? path.join(baseCwd, '.claude', 'cache', 'artifacts') : null;
  const wsArtifactsReap = artifactsDir
    ? reapStaleFilesInDir(artifactsDir, cutoffMs, skipNames)
    : { removedFiles: 0, reclaimedBytes: 0 };
  const cappedArtifacts = artifactsDir
    ? enforceArtifactDirCap(artifactsDir, { maxFiles: artifactMaxFiles, maxTotalBytes: artifactMaxBytes })
    : { removedFiles: 0, reclaimedBytes: 0 };
  const ledgerRotation = rotateMonthlyLedger({ homeDir, nowMs, onTimeout: 'skip' });
  let fireLogPruned = { ok: true, prunedCount: 0, remainingCount: 0 };
  if (baseCwd) {
    try {
      fireLogPruned = pruneFireLog(baseCwd, { homeDir, nowMs, maxAgeDays: 30 });
    } catch (err) {
      noteSuppressed('guards:post_tool_prune_fire_log', err);
    }
  }

  return {
    skipped: false,
    lastGcMs: nowMs,
    reapedFiles: homeReap.removedFiles + wsCacheReap.removedFiles + wsArtifactsReap.removedFiles,
    reclaimedBytes:
      homeReap.reclaimedBytes +
      wsCacheReap.reclaimedBytes +
      wsArtifactsReap.reclaimedBytes +
      cappedArtifacts.reclaimedBytes,
    cappedArtifacts,
    ledgerRotation,
    fireLogPruned
  };
}

function offloadOversizedOutput(
  toolName,
  cleanText,
  filteredLines,
  criticalErrorLines,
  baseCwd,
  {
    artifactMaxFiles = DEFAULT_ARTIFACT_MAX_FILES,
    artifactMaxBytes = DEFAULT_ARTIFACT_MAX_TOTAL_BYTES,
    stateDir = null
  } = {}
) {
  const sha256 = crypto.createHash('sha256').update(cleanText, 'utf8').digest('hex');
  const artifactsRoot = stateDir
    ? path.join(path.resolve(String(stateDir)), 'artifacts')
    : path.join(baseCwd, '.claude', 'cache', 'artifacts');
  const candidateArtifactPath = path.join(artifactsRoot, `burnoff_${sha256}.txt`);

  try {
    atomicWriteFileSync(candidateArtifactPath, cleanText, { encoding: 'utf8', mode: 0o600, dirMode: 0o700 });
    enforceArtifactDirCap(path.dirname(candidateArtifactPath), {
      maxFiles: artifactMaxFiles,
      maxTotalBytes: artifactMaxBytes,
      keepPath: candidateArtifactPath
    });
  } catch (err) {
    void err; // ignore: fail-open offload preserves ANSI-cleaned output in memory
    return { offloaded: false, artifactPath: null, output: cleanText };
  }

  const originalTokens = Math.ceil(cleanText.length / CHARS_PER_TOKEN_ESTIMATE);
  const rawLines = cleanText.split(/\n/);
  const nonEmpty = filteredLines.filter((l) => l.trim().length > 0);
  const sampleLines = nonEmpty.slice(0, 3);
  const summaryParts = [
    `[Burnoff Artifact Offload: ${originalTokens.toLocaleString('en-US')} tokens (${rawLines.length} lines) archived locally]`,
    `Sample lines (1..${sampleLines.length}):`,
    ...sampleLines.map((l, idx) => `  ${idx + 1}: ${l.slice(0, 200)}`)
  ];

  if (criticalErrorLines.length > 0) {
    summaryParts.push(`Critical Error / Failure Lines Preserved Verbatim (${criticalErrorLines.length}):`);
    for (const errLine of criticalErrorLines) {
      summaryParts.push(`  ${errLine}`);
    }
  }

  return {
    offloaded: true,
    artifactPath: candidateArtifactPath,
    output: summaryParts.join('\n')
  };
}

function buildWebFetchBudgetDigest(cleanText, maxTokens, baseCwd, stateDir = null) {
  const maxChars = Math.max(
    600,
    Math.floor(Number(maxTokens || DEFAULT_WEBFETCH_MAX_TOKENS) * CHARS_PER_TOKEN_ESTIMATE * 0.85)
  );
  let artifactPath = null;
  if (stateDir || baseCwd) {
    const sha256 = crypto.createHash('sha256').update(cleanText, 'utf8').digest('hex');
    const artifactsRoot = stateDir
      ? path.join(path.resolve(String(stateDir)), 'artifacts')
      : path.join(baseCwd, '.claude', 'cache', 'artifacts');
    const candidatePath = path.join(artifactsRoot, `burnoff_${sha256}.txt`);
    try {
      atomicWriteFileSync(candidatePath, cleanText, { encoding: 'utf8', mode: 0o600, dirMode: 0o700 });
      enforceArtifactDirCap(path.dirname(candidatePath), {
        maxFiles: DEFAULT_ARTIFACT_MAX_FILES,
        maxTotalBytes: DEFAULT_ARTIFACT_MAX_TOTAL_BYTES,
        keepPath: candidatePath
      });
      artifactPath = candidatePath;
    } catch (err) {
      noteSuppressed('guards:post_tool_write_webfetch_artifact', err);
    }
  }

  const rawTokens = Math.ceil(cleanText.length / CHARS_PER_TOKEN_ESTIMATE);
  const lines = cleanText.split(/\r?\n/);
  // Each heading keeps the first lines of its first code fence so API/function signatures survive
  // the digest alongside the outline (not only prose paragraphs).
  const headings = [];
  const leadExcerpts = [];
  const orphanSignatures = [];
  let inFence = false;
  let fenceLinesTaken = 0;
  let fenceTarget = null;
  for (let i = 0; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (/^(?:```|~~~)/.test(t)) {
      if (!inFence) {
        inFence = true;
        fenceLinesTaken = 0;
        const cur = headings[headings.length - 1];
        fenceTarget = cur && !cur.fenceSeen ? cur : null;
        if (fenceTarget) fenceTarget.fenceSeen = true;
      } else {
        inFence = false;
        fenceTarget = null;
      }
      continue;
    }
    if (inFence) {
      if (t && fenceLinesTaken < 2) {
        fenceLinesTaken += 1;
        if (fenceTarget) fenceTarget.sigs.push(t.slice(0, 160));
        else if (!headings.length && orphanSignatures.length < 6) orphanSignatures.push(t.slice(0, 160));
      }
      continue;
    }
    if (!t) continue;
    if (/^(?:#{1,6}\s+|<h[1-6][^>]*>)/i.test(t) || /^[A-Z0-9][A-Za-z0-9 ._:-]{2,80}:$/.test(t)) {
      if (headings.length < 120) {
        headings.push({ text: t.replace(/<[^>]+>/g, '').slice(0, 140), sigs: [], fenceSeen: false });
      }
    } else if (leadExcerpts.length < 12 && t.length >= 20) {
      leadExcerpts.push(t.slice(0, 220));
    }
  }

  const header =
    `[Burnoff WebFetch Budget Offload: ~${rawTokens.toLocaleString('en-US')} raw tok trimmed to <=${maxTokens} tok budget` +
    `${artifactPath ? `; full text archived at ${artifactPath}` : ''}]`;
  const parts = [header];
  if (headings.length > 0) {
    parts.push('Headings / Sections:');
    for (const h of headings) {
      parts.push(`- ${h.text}`);
      for (const sig of h.sigs) parts.push(`    > ${sig}`);
    }
  }
  if (orphanSignatures.length > 0) {
    parts.push('Code / Signatures:', ...orphanSignatures.map((s) => `  ${s}`));
  }
  if (leadExcerpts.length > 0) {
    parts.push('Lead Excerpts:', ...leadExcerpts.map((l) => `  ${l}`));
  }
  let digest = parts.join('\n');
  if (digest.length > maxChars) {
    digest = `${digest.slice(0, Math.max(0, maxChars - 24)).trimEnd()}\n[... budget capped ...]`;
  }
  return {
    offloaded: Boolean(artifactPath),
    artifactPath,
    output: digest
  };
}

function sanitizePostOutputFallback(
  toolName,
  rawOutput,
  {
    baseCwd,
    stateDir = null,
    allowOffload,
    offloadThresholdTokens,
    webFetchMaxTokens = DEFAULT_WEBFETCH_MAX_TOKENS,
    preScrubbed = null
  }
) {
  const originalTokens = Math.ceil(rawOutput.length / CHARS_PER_TOKEN_ESTIMATE);
  const scrubbedInit = preScrubbed || redactSecretsPure(stripAnsiAndSpinners(rawOutput));
  let cleaned = scrubbedInit.sanitized;
  let redactedSecrets = scrubbedInit.redactedCount;
  const isWebFetch = isFetchLikeTool(toolName);
  if (isWebFetch) {
    cleaned = stripHtmlBoilerplateBlocks(cleaned);
  }

  // Never apply stack-trace error line extraction to scraped WebFetch documentation prose,
  // and cap unique error lines on other tools to prevent pathological blow-up.
  let criticalErrorLines = [];
  if (!isWebFetch) {
    const seenErr = new Set();
    for (const line of extractCriticalErrorLines(cleaned)) {
      const key = line.trim();
      if (!key || seenErr.has(key)) continue;
      seenErr.add(key);
      criticalErrorLines.push(line);
      if (criticalErrorLines.length >= 25) break;
    }
  }

  const rawLines = cleaned.split(/\n/);
  const filteredLines = [];
  let strippedPassingTests = 0;

  for (const line of rawLines) {
    if (!isWebFetch && CRITICAL_ERROR_REGEX.test(line)) {
      filteredLines.push(line);
      continue;
    }
    if (DOWNLOAD_NOISE_LINE_REGEX.test(line)) {
      continue;
    }
    if (PASSING_TEST_LINE_REGEX.test(line) && rawLines.length > 10) {
      strippedPassingTests += 1;
      continue;
    }
    filteredLines.push(line);
  }
  if (strippedPassingTests > 0) {
    filteredLines.push(`[... ${strippedPassingTests} passing test lines compacted by Burnoff ...]`);
  }

  let sanitizedText = filteredLines.join('\n');
  for (const errLine of criticalErrorLines) {
    if (!sanitizedText.includes(errLine)) {
      sanitizedText += `\n${errLine}`;
    }
  }

  const postFilterTokens = Math.ceil(sanitizedText.length / CHARS_PER_TOKEN_ESTIMATE);
  let offloaded = false;
  let artifactPath = null;
  let finalOutput = sanitizedText;

  if (isWebFetch && postFilterTokens > webFetchMaxTokens) {
    const wfDigest = buildWebFetchBudgetDigest(
      cleaned,
      webFetchMaxTokens,
      allowOffload ? baseCwd : null,
      allowOffload ? stateDir : null
    );
    offloaded = wfDigest.offloaded;
    artifactPath = wfDigest.artifactPath;
    finalOutput = redactSecretsPure(wfDigest.output).sanitized;
  } else if (
    allowOffload &&
    (baseCwd || stateDir) &&
    (originalTokens > offloadThresholdTokens || postFilterTokens > offloadThresholdTokens)
  ) {
    const offRes = offloadOversizedOutput(toolName, cleaned, filteredLines, criticalErrorLines, baseCwd, {
      stateDir
    });
    offloaded = offRes.offloaded;
    artifactPath = offRes.artifactPath;
    finalOutput = redactSecretsPure(offRes.output).sanitized;
  } else {
    finalOutput = scrubbedInit.sanitized === finalOutput ? finalOutput : redactSecretsPure(finalOutput).sanitized;
  }

  const finalTokens = Math.ceil(finalOutput.length / CHARS_PER_TOKEN_ESTIMATE);
  return {
    toolName,
    eligible: true,
    sanitized: finalOutput !== rawOutput,
    offloaded,
    artifactPath,
    redactedSecrets,
    originalTokens,
    finalTokens,
    savedTokens: Math.max(0, originalTokens - finalTokens),
    criticalErrorsPreserved: criticalErrorLines.length,
    updatedToolOutput: finalOutput
  };
}

function appendMissingCriticalLines(summaryText, criticalLines) {
  if (!criticalLines || criticalLines.length === 0) return summaryText;
  const missing = [];
  for (const line of criticalLines) {
    const probe = line.trim().slice(0, 140);
    if (probe && !summaryText.includes(probe)) {
      missing.push(line);
    }
  }
  if (missing.length === 0) return summaryText;
  return `${summaryText}\nCritical Error / Failure Lines Preserved:\n${missing.map((l) => `  ${l}`).join('\n')}`;
}

function persistPostToolOutcomeAndGc({
  canonical,
  rawEvent,
  options,
  sessionId,
  baseCwd,
  cwdOptions,
  hasExplicitCwd,
  policy,
  postCfg,
  toolName,
  cmdStr,
  filePath,
  failed
}) {
  const nowMs = options.nowMs ?? Date.now();
  recordToolOutcomeAtomicSync(sessionId, { toolName, command: cmdStr, filePath, failed, nowMs }, cwdOptions);

  if (EDIT_WRITE_SCOPE_LOCK_REGEX.test(toolName) && filePath && policy.guards?.scopeLockEnabled !== false) {
    const ownerId = String(
      canonical.agentId || rawEvent.ownerId || rawEvent.agentId || rawEvent.subagentId || sessionId
    );
    try {
      releaseScopeLock(ownerId, { ...cwdOptions, scope: filePath, nowMs });
    } catch (err) {
      noteSuppressed('guards:post_tool_release_scope_lock', err);
    }
  }

  if (options.disableOpportunisticGc !== true && !options.stateDir) {
    try {
      runOpportunisticPostToolGc({
        baseCwd: hasExplicitCwd ? baseCwd : null,
        homeDir: options.homeDir || null,
        maxCacheAgeDays: Number(postCfg.retentionDays ?? 30),
        nowMs,
        artifactMaxFiles: Number(options.artifactMaxFiles ?? postCfg.artifactMaxFiles ?? DEFAULT_ARTIFACT_MAX_FILES),
        artifactMaxBytes: Number(
          options.artifactMaxBytes ?? postCfg.artifactMaxBytes ?? DEFAULT_ARTIFACT_MAX_TOTAL_BYTES
        )
      });
    } catch (gcErr) {
      noteSuppressed('guards:post_tool_opportunistic_gc', gcErr);
    }
  }
}

function resolveSubagentDurationAndSpawnTs(rawEvent, options, canonical, priorSnap, nowPostMs) {
  const explicitCandidates = [
    options.durationMs,
    rawEvent.duration_ms,
    rawEvent.durationMs,
    rawEvent.tool_response?.totalDurationMs,
    rawEvent.tool_response?.durationMs,
    rawEvent.tool_response?.duration_ms
  ];
  let subagentDurationMs = NaN;
  for (const cand of explicitCandidates) {
    const n = Number(cand);
    if (Number.isFinite(n) && n > 0) {
      subagentDurationMs = n;
      break;
    }
  }
  const subagentToolUseId = String(rawEvent.tool_use_id || rawEvent.toolUseId || canonical.toolUseId || '').trim();
  const pendingMap =
    priorSnap?.pendingSubagents && typeof priorSnap.pendingSubagents === 'object' ? priorSnap.pendingSubagents : null;
  const matchedPendingTs = subagentToolUseId && pendingMap ? Number(pendingMap[subagentToolUseId]) : NaN;
  const fallbackSpawnTs = Number(priorSnap?.lastSubagentSpawnAtMs);
  const usedSpawnTs = Number.isFinite(matchedPendingTs) ? matchedPendingTs : fallbackSpawnTs;
  if (!Number.isFinite(subagentDurationMs) && Number.isFinite(usedSpawnTs) && usedSpawnTs < nowPostMs) {
    subagentDurationMs = nowPostMs - usedSpawnTs;
  }
  return { subagentToolUseId, pendingMap, usedSpawnTs, subagentDurationMs };
}

function evaluateSubagentWaitCacheExpiry({
  rawEvent,
  canonical,
  options,
  sessionId,
  cwdOptions,
  policy,
  toolName,
  shouldPersistState
}) {
  const priorSnap =
    shouldPersistState || options.breakerStatePath ? readBreakerStateSnapshot(sessionId, cwdOptions) : null;
  const nowPostMs = options.nowMs ?? Date.now();
  const { subagentToolUseId, pendingMap, usedSpawnTs, subagentDurationMs } = resolveSubagentDurationAndSpawnTs(
    rawEvent,
    options,
    canonical,
    priorSnap,
    nowPostMs
  );

  const observedTtlTier = resolveObservedTtlTier(rawEvent, {
    transcriptPath: canonical.transcriptPath || rawEvent.transcript_path || rawEvent.transcriptPath || ''
  });
  const ttlTier = String(
    observedTtlTier || rawEvent.cacheTtlTier || priorSnap?.cacheTtlTier || policy.guards?.cacheTtlTier || '5m'
  ).toLowerCase();
  const effectiveTtlMs = ttlTier === '1h' ? 60 * 60 * 1000 : 5 * 60 * 1000;

  if (
    shouldPersistState &&
    priorSnap &&
    ((subagentToolUseId && pendingMap?.[subagentToolUseId] !== undefined) ||
      priorSnap.lastSubagentSpawnAtMs !== undefined)
  ) {
    try {
      updateBreakerStateAtomicSync(
        sessionId,
        (cur) => {
          if (!cur || typeof cur !== 'object') return cur;
          const next = { ...cur };
          if (subagentToolUseId && next.pendingSubagents && typeof next.pendingSubagents === 'object') {
            const updatedPending = { ...next.pendingSubagents };
            delete updatedPending[subagentToolUseId];
            next.pendingSubagents = updatedPending;
          }
          if (Number.isFinite(usedSpawnTs) && Number(next.lastSubagentSpawnAtMs) === usedSpawnTs)
            delete next.lastSubagentSpawnAtMs;
          return next;
        },
        cwdOptions
      );
    } catch (err) {
      noteSuppressed('guards:post_tool_clear_subagent_timer', err);
    }
  }

  if (!Number.isFinite(subagentDurationMs) || subagentDurationMs <= effectiveTtlMs) {
    return { boTtl04Notice: '', subagentParentCacheCold: null };
  }
  return {
    boTtl04Notice:
      `[Burnoff BO-TTL-04 Subagent Wait Expired Parent Cache] ${toolName} ran for ${Math.round(subagentDurationMs / 1000)}s, ` +
      `exceeding the parent session's ${ttlTier} prompt-cache TTL. Subagents use an isolated cache and do not refresh parent TTL, ` +
      'so the next parent turn will pay a full cold prefix rebuild. Consider 1h TTL ("promptCacheTtl": "1h"), splitting long subagents, or /compact if changing tasks.',
    subagentParentCacheCold: {
      detectorId: 'BO-TTL-04',
      subType: 'SUBAGENT_WAIT_PARENT_COLD',
      durationMs: subagentDurationMs,
      ttlTier,
      effectiveTtlMs
    }
  };
}

function tryScrubJsonlReadSecrets(rawEvent, toolName, unprefixed, filePath, rawOutput) {
  if (!/^(?:Read|read_file|view_file|View)$/i.test(unprefixed) || !/\.jsonl$/i.test(filePath) || !rawOutput) {
    return null;
  }
  const readScrub = redactSecretsPure(rawOutput);
  if (readScrub.redactedCount <= 0) return null;
  const replacement = buildReplacementToolOutput(rawEvent, readScrub.sanitized);
  if (!replacement.ok) return null;

  const hookSpecificOutput = { hookEventName: 'PostToolUse', updatedToolOutput: replacement.value };
  return {
    exitCode: 0,
    stdout: JSON.stringify({ hookSpecificOutput }),
    stderr: '',
    sanitized: {
      toolName,
      eligible: true,
      sanitized: true,
      offloaded: false,
      artifactPath: null,
      redactedSecrets: readScrub.redactedCount,
      originalTokens: Math.ceil(rawOutput.length / CHARS_PER_TOKEN_ESTIMATE),
      finalTokens: Math.ceil(readScrub.sanitized.length / CHARS_PER_TOKEN_ESTIMATE),
      savedTokens: 0,
      criticalErrorsPreserved: 0,
      updatedToolOutput: readScrub.sanitized
    },
    hookSpecificOutput
  };
}

function tryInlineCliFilter({ cmdStr, rawOutput, options, inlineMaxTokens, sanitized, preScrubbed = null }) {
  const ansiCleanForFilter = (preScrubbed || redactSecretsPure(stripAnsiAndSpinners(rawOutput))).sanitized;
  const inlineRes = applyDeterministicCliFilter(cmdStr, ansiCleanForFilter, {
    minSavedTokens: Number(options.minInlineSavedTokens ?? 80)
  });
  if (!inlineRes.applied || inlineRes.savedTokens <= 0 || inlineRes.filteredTokens > inlineMaxTokens) {
    return null;
  }
  const inlineScrub = redactSecretsPure(inlineRes.output);
  return {
    finalOutput: inlineScrub.sanitized,
    ftsSavedTokens: inlineRes.savedTokens,
    wasModified: true,
    sanitized: {
      ...sanitized,
      sanitized: true,
      offloaded: false,
      inlineFiltered: true,
      inlineFilterStrategy: inlineRes.strategy,
      redactedSecrets: inlineScrub.redactedCount,
      finalTokens: inlineRes.filteredTokens,
      savedTokens: inlineRes.savedTokens,
      updatedToolOutput: inlineScrub.sanitized
    }
  };
}

function recordArchivedCommandKey(sessionId, cmdStr, turnId, options, cwdOptions) {
  try {
    const { baseCommand, isStaticFileRead } = normalizeBaseShellCommand(cmdStr);
    if (!baseCommand || isStaticFileRead) return;
    updateBreakerStateAtomicSync(
      sessionId,
      (prior) => {
        const base = prior && typeof prior === 'object' ? { ...prior } : {};
        const prevMap =
          base.archivedCommandKeys && typeof base.archivedCommandKeys === 'object'
            ? { ...base.archivedCommandKeys }
            : {};
        delete prevMap[baseCommand];
        const entries = [...Object.entries(prevMap), [baseCommand, turnId]].slice(-16);
        return {
          ...base,
          schemaVersion: '1.0.0',
          sessionId,
          archivedCommandKeys: Object.fromEntries(entries),
          updatedAt: options.nowMs ?? Date.now()
        };
      },
      cwdOptions
    );
  } catch (archErr) {
    noteSuppressed('guards:post_tool_record_archived_command', archErr);
  }
}

function tryFts5CliCompression({
  event,
  options,
  sessionId,
  cwdOptions,
  shouldPersistState,
  cmdStr,
  rawOutput,
  rawExit,
  failed,
  postCfg,
  minFtsBytes,
  sanitized,
  preScrubbed = null
}) {
  try {
    const ftsScrub = preScrubbed || redactSecretsPure(stripAnsiAndSpinners(rawOutput));
    const ansiCleanShell = ftsScrub.sanitized;
    const criticalLines = extractCriticalErrorLines(ansiCleanShell);
    const ftsDbPath =
      options.dbPath ||
      options.ftsDbPath ||
      (options.stateDir
        ? path.join(path.resolve(String(options.stateDir)), 'tool_logs_fts5.db')
        : getDefaultToolLogsDbPath(options.homeDir || null));
    const turnId = String(event.tool_use_id || event.turn_id || event.turnId || `turn-${options.nowMs ?? Date.now()}`);
    const safeCommand = redactSecretsPure(String(cmdStr || '')).sanitized;
    const ftsComp = compressCliOutputFts5Sync({
      sessionId,
      turnId,
      command: safeCommand,
      exitCode: typeof rawExit === 'number' ? rawExit : failed ? 1 : 0,
      rawOutput: ansiCleanShell,
      dbPath: ftsDbPath,
      homeDir: options.homeDir || null,
      recordLedger: false,
      minBytes: minFtsBytes,
      minTokensSaved: Number(options.minTokensSaved ?? 500),
      retentionDays: Number(postCfg.retentionDays ?? 30)
    });
    if (!ftsComp.compressed || ftsComp.tokensSaved <= 0) return null;

    if (shouldPersistState) recordArchivedCommandKey(sessionId, safeCommand, turnId, options, cwdOptions);
    const guaranteedOutput = redactSecretsPure(appendMissingCriticalLines(ftsComp.output, criticalLines)).sanitized;
    const guaranteedTokens = Math.ceil(guaranteedOutput.length / CHARS_PER_TOKEN_ESTIMATE);
    const rawTokens = Math.ceil(rawOutput.length / CHARS_PER_TOKEN_ESTIMATE);
    const netSavedTokens = Math.max(0, rawTokens - guaranteedTokens);
    if (netSavedTokens <= 0 || guaranteedOutput.length >= rawOutput.length) return null;

    return {
      finalOutput: guaranteedOutput,
      ftsSavedTokens: netSavedTokens,
      wasModified: true,
      sanitized: {
        ...sanitized,
        sanitized: true,
        offloaded: false,
        redactedSecrets: ftsScrub.redactedCount,
        finalTokens: guaranteedTokens,
        savedTokens: netSavedTokens,
        criticalErrorsPreserved: criticalLines.length,
        turnId,
        queryHandle: ftsComp.queryHandle,
        updatedToolOutput: guaranteedOutput
      }
    };
  } catch (ftsErr) {
    noteSuppressed('guards:post_tool_fts5_compress', ftsErr);
    return null;
  }
}

function recordPostToolSavingsLedger({
  event,
  options,
  sessionId,
  baseCwd,
  cwdOptions,
  toolName,
  ftsSavedTokens,
  sanitized,
  totalSavedTokens
}) {
  const rawEventModel =
    typeof event.model === 'string'
      ? event.model
      : event.model?.id || event.model?.model_id || event.modelId || event.model_id;
  const modelId = rawEventModel || 'claude-sonnet-5-5';
  const usageSource = event.usage || event.context_window?.current_usage || {};
  const rates = resolveModelRateCard({
    model: modelId,
    promptTokens: computeTotalPromptTokens(usageSource),
    cwd: baseCwd,
    homeDir: options.homeDir || null
  });
  const computedSavedUSD =
    rates && !rates.unmappedModel && Number.isFinite(rates.inputPer1M)
      ? Number(((totalSavedTokens / 1_000_000) * rates.inputPer1M).toFixed(6))
      : 0;
  const writeRatePer1M = rates && !rates.unmappedModel ? (rates.write5mPer1M ?? rates.inputPer1M) : 0;
  const writeRateUSD =
    Number.isFinite(writeRatePer1M) && writeRatePer1M > 0
      ? Number(((totalSavedTokens / 1_000_000) * writeRatePer1M).toFixed(6))
      : 0;

  recordSavingsReceipt(
    {
      sessionId,
      cwd: baseCwd,
      modelId: rates.unmappedModel ? rates.rawModel || modelId : rates.modelId,
      ledgerBucket: LEDGER_BUCKETS.AVOIDED_WRITE,
      category: sanitized.offloaded
        ? 'ARTIFACT_OFFLOAD_4K'
        : ftsSavedTokens > 0
          ? 'CLI_FTS5_COMPRESSED'
          : 'LOSSLESS_POST_SANITIZER',
      savedTokens: totalSavedTokens,
      savedUSD: computedSavedUSD,
      writeRateUSD,
      detail: `${toolName} output compressed (+${totalSavedTokens} tokens saved)`
    },
    cwdOptions
  );
}

function buildNonModifiedPostToolResponse(sanitized, boTtl04Notice, subagentParentCacheCold) {
  if (!boTtl04Notice) return { exitCode: 0, stdout: '', stderr: '', sanitized };
  const hookSpecificOutput = { hookEventName: 'PostToolUse', additionalContext: boTtl04Notice };
  return {
    exitCode: 0,
    stdout: JSON.stringify({ hookSpecificOutput }),
    stderr: '',
    detectorId: 'BO-TTL-04',
    subType: 'SUBAGENT_WAIT_PARENT_COLD',
    sanitized,
    subagentParentCacheCold,
    hookSpecificOutput
  };
}

function formatAcceptedHookSpecificOutput({
  isMcpTool,
  effectiveReplacementOk,
  finalOutput,
  replacementValue,
  boTtl04Notice
}) {
  const hookSpecificOutput = isMcpTool
    ? { hookEventName: 'PostToolUse', updatedMCPToolOutput: finalOutput }
    : effectiveReplacementOk
      ? { hookEventName: 'PostToolUse', updatedToolOutput: replacementValue }
      : { hookEventName: 'PostToolUse', additionalContext: finalOutput };
  if (boTtl04Notice) {
    hookSpecificOutput.additionalContext = hookSpecificOutput.additionalContext
      ? `${hookSpecificOutput.additionalContext}\n${boTtl04Notice}`
      : boTtl04Notice;
  }
  return hookSpecificOutput;
}

function resolveReplacementDecision(event, isMcpTool, wasModified, postOutputMode, rawOutput, finalOutput, sanitized) {
  const hadSecretRedaction = Number(sanitized.redactedSecrets || 0) > 0;
  const replacement =
    !isMcpTool && wasModified && postOutputMode === 'replace'
      ? buildReplacementToolOutput(event, finalOutput)
      : { ok: false };
  const wouldInflate = !isMcpTool && !hadSecretRedaction && replacement.ok && finalOutput.length >= rawOutput.length;
  const effectiveReplacementOk = replacement.ok && !wouldInflate;
  const emitContext = !isMcpTool && !effectiveReplacementOk && wasModified && postOutputMode === 'context';
  return { replacement, effectiveReplacementOk, emitContext };
}

function buildPostToolResponse({
  event,
  options,
  sessionId,
  baseCwd,
  cwdOptions,
  hasExplicitCwd,
  toolName,
  isMcpTool,
  postOutputMode,
  rawOutput,
  finalOutput,
  wasModified,
  ftsSavedTokens,
  sanitized,
  boTtl04Notice,
  subagentParentCacheCold
}) {
  const { replacement, effectiveReplacementOk, emitContext } = resolveReplacementDecision(
    event,
    isMcpTool,
    wasModified,
    postOutputMode,
    rawOutput,
    finalOutput,
    sanitized
  );
  if (!wasModified || (!isMcpTool && !effectiveReplacementOk && !emitContext)) {
    return buildNonModifiedPostToolResponse(sanitized, boTtl04Notice, subagentParentCacheCold);
  }

  const totalSavedTokens = (isMcpTool ? wasModified : effectiveReplacementOk)
    ? ftsSavedTokens || sanitized.savedTokens
    : 0;
  if (
    totalSavedTokens > 0 &&
    options.recordLedger !== false &&
    (hasExplicitCwd || options.ledgerPath || options.recordLedger === true)
  ) {
    recordPostToolSavingsLedger({
      event,
      options,
      sessionId,
      baseCwd,
      cwdOptions,
      toolName,
      ftsSavedTokens,
      sanitized,
      totalSavedTokens
    });
  }

  const hookSpecificOutput = formatAcceptedHookSpecificOutput({
    isMcpTool,
    effectiveReplacementOk,
    finalOutput,
    replacementValue: replacement.value,
    boTtl04Notice
  });
  return {
    exitCode: 0,
    stdout: JSON.stringify({ hookSpecificOutput }),
    stderr: '',
    ...(boTtl04Notice ? { detectorId: 'BO-TTL-04', subType: 'SUBAGENT_WAIT_PARENT_COLD' } : {}),
    sanitized,
    ...(subagentParentCacheCold ? { subagentParentCacheCold } : {}),
    hookSpecificOutput
  };
}

function resolvePostToolInputs(canonical, event, options) {
  const toolInput = canonical.toolInput || {};
  const filePath = String(
    toolInput.file_path ||
      toolInput.notebook_path ||
      toolInput.filePath ||
      toolInput.path ||
      toolInput.Path ||
      toolInput.TargetFile ||
      event.filePath ||
      ''
  ).trim();
  const cmdStr = String(toolInput.command || toolInput.CommandLine || toolInput.cmd || event.command || '');
  const rawExit = event.exit_code ?? event.exitCode ?? event.tool_response?.exit_code ?? event.tool_response?.exitCode;
  const shouldPersistState =
    options.persistState !== false &&
    Boolean(canonical.cwd || options.cwd || options.breakerStatePath || options.persistState);
  return { filePath, cmdStr, rawExit, shouldPersistState };
}

function resolvePostToolExecutionEnv(event, options) {
  const { client, adapter, canonical } =
    event && event.__canonical === true
      ? {
          client: event.client || 'claude-code',
          adapter: getClientAdapter(event.client || 'claude-code'),
          canonical: event
        }
      : normalizeHookEvent(event, options);
  const finalize = (res) => (client === 'antigravity' ? adapter.renderPost(res) : res);
  const rawEvent = canonical.raw || event;
  const toolName = String(canonical.toolName || 'Bash');
  const rawOutput = extractPostToolText(rawEvent);
  const failed = canonical.failed === true || didToolExecutionFail(rawEvent, toolName, rawOutput);
  const sessionId = String(canonical.sessionId || 'default');
  const hasExplicitCwd = Boolean(canonical.cwd || options.cwd);
  const baseCwd = path.resolve(String(canonical.cwd || options.cwd || process.cwd()));
  const cwdOptions = { ...(hasExplicitCwd ? { ...options, cwd: baseCwd } : options), client };
  const policy = options.policy || loadBurnoffPolicy(baseCwd);
  return {
    client,
    canonical,
    finalize,
    rawEvent,
    toolName,
    rawOutput,
    failed,
    sessionId,
    hasExplicitCwd,
    baseCwd,
    cwdOptions,
    policy,
    postCfg: policy.postTool || {},
    ...resolvePostToolInputs(canonical, event, options)
  };
}

function tryPreCompressionEarlyExit({
  rawEvent,
  options,
  baseCwd,
  toolName,
  unprefixed,
  filePath,
  rawOutput,
  failed,
  postCfg,
  hasExplicitCwd
}) {
  const truncated = isHostTruncatedShellOutput(toolName, rawOutput, {
    cwd: hasExplicitCwd ? baseCwd : null,
    homeDir: options.homeDir,
    env: options.env,
    claudeCodeVersion: options.claudeCodeVersion ?? postCfg.claudeCodeVersion,
    legacyInlineTruncation: options.legacyInlineTruncation ?? postCfg.legacyInlineTruncation
  });
  if (truncated)
    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
      hostTruncated: true,
      sanitized: { modified: false, offloaded: false, savedTokens: 0 }
    };

  if (!failed) {
    const scrubbedRead = tryScrubJsonlReadSecrets(rawEvent, toolName, unprefixed, filePath, rawOutput);
    if (scrubbedRead) return scrubbedRead;
  }

  if (PROTECTED_WORKSPACE_TOOL_RE.test(unprefixed) || !ELIGIBLE_POST_TOOL_RE.test(toolName)) {
    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
      sanitized: { eligible: false, sanitized: false, offloaded: false, savedTokens: 0 }
    };
  }
  return null;
}

function createBaseSanitizedState(toolName, rawOutput) {
  const origTok = Math.ceil(rawOutput.length / CHARS_PER_TOKEN_ESTIMATE);
  return {
    toolName,
    eligible: true,
    sanitized: false,
    offloaded: false,
    artifactPath: null,
    originalTokens: origTok,
    finalTokens: origTok,
    savedTokens: 0,
    criticalErrorsPreserved: 0,
    updatedToolOutput: rawOutput
  };
}

function resolveCompressionSettings(postCfg, options, hasExplicitCwd, rawOutput) {
  const ftsEnabled = postCfg.fts5Enabled !== false && options.enableFts5CliCompression !== false;
  const minFtsBytes = Number(options.minBytes ?? postCfg.minBytesToCompress ?? 4096);
  const inlineMaxTokens = Number(
    options.inlineFilterMaxTokens ?? postCfg.inlineFilterMaxTokens ?? DEFAULT_INLINE_FILTER_MAX_TOKENS
  );
  const canInline =
    (!ftsEnabled || !hasExplicitCwd || Buffer.byteLength(rawOutput, 'utf8') < minFtsBytes) &&
    options.enableInlineCliFilters !== false &&
    postCfg.inlineCliFilters !== false;
  return { ftsEnabled, minFtsBytes, inlineMaxTokens, canInline };
}

function runPostToolCompressionPipeline({
  event,
  options,
  sessionId,
  cwdOptions,
  baseCwd,
  hasExplicitCwd,
  shouldPersistState,
  postCfg,
  toolName,
  cmdStr,
  rawOutput,
  rawExit,
  failed,
  isMcpTool,
  postOutputMode
}) {
  const isShellTool = SHELL_TOOL_NAME_RE.test(toolName);
  const shellPolicy =
    isShellTool && cmdStr
      ? classifyShellPostToolPolicy(cmdStr)
      : { allowFts5: true, allowOffload: true, reason: 'default' };
  let sanitized = createBaseSanitizedState(toolName, rawOutput);
  let finalOutput = rawOutput;
  let wasModified = false;
  let ftsSavedTokens = 0;

  let preScrubbed = null;
  const getPreScrubbed = () => {
    if (preScrubbed === null) preScrubbed = redactSecretsPure(stripAnsiAndSpinners(rawOutput));
    return preScrubbed;
  };
  const { ftsEnabled, minFtsBytes, inlineMaxTokens, canInline } = resolveCompressionSettings(
    postCfg,
    options,
    hasExplicitCwd,
    rawOutput
  );
  if (canInline && isShellTool && cmdStr) {
    const inlineHit = tryInlineCliFilter({
      cmdStr,
      rawOutput,
      options,
      inlineMaxTokens,
      sanitized,
      preScrubbed: getPreScrubbed()
    });
    if (inlineHit) ({ finalOutput, ftsSavedTokens, wasModified, sanitized } = inlineHit);
  }
  if (!wasModified && ftsEnabled && hasExplicitCwd && isShellTool && cmdStr && shellPolicy.allowFts5 !== false) {
    const ftsHit = tryFts5CliCompression({
      event,
      options,
      sessionId,
      cwdOptions,
      shouldPersistState,
      cmdStr,
      rawOutput,
      rawExit,
      failed,
      postCfg,
      minFtsBytes,
      sanitized,
      preScrubbed: getPreScrubbed()
    });
    if (ftsHit) ({ finalOutput, ftsSavedTokens, wasModified, sanitized } = ftsHit);
  }
  if (ftsSavedTokens === 0) {
    const allowOffload =
      (isMcpTool || postOutputMode !== 'auto') &&
      !(isShellTool && shellPolicy.allowOffload === false) &&
      options.disableOffload !== true;
    sanitized = sanitizePostOutputFallback(toolName, rawOutput, {
      baseCwd: hasExplicitCwd ? baseCwd : null,
      stateDir: options.stateDir || null,
      allowOffload,
      offloadThresholdTokens: Number(
        options.offloadThresholdTokens ?? postCfg.offloadThresholdTokens ?? OFFLOAD_TOKEN_THRESHOLD
      ),
      webFetchMaxTokens: Number(options.webFetchMaxTokens ?? postCfg.webFetchMaxTokens ?? DEFAULT_WEBFETCH_MAX_TOKENS),
      preScrubbed: getPreScrubbed()
    });
    finalOutput = sanitized.updatedToolOutput;
    wasModified = sanitized.sanitized;
  }
  return { sanitized, finalOutput, wasModified, ftsSavedTokens };
}

function resolvePostToolEffectiveMode({ policy, options, shouldPersistState, cwdOptions }) {
  if (options.effectiveMode) return options.effectiveMode;
  let snoozeDoc = options.snoozeDoc;
  if (snoozeDoc === undefined && shouldPersistState) {
    snoozeDoc = readWorkspaceControlState({ nowMs: options.nowMs ?? Date.now() }, cwdOptions).doc;
  }
  return resolveEffectiveMode({ policy, snoozeDoc: snoozeDoc ?? null, env: options.env }).mode;
}

function buildCoachPostToolResponse({ envCtx, event, options, isMcpTool, postOutputMode, subagentParentCacheCold }) {
  const {
    client,
    sessionId,
    baseCwd,
    cwdOptions,
    shouldPersistState,
    toolName,
    rawOutput,
    postCfg,
    cmdStr,
    hasExplicitCwd
  } = envCtx;
  const coachOpts = { ...options, recordLedger: false, enableFts5CliCompression: false, disableOffload: true };
  const probe = runPostToolCompressionPipeline({
    ...envCtx,
    event,
    options: coachOpts,
    isMcpTool,
    postOutputMode
  });
  const isShellTool = SHELL_TOOL_NAME_RE.test(toolName);
  const { ftsEnabled, minFtsBytes } = resolveCompressionSettings(postCfg, options, hasExplicitCwd, rawOutput);
  const offloadThresh = Number(
    options.offloadThresholdTokens ?? postCfg.offloadThresholdTokens ?? OFFLOAD_TOKEN_THRESHOLD
  );
  const wouldFtsOrOffload =
    (ftsEnabled && hasExplicitCwd && isShellTool && cmdStr && Buffer.byteLength(rawOutput, 'utf8') >= minFtsBytes) ||
    probe.sanitized.originalTokens > offloadThresh;
  const wouldReplace = (probe.wasModified || wouldFtsOrOffload) && (isMcpTool || postOutputMode !== 'context');

  const safeSanitized = {
    ...probe.sanitized,
    sanitized: false,
    offloaded: false,
    savedTokens: 0,
    updatedToolOutput: rawOutput
  };
  if (!wouldReplace) {
    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
      sanitized: safeSanitized,
      ...(subagentParentCacheCold ? { subagentParentCacheCold } : {})
    };
  }
  const estTokens = Math.max(0, Math.round(Number(safeSanitized.originalTokens || 0)));
  const priorSnap = shouldPersistState ? readBreakerStateSnapshot(sessionId, cwdOptions) : null;
  const coachDecision = resolveCoachTipDecision({
    tipId: 'output-too-long',
    values: { N: estTokens > 0 ? estTokens : 4000 },
    client,
    sessionId,
    cwd: baseCwd,
    priorSnap,
    shouldPersistState,
    nowMs: options.nowMs ?? Date.now(),
    cwdOptions
  });
  const rendered = renderCoachHookOutput({
    client,
    message: coachDecision.message,
    shown: coachDecision.shown
  });
  return {
    ...rendered,
    coachFire: true,
    coachSilent: true,
    tipId: coachDecision.tipId || 'output-too-long',
    shown: coachDecision.shown,
    detectorId: 'POST_TOOL_COMPRESS',
    wouldHave: 'replace',
    ...(estTokens > 0 ? { estTokens } : {}),
    verdict: {
      triggered: true,
      detectorId: 'POST_TOOL_COMPRESS',
      decision: 'allow',
      action: 'advisory',
      wouldHave: 'replace',
      coachSilent: true,
      tipId: coachDecision.tipId || 'output-too-long',
      shown: coachDecision.shown,
      ...(estTokens > 0 ? { estTokens } : {})
    },
    sanitized: safeSanitized,
    ...(subagentParentCacheCold ? { subagentParentCacheCold } : {})
  };
}

/**
 * Evaluates a `PostToolUse` hook event and returns the host-formatted output contract.
 */
export function runPostToolUseHook(event = {}, options = {}) {
  const envCtx = resolvePostToolExecutionEnv(event, options);
  const { client, finalize, rawEvent, toolName, rawOutput, failed, postCfg, shouldPersistState, policy, cwdOptions } =
    envCtx;
  const tier1Active = Boolean(
    options.tier1Active || rawEvent.tier1Active || globalThis.process?.env?.BURNOFF_TIER1_ACTIVE === '1'
  );
  if (
    tier1Active &&
    /^(?:Grep|Glob)$/i.test(toolName) &&
    rawOutput.length < 16_000 &&
    !failed &&
    !/\bcch=(?!0+\b)[0-9a-f]{5,16}\b/i.test(rawOutput)
  ) {
    return finalize({
      exitCode: 0,
      stdout: '',
      stderr: '',
      fastPath: 'tier1_active',
      sanitized: { modified: false, offloaded: false, savedTokens: 0 }
    });
  }

  if (shouldPersistState) persistPostToolOutcomeAndGc({ ...envCtx, options });
  const effectiveMode = resolvePostToolEffectiveMode({ policy, options, shouldPersistState, cwdOptions });
  const { boTtl04Notice, subagentParentCacheCold } =
    effectiveMode !== 'off' && client !== 'antigravity' && SUBAGENT_TOOL_REGEX.test(toolName)
      ? evaluateSubagentWaitCacheExpiry({ ...envCtx, options })
      : { boTtl04Notice: '', subagentParentCacheCold: null };

  if (client === 'antigravity') {
    return finalize({
      exitCode: 0,
      stdout: '{}',
      stderr: '',
      sanitized: { eligible: false, sanitized: false, offloaded: false, savedTokens: 0 }
    });
  }

  const unprefixed = toolName.replace(/^mcp__[a-zA-Z0-9_-]+__/i, '');
  if (effectiveMode === 'off') {
    if (!failed) {
      const scrubbedRead = tryScrubJsonlReadSecrets(rawEvent, toolName, unprefixed, envCtx.filePath, rawOutput);
      if (scrubbedRead) return scrubbedRead;
    }
    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
      sanitized: { eligible: false, sanitized: false, offloaded: false, savedTokens: 0 }
    };
  }

  const earlyExit = tryPreCompressionEarlyExit({ ...envCtx, options, unprefixed });
  if (earlyExit) return earlyExit;

  const isMcpTool = /^mcp__/i.test(toolName);
  const postOutputMode = resolvePostOutputMode(postCfg);
  if (effectiveMode === 'coach') {
    return buildCoachPostToolResponse({
      envCtx,
      event,
      options,
      isMcpTool,
      postOutputMode,
      subagentParentCacheCold
    });
  }
  const compressed = runPostToolCompressionPipeline({ ...envCtx, event, options, isMcpTool, postOutputMode });
  return buildPostToolResponse({
    ...envCtx,
    event,
    options,
    isMcpTool,
    postOutputMode,
    ...compressed,
    boTtl04Notice,
    subagentParentCacheCold
  });
}

export default {
  OFFLOAD_TOKEN_THRESHOLD,
  DEFAULT_WEBFETCH_MAX_TOKENS,
  CHARS_PER_TOKEN_ESTIMATE,
  DEFAULT_ARTIFACT_MAX_FILES,
  DEFAULT_ARTIFACT_MAX_TOTAL_BYTES,
  OPPORTUNISTIC_GC_INTERVAL_MS,
  CRITICAL_ERROR_REGEX,
  stripAnsiAndSpinners,
  extractCriticalErrorLines,
  extractPostToolText,
  enforceArtifactDirCap,
  runOpportunisticPostToolGc,
  resolvePostOutputMode,
  buildReplacementToolOutput,
  isHostTruncatedShellOutput,
  didToolExecutionFail,
  runPostToolUseHook
};
