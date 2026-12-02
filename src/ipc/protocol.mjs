/**
 * @file src/ipc/protocol.mjs
 * Burnoff Micro-IPC Wire Protocol & Stream Parser.
 *
 * Implements workspace-scoped Win32 Named-Pipe and POSIX Unix Domain Socket address resolution,
 * newline-delimited JSON-RPC 2.0 framing, and buffer overrun protection. Zero external dependencies.
 */

import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { getBurnoffRunDir, getHomeDir } from '../config/paths.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';

export const JSON_RPC_ERRORS = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603
});

export const IPC_LIMITS = Object.freeze({
  MAX_BUFFER_SIZE_BYTES: 10 * 1024 * 1024,
  DEFAULT_CONNECT_TIMEOUT_MS: 15,
  DEFAULT_REQUEST_TIMEOUT_MS: 500,
  MAX_REQUEST_TIMEOUT_MS: 1000
});

export const POSIX_MAX_SOCK_BYTES = 100;

export function computeResponseMac(authToken, id, nonce, result) {
  if (!authToken) return null;
  const canonical = JSON.stringify({
    id: id !== undefined ? id : null,
    nonce: String(nonce || ''),
    result: result !== undefined ? result : null
  });
  return crypto.createHmac('sha256', String(authToken)).update(canonical).digest('hex');
}

export function verifyResponseMac(authToken, id, nonce, result, candidateMac) {
  if (!authToken) return true;
  if (typeof candidateMac !== 'string' || !candidateMac) return false;
  const expected = computeResponseMac(authToken, id, nonce, result);
  if (!expected) return false;
  const expectedBuf = Buffer.from(expected, 'utf8');
  const candidateBuf = Buffer.from(candidateMac, 'utf8');
  if (expectedBuf.length !== candidateBuf.length) return false;
  return crypto.timingSafeEqual(candidateBuf, expectedBuf);
}

/**
 * Resolves the workspace-scoped OS-specific local IPC transport address.
 * - Honors explicit `options.ipcPath` or `BURNOFF_IPC_PATH`.
 * - Win32: `\\.\pipe\burnoff-<cleanUser>-<wsHash>`
 * - POSIX: `<BURNOFF_HOME>/run/daemon-<wsHash>.sock` (or `$XDG_RUNTIME_DIR/burnoff` / `<home>/.bo`
 *   when the path exceeds 100 UTF-8 bytes to respect macOS's 104-byte `sun_path` cap)
 */
export function resolveIpcPath(options = {}) {
  if (options.ipcPath || process.env.BURNOFF_IPC_PATH) {
    return String(options.ipcPath || process.env.BURNOFF_IPC_PATH);
  }

  const platform = options.platform || process.platform;
  const wsTarget = path.resolve(options.cwd || process.cwd());
  const wsHash = crypto.createHash('sha1').update(wsTarget.toLowerCase()).digest('hex').slice(0, 10);

  if (platform === 'win32') {
    let rawUser = process.env.USERNAME || process.env.USER;
    if (!rawUser) {
      try {
        rawUser = typeof os.userInfo === 'function' ? os.userInfo()?.username : null;
      } catch (err) {
        noteSuppressed('ipc:protocol_userinfo', err);
      }
    }
    const cleanUser = String(rawUser || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
    return `\\\\.\\pipe\\burnoff-${cleanUser}-${wsHash}`;
  }

  const runDir = getBurnoffRunDir(options.homeDir || null);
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
  const homeRoot = options.homeDir ? path.resolve(options.homeDir) : getHomeDir();
  const shortHomeCandidate = path.join(homeRoot, '.bo', `${sockHash.slice(0, 10)}.sock`);
  if (Buffer.byteLength(shortHomeCandidate, 'utf8') <= POSIX_MAX_SOCK_BYTES) {
    return shortHomeCandidate;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  return path.posix.join('/tmp', `bo-${uid}`, `${sockHash.slice(0, 12)}.sock`);
}

export function formatJsonRpcRequest(method, params = {}, id = null) {
  const reqId = id !== null && id !== undefined ? id : Date.now() + Math.random().toString(36).slice(2, 8);
  return (
    JSON.stringify({
      jsonrpc: '2.0',
      id: reqId,
      method: String(method),
      params
    }) + '\n'
  );
}

export function formatJsonRpcResponse(id, result, extra = null) {
  return (
    JSON.stringify({
      jsonrpc: '2.0',
      id: id !== undefined ? id : null,
      result: result !== undefined ? result : null,
      ...(extra && typeof extra === 'object' ? extra : {})
    }) + '\n'
  );
}

export function formatJsonRpcError(id, code, message, data = undefined) {
  const errObj = {
    code: typeof code === 'number' ? code : JSON_RPC_ERRORS.INTERNAL_ERROR,
    message: String(message || 'Internal error')
  };
  if (data !== undefined) {
    errObj.data = data;
  }
  return (
    JSON.stringify({
      jsonrpc: '2.0',
      id: id !== undefined ? id : null,
      error: errObj
    }) + '\n'
  );
}

export class JsonRpcStreamParser {
  constructor(onMessage, onError = null, options = {}) {
    this.onMessage = typeof onMessage === 'function' ? onMessage : () => {};
    this.onError = typeof onError === 'function' ? onError : () => {};
    this.maxBufferSize = options.maxBufferSize || IPC_LIMITS.MAX_BUFFER_SIZE_BYTES;
    this.buffer = '';
    this.decoder = new StringDecoder('utf8');
  }

  feed(chunk) {
    if (!chunk) return;
    const str = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    this.buffer += str;

    if (this.buffer.length > this.maxBufferSize) {
      this.buffer = '';
      this.decoder = new StringDecoder('utf8');
      this.onError(new Error(`Buffer overrun: payload exceeded ${this.maxBufferSize} bytes`), null);
      return;
    }

    let newlineIndex;
    while ((newlineIndex = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        Promise.resolve(this.onMessage(parsed)).catch((err) => {
          this.onError(err, line);
        });
      } catch (err) {
        this.onError(err, line);
      }
    }
  }

  reset() {
    this.buffer = '';
    this.decoder = new StringDecoder('utf8');
  }
}

export default {
  JSON_RPC_ERRORS,
  IPC_LIMITS,
  computeResponseMac,
  verifyResponseMac,
  resolveIpcPath,
  formatJsonRpcRequest,
  formatJsonRpcResponse,
  formatJsonRpcError,
  JsonRpcStreamParser
};
