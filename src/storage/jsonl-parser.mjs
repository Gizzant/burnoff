/**
 * @file src/storage/jsonl-parser.mjs
 * Streaming Claude Code JSONL parser & DAG stitcher (`schemaRev: 5`).
 * Supports incremental byte-offset seek, tip UUID + message/request dedupe,
 * 4 KB prefix SHA-256 rewind detection, full bounded-chunk streaming, and opt-in tail seek.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { atomicWriteFileSync } from './atomic-io.mjs';
import { noteSuppressed } from './diagnostics.mjs';
import {
  CLAUDE_KNOWN_FIELDS,
  CLAUDE_KNOWN_TYPES,
  createParseCoverageTracker,
  finalizeParseCoverage,
  isRecognizedClaudeEntry,
  mergeParseCoverage,
  recordParsedEntryCoverage,
  recordUnrecognizedLine
} from './parse-coverage.mjs';
import { getHomeDir, getBurnoffCacheDir, getClaudeProjectsDir, canonicalizePath } from '../config/paths.mjs';
import { computeTotalPromptTokens, extractNormalizedTokenBreakdown } from '../config/loader.mjs';

export const SCHEMA_REV = 5;
export const ATTRIBUTION_SCHEMA_REV = 2;
export const DEFAULT_CLAUDE_TAIL_BYTES = 8 * 1024 * 1024;
const PREFIX_HASH_BYTES = 4096;

/** @param {any} e */
function inferEntryCacheCreateTokens(e) {
  const nestedCreate = e.message?.usage?.cache_creation || e.usage?.cache_creation || e.cache_creation || null;
  const nestedEphemeral =
    nestedCreate && typeof nestedCreate === 'object'
      ? Number(nestedCreate.ephemeral_5m_input_tokens || 0) + Number(nestedCreate.ephemeral_1h_input_tokens || 0)
      : 0;
  const flatCreate = Number(
    firstDefinedVal([
      e.cache_creation_input_tokens,
      e.message?.usage?.cache_creation_input_tokens,
      e.usage?.cache_creation_input_tokens,
      0
    ])
  );
  return flatCreate || nestedEphemeral;
}

/** @param {any[]} entries */
/** @param {any} e @param {number} i @param {any} acc */
function recordDagGraphMetadata(e, i, acc) {
  if (e.entrypoint && !acc.sessionEntrypoint) acc.sessionEntrypoint = String(e.entrypoint);
  if (e.type === 'tools-used' && Array.isArray(e.tools)) acc.toolsUsed = [...e.tools];
  if (e.type === 'summary' || e.isCompactSummary || (e.type === 'system' && e.subtype === 'compact_boundary')) {
    acc.compactRawIndices.push(i);
  }
  if (e.leafUuid) acc.explicitLeafUuid = e.leafUuid;
  if (e.type === 'file-history-snapshot' || e.snapshot) {
    acc.restorePoints.push({
      uuid: e.uuid || `restore-${i}`,
      stepIndex: i,
      timestamp: e.timestamp || e.createdAt || null,
      files: Object.keys(e.snapshot?.trackedFileBackups || e.files || {})
    });
  }
}

/** @param {any} e @param {number} i @param {any} acc */
function recordDagGraphEntry(e, i, acc) {
  recordDagGraphMetadata(e, i, acc);
  if (acc.inferredSystemPromptTokens === 0) {
    const cacheCreate = inferEntryCacheCreateTokens(e);
    if (cacheCreate > 0) acc.inferredSystemPromptTokens = cacheCreate;
  }

  const uuid = e.uuid || e.id || `step-${i}`;
  const parentUuid = e.parentUuid !== undefined ? e.parentUuid : acc.lastEntryUuid || null;
  acc.lastEntryUuid = uuid;
  acc.nodeMap.set(uuid, { ...e, uuid, parentUuid, rawIndex: i });
  const pKey = parentUuid || '__ROOT__';
  if (!acc.childrenMap.has(pKey)) acc.childrenMap.set(pKey, []);
  acc.childrenMap.get(pKey).push(uuid);
}

function createDagStreamAccumulator() {
  return {
    covTracker: createParseCoverageTracker({
      client: 'claude-code',
      knownTypes: CLAUDE_KNOWN_TYPES,
      knownFields: CLAUDE_KNOWN_FIELDS
    }),
    graph: {
      nodeMap: new Map(),
      childrenMap: new Map(),
      restorePoints: /** @type {any[]} */ ([]),
      explicitLeafUuid: null,
      lastEntryUuid: /** @type {string | null} */ (null),
      inferredSystemPromptTokens: 0,
      sessionEntrypoint: /** @type {string | null} */ (null),
      toolsUsed: /** @type {any[]} */ ([]),
      compactRawIndices: /** @type {number[]} */ ([])
    },
    rawEntryCount: 0
  };
}

/** @param {string} startUuid @param {Map<string, any>} nodeMap @param {Map<string, string[]>} childrenMap */
function countAbandonedSubtree(startUuid, nodeMap, childrenMap) {
  let count = 0;
  let tokens = 0;
  let tip = startUuid;
  const subVisited = new Set();
  const stack = [startUuid];
  while (stack.length > 0) {
    const u = stack.pop();
    if (!u || subVisited.has(u)) continue;
    subVisited.add(u);
    const n = nodeMap.get(u);
    if (!n) continue;
    count++;
    tip = u;
    tokens += Number(
      n.output_tokens ?? n.message?.usage?.output_tokens ?? Math.ceil(String(n.content || '').length / 4)
    );
    for (const ch of childrenMap.get(u) || []) {
      if (!subVisited.has(ch)) stack.push(ch);
    }
  }
  return { count, tokens, tip };
}

/** @param {any[]} activeChain @param {Set<string>} activeUuidSet @param {Map<string, any>} nodeMap @param {Map<string, string[]>} childrenMap */
function collectRewindBranches(activeChain, activeUuidSet, nodeMap, childrenMap) {
  const rewindBranches = [];
  for (const activeNode of activeChain) {
    const siblings = childrenMap.get(activeNode.uuid) || [];
    for (const childUuid of siblings) {
      if (activeUuidSet.has(childUuid)) continue;
      const sub = countAbandonedSubtree(childUuid, nodeMap, childrenMap);
      rewindBranches.push({
        forkParentUuid: activeNode.uuid,
        forkUuid: activeNode.uuid,
        abandonedTipUuid: sub.tip,
        droppedStepCount: sub.count,
        abandonedStepCount: sub.count,
        droppedTokens: sub.tokens,
        abandonedTokens: sub.tokens
      });
    }
  }
  return rewindBranches;
}

/** @param {any} prevContent @param {any} nextContent */
function mergeMessageContentBlocks(prevContent, nextContent) {
  if (nextContent === undefined || nextContent === null) return prevContent;
  if (prevContent === undefined || prevContent === null) return nextContent;
  if (typeof prevContent === 'string' && typeof nextContent === 'string') {
    if (nextContent.startsWith(prevContent) || prevContent === nextContent) return nextContent;
    return `${prevContent}\n${nextContent}`;
  }
  /** @param {any} val */
  const toBlocks = (val) => (Array.isArray(val) ? val : [{ type: 'text', text: String(val) }]);
  const merged = [...toBlocks(prevContent)];
  for (const blk of toBlocks(nextContent)) {
    if (!blk || typeof blk !== 'object') continue;
    if (blk.id) {
      const existingIdx = merged.findIndex((b) => b && b.id === blk.id);
      if (existingIdx >= 0) {
        merged[existingIdx] = blk;
        continue;
      }
    }
    if (blk.type === 'text' && typeof blk.text === 'string') {
      const prevTextIdx = merged.findIndex(
        (b) =>
          b && b.type === 'text' && typeof b.text === 'string' && (b.text === blk.text || blk.text.startsWith(b.text))
      );
      if (prevTextIdx >= 0) {
        merged[prevTextIdx] = blk;
        continue;
      }
    }
    if (blk.type === 'thinking' && typeof blk.thinking === 'string') {
      const prevThinkIdx = merged.findIndex(
        (b) =>
          b &&
          b.type === 'thinking' &&
          typeof b.thinking === 'string' &&
          (b.thinking === blk.thinking || blk.thinking.startsWith(b.thinking))
      );
      if (prevThinkIdx >= 0) {
        merged[prevThinkIdx] = blk;
        continue;
      }
    }
    merged.push(blk);
  }
  return merged;
}

/** @param {any} prev @param {any} node @param {any} msg */
function mergeStreamingAssistantNode(prev, node, msg) {
  const prevMsg = prev?.message && typeof prev.message === 'object' ? prev.message : {};
  const nextMsg = msg || {};
  const mergedContent = mergeMessageContentBlocks(prevMsg.content ?? prev.content, nextMsg.content ?? node.content);
  const prevTs = firstDefinedVal([prev.firstChunkAt, prev.timestamp, prev.created_at, prev.createdAt]);
  const nextTs = firstDefinedVal([node.timestamp, node.created_at, node.createdAt, prev.lastChunkAt, prevTs]);
  const prevTools = Array.isArray(prev.tool_calls) ? prev.tool_calls : [];
  const nextTools = Array.isArray(node.tool_calls) ? node.tool_calls : [];
  return {
    ...prev,
    ...node,
    uuid: node.uuid || prev.uuid,
    parentUuid: prev.parentUuid,
    firstChunkAt: prevTs,
    lastChunkAt: nextTs,
    content: msg ? prev.content : mergedContent,
    tool_calls: [...prevTools, ...nextTools],
    message:
      msg || prev.message
        ? { ...prevMsg, ...nextMsg, content: mergedContent, usage: nextMsg.usage || prevMsg.usage }
        : undefined,
    usage: node.usage || nextMsg.usage || prev.usage
  };
}

/** @param {any} node @param {any} [msg] */
function extractMessageRequestKeys(node, msg = null) {
  const m = msg ?? (node?.message && typeof node.message === 'object' ? node.message : null);
  const role = String(m?.role || node?.role || node?.type || '').toLowerCase();
  const isAssistant = role === 'assistant' || node?.type === 'assistant';
  const keys = [];
  if (isAssistant) {
    const msgId = firstNonEmptyStrOrNull([m?.id, node?.message_id, node?.messageId]);
    if (msgId) keys.push(`m:${msgId}`);
  }
  const reqId = firstNonEmptyStrOrNull([node?.requestId, node?.request_id, m?.requestId, m?.request_id]);
  if (reqId) keys.push(`r:${reqId}`);
  return keys;
}

/** @param {any[]} activeChain */
function consolidateStreamingAssistantChunks(activeChain) {
  /** @type {any[]} */
  const consolidated = [];
  const keyIndexMap = new Map();
  for (const node of activeChain) {
    const msg = node?.message && typeof node.message === 'object' ? node.message : null;
    const role = String(msg?.role || node?.role || node?.type || '').toLowerCase();
    const isAssistant = role === 'assistant' || node?.type === 'assistant';
    const keys = isAssistant ? extractMessageRequestKeys(node, msg) : [];
    const existingKey = keys.find((k) => keyIndexMap.has(k));

    if (existingKey) {
      const idx = keyIndexMap.get(existingKey);
      consolidated[idx] = mergeStreamingAssistantNode(consolidated[idx], node, msg);
      for (const k of keys) keyIndexMap.set(k, idx);
    } else {
      const idx = consolidated.length;
      for (const k of keys) keyIndexMap.set(k, idx);
      consolidated.push(node);
    }
  }
  return consolidated;
}

/** @param {any} item @param {any} covTracker */
function parseJsonlItemForCov(item, covTracker) {
  let obj = item;
  if (typeof item === 'string') {
    try {
      obj = JSON.parse(item);
    } catch (err) {
      noteSuppressed('jsonl-parser:stitchDagLine', err);
      recordUnrecognizedLine(covTracker, 'invalid_json');
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    recordUnrecognizedLine(covTracker, 'non_object');
    return null;
  }
  recordParsedEntryCoverage(covTracker, obj, { recognized: isRecognizedClaudeEntry(obj) });
  return obj;
}

/** @param {any} acc @param {any} item */
function ingestDagStreamItem(acc, item) {
  const obj = parseJsonlItemForCov(item, acc.covTracker);
  if (!obj) return null;
  recordDagGraphEntry(obj, acc.rawEntryCount, acc.graph);
  acc.rawEntryCount += 1;
  return obj;
}

/** @param {any} acc */
function finalizeDagStreamWithMeta(acc) {
  const { nodeMap, childrenMap, explicitLeafUuid, lastEntryUuid } = acc.graph;
  const activeTipUuid = explicitLeafUuid && nodeMap.has(explicitLeafUuid) ? explicitLeafUuid : lastEntryUuid;
  const activeUuidSet = new Set();
  const activeChain = [];
  let curr = activeTipUuid;
  const visited = new Set();
  while (curr && nodeMap.has(curr) && !visited.has(curr)) {
    visited.add(curr);
    activeUuidSet.add(curr);
    activeChain.push(nodeMap.get(curr));
    curr = nodeMap.get(curr).parentUuid;
  }
  activeChain.reverse();

  const rewindBranches = collectRewindBranches(activeChain, activeUuidSet, nodeMap, childrenMap);
  const consolidatedActiveChain = consolidateStreamingAssistantChunks(activeChain);
  const seenMessageKeys = new Set();
  for (const node of nodeMap.values()) {
    for (const k of extractMessageRequestKeys(node)) seenMessageKeys.add(k);
  }

  return {
    dag: {
      leafUuid: activeTipUuid || null,
      activeBranchSteps: consolidatedActiveChain.map((n, idx) => ({ ...n, stepIndex: idx })),
      rewindBranches,
      restorePoints: acc.graph.restorePoints,
      inferredSystemPromptTokens: acc.graph.inferredSystemPromptTokens,
      sessionEntrypoint: acc.graph.sessionEntrypoint,
      toolsUsed: acc.graph.toolsUsed,
      compactRawIndices: acc.graph.compactRawIndices,
      parseCoverage: finalizeParseCoverage(acc.covTracker)
    },
    meta: {
      rawEntryCount: acc.rawEntryCount,
      lastEntryUuid,
      hasExplicitLeafUuid: Boolean(explicitLeafUuid),
      seenUuids: Array.from(nodeMap.keys()),
      seenMessageKeys: Array.from(seenMessageKeys)
    }
  };
}

/**
 * Stitches a Claude Code JSONL transcript into an active linear branch (`activeBranchSteps`)
 * while identifying abandoned `/rewind` branches and consolidating streaming chunks sharing `message.id`/`requestId`.
 * @param {string | any[]} [jsonlLinesOrContent]
 */
export function stitchClaudeCodeDag(jsonlLinesOrContent = []) {
  const acc = createDagStreamAccumulator();
  if (typeof jsonlLinesOrContent === 'string') {
    for (const line of jsonlLinesOrContent.split(/\r?\n/)) {
      if (line.trim().length > 0) ingestDagStreamItem(acc, line);
    }
  } else if (Array.isArray(jsonlLinesOrContent)) {
    for (const item of jsonlLinesOrContent) ingestDagStreamItem(acc, item);
  }
  return finalizeDagStreamWithMeta(acc).dag;
}

function peekSessionWorkspacePath(fullPath) {
  let fd = null;
  try {
    fd = fs.openSync(fullPath, 'r');
    const buf = Buffer.allocUnsafe(4096);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return '';
    const head = buf.toString('utf8', 0, bytesRead);
    for (const line of head.split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (!line.includes('"cwd"') && !line.includes('"workspacePath"')) continue;
      try {
        const parsed = JSON.parse(line);
        const ws = parsed?.cwd || parsed?.workspacePath || '';
        if (typeof ws === 'string' && ws.trim()) return ws.trim();
      } catch (err) {
        noteSuppressed('jsonl-parser:peekHeadLine', err);
      }
    }
  } catch (err) {
    noteSuppressed('jsonl-parser:peekHeadRead', err);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        noteSuppressed('jsonl-parser:peekHeadClose', closeErr);
      }
    }
  }
  return '';
}

function normalizeProjectSlugForMatch(slug = '') {
  return String(slug || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function doesSessionMatchCwd(fullPath, projectSlug, targetCanon, expectedSlug) {
  const headerCwd = peekSessionWorkspacePath(fullPath);
  if (headerCwd) {
    const canonHeader = canonicalizePath(path.resolve(headerCwd));
    return canonHeader === targetCanon || canonHeader.startsWith(`${targetCanon}/`);
  }
  if (!projectSlug) return false;
  return normalizeProjectSlugForMatch(projectSlug) === expectedSlug;
}

/**
 * Discovers Claude Code `.jsonl` session transcripts under `~/.claude/projects/<project>/<sid>.jsonl`.
 * @param {string | Record<string, any>} [homeDirOrOptions]
 * @param {Record<string, any>} [extraOptions]
 */
export function discoverClaudeCodeSessions(homeDirOrOptions = getHomeDir(), extraOptions = {}) {
  /** @type {Record<string, any>} */
  const options =
    homeDirOrOptions && typeof homeDirOrOptions === 'object'
      ? homeDirOrOptions
      : { homeDir: homeDirOrOptions, ...extraOptions };
  const resolvedHomeDir =
    typeof options.homeDir === 'string' && options.homeDir.trim() ? options.homeDir.trim() : getHomeDir();
  const projectsDir = getClaudeProjectsDir(resolvedHomeDir);
  if (!projectsDir || !fs.existsSync(projectsDir)) return [];
  const hasCwdFilter = Boolean(
    options?.cwd && options?.allWorkspaces !== true && typeof options.cwd === 'string' && options.cwd.trim()
  );
  const targetCanon = hasCwdFilter ? canonicalizePath(path.resolve(options.cwd.trim())) : '';
  const expectedSlug = hasCwdFilter ? normalizeProjectSlugForMatch(targetCanon) : '';
  const sessions = [];

  const inspectJsonlFile = (fullPath, projectSlug = '') => {
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile() || stat.size === 0) return;
      const base = path.basename(fullPath);
      if (!base.endsWith('.jsonl') || base.startsWith('.')) return;
      if (hasCwdFilter && !doesSessionMatchCwd(fullPath, projectSlug, targetCanon, expectedSlug)) {
        return;
      }
      const sessionId = base.replace(/\.jsonl$/i, '');
      sessions.push({
        storeName: 'claude-code',
        surface: 'claude-code',
        surfaceTag: '[Claude]',
        sessionDir: fullPath,
        filePath: fullPath,
        sessionId,
        projectSlug,
        mtimeMs: stat.mtimeMs
      });
    } catch (err) {
      noteSuppressed('jsonl-parser:statSessionFile', err);
    }
  };

  try {
    const entries = fs.readdirSync(projectsDir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(projectsDir, entry.name);
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        inspectJsonlFile(full, '');
      } else if (entry.isDirectory()) {
        try {
          const children = fs.readdirSync(full);
          for (const child of children) {
            if (child.endsWith('.jsonl')) {
              inspectJsonlFile(path.join(full, child), entry.name);
            }
          }
        } catch (err) {
          noteSuppressed('jsonl-parser:readdirProjectSubdir', err);
        }
      }
    }
  } catch (err) {
    noteSuppressed('jsonl-parser:readdirProjectsDir', err);
  }

  return sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** @param {any} rawMsgContent @param {{ pendingAppendedPositions: number, lastAppendedBlockType: string | null }} state */
function accumulateContentPositions(rawMsgContent, state) {
  if (typeof rawMsgContent === 'string') {
    if (rawMsgContent.trim()) {
      state.pendingAppendedPositions += 1;
      state.lastAppendedBlockType = 'text';
    }
    return;
  }
  if (!Array.isArray(rawMsgContent)) return;
  for (const block of rawMsgContent) {
    if (!block || typeof block !== 'object') continue;
    const bType = String(block.type || 'text').toLowerCase();
    if ((bType === 'tool_use' || bType === 'tool_result') && state.lastAppendedBlockType === bType) continue;
    state.pendingAppendedPositions += 1;
    state.lastAppendedBlockType = bType;
  }
}

/** @param {any} block @param {string[]} textParts @param {any[]} toolCalls @param {any[]} toolResults */
function appendBlockContentAndTools(block, textParts, toolCalls, toolResults) {
  if (!block || typeof block !== 'object') return 0;
  if (block.type === 'text' && block.text) {
    const textStr = String(block.text);
    textParts.push(textStr);
    return textStr.length;
  }
  if (block.type === 'tool_use') {
    const toolArgs = block.input || block.args || {};
    let serializedInputLen = 2;
    try {
      serializedInputLen = JSON.stringify(toolArgs).length;
    } catch (err) {
      noteSuppressed('jsonl-parser:serializeToolInput', err);
    }
    toolCalls.push({
      ...(block.id ? { id: String(block.id) } : {}),
      name: block.name || 'tool_use',
      args: toolArgs
    });
    return String(block.name || '').length + serializedInputLen;
  }
  if (block.type === 'tool_result') {
    const resContent =
      typeof block.content === 'string'
        ? block.content
        : Array.isArray(block.content)
          ? block.content.map((c) => c?.text || '').join('\n')
          : JSON.stringify(block.content || '');
    toolResults.push({
      toolUseId: block.tool_use_id ? String(block.tool_use_id) : null,
      isError: Boolean(block.is_error),
      content: resContent || ''
    });
    if (resContent) textParts.push(resContent);
  }
  return 0;
}

/** @param {any} node @param {any} msg */
function extractNodeContentAndToolCalls(node, msg) {
  const rawCalls = node.tool_calls || node.toolCalls;
  const toolCalls = Array.isArray(rawCalls)
    ? rawCalls.map((tc) =>
        tc && typeof tc === 'object'
          ? {
              ...(tc.id ? { id: String(tc.id) } : {}),
              name: tc.name || 'tool_use',
              args: tc.args || tc.arguments || tc.input || {}
            }
          : tc
      )
    : [];
  const toolResults = [];
  const textParts = [];
  let hasThinkingBlock = Boolean(node.thinking);
  let visibleOutputChars = 0;
  const rawMsgContent = msg?.content ?? node.content;

  if (typeof rawMsgContent === 'string') {
    textParts.push(rawMsgContent);
    visibleOutputChars += rawMsgContent.length;
    return {
      toolCalls,
      toolResults,
      content: rawMsgContent.trim(),
      hasThinkingBlock,
      visibleOutputChars,
      rawMsgContent
    };
  }
  if (!Array.isArray(rawMsgContent)) {
    return { toolCalls, toolResults, content: '', hasThinkingBlock, visibleOutputChars, rawMsgContent };
  }
  for (const block of rawMsgContent) {
    if (block && (block.type === 'thinking' || block.type === 'redacted_thinking')) {
      hasThinkingBlock = true;
    } else {
      visibleOutputChars += appendBlockContentAndTools(block, textParts, toolCalls, toolResults);
    }
  }
  if (node.toolUseResult && typeof node.toolUseResult === 'object') {
    const fallbackErr = Boolean(node.toolUseResult.is_error || node.toolUseResult.isError);
    if (fallbackErr && toolResults.length > 0 && !toolResults[toolResults.length - 1].isError) {
      toolResults[toolResults.length - 1].isError = true;
    }
  }
  return {
    toolCalls,
    toolResults,
    content: textParts.join('\n').trim(),
    hasThinkingBlock,
    visibleOutputChars,
    rawMsgContent
  };
}

/** @param {any[]} values */
function firstDefinedVal(values) {
  for (const v of values) {
    if (v !== undefined && v !== null) return v;
  }
  return null;
}

/** @param {any[]} values */
function firstNonEmptyStrOrNull(values) {
  for (const v of values) {
    if (v === undefined || v === null) continue;
    const s = String(v).trim();
    if (s) return s;
  }
  return null;
}

/** @param {any} val */
function nonNegNum(val) {
  return Math.max(0, Number(val || 0) || 0);
}

/** @param {any} node @param {any} usage */
function extractNodeTokenCounts(node, usage) {
  const merged = {
    ...(usage && typeof usage === 'object' ? usage : {}),
    ...(node && typeof node === 'object' ? node : {})
  };
  if (usage && typeof usage === 'object') {
    for (const k of [
      'input_tokens',
      'output_tokens',
      'cache_read_input_tokens',
      'cache_creation_input_tokens',
      'cache_creation_ephemeral_5m_input_tokens',
      'cache_creation_ephemeral_1h_input_tokens',
      'cache_creation',
      'promptTokenCount',
      'prompt_token_count',
      'prompt_tokens',
      'cachedContentTokenCount',
      'cached_content_token_count',
      'prompt_tokens_details',
      'input_tokens_details',
      'promptTokenAccounting',
      'cached_tokens',
      'cached'
    ]) {
      if (merged[k] === undefined && usage[k] !== undefined) merged[k] = usage[k];
    }
  }
  const breakdown = extractNormalizedTokenBreakdown(merged);
  const nestedCacheCreation =
    [usage.cache_creation, node.cache_creation].find((v) => v && typeof v === 'object') || null;
  const cacheCreationEphemeral5mInputTokens =
    breakdown.write5mTokens || nonNegNum(nestedCacheCreation?.ephemeral_5m_input_tokens);
  const cacheCreationEphemeral1hInputTokens =
    breakdown.write1hTokens || nonNegNum(nestedCacheCreation?.ephemeral_1h_input_tokens);
  const inputTokens = breakdown.uncachedInputTokens;
  const outputTokens = breakdown.outputTokens;
  const cacheReadTokens = breakdown.cacheReadTokens;
  const cacheCreationTokens = breakdown.totalCacheWriteTokens;
  const totalPromptTokens = computeTotalPromptTokens(merged);

  return {
    cacheCreationEphemeral5mInputTokens,
    cacheCreationEphemeral1hInputTokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    totalPromptTokens
  };
}

/** @param {any} node @param {any} usage @param {string} role @param {boolean} hasThinkingBlock @param {number} visibleOutputChars @param {number} outputTokens */
function computeNodeThinkingTokens(node, usage, role, hasThinkingBlock, visibleOutputChars, outputTokens) {
  const explicitRaw = firstDefinedVal([
    node.thinking_tokens,
    node.thinkingTokens,
    node.thoughtsTokenCount,
    node.thoughts_token_count,
    usage.thinking_tokens,
    usage.thinkingTokens,
    usage.thoughtsTokenCount,
    usage.thoughts_token_count,
    node.usageMetadata?.thoughtsTokenCount,
    node.usageMetadata?.thoughts_token_count,
    usage.usageMetadata?.thoughtsTokenCount,
    usage.usageMetadata?.thoughts_token_count,
    usage.output_tokens_details?.thinking_tokens,
    usage.output_tokens_details?.reasoning_tokens,
    usage.completion_tokens_details?.reasoning_tokens,
    usage.reasoning_tokens,
    usage.reasoningTokens
  ]);
  if (explicitRaw !== null) {
    return {
      thinkingTokens: nonNegNum(explicitRaw),
      thinkingTokensEstimated: false,
      thinkingTokensSource: 'reported'
    };
  }
  const isAssistantTurn = role === 'assistant' || node.type === 'assistant';
  if (!hasThinkingBlock || !isAssistantTurn || outputTokens <= 0) {
    return { thinkingTokens: 0, thinkingTokensEstimated: false, thinkingTokensSource: 'none' };
  }
  const thinkingTokens = Math.max(0, outputTokens - Math.ceil(visibleOutputChars / 4));
  return {
    thinkingTokens,
    thinkingTokensEstimated: thinkingTokens > 0,
    thinkingTokensSource: thinkingTokens > 0 ? 'output_minus_visible_upper_bound' : 'none'
  };
}

/** @param {any} node @param {any} msg @param {any} usage */
function extractNodeUsageFlags(node, msg, usage) {
  const rawFallbackCredit = firstDefinedVal([
    usage.fallback_credit,
    usage.fallbackCredit,
    node.fallback_credit,
    node.fallbackCredit
  ]);
  const hasCacheUsageFields =
    [
      usage.cache_read_input_tokens,
      usage.cache_creation_input_tokens,
      usage.cache_creation,
      node.cache_read_input_tokens,
      node.cache_creation_input_tokens,
      node.cacheReadInputTokens,
      node.cacheCreationInputTokens
    ].find((v) => v !== undefined) !== undefined;
  return {
    speed: firstNonEmptyStrOrNull([usage.speed, node.speed, msg?.speed])?.toLowerCase() || null,
    serviceTier:
      firstNonEmptyStrOrNull([
        usage.service_tier,
        usage.serviceTier,
        node.service_tier,
        node.serviceTier
      ])?.toLowerCase() || null,
    fallbackCredit: typeof rawFallbackCredit === 'boolean' ? rawFallbackCredit : null,
    hasCacheUsageFields
  };
}

/** @param {any} node @param {any} msg @param {string} role @param {boolean} hasThinkingBlock @param {number} visibleOutputChars */
function extractNodeUsageAndThinking(node, msg, role, hasThinkingBlock, visibleOutputChars) {
  const usage = msg?.usage || node.usage || node.token_usage || {};
  const counts = extractNodeTokenCounts(node, usage);
  const thinking = computeNodeThinkingTokens(
    node,
    usage,
    role,
    hasThinkingBlock,
    visibleOutputChars,
    counts.outputTokens
  );
  const flags = extractNodeUsageFlags(node, msg, usage);
  return {
    ...counts,
    ...thinking,
    hasUsage:
      counts.inputTokens > 0 || counts.cacheReadTokens > 0 || counts.cacheCreationTokens > 0 || counts.outputTokens > 0,
    cacheTtlTier: counts.cacheCreationEphemeral1hInputTokens > 0 ? '1h' : '5m',
    ...flags
  };
}

/** @param {any} startStr @param {any} endStr @param {boolean} allowZero */
function computeTimestampDeltaMs(startStr, endStr, allowZero) {
  if (!startStr || !endStr) return null;
  const startMs = Date.parse(startStr);
  const endMs = Date.parse(endStr);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  const valid = allowZero ? endMs >= startMs : endMs > startMs;
  return valid ? Number((endMs - startMs).toFixed(2)) : null;
}

/** @param {any} node @param {any} msg */
function extractNodeTimingAndMeta(node, msg) {
  const createdAt = firstDefinedVal([node.firstChunkAt, node.timestamp, node.created_at, node.createdAt]);
  const finishedAt = firstDefinedVal([node.finished_at, node.finishedAt, node.completedAt, node.lastChunkAt]);
  const firstTokenAt = firstDefinedVal([node.first_token_at, node.firstTokenAt]);
  const rawDur = Number(node.durationMs ?? node.duration_ms ?? node.latencyMs);
  const durationMs =
    Number.isFinite(rawDur) && rawDur > 0
      ? Number(rawDur.toFixed(2))
      : computeTimestampDeltaMs(createdAt, finishedAt, false);
  const rawTtft = Number(node.ttftMs ?? node.ttft_ms ?? node.firstTokenLatencyMs);
  const ttftMs =
    Number.isFinite(rawTtft) && rawTtft > 0
      ? Number(rawTtft.toFixed(2))
      : computeTimestampDeltaMs(createdAt, firstTokenAt, true);
  const rawPromptCacheRequested = node.promptCacheRequested ?? msg?.promptCacheRequested;
  return {
    createdAt,
    finishedAt,
    firstTokenAt,
    durationMs,
    ttftMs,
    stopReason: firstNonEmptyStrOrNull([msg?.stop_reason, node.stop_reason, node.stopReason])?.toLowerCase() || null,
    requestedModel: firstNonEmptyStrOrNull([
      node.requestedModel,
      node.requested_model,
      msg?.requestedModel,
      msg?.requested_model
    ]),
    promptCacheRequested: typeof rawPromptCacheRequested === 'boolean' ? rawPromptCacheRequested : null
  };
}

/** @param {any} node @param {string} role */
function isNodeResumeBoundary(node, role) {
  if (node.isResume || node.hadResumeBefore || node.resumedFromSession) return true;
  if (node.type === 'system' && /^(?:resume|session_resume|session_start_resume)$/i.test(String(node.subtype || ''))) {
    return true;
  }
  const hookEv = String(node.hook_event_name || node.hookEventName || '');
  const src = String(node.source || '')
    .trim()
    .toLowerCase();
  return /^SessionStart$/i.test(hookEv) && src === 'resume' && role !== 'assistant';
}

/** @param {any} last @param {any} prev @param {number} userTurnCount @param {string | null} latestModel @param {any[]} recentTurns */
function assembleGenMetadata(last, prev, userTurnCount, latestModel, recentTurns) {
  if (!last) return null;
  let prefixBustDetected = false;
  /** @type {number | null} */
  let prefixBustDeltaSec = null;
  if (prev && last.cacheReadTokens === 0 && last.inputTokens > 0 && prev.cacheReadTokens > 0) {
    const currMs = last.createdAt ? Date.parse(last.createdAt) : NaN;
    const prevMs = prev.createdAt ? Date.parse(prev.createdAt) : NaN;
    if (Number.isFinite(currMs) && Number.isFinite(prevMs) && currMs >= prevMs) {
      const deltaSec = (currMs - prevMs) / 1000;
      if (deltaSec < 300) {
        prefixBustDetected = true;
        prefixBustDeltaSec = Math.round(deltaSec);
      }
    }
  }
  return {
    inputTokens: last.inputTokens,
    cacheReadTokens: last.cacheReadTokens,
    outputTokens: last.outputTokens,
    totalContextTokens: last.inputTokens + last.cacheReadTokens,
    turnCount: userTurnCount,
    model: last.model || latestModel || 'claude-sonnet-5-5',
    createdAt: last.createdAt || new Date().toISOString(),
    prefixBustDetected,
    prefixBustDeltaSec,
    recentTurns,
    prefixBustCause: null
  };
}

/** @param {any[]} usageTurns @param {any[]} steps @param {string | null} latestModel */
function buildGenMetadataFromUsageTurns(usageTurns, steps, latestModel) {
  if (usageTurns.length === 0) return null;
  const last = usageTurns[usageTurns.length - 1];
  const prev = usageTurns.length > 1 ? usageTurns[usageTurns.length - 2] : null;
  const userTurnCount = steps.filter((s) => s.type === 'USER_INPUT').length || usageTurns.length;
  return assembleGenMetadata(last, prev, userTurnCount, latestModel, usageTurns.slice(-10));
}

/** @param {any} node @param {string} role @param {string} content @param {boolean} isUser @param {boolean} isCompactionMarker @param {any} state */
function updateStepStateAndFlags(node, role, content, isUser, isCompactionMarker, state) {
  if (node.entrypoint) state.latestEntrypoint = String(node.entrypoint);
  if (node.type === 'api-request-shape' && node.shapeHash) state.latestShapeHash = String(node.shapeHash);
  if (node.type === 'tools-used' && Array.isArray(node.tools)) state.latestToolsUsed = [...node.tools];
  if (node.cwd && !state.workspacePath) state.workspacePath = String(node.cwd);
  if (isCompactionMarker) {
    state.pendingCompaction = true;
    state.pendingAppendedPositions = 0;
    state.lastAppendedBlockType = null;
  }
  if (isNodeResumeBoundary(node, role)) state.pendingResume = true;
  if (isUser && content && !state.sessionTitle) state.sessionTitle = content.split(/\r?\n/)[0].slice(0, 64);
}

/** @param {any} node @param {any} rawMsgContent @param {boolean} hasUsage @param {any} state */
function trackMainThreadAppendedPositions(node, rawMsgContent, hasUsage, state) {
  if (node.isSidechain) return 0;
  if (hasUsage) {
    const delta = state.seenFirstMainThreadCall ? state.pendingAppendedPositions : 0;
    state.pendingAppendedPositions = 0;
    state.lastAppendedBlockType = null;
    state.seenFirstMainThreadCall = true;
    accumulateContentPositions(rawMsgContent, state);
    return delta;
  }
  if (state.seenFirstMainThreadCall) accumulateContentPositions(rawMsgContent, state);
  return 0;
}

/** @param {any} node @param {any} msg @param {any} state @param {any} uInfo @param {any} tInfo @param {any[]} steps @param {any[]} usageTurns @param {any} flags */
function appendParsedStepAndUsageTurn(node, msg, state, uInfo, tInfo, steps, usageTurns, flags) {
  const { isUser, isSummary, isCompactionMarker, hadCompactionBefore, hadResumeBefore, appendedPositions, model } =
    flags;
  const commonMeta = {
    model: model || state.latestModel || null,
    createdAt: tInfo.createdAt,
    hadCompactionBefore,
    hadResumeBefore,
    isCompactSummary: Boolean(node.isCompactSummary),
    isCompactionBoundary: isCompactionMarker,
    isSidechain: Boolean(node.isSidechain),
    shapeHash: state.latestShapeHash || null,
    entrypoint: node.entrypoint ? String(node.entrypoint) : state.latestEntrypoint,
    cacheTtlTier: uInfo.cacheTtlTier,
    appendedPositionsSincePrevCall: appendedPositions,
    speed: uInfo.speed,
    serviceTier: uInfo.serviceTier,
    stopReason: tInfo.stopReason,
    requestedModel: tInfo.requestedModel,
    promptCacheRequested: tInfo.promptCacheRequested,
    fallbackCredit: uInfo.fallbackCredit,
    hasCacheUsageFields: uInfo.hasCacheUsageFields
  };
  if (uInfo.hasUsage) {
    usageTurns.push({
      stepIndex: steps.length,
      freshInputTokens: uInfo.inputTokens,
      inputTokens: uInfo.inputTokens + uInfo.cacheCreationTokens,
      cacheReadTokens: uInfo.cacheReadTokens,
      cacheCreationTokens: uInfo.cacheCreationTokens,
      cacheCreationEphemeral5mInputTokens: uInfo.cacheCreationEphemeral5mInputTokens,
      cacheCreationEphemeral1hInputTokens: uInfo.cacheCreationEphemeral1hInputTokens,
      totalPromptTokens: uInfo.totalPromptTokens,
      outputTokens: uInfo.outputTokens,
      ...commonMeta
    });
  }
  steps.push({
    stepIndex: steps.length,
    agentId: node.agentId || node.agent_id || 'parent',
    cwd: node.cwd || null,
    messageId: msg?.id || node.message_id || node.messageId || null,
    source: isUser ? 'USER_EXPLICIT' : isSummary ? 'SYSTEM' : 'MODEL',
    type: isSummary ? 'CHECKPOINT' : isUser ? 'USER_INPUT' : 'PLANNER_RESPONSE',
    rawType: node.type || null,
    systemSubtype: node.type === 'system' ? node.subtype || null : null,
    status: 'DONE',
    finishedAt: tInfo.finishedAt,
    firstTokenAt: tInfo.firstTokenAt,
    durationMs: tInfo.durationMs,
    ttftMs: tInfo.ttftMs,
    gitBranch: node.gitBranch || node.branch || null,
    toolCalls: flags.toolCalls,
    toolResults: Array.isArray(flags.toolResults) ? flags.toolResults : [],
    isUserPrompt: Boolean(isUser && (!flags.toolResults || flags.toolResults.length === 0) && flags.content),
    content: flags.content,
    freshInputTokens: uInfo.inputTokens,
    inputTokens: uInfo.inputTokens,
    outputTokens: uInfo.outputTokens,
    cacheReadTokens: uInfo.cacheReadTokens,
    cacheCreationTokens: uInfo.cacheCreationTokens,
    cacheCreationEphemeral5mInputTokens: uInfo.cacheCreationEphemeral5mInputTokens,
    cacheCreationEphemeral1hInputTokens: uInfo.cacheCreationEphemeral1hInputTokens,
    totalPromptTokens: uInfo.totalPromptTokens,
    totalPromptEnvelopeTokens: uInfo.totalPromptTokens,
    thinkingTokens: uInfo.thinkingTokens,
    thinkingTokensEstimated: uInfo.thinkingTokensEstimated,
    thinkingTokensSource: uInfo.thinkingTokensSource,
    outputIncludesThinking: true,
    untruncatedLength: flags.content.length,
    isTruncated: false,
    compactMetadata: node.compactMetadata || null,
    toolsUsed: node.type === 'tools-used' && Array.isArray(node.tools) ? [...node.tools] : null,
    ...commonMeta
  });
}

/** @param {any} node @param {any} msg */
function classifyBranchNodeRole(node, msg) {
  const role = String(msg?.role || node.role || node.type || '').toLowerCase();
  const isUser = role === 'user' || node.type === 'USER_INPUT' || node.source === 'USER_EXPLICIT';
  const isSummary = role === 'summary' || node.type === 'summary' || node.type === 'CHECKPOINT';
  const isCompactionMarker =
    isSummary || Boolean(node.isCompactSummary) || (node.type === 'system' && node.subtype === 'compact_boundary');
  return { role, isUser, isSummary, isCompactionMarker };
}

/** @param {any} uInfo @param {any} node @param {any} state */
function consumePendingBoundaryFlags(uInfo, node, state) {
  if (!uInfo.hasUsage) return { hadCompactionBefore: false, hadResumeBefore: false };
  const hadCompactionBefore = state.pendingCompaction;
  const hadResumeBefore =
    state.pendingResume || Boolean(node.hadResumeBefore || node.isResume || node.resumedFromSession);
  state.pendingCompaction = false;
  state.pendingResume = false;
  return { hadCompactionBefore, hadResumeBefore };
}

/** @param {any} node @param {any} state @param {any[]} steps @param {any[]} usageTurns */
function parseSingleClaudeBranchStep(node, state, steps, usageTurns) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'file-history-snapshot' && !node.message && !node.content) return;

  const msg = node.message && typeof node.message === 'object' ? node.message : null;
  const { role, isUser, isSummary, isCompactionMarker } = classifyBranchNodeRole(node, msg);

  const extracted = extractNodeContentAndToolCalls(node, msg);
  updateStepStateAndFlags(node, role, extracted.content, isUser, isCompactionMarker, state);

  const uInfo = extractNodeUsageAndThinking(node, msg, role, extracted.hasThinkingBlock, extracted.visibleOutputChars);
  const tInfo = extractNodeTimingAndMeta(node, msg);
  const model = msg?.model || node.model || null;
  if (model) state.latestModel = model;

  const { hadCompactionBefore, hadResumeBefore } = consumePendingBoundaryFlags(uInfo, node, state);
  const appendedPositions = trackMainThreadAppendedPositions(node, extracted.rawMsgContent, uInfo.hasUsage, state);
  appendParsedStepAndUsageTurn(node, msg, state, uInfo, tInfo, steps, usageTurns, {
    isUser,
    isSummary,
    isCompactionMarker,
    hadCompactionBefore,
    hadResumeBefore,
    appendedPositions,
    model,
    toolCalls: extracted.toolCalls,
    toolResults: extracted.toolResults,
    content: extracted.content
  });
}

/** @param {any} dag */
function parseClaudeCodeDagResult(dag) {
  /** @type {any[]} */
  const steps = [];
  /** @type {any[]} */
  const usageTurns = [];
  const state = {
    sessionTitle: '',
    workspacePath: '',
    latestModel: /** @type {string | null} */ (null),
    pendingCompaction: false,
    pendingResume: false,
    latestShapeHash: /** @type {string | null} */ (null),
    latestEntrypoint: dag.sessionEntrypoint || null,
    latestToolsUsed: Array.isArray(dag.toolsUsed) ? [...dag.toolsUsed] : [],
    seenFirstMainThreadCall: false,
    pendingAppendedPositions: 0,
    lastAppendedBlockType: /** @type {string | null} */ (null)
  };

  for (const node of dag.activeBranchSteps) {
    parseSingleClaudeBranchStep(node, state, steps, usageTurns);
  }

  const hasExplicitCacheCreation = steps.some((st) => Number(st.cacheCreationTokens || 0) > 0);
  if (
    steps.length > 0 &&
    !hasExplicitCacheCreation &&
    dag.inferredSystemPromptTokens > 0 &&
    steps[0].inputTokens < dag.inferredSystemPromptTokens
  ) {
    steps[0].inputTokens += dag.inferredSystemPromptTokens;
    steps[0].totalPromptTokens = steps[0].inputTokens + steps[0].cacheReadTokens + steps[0].cacheCreationTokens;
    steps[0].totalPromptEnvelopeTokens = steps[0].totalPromptTokens;
  }

  return {
    parsed: {
      steps,
      claudeDag: dag,
      rewindDetected: dag.rewindBranches.length > 0,
      genMetadata: buildGenMetadataFromUsageTurns(usageTurns, steps, state.latestModel),
      sessionTitle: state.sessionTitle,
      workspacePath: state.workspacePath,
      entrypoint: state.latestEntrypoint || dag.sessionEntrypoint || null,
      toolsUsed: state.latestToolsUsed,
      parseCoverage: dag.parseCoverage || null
    },
    state,
    lastUsageTurn: usageTurns.length > 0 ? usageTurns[usageTurns.length - 1] : null,
    usageTurnCount: usageTurns.length,
    userStepCount: steps.filter((s) => s.type === 'USER_INPUT').length,
    hasExplicitCacheCreation
  };
}

/**
 * Parses a Claude Code JSONL transcript using `stitchClaudeCodeDag()`.
 * @param {string | any[]} [rawContent]
 */
export function parseClaudeCodeJsonl(rawContent = '') {
  return parseClaudeCodeDagResult(stitchClaudeCodeDag(rawContent)).parsed;
}

function computeFilePrefixSha256(filePath, size) {
  const len = Math.min(PREFIX_HASH_BYTES, Math.max(0, Number(size || 0)));
  const hash = crypto.createHash('sha256');
  if (len === 0) return hash.digest('hex');
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(filePath, 'r');
  try {
    const bytesRead = fs.readSync(fd, buf, 0, len, 0);
    if (bytesRead > 0) hash.update(buf.subarray(0, bytesRead));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function readSliceUtf8FromFd(filePath, startOffset, endOffset) {
  const start = Math.max(0, Number(startOffset || 0));
  const end = Math.max(start, Number(endOffset || 0));
  const bytesToRead = end - start;
  if (bytesToRead <= 0) return '';
  const CHUNK_BYTES = 64 * 1024;
  const fd = fs.openSync(filePath, 'r');
  let content = '';
  try {
    const chunkBuf = Buffer.alloc(Math.min(CHUNK_BYTES, Math.max(1, bytesToRead)));
    const decoder = new StringDecoder('utf8');
    let readPos = start;
    let remaining = bytesToRead;
    while (remaining > 0) {
      const toRead = Math.min(chunkBuf.length, remaining);
      const bytesRead = fs.readSync(fd, chunkBuf, 0, toRead, readPos);
      if (bytesRead <= 0) break;
      content += decoder.write(chunkBuf.subarray(0, bytesRead));
      readPos += bytesRead;
      remaining -= bytesRead;
    }
    content += decoder.end();
  } finally {
    fs.closeSync(fd);
  }
  return content;
}

/**
 * Reads at most the last `tailBytes` of a text file (default 8 MiB), aligned past the first partial line
 * when the file is larger than the window. `tailBytes` of 0 / null / Infinity reads the whole file.
 */
export function readBoundedTailUtf8(filePath, tailBytes = DEFAULT_CLAUDE_TAIL_BYTES) {
  const stat = fs.statSync(filePath);
  const limit =
    tailBytes === 0 || tailBytes === null || tailBytes === Infinity
      ? 0
      : Number.isFinite(Number(tailBytes)) && Number(tailBytes) > 0
        ? Number(tailBytes)
        : DEFAULT_CLAUDE_TAIL_BYTES;
  const tailStart = limit > 0 && stat.size > limit ? Math.max(0, stat.size - limit) : 0;
  let content = readSliceUtf8FromFd(filePath, tailStart, stat.size);
  if (tailStart > 0) {
    const nlIdx = content.indexOf('\n');
    if (nlIdx !== -1) content = content.slice(nlIdx + 1);
  }
  return content;
}

const incrementalMemCache = new Map();

function resolveJsonlTranscriptFile(targetPath) {
  if (!targetPath || !fs.existsSync(targetPath)) return null;
  const st = fs.statSync(targetPath);
  if (st.isFile()) return targetPath;
  if (st.isDirectory()) {
    const files = fs
      .readdirSync(targetPath)
      .filter((f) => f.endsWith('.jsonl'))
      .sort();
    if (files.length > 0) return path.join(targetPath, files[files.length - 1]);
  }
  return null;
}

/** @param {string} carry @param {(line: string) => void} onLine */
function processCarryNewlines(carry, onLine) {
  let start = 0;
  let nl = carry.indexOf('\n', start);
  while (nl !== -1) {
    const raw = carry.slice(start, nl);
    const clean = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (clean.trim().length > 0) onLine(clean);
    start = nl + 1;
    nl = carry.indexOf('\n', start);
  }
  return start > 0 ? carry.slice(start) : carry;
}

/** @param {string} filePath @param {number} startOffset @param {number} endOffset @param {(line: string) => void} onLine @param {boolean} [dropFirstPartial] */
export function forEachJsonlLineFromFd(filePath, startOffset, endOffset, onLine, dropFirstPartial = false) {
  const start = Math.max(0, Number(startOffset || 0));
  const end = Math.max(start, Number(endOffset || 0));
  if (end <= start) return { droppedPartialBytes: 0, endedWithNewline: true };
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(Math.min(64 * 1024, end - start));
  const decoder = new StringDecoder('utf8');
  let readPos = start;
  let carry = '';
  let dropping = Boolean(dropFirstPartial);
  let droppedPartialBytes = 0;
  try {
    while (readPos < end) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, end - readPos), readPos);
      if (n <= 0) break;
      readPos += n;
      let sliceStart = 0;
      if (dropping) {
        const nlByte = buf.subarray(0, n).indexOf(0x0a);
        if (nlByte === -1) {
          droppedPartialBytes += n;
          continue;
        }
        droppedPartialBytes += nlByte + 1;
        sliceStart = nlByte + 1;
        dropping = false;
      }
      carry = processCarryNewlines(carry + decoder.write(buf.subarray(sliceStart, n)), onLine);
    }
    carry = processCarryNewlines(carry + decoder.end(), onLine);
  } finally {
    fs.closeSync(fd);
  }
  const endedWithNewline = carry.length === 0;
  if (carry.trim().length > 0 && !dropping) {
    onLine(carry.endsWith('\r') ? carry.slice(0, -1) : carry);
  }
  return { droppedPartialBytes, endedWithNewline };
}

/** @param {any} fields */
function makeIncrementalTranscriptResult(fields) {
  return {
    schemaRev: SCHEMA_REV,
    attributionSchemaRev: ATTRIBUTION_SCHEMA_REV,
    steps: fields.steps ?? [],
    filePath: fields.filePath ?? null,
    lastByteOffset: fields.lastByteOffset ?? 0,
    prefixSha256: fields.prefixSha256 ?? '',
    rewindDetected: Boolean(fields.rewindDetected),
    truncated: Boolean(fields.truncated),
    truncatedBytes: Math.max(0, Number(fields.truncatedBytes || 0)),
    claudeDag: fields.claudeDag || null,
    genMetadata: fields.genMetadata || null,
    sessionTitle: fields.sessionTitle || '',
    workspacePath: fields.workspacePath || '',
    entrypoint: fields.entrypoint || null,
    toolsUsed: Array.isArray(fields.toolsUsed) ? fields.toolsUsed : [],
    parseCoverage: fields.parseCoverage || null
  };
}

/** @param {string} filePath @param {any} cachedData @param {number} statSize @param {string} currentPrefixSha256 */
function hasMatchingPrefix(filePath, cachedData, statSize, currentPrefixSha256) {
  if (cachedData.lastByteOffset > statSize) return false;
  if (cachedData.lastByteOffset >= PREFIX_HASH_BYTES || statSize <= cachedData.lastByteOffset) {
    return cachedData.prefixSha256 === currentPrefixSha256;
  }
  return cachedData.prefixSha256 === computeFilePrefixSha256(filePath, cachedData.lastByteOffset);
}

/** @param {string} cacheFile @param {string} filePath @param {number} statSize @param {string} currentPrefixSha256 @param {number} requestedTailBytes @param {boolean} [isReadOnly] */
function loadIncrementalCacheEntry(
  cacheFile,
  filePath,
  statSize,
  currentPrefixSha256,
  requestedTailBytes,
  isReadOnly = false
) {
  /** @type {any} */
  let cached = { schemaRev: 0, attributionSchemaRev: 0, lastByteOffset: 0, prefixSha256: '', filePath, steps: [] };
  let rewindDetected = false;
  let cacheHit = false;
  const memCached = incrementalMemCache.get(cacheFile);
  const memValid =
    memCached &&
    memCached.schemaRev === SCHEMA_REV &&
    memCached.attributionSchemaRev === ATTRIBUTION_SCHEMA_REV &&
    memCached.filePath === filePath &&
    typeof memCached.tailBytes === 'number' &&
    memCached.tailBytes === requestedTailBytes &&
    (isReadOnly || fs.existsSync(cacheFile));

  if (memValid) {
    if (hasMatchingPrefix(filePath, memCached, statSize, currentPrefixSha256)) {
      return { cached: memCached, cacheHit: true, rewindDetected: false };
    }
    return { cached, cacheHit: false, rewindDetected: true };
  }
  if (!fs.existsSync(cacheFile)) return { cached, cacheHit, rewindDetected };

  try {
    const cachedData = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (
      cachedData.schemaRev === SCHEMA_REV &&
      cachedData.attributionSchemaRev === ATTRIBUTION_SCHEMA_REV &&
      cachedData.filePath === filePath &&
      typeof cachedData.tailBytes === 'number' &&
      cachedData.tailBytes === requestedTailBytes
    ) {
      if (hasMatchingPrefix(filePath, cachedData, statSize, currentPrefixSha256)) {
        incrementalMemCache.set(cacheFile, cachedData);
        cached = cachedData;
        cacheHit = true;
      } else {
        rewindDetected = true;
      }
    }
  } catch (err) {
    noteSuppressed('jsonl-parser:readIncrementalCache', err);
  }
  return { cached, cacheHit, rewindDetected };
}

/** @param {string} cacheFile @param {any} payload @param {boolean} isReadOnly @param {string} errTag */
function persistIncrementalCacheEntry(cacheFile, payload, isReadOnly, errTag) {
  if (incrementalMemCache.size > 24) incrementalMemCache.clear();
  incrementalMemCache.set(cacheFile, payload);
  if (isReadOnly) return;
  try {
    atomicWriteFileSync(cacheFile, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600, dirMode: 0o700 });
  } catch (err) {
    noteSuppressed(errTag, err);
  }
}

/** @param {any} obj @param {any} inc @param {string | null} expectedParent @param {number} nextRawIndex @param {Set<string>} seenUuidSet @param {Set<string>} prevSeenMsgKeySet */
function validateLinearEntry(obj, inc, expectedParent, nextRawIndex, seenUuidSet, prevSeenMsgKeySet) {
  if (obj.leafUuid || (obj.entrypoint && !inc.parserState.latestEntrypoint)) return null;
  if (obj.type === 'tools-used' && Array.isArray(obj.tools)) return null;
  if (
    !inc.hasExplicitCacheCreation &&
    (inferEntryCacheCreateTokens(obj) > 0 || Number(obj.cacheCreationInputTokens || 0) > 0)
  ) {
    return null;
  }
  const uuid = obj.uuid || obj.id || `step-${nextRawIndex}`;
  if (seenUuidSet.has(uuid)) return null;
  const parentUuid = obj.parentUuid !== undefined ? obj.parentUuid : expectedParent;
  if (parentUuid !== expectedParent) return null;
  const msgKeys = extractMessageRequestKeys(obj);
  if (msgKeys.some((k) => prevSeenMsgKeySet.has(k))) return null;
  return { uuid, parentUuid, msgKeys };
}

/** @param {string} newContent @param {any} inc @param {Set<string>} seenUuidSet @param {Set<string>} prevSeenMsgKeySet */
function collectLinearAppendNodes(newContent, inc, seenUuidSet, prevSeenMsgKeySet) {
  const covTracker = createParseCoverageTracker({
    client: 'claude-code',
    knownTypes: CLAUDE_KNOWN_TYPES,
    knownFields: CLAUDE_KNOWN_FIELDS
  });
  const metaAcc = {
    restorePoints: /** @type {any[]} */ ([]),
    compactRawIndices: /** @type {number[]} */ ([]),
    toolsUsed: []
  };
  const sliceNodes = [];
  const newMsgKeys = [];
  let expectedParent = inc.tipUuid;
  let nextRawIndex = Number(inc.rawEntryCount || 0);

  for (const rawLine of newContent.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const obj = parseJsonlItemForCov(rawLine, covTracker);
    if (!obj) continue;
    const valid = validateLinearEntry(obj, inc, expectedParent, nextRawIndex, seenUuidSet, prevSeenMsgKeySet);
    if (!valid) return null;
    recordDagGraphMetadata(obj, nextRawIndex, metaAcc);
    sliceNodes.push({ ...obj, uuid: valid.uuid, parentUuid: valid.parentUuid, rawIndex: nextRawIndex });
    expectedParent = valid.uuid;
    seenUuidSet.add(valid.uuid);
    for (const k of valid.msgKeys) newMsgKeys.push(k);
    nextRawIndex += 1;
  }
  return {
    sliceNodes,
    newRestorePoints: metaAcc.restorePoints,
    newCompactIndices: metaAcc.compactRawIndices,
    newMsgKeys,
    expectedParent,
    nextRawIndex,
    sliceCoverage: finalizeParseCoverage(covTracker)
  };
}

/** @param {any} cached */
function isEligibleForIncrementalAppend(cached) {
  const inc = cached.incrementalState;
  return Boolean(
    inc &&
    !cached.truncated &&
    !inc.hasExplicitLeafUuid &&
    inc.tipUuid &&
    inc.tipUuid === inc.lastEntryUuid &&
    inc.endedWithNewline &&
    Array.isArray(cached.steps) &&
    cached.steps.length > 0
  );
}

/** @param {string} cacheFile @param {any} fields @param {number} tailBytes @param {any} incrementalState @param {number} mtimeMs @param {boolean} isReadOnly @param {string} errTag */
function commitIncrementalResult(cacheFile, fields, tailBytes, incrementalState, mtimeMs, isReadOnly, errTag) {
  persistIncrementalCacheEntry(
    cacheFile,
    { ...makeIncrementalTranscriptResult(fields), tailBytes, incrementalState, mtimeMs },
    isReadOnly,
    errTag
  );
  return makeIncrementalTranscriptResult(fields);
}

/** @param {any} cached @param {any} collected @param {any[]} consolidatedSlice @param {number} baseIdx */
function buildAppendedDagAndCoverage(cached, collected, consolidatedSlice, baseIdx) {
  const parseCoverage = {
    client: 'claude-code',
    clientVersion: cached.parseCoverage?.clientVersion || collected.sliceCoverage?.clientVersion || null,
    ...mergeParseCoverage([cached.parseCoverage, collected.sliceCoverage].filter(Boolean))
  };
  const prevDag = cached.claudeDag || {};
  return {
    parseCoverage,
    prevDag,
    claudeDag: {
      ...prevDag,
      leafUuid: collected.expectedParent,
      activeBranchSteps: [
        ...(prevDag.activeBranchSteps || []),
        ...consolidatedSlice.map((n, i) => ({ ...n, stepIndex: baseIdx + i }))
      ],
      restorePoints: [...(prevDag.restorePoints || []), ...collected.newRestorePoints],
      compactRawIndices: [...(prevDag.compactRawIndices || []), ...collected.newCompactIndices],
      parseCoverage
    }
  };
}

/** @param {any} params */
function assembleAppendedState({
  cached,
  collected,
  consolidatedSlice,
  appendedSteps,
  newUsageTurns,
  state,
  inc,
  seenUuidSet,
  prevSeenMsgKeySet,
  filePath,
  byteSize,
  prefixSha,
  rewindDetected
}) {
  const baseIdx = cached.steps.length;
  const shiftedSteps = appendedSteps.map((s) => ({ ...s, stepIndex: baseIdx + Number(s.stepIndex || 0) }));
  const shiftedTurns = newUsageTurns.map((t) => ({ ...t, stepIndex: baseIdx + Number(t.stepIndex || 0) }));
  const nextUserStepCount = Number(inc.userStepCount || 0) + shiftedSteps.filter((s) => s.type === 'USER_INPUT').length;
  const nextUsageTurnCount = Number(inc.usageTurnCount || 0) + shiftedTurns.length;
  const recentTurns = [...(cached.genMetadata?.recentTurns || []), ...shiftedTurns].slice(-10);
  const lastTurn = shiftedTurns[shiftedTurns.length - 1] || inc.lastUsageTurn || null;
  const { parseCoverage, prevDag, claudeDag } = buildAppendedDagAndCoverage(
    cached,
    collected,
    consolidatedSlice,
    baseIdx
  );
  const fields = {
    steps: [...cached.steps, ...shiftedSteps],
    filePath,
    lastByteOffset: byteSize,
    prefixSha256: prefixSha,
    rewindDetected: Boolean(rewindDetected || prevDag.rewindBranches?.length),
    truncated: false,
    truncatedBytes: 0,
    claudeDag,
    genMetadata: assembleGenMetadata(
      lastTurn,
      recentTurns[recentTurns.length - 2] || null,
      nextUserStepCount || nextUsageTurnCount,
      state.latestModel,
      recentTurns
    ),
    sessionTitle: state.sessionTitle || cached.sessionTitle || '',
    workspacePath: state.workspacePath || cached.workspacePath || '',
    entrypoint: state.latestEntrypoint || cached.entrypoint || null,
    toolsUsed: cached.toolsUsed,
    parseCoverage
  };
  const incrementalState = {
    tipUuid: collected.expectedParent,
    lastEntryUuid: collected.expectedParent,
    hasExplicitLeafUuid: false,
    rawEntryCount: collected.nextRawIndex,
    endedWithNewline: true,
    hasExplicitCacheCreation: Boolean(inc.hasExplicitCacheCreation),
    inferredSystemPromptTokens: inc.inferredSystemPromptTokens || 0,
    seenUuids: Array.from(seenUuidSet),
    seenMessageKeys: [...prevSeenMsgKeySet, ...collected.newMsgKeys],
    parserState: state,
    lastUsageTurn: lastTurn,
    usageTurnCount: nextUsageTurnCount,
    userStepCount: nextUserStepCount
  };
  return { fields, incrementalState };
}

/** @param {any} ctx */
function tryAppendIncrementalSlice({
  filePath,
  stat,
  cached,
  currentPrefixSha256,
  rewindDetected,
  cacheFile,
  isReadOnly
}) {
  if (!isEligibleForIncrementalAppend(cached)) return null;
  const inc = cached.incrementalState;
  const rawNewContent = readSliceUtf8FromFd(filePath, cached.lastByteOffset, stat.size);
  const lastNewlineIdx = rawNewContent.lastIndexOf('\n');
  if (lastNewlineIdx === -1 || lastNewlineIdx !== rawNewContent.length - 1) return null;

  const seenUuidSet = new Set(inc.seenUuids || []);
  const prevSeenMsgKeySet = new Set(inc.seenMessageKeys || []);
  const collected = collectLinearAppendNodes(rawNewContent, inc, seenUuidSet, prevSeenMsgKeySet);
  if (!collected) return null;

  const consolidatedSlice = consolidateStreamingAssistantChunks(collected.sliceNodes);
  const state = { ...inc.parserState, latestToolsUsed: [...(inc.parserState.latestToolsUsed || [])] };
  /** @type {any[]} */
  const appendedSteps = [];
  /** @type {any[]} */
  const newUsageTurns = [];
  for (const node of consolidatedSlice) parseSingleClaudeBranchStep(node, state, appendedSteps, newUsageTurns);
  if (!inc.hasExplicitCacheCreation && appendedSteps.some((st) => Number(st.cacheCreationTokens || 0) > 0)) return null;

  const assembled = assembleAppendedState({
    cached,
    collected,
    consolidatedSlice,
    appendedSteps,
    newUsageTurns,
    state,
    inc,
    seenUuidSet,
    prevSeenMsgKeySet,
    filePath,
    byteSize: stat.size,
    prefixSha: currentPrefixSha256,
    rewindDetected
  });
  return commitIncrementalResult(
    cacheFile,
    assembled.fields,
    Number(cached.tailBytes ?? 0),
    assembled.incrementalState,
    stat.mtimeMs,
    isReadOnly,
    'jsonl-parser:writeAppendedCache'
  );
}

/** @param {any} rawTail */
export function resolveTailBytes(rawTail) {
  if (rawTail === undefined || rawTail === null || rawTail === 0 || rawTail === Infinity) return 0;
  const num = Number(rawTail);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
}

/** @param {string} filePath @param {fs.Stats} stat @param {any} actualOpts @param {string} currentPrefixSha256 @param {boolean} rewindDetected @param {string} cacheFile @param {boolean} isReadOnly */
function parseFullClaudeContent(
  filePath,
  stat,
  actualOpts,
  currentPrefixSha256,
  rewindDetected,
  cacheFile,
  isReadOnly
) {
  const requestedTailBytes = resolveTailBytes(actualOpts?.tailBytes);
  const tailStart =
    requestedTailBytes > 0 && stat.size > requestedTailBytes ? Math.max(0, stat.size - requestedTailBytes) : 0;
  const acc = createDagStreamAccumulator();
  const streamRes = forEachJsonlLineFromFd(
    filePath,
    tailStart,
    stat.size,
    (line) => ingestDagStreamItem(acc, line),
    tailStart > 0
  );
  const { dag, meta } = finalizeDagStreamWithMeta(acc);
  const { parsed, state, lastUsageTurn, usageTurnCount, userStepCount, hasExplicitCacheCreation } =
    parseClaudeCodeDagResult(dag);

  if (tailStart > 0) {
    try {
      const headMeta = parseClaudeCodeJsonl(readSliceUtf8FromFd(filePath, 0, Math.min(16_384, tailStart)));
      parsed.workspacePath ||= headMeta.workspacePath;
      parsed.entrypoint ||= headMeta.entrypoint;
      parsed.sessionTitle ||= headMeta.sessionTitle;
    } catch (err) {
      noteSuppressed('jsonl-parser:peekHeadMeta', err);
    }
  }
  const truncated = tailStart > 0;
  const fields = {
    ...parsed,
    filePath,
    lastByteOffset: stat.size,
    prefixSha256: currentPrefixSha256,
    rewindDetected: rewindDetected || Boolean(parsed.rewindDetected),
    truncated,
    truncatedBytes: truncated ? tailStart + streamRes.droppedPartialBytes : 0
  };
  const incrementalState = truncated
    ? null
    : {
        tipUuid: dag.leafUuid,
        lastEntryUuid: meta.lastEntryUuid,
        hasExplicitLeafUuid: meta.hasExplicitLeafUuid,
        rawEntryCount: meta.rawEntryCount,
        endedWithNewline: streamRes.endedWithNewline,
        hasExplicitCacheCreation,
        inferredSystemPromptTokens: dag.inferredSystemPromptTokens,
        seenUuids: meta.seenUuids,
        seenMessageKeys: meta.seenMessageKeys,
        parserState: state,
        lastUsageTurn,
        usageTurnCount,
        userStepCount
      };
  return commitIncrementalResult(
    cacheFile,
    fields,
    requestedTailBytes,
    incrementalState,
    stat.mtimeMs,
    isReadOnly,
    'jsonl-parser:writeFullCache'
  );
}

/**
 * Incrementally parses a Claude Code JSONL transcript using byte offsets,
 * tip UUID + message/request dedupe, 4 KB prefix SHA-256 guard (`schemaRev: 5`), and bounded-chunk streaming.
 * @param {string} transcriptPathOrDir
 * @param {any} [cacheDir]
 * @param {any} [options]
 */
export function parseTranscriptIncremental(transcriptPathOrDir, cacheDir = null, options = {}) {
  const actualOpts = cacheDir && typeof cacheDir === 'object' ? cacheDir : options || {};
  const actualCacheDirArg = typeof cacheDir === 'string' ? cacheDir : actualOpts.cacheDir || null;
  const filePath = resolveJsonlTranscriptFile(transcriptPathOrDir);
  if (!filePath) return makeIncrementalTranscriptResult({});

  const actualCacheDir = actualCacheDirArg || getBurnoffCacheDir(actualOpts.homeDir || null);
  const isReadOnly = actualOpts?.readOnly === true || actualOpts?.persistCache === false;
  const requestedTailBytes = resolveTailBytes(actualOpts?.tailBytes);
  const stat = fs.statSync(filePath);
  const currentPrefixSha256 = computeFilePrefixSha256(filePath, stat.size);
  const pathHash = crypto.createHash('sha1').update(path.resolve(filePath)).digest('hex').slice(0, 10);
  const cacheFile = path.join(actualCacheDir, `${path.basename(filePath, '.jsonl')}.${pathHash}.idx.json`);

  const { cached, cacheHit, rewindDetected } = loadIncrementalCacheEntry(
    cacheFile,
    filePath,
    stat.size,
    currentPrefixSha256,
    requestedTailBytes,
    isReadOnly
  );
  if (
    cacheHit &&
    cached.lastByteOffset === stat.size &&
    (cached.mtimeMs === undefined || Number(cached.mtimeMs) === Number(stat.mtimeMs))
  ) {
    return makeIncrementalTranscriptResult({
      ...cached,
      filePath,
      lastByteOffset: stat.size,
      prefixSha256: currentPrefixSha256,
      rewindDetected: Boolean(cached.claudeDag?.rewindBranches?.length)
    });
  }
  if (cacheHit && cached.lastByteOffset < stat.size && !(requestedTailBytes > 0 && stat.size > requestedTailBytes)) {
    const appendedRes = tryAppendIncrementalSlice({
      filePath,
      stat,
      cached,
      currentPrefixSha256,
      rewindDetected,
      cacheFile,
      isReadOnly
    });
    if (appendedRes) return appendedRes;
  }

  return parseFullClaudeContent(filePath, stat, actualOpts, currentPrefixSha256, rewindDetected, cacheFile, isReadOnly);
}

/** @param {any} parsed */
export function extractTruncatedFields(parsed) {
  return {
    truncated: Boolean(parsed?.truncated),
    truncatedBytes: Number(parsed?.truncatedBytes || 0)
  };
}

/** @param {string} sessionId @param {any} parsed @param {any} tailBytes */
export function buildTranscriptTruncatedNotice(sessionId, parsed, tailBytes) {
  const skipped = Number(parsed?.truncatedBytes || 0);
  const windowBytes = Number(tailBytes || 0);
  return {
    code: 'TRANSCRIPT_TRUNCATED',
    sessionId: sessionId || 'unknown',
    truncatedBytes: skipped,
    tailBytes: windowBytes,
    message: `Transcript truncated to last ${windowBytes} bytes (${skipped} prefix bytes skipped); omit tailBytes for full streaming.`
  };
}

/** @param {string} sessionId @param {any} parsed @param {any} tailBytes */
export function buildTruncatedResultMeta(sessionId, parsed, tailBytes) {
  const base = extractTruncatedFields(parsed);
  return base.truncated ? { ...base, notices: [buildTranscriptTruncatedNotice(sessionId, parsed, tailBytes)] } : base;
}

export default {
  SCHEMA_REV,
  ATTRIBUTION_SCHEMA_REV,
  DEFAULT_CLAUDE_TAIL_BYTES,
  extractTruncatedFields,
  buildTranscriptTruncatedNotice,
  buildTruncatedResultMeta,
  stitchClaudeCodeDag,
  discoverClaudeCodeSessions,
  parseClaudeCodeJsonl,
  parseTranscriptIncremental
};
