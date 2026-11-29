/**
 * @file src/proxy/burnoff-proxy.mjs
 * Lightweight, zero-dependency local cache-preserving HTTP proxy (`burnoff proxy`).
 * Leaves system prompts and cached prefix blocks bit-exact while compressing oversized
 * uncached `tool_result` CLI outputs in the latest turn using deterministic inline filters.
 */

import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';
import { applyDeterministicCliFilter } from '../guards/cli-output-filters.mjs';

/**
 * Transforms an Anthropic/OpenAI-style JSON request payload without mutating `system` or
 * any message block carrying `cache_control` (preserving KV-cache prefixes bit-for-bit).
 */
export function transformProxyRequestBody(payload, options = {}) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.messages) || payload.messages.length === 0) {
    return { body: payload, compressedBlocks: 0, savedTokens: 0 };
  }

  const lastMsgIdx = payload.messages.length - 1;
  const lastMsg = payload.messages[lastMsgIdx];
  if (!lastMsg || lastMsg.role !== 'user' || !Array.isArray(lastMsg.content)) {
    return { body: payload, compressedBlocks: 0, savedTokens: 0 };
  }

  let compressedBlocks = 0;
  let savedTokens = 0;
  const commandHint = String(options.defaultCommandHint || 'pytest');

  const nextContent = lastMsg.content.map((block) => {
    if (!block || typeof block !== 'object') return block;
    // Never mutate any block carrying cache_control
    if (block.cache_control) return block;
    if (block.type !== 'tool_result' || typeof block.content !== 'string' || block.content.length < 512) {
      return block;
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
    compressedBlocks += 1;
    savedTokens += filtered.savedTokens;
    return {
      ...block,
      content: filtered.output
    };
  });

  if (compressedBlocks === 0) {
    return { body: payload, compressedBlocks: 0, savedTokens: 0 };
  }

  const nextMessages = [...payload.messages];
  nextMessages[lastMsgIdx] = { ...lastMsg, content: nextContent };
  return {
    body: { ...payload, messages: nextMessages },
    compressedBlocks,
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
          const transformed = transformProxyRequestBody(parsed, options);
          if (transformed.compressedBlocks > 0) {
            forwardBody = Buffer.from(JSON.stringify(transformed.body), 'utf8');
          }
        } catch {
          // ignore: invalid JSON passes through untouched (fail-open)
        }
      }

      const forwardHeaders = { ...req.headers };
      forwardHeaders.host = parsedTarget.host;
      if (forwardBody !== rawBody) {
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
