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
import { getBurnoffCacheDir, getHomeDir } from '../config/paths.mjs';
import { computeTotalPromptTokens, resolveEffectiveRates } from '../config/loader.mjs';
import { atomicWriteFileSync } from '../storage/atomic-io.mjs';
import {
  compressCliOutputFts5Sync,
  classifyShellPostToolPolicy,
  getDefaultToolLogsDbPath
} from '../storage/fts5-archive.mjs';
import { recordSavingsReceipt, rotateMonthlyLedger, LEDGER_BUCKETS } from '../storage/ledger.mjs';
import { recordToolOutcomeAtomicSync, releaseScopeLock } from './loop-breaker.mjs';
import { redactSecretsPure } from './credential-scrubber.mjs';

export const OFFLOAD_TOKEN_THRESHOLD = 4000;
export const CHARS_PER_TOKEN_ESTIMATE = 4;
export const DEFAULT_ARTIFACT_MAX_FILES = 200;
export const DEFAULT_ARTIFACT_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
export const OPPORTUNISTIC_GC_INTERVAL_MS = 24 * 60 * 60 * 1000;

export const CRITICAL_ERROR_REGEX =
  /(Error|Exception|FAIL|error\[E\d+\]|panic:|ERR!|ERESOLVE|AssertionError|SyntaxError)/i;

const ANSI_CSI_OSC_REGEX =
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

const DOWNLOAD_NOISE_LINE_REGEX =
  /^\s*(?:npm\s+(?:http|verb|silly|timing|notice)\b|Progress:\s+resolved\s+\d+|Downloading\s+\S+\s+\[[=#>-]+\s*\]|\d+%\s+\[[=#>-]+\s*\]|Receiving objects:\s+\d+%|Resolving deltas:\s+\d+%)/i;

const PASSING_TEST_LINE_REGEX =
  /^\s*(?:✔|✓|PASS\s+\S+|ok\s+\d+\s+-\s+)/;

const HTML_BOILERPLATE_BLOCK_REGEX =
  /<(nav|footer|script|style|svg|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi;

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
    const parts = [resp.stdout, resp.stderr, resp.output, resp.content, resp.result, resp.error]
      .filter((x) => typeof x === 'string' && x.length > 0);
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

function resolveHostShellOutputCap() {
  const n = Number(globalThis.process?.env?.BASH_MAX_OUTPUT_LENGTH);
  return Number.isFinite(n) && n > 0 ? n : 30_000;
}

export function isHostTruncatedShellOutput(toolName, rawOutput) {
  if (!/^(?:Bash|PowerShell)$/i.test(String(toolName || ''))) return false;
  return String(rawOutput || '').length >= resolveHostShellOutputCap() - 100;
}

export function didToolExecutionFail(event = {}, toolNameHint = '') {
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
  const isShellLike =
    !rawTool || SHELL_TOOL_NAME_RE.test(rawTool) || /^(?:Shell|Command)$/i.test(rawTool);
  if (isShellLike) {
    const rawText = stripAnsiAndSpinners(extractPostToolText(event));
    if (rawText) {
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
  return false;
}

export function resolvePostOutputMode(policyPost = {}) {
  const envRaw = String(globalThis.process?.env?.BURNOFF_POST_OUTPUT_MODE || '').trim().toLowerCase();
  if (envRaw === 'context' || envRaw === 'additionalcontext') return 'context';
  if (envRaw === 'replace' || envRaw === 'updatedtooloutput') return 'replace';
  if (envRaw === 'auto') return 'auto';
  const cfgMode = String(policyPost.outputMode || 'replace').trim().toLowerCase();
  if (cfgMode === 'context' || cfgMode === 'additionalcontext') return 'context';
  if (cfgMode === 'auto') return 'auto';
  return 'replace';
}

export function enforceArtifactDirCap(
  artifactsDir,
  {
    maxFiles = DEFAULT_ARTIFACT_MAX_FILES,
    maxTotalBytes = DEFAULT_ARTIFACT_MAX_TOTAL_BYTES,
    keepPath = null
  } = {}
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
      void err; // ignore: vanished artifact entry skipped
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
      void err; // ignore: locked or already removed artifact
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
    void err; // ignore: unreadable cache directory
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
      void err; // ignore: locked or concurrently unlinked cache file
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
      void err; // ignore: corrupt stamp file falls through to run GC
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
    void err; // ignore: stamp write error does not fail hook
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
  const ledgerRotation = rotateMonthlyLedger({ homeDir, nowMs });

  return {
    skipped: false,
    lastGcMs: nowMs,
    reapedFiles: homeReap.removedFiles + wsCacheReap.removedFiles + wsArtifactsReap.removedFiles,
    reclaimedBytes:
      homeReap.reclaimedBytes + wsCacheReap.reclaimedBytes + wsArtifactsReap.reclaimedBytes + cappedArtifacts.reclaimedBytes,
    cappedArtifacts,
    ledgerRotation
  };
}

function offloadOversizedOutput(
  toolName,
  cleanText,
  filteredLines,
  criticalErrorLines,
  baseCwd,
  { artifactMaxFiles = DEFAULT_ARTIFACT_MAX_FILES, artifactMaxBytes = DEFAULT_ARTIFACT_MAX_TOTAL_BYTES } = {}
) {
  const sha256 = crypto.createHash('sha256').update(cleanText, 'utf8').digest('hex');
  const candidateArtifactPath = path.join(
    baseCwd,
    '.claude',
    'cache',
    'artifacts',
    `burnoff_${sha256}.txt`
  );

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

function sanitizePostOutputFallback(toolName, rawOutput, { baseCwd, allowOffload, offloadThresholdTokens }) {
  const originalTokens = Math.ceil(rawOutput.length / CHARS_PER_TOKEN_ESTIMATE);
  const scrubbedInit = redactSecretsPure(stripAnsiAndSpinners(rawOutput));
  let cleaned = scrubbedInit.sanitized;
  let redactedSecrets = scrubbedInit.redactedCount;
  if (/^WebFetch$/i.test(toolName)) {
    cleaned = cleaned.replace(HTML_BOILERPLATE_BLOCK_REGEX, '');
  }
  const criticalErrorLines = extractCriticalErrorLines(cleaned);
  const rawLines = cleaned.split(/\n/);
  const filteredLines = [];
  let strippedPassingTests = 0;

  for (const line of rawLines) {
    if (CRITICAL_ERROR_REGEX.test(line)) {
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

  if (allowOffload && baseCwd && (originalTokens > offloadThresholdTokens || postFilterTokens > offloadThresholdTokens)) {
    const cleanScrub = redactSecretsPure(cleaned);
    cleaned = cleanScrub.sanitized;
    redactedSecrets = Math.max(redactedSecrets, cleanScrub.redactedCount);
    const offRes = offloadOversizedOutput(toolName, cleaned, filteredLines, criticalErrorLines, baseCwd);
    offloaded = offRes.offloaded;
    artifactPath = offRes.artifactPath;
    finalOutput = redactSecretsPure(offRes.output).sanitized;
  } else {
    const finalScrub = redactSecretsPure(finalOutput);
    finalOutput = finalScrub.sanitized;
    redactedSecrets = Math.max(redactedSecrets, finalScrub.redactedCount);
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

/**
 * Evaluates a `PostToolUse` hook event and returns the host-formatted output contract.
 */
export function runPostToolUseHook(event = {}, options = {}) {
  const { client, adapter, canonical } =
    event && event.__canonical === true
      ? { client: event.client || 'claude-code', adapter: getClientAdapter(event.client || 'claude-code'), canonical: event }
      : normalizeHookEvent(event, options);

  const finalize = (res) => (client === 'antigravity' ? adapter.renderPost(res) : res);

  const rawEvent = canonical.raw || event;
  const toolName = String(canonical.toolName || 'Bash');
  const rawOutput = extractPostToolText(rawEvent);
  const tier1Active = Boolean(
    options.tier1Active ||
      rawEvent.tier1Active ||
      globalThis.process?.env?.BURNOFF_TIER1_ACTIVE === '1'
  );
  const failed = canonical.failed === true || didToolExecutionFail(rawEvent, toolName);

  if (
    tier1Active &&
    /^(?:Grep|Glob)$/i.test(toolName) &&
    rawOutput.length < 16_000 &&
    !failed
  ) {
    return finalize({
      exitCode: 0,
      stdout: '',
      stderr: '',
      fastPath: 'tier1_active',
      sanitized: { modified: false, offloaded: false, savedTokens: 0 }
    });
  }

  const sessionId = String(canonical.sessionId || 'default');
  const hasExplicitCwd = Boolean(canonical.cwd || options.cwd);
  const baseCwd = path.resolve(String(canonical.cwd || options.cwd || process.cwd()));
  const cwdOptions = { ...(hasExplicitCwd ? { ...options, cwd: baseCwd } : options), client };
  const policy = options.policy || loadBurnoffPolicy(baseCwd);
  const postCfg = policy.postTool || {};

  const toolInput = canonical.toolInput || {};
  const filePath = String(
    toolInput.file_path || toolInput.notebook_path || toolInput.filePath || toolInput.path || toolInput.Path || toolInput.TargetFile || event.filePath || ''
  ).trim();
  const cmdStr = String(
    toolInput.command || toolInput.CommandLine || toolInput.cmd || event.command || ''
  );
  const rawExit =
    event.exit_code ??
    event.exitCode ??
    event.tool_response?.exit_code ??
    event.tool_response?.exitCode;

  const shouldPersistState =
    options.persistState !== false &&
    Boolean(canonical.cwd || options.cwd || options.breakerStatePath || options.persistState);

  if (shouldPersistState) {
    recordToolOutcomeAtomicSync(
      sessionId,
      {
        toolName,
        command: cmdStr,
        filePath,
        failed,
        nowMs: options.nowMs ?? Date.now()
      },
      cwdOptions
    );

    if (
      EDIT_WRITE_SCOPE_LOCK_REGEX.test(toolName) &&
      filePath &&
      policy.guards?.scopeLockEnabled !== false
    ) {
      const ownerId = String(
        canonical.agentId || rawEvent.ownerId || rawEvent.agentId || rawEvent.subagentId || sessionId
      );
      try {
        releaseScopeLock(ownerId, {
          ...cwdOptions,
          scope: filePath,
          nowMs: options.nowMs ?? Date.now()
        });
      } catch (err) {
        void err; // ignore: best-effort scope lock release
      }
    }

    if (options.disableOpportunisticGc !== true) {
      try {
        runOpportunisticPostToolGc({
          baseCwd: hasExplicitCwd ? baseCwd : null,
          homeDir: options.homeDir || null,
          maxCacheAgeDays: Number(postCfg.retentionDays ?? 30),
          nowMs: options.nowMs ?? Date.now(),
          artifactMaxFiles: Number(options.artifactMaxFiles ?? postCfg.artifactMaxFiles ?? DEFAULT_ARTIFACT_MAX_FILES),
          artifactMaxBytes: Number(options.artifactMaxBytes ?? postCfg.artifactMaxBytes ?? DEFAULT_ARTIFACT_MAX_TOTAL_BYTES)
        });
      } catch (gcErr) {
        void gcErr; // ignore: non-fatal opportunistic post-tool gc
      }
    }
  }

  // Antigravity PostToolUse expects `{}` only and provides no tool stdout to compress.
  if (client === 'antigravity') {
    return finalize({
      exitCode: 0,
      stdout: '{}',
      stderr: '',
      sanitized: { eligible: false, sanitized: false, offloaded: false, savedTokens: 0 }
    });
  }

  if (isHostTruncatedShellOutput(toolName, rawOutput)) {
    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
      hostTruncated: true,
      sanitized: { modified: false, offloaded: false, savedTokens: 0 }
    };
  }

  const unprefixed = toolName.replace(/^mcp__[a-zA-Z0-9_-]+__/i, '');
  if (PROTECTED_WORKSPACE_TOOL_RE.test(unprefixed) || !ELIGIBLE_POST_TOOL_RE.test(toolName)) {
    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
      sanitized: { eligible: false, sanitized: false, offloaded: false, savedTokens: 0 }
    };
  }

  const isShellTool = SHELL_TOOL_NAME_RE.test(toolName);
  let shellPolicy = { allowFts5: true, allowOffload: true, reason: 'default' };
  if (isShellTool && cmdStr) {
    shellPolicy = classifyShellPostToolPolicy(cmdStr);
  }

  let finalOutput = rawOutput;
  let wasModified = false;
  let ftsSavedTokens = 0;
  let sanitized = {
    toolName,
    eligible: true,
    sanitized: false,
    offloaded: false,
    artifactPath: null,
    originalTokens: Math.ceil(rawOutput.length / CHARS_PER_TOKEN_ESTIMATE),
    finalTokens: Math.ceil(rawOutput.length / CHARS_PER_TOKEN_ESTIMATE),
    savedTokens: 0,
    criticalErrorsPreserved: 0,
    updatedToolOutput: rawOutput
  };

  const ftsEnabled =
    postCfg.fts5Enabled !== false && options.enableFts5CliCompression !== false;
  const minFtsBytes = Number(options.minBytes ?? postCfg.minBytesToCompress ?? 4096);

  if (ftsEnabled && hasExplicitCwd && isShellTool && cmdStr && shellPolicy.allowFts5 !== false) {
    try {
      const ftsScrub = redactSecretsPure(stripAnsiAndSpinners(rawOutput));
      const ansiCleanShell = ftsScrub.sanitized;
      const criticalLines = extractCriticalErrorLines(ansiCleanShell);
      const ftsDbPath =
        options.dbPath ||
        options.ftsDbPath ||
        getDefaultToolLogsDbPath(options.homeDir || null);
      const turnId = String(event.tool_use_id || event.turn_id || event.turnId || `turn-${Date.now()}`);
      const ftsComp = compressCliOutputFts5Sync({
        sessionId,
        turnId,
        command: cmdStr,
        exitCode: typeof rawExit === 'number' ? rawExit : (failed ? 1 : 0),
        rawOutput: ansiCleanShell,
        dbPath: ftsDbPath,
        homeDir: options.homeDir || null,
        recordLedger: false,
        minBytes: minFtsBytes,
        minTokensSaved: Number(options.minTokensSaved ?? 500),
        retentionDays: Number(postCfg.retentionDays ?? 30)
      });

      if (ftsComp.compressed && ftsComp.tokensSaved > 0) {
        const guaranteedOutput = redactSecretsPure(
          appendMissingCriticalLines(ftsComp.output, criticalLines)
        ).sanitized;
        const guaranteedTokens = Math.ceil(guaranteedOutput.length / CHARS_PER_TOKEN_ESTIMATE);
        const rawTokens = Math.ceil(rawOutput.length / CHARS_PER_TOKEN_ESTIMATE);
        const netSavedTokens = Math.max(0, rawTokens - guaranteedTokens);
        if (netSavedTokens > 0 && guaranteedOutput.length < rawOutput.length) {
          finalOutput = guaranteedOutput;
          ftsSavedTokens = netSavedTokens;
          wasModified = true;
          sanitized = {
            ...sanitized,
            sanitized: true,
            offloaded: false,
            redactedSecrets: ftsScrub.redactedCount,
            finalTokens: guaranteedTokens,
            savedTokens: netSavedTokens,
            criticalErrorsPreserved: criticalLines.length,
            turnId,
            queryHandle: ftsComp.queryHandle,
            updatedToolOutput: finalOutput
          };
        }
      }
    } catch (ftsErr) {
      void ftsErr; // ignore: FTS5 failure fails open cleanly to sanitizer fallback
    }
  }

  const isMcpTool = /^mcp__/i.test(toolName);
  const postOutputMode = resolvePostOutputMode(postCfg);

  if (ftsSavedTokens === 0) {
    const allowOffload =
      (isMcpTool || postOutputMode !== 'auto') &&
      !(isShellTool && shellPolicy.allowOffload === false) &&
      options.disableOffload !== true;
    sanitized = sanitizePostOutputFallback(toolName, rawOutput, {
      baseCwd: hasExplicitCwd ? baseCwd : null,
      allowOffload,
      offloadThresholdTokens: Number(
        options.offloadThresholdTokens ?? postCfg.offloadThresholdTokens ?? OFFLOAD_TOKEN_THRESHOLD
      )
    });
    finalOutput = sanitized.updatedToolOutput;
    wasModified = sanitized.sanitized;
  }

  const hadSecretRedaction = Number(sanitized.redactedSecrets || 0) > 0;
  const replacement =
    !isMcpTool && wasModified && postOutputMode === 'replace'
      ? buildReplacementToolOutput(event, finalOutput)
      : { ok: false };
  const wouldInflate =
    !isMcpTool &&
    !hadSecretRedaction &&
    replacement.ok &&
    finalOutput.length >= rawOutput.length;
  const effectiveReplacementOk = replacement.ok && !wouldInflate;
  const emitContext =
    !isMcpTool &&
    !effectiveReplacementOk &&
    wasModified &&
    postOutputMode === 'context';

  if (!wasModified || (!isMcpTool && !effectiveReplacementOk && !emitContext)) {
    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
      sanitized
    };
  }

  const outputAcceptedByHost = isMcpTool ? wasModified : effectiveReplacementOk;
  const totalSavedTokens = outputAcceptedByHost
    ? (ftsSavedTokens > 0 ? ftsSavedTokens : sanitized.savedTokens)
    : 0;

  if (totalSavedTokens > 0 && options.recordLedger !== false && (hasExplicitCwd || options.ledgerPath || options.recordLedger === true)) {
    const rawEventModel =
      typeof event.model === 'string'
        ? event.model
        : event.model?.id || event.model?.model_id || event.modelId || event.model_id;
    const modelId = rawEventModel || 'claude-sonnet-5-5';
    const usageSource = event.usage || event.context_window?.current_usage || {};
    const totalPromptTokens = computeTotalPromptTokens(usageSource);
    const rates = resolveEffectiveRates(modelId, totalPromptTokens, cwdOptions);
    const computedSavedUSD =
      rates && !rates.unknownModel && Number.isFinite(rates.inputPer1M)
        ? Number(((totalSavedTokens / 1_000_000) * rates.inputPer1M).toFixed(6))
        : 0;
    const writeRatePer1M =
      rates && !rates.unknownModel ? (rates.write5mPer1M ?? rates.inputPer1M) : 0;
    const writeRateUSD =
      Number.isFinite(writeRatePer1M) && writeRatePer1M > 0
        ? Number(((totalSavedTokens / 1_000_000) * writeRatePer1M).toFixed(6))
        : 0;

    recordSavingsReceipt(
      {
        sessionId,
        cwd: baseCwd,
        modelId: rates.unknownModel ? (rates.rawModelId || modelId) : rates.modelId,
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

  const hookSpecificOutput = isMcpTool
    ? {
        hookEventName: 'PostToolUse',
        updatedMCPToolOutput: finalOutput
      }
    : effectiveReplacementOk
      ? {
          hookEventName: 'PostToolUse',
          updatedToolOutput: replacement.value
        }
      : {
          hookEventName: 'PostToolUse',
          additionalContext: finalOutput
        };

  return {
    exitCode: 0,
    stdout: JSON.stringify({ hookSpecificOutput }),
    stderr: '',
    sanitized,
    hookSpecificOutput
  };
}

export default {
  OFFLOAD_TOKEN_THRESHOLD,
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
