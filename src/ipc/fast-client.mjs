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
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { noteSuppressed } from '../storage/diagnostics.mjs';

const __ipcClientDir = path.dirname(fileURLToPath(import.meta.url));
const AUTO_DAEMON_COOLDOWN_MS = 30_000;
const POSIX_MAX_SOCK_BYTES = 100;

function normalizeHomePath(raw = '') {
  return String(raw || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
}

function normalizeWorkspacePath(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^file:\/\//i.test(s)) {
    try {
      return fileURLToPath(s);
    } catch {
      try {
        return decodeURIComponent(s.replace(/^file:\/\/\/?/i, ''));
      } catch {
        return s.replace(/^file:\/\/\/?/i, '');
      }
    }
  }
  return s;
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
  let realHome;
  try {
    realHome = normalizeHomePath(os.userInfo()?.homedir || '');
  } catch (err) {
    noteSuppressed('ipc:fast_client_userinfo', err);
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

  const platform = options.platform || process.platform;
  const wsTarget = path.resolve(normalizeWorkspacePath(options.cwd || '') || process.cwd());
  const wsHash = crypto.createHash('sha1').update(wsTarget.toLowerCase()).digest('hex').slice(0, 10);

  if (platform === 'win32') {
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
  const runDir = path.join(burnoffHome, 'run');
  const candidate = path.join(runDir, `daemon-${wsHash}.sock`);
  if (Buffer.byteLength(candidate, 'utf8') <= POSIX_MAX_SOCK_BYTES) {
    return candidate;
  }
  const sockHash = crypto.createHash('sha1').update(`${runDir}\0${wsHash}`).digest('hex').slice(0, 16);
  const xdgDir = process.env.XDG_RUNTIME_DIR ? path.join(process.env.XDG_RUNTIME_DIR, 'burnoff') : '';
  if (xdgDir) {
    const xdgCandidate = path.join(xdgDir, `d-${sockHash}.sock`);
    if (Buffer.byteLength(xdgCandidate, 'utf8') <= POSIX_MAX_SOCK_BYTES) {
      return xdgCandidate;
    }
  }
  const homeRoot = options.homeDir ? path.resolve(options.homeDir) : process.env.HOME || os.homedir() || '/tmp';
  const shortHomeCandidate = path.join(homeRoot, '.bo', `${sockHash.slice(0, 10)}.sock`);
  if (Buffer.byteLength(shortHomeCandidate, 'utf8') <= POSIX_MAX_SOCK_BYTES) {
    return shortHomeCandidate;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  return path.posix.join('/tmp', `bo-${uid}`, `${sockHash.slice(0, 12)}.sock`);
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
  const wsTarget = path.resolve(normalizeWorkspacePath(options.cwd || '') || process.cwd());
  const wsHash = crypto.createHash('sha1').update(wsTarget.toLowerCase()).digest('hex').slice(0, 10);
  const burnoffHome = options.homeDir
    ? path.join(path.resolve(options.homeDir), '.burnoff')
    : process.env.BURNOFF_HOME
      ? path.resolve(process.env.BURNOFF_HOME)
      : path.join(process.env.USERPROFILE || process.env.HOME || os.homedir() || '/tmp', '.burnoff');
  return path.join(burnoffHome, 'run', `daemon-${wsHash}.pid`);
}

function verifyFastResponseMac(authToken, id, nonce, result, candidateMac) {
  if (!authToken) return true;
  if (typeof candidateMac !== 'string' || !candidateMac) return false;
  const canonical = JSON.stringify({
    id: id !== undefined ? id : null,
    nonce: String(nonce || ''),
    result: result !== undefined ? result : null
  });
  const expected = crypto.createHmac('sha256', String(authToken)).update(canonical).digest('hex');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const candidateBuf = Buffer.from(candidateMac, 'utf8');
  if (expectedBuf.length !== candidateBuf.length) return false;
  return crypto.timingSafeEqual(candidateBuf, expectedBuf);
}

function resolveFastClientMarkerAuth(pipePath, markerPath, explicitIpc, initialAuthToken) {
  let authToken = initialAuthToken;
  if (process.platform === 'win32') {
    if (!explicitIpc || (!authToken && markerPath && fs.existsSync(markerPath))) {
      if (!explicitIpc && (!markerPath || !fs.existsSync(markerPath))) {
        return { ok: false, authToken: null };
      }
      if (markerPath && fs.existsSync(markerPath)) {
        let alive;
        let matchesPipe = true;
        try {
          const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
          alive = isPidAliveFast(parsed?.pid);
          if (parsed?.ipcPath && parsed.ipcPath !== pipePath) {
            matchesPipe = false;
          }
          if (alive && matchesPipe && !authToken && typeof parsed?.authToken === 'string' && parsed.authToken) {
            authToken = parsed.authToken;
          }
        } catch (err) {
          noteSuppressed('ipc:fast_client_read_marker_win32', err);
          alive = false;
        }
        if (!explicitIpc && (!alive || !matchesPipe)) {
          try {
            fs.unlinkSync(markerPath);
          } catch (unlinkErr) {
            noteSuppressed('ipc:fast_client_unlink_stale_marker', unlinkErr);
          }
          return { ok: false, authToken: null };
        }
      }
    }
    return { ok: true, authToken };
  }

  if (!fs.existsSync(pipePath)) {
    return { ok: false, authToken: null };
  }
  try {
    const sockStat = fs.statSync(pipePath);
    if (typeof process.getuid === 'function' && sockStat.uid !== process.getuid()) {
      return { ok: false, authToken: null };
    }
  } catch (statErr) {
    noteSuppressed('ipc:fast_client_stat_socket', statErr);
    return { ok: false, authToken: null };
  }
  if (!authToken && markerPath && fs.existsSync(markerPath)) {
    try {
      const mStat = fs.statSync(markerPath);
      const uidOk = typeof process.getuid !== 'function' || mStat.uid === process.getuid();
      const modeOk = (mStat.mode & 0o077) === 0;
      if (uidOk && modeOk) {
        const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
        if (
          isPidAliveFast(parsed?.pid) &&
          (!parsed?.ipcPath || parsed.ipcPath === pipePath) &&
          typeof parsed?.authToken === 'string' &&
          parsed.authToken
        ) {
          authToken = parsed.authToken;
        }
      }
    } catch (err) {
      noteSuppressed('ipc:fast_client_read_marker', err);
    }
  }
  return { ok: true, authToken };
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
  const derivedCwd = normalizeWorkspacePath(
    options.cwd || params?.event?.cwd || eventWs || params?.input?.cwd || params?.cwd || ''
  );
  const effectiveOptions = derivedCwd ? { ...options, cwd: derivedCwd } : options;
  const pipePath = resolveFastIpcPipePath(effectiveOptions);
  if (!pipePath) {
    return Promise.resolve(null);
  }
  const initialAuthToken = typeof options.authToken === 'string' && options.authToken ? options.authToken : null;
  const markerPath = resolveFastDaemonMarkerPath(effectiveOptions);
  const explicitIpc = Boolean(options.ipcPath || process.env.BURNOFF_IPC_PATH);

  const authCheck = resolveFastClientMarkerAuth(pipePath, markerPath, explicitIpc, initialAuthToken);
  if (!authCheck.ok) {
    return Promise.resolve(null);
  }
  const authToken = authCheck.authToken;

  if (
    (!explicitIpc && options.allowUnauthenticatedIpc !== true && !authToken) ||
    (options.requireAuthToken === true && !authToken)
  ) {
    return Promise.resolve(null);
  }

  const connectTimeoutMs = Math.min(250, Math.max(1, Number(options.connectTimeoutMs ?? 15)));
  const requestTimeoutMs = Math.min(1000, Math.max(20, Number(options.requestTimeoutMs ?? 500)));
  const reqId = 1;
  const nonce = crypto.randomBytes(16).toString('hex');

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
          noteSuppressed('ipc:fast_client_socket_cleanup', cleanupErr);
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
        const payloadObj = {
          jsonrpc: '2.0',
          id: reqId,
          method: String(method),
          params,
          nonce,
          ...(authToken ? { authToken } : {})
        };
        const frame = JSON.stringify(payloadObj) + '\n';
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
          if (authToken && !verifyFastResponseMac(authToken, reqId, nonce, parsed.result, parsed.responseMac)) {
            settle(null);
            return;
          }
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

function resolveAutoDaemonSpawnGuardPath(options = {}) {
  const wsTarget = path.resolve(normalizeWorkspacePath(options.cwd || '') || process.cwd());
  const wsHash = crypto.createHash('sha1').update(wsTarget.toLowerCase()).digest('hex').slice(0, 10);
  const burnoffHome = options.homeDir
    ? path.join(path.resolve(options.homeDir), '.burnoff')
    : process.env.BURNOFF_HOME
      ? path.resolve(process.env.BURNOFF_HOME)
      : path.join(process.env.USERPROFILE || process.env.HOME || os.homedir() || '/tmp', '.burnoff');
  return path.join(burnoffHome, 'run', `daemon-spawn-${wsHash}.lock`);
}

function readAutoDaemonPolicyFlag(cwd) {
  if (!cwd) return null;
  for (const name of ['.burnoff.yaml', '.burnoff.yml', '.burnoff.json']) {
    const p = path.join(cwd, name);
    try {
      if (!fs.existsSync(p)) continue;
      const text = fs.readFileSync(p, 'utf8');
      if (name === '.burnoff.json') {
        const parsed = JSON.parse(text);
        if (parsed?.autoStart === false) return false;
        if (parsed?.autoStart === true) return true;
        return null;
      }
      if (/^\s*autoStart\s*:\s*false\b/m.test(text)) return false;
      if (/^\s*autoStart\s*:\s*true\b/m.test(text)) return true;
      return null;
    } catch (err) {
      noteSuppressed('ipc:fast_client_read_autostart_policy', err);
      return null;
    }
  }
  return null;
}

function isAutoDaemonDisabledInPolicy(cwd) {
  return readAutoDaemonPolicyFlag(cwd) === false;
}

/**
 * Fires off a detached background Burnoff IPC daemon when none is running for the workspace.
 * Enabled by default (`autoStart !== false`); opt out via `BURNOFF_AUTO_DAEMON=0`,
 * `BURNOFF_NO_AUTO_DAEMON=1`, or `.burnoff.yaml` `autoStart: false`.
 * Throttled via a 30-second guard file so parallel hooks never spawn duplicate daemons.
 */
export function maybeSpawnAutoDaemon(options = {}) {
  try {
    if (options.autoStart === false) return { spawned: false, reason: 'option_disabled' };
    if (process.env.BURNOFF_NO_AUTO_DAEMON === '1' || process.env.BURNOFF_AUTO_DAEMON === '0') {
      return { spawned: false, reason: 'env_disabled' };
    }
    if (process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true') {
      return { spawned: false, reason: 'ci_disabled' };
    }
    if (!options.ipcPath && !options.homeDir && !process.env.BURNOFF_IPC_PATH && !isRealHostHomeEnv()) {
      return { spawned: false, reason: 'sandboxed_home' };
    }
    if ((options.ipcPath || process.env.BURNOFF_IPC_PATH) && !options.allowExplicitIpc) {
      return { spawned: false, reason: 'explicit_ipc_override' };
    }

    const cwd = path.resolve(options.cwd || process.cwd());
    if (isAutoDaemonDisabledInPolicy(cwd)) {
      return { spawned: false, reason: 'policy_disabled' };
    }

    const pipePath = resolveFastIpcPipePath({ ...options, cwd });
    if (process.platform === 'win32') {
      if (!options.ipcPath && !process.env.BURNOFF_IPC_PATH) {
        const markerPath = resolveFastDaemonMarkerPath({ ...options, cwd });
        if (markerPath && fs.existsSync(markerPath)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
            if (isPidAliveFast(parsed?.pid)) {
              return { spawned: false, reason: 'already_running' };
            }
          } catch (err) {
            noteSuppressed('ipc:fast_client_read_spawn_marker', err);
          }
        }
      }
    } else if (pipePath && fs.existsSync(pipePath)) {
      return { spawned: false, reason: 'already_running' };
    }

    const guardPath = options.spawnGuardPath || resolveAutoDaemonSpawnGuardPath({ ...options, cwd });
    fs.mkdirSync(path.dirname(guardPath), { recursive: true });
    const nowMs = Number(options.nowMs ?? Date.now());
    const cooldownMs = Math.max(1000, Number(options.cooldownMs ?? AUTO_DAEMON_COOLDOWN_MS));

    let acquiredGuard = false;
    try {
      const fd = fs.openSync(guardPath, 'wx', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: nowMs }));
      } finally {
        fs.closeSync(fd);
      }
      acquiredGuard = true;
    } catch (err) {
      if (err?.code === 'EEXIST') {
        try {
          const st = fs.statSync(guardPath);
          if (nowMs - st.mtimeMs < cooldownMs) {
            return { spawned: false, reason: 'cooldown_active' };
          }
          fs.unlinkSync(guardPath);
          const fd2 = fs.openSync(guardPath, 'wx', 0o600);
          try {
            fs.writeSync(fd2, JSON.stringify({ pid: process.pid, ts: nowMs }));
          } finally {
            fs.closeSync(fd2);
          }
          acquiredGuard = true;
        } catch {
          return { spawned: false, reason: 'cooldown_race' };
        }
      }
    }

    if (!acquiredGuard) {
      return { spawned: false, reason: 'guard_not_acquired' };
    }

    const cliEntry = options.cliEntry || path.resolve(__ipcClientDir, '../../bin/burnoff.mjs');
    const spawnArgs = [cliEntry, 'daemon', 'start', '--foreground', '--cwd', cwd];
    if (options.ipcPath || process.env.BURNOFF_IPC_PATH) {
      spawnArgs.push('--ipc', String(options.ipcPath || process.env.BURNOFF_IPC_PATH));
    }
    if (options.homeDir) {
      spawnArgs.push('--home', String(options.homeDir));
    }
    if (options.idleTimeoutMs !== undefined) {
      spawnArgs.push('--idle-ms', String(options.idleTimeoutMs));
    }

    const spawnFn = options.spawnFn || spawn;
    const child = spawnFn(process.execPath, spawnArgs, {
      cwd: path.dirname(cliEntry),
      env: options.env || process.env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    if (child && typeof child.unref === 'function') {
      child.unref();
    }
    return { spawned: true, pid: child?.pid || null, guardPath };
  } catch {
    return { spawned: false, reason: 'spawn_error' }; // ignore: auto-daemon warmup is best-effort
  }
}

export default {
  isRealHostHomeEnv,
  resolveFastIpcPipePath,
  resolveFastDaemonMarkerPath,
  sendDaemonRpc,
  tryFastDaemonRpc,
  maybeSpawnAutoDaemon
};
