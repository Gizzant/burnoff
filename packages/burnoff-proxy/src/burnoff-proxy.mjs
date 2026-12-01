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
import { applyDeterministicCliFilter } from '../../../src/guards/cli-output-filters.mjs';

const DEFAULT_MAX_HISTORY_ENTRIES = 1024;
const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;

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

function inferCliCommandFromOutput(text, fallbackHint = '') {
  if (/\bFAILED\b.*::|collected \d+ items/i.test(text)) return 'pytest';
  if (/\bCompiling\b|\berror\[E\d+\]|\btest .* \.\.\. ok\b/i.test(text)) return 'cargo test';
  if (/^[✔✓✖]\s+/m.test(text)) return 'node --test';
  if (/^diff --git /m.test(text)) return 'git diff';
  return fallbackHint;
}

function transformToolResultText(text, historyKey, isLatestMsg, hasCacheControl, ctx) {
  const { compressedHistory, maxHistoryEntries, commandHint, minSavedTokens } = ctx;
  if (!isLatestMsg) {
    if (!compressedHistory || !historyKey) return { changed: false, text };
    const prior = compressedHistory.get(historyKey);
    if (!prior || prior.rawHash !== hashText(text)) return { changed: false, text };
    ctx.replayedBlocks += 1;
    return { changed: true, text: prior.compressed };
  }

  if (hasCacheControl || text.length < 512) return { changed: false, text };

  const rawHash = compressedHistory && historyKey ? hashText(text) : null;
  if (compressedHistory && historyKey) {
    const prior = compressedHistory.get(historyKey);
    if (prior && prior.rawHash === rawHash) {
      ctx.replayedBlocks += 1;
      ctx.savedTokens += Number(prior.savedTokens || 0);
      return { changed: true, text: prior.compressed };
    }
  }

  const inferredCmd = inferCliCommandFromOutput(text, commandHint);
  if (!inferredCmd) return { changed: false, text };

  const filtered = applyDeterministicCliFilter(inferredCmd, text, { minSavedTokens });
  if (!filtered.applied || filtered.savedTokens <= 0) {
    return { changed: false, text };
  }

  if (compressedHistory && historyKey) {
    if (!compressedHistory.has(historyKey) && compressedHistory.size >= maxHistoryEntries) {
      const oldestKey = compressedHistory.keys().next().value;
      compressedHistory.delete(oldestKey);
    }
    compressedHistory.set(historyKey, {
      rawHash,
      compressed: filtered.output,
      savedTokens: filtered.savedTokens
    });
  }

  ctx.compressedBlocks += 1;
  ctx.savedTokens += filtered.savedTokens;
  return { changed: true, text: filtered.output };
}

/**
 * Transforms an Anthropic-style JSON request payload without mutating `system` or
 * any previously un-transformed `cache_control` block, while replaying prior proxy
 * compressions by `tool_use_id` + `rawHash` so cached multi-turn prefixes stay byte-exact.
 */
export function transformProxyRequestBody(payload, options = {}) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.messages) || payload.messages.length === 0) {
    return { body: payload, compressedBlocks: 0, replayedBlocks: 0, savedTokens: 0 };
  }

  const ctx = {
    compressedHistory: options.compressedHistory instanceof Map ? options.compressedHistory : null,
    maxHistoryEntries:
      Number.isInteger(options.maxHistoryEntries) && options.maxHistoryEntries > 0
        ? options.maxHistoryEntries
        : DEFAULT_MAX_HISTORY_ENTRIES,
    commandHint: options.defaultCommandHint ? String(options.defaultCommandHint) : '',
    minSavedTokens: Number(options.minSavedTokens ?? 60),
    compressedBlocks: 0,
    replayedBlocks: 0,
    savedTokens: 0
  };
  const lastMsgIdx = payload.messages.length - 1;
  let anyMessageChanged = false;

  const nextMessages = payload.messages.map((msg, msgIdx) => {
    if (!msg || msg.role !== 'user' || !Array.isArray(msg.content)) {
      return msg;
    }

    const isLatestMsg = msgIdx === lastMsgIdx;
    let msgChanged = false;

    const nextContent = msg.content.map((block) => {
      if (!block || typeof block !== 'object' || block.type !== 'tool_result') {
        return block;
      }

      const toolUseId = typeof block.tool_use_id === 'string' && block.tool_use_id ? block.tool_use_id : '';
      if (typeof block.content === 'string') {
        const res = transformToolResultText(
          block.content,
          toolUseId,
          isLatestMsg,
          Boolean(block.cache_control),
          ctx
        );
        if (!res.changed) return block;
        msgChanged = true;
        return { ...block, content: res.text };
      }

      if (Array.isArray(block.content)) {
        let blockChanged = false;
        const nextItems = block.content.map((item, itemIdx) => {
          if (!item || typeof item !== 'object' || item.type !== 'text' || typeof item.text !== 'string') {
            return item;
          }
          const historyKey = toolUseId ? `${toolUseId}#${itemIdx}` : '';
          const res = transformToolResultText(
            item.text,
            historyKey,
            isLatestMsg,
            Boolean(block.cache_control || item.cache_control),
            ctx
          );
          if (!res.changed) return item;
          blockChanged = true;
          return { ...item, text: res.text };
        });
        if (!blockChanged) return block;
        msgChanged = true;
        return { ...block, content: nextItems };
      }

      return block;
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
    compressedBlocks: ctx.compressedBlocks,
    replayedBlocks: ctx.replayedBlocks,
    savedTokens: ctx.savedTokens
  };
}

/**
 * Creates a local HTTP proxy server forwarding requests to `targetUrl` (default `https://api.anthropic.com`).
 */
export function createBurnoffProxyServer(options = {}) {
  const targetUrl = String(options.targetUrl || 'https://api.anthropic.com').replace(/\/+$/, '');
  const parsedTarget = new URL(targetUrl);
  const enableFilters = options.enableInlineCliFilters !== false;
  const maxBodyBytes = Number(options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
  const compressedHistory =
    options.compressedHistory instanceof Map ? options.compressedHistory : new Map();

  const server = http.createServer((req, res) => {
    const chunks = [];
    let totalBytes = 0;
    let tooLarge = false;
    let clientAborted = false;
    let upstreamReq = null;

    const abortUpstream = () => {
      if (upstreamReq && !upstreamReq.destroyed) {
        upstreamReq.destroy();
      }
    };

    req.on('close', () => {
      if (!req.complete) {
        clientAborted = true;
        abortUpstream();
      }
    });
    res.on('close', () => {
      if (!res.writableEnded) {
        abortUpstream();
      }
    });

    req.on('data', (c) => {
      if (tooLarge || clientAborted) return;
      totalBytes += c.length;
      if (Number.isFinite(maxBodyBytes) && maxBodyBytes > 0 && totalBytes > maxBodyBytes) {
        tooLarge = true;
        if (!res.headersSent) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'burnoff_proxy_payload_too_large', maxBodyBytes }));
        } else if (!res.writableEnded) {
          res.end();
        }
        req.destroy();
        return;
      }
      chunks.push(c);
    });

    req.on('end', () => {
      if (tooLarge || clientAborted) return;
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
      upstreamReq = transport.request(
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
          upstreamRes.on('error', () => {
            if (!res.writableEnded) res.end();
          });
          upstreamRes.pipe(res);
        }
      );

      upstreamReq.on('error', (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: 'burnoff_proxy_upstream_error',
              message: err?.message || String(err)
            })
          );
        } else if (!res.writableEnded) {
          res.end();
        }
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
