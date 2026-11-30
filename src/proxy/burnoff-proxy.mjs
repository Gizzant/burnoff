/**
 * @file src/proxy/burnoff-proxy.mjs
 * Lightweight, zero-dependency local cache-preserving HTTP proxy (`burnoff proxy`).
 * Leaves system prompts and cached prefix blocks bit-exact while compressing oversized
 * uncached `tool_result` CLI outputs in the latest turn using deterministic inline filters.
 */

import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';
import { applyDeterministicCliFilter } from '../guards/cli-output-filters.mjs';

const DEFAULT_MAX_HISTORY_ENTRIES = 1024;

function hashText(str = '') {
  return crypto.createHash('sha256').update(String(str), 'utf8').digest('hex');
}

function deleteHeaderCaseInsensitive(headers, targetLower) {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === targetLower) {
      delete headers[key];
    }
  }
}

/**
 * Transforms an Anthropic/OpenAI-style JSON request payload without mutating `system` or
 * any previously un-transformed `cache_control` block, while replaying prior proxy
 * compressions by `tool_use_id` + `rawHash` so cached multi-turn prefixes stay byte-exact.
 */
export function transformProxyRequestBody(payload, options = {}) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.messages) || payload.messages.length === 0) {
    return { body: payload, compressedBlocks: 0, replayedBlocks: 0, savedTokens: 0 };
  }

  const compressedHistory = options.compressedHistory instanceof Map ? options.compressedHistory : null;
  const maxHistoryEntries =
    Number.isInteger(options.maxHistoryEntries) && options.maxHistoryEntries > 0
      ? options.maxHistoryEntries
      : DEFAULT_MAX_HISTORY_ENTRIES;
  const lastMsgIdx = payload.messages.length - 1;
  const commandHint = String(options.defaultCommandHint || 'pytest');

  let compressedBlocks = 0;
  let replayedBlocks = 0;
  let savedTokens = 0;
  let anyMessageChanged = false;

  const nextMessages = payload.messages.map((msg, msgIdx) => {
    if (!msg || msg.role !== 'user' || !Array.isArray(msg.content)) {
      return msg;
    }

    const isLatestMsg = msgIdx === lastMsgIdx;
    let msgChanged = false;

    const nextContent = msg.content.map((block) => {
      if (!block || typeof block !== 'object' || block.type !== 'tool_result' || typeof block.content !== 'string') {
        return block;
      }

      const toolUseId = typeof block.tool_use_id === 'string' && block.tool_use_id ? block.tool_use_id : '';
      if (!isLatestMsg) {
        if (!compressedHistory || !toolUseId) return block;
        const prior = compressedHistory.get(toolUseId);
        if (!prior || prior.rawHash !== hashText(block.content)) return block;
        replayedBlocks += 1;
        msgChanged = true;
        return {
          ...block,
          content: prior.compressed
        };
      }

      // Never mutate a latest-turn block explicitly pinned with cache_control
      if (block.cache_control) return block;
      if (block.content.length < 512) return block;

      const rawHash = compressedHistory && toolUseId ? hashText(block.content) : null;
      if (compressedHistory && toolUseId) {
        const prior = compressedHistory.get(toolUseId);
        if (prior && prior.rawHash === rawHash) {
          replayedBlocks += 1;
          savedTokens += Number(prior.savedTokens || 0);
          msgChanged = true;
          return {
            ...block,
            content: prior.compressed
          };
        }
      }

      const inferredCmd =
        /\bFAILED\b.*::|collected \d+ items/i.test(block.content)
          ? 'pytest'
          : /\bCompiling\b|\berror\[E\d+\]|\btest .* \.\.\. ok\b/i.test(block.content)
            ? 'cargo test'
            : /^[✔✓✖]\s+/m.test(block.content)
              ? 'node --test'
              : /^diff --git /m.test(block.content)
                ? 'git diff'
                : commandHint;

      const filtered = applyDeterministicCliFilter(inferredCmd, block.content, {
        minSavedTokens: Number(options.minSavedTokens ?? 60)
      });
      if (!filtered.applied || filtered.savedTokens <= 0) {
        return block;
      }

      if (compressedHistory && toolUseId) {
        if (!compressedHistory.has(toolUseId) && compressedHistory.size >= maxHistoryEntries) {
          const oldestKey = compressedHistory.keys().next().value;
          compressedHistory.delete(oldestKey);
        }
        compressedHistory.set(toolUseId, {
          rawHash,
          compressed: filtered.output,
          savedTokens: filtered.savedTokens
        });
      }

      compressedBlocks += 1;
      savedTokens += filtered.savedTokens;
      msgChanged = true;
      return {
        ...block,
        content: filtered.output
      };
    });

    if (!msgChanged) return msg;
    anyMessageChanged = true;
    return { ...msg, content: nextContent };
  });

  if (!anyMessageChanged) {
    return { body: payload, compressedBlocks: 0, replayedBlocks: 0, savedTokens: 0 };
  }

  return {
    body: { ...payload, messages: nextMessages },
    compressedBlocks,
    replayedBlocks,
    savedTokens
  };
}

/**
 * Creates a local HTTP proxy server forwarding requests to `targetUrl` (default `https://api.anthropic.com`).
 */
export function createBurnoffProxyServer(options = {}) {
  const targetUrl = String(options.targetUrl || 'https://api.anthropic.com').replace(/\/+$/, '');
  const parsedTarget = new URL(targetUrl);
  const enableFilters = options.enableInlineCliFilters !== false;
  const compressedHistory =
    options.compressedHistory instanceof Map ? options.compressedHistory : new Map();

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      let forwardBody = rawBody;
      const contentType = String(req.headers['content-type'] || '');

      if (enableFilters && req.method === 'POST' && /application\/json/i.test(contentType) && rawBody.length > 0) {
        try {
          const parsed = JSON.parse(rawBody.toString('utf8'));
          const transformed = transformProxyRequestBody(parsed, { ...options, compressedHistory });
          if (transformed.compressedBlocks > 0 || transformed.replayedBlocks > 0) {
            forwardBody = Buffer.from(JSON.stringify(transformed.body), 'utf8');
          }
        } catch {
          // ignore: invalid JSON passes through untouched (fail-open)
        }
      }

      const forwardHeaders = { ...req.headers };
      forwardHeaders.host = parsedTarget.host;
      const hadTransferEncoding = Object.keys(forwardHeaders).some(
        (k) => k.toLowerCase() === 'transfer-encoding'
      );
      if (forwardBody !== rawBody || hadTransferEncoding) {
        deleteHeaderCaseInsensitive(forwardHeaders, 'transfer-encoding');
        deleteHeaderCaseInsensitive(forwardHeaders, 'content-length');
        forwardHeaders['content-length'] = String(forwardBody.length);
      }

      const transport = parsedTarget.protocol === 'https:' ? https : http;
      const upstreamReq = transport.request(
        {
          protocol: parsedTarget.protocol,
          hostname: parsedTarget.hostname,
          port: parsedTarget.port || (parsedTarget.protocol === 'https:' ? 443 : 80),
          path: `${parsedTarget.pathname.replace(/\/$/, '')}${req.url}`,
          method: req.method,
          headers: forwardHeaders
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
          upstreamRes.pipe(res);
        }
      );

      upstreamReq.on('error', (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
        }
        res.end(JSON.stringify({ error: 'burnoff_proxy_upstream_error', message: err?.message || String(err) }));
      });
      upstreamReq.end(forwardBody);
    });
  });

  return server;
}

export default {
  transformProxyRequestBody,
  createBurnoffProxyServer
};
