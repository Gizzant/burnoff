/**
 * @file src/ipc/http-server.mjs
 * Opt-in hardened localhost (`127.0.0.1`) HTTP hook endpoint server for Claude Code HTTP hooks.
 * Enforces exact Host, no browser Origin/cross-site Sec-Fetch-Site, constant-time Bearer token auth,
 * strict `application/json` Content-Type, and a 2 MiB body cap. Zero external dependencies.
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getBurnoffRunDir, getWorkspaceHash } from '../config/paths.mjs';
import { atomicWriteFileSync } from '../storage/atomic-io.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';
import { recordHookFire } from '../storage/fire-log.mjs';
import { runPreToolUseHook } from '../guards/pre-tool-engine.mjs';
import { runPostToolUseHook } from '../guards/post-tool-engine.mjs';
import { runUserPromptSubmitHook } from '../guards/prompt-guard.mjs';

export const HTTP_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const CLAUDE_HTTP_ON_FAILURE_MIN_VERSION = '2.1.295';

const HOOK_ROUTES = new Set([
  '/hooks/pre-tool-use',
  '/hooks/post-tool-use',
  '/hooks/post-tool-use-failure',
  '/hooks/user-prompt-submit'
]);

/**
 * Resolves `<BURNOFF_HOME>/run/http-token-<wsHash>.key` for a workspace.
 * @param {{ cwd?: string, homeDir?: string | null }} [options]
 */
export function resolveHttpTokenPath(options = {}) {
  const runDir = getBurnoffRunDir(options.homeDir || null);
  const wsHash = getWorkspaceHash(options.cwd || process.cwd());
  return path.join(runDir, `http-token-${wsHash}.key`);
}

/**
 * Resolves `<BURNOFF_HOME>/run/http-<wsHash>.json` marker path for a workspace.
 * @param {{ cwd?: string, homeDir?: string | null }} [options]
 */
export function resolveHttpMarkerPath(options = {}) {
  const runDir = getBurnoffRunDir(options.homeDir || null);
  const wsHash = getWorkspaceHash(options.cwd || process.cwd());
  return path.join(runDir, `http-${wsHash}.json`);
}

/**
 * Derives a deterministic loopback port in `[49152, 59151]` from the workspace path hash.
 * @param {string} [cwd]
 */
export function deriveDefaultHttpPort(cwd = process.cwd()) {
  const wsHash = getWorkspaceHash(cwd);
  return 49152 + (parseInt(wsHash.slice(0, 4), 16) % 10000);
}

/**
 * Reads the per-install HTTP Bearer token if present and valid (>= 32 hex/UTF-8 chars).
 * @param {{ cwd?: string, homeDir?: string | null }} [options]
 */
export function readInstallHttpToken(options = {}) {
  const tokenPath = resolveHttpTokenPath(options);
  try {
    if (!fs.existsSync(tokenPath)) return null;
    if (process.platform !== 'win32') {
      const st = fs.statSync(tokenPath);
      if ((typeof process.getuid === 'function' && st.uid !== process.getuid()) || (st.mode & 0o077) !== 0) {
        return null;
      }
    }
    const token = fs.readFileSync(tokenPath, 'utf8').trim();
    return token.length >= 32 ? token : null;
  } catch (err) {
    noteSuppressed('ipc:http_read_token', err);
    return null;
  }
}

/**
 * Reads or atomically creates the per-install 32-byte (64 hex chars) HTTP Bearer token (`mode: 0o600`).
 * @param {{ cwd?: string, homeDir?: string | null }} [options]
 */
export function getOrCreateInstallHttpToken(options = {}) {
  const existing = readInstallHttpToken(options);
  if (existing) return existing;
  const tokenPath = resolveHttpTokenPath(options);
  const token = crypto.randomBytes(32).toString('hex');
  atomicWriteFileSync(tokenPath, `${token}\n`, { encoding: 'utf8', mode: 0o600, dirMode: 0o700 });
  return token;
}

/**
 * Reads `<BURNOFF_HOME>/run/http-<wsHash>.json` if present and valid.
 * @param {{ cwd?: string, homeDir?: string | null }} [options]
 */
export function readHttpDaemonMarker(options = {}) {
  const markerPath = resolveHttpMarkerPath(options);
  try {
    if (!fs.existsSync(markerPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    noteSuppressed('ipc:http_read_marker', err);
    return null;
  }
}

/**
 * Atomically writes `<BURNOFF_HOME>/run/http-<wsHash>.json` (`mode: 0o600`).
 */
export function writeHttpDaemonMarker({ cwd, homeDir = null, pid = process.pid, port, startedAt = Date.now() }) {
  const markerPath = resolveHttpMarkerPath({ cwd, homeDir });
  atomicWriteFileSync(
    markerPath,
    JSON.stringify({ pid, host: '127.0.0.1', port, startedAt, protocolVersion: 2 }) + '\n',
    { encoding: 'utf8', mode: 0o600, dirMode: 0o700 }
  );
  return markerPath;
}

function sendJsonResponse(res, statusCode, bodyObjOrText, closeAfterFlush = false) {
  if (res.writableEnded || res.destroyed) return;
  const payload = typeof bodyObjOrText === 'string' ? bodyObjOrText : JSON.stringify(bodyObjOrText ?? {});
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    ...(closeAfterFlush ? { Connection: 'close' } : {})
  });
  res.end(payload, () => {
    if (closeAfterFlush && res.socket && !res.socket.destroyed) {
      res.socket.destroy();
    }
  });
}

function constantTimeTokenMatch(expectedToken, candidateToken) {
  if (typeof expectedToken !== 'string' || !expectedToken) return false;
  if (typeof candidateToken !== 'string' || !candidateToken) return false;
  const a = Buffer.from(expectedToken, 'utf8');
  const b = Buffer.from(candidateToken, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Hardened `127.0.0.1`-only HTTP server for Claude Code HTTP hooks.
 */
export class BurnoffHttpHookServer {
  constructor(options = {}) {
    if (typeof options.authToken !== 'string' || !options.authToken.trim()) {
      throw new Error('BurnoffHttpHookServer requires a non-empty authToken');
    }
    this.options = options;
    this.cwd = options.cwd ? path.resolve(String(options.cwd)) : process.cwd();
    this.homeDir = options.homeDir || null;
    this.requestedPort = Number.isInteger(Number(options.port)) ? Math.max(0, Number(options.port)) : 0;
    this.authToken = options.authToken.trim();
    this.enqueueSessionTask =
      typeof options.enqueueSessionTask === 'function' ? options.enqueueSessionTask : async (_sid, fn) => fn();
    this.runPre = typeof options.runPre === 'function' ? options.runPre : runPreToolUseHook;
    this.runPost = typeof options.runPost === 'function' ? options.runPost : runPostToolUseHook;
    this.runPrompt = typeof options.runPrompt === 'function' ? options.runPrompt : runUserPromptSubmitHook;
    this.onActivity = typeof options.onActivity === 'function' ? options.onActivity : () => {};
    this.server = null;
    this.boundPort = 0;
    this.startedAt = null;
    this.requestCount = 0;
    this._closePromise = null;
  }

  _isAllowedHostHeader(hostHeader) {
    const raw = String(hostHeader || '')
      .trim()
      .toLowerCase();
    if (!raw || !this.boundPort) return false;
    return raw === `127.0.0.1:${this.boundPort}` || raw === `localhost:${this.boundPort}`;
  }

  _hasForbiddenBrowserHeaders(headers = {}) {
    if (headers.origin !== undefined) return true;
    const secFetch = headers['sec-fetch-site'];
    if (secFetch !== undefined && String(secFetch).trim().toLowerCase() !== 'none') {
      return true;
    }
    return false;
  }

  _hasValidBearerHeader(authHeader) {
    const raw = String(authHeader || '').trim();
    const match = raw.match(/^Bearer\s+(.+)$/i);
    if (!match) return false;
    return constantTimeTokenMatch(this.authToken, match[1].trim());
  }

  _readJsonBody(req) {
    return new Promise((resolve) => {
      const contentType = String(req.headers['content-type'] || '')
        .trim()
        .toLowerCase();
      if (!contentType.startsWith('application/json')) {
        resolve({ status: 415, error: 'Content-Type must be application/json' });
        return;
      }

      const chunks = [];
      let totalBytes = 0;
      let settled = false;
      const done = (out) => {
        if (settled) return;
        settled = true;
        resolve(out);
      };

      req.on('data', (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > HTTP_MAX_BODY_BYTES) {
          done({ status: 413, error: 'Payload too large' });
          return;
        }
        chunks.push(buf);
      });

      req.on('end', () => {
        if (settled) return;
        const rawText = Buffer.concat(chunks).toString('utf8').trim();
        if (!rawText) {
          done({ status: 200, body: {} });
          return;
        }
        try {
          const parsed = JSON.parse(rawText);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            done({ status: 400, error: 'JSON body must be an object' });
            return;
          }
          done({ status: 200, body: parsed });
        } catch (err) {
          noteSuppressed('ipc:http_parse_json_body', err);
          done({ status: 400, error: 'Invalid JSON body' });
        }
      });

      req.on('error', (err) => {
        noteSuppressed('ipc:http_req_stream_error', err);
        done({ status: 400, error: 'Request stream error' });
      });

      req.on('aborted', () => {
        done({ status: 499, error: 'Client aborted request' });
      });

      req.on('close', () => {
        if (!req.complete) {
          done({ status: 499, error: 'Client closed request' });
        }
      });
    });
  }

  _buildHookOpts(payload = {}) {
    return {
      persistState: true,
      client: 'claude-code',
      ...(payload.cwd ? {} : { cwd: this.cwd }),
      ...(this.homeDir ? { homeDir: this.homeDir } : {})
    };
  }

  async _handleHookRoute(pathname, payload) {
    const sessionId = String(payload.session_id || payload.sessionId || payload.conversationId || 'default');
    const hookOpts = this._buildHookOpts(payload);

    if (pathname === '/hooks/pre-tool-use') {
      const res = await this.enqueueSessionTask(sessionId, async () => this.runPre(payload, hookOpts));
      if (res && (res.exitCode === 2 || res.stdout)) {
        try {
          recordHookFire('PreToolUse', res, payload, hookOpts);
        } catch (err) {
          noteSuppressed('ipc:http_record_fire_pre', err);
        }
      }
      if (res?.exitCode === 2 || res?.verdict?.decision === 'deny') {
        const reason = String(res?.stderr || res?.verdict?.reason || 'Blocked by Burnoff guardrail').trim();
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: reason
          }
        };
      }
      if (typeof res?.stdout === 'string' && res.stdout.trim()) {
        return res.stdout;
      }
      return {};
    }

    if (pathname === '/hooks/post-tool-use' || pathname === '/hooks/post-tool-use-failure') {
      const normalizedPayload =
        pathname === '/hooks/post-tool-use-failure'
          ? {
              ...payload,
              hook_event_name: payload.hook_event_name || 'PostToolUseFailure',
              failed: true
            }
          : payload;
      const res = await this.enqueueSessionTask(sessionId, async () => this.runPost(normalizedPayload, hookOpts));
      if (res && res.stdout) {
        try {
          recordHookFire(
            pathname === '/hooks/post-tool-use-failure' ? 'PostToolUseFailure' : 'PostToolUse',
            res,
            normalizedPayload,
            hookOpts
          );
        } catch (err) {
          noteSuppressed('ipc:http_record_fire_post', err);
        }
      }
      if (typeof res?.stdout === 'string' && res.stdout.trim()) {
        return res.stdout;
      }
      return {};
    }

    const res = await this.enqueueSessionTask(sessionId, async () => this.runPrompt(payload, hookOpts));
    if (res?.exitCode === 2 || res?.verdict?.decision === 'deny' || res?.verdict?.decision === 'block') {
      const reason = String(res?.stderr || res?.verdict?.reason || 'Blocked by Burnoff guardrail').trim();
      return { decision: 'block', reason };
    }
    if (typeof res?.stdout === 'string' && res.stdout.trim()) {
      return res.stdout;
    }
    return {};
  }

  async _handleRequest(req, res) {
    if (!this._isAllowedHostHeader(req.headers?.host)) {
      sendJsonResponse(res, 403, { error: 'Forbidden host header' });
      return;
    }
    if (this._hasForbiddenBrowserHeaders(req.headers)) {
      sendJsonResponse(res, 403, { error: 'Cross-origin browser requests forbidden' });
      return;
    }
    if (!this._hasValidBearerHeader(req.headers?.authorization)) {
      sendJsonResponse(res, 401, { error: 'Unauthorized' });
      return;
    }

    const rawUrl = String(req.url || '/').split('?')[0];
    const method = String(req.method || 'GET').toUpperCase();

    if (rawUrl === '/health') {
      if (method !== 'GET') {
        sendJsonResponse(res, 405, { error: 'Method Not Allowed' });
        return;
      }
      this.requestCount += 1;
      this.onActivity();
      sendJsonResponse(res, 200, {
        ok: true,
        pid: process.pid,
        host: '127.0.0.1',
        port: this.boundPort,
        startedAt: this.startedAt,
        requestCount: this.requestCount,
        protocolVersion: 2
      });
      return;
    }

    if (!HOOK_ROUTES.has(rawUrl)) {
      sendJsonResponse(res, 404, { error: 'Not Found' });
      return;
    }
    if (method !== 'POST') {
      sendJsonResponse(res, 405, { error: 'Method Not Allowed' });
      return;
    }

    const bodyRes = await this._readJsonBody(req);
    if (bodyRes.status !== 200) {
      sendJsonResponse(res, bodyRes.status, { error: bodyRes.error }, bodyRes.status === 413);
      return;
    }

    this.requestCount += 1;
    this.onActivity();
    try {
      const out = await this._handleHookRoute(rawUrl, bodyRes.body);
      sendJsonResponse(res, 200, out);
    } catch (err) {
      noteSuppressed('ipc:http_handle_hook_error', err);
      sendJsonResponse(res, 500, { error: err?.message || 'Internal server error' });
    }
  }

  listen() {
    if (this.server) return Promise.resolve(this);
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        this._handleRequest(req, res).catch((err) => {
          noteSuppressed('ipc:http_unhandled_request', err);
          sendJsonResponse(res, 500, { error: 'Internal server error' });
        });
      });
      this.server.headersTimeout = 10_000;
      this.server.requestTimeout = 15_000;
      this.server.keepAliveTimeout = 5_000;
      const onBootErr = (err) => reject(err);
      this.server.once('error', onBootErr);
      this.server.listen(this.requestedPort, '127.0.0.1', () => {
        this.server.off('error', onBootErr);
        this.server.on('error', (err) => {
          noteSuppressed('ipc:http_server_error', err);
        });
        const addr = this.server.address();
        this.boundPort = typeof addr === 'object' && addr ? Number(addr.port) : this.requestedPort;
        this.startedAt = Date.now();
        resolve(this);
      });
    });
  }

  close() {
    if (this._closePromise) return this._closePromise;
    this._closePromise = new Promise((resolve) => {
      if (!this.server) {
        resolve(undefined);
        return;
      }
      const srv = this.server;
      this.server = null;
      if (typeof srv.closeAllConnections === 'function') {
        srv.closeAllConnections();
      }
      srv.close(() => resolve(undefined));
    });
    return this._closePromise;
  }
}

/**
 * Probes `GET http://127.0.0.1:<port>/health` with strict Bearer auth.
 * Returns `{ ok: true, ... }` or `null` when unreachable/unauthorized.
 * @param {{ port?: number, authToken?: string, timeoutMs?: number }} [opts]
 */
export function probeHttpDaemonHealth({ port = undefined, authToken = '', timeoutMs = 250 } = {}) {
  const portNum = Number(port);
  if (!Number.isInteger(portNum) || portNum <= 0 || !authToken) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = http.request(
      {
        host: '127.0.0.1',
        port: portNum,
        path: '/health',
        method: 'GET',
        timeout: Math.max(25, Number(timeoutMs || 250)),
        headers: {
          Host: `127.0.0.1:${portNum}`,
          Authorization: `Bearer ${authToken}`
        }
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (body.length < 32_768) body += chunk;
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            finish(null);
            return;
          }
          try {
            const parsed = JSON.parse(body);
            finish(parsed?.ok ? parsed : null);
          } catch (err) {
            noteSuppressed('ipc:http_probe_parse', err);
            finish(null);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      finish(null);
    });
    req.on('error', (err) => {
      noteSuppressed('ipc:http_probe_error', err);
      finish(null);
    });
    req.end();
  });
}

export default {
  HTTP_MAX_BODY_BYTES,
  CLAUDE_HTTP_ON_FAILURE_MIN_VERSION,
  resolveHttpTokenPath,
  resolveHttpMarkerPath,
  deriveDefaultHttpPort,
  readInstallHttpToken,
  getOrCreateInstallHttpToken,
  readHttpDaemonMarker,
  writeHttpDaemonMarker,
  BurnoffHttpHookServer,
  probeHttpDaemonHealth
};
