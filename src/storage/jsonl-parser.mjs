/**
 * @file src/storage/jsonl-parser.mjs
 * Streaming Claude Code JSONL parser & DAG stitcher (`schemaRev: 4`).
 * Supports incremental byte-offset seek, 4 KB prefix SHA-256 rewind detection,
 * bounded 8 MB tail seek, and `/rewind` branch stitching.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { atomicWriteFileSync } from './atomic-io.mjs';
import { noteSuppressed } from './diagnostics.mjs';
import { getHomeDir, getBurnoffCacheDir, getClaudeProjectsDir, canonicalizePath } from '../config/paths.mjs';

export const SCHEMA_REV = 4;
export const ATTRIBUTION_SCHEMA_REV = 1;
export const DEFAULT_CLAUDE_TAIL_BYTES = 8 * 1024 * 1024;
const PREFIX_HASH_BYTES = 4096;

/**
 * Stitches a Claude Code JSONL transcript into an active linear branch (`activeBranchSteps`)
 * while identifying abandoned `/rewind` branches and consolidating streaming chunks sharing `message.id`.
 * @param {string | any[]} [jsonlLinesOrContent]
 */
export function stitchClaudeCodeDag(jsonlLinesOrContent = []) {
  const rawArr =
    typeof jsonlLinesOrContent === 'string'
      ? jsonlLinesOrContent.split(/\r?\n/).filter(Boolean)
      : Array.isArray(jsonlLinesOrContent)
        ? jsonlLinesOrContent
        : [];
  const entries = rawArr
    .map((item) => {
      if (typeof item === 'string') {
        try {
          return JSON.parse(item);
        } catch (err) {
          noteSuppressed('jsonl-parser:stitchDagLine', err);
          return null;
        }
      }
      return item;
    })
    .filter(Boolean);

  const nodeMap = new Map();
  const childrenMap = new Map();
  const restorePoints = [];
  let explicitLeafUuid = null;
  let lastEntryUuid = null;
  let inferredSystemPromptTokens = 0;
  let sessionEntrypoint = null;
  let toolsUsed = [];
  const compactRawIndices = [];

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e || typeof e !== 'object') continue;

    if (e.entrypoint && !sessionEntrypoint) sessionEntrypoint = String(e.entrypoint);
    if (e.type === 'tools-used' && Array.isArray(e.tools)) {
      toolsUsed = [...e.tools];
    }
    if (
      e.type === 'summary' ||
      Boolean(e.isCompactSummary) ||
      (e.type === 'system' && e.subtype === 'compact_boundary')
    ) {
      compactRawIndices.push(i);
    }

    if (e.leafUuid) explicitLeafUuid = e.leafUuid;
    if (e.type === 'file-history-snapshot' || e.snapshot) {
      restorePoints.push({
        uuid: e.uuid || `restore-${i}`,
        stepIndex: i,
        timestamp: e.timestamp || e.createdAt || null,
        files: Object.keys(e.snapshot?.trackedFileBackups || e.files || {})
      });
    }

    const nestedCreate = e.message?.usage?.cache_creation || e.usage?.cache_creation || e.cache_creation || null;
    const nestedEphemeralCreate =
      nestedCreate && typeof nestedCreate === 'object'
        ? Number(nestedCreate.ephemeral_5m_input_tokens || 0) + Number(nestedCreate.ephemeral_1h_input_tokens || 0)
        : 0;
    const cacheCreate =
      Number(
        e.cache_creation_input_tokens ??
          e.message?.usage?.cache_creation_input_tokens ??
          e.usage?.cache_creation_input_tokens ??
          0
      ) || nestedEphemeralCreate;
    if (inferredSystemPromptTokens === 0 && cacheCreate > 0) {
      inferredSystemPromptTokens = cacheCreate;
    }

    const uuid = e.uuid || e.id || `step-${i}`;
    const parentUuid = e.parentUuid !== undefined ? e.parentUuid : lastEntryUuid || null;
    lastEntryUuid = uuid;

    nodeMap.set(uuid, { ...e, uuid, parentUuid, rawIndex: i });
    const pKey = parentUuid || '__ROOT__';
    if (!childrenMap.has(pKey)) childrenMap.set(pKey, []);
    childrenMap.get(pKey).push(uuid);
  }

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

  const rewindBranches = [];
  const countSubtree = (startUuid) => {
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
        if (!subVisited.has(ch)) {
          stack.push(ch);
        }
      }
    }
    return { count, tokens, tip };
  };

  for (const activeNode of activeChain) {
    const siblings = childrenMap.get(activeNode.uuid) || [];
    for (const childUuid of siblings) {
      if (!activeUuidSet.has(childUuid)) {
        const sub = countSubtree(childUuid);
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
  }

  const consolidatedActiveChain = [];
  const msgIdIndexMap = new Map();

  const mergeMessageContentBlocks = (prevContent, nextContent) => {
    if (nextContent === undefined || nextContent === null) return prevContent;
    if (prevContent === undefined || prevContent === null) return nextContent;
    if (typeof prevContent === 'string' && typeof nextContent === 'string') {
      if (nextContent.startsWith(prevContent)) return nextContent;
      if (prevContent === nextContent) return nextContent;
      return `${prevContent}\n${nextContent}`;
    }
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
  };

  for (const node of activeChain) {
    const msg = node?.message && typeof node.message === 'object' ? node.message : null;
    const role = String(msg?.role || node?.role || node?.type || '').toLowerCase();
    const msgId =
      role === 'assistant' || node?.type === 'assistant'
        ? String(msg?.id || node?.message_id || node?.messageId || '').trim()
        : '';

    if (msgId && msgIdIndexMap.has(msgId)) {
      const idx = msgIdIndexMap.get(msgId);
      const prev = consolidatedActiveChain[idx];
      const prevMsg = prev?.message && typeof prev.message === 'object' ? prev.message : {};
      const nextMsg = msg || {};
      const mergedContent = mergeMessageContentBlocks(prevMsg.content ?? prev.content, nextMsg.content ?? node.content);
      const prevTs = prev.firstChunkAt || prev.timestamp || prev.created_at || prev.createdAt || null;
      const nextTs = node.timestamp || node.created_at || node.createdAt || prev.lastChunkAt || prevTs;
      consolidatedActiveChain[idx] = {
        ...prev,
        ...node,
        uuid: node.uuid || prev.uuid,
        parentUuid: prev.parentUuid,
        firstChunkAt: prevTs,
        lastChunkAt: nextTs,
        content: msg ? prev.content : mergedContent,
        tool_calls: [
          ...(Array.isArray(prev.tool_calls) ? prev.tool_calls : []),
          ...(Array.isArray(node.tool_calls) ? node.tool_calls : [])
        ],
        message:
          msg || prev.message
            ? {
                ...prevMsg,
                ...nextMsg,
                content: mergedContent,
                usage: nextMsg.usage || prevMsg.usage
              }
            : undefined,
        usage: node.usage || nextMsg.usage || prev.usage
      };
    } else {
      if (msgId) {
        msgIdIndexMap.set(msgId, consolidatedActiveChain.length);
      }
      consolidatedActiveChain.push(node);
    }
  }

  return {
    leafUuid: activeTipUuid || null,
    activeBranchSteps: consolidatedActiveChain.map((n, idx) => ({ ...n, stepIndex: idx })),
    rewindBranches,
    restorePoints,
    inferredSystemPromptTokens,
    sessionEntrypoint,
    toolsUsed,
    compactRawIndices
  };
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
 * @param {string} [homeDir]
 * @param {Record<string, any>} [options]
 */
export function discoverClaudeCodeSessions(homeDir = getHomeDir(), options = {}) {
  const projectsDir = getClaudeProjectsDir(homeDir);
  if (!projectsDir || !fs.existsSync(projectsDir)) return [];
  const hasCwdFilter = Boolean(options?.cwd && typeof options.cwd === 'string' && options.cwd.trim());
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

/**
 * Parses a Claude Code JSONL transcript using `stitchClaudeCodeDag()`.
 * @param {string | any[]} [rawContent]
 */
export function parseClaudeCodeJsonl(rawContent = '') {
  const dag = stitchClaudeCodeDag(rawContent);
  const steps = [];
  const usageTurns = [];
  let sessionTitle = '';
  let workspacePath = '';
  let latestModel = null;
  let pendingCompaction = false;
  let pendingResume = false;
  let latestShapeHash = null;
  let latestEntrypoint = dag.sessionEntrypoint || null;
  let latestToolsUsed = Array.isArray(dag.toolsUsed) ? [...dag.toolsUsed] : [];
  let seenFirstMainThreadCall = false;
  let pendingAppendedPositions = 0;
  let lastAppendedBlockType = null;

  const accumulateContentPositions = (rawMsgContent) => {
    if (typeof rawMsgContent === 'string') {
      if (rawMsgContent.trim()) {
        pendingAppendedPositions += 1;
        lastAppendedBlockType = 'text';
      }
      return;
    }
    if (!Array.isArray(rawMsgContent)) return;
    for (const block of rawMsgContent) {
      if (!block || typeof block !== 'object') continue;
      const bType = String(block.type || 'text').toLowerCase();
      if (bType === 'tool_use' || bType === 'tool_result') {
        if (lastAppendedBlockType !== bType) {
          pendingAppendedPositions += 1;
          lastAppendedBlockType = bType;
        }
      } else {
        pendingAppendedPositions += 1;
        lastAppendedBlockType = bType;
      }
    }
  };

  for (let i = 0; i < dag.activeBranchSteps.length; i++) {
    const node = dag.activeBranchSteps[i];
    if (!node || typeof node !== 'object') continue;
    if (node.entrypoint) latestEntrypoint = String(node.entrypoint);
    if (node.type === 'api-request-shape' && node.shapeHash) {
      latestShapeHash = String(node.shapeHash);
    }
    if (node.type === 'tools-used' && Array.isArray(node.tools)) {
      latestToolsUsed = [...node.tools];
    }
    if (node.type === 'file-history-snapshot' && !node.message && !node.content) {
      continue;
    }
    if (node.cwd && !workspacePath) {
      workspacePath = String(node.cwd);
    }

    const msg = node.message && typeof node.message === 'object' ? node.message : null;
    const role = String(msg?.role || node.role || node.type || '').toLowerCase();
    const isUser = role === 'user' || node.type === 'USER_INPUT' || node.source === 'USER_EXPLICIT';
    const isSummary = role === 'summary' || node.type === 'summary' || node.type === 'CHECKPOINT';
    const isCompactionMarker =
      isSummary || Boolean(node.isCompactSummary) || (node.type === 'system' && node.subtype === 'compact_boundary');
    if (isCompactionMarker) {
      pendingCompaction = true;
      pendingAppendedPositions = 0;
      lastAppendedBlockType = null;
    }
    const isResumeMarker = Boolean(
      (node.type === 'system' &&
        /^(?:resume|session_resume|session_start_resume)$/i.test(String(node.subtype || ''))) ||
      (/^(?:SessionStart)$/i.test(String(node.hook_event_name || node.hookEventName || '')) &&
        String(node.source || '')
          .trim()
          .toLowerCase() === 'resume') ||
      node.isResume ||
      node.hadResumeBefore ||
      node.resumedFromSession
    );
    if (isResumeMarker) {
      pendingResume = true;
    }

    const toolCalls = Array.isArray(node.tool_calls)
      ? [...node.tool_calls]
      : Array.isArray(node.toolCalls)
        ? [...node.toolCalls]
        : [];
    const textParts = [];
    let thinkingText = String(node.thinking || '');
    let hasThinkingBlock = Boolean(node.thinking);
    let visibleOutputChars = 0;

    const rawMsgContent = msg?.content ?? node.content;
    if (typeof rawMsgContent === 'string') {
      textParts.push(rawMsgContent);
      visibleOutputChars += rawMsgContent.length;
    } else if (Array.isArray(rawMsgContent)) {
      for (const block of rawMsgContent) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && block.text) {
          const textStr = String(block.text);
          textParts.push(textStr);
          visibleOutputChars += textStr.length;
        } else if (block.type === 'thinking') {
          hasThinkingBlock = true;
          if (block.thinking) {
            thinkingText += (thinkingText ? '\n' : '') + String(block.thinking);
          }
        } else if (block.type === 'redacted_thinking') {
          hasThinkingBlock = true;
        } else if (block.type === 'tool_use') {
          const toolName = block.name || 'tool_use';
          let serializedInputLen = 2;
          try {
            serializedInputLen = JSON.stringify(block.input || block.args || {}).length;
          } catch (err) {
            noteSuppressed('jsonl-parser:serializeToolInput', err);
          }
          visibleOutputChars += String(block.name || '').length + serializedInputLen;
          toolCalls.push({
            name: toolName,
            args: block.input || block.args || {}
          });
        } else if (block.type === 'tool_result') {
          const resContent =
            typeof block.content === 'string'
              ? block.content
              : Array.isArray(block.content)
                ? block.content.map((c) => c?.text || '').join('\n')
                : JSON.stringify(block.content || '');
          if (resContent) textParts.push(resContent);
        }
      }
    }

    const content = textParts.join('\n').trim();
    if (isUser && content && !sessionTitle) {
      sessionTitle = content.split(/\r?\n/)[0].slice(0, 64);
    }

    const usage = msg?.usage || node.usage || node.token_usage || {};
    const nestedCacheCreation =
      usage.cache_creation && typeof usage.cache_creation === 'object'
        ? usage.cache_creation
        : node.cache_creation && typeof node.cache_creation === 'object'
          ? node.cache_creation
          : null;
    const cacheCreationEphemeral5mInputTokens = Math.max(
      0,
      Number(
        node.cache_creation_ephemeral_5m_input_tokens ??
          node.cacheCreationEphemeral5mInputTokens ??
          usage.cache_creation_ephemeral_5m_input_tokens ??
          nestedCacheCreation?.ephemeral_5m_input_tokens ??
          0
      ) || 0
    );
    const cacheCreationEphemeral1hInputTokens = Math.max(
      0,
      Number(
        node.cache_creation_ephemeral_1h_input_tokens ??
          node.cacheCreationEphemeral1hInputTokens ??
          usage.cache_creation_ephemeral_1h_input_tokens ??
          nestedCacheCreation?.ephemeral_1h_input_tokens ??
          0
      ) || 0
    );

    const inputTokens = Math.max(0, Number(node.input_tokens ?? node.inputTokens ?? usage.input_tokens ?? 0) || 0);
    const outputTokens = Math.max(0, Number(node.output_tokens ?? node.outputTokens ?? usage.output_tokens ?? 0) || 0);
    const cacheReadTokens = Math.max(
      0,
      Number(
        node.cache_read_input_tokens ??
          node.cacheReadInputTokens ??
          usage.cache_read_input_tokens ??
          usage.cached_content_token_count ??
          0
      ) || 0
    );
    const flatCacheCreationTokens = Math.max(
      0,
      Number(
        node.cache_creation_input_tokens ?? node.cacheCreationInputTokens ?? usage.cache_creation_input_tokens ?? 0
      ) || 0
    );
    const cacheCreationTokens =
      flatCacheCreationTokens > 0
        ? flatCacheCreationTokens
        : cacheCreationEphemeral5mInputTokens + cacheCreationEphemeral1hInputTokens;
    const totalPromptTokens = inputTokens + cacheReadTokens + cacheCreationTokens;
    const explicitThinkingTokensRaw =
      node.thinking_tokens ??
      node.thinkingTokens ??
      node.thoughtsTokenCount ??
      node.thoughts_token_count ??
      usage.thinking_tokens ??
      usage.thinkingTokens ??
      usage.thoughtsTokenCount ??
      usage.thoughts_token_count ??
      node.usageMetadata?.thoughtsTokenCount ??
      node.usageMetadata?.thoughts_token_count ??
      usage.usageMetadata?.thoughtsTokenCount ??
      usage.usageMetadata?.thoughts_token_count ??
      usage.output_tokens_details?.thinking_tokens ??
      usage.output_tokens_details?.reasoning_tokens ??
      usage.completion_tokens_details?.reasoning_tokens ??
      usage.reasoning_tokens ??
      usage.reasoningTokens ??
      null;
    const hasExplicitThinkingTokens = explicitThinkingTokensRaw != null;
    const isAssistantTurn = role === 'assistant' || node.type === 'assistant';
    let thinkingTokens = 0;
    let thinkingTokensEstimated = false;
    let thinkingTokensSource = 'none';
    if (hasExplicitThinkingTokens) {
      thinkingTokens = Math.max(0, Number(explicitThinkingTokensRaw) || 0);
      thinkingTokensSource = 'reported';
    } else if (hasThinkingBlock && isAssistantTurn && outputTokens > 0) {
      const visibleOutputTokensEst = Math.ceil(visibleOutputChars / 4);
      thinkingTokens = Math.max(0, outputTokens - visibleOutputTokensEst);
      thinkingTokensEstimated = thinkingTokens > 0;
      thinkingTokensSource = thinkingTokens > 0 ? 'output_minus_visible_upper_bound' : 'none';
    }
    const model = msg?.model || node.model || null;
    if (model) latestModel = model;
    const createdAt = node.firstChunkAt || node.timestamp || node.created_at || node.createdAt || null;
    const finishedAt = node.finished_at || node.finishedAt || node.completedAt || node.lastChunkAt || null;
    const firstTokenAt = node.first_token_at || node.firstTokenAt || null;
    const rawDur = Number(node.durationMs ?? node.duration_ms ?? node.latencyMs);
    let durationMs = Number.isFinite(rawDur) && rawDur > 0 ? Number(rawDur.toFixed(2)) : null;
    if (durationMs === null && createdAt && finishedAt) {
      const startMs = Date.parse(createdAt);
      const endMs = Date.parse(finishedAt);
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
        durationMs = Number((endMs - startMs).toFixed(2));
      }
    }
    const rawTtft = Number(node.ttftMs ?? node.ttft_ms ?? node.firstTokenLatencyMs);
    let ttftMs = Number.isFinite(rawTtft) && rawTtft > 0 ? Number(rawTtft.toFixed(2)) : null;
    if (ttftMs === null && createdAt && firstTokenAt) {
      const startMs = Date.parse(createdAt);
      const firstMs = Date.parse(firstTokenAt);
      if (Number.isFinite(startMs) && Number.isFinite(firstMs) && firstMs >= startMs) {
        ttftMs = Number((firstMs - startMs).toFixed(2));
      }
    }
    const hasUsage = inputTokens > 0 || cacheReadTokens > 0 || cacheCreationTokens > 0 || outputTokens > 0;
    const hadCompactionBefore = hasUsage ? pendingCompaction : false;
    const hadResumeBefore = hasUsage
      ? pendingResume || Boolean(node.hadResumeBefore || node.isResume || node.resumedFromSession)
      : false;
    if (hasUsage) {
      pendingCompaction = false;
      pendingResume = false;
    }
    const cacheTtlTier = cacheCreationEphemeral1hInputTokens > 0 ? '1h' : '5m';
    const systemSubtype = node.type === 'system' ? node.subtype || null : null;
    const stepToolsUsed = node.type === 'tools-used' && Array.isArray(node.tools) ? [...node.tools] : null;
    const stepEntrypoint = node.entrypoint ? String(node.entrypoint) : latestEntrypoint;
    const speed =
      String(usage.speed ?? node.speed ?? msg?.speed ?? '')
        .trim()
        .toLowerCase() || null;
    const serviceTier =
      String(usage.service_tier ?? usage.serviceTier ?? node.service_tier ?? node.serviceTier ?? '')
        .trim()
        .toLowerCase() || null;
    const stopReason =
      String(msg?.stop_reason ?? node.stop_reason ?? node.stopReason ?? '')
        .trim()
        .toLowerCase() || null;
    const requestedModel =
      String(node.requestedModel ?? node.requested_model ?? msg?.requestedModel ?? msg?.requested_model ?? '').trim() ||
      null;
    const rawPromptCacheRequested = node.promptCacheRequested ?? msg?.promptCacheRequested;
    const promptCacheRequested = typeof rawPromptCacheRequested === 'boolean' ? rawPromptCacheRequested : null;
    const rawFallbackCredit =
      usage.fallback_credit ?? usage.fallbackCredit ?? node.fallback_credit ?? node.fallbackCredit;
    const fallbackCredit = typeof rawFallbackCredit === 'boolean' ? rawFallbackCredit : null;
    const hasCacheUsageFields = Boolean(
      usage.cache_read_input_tokens !== undefined ||
      usage.cache_creation_input_tokens !== undefined ||
      usage.cache_creation !== undefined ||
      node.cache_read_input_tokens !== undefined ||
      node.cache_creation_input_tokens !== undefined ||
      node.cacheReadInputTokens !== undefined ||
      node.cacheCreationInputTokens !== undefined
    );
    const isMainThread = !node.isSidechain;
    let appendedPositionsSincePrevCall = 0;

    if (hasUsage && isMainThread) {
      appendedPositionsSincePrevCall = seenFirstMainThreadCall ? pendingAppendedPositions : 0;
      pendingAppendedPositions = 0;
      lastAppendedBlockType = null;
      seenFirstMainThreadCall = true;
      accumulateContentPositions(rawMsgContent);
    } else if (!hasUsage && isMainThread && seenFirstMainThreadCall) {
      accumulateContentPositions(rawMsgContent);
    }

    if (hasUsage) {
      usageTurns.push({
        stepIndex: steps.length,
        freshInputTokens: inputTokens,
        inputTokens: inputTokens + cacheCreationTokens,
        cacheReadTokens,
        cacheCreationTokens,
        cacheCreationEphemeral5mInputTokens,
        cacheCreationEphemeral1hInputTokens,
        totalPromptTokens,
        outputTokens,
        model: model || latestModel,
        createdAt,
        hadCompactionBefore,
        hadResumeBefore,
        isCompactSummary: Boolean(node.isCompactSummary),
        isCompactionBoundary: Boolean(isCompactionMarker),
        isSidechain: Boolean(node.isSidechain),
        shapeHash: latestShapeHash || null,
        entrypoint: stepEntrypoint,
        cacheTtlTier,
        appendedPositionsSincePrevCall,
        speed,
        serviceTier,
        stopReason,
        requestedModel,
        promptCacheRequested,
        fallbackCredit,
        hasCacheUsageFields
      });
    }

    steps.push({
      stepIndex: steps.length,
      agentId: 'parent',
      messageId: msg?.id || node.message_id || node.messageId || null,
      source: isUser ? 'USER_EXPLICIT' : isSummary ? 'SYSTEM' : 'MODEL',
      type: isSummary ? 'CHECKPOINT' : isUser ? 'USER_INPUT' : 'PLANNER_RESPONSE',
      rawType: node.type || null,
      systemSubtype,
      status: 'DONE',
      createdAt,
      finishedAt,
      firstTokenAt,
      durationMs,
      ttftMs,
      model: model || latestModel || null,
      gitBranch: node.gitBranch || node.branch || null,
      toolCalls,
      content,
      freshInputTokens: inputTokens,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      cacheCreationEphemeral5mInputTokens,
      cacheCreationEphemeral1hInputTokens,
      totalPromptTokens,
      totalPromptEnvelopeTokens: totalPromptTokens,
      thinkingTokens,
      thinkingTokensEstimated,
      thinkingTokensSource,
      outputIncludesThinking: true,
      untruncatedLength: content.length,
      isTruncated: false,
      isCompactSummary: Boolean(node.isCompactSummary),
      compactMetadata: node.compactMetadata || null,
      isCompactionBoundary: Boolean(isCompactionMarker),
      hadCompactionBefore,
      hadResumeBefore,
      isSidechain: Boolean(node.isSidechain),
      shapeHash: latestShapeHash || null,
      toolsUsed: stepToolsUsed,
      entrypoint: stepEntrypoint,
      cacheTtlTier,
      appendedPositionsSincePrevCall,
      speed,
      serviceTier,
      stopReason,
      requestedModel,
      promptCacheRequested,
      fallbackCredit,
      hasCacheUsageFields
    });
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

  let genMetadata = null;
  if (usageTurns.length > 0) {
    const last = usageTurns[usageTurns.length - 1];
    const prev = usageTurns.length > 1 ? usageTurns[usageTurns.length - 2] : null;
    let prefixBustDetected = false;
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
    const userTurnCount = steps.filter((s) => s.type === 'USER_INPUT').length || usageTurns.length;
    genMetadata = {
      inputTokens: last.inputTokens,
      cacheReadTokens: last.cacheReadTokens,
      outputTokens: last.outputTokens,
      totalContextTokens: last.inputTokens + last.cacheReadTokens,
      turnCount: userTurnCount,
      model: last.model || latestModel || 'claude-sonnet-5-5',
      createdAt: last.createdAt || new Date().toISOString(),
      prefixBustDetected,
      prefixBustDeltaSec,
      recentTurns: usageTurns.slice(-10),
      prefixBustCause: null
    };
  }

  return {
    steps,
    claudeDag: dag,
    rewindDetected: dag.rewindBranches.length > 0,
    genMetadata,
    sessionTitle,
    workspacePath,
    entrypoint: latestEntrypoint || dag.sessionEntrypoint || null,
    toolsUsed: latestToolsUsed
  };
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

/**
 * Incrementally parses a Claude Code JSONL transcript using byte offsets,
 * a 4 KB prefix SHA-256 guard (`schemaRev: 4`), and bounded tail seek.
 */
export function parseTranscriptIncremental(transcriptPathOrDir, cacheDir = null, options = {}) {
  const actualOpts = cacheDir && typeof cacheDir === 'object' ? cacheDir : options || {};
  const actualCacheDirArg = typeof cacheDir === 'string' ? cacheDir : actualOpts.cacheDir || null;
  const filePath = resolveJsonlTranscriptFile(transcriptPathOrDir);
  if (!filePath) {
    return {
      schemaRev: SCHEMA_REV,
      attributionSchemaRev: ATTRIBUTION_SCHEMA_REV,
      steps: [],
      filePath: null,
      lastByteOffset: 0,
      prefixSha256: '',
      rewindDetected: false,
      claudeDag: null,
      genMetadata: null,
      sessionTitle: '',
      workspacePath: '',
      entrypoint: null,
      toolsUsed: []
    };
  }

  const actualCacheDir = actualCacheDirArg || getBurnoffCacheDir(actualOpts.homeDir || null);
  const isReadOnly = actualOpts?.readOnly === true || actualOpts?.persistCache === false;
  const stat = fs.statSync(filePath);
  const currentPrefixSha256 = computeFilePrefixSha256(filePath, stat.size);
  const pathHash = crypto.createHash('sha1').update(path.resolve(filePath)).digest('hex').slice(0, 10);
  const cacheFile = path.join(actualCacheDir, `${path.basename(filePath, '.jsonl')}.${pathHash}.idx.json`);

  let cached = {
    schemaRev: 0,
    attributionSchemaRev: 0,
    lastByteOffset: 0,
    prefixSha256: '',
    filePath,
    steps: [],
    rewindDetected: false,
    claudeDag: null,
    genMetadata: null,
    sessionTitle: '',
    workspacePath: '',
    entrypoint: null,
    toolsUsed: []
  };
  let rewindDetected = false;
  let cacheHit = false;

  const memCached = incrementalMemCache.get(cacheFile);
  if (
    memCached &&
    memCached.schemaRev === SCHEMA_REV &&
    memCached.attributionSchemaRev === ATTRIBUTION_SCHEMA_REV &&
    memCached.filePath === filePath &&
    fs.existsSync(cacheFile)
  ) {
    if (memCached.lastByteOffset <= stat.size && memCached.prefixSha256 === currentPrefixSha256) {
      cached = memCached;
      cacheHit = true;
    } else {
      rewindDetected = true;
    }
  } else if (fs.existsSync(cacheFile)) {
    try {
      const cachedData = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (
        cachedData.schemaRev === SCHEMA_REV &&
        cachedData.attributionSchemaRev === ATTRIBUTION_SCHEMA_REV &&
        cachedData.filePath === filePath
      ) {
        if (cachedData.lastByteOffset <= stat.size && cachedData.prefixSha256 === currentPrefixSha256) {
          cached = cachedData;
          cacheHit = true;
          incrementalMemCache.set(cacheFile, cachedData);
        } else {
          rewindDetected = true;
        }
      }
    } catch (err) {
      noteSuppressed('jsonl-parser:readIncrementalCache', err);
    }
  }

  if (cacheHit && cached.lastByteOffset === stat.size) {
    return {
      schemaRev: SCHEMA_REV,
      attributionSchemaRev: ATTRIBUTION_SCHEMA_REV,
      steps: cached.steps,
      filePath,
      lastByteOffset: stat.size,
      prefixSha256: currentPrefixSha256,
      rewindDetected: false,
      claudeDag: cached.claudeDag || null,
      genMetadata: cached.genMetadata || null,
      sessionTitle: cached.sessionTitle || '',
      workspacePath: cached.workspacePath || '',
      entrypoint: cached.entrypoint || null,
      toolsUsed: Array.isArray(cached.toolsUsed) ? cached.toolsUsed : []
    };
  }

  if (cacheHit && cached.lastByteOffset < stat.size) {
    const rawNewContent = readSliceUtf8FromFd(filePath, cached.lastByteOffset, stat.size);
    const lastNewlineIdx = rawNewContent.lastIndexOf('\n');
    const newContent = lastNewlineIdx === -1 ? '' : rawNewContent.slice(0, lastNewlineIdx + 1);
    const nextByteOffset =
      newContent.length > 0 ? cached.lastByteOffset + Buffer.byteLength(newContent, 'utf8') : cached.lastByteOffset;
    if (newContent && !/"leafUuid"/.test(newContent)) {
      const parsedAppend = parseClaudeCodeJsonl(newContent);
      const baseIdx = Array.isArray(cached.steps) ? cached.steps.length : 0;
      const appendedSteps = parsedAppend.steps.map((s, idx) => ({ ...s, stepIndex: baseIdx + idx }));
      let mergedGenMetadata = cached.genMetadata || null;
      if (parsedAppend.genMetadata) {
        const prevTurns = Array.isArray(mergedGenMetadata?.recentTurns) ? mergedGenMetadata.recentTurns : [];
        const newTurns = (parsedAppend.genMetadata.recentTurns || []).map((t) => ({
          ...t,
          stepIndex: baseIdx + Number(t.stepIndex || 0)
        }));
        mergedGenMetadata = {
          ...parsedAppend.genMetadata,
          turnCount: Number(mergedGenMetadata?.turnCount || 0) + Number(parsedAppend.genMetadata.turnCount || 0),
          recentTurns: [...prevTurns, ...newTurns].slice(-10)
        };
      }
      const mergedTitle = cached.sessionTitle || parsedAppend.sessionTitle || '';
      const mergedWorkspace = cached.workspacePath || parsedAppend.workspacePath || '';
      const mergedEntrypoint = cached.entrypoint || parsedAppend.entrypoint || null;
      const mergedToolsUsed =
        Array.isArray(parsedAppend.toolsUsed) && parsedAppend.toolsUsed.length > 0
          ? parsedAppend.toolsUsed
          : Array.isArray(cached.toolsUsed)
            ? cached.toolsUsed
            : [];
      const allSteps = [...(cached.steps || []), ...appendedSteps];

      const updatedCachePayload = {
        schemaRev: SCHEMA_REV,
        attributionSchemaRev: ATTRIBUTION_SCHEMA_REV,
        filePath,
        prefixSha256: currentPrefixSha256,
        lastByteOffset: nextByteOffset,
        mtimeMs: stat.mtimeMs,
        steps: allSteps,
        rewindDetected,
        claudeDag: cached.claudeDag || null,
        genMetadata: mergedGenMetadata,
        sessionTitle: mergedTitle,
        workspacePath: mergedWorkspace,
        entrypoint: mergedEntrypoint,
        toolsUsed: mergedToolsUsed
      };
      if (incrementalMemCache.size > 24) incrementalMemCache.clear();
      incrementalMemCache.set(cacheFile, updatedCachePayload);
      if (!isReadOnly) {
        try {
          atomicWriteFileSync(cacheFile, JSON.stringify(updatedCachePayload), { encoding: 'utf8' });
        } catch (err) {
          noteSuppressed('jsonl-parser:writeAppendedCache', err);
        }
      }
      return {
        schemaRev: SCHEMA_REV,
        attributionSchemaRev: ATTRIBUTION_SCHEMA_REV,
        steps: allSteps,
        filePath,
        lastByteOffset: nextByteOffset,
        prefixSha256: currentPrefixSha256,
        rewindDetected,
        claudeDag: cached.claudeDag || null,
        genMetadata: mergedGenMetadata,
        sessionTitle: mergedTitle,
        workspacePath: mergedWorkspace,
        entrypoint: mergedEntrypoint,
        toolsUsed: mergedToolsUsed
      };
    }
    if (!newContent) {
      return {
        schemaRev: SCHEMA_REV,
        attributionSchemaRev: ATTRIBUTION_SCHEMA_REV,
        steps: cached.steps,
        filePath,
        lastByteOffset: cached.lastByteOffset,
        prefixSha256: currentPrefixSha256,
        rewindDetected: false,
        claudeDag: cached.claudeDag || null,
        genMetadata: cached.genMetadata || null,
        sessionTitle: cached.sessionTitle || '',
        workspacePath: cached.workspacePath || '',
        entrypoint: cached.entrypoint || null,
        toolsUsed: Array.isArray(cached.toolsUsed) ? cached.toolsUsed : []
      };
    }
  }

  const rawTail = actualOpts?.tailBytes;
  const tailBytes =
    rawTail === 0 || rawTail === null || rawTail === Infinity
      ? 0
      : Number.isFinite(Number(rawTail)) && Number(rawTail) > 0
        ? Number(rawTail)
        : DEFAULT_CLAUDE_TAIL_BYTES;
  const tailStart = tailBytes > 0 && stat.size > tailBytes ? Math.max(0, stat.size - tailBytes) : 0;
  let rawContent = readSliceUtf8FromFd(filePath, tailStart, stat.size);
  let headMeta = null;
  if (tailStart > 0) {
    try {
      const headSlice = readSliceUtf8FromFd(filePath, 0, Math.min(16_384, tailStart));
      headMeta = parseClaudeCodeJsonl(headSlice);
    } catch {
      headMeta = null;
    }
    const nlIdx = rawContent.indexOf('\n');
    if (nlIdx !== -1) {
      rawContent = rawContent.slice(nlIdx + 1);
    }
  }

  const parsedClaude = parseClaudeCodeJsonl(rawContent);
  if (headMeta) {
    if (!parsedClaude.workspacePath && headMeta.workspacePath) {
      parsedClaude.workspacePath = headMeta.workspacePath;
    }
    if (!parsedClaude.entrypoint && headMeta.entrypoint) {
      parsedClaude.entrypoint = headMeta.entrypoint;
    }
    if (!parsedClaude.sessionTitle && headMeta.sessionTitle) {
      parsedClaude.sessionTitle = headMeta.sessionTitle;
    }
  }
  const finalRewind = rewindDetected || Boolean(parsedClaude.rewindDetected);
  const updatedCachePayload = {
    schemaRev: SCHEMA_REV,
    attributionSchemaRev: ATTRIBUTION_SCHEMA_REV,
    filePath,
    prefixSha256: currentPrefixSha256,
    lastByteOffset: stat.size,
    mtimeMs: stat.mtimeMs,
    steps: parsedClaude.steps,
    rewindDetected: finalRewind,
    claudeDag: parsedClaude.claudeDag,
    genMetadata: parsedClaude.genMetadata,
    sessionTitle: parsedClaude.sessionTitle,
    workspacePath: parsedClaude.workspacePath,
    entrypoint: parsedClaude.entrypoint,
    toolsUsed: parsedClaude.toolsUsed
  };
  if (incrementalMemCache.size > 24) incrementalMemCache.clear();
  incrementalMemCache.set(cacheFile, updatedCachePayload);
  if (!isReadOnly) {
    try {
      atomicWriteFileSync(cacheFile, JSON.stringify(updatedCachePayload), { encoding: 'utf8' });
    } catch (err) {
      noteSuppressed('jsonl-parser:writeFullCache', err);
    }
  }

  return {
    schemaRev: SCHEMA_REV,
    attributionSchemaRev: ATTRIBUTION_SCHEMA_REV,
    steps: parsedClaude.steps,
    filePath,
    lastByteOffset: stat.size,
    prefixSha256: currentPrefixSha256,
    rewindDetected: finalRewind,
    claudeDag: parsedClaude.claudeDag,
    genMetadata: parsedClaude.genMetadata,
    sessionTitle: parsedClaude.sessionTitle,
    workspacePath: parsedClaude.workspacePath,
    entrypoint: parsedClaude.entrypoint,
    toolsUsed: parsedClaude.toolsUsed
  };
}

export default {
  SCHEMA_REV,
  ATTRIBUTION_SCHEMA_REV,
  DEFAULT_CLAUDE_TAIL_BYTES,
  stitchClaudeCodeDag,
  discoverClaudeCodeSessions,
  parseClaudeCodeJsonl,
  parseTranscriptIncremental
};
