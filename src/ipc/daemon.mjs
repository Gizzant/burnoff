/**
 * @file src/ipc/daemon.mjs
 * Warm Burnoff Local Micro-IPC Daemon (`daemon.ping`, `daemon.stop`,
 * `hook.claude.preToolUse`, `hook.claude.postToolUse`).
 * Zero HTTP/WebView server, zero external dependencies.
 */

import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  resolveIpcPath,
  computeResponseMac,
  formatJsonRpcResponse,
  formatJsonRpcError,
  JsonRpcStreamParser,
  JSON_RPC_ERRORS
} from './protocol.mjs';
import { runPreToolUseHook } from '../guards/pre-tool-engine.mjs';
import { runPostToolUseHook } from '../guards/post-tool-engine.mjs';
import { runUserPromptSubmitHook } from '../guards/prompt-guard.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';
import { resolveFastDaemonMarkerPath } from './fast-client.mjs';
import { BurnoffHttpHookServer, getOrCreateInstallHttpToken, writeHttpDaemonMarker } from './http-server.mjs';

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_RECENT_SESSIONS = 128;

function resolveIdleTimeoutMs(options = {}) {
  const raw =
    options.idleTimeoutMs ??
    (process.env.BURNOFF_DAEMON_IDLE_MS !== undefined ? Number(process.env.BURNOFF_DAEMON_IDLE_MS) : undefined);
  if (raw === undefined || raw === null || Number.isNaN(Number(raw))) {
    return DEFAULT_IDLE_TIMEOUT_MS;
  }
  return Math.max(0, Number(raw));
}

export class BurnoffDaemon {
  constructor(options = {}) {
    this.options = options;
    this.ipcPath = resolveIpcPath(options);
    this.markerPath = null;
    this.httpMarkerPath = null;
    this.httpEnabled = Boolean(options.http);
    this.httpPort = Number.isInteger(Number(options.httpPort)) ? Math.max(0, Number(options.httpPort)) : 0;
    this.httpToken = typeof options.httpToken === 'string' && options.httpToken ? options.httpToken : null;
    this.httpServer = null;
    this.authToken = typeof options.authToken === 'string' && options.authToken ? options.authToken : null;
    this.server = null;
    this.methods = new Map();
    this.activeSockets = new Set();
    this.sessionQueues = new Map();
    this.recentSessions = new Map();
    this.startedAt = null;
    this.lastActivityAt = null;
    this.idleTimeoutMs = resolveIdleTimeoutMs(options);
    this._idleTimer = null;
    this._exitCleanupHandler = null;
    this._closePromise = null;
    this._closedResolvers = [];
    this.requestCount = 0;

    this._registerDefaultMethods();
  }

  waitForClose() {
    if (!this.server && !this._closePromise && this.startedAt) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this._closedResolvers.push(resolve);
    });
  }

  _notifyClosedWaiters() {
    const waiters = this._closedResolvers.splice(0, this._closedResolvers.length);
    for (const resolve of waiters) {
      try {
        resolve();
      } catch (err) {
        noteSuppressed('ipc:daemon_close_waiter', err);
      }
    }
  }

  _writeSocketSafe(socket, payload, onFlushed = null) {
    if (!socket || socket.destroyed || !socket.writable) {
      if (typeof onFlushed === 'function') setImmediate(onFlushed);
      return;
    }
    try {
      socket.write(payload, () => {
        if (typeof onFlushed === 'function') onFlushed();
      });
    } catch (err) {
      noteSuppressed('ipc:daemon_socket_write', err);
      if (typeof onFlushed === 'function') setImmediate(onFlushed);
    }
  }

  _hasValidAuthToken(candidate) {
    if (!this.authToken) return true;
    if (typeof candidate !== 'string' || !candidate) return false;
    const expectedBuf = Buffer.from(this.authToken, 'utf8');
    const candidateBuf = Buffer.from(candidate, 'utf8');
    if (expectedBuf.length !== candidateBuf.length) return false;
    return crypto.timingSafeEqual(candidateBuf, expectedBuf);
  }

  _cleanupRunFilesSync() {
    if (this.markerPath) {
      try {
        if (fs.existsSync(this.markerPath)) {
          fs.unlinkSync(this.markerPath);
        }
      } catch (err) {
        noteSuppressed('ipc:daemon_unlink_marker', err);
      }
      this.markerPath = null;
    }
    if (this.httpMarkerPath) {
      try {
        if (fs.existsSync(this.httpMarkerPath)) {
          fs.unlinkSync(this.httpMarkerPath);
        }
      } catch (err) {
        noteSuppressed('ipc:daemon_unlink_http_marker', err);
      }
      this.httpMarkerPath = null;
    }
    if (process.platform !== 'win32' && this.ipcPath) {
      try {
        if (fs.existsSync(this.ipcPath)) {
          fs.unlinkSync(this.ipcPath);
        }
      } catch (err) {
        noteSuppressed('ipc:daemon_unlink_socket', err);
      }
    }
  }

  _attachProcessCleanupHandlers() {
    if (this._exitCleanupHandler) return;
    const onExit = () => this._cleanupRunFilesSync();
    process.on('exit', onExit);
    this._exitCleanupHandler = onExit;
  }

  _detachProcessCleanupHandlers() {
    if (!this._exitCleanupHandler) return;
    process.off('exit', this._exitCleanupHandler);
    this._exitCleanupHandler = null;
  }

  _armIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
    if (!this.server || !Number.isFinite(this.idleTimeoutMs) || this.idleTimeoutMs <= 0) {
      return;
    }
    const checkDelay = Math.max(50, Math.min(this.idleTimeoutMs, 60_000));
    this._idleTimer = setTimeout(() => {
      this._idleTimer = null;
      if (!this.server) return;
      const idleElapsed = Date.now() - Number(this.lastActivityAt || this.startedAt || Date.now());
      if (idleElapsed >= this.idleTimeoutMs && this.sessionQueues.size === 0) {
        this.close().catch((err) => {
          void err; // ignore: best-effort idle daemon shutdown
        });
        return;
      }
      this._armIdleTimer();
    }, checkDelay);
    if (typeof this._idleTimer.unref === 'function') {
      this._idleTimer.unref();
    }
  }

  _touchActivity() {
    this.lastActivityAt = Date.now();
    this._armIdleTimer();
  }

  _touchSessionLru(sid) {
    if (this.recentSessions.has(sid)) {
      this.recentSessions.delete(sid);
    } else if (this.recentSessions.size >= MAX_RECENT_SESSIONS) {
      const oldest = this.recentSessions.keys().next().value;
      if (oldest !== undefined) this.recentSessions.delete(oldest);
    }
    this.recentSessions.set(sid, Date.now());
  }

  /**
   * Serializes tasks per `sessionId` in FIFO order so concurrent hooks never race on state.
   */
  enqueueSessionTask(sessionId = 'default', taskFn) {
    if (typeof taskFn !== 'function') {
      return Promise.reject(new TypeError('enqueueSessionTask requires a function'));
    }
    const sid = String(sessionId || 'default');
    this._touchSessionLru(sid);
    const prev = this.sessionQueues.get(sid) || Promise.resolve();
    const next = prev.then(
      () => taskFn(),
      () => taskFn()
    );
    const tail = next
      .finally(() => {
        if (this.sessionQueues.get(sid) === tail) {
          this.sessionQueues.delete(sid);
        }
      })
      .catch(() => {});
    this.sessionQueues.set(sid, tail);
    return next;
  }

  _registerDefaultMethods() {
    this.registerMethod('daemon.ping', async () => ({
      pong: true,
      timestamp: Date.now(),
      startedAt: this.startedAt,
      lastActivityAt: this.lastActivityAt,
      idleTimeoutMs: this.idleTimeoutMs,
      requestCount: this.requestCount,
      activeSessions: this.recentSessions.size,
      httpPort: this.httpServer?.boundPort || null,
      platform: process.platform,
      pid: process.pid,
      ipcPath: this.ipcPath
    }));

    this.registerMethod('daemon.stop', async () => {
      return { stopping: true, pid: process.pid, _closeAfterFlush: true };
    });

    const handlePreToolUse = async (params = {}) => {
      const event = params.event || params.input || params || {};
      const sessionId = String(event.conversationId || event.session_id || event.sessionId || 'default');
      const baseOpts =
        this.options.cwd && !event.cwd ? { persistState: true, cwd: this.options.cwd } : { persistState: true };
      const hookOpts = {
        ...baseOpts,
        ...(params.client ? { client: params.client } : {}),
        ...(params.options || {})
      };

      return this.enqueueSessionTask(sessionId, async () => {
        const res = runPreToolUseHook(event, hookOpts);
        return { fullVerdict: true, ...res };
      });
    };

    const handlePostToolUse = async (params = {}) => {
      const event = params.event || params.input || params || {};
      const sessionId = String(event.conversationId || event.session_id || event.sessionId || 'default');
      const baseOpts =
        this.options.cwd && !event.cwd ? { persistState: true, cwd: this.options.cwd } : { persistState: true };
      const hookOpts = {
        ...baseOpts,
        ...(params.client ? { client: params.client } : {}),
        ...(params.options || {})
      };

      return this.enqueueSessionTask(sessionId, async () => {
        const res = runPostToolUseHook(event, hookOpts);
        return { fullVerdict: true, ...res };
      });
    };

    const handleUserPromptSubmit = async (params = {}) => {
      const event = params.event || params.input || params || {};
      const sessionId = String(event.conversationId || event.session_id || event.sessionId || 'default');
      const baseOpts =
        this.options.cwd && !event.cwd ? { persistState: true, cwd: this.options.cwd } : { persistState: true };
      const hookOpts = {
        ...baseOpts,
        ...(params.client ? { client: params.client } : {}),
        ...(params.options || {})
      };

      return this.enqueueSessionTask(sessionId, async () => {
        const res = runUserPromptSubmitHook(event, hookOpts);
        return { fullVerdict: true, ...res };
      });
    };

    this.registerMethod('hook.preToolUse', handlePreToolUse);
    this.registerMethod('hook.postToolUse', handlePostToolUse);
    this.registerMethod('hook.userPromptSubmit', handleUserPromptSubmit);
    this.registerMethod('hook.claude.preToolUse', handlePreToolUse);
    this.registerMethod('hook.claude.postToolUse', handlePostToolUse);
    this.registerMethod('hook.claude.userPromptSubmit', handleUserPromptSubmit);
  }

  registerMethod(name, handler) {
    if (typeof handler === 'function') {
      this.methods.set(String(name), handler);
    }
  }

  async _probeLivePosixSocket() {
    if (process.platform === 'win32') return;
    const dir = path.dirname(this.ipcPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(this.ipcPath)) return;

    const isLiveSocket = await new Promise((probeResolve) => {
      let done = false;
      const sock = net.connect(this.ipcPath);
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try {
          sock.destroy();
        } catch (err) {
          noteSuppressed('ipc:daemon_probe_timeout_destroy', err);
        }
        probeResolve(false);
      }, 50);
      sock.once('connect', () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          sock.end();
        } catch (err) {
          noteSuppressed('ipc:daemon_probe_connect_end', err);
        }
        probeResolve(true);
      });
      sock.once('error', () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        probeResolve(false);
      });
    });

    if (isLiveSocket) {
      /** @type {any} */
      const err = new Error(`Live Burnoff daemon already listening on ${this.ipcPath}`);
      err.code = 'EADDRINUSE';
      throw err;
    }
    try {
      fs.unlinkSync(this.ipcPath);
    } catch (err) {
      noteSuppressed('ipc:daemon_unlink_stale_socket', err);
    }
  }

  async _handleRpcMessage(msg, socket) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      this._writeSocketSafe(socket, formatJsonRpcError(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request'));
      return;
    }

    const id = msg.id !== undefined ? msg.id : null;
    if (!this._hasValidAuthToken(msg.authToken)) {
      this._writeSocketSafe(
        socket,
        formatJsonRpcError(id, JSON_RPC_ERRORS.INVALID_REQUEST, 'Unauthorized IPC request')
      );
      return;
    }
    const method = msg.method;
    if (!method || typeof method !== 'string') {
      this._writeSocketSafe(
        socket,
        formatJsonRpcError(id, JSON_RPC_ERRORS.INVALID_REQUEST, 'Missing or invalid method')
      );
      return;
    }

    const handler = this.methods.get(method);
    if (!handler) {
      this._writeSocketSafe(
        socket,
        formatJsonRpcError(id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`)
      );
      return;
    }

    this.requestCount += 1;
    this._touchActivity();
    try {
      const rawResult = await handler(msg.params || {}, socket, id);
      const closeAfterFlush = Boolean(rawResult && rawResult._closeAfterFlush);
      const result = closeAfterFlush ? { stopping: rawResult.stopping, pid: rawResult.pid } : rawResult;
      const mac = this.authToken ? computeResponseMac(this.authToken, id, msg.nonce, result) : null;
      const afterWrite = closeAfterFlush
        ? () => {
            this.close().catch((err) => {
              void err; // ignore: best-effort shutdown on daemon.stop
            });
          }
        : null;
      if (id !== null) {
        this._writeSocketSafe(socket, formatJsonRpcResponse(id, result, mac ? { responseMac: mac } : null), afterWrite);
      } else if (afterWrite) {
        setImmediate(afterWrite);
      }
    } catch (execErr) {
      if (id !== null) {
        this._writeSocketSafe(
          socket,
          formatJsonRpcError(id, JSON_RPC_ERRORS.INTERNAL_ERROR, execErr?.message || String(execErr))
        );
      }
    }
  }

  _handleSocketConnection(socket) {
    this.activeSockets.add(socket);
    const parser = new JsonRpcStreamParser(
      (msg) => this._handleRpcMessage(msg, socket),
      () => {
        this._writeSocketSafe(
          socket,
          formatJsonRpcError(null, JSON_RPC_ERRORS.PARSE_ERROR, 'Parse error: Invalid JSON')
        );
      }
    );
    socket.on('data', (chunk) => parser.feed(chunk));
    socket.on('error', () => {
      this.activeSockets.delete(socket);
      try {
        socket.destroy();
      } catch (err) {
        noteSuppressed('ipc:daemon_socket_error_destroy', err);
      }
    });
    socket.on('close', () => {
      this.activeSockets.delete(socket);
    });
  }

  _writeMarkerIfConfigured() {
    const shouldWriteMarker =
      this.options.writeMarker !== false &&
      (Boolean(this.options.writeMarker) ||
        Boolean(this.options.requireAuthToken) ||
        Boolean(this.authToken && (this.options.homeDir || process.env.BURNOFF_HOME)) ||
        (!this.options.ipcPath && !process.env.BURNOFF_IPC_PATH));
    if (!shouldWriteMarker) return;
    try {
      if (!this.authToken) {
        this.authToken = crypto.randomBytes(32).toString('hex');
      }
      const markerPath = resolveFastDaemonMarkerPath({
        cwd: this.options.cwd,
        homeDir: this.options.homeDir
      });
      fs.mkdirSync(path.dirname(markerPath), { recursive: true, mode: 0o700 });
      const tmpMarker = `${markerPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
      fs.writeFileSync(
        tmpMarker,
        JSON.stringify({
          pid: process.pid,
          ipcPath: this.ipcPath,
          startedAt: this.startedAt,
          authToken: this.authToken,
          protocolVersion: 2
        }),
        { encoding: 'utf8', mode: 0o600 }
      );
      fs.renameSync(tmpMarker, markerPath);
      this.markerPath = markerPath;
    } catch (err) {
      noteSuppressed('ipc:daemon_write_marker', err);
    }
  }

  async _startHttpHookServerIfEnabled() {
    if (!this.httpEnabled) return;
    const authToken =
      this.httpToken || getOrCreateInstallHttpToken({ cwd: this.options.cwd, homeDir: this.options.homeDir });
    const httpSrv = new BurnoffHttpHookServer({
      cwd: this.options.cwd,
      homeDir: this.options.homeDir,
      port: this.httpPort,
      authToken,
      enqueueSessionTask: this.enqueueSessionTask.bind(this),
      onActivity: () => this._touchActivity()
    });
    await httpSrv.listen();
    this.httpServer = httpSrv;
    this.httpMarkerPath = writeHttpDaemonMarker({
      cwd: this.options.cwd,
      homeDir: this.options.homeDir,
      pid: process.pid,
      port: httpSrv.boundPort,
      startedAt: this.startedAt
    });
  }

  async listen() {
    await this._probeLivePosixSocket();

    return new Promise((resolve, reject) => {
      this.server = net.createServer((socket) => this._handleSocketConnection(socket));

      const onBootError = (err) => reject(err);
      this.server.once('error', onBootError);
      this.server.listen(this.ipcPath, async () => {
        this.server.off('error', onBootError);
        this.server.on('error', (err) => {
          noteSuppressed('ipc:daemon_server_error', err);
        });
        this.startedAt = Date.now();
        this.lastActivityAt = this.startedAt;
        this._armIdleTimer();
        this._writeMarkerIfConfigured();
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(this.ipcPath, 0o600);
          } catch (err) {
            noteSuppressed('ipc:daemon_chmod_socket', err);
          }
        }
        try {
          await this._startHttpHookServerIfEnabled();
        } catch (httpErr) {
          noteSuppressed('ipc:daemon_http_listen', httpErr);
          await this.close();
          reject(httpErr);
          return;
        }
        this._attachProcessCleanupHandlers();
        resolve(this);
      });
    });
  }

  async close() {
    if (this._closePromise) return this._closePromise;
    this._closePromise = (async () => {
      if (this._idleTimer) {
        clearTimeout(this._idleTimer);
        this._idleTimer = null;
      }
      this._detachProcessCleanupHandlers();
      for (const socket of this.activeSockets) {
        try {
          socket.destroy();
        } catch (err) {
          noteSuppressed('ipc:daemon_close_socket_destroy', err);
        }
      }
      this.activeSockets.clear();

      if (this.httpServer) {
        try {
          await this.httpServer.close();
        } catch (httpCloseErr) {
          noteSuppressed('ipc:daemon_http_close', httpCloseErr);
        }
        this.httpServer = null;
      }

      await new Promise((resolve) => {
        if (!this.server) {
          this._cleanupRunFilesSync();
          resolve(undefined);
          return;
        }
        const srv = this.server;
        this.server = null;
        srv.close(() => {
          this._cleanupRunFilesSync();
          resolve(undefined);
        });
      });
      this._notifyClosedWaiters();
    })();
    return this._closePromise;
  }
}

export async function startDaemonServer(options = {}) {
  const daemon = new BurnoffDaemon(options);
  await daemon.listen();
  return daemon;
}

export default {
  BurnoffDaemon,
  startDaemonServer
};
