/**
 * @file src/ipc/daemon.mjs
 * Warm Burnoff Local Micro-IPC Daemon (`daemon.ping`, `daemon.stop`,
 * `hook.claude.preToolUse`, `hook.claude.postToolUse`).
 * Zero HTTP/WebView server, zero external dependencies.
 */

import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import {
  resolveIpcPath,
  formatJsonRpcResponse,
  formatJsonRpcError,
  JsonRpcStreamParser,
  JSON_RPC_ERRORS
} from './protocol.mjs';
import { runPreToolUseHook } from '../guards/pre-tool-engine.mjs';
import { runPostToolUseHook } from '../guards/post-tool-engine.mjs';
import { runUserPromptSubmitHook } from '../guards/prompt-guard.mjs';
import { resolveFastDaemonMarkerPath } from './fast-client.mjs';

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;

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
    this.server = null;
    this.methods = new Map();
    this.activeSockets = new Set();
    this.sessionQueues = new Map();
    this.mtimeCache = new Map();
    this.startedAt = null;
    this.lastActivityAt = null;
    this.idleTimeoutMs = resolveIdleTimeoutMs(options);
    this._idleTimer = null;
    this.requestCount = 0;

    this._registerDefaultMethods();
  }

  /**
   * Reads and caches parsed file contents keyed by `(mtimeMs, size)` so repeated warm RPCs
   * avoid re-parsing unchanged `.burnoff.yaml`, MCP configs, or transcript tails.
   */
  readCachedByMtime(filePath, parserFn = (raw) => raw) {
    try {
      const st = fs.statSync(filePath);
      const cached = this.mtimeCache.get(filePath);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return cached.value;
      }
      const raw = fs.readFileSync(filePath, 'utf8');
      const value = parserFn(raw);
      if (this.mtimeCache.size >= 256) {
        const oldestKey = this.mtimeCache.keys().next().value;
        this.mtimeCache.delete(oldestKey);
      }
      this.mtimeCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, value });
      return value;
    } catch {
      this.mtimeCache.delete(filePath);
      return null;
    }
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

  /**
   * Serializes tasks per `sessionId` in FIFO order so concurrent hooks never race on state.
   */
  enqueueSessionTask(sessionId = 'default', taskFn) {
    if (typeof taskFn !== 'function') {
      return Promise.reject(new TypeError('enqueueSessionTask requires a function'));
    }
    const sid = String(sessionId || 'default');
    const prev = this.sessionQueues.get(sid) || Promise.resolve();
    const next = prev.then(
      () => taskFn(),
      () => taskFn()
    );
    const tail = next.finally(() => {
      if (this.sessionQueues.get(sid) === tail) {
        this.sessionQueues.delete(sid);
      }
    });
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
      platform: process.platform,
      pid: process.pid,
      ipcPath: this.ipcPath
    }));

    this.registerMethod('daemon.stop', async () => {
      setImmediate(() => {
        this.close().catch((err) => {
          void err; // ignore: best-effort shutdown on daemon.stop
        });
      });
      return { stopping: true, pid: process.pid };
    });

    const handlePreToolUse = async (params = {}) => {
      const event = params.event || params.input || params || {};
      const sessionId = String(event.conversationId || event.session_id || event.sessionId || 'default');
      const baseOpts = this.options.cwd && !event.cwd
        ? { persistState: true, cwd: this.options.cwd }
        : { persistState: true };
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
      const baseOpts = this.options.cwd && !event.cwd
        ? { persistState: true, cwd: this.options.cwd }
        : { persistState: true };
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
      const baseOpts = this.options.cwd && !event.cwd
        ? { persistState: true, cwd: this.options.cwd }
        : { persistState: true };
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
        try { sock.destroy(); } catch { /* ignore: probe timeout cleanup */ }
        probeResolve(false);
      }, 50);
      sock.once('connect', () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { sock.end(); } catch { /* ignore: probe close */ }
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
      const err = new Error(`Live Burnoff daemon already listening on ${this.ipcPath}`);
      err.code = 'EADDRINUSE';
      throw err;
    }
    try {
      fs.unlinkSync(this.ipcPath);
    } catch (err) {
      void err; // ignore: stale socket unlinked by competing process
    }
  }

  async listen() {
    await this._probeLivePosixSocket();

    return new Promise((resolve, reject) => {
      this.server = net.createServer((socket) => {
        this.activeSockets.add(socket);

        const parser = new JsonRpcStreamParser(
          async (msg) => {
            if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
              if (!socket.destroyed) {
                socket.write(formatJsonRpcError(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request'));
              }
              return;
            }

            const id = msg.id !== undefined ? msg.id : null;
            const method = msg.method;
            if (!method || typeof method !== 'string') {
              if (!socket.destroyed) {
                socket.write(formatJsonRpcError(id, JSON_RPC_ERRORS.INVALID_REQUEST, 'Missing or invalid method'));
              }
              return;
            }

            const handler = this.methods.get(method);
            if (!handler) {
              if (!socket.destroyed) {
                socket.write(formatJsonRpcError(id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`));
              }
              return;
            }

            this.requestCount += 1;
            this._touchActivity();
            try {
              const result = await handler(msg.params || {}, socket, id);
              if (!socket.destroyed && id !== null) {
                socket.write(formatJsonRpcResponse(id, result));
              }
            } catch (execErr) {
              if (!socket.destroyed && id !== null) {
                socket.write(formatJsonRpcError(id, JSON_RPC_ERRORS.INTERNAL_ERROR, execErr?.message || String(execErr)));
              }
            }
          },
          () => {
            if (!socket.destroyed) {
              socket.write(formatJsonRpcError(null, JSON_RPC_ERRORS.PARSE_ERROR, 'Parse error: Invalid JSON'));
            }
          }
        );

        socket.on('data', (chunk) => parser.feed(chunk));
        socket.on('error', () => {
          this.activeSockets.delete(socket);
          try { socket.destroy(); } catch { /* ignore: socket destroy on error */ }
        });
        socket.on('close', () => {
          this.activeSockets.delete(socket);
        });
      });

      this.server.once('error', (err) => reject(err));
      this.server.listen(this.ipcPath, () => {
        this.startedAt = Date.now();
        this.lastActivityAt = this.startedAt;
        this._armIdleTimer();
        if (process.platform === 'win32' && !this.options.ipcPath && !process.env.BURNOFF_IPC_PATH) {
          try {
            const markerPath = resolveFastDaemonMarkerPath({
              cwd: this.options.cwd,
              homeDir: this.options.homeDir
            });
            fs.mkdirSync(path.dirname(markerPath), { recursive: true });
            fs.writeFileSync(
              markerPath,
              JSON.stringify({ pid: process.pid, ipcPath: this.ipcPath, startedAt: this.startedAt }),
              'utf8'
            );
            this.markerPath = markerPath;
          } catch (err) {
            void err; // ignore: non-fatal Windows daemon marker write
          }
        }
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(this.ipcPath, 0o600);
          } catch (err) {
            void err; // ignore: non-fatal chmod on Unix socket
          }
        }
        resolve(this);
      });
    });
  }

  async close() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
    for (const socket of this.activeSockets) {
      try {
        socket.destroy();
      } catch (err) {
        void err; // ignore: socket destroy on close
      }
    }
    this.activeSockets.clear();
    this.mtimeCache.clear();

    return new Promise((resolve) => {
      if (!this.server) {
        resolve();
        return;
      }
      const srv = this.server;
      this.server = null;
      srv.close(() => {
        if (this.markerPath) {
          try {
            if (fs.existsSync(this.markerPath)) {
              fs.unlinkSync(this.markerPath);
            }
          } catch (err) {
            void err; // ignore: best-effort Windows daemon marker unlink on shutdown
          }
          this.markerPath = null;
        }
        if (process.platform !== 'win32') {
          try {
            if (fs.existsSync(this.ipcPath)) {
              fs.unlinkSync(this.ipcPath);
            }
          } catch (err) {
            void err; // ignore: best-effort socket unlink on shutdown
          }
        }
        resolve();
      });
    });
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
