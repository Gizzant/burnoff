/**
 * @file src/storage/antigravity-parser.mjs
 * Parser and discovery helpers for Google Antigravity `transcript.jsonl` logs.
 * Emits the same `steps[]` contract consumed by `audit.mjs`, `pr-cost.mjs`, and `team-digest.mjs`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getHomeDir, resolveAntigravityConfigPaths } from '../config/paths.mjs';
import { computeTotalPromptTokens, extractNormalizedTokenBreakdown } from '../config/loader.mjs';
import { forEachJsonlLineFromFd, resolveTailBytes } from './jsonl-parser.mjs';
import { noteSuppressed } from './diagnostics.mjs';
import {
  ANTIGRAVITY_KNOWN_FIELDS,
  ANTIGRAVITY_KNOWN_TYPES,
  createParseCoverageTracker,
  finalizeParseCoverage,
  isRecognizedAntigravityEntry,
  recordParsedEntryCoverage,
  recordUnrecognizedLine
} from './parse-coverage.mjs';

function unwrapQuotedArgString(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const unquoted = JSON.parse(trimmed);
      if (typeof unquoted === 'string') return unquoted;
    } catch (err) {
      noteSuppressed('antigravity-parser:unwrapQuotedArg', err);
    }
  }
  return val;
}

function normalizeToolCallArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    out[k] = unwrapQuotedArgString(v);
  }
  return out;
}

function normalizeToolCalls(rawCalls = []) {
  if (!Array.isArray(rawCalls)) return [];
  return rawCalls
    .filter((c) => c && typeof c === 'object')
    .map((c) => ({
      name: String(c.name || ''),
      args: normalizeToolCallArgs(c.args || c.arguments || {})
    }));
}

function extractSessionTitleFromUserInput(rawContent = '') {
  const cleaned = String(rawContent || '')
    .replace(/<\/?USER_REQUEST>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 80);
}

/**
 * Returns true if the given JSONL string or parsed lines match Antigravity's transcript schema.
 */
export function isAntigravityTranscriptContent(jsonlLinesOrContent = '') {
  const lines = Array.isArray(jsonlLinesOrContent)
    ? jsonlLinesOrContent
    : String(jsonlLinesOrContent || '').split(/\r?\n/);

  for (const raw of lines) {
    if (!raw) continue;
    let obj = raw;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      try {
        obj = JSON.parse(trimmed);
      } catch (err) {
        noteSuppressed('antigravity-parser:probeFormatLine', err);
        continue;
      }
    }
    if (!obj || typeof obj !== 'object') continue;
    if (
      typeof obj.step_index === 'number' &&
      (obj.type === 'USER_INPUT' || obj.type === 'PLANNER_RESPONSE' || obj.type === 'GENERIC')
    ) {
      return true;
    }
    if (obj.type === 'PLANNER_RESPONSE' && (obj.input_tokens !== undefined || obj.cache_read_tokens !== undefined)) {
      return true;
    }
  }
  return false;
}

/**
 * Reads the head of a file to determine whether it is an Antigravity `transcript.jsonl`.
 */
export function isAntigravityTranscriptFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  let fd = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return false;
    const probeLen = Math.min(stat.size, 8192);
    const buf = Buffer.alloc(probeLen);
    fd = fs.openSync(filePath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, probeLen, 0);
    return isAntigravityTranscriptContent(buf.subarray(0, bytesRead).toString('utf8'));
  } catch (err) {
    noteSuppressed('antigravity-parser:isTranscriptFile', err);
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        noteSuppressed('antigravity-parser:closeProbeFd', closeErr);
      }
    }
  }
}

/**
 * Classifies an Antigravity `CHECKPOINT` transcript entry into `'compaction'`, `'browser'`, or `'other'`.
 * Only `'compaction'` checkpoints mark context resets; browser session checkpoints are ignored for compaction counts.
 */
export function classifyAntigravityCheckpoint(entry = {}) {
  const content = String(entry?.content || '');
  if (/^\s*#\s*Resuming from a compaction\b/i.test(content) || /\bcompaction\s+summary\b/i.test(content)) {
    return 'compaction';
  }
  if (/^\s*#\s*Browser Session Checkpoint\b/i.test(content)) {
    return 'browser';
  }
  return 'other';
}

function buildAntigravityStepFromEntry(entry, state) {
  const usageSrc = {
    ...(entry.usageMetadata && typeof entry.usageMetadata === 'object' ? entry.usageMetadata : {}),
    ...(entry.usage && typeof entry.usage === 'object' ? entry.usage : {}),
    ...entry
  };
  const breakdown = extractNormalizedTokenBreakdown(usageSrc);
  const freshInputTokens = breakdown.uncachedInputTokens;
  const cacheReadTokens = breakdown.cacheReadTokens;
  const outputTokens = breakdown.outputTokens;
  const thinkingTokens = breakdown.thinkingTokens;
  const totalPromptTokens = computeTotalPromptTokens(usageSrc);
  const model = entry.model ? String(entry.model) : state.lastModel;
  if (model) state.lastModel = model;

  const toolCalls = normalizeToolCalls(entry.tool_calls || entry.toolCalls || []);
  for (const tc of toolCalls) {
    if (tc.name) state.toolsUsedSet.add(tc.name);
  }

  const finishedAt = entry.finished_at || entry.finishedAt || entry.completedAt || null;
  const rawDur = Number(entry.duration_ms ?? entry.durationMs);
  let durationMs = Number.isFinite(rawDur) && rawDur > 0 ? Number(rawDur.toFixed(2)) : null;
  const createdAt = entry.created_at || entry.createdAt || null;
  if (durationMs === null && createdAt && finishedAt) {
    const startMs = Date.parse(createdAt);
    const endMs = Date.parse(finishedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      durationMs = Number((endMs - startMs).toFixed(2));
    }
  }
  const rawTtft = Number(entry.ttft_ms ?? entry.ttftMs);
  const ttftMs = Number.isFinite(rawTtft) && rawTtft > 0 ? Number(rawTtft.toFixed(2)) : null;

  const hadCompactionBefore = state.pendingCompaction;
  state.pendingCompaction = false;

  const stepObj = {
    stepIndex: Number.isFinite(Number(entry.step_index)) ? Number(entry.step_index) : state.steps.length,
    type: 'assistant',
    rawType: entry.type,
    client: 'antigravity',
    entrypoint: 'antigravity',
    createdAt,
    finishedAt,
    durationMs,
    ttftMs,
    model,
    hadCompactionBefore,
    freshInputTokens,
    cacheReadTokens,
    cacheCreationTokens: 0,
    outputTokens,
    thinkingTokens,
    totalPromptTokens,
    tokenUsage: {
      freshInputTokens,
      inputTokens: freshInputTokens,
      cacheReadTokens,
      cacheCreationTokens: 0,
      outputTokens,
      thinkingTokens
    },
    status: entry.status || null,
    error: entry.error ?? null,
    isError: entry.status === 'ERROR' || Boolean(entry.error),
    toolCalls
  };
  state.steps.push(stepObj);
  state.timelineEvents.push({
    stepIndex: stepObj.stepIndex,
    type: 'PLANNER_RESPONSE',
    status: entry.status || null,
    createdAt,
    model,
    tokenUsage: stepObj.tokenUsage,
    error: entry.error ?? null,
    isError: stepObj.isError,
    toolCalls
  });
}

function processAntigravityLine(rawLine, lineIdx, state, covTracker) {
  let entry;
  try {
    entry = JSON.parse(rawLine);
  } catch (err) {
    noteSuppressed('antigravity-parser:parseTranscriptLine', err);
    recordUnrecognizedLine(covTracker, 'invalid_json');
    return;
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    recordUnrecognizedLine(covTracker, 'non_object');
    return;
  }
  recordParsedEntryCoverage(covTracker, entry, { recognized: isRecognizedAntigravityEntry(entry) });

  if (entry.type === 'USER_INPUT' && !state.sessionTitle && entry.content) {
    state.sessionTitle = extractSessionTitleFromUserInput(entry.content);
  }

  if (
    entry.type === 'USER_INPUT' ||
    entry.type === 'GENERIC' ||
    entry.type === 'ERROR_MESSAGE' ||
    entry.type === 'TOOL_RESULT' ||
    entry.type === 'ERROR'
  ) {
    state.timelineEvents.push({
      stepIndex: Number.isFinite(Number(entry.step_index)) ? Number(entry.step_index) : lineIdx,
      type: entry.type,
      source: entry.source || null,
      status: entry.status || null,
      createdAt: entry.created_at || entry.createdAt || null,
      content: typeof entry.content === 'string' ? entry.content : '',
      error: entry.error ?? null,
      isError:
        entry.status === 'ERROR' || entry.type === 'ERROR_MESSAGE' || entry.type === 'ERROR' || Boolean(entry.error),
      toolCalls: normalizeToolCalls(entry.tool_calls || entry.toolCalls || [])
    });
  }

  if (entry.type === 'CHECKPOINT') {
    const kind = classifyAntigravityCheckpoint(entry);
    if (kind === 'compaction') {
      state.pendingCompaction = true;
      state.compactionCheckpoints += 1;
    } else if (kind === 'browser') {
      state.browserCheckpoints += 1;
    }
    state.timelineEvents.push({
      stepIndex: Number.isFinite(Number(entry.step_index)) ? Number(entry.step_index) : lineIdx,
      type: 'CHECKPOINT',
      checkpointKind: kind,
      createdAt: entry.created_at || entry.createdAt || null
    });
    return;
  }

  if (entry.type === 'PLANNER_RESPONSE') {
    buildAntigravityStepFromEntry(entry, state);
  }
}

/**
 * Parses an Antigravity `transcript.jsonl` string or file path into Burnoff's normalized `steps[]` contract.
 * Streams files without a hidden 8 MiB ceiling unless `options.tailBytes` is explicitly set.
 */
export function parseAntigravityTranscript(filePathOrContent = '', options = {}) {
  const isExistingFile =
    typeof filePathOrContent === 'string' && !filePathOrContent.includes('\n') && fs.existsSync(filePathOrContent);
  const resolvedPath = isExistingFile ? path.resolve(filePathOrContent) : null;

  const covTracker = createParseCoverageTracker({
    client: 'antigravity',
    knownTypes: ANTIGRAVITY_KNOWN_TYPES,
    knownFields: ANTIGRAVITY_KNOWN_FIELDS
  });
  const state = {
    steps: [],
    timelineEvents: [],
    sessionTitle: '',
    lastModel: null,
    toolsUsedSet: new Set(),
    pendingCompaction: false,
    compactionCheckpoints: 0,
    browserCheckpoints: 0
  };

  let truncated = false;
  let truncatedBytes = 0;

  if (resolvedPath) {
    const stat = fs.statSync(resolvedPath);
    const requestedTailBytes = resolveTailBytes(options.tailBytes);
    const tailStart =
      requestedTailBytes > 0 && stat.size > requestedTailBytes ? Math.max(0, stat.size - requestedTailBytes) : 0;
    let lineIdx = 0;
    const streamRes = forEachJsonlLineFromFd(
      resolvedPath,
      tailStart,
      stat.size,
      (line) => {
        processAntigravityLine(line, lineIdx, state, covTracker);
        lineIdx += 1;
      },
      tailStart > 0
    );
    truncated = tailStart > 0;
    truncatedBytes = truncated ? tailStart + streamRes.droppedPartialBytes : 0;
  } else {
    const lines = String(filePathOrContent || '')
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    for (let i = 0; i < lines.length; i += 1) {
      processAntigravityLine(lines[i], i, state, covTracker);
    }
  }

  return {
    schemaRev: 1,
    client: 'antigravity',
    filePath: resolvedPath,
    truncated,
    truncatedBytes,
    sessionId:
      options.sessionId ||
      (resolvedPath ? path.basename(path.dirname(path.dirname(path.dirname(resolvedPath)))) : 'antigravity-session'),
    sessionTitle: state.sessionTitle,
    entrypoint: 'antigravity',
    compactionCheckpoints: state.compactionCheckpoints,
    browserCheckpoints: state.browserCheckpoints,
    toolsUsed: Array.from(state.toolsUsedSet),
    parseCoverage: finalizeParseCoverage(covTracker),
    steps: state.steps,
    timelineEvents: state.timelineEvents
  };
}

function normalizeWorkspaceCompareKey(p = '') {
  const resolved = path
    .resolve(String(p || ''))
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function pathBelongsToWorkspace(candidatePath, targetKey) {
  if (!candidatePath || !targetKey) return false;
  const s = String(candidatePath).trim();
  if (!path.isAbsolute(s) && !/^[A-Za-z]:[\\/]/.test(s)) return false;
  const candKey = normalizeWorkspaceCompareKey(s);
  return candKey === targetKey || candKey.startsWith(`${targetKey}/`);
}

function transcriptMatchesWorkspace(filePath, targetCwd) {
  if (!targetCwd) return true;
  const targetKey = normalizeWorkspaceCompareKey(targetCwd);
  let head;
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(32_768);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      head = buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    noteSuppressed('antigravity-parser:readHeadWorkspace', err);
    return true;
  }

  const observedPaths = [];
  for (const line of head.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean) continue;
    try {
      const row = JSON.parse(clean);
      if (typeof row.workspacePath === 'string' && row.workspacePath.trim()) {
        observedPaths.push(row.workspacePath);
      }
      if (typeof row.cwd === 'string' && row.cwd.trim()) {
        observedPaths.push(row.cwd);
      }
      if (Array.isArray(row.workspacePaths)) {
        for (const wp of row.workspacePaths) {
          if (typeof wp === 'string' && wp.trim()) observedPaths.push(wp);
        }
      }
      const toolCalls = row?.plannerResponse?.toolCalls || row?.toolCalls || [];
      if (Array.isArray(toolCalls)) {
        for (const tc of toolCalls) {
          const args = tc?.args || tc?.arguments || {};
          for (const k of ['Path', 'TargetFile', 'file_path', 'path', 'SearchPath', 'DirectoryPath', 'cwd']) {
            if (typeof args[k] === 'string' && args[k].trim()) {
              observedPaths.push(args[k]);
            }
          }
        }
      }
    } catch (err) {
      noteSuppressed('antigravity-parser:parseHeadLine', err);
    }
  }

  const absObserved = observedPaths.filter((p) => path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p));
  if (absObserved.length === 0) return true;
  return absObserved.some((p) => pathBelongsToWorkspace(p, targetKey));
}

/**
 * Discovers local Google Antigravity `transcript.jsonl` files across CLI, 2.0 App, and IDE brain directories.
 * @param {string | Record<string, any>} [homeDirOrOptions]
 * @param {Record<string, any>} [extraOptions]
 */
export function discoverAntigravityTranscripts(homeDirOrOptions = getHomeDir(), extraOptions = {}) {
  /** @type {Record<string, any>} */
  const opts =
    homeDirOrOptions && typeof homeDirOrOptions === 'object'
      ? homeDirOrOptions
      : { homeDir: homeDirOrOptions, ...extraOptions };
  const homeDir = opts.homeDir || getHomeDir();
  const hasExplicitCwd = Boolean(opts.cwd && opts.allWorkspaces !== true);
  const cwd = opts.cwd || process.cwd();
  const brainDirs = Array.isArray(opts.brainDirs)
    ? opts.brainDirs
    : resolveAntigravityConfigPaths({ homeDir, cwd }).brainDirs;

  const discovered = [];
  const seenFiles = new Set();

  for (const brainDir of brainDirs) {
    if (!brainDir || !fs.existsSync(brainDir)) continue;
    let convDirs;
    try {
      convDirs = fs.readdirSync(brainDir, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch (err) {
      noteSuppressed('antigravity-parser:readdirBrain', err);
      continue;
    }

    for (const convDir of convDirs) {
      const candidates = [
        path.join(brainDir, convDir.name, '.system_generated', 'logs', 'transcript.jsonl'),
        path.join(brainDir, convDir.name, 'transcript.jsonl')
      ];
      for (const filePath of candidates) {
        if (!fs.existsSync(filePath) || seenFiles.has(filePath)) continue;
        seenFiles.add(filePath);
        try {
          const st = fs.statSync(filePath);
          if (!st.isFile() || st.size === 0) continue;
          if (hasExplicitCwd && !transcriptMatchesWorkspace(filePath, cwd)) {
            continue;
          }
          discovered.push({
            filePath,
            sessionId: convDir.name,
            projectSlug: 'antigravity',
            client: 'antigravity',
            mtimeMs: st.mtimeMs
          });
        } catch (err) {
          noteSuppressed('antigravity-parser:statTranscript', err);
        }
      }
    }
  }

  discovered.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  return discovered;
}

export default {
  isAntigravityTranscriptContent,
  isAntigravityTranscriptFile,
  classifyAntigravityCheckpoint,
  parseAntigravityTranscript,
  discoverAntigravityTranscripts
};
