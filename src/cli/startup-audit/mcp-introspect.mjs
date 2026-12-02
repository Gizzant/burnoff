/**
 * @file src/cli/startup-audit/mcp-introspect.mjs
 * Hardened live MCP `tools/list` introspection with CI opt-in gating,
 * secret-stripped child env, hard timeout + full process-tree kill,
 * and 24-hour SHA-256 cache under `~/.burnoff/cache/mcp-introspect/`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  getHomeDir,
  getBurnoffCacheDir,
  ensureDirSync,
  resolveClaudeConfigPaths,
  resolveAntigravityConfigPaths
} from '../../config/paths.mjs';
import { atomicWriteFileSync } from '../../storage/atomic-io.mjs';
import { noteSuppressed } from '../../storage/diagnostics.mjs';
import { parseJsoncReadOnly, CHARS_PER_TOKEN } from './jsonc.mjs';
import { collectClaudeMcpServers } from './mcp-audit.mjs';
import { scanAntigravityMcpServers } from './antigravity-checks.mjs';

export const MCP_INTROSPECT_CACHE_VERSION = '1.0.0';
export const MCP_INTROSPECT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const MCP_INTROSPECT_DEFAULT_TIMEOUT_MS = 5000;
export const MCP_INTROSPECT_MAX_STDOUT_BYTES = 8 * 1024 * 1024;
export const MCP_INTROSPECT_MAX_PAGES = 10;
export const MCP_INTROSPECT_CI_REFUSED_CODE = 'MCP_INTROSPECT_CI_REFUSED';

const SAFE_BASELINE_ENV_KEYS = Object.freeze([
  'PATH',
  'Path',
  'HOME',
  'USERPROFILE',
  'TMP',
  'TEMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'NODE_ENV'
]);

const SAFE_WIN32_ENV_KEYS = Object.freeze([
  'SYSTEMROOT',
  'SystemRoot',
  'WINDIR',
  'windir',
  'COMSPEC',
  'ComSpec',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA'
]);

const SECRET_KEY_RE =
  /(?:^|_)(?:KEY|SECRET|TOKEN|PASSWORD|PASS|PWD|CREDENTIAL|CREDENTIALS|AUTH|BEARER|COOKIE|PRIVATE|CERT)(?:$|_)|^(?:ANTHROPIC|OPENAI|AWS|GITHUB|GH|GITLAB|GOOGLE|GEMINI|VERTEX|BEDROCK|AZURE|GCP|NPM|PYPI|STRIPE|DATABASE_URL|PGPASSWORD|REDIS_URL|SLACK)_/i;

const SECRET_VALUE_RE =
  /^(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+\S{10,})$/;

const PLACEHOLDER_VAR_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

/**
 * Enforces CI safety gate: refuses MCP process spawning in `--ci` unless `BURNOFF_ALLOW_MCP_SPAWN=1`.
 * @param {{ ci?: boolean, env?: Record<string, string | undefined> }} [opts]
 * @returns {{ allowed: boolean, errorCode?: string, error?: string }}
 */
export function assertMcpIntrospectionAllowed({ ci = false, env = process.env } = {}) {
  if (!ci) return { allowed: true };
  const allow = String(env?.BURNOFF_ALLOW_MCP_SPAWN || '').trim();
  if (allow === '1') return { allowed: true };
  return {
    allowed: false,
    errorCode: MCP_INTROSPECT_CI_REFUSED_CODE,
    error:
      'Refusing --introspect-mcp in --ci mode: MCP configs are workspace-controlled and spawning them runs arbitrary commands. Set BURNOFF_ALLOW_MCP_SPAWN=1 explicitly if you trust this environment.'
  };
}

/**
 * Builds a minimal, secret-free child environment for MCP stdio introspection.
 * Never spreads `parentEnv`; skips ambient secrets and secret `${VAR}` placeholders.
 * @param {Record<string, string | undefined>} [parentEnv]
 * @param {Record<string, unknown> | null} [serverEnv]
 * @returns {Record<string, string>}
 */
export function buildMinimalMcpChildEnv(parentEnv = process.env, serverEnv = null) {
  /** @type {Record<string, string>} */
  const out = {};
  const allowKeys =
    process.platform === 'win32' ? [...SAFE_BASELINE_ENV_KEYS, ...SAFE_WIN32_ENV_KEYS] : SAFE_BASELINE_ENV_KEYS;

  if (parentEnv && typeof parentEnv === 'object') {
    for (const k of allowKeys) {
      const val = parentEnv[k];
      if (typeof val === 'string' && val.length > 0 && !SECRET_KEY_RE.test(k)) {
        out[k] = val;
      }
    }
  }

  if (serverEnv && typeof serverEnv === 'object' && !Array.isArray(serverEnv)) {
    for (const [k, rawVal] of Object.entries(serverEnv)) {
      if (!k || SECRET_KEY_RE.test(k)) continue;
      if (rawVal === null || rawVal === undefined) continue;
      const strVal = String(rawVal);
      if (SECRET_VALUE_RE.test(strVal.trim())) continue;

      let referencesSecretVar = false;
      PLACEHOLDER_VAR_RE.lastIndex = 0;
      let m;
      while ((m = PLACEHOLDER_VAR_RE.exec(strVal)) !== null) {
        const refName = m[1] || m[2] || '';
        if (refName && SECRET_KEY_RE.test(refName)) {
          referencesSecretVar = true;
          break;
        }
      }
      if (referencesSecretVar) continue;
      out[k] = strVal;
    }
  }

  return out;
}

/**
 * Resolves the 24-hour cache directory under `~/.burnoff/cache/mcp-introspect` (never in workspace).
 */
export function getMcpIntrospectCacheDir(homeDir = getHomeDir()) {
  return path.join(getBurnoffCacheDir(homeDir), 'mcp-introspect');
}

/**
 * Computes deterministic SHA-256 cache key over server command, args, cwd, url, type, and env key names ONLY.
 */
export function computeMcpServerCacheKey(server = {}) {
  const canonical = {
    command: typeof server.command === 'string' ? server.command : null,
    args: Array.isArray(server.args) ? server.args.map((a) => String(a)) : [],
    cwd: typeof server.cwd === 'string' && server.cwd.trim() ? path.resolve(server.cwd.trim()) : null,
    url: typeof server.url === 'string' ? server.url : null,
    type: typeof server.type === 'string' ? server.type : null,
    envNames:
      server.env && typeof server.env === 'object' && !Array.isArray(server.env) ? Object.keys(server.env).sort() : []
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function getMcpIntrospectCachePath(server, homeDir = getHomeDir()) {
  const key = computeMcpServerCacheKey(server);
  return { key, filePath: path.join(getMcpIntrospectCacheDir(homeDir), `${key}.json`) };
}

function readCachedIntrospection(filePath, { nowMs = Date.now(), ttlMs = MCP_INTROSPECT_CACHE_TTL_MS } = {}) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || parsed.schemaVersion !== MCP_INTROSPECT_CACHE_VERSION) return null;
    const cachedAtMs = Number(parsed.cachedAtMs || 0);
    if (!Number.isFinite(cachedAtMs) || cachedAtMs <= 0) return null;
    if (nowMs - cachedAtMs > ttlMs) return null;
    if (parsed.ok !== true || !Array.isArray(parsed.tools)) return null;
    return parsed;
  } catch (err) {
    noteSuppressed('cli:mcp_introspect_read_cache', err);
    return null;
  }
}

function writeCachedIntrospection(filePath, cacheDir, record) {
  try {
    ensureDirSync(cacheDir, 0o700);
    atomicWriteFileSync(filePath, JSON.stringify(record, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    noteSuppressed('cli:mcp_introspect_write_cache', err);
  }
}

/**
 * Kills a spawned child process and its full process tree on Windows and POSIX.
 */
export function killProcessTree(child) {
  if (!child || !child.pid) return;
  const pid = child.pid;
  try {
    child.stdin?.destroy?.();
    child.stdout?.destroy?.();
    child.stderr?.destroy?.();
  } catch (err) {
    noteSuppressed('cli:mcp_introspect_destroy_stdio', err);
  }

  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 3000
      });
    } catch (err) {
      noteSuppressed('cli:mcp_introspect_taskkill', err);
    }
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (err) {
      noteSuppressed('cli:mcp_introspect_kill_pgid', err);
    }
  }

  try {
    if (!child.killed) child.kill('SIGKILL');
  } catch (err) {
    noteSuppressed('cli:mcp_introspect_kill_child', err);
  }
}

function summarizeToolsPayload(tools = []) {
  const safeTools = Array.isArray(tools) ? tools : [];
  const schemaJson = JSON.stringify(safeTools);
  const schemaBytes = Buffer.byteLength(schemaJson, 'utf8');
  const schemaTokens = Math.ceil(schemaBytes / CHARS_PER_TOKEN);
  const toolEntries = safeTools
    .map((t) => {
      const name = typeof t?.name === 'string' ? t.name : 'unknown';
      const bytes = Buffer.byteLength(JSON.stringify(t || {}), 'utf8');
      return {
        name,
        schemaBytes: bytes,
        schemaTokens: Math.ceil(bytes / CHARS_PER_TOKEN)
      };
    })
    .sort((a, b) => b.schemaTokens - a.schemaTokens);

  return {
    toolCount: safeTools.length,
    schemaBytes,
    schemaTokens,
    tools: toolEntries
  };
}

/**
 * Creates a streaming parser supporting both NDJSON lines and `Content-Length` framed JSON-RPC messages.
 */
function createJsonRpcStdoutParser(onMessage) {
  let buffer = Buffer.alloc(0);

  const tryParseFrames = () => {
    while (buffer.length > 0) {
      const headPreview = buffer.subarray(0, Math.min(buffer.length, 64)).toString('ascii');
      if (/^Content-Length:\s*\d+/i.test(headPreview)) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        const altEnd = headerEnd === -1 ? buffer.indexOf('\n\n') : -1;
        const sepIdx = headerEnd !== -1 ? headerEnd : altEnd;
        const sepLen = headerEnd !== -1 ? 4 : 2;
        if (sepIdx === -1) return;
        const headerStr = buffer.subarray(0, sepIdx).toString('ascii');
        const lenMatch = headerStr.match(/Content-Length:\s*(\d+)/i);
        if (!lenMatch) {
          buffer = buffer.subarray(sepIdx + sepLen);
          continue;
        }
        const contentLen = parseInt(lenMatch[1], 10);
        if (!Number.isFinite(contentLen) || contentLen < 0 || buffer.length < sepIdx + sepLen + contentLen) {
          return;
        }
        const body = buffer.subarray(sepIdx + sepLen, sepIdx + sepLen + contentLen).toString('utf8');
        buffer = buffer.subarray(sepIdx + sepLen + contentLen);
        try {
          onMessage(JSON.parse(body));
        } catch (err) {
          noteSuppressed('cli:mcp_introspect_parse_cl_frame', err);
        }
        continue;
      }

      const nlIdx = buffer.indexOf('\n');
      if (nlIdx === -1) return;
      const line = buffer.subarray(0, nlIdx).toString('utf8').trim();
      buffer = buffer.subarray(nlIdx + 1);
      if (!line || !line.startsWith('{')) continue;
      try {
        onMessage(JSON.parse(line));
      } catch (err) {
        noteSuppressed('cli:mcp_introspect_parse_ndjson_line', err);
      }
    }
  };

  return (chunk) => {
    const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buffer.length + next.length > MCP_INTROSPECT_MAX_STDOUT_BYTES) {
      throw new Error(`MCP server stdout exceeded ${MCP_INTROSPECT_MAX_STDOUT_BYTES} bytes`);
    }
    buffer = Buffer.concat([buffer, next]);
    tryParseFrames();
  };
}

function runStdioMcpHandshake(child, clampedTimeout) {
  const pending = new Map();
  let stderrTail = '';

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const succeed = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const timer = setTimeout(() => {
      const suffix = stderrTail.trim() ? ` (stderr: ${stderrTail.trim().slice(0, 200)})` : '';
      fail(new Error(`MCP introspection timed out after ${clampedTimeout}ms${suffix}`));
    }, clampedTimeout);

    const clearTimer = () => clearTimeout(timer);
    const finishOk = (val) => {
      clearTimer();
      succeed(val);
    };
    const finishErr = (err) => {
      clearTimer();
      fail(err);
    };

    const feedStdout = createJsonRpcStdoutParser((msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
        const waiter = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) {
          waiter.reject(new Error(msg.error.message || `JSON-RPC error ${msg.error.code || ''}`.trim()));
        } else {
          waiter.resolve(msg.result || {});
        }
      }
    });

    child.stdout?.on('data', (chunk) => {
      try {
        feedStdout(chunk);
      } catch (err) {
        finishErr(err);
      }
    });
    child.stderr?.on('data', (chunk) => {
      if (stderrTail.length < 1024) {
        stderrTail += String(chunk).slice(0, 1024 - stderrTail.length);
      }
    });
    child.on('error', (err) => finishErr(err));
    child.on('exit', (code, signal) => {
      if (!settled) {
        const suffix = stderrTail.trim() ? `: ${stderrTail.trim().slice(0, 200)}` : '';
        finishErr(
          new Error(`MCP server exited before completing tools/list (code=${code}, signal=${signal})${suffix}`)
        );
      }
    });

    let nextId = 1;
    const sendRequest = (method, params) => {
      const id = nextId++;
      return new Promise((resReq, rejReq) => {
        pending.set(id, { resolve: resReq, reject: rejReq });
        const line = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
        try {
          child.stdin?.write(line);
        } catch (err) {
          pending.delete(id);
          rejReq(err);
        }
      });
    };
    const sendNotification = (method, params = undefined) => {
      const msg = params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params };
      try {
        child.stdin?.write(JSON.stringify(msg) + '\n');
      } catch (err) {
        noteSuppressed('cli:mcp_introspect_send_notification', err);
      }
    };

    (async () => {
      const initResult = await sendRequest('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'burnoff', version: '3.0.0' }
      });
      const listChanged = Boolean(initResult?.capabilities?.tools?.listChanged === true);
      sendNotification('notifications/initialized');

      const allTools = [];
      let cursor = undefined;
      for (let page = 0; page < MCP_INTROSPECT_MAX_PAGES; page += 1) {
        const params = cursor ? { cursor } : {};
        const listResult = await sendRequest('tools/list', params);
        if (Array.isArray(listResult?.tools)) {
          allTools.push(...listResult.tools);
        }
        if (!listResult?.nextCursor || typeof listResult.nextCursor !== 'string') break;
        cursor = listResult.nextCursor;
      }
      finishOk({ listChanged, tools: allTools });
    })().catch(finishErr);
  });
}

/**
 * Probes a single stdio MCP server using JSON-RPC 2.0 `initialize` + `tools/list`.
 */
export async function introspectStdioMcpServer(
  server,
  {
    cwd = process.cwd(),
    env = process.env,
    timeoutMs = MCP_INTROSPECT_DEFAULT_TIMEOUT_MS,
    onBeforeSpawn = null,
    stderrStream = process.stderr
  } = {}
) {
  const command = typeof server?.command === 'string' ? server.command.trim() : '';
  if (!command) {
    return {
      ok: false,
      name: server?.name || 'unknown',
      transport: 'stdio',
      error: 'Missing command for stdio MCP server'
    };
  }
  const args = Array.isArray(server?.args) ? server.args.map((a) => String(a)) : [];
  const effectiveCwd =
    typeof server?.cwd === 'string' && server.cwd.trim() ? path.resolve(cwd, server.cwd.trim()) : path.resolve(cwd);
  const clampedTimeout = Math.max(500, Math.min(30000, Number(timeoutMs) || MCP_INTROSPECT_DEFAULT_TIMEOUT_MS));
  const childEnv = buildMinimalMcpChildEnv(env, server?.env || null);

  if (typeof onBeforeSpawn === 'function') {
    onBeforeSpawn({ serverName: server.name, command, args, cwd: effectiveCwd });
  } else if (stderrStream && typeof stderrStream.write === 'function') {
    const renderedCmd = [command, ...args].join(' ');
    stderrStream.write(`[burnoff:mcp-introspect] Spawning "${server.name}": ${renderedCmd} (cwd=${effectiveCwd})\n`);
  }

  let child = null;
  try {
    child = spawn(command, args, {
      cwd: effectiveCwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
      shell: false
    });
    const result = await runStdioMcpHandshake(child, clampedTimeout);
    const summary = summarizeToolsPayload(result.tools);
    return {
      ok: true,
      name: server.name,
      sourceFile: server.sourceFile || null,
      transport: 'stdio',
      fromCache: false,
      listChanged: result.listChanged,
      ...summary
    };
  } catch (err) {
    return {
      ok: false,
      name: server?.name || 'unknown',
      sourceFile: server?.sourceFile || null,
      transport: 'stdio',
      fromCache: false,
      toolCount: 0,
      schemaBytes: 0,
      schemaTokens: 0,
      listChanged: false,
      tools: [],
      error: err?.message || String(err)
    };
  } finally {
    if (child) killProcessTree(child);
  }
}

/**
 * Probes an HTTP / Streamable-HTTP MCP URL server with `initialize` + `tools/list`.
 */
export async function introspectUrlMcpServer(server, { timeoutMs = MCP_INTROSPECT_DEFAULT_TIMEOUT_MS } = {}) {
  const url = typeof server?.url === 'string' ? server.url.trim() : '';
  if (!url) {
    return {
      ok: false,
      name: server?.name || 'unknown',
      transport: 'http',
      error: 'Missing URL'
    };
  }
  const clampedTimeout = Math.max(500, Math.min(30000, Number(timeoutMs) || MCP_INTROSPECT_DEFAULT_TIMEOUT_MS));
  const safeHeaders = { 'content-type': 'application/json', accept: 'application/json' };
  if (server?.headers && typeof server.headers === 'object') {
    for (const [k, v] of Object.entries(server.headers)) {
      if (!/authorization|cookie|token|key|secret/i.test(k) && typeof v === 'string') {
        safeHeaders[k] = v;
      }
    }
  }
  try {
    const rpcCall = async (method, params, id) => {
      const resp = await fetch(url, {
        method: 'POST',
        headers: safeHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: AbortSignal.timeout(clampedTimeout)
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} from ${url}`);
      }
      const data = await resp.json();
      if (data?.error) throw new Error(data.error.message || 'RPC error');
      return data?.result || data || {};
    };
    const initRes = await rpcCall(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'burnoff', version: '3.0.0' }
      },
      1
    );
    const listRes = await rpcCall('tools/list', {}, 2);
    const summary = summarizeToolsPayload(Array.isArray(listRes?.tools) ? listRes.tools : []);
    return {
      ok: true,
      name: server.name,
      sourceFile: server.sourceFile || null,
      transport: 'http',
      fromCache: false,
      listChanged: Boolean(initRes?.capabilities?.tools?.listChanged === true),
      ...summary
    };
  } catch (err) {
    return {
      ok: false,
      name: server.name,
      sourceFile: server?.sourceFile || null,
      transport: 'http',
      fromCache: false,
      toolCount: 0,
      schemaBytes: 0,
      schemaTokens: 0,
      listChanged: false,
      tools: [],
      error: err?.message || String(err)
    };
  }
}

function collectTargetMcpServers({ cwd, homeDir, client = 'auto', repoOnly = false }) {
  const byName = new Map();
  const normClient = String(client || 'auto')
    .trim()
    .toLowerCase();
  const wantClaude = normClient === 'claude' || normClient === 'both' || normClient === 'auto';
  const wantAg = normClient === 'antigravity' || normClient === 'ag' || normClient === 'both' || normClient === 'auto';

  if (wantClaude) {
    const claudePaths = resolveClaudeConfigPaths({ homeDir, cwd });
    const claudeJson = repoOnly ? { parseOk: false, parsed: null } : parseJsoncReadOnly(claudePaths.claudeJson);
    const claudeServers = collectClaudeMcpServers({
      workspacePath: cwd,
      claudeJsonParsed: claudeJson.parseOk ? claudeJson.parsed : null
    });
    for (const s of claudeServers) {
      byName.set(s.name, s);
    }
  }

  if (wantAg) {
    const agPaths = resolveAntigravityConfigPaths({ homeDir, cwd });
    const projMcp = parseJsoncReadOnly(agPaths.projectMcpJson);
    const userMcp = repoOnly ? { parseOk: false, parsed: null } : parseJsoncReadOnly(agPaths.userMcpJson);
    const agScan = scanAntigravityMcpServers(userMcp, projMcp);
    for (const [name, cfg] of Object.entries(agScan.activeServersMap || {})) {
      if (byName.has(name)) continue;
      byName.set(name, {
        name,
        sourceFile: projMcp.parsed?.mcpServers?.[name] ? agPaths.projectMcpJson : agPaths.userMcpJson,
        hintTokens: Number(cfg.estimatedTokens ?? cfg.schemaTokens ?? 0) || 0,
        command: typeof cfg.command === 'string' ? cfg.command : null,
        args: Array.isArray(cfg.args) ? cfg.args.map((a) => String(a)) : [],
        cwd: typeof cfg.cwd === 'string' && cfg.cwd.trim() ? cfg.cwd.trim() : null,
        env: cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env) ? cfg.env : null,
        url: typeof cfg.url === 'string' ? cfg.url : null,
        type: typeof cfg.type === 'string' ? cfg.type : null,
        headers: cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers) ? cfg.headers : null
      });
    }
  }

  return Array.from(byName.values());
}

/**
 * Introspects all configured MCP servers sequentially with 24h `~/.burnoff/cache/mcp-introspect/` caching.
 */
export async function introspectConfiguredMcpServers({
  cwd = process.cwd(),
  homeDir = getHomeDir(),
  client = 'auto',
  repoOnly = false,
  ci = false,
  env = process.env,
  nowMs = Date.now(),
  timeoutMs = MCP_INTROSPECT_DEFAULT_TIMEOUT_MS,
  ttlMs = MCP_INTROSPECT_CACHE_TTL_MS,
  noCache = false,
  onBeforeSpawn = null,
  stderrStream = process.stderr
} = {}) {
  const gate = assertMcpIntrospectionAllowed({ ci, env });
  if (!gate.allowed) {
    return {
      ok: false,
      errorCode: gate.errorCode,
      error: gate.error,
      cacheDir: getMcpIntrospectCacheDir(homeDir),
      servers: [],
      byServer: {},
      observedToolNames: [],
      listChangedServers: [],
      totalTools: 0,
      totalSchemaTokens: 0
    };
  }

  const servers = collectTargetMcpServers({ cwd, homeDir, client, repoOnly });
  const cacheDir = getMcpIntrospectCacheDir(homeDir);
  const results = [];
  const byServer = {};
  const observedToolNames = [];
  const listChangedServers = [];
  let totalTools = 0;
  let totalSchemaTokens = 0;

  for (const srv of servers) {
    const { key, filePath } = getMcpIntrospectCachePath(srv, homeDir);
    let res = !noCache ? readCachedIntrospection(filePath, { nowMs, ttlMs }) : null;
    if (res) {
      res = {
        ...res,
        name: srv.name,
        sourceFile: srv.sourceFile || res.sourceFile || null,
        fromCache: true,
        cacheKey: key
      };
    } else if (srv.command) {
      res = await introspectStdioMcpServer(srv, { cwd, env, timeoutMs, onBeforeSpawn, stderrStream });
      res.cacheKey = key;
      if (res.ok) {
        writeCachedIntrospection(filePath, cacheDir, {
          schemaVersion: MCP_INTROSPECT_CACHE_VERSION,
          ok: true,
          cachedAtMs: nowMs,
          serverName: srv.name,
          transport: res.transport,
          toolCount: res.toolCount,
          schemaBytes: res.schemaBytes,
          schemaTokens: res.schemaTokens,
          listChanged: res.listChanged,
          tools: res.tools
        });
      }
    } else if (srv.url) {
      res = await introspectUrlMcpServer(srv, { timeoutMs });
      res.cacheKey = key;
      if (res.ok) {
        writeCachedIntrospection(filePath, cacheDir, {
          schemaVersion: MCP_INTROSPECT_CACHE_VERSION,
          ok: true,
          cachedAtMs: nowMs,
          serverName: srv.name,
          transport: res.transport,
          toolCount: res.toolCount,
          schemaBytes: res.schemaBytes,
          schemaTokens: res.schemaTokens,
          listChanged: res.listChanged,
          tools: res.tools
        });
      }
    } else {
      res = {
        ok: false,
        name: srv.name,
        sourceFile: srv.sourceFile || null,
        transport: 'unknown',
        fromCache: false,
        toolCount: 0,
        schemaBytes: 0,
        schemaTokens: 0,
        listChanged: false,
        tools: [],
        cacheKey: key,
        error: 'Server config has neither command nor url'
      };
    }

    results.push(res);
    byServer[srv.name] = res;
    if (res.ok) {
      totalTools += Number(res.toolCount || 0);
      totalSchemaTokens += Number(res.schemaTokens || 0);
      for (const tool of res.tools || []) {
        if (tool?.name) {
          observedToolNames.push(`mcp__${srv.name}__${tool.name}`);
        }
      }
      if (res.listChanged) {
        listChangedServers.push({
          serverName: srv.name,
          reason: 'tools.listChanged: true',
          source: srv.sourceFile || 'mcp-introspect'
        });
      }
    }
  }

  return {
    ok: true,
    cacheDir,
    servers: results,
    byServer,
    observedToolNames,
    listChangedServers,
    totalTools,
    totalSchemaTokens
  };
}
