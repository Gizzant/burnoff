/**
 * @file src/ipc/fast-client.mjs
 * Minimal zero-heavy-dependency JSON-RPC client for warm Burnoff Daemon IPC checks.
 * Imports strictly Node built-ins (`node:fs`, `node:path`, `node:os`, `node:net`, `node:crypto`).
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';

function normalizeHomePath(raw = '') {
  return String(raw || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * Ensures sandboxed tests overriding `HOME`/`USERPROFILE` never accidentally connect to a live
 * host daemon pipe unless `BURNOFF_IPC_PATH` is explicitly set.
 */
export function isRealHostHomeEnv(env = process.env) {
  if (env && typeof env.BURNOFF_IPC_PATH === 'string' && env.BURNOFF_IPC_PATH.trim()) {
    return true;
  }
  const envHome = normalizeHomePath(env?.USERPROFILE || env?.HOME || '');
  if (!envHome) return true;
  let realHome = '';
  try {
    realHome = normalizeHomePath(os.userInfo()?.homedir || '');
  } catch (err) {
    void err; // ignore: fallback allows connection when userInfo is restricted
    return true;
  }
  if (!realHome) return true;
  if (process.platform === 'win32') {
    return envHome.toLowerCase() === realHome.toLowerCase();
  }
  return envHome === realHome;
}

/**
 * Mirrors `resolveIpcPath` from `src/ipc/protocol.mjs` without loading heavyweight modules.
 */
export function resolveFastIpcPipePath(options = {}) {
  if (options.ipcPath || process.env.BURNOFF_IPC_PATH) {
    return String(options.ipcPath || process.env.BURNOFF_IPC_PATH);
  }

  const wsTarget = path.resolve(options.cwd || process.cwd());
  const wsHash = crypto.createHash('sha1').update(wsTarget.toLowerCase()).digest('hex').slice(0, 10);

  if (process.platform === 'win32') {
    let rawUser = process.env.USERNAME || process.env.USER;
    if (!rawUser) {
      try {
        rawUser = typeof os.userInfo === 'function' ? os.userInfo()?.username : null;
      } catch (err) {
        void err; // ignore: fallback username
        rawUser = null;
      }
    }
    const cleanUser = String(rawUser || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
    return `\\\\.\\pipe\\burnoff-${cleanUser}-${wsHash}`;
  }

  const burnoffHome = options.homeDir
    ? path.join(path.resolve(options.homeDir), '.burnoff')
    : process.env.BURNOFF_HOME
      ? path.resolve(process.env.BURNOFF_HOME)
      : path.join(process.env.HOME || os.homedir() || '/tmp', '.burnoff');
  return path.join(burnoffHome, 'run', `daemon-${wsHash}.sock`);
}

function isPidAliveFast(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM') return true;
    return false;
  }
}

/**
 * Resolves the workspace-scoped Windows daemon readiness marker (`<BURNOFF_HOME>/run/daemon-<wsHash>.pid`)
 * so cold hook invocations can verify daemon absence synchronously in <1ms without named-pipe connect timeouts.
 */
export function resolveFastDaemonMarkerPath(options = {}) {
  const wsTarget = path.resolve(options.cwd || process.cwd());
  const wsHash = crypto.createHash('sha1').update(wsTarget.toLowerCase()).digest('hex').slice(0, 10);
  const burnoffHome = options.homeDir
    ? path.join(path.resolve(options.homeDir), '.burnoff')
    : process.env.BURNOFF_HOME
      ? path.resolve(process.env.BURNOFF_HOME)
      : path.join(process.env.USERPROFILE || process.env.HOME || os.homedir() || '/tmp', '.burnoff');
  return path.join(burnoffHome, 'run', `daemon-${wsHash}.pid`);
}

function sendRawDaemonRpc(method, params = {}, options = {}) {
  if (!options.ipcPath && !options.homeDir && !process.env.BURNOFF_IPC_PATH && !isRealHostHomeEnv()) {
    return Promise.resolve(null);
  }
  // Antigravity payloads carry the workspace in workspacePaths[0] / workspacePath rather than cwd.
  const eventWs =
    Array.isArray(params?.event?.workspacePaths) && params.event.workspacePaths[0]
      ? String(params.event.workspacePaths[0])
      : params?.event?.workspacePath;
  const derivedCwd =
    options.cwd || params?.event?.cwd || eventWs || params?.input?.cwd || params?.cwd;
  const effectiveOptions = derivedCwd ? { ...options, cwd: derivedCwd } : options;
  const pipePath = resolveFastIpcPipePath(effectiveOptions);
  if (!pipePath) {
    return Promise.resolve(null);
  }
  if (process.platform === 'win32') {
    if (!options.ipcPath && !process.env.BURNOFF_IPC_PATH) {
      const markerPath = resolveFastDaemonMarkerPath(effectiveOptions);
      if (!markerPath || !fs.existsSync(markerPath)) {
        return Promise.resolve(null);
      }
      let alive = false;
      try {
        const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
        alive = isPidAliveFast(parsed?.pid);
      } catch (err) {
        void err; // ignore: unreadable daemon marker treated as stale
        alive = false;
      }
      if (!alive) {
        try {
          fs.unlinkSync(markerPath);
        } catch (unlinkErr) {
          void unlinkErr; // ignore: best-effort stale daemon marker cleanup
        }
        return Promise.resolve(null);
      }
    }
  } else if (!fs.existsSync(pipePath)) {
    return Promise.resolve(null);
  }

  const connectTimeoutMs = Math.max(1, Number(options.connectTimeoutMs ?? 15));
  const requestTimeoutMs = Math.max(20, Number(options.requestTimeoutMs ?? 5000));

  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    let socket = null;
    let connectTimer = null;
    let requestTimer = null;
    let buffer = '';

    const settle = (val) => {
      if (settled) return;
      settled = true;
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (requestTimer) {
        clearTimeout(requestTimer);
        requestTimer = null;
      }
      if (socket) {
        try {
          socket.removeAllListeners();
          socket.destroy();
        } catch (cleanupErr) {
          void cleanupErr; // ignore: socket cleanup on settle
        }
      }
      resolve(val);
    };

    try {
      socket = net.connect(pipePath);
    } catch (connErr) {
      void connErr; // ignore: unavailable daemon socket returns null
      settle(null);
      return;
    }

    connectTimer = setTimeout(() => {
      if (!connected) settle(null);
    }, connectTimeoutMs);

    requestTimer = setTimeout(() => {
      settle(null);
    }, requestTimeoutMs);

    socket.once('connect', () => {
      connected = true;
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      try {
        const frame = JSON.stringify({ jsonrpc: '2.0', id: 1, method: String(method), params }) + '\n';
        socket.write(frame);
      } catch (writeErr) {
        void writeErr; // ignore: broken pipe falls back to cold path
        settle(null);
      }
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 2 * 1024 * 1024) {
        settle(null);
        return;
      }
      const nlIdx = buffer.indexOf('\n');
      if (nlIdx === -1) return;
      const line = buffer.slice(0, nlIdx).trim();
      if (!line) {
        buffer = buffer.slice(nlIdx + 1);
        return;
      }
      try {
        const parsed = JSON.parse(line);
        if (parsed && !parsed.error && parsed.result !== undefined) {
          settle(parsed.result);
        } else {
          settle(null);
        }
      } catch (parseErr) {
        void parseErr; // ignore: malformed RPC response falls back to null
        settle(null);
      }
    });

    socket.once('error', () => settle(null));
    socket.once('close', () => settle(null));
  });
}

/**
 * Sends a JSON-RPC call to the warm daemon (for `daemon.ping`, `daemon.stop`, etc.).
 */
export function sendDaemonRpc(method, params = {}, options = {}) {
  return sendRawDaemonRpc(method, params, options);
}

/**
 * Attempts a fast hook RPC to the warm Burnoff Daemon pipe.
 * Returns `result` strictly when `result?.fullVerdict === true`, otherwise `null`.
 */
export async function tryFastDaemonRpc(method, params = {}, options = {}) {
  const result = await sendRawDaemonRpc(method, params, options);
  return result && result.fullVerdict === true ? result : null;
}

export default {
  isRealHostHomeEnv,
  resolveFastIpcPipePath,
  resolveFastDaemonMarkerPath,
  sendDaemonRpc,
  tryFastDaemonRpc
};
