/**
 * @file src/cli/startup-audit/mcp-audit.mjs
 * Eager MCP Turn-0 bloat, tool-name length, list_changed invalidation, and subagent MCP tax auditing.
 */

import fs from 'node:fs';
import path from 'node:path';
import { compareSemver } from '../../config/semver.mjs';
import { getHomeDir } from '../../config/paths.mjs';
import { noteSuppressed } from '../../storage/diagnostics.mjs';
import { CHARS_PER_TOKEN as _CHARS_PER_TOKEN, parseJsoncReadOnly } from './jsonc.mjs';

export const LIST_CHANGED_PREFIX_THRESHOLD = 20000;
export const SUBAGENT_MCP_MIN_SERVERS = 5;
export const DEFAULT_MCP_INSTRUCTIONS_TOKENS_PER_SERVER = 600;
export const COARSE_META_TOOL_MIN_SERVERS = 3;
export const COARSE_META_TOOL_MIN_TOKENS = 10000;

function isMcpServerConfigEntry(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  return (
    typeof v.command === 'string' ||
    typeof v.url === 'string' ||
    typeof v.type === 'string' ||
    Array.isArray(v.tools) ||
    Array.isArray(v.eagerTools)
  );
}

/**
 * Extracts a server-name -> config object map from an MCP JSON document,
 * ignoring top-level metadata fields such as `$schema`, `version`, or `description`.
 * @param {any} parsed
 * @returns {Record<string, any> | null}
 */
export function extractMcpServersMap(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)) {
    return parsed.mcpServers;
  }
  if (parsed.servers && typeof parsed.servers === 'object' && !Array.isArray(parsed.servers)) {
    return parsed.servers;
  }
  const filtered = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (k.startsWith('$')) continue;
    if (isMcpServerConfigEntry(v)) {
      filtered[k] = v;
    }
  }
  return Object.keys(filtered).length > 0 ? filtered : null;
}

function collectClaudeMcpServers({ workspacePath, claudeJsonParsed }) {
  const servers = new Map();
  const addMap = (serversMap, sourceFile) => {
    if (!serversMap || typeof serversMap !== 'object' || Array.isArray(serversMap)) return;
    for (const [name, cfg] of Object.entries(serversMap)) {
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      if (cfg.disabled === true || cfg.enabled === false) continue;
      const hint = Number(cfg.estimatedTokens ?? cfg.schemaTokens ?? cfg.tokenCount ?? 0);
      servers.set(name, {
        name,
        sourceFile,
        hintTokens: Number.isFinite(hint) && hint > 0 ? hint : 0,
        command: typeof cfg.command === 'string' ? cfg.command : null,
        args: Array.isArray(cfg.args) ? cfg.args.map((a) => String(a)) : [],
        cwd: typeof cfg.cwd === 'string' && cfg.cwd.trim() ? cfg.cwd.trim() : null,
        env: cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env) ? cfg.env : null,
        url: typeof cfg.url === 'string' ? cfg.url : null,
        type: typeof cfg.type === 'string' ? cfg.type : null,
        headers: cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers) ? cfg.headers : null
      });
    }
  };

  const projMcp = parseJsoncReadOnly(path.join(workspacePath, '.mcp.json'));
  if (projMcp.parseOk && projMcp.parsed) {
    addMap(extractMcpServersMap(projMcp.parsed), projMcp.path);
  }

  if (claudeJsonParsed && typeof claudeJsonParsed === 'object') {
    addMap(claudeJsonParsed.mcpServers, '~/.claude.json');
    const projects = claudeJsonParsed.projects;
    if (projects && typeof projects === 'object') {
      const normWs = path.resolve(workspacePath).replace(/\\/g, '/').toLowerCase();
      for (const [projKey, projCfg] of Object.entries(projects)) {
        if (!projCfg || typeof projCfg !== 'object') continue;
        const normKey = String(projKey || '')
          .replace(/\\/g, '/')
          .toLowerCase();
        if (normKey === normWs && projCfg.mcpServers) {
          addMap(projCfg.mcpServers, `~/.claude.json#projects[${projKey}]`);
        }
      }
    }
  }

  return Array.from(servers.values());
}

function evaluateClaudeEagerMcpGate({
  paths,
  env = process.env,
  claudeCodeVersion = null,
  claudeJsonParsed = null,
  userSettingsParsed = null,
  projSettingsParsed = null,
  projLocalSettingsParsed = null,
  mcpToolCalls7d = {},
  schemaTokensByServer = {},
  introspectedByServer = {},
  gatewaySupportsToolSearch = false
}) {
  const readLayeredEnv = (key) => {
    let val = null;
    for (const doc of [userSettingsParsed, projSettingsParsed, projLocalSettingsParsed]) {
      if (doc?.env && doc.env[key] !== undefined && String(doc.env[key]).trim() !== '') {
        val = String(doc.env[key]).trim();
      }
    }
    if (env && env[key] !== undefined && String(env[key]).trim() !== '') {
      val = String(env[key]).trim();
    }
    return val;
  };

  const enableToolSearch = readLayeredEnv('ENABLE_TOOL_SEARCH');
  const rawDisableBetas = readLayeredEnv('CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS');
  const baseUrl = readLayeredEnv('ANTHROPIC_BASE_URL');

  const isCustomGateway = Boolean(baseUrl && !/^https:\/\/api\.anthropic\.com(?:\/|$)/i.test(baseUrl));
  const disableExperimentalBetas = /^(1|true)$/i.test(String(rawDisableBetas || '').trim());
  const toolSearchDisabled = /^(false|0)$/i.test(String(enableToolSearch || '').trim());
  const toolSearchForcedOn = /^(true|1)$/i.test(String(enableToolSearch || '').trim());
  const versionCmp = claudeCodeVersion ? compareSemver(claudeCodeVersion, '2.1.304') : null;
  const versionBelow21304 = Boolean(versionCmp !== null && versionCmp < 0);

  const discovered = collectClaudeMcpServers({ workspacePath: paths.cwd, claudeJsonParsed });
  const isSshSession = Boolean(
    (env?.SSH_CONNECTION && String(env.SSH_CONNECTION).trim()) ||
    (env?.SSH_TTY && String(env.SSH_TTY).trim()) ||
    (env?.SSH_CLIENT && String(env.SSH_CLIENT).trim())
  );
  const gatewayVerified =
    gatewaySupportsToolSearch === true ||
    /^(1|true)$/i.test(
      String(
        readLayeredEnv('BURNOFF_GATEWAY_VERIFIED_TOOL_SEARCH') ||
          readLayeredEnv('CLAUDE_CODE_GATEWAY_VERIFIED_TOOL_SEARCH') ||
          ''
      ).trim()
    );

  const gateReasons = [];
  if (toolSearchDisabled) gateReasons.push('ENABLE_TOOL_SEARCH=false');
  if (disableExperimentalBetas) gateReasons.push('CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1');
  if (isSshSession && (discovered.length > 0 || toolSearchForcedOn)) {
    gateReasons.push('ssh_forced_disable_experimental_betas');
  }
  if (isCustomGateway && !gatewayVerified && discovered.length > 0) {
    if (versionBelow21304 && !toolSearchForcedOn) {
      gateReasons.push('custom_gateway_claude_code_lt_2.1.304');
    } else {
      gateReasons.push('custom_gateway_toolsearch_fallback');
    }
  }

  if (gateReasons.length === 0) {
    return {
      eagerGateActive: false,
      gateReasons: [],
      enableToolSearch,
      toolSearchDisabled,
      disableExperimentalBetas,
      isCustomGateway,
      baseUrl: baseUrl || null,
      isLocalhostProxy: Boolean(baseUrl && isLocalhostBaseUrl(baseUrl)),
      isSshSession,
      gatewayVerified,
      configuredServerCount: discovered.length,
      configuredServerNames: discovered.map((s) => s.name),
      claudeCodeVersion: claudeCodeVersion || null,
      startupTaxTokensPerTurn: 0,
      summaryLine: 'MCP startup tax: 0 tok/turn (deferred loading active)',
      unusedEagerServers: []
    };
  }

  const unusedEagerServers = [];
  let startupTaxTokensPerTurn = 0;

  for (const srv of discovered) {
    const introspected =
      introspectedByServer && typeof introspectedByServer === 'object' ? introspectedByServer[srv.name] : null;
    const introspectedTokens = introspected?.ok ? Number(introspected.schemaTokens || 0) : 0;
    const telemetryTokens = Number(schemaTokensByServer[srv.name] || 0);
    const tokensEst =
      introspectedTokens > 0
        ? introspectedTokens
        : telemetryTokens > 0
          ? telemetryTokens
          : srv.hintTokens > 0
            ? srv.hintTokens
            : 3200;
    const isEstimated = !(introspectedTokens > 0 || telemetryTokens > 0 || srv.hintTokens > 0);
    const calls7d = Number(mcpToolCalls7d[srv.name] || 0);
    startupTaxTokensPerTurn += tokensEst;
    if (calls7d === 0) {
      unusedEagerServers.push({
        name: srv.name,
        sourceFile: srv.sourceFile,
        tokensEst,
        isEstimated,
        ...(introspected?.ok ? { toolCount: introspected.toolCount, source: 'introspected' } : {}),
        calls7d
      });
    }
  }

  return {
    eagerGateActive: true,
    gateReasons,
    enableToolSearch,
    toolSearchDisabled,
    disableExperimentalBetas,
    isCustomGateway,
    baseUrl: baseUrl || null,
    isLocalhostProxy: Boolean(baseUrl && isLocalhostBaseUrl(baseUrl)),
    isSshSession,
    gatewayVerified,
    configuredServerCount: discovered.length,
    configuredServerNames: discovered.map((s) => s.name),
    claudeCodeVersion: claudeCodeVersion || null,
    startupTaxTokensPerTurn,
    summaryLine: `MCP startup tax: ~${startupTaxTokensPerTurn.toLocaleString('en-US')} tok/turn (${discovered.length} eager server${discovered.length === 1 ? '' : 's'})`,
    unusedEagerServers
  };
}

/**
 * Returns true if `rawUrl` points to a loopback / localhost proxy endpoint.
 */
export function isLocalhostBaseUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host === 'host.docker.internal' ||
      host.endsWith('.localhost')
    );
  } catch (err) {
    noteSuppressed('cli:mcp_audit_parse_base_url', err);
    return false;
  }
}

/**
 * BO-MCP-10: Eager-only coarse meta-tool coaching + local `ANTHROPIC_BASE_URL`
 * MCP proxy `CACHE-BACKFIRE TRAP` lint. Never emits coarse meta-tool advice when
 * native deferred `ToolSearch` loading is healthy (`eagerGateActive === false`).
 */
export function evaluateMcpProxyAndMetaToolCoaching({
  harness = 'claude-code',
  eagerGateActive = false,
  baseUrl = null,
  isLocalhostProxy = isLocalhostBaseUrl(baseUrl),
  gatewayVerified = false,
  toolSearchDisabled = false,
  disableExperimentalBetas = false,
  isSshSession = false,
  configuredServerCount = 0,
  configuredServerNames = [],
  startupTaxTokensPerTurn = 0,
  file = 'env'
} = {}) {
  const proxyLooksLikeMcpGateway = /mcp|proxy|gateway|router/i.test(String(baseUrl || ''));
  const proxyCacheBackfireTrap = Boolean(
    harness === 'claude-code' &&
    isLocalhostProxy &&
    !gatewayVerified &&
    !toolSearchDisabled &&
    !disableExperimentalBetas &&
    !isSshSession &&
    (configuredServerCount > 0 || proxyLooksLikeMcpGateway)
  );

  const meetsCoarseThreshold =
    configuredServerCount >= COARSE_META_TOOL_MIN_SERVERS ||
    Number(startupTaxTokensPerTurn || 0) >= COARSE_META_TOOL_MIN_TOKENS;
  const coarseMetaToolCoaching = Boolean(eagerGateActive && !proxyCacheBackfireTrap && meetsCoarseThreshold);

  const lints = [];
  let coachingNote = null;

  if (proxyCacheBackfireTrap) {
    coachingNote = `CACHE-BACKFIRE TRAP (BO-MCP-10): Localhost ANTHROPIC_BASE_URL proxy (${baseUrl}) wraps an otherwise native-deferred Claude Code setup, risking #95087 beta-header stripping (forcing eager MCP fallback) and extra proxy latency. Unset ANTHROPIC_BASE_URL to restore native ToolSearch deferral, or set BURNOFF_GATEWAY_VERIFIED_TOOL_SEARCH=1 if verified.`;
    lints.push({
      ruleId: 'BO-MCP-10',
      kind: 'proxy_cache_backfire',
      severity: 'warn',
      harness,
      file,
      message: coachingNote,
      remediation:
        'Remove unnecessary local ANTHROPIC_BASE_URL MCP proxies when native Claude Code ToolSearch deferral is available.'
    });
  } else if (coarseMetaToolCoaching) {
    coachingNote = `Eager MCP Coarse Meta-Tool Coaching (BO-MCP-10): Eager schema loading active (${configuredServerCount} servers, ~${Number(startupTaxTokensPerTurn || 0).toLocaleString('en-US')} est. tok/turn). Consolidate fine-grained MCP tools into coarse progressive-disclosure meta-tools or disable unused servers between sessions.`;
    lints.push({
      ruleId: 'BO-MCP-10',
      kind: 'eager_coarse_meta_tool',
      severity: 'info',
      harness,
      file,
      configuredServers: configuredServerNames,
      message: coachingNote,
      remediation:
        'Consolidate chatty fine-grained MCP tools behind coarse domain actions only while eager loading is unavoidable, or re-enable native ToolSearch deferral.'
    });
  }

  return {
    status: proxyCacheBackfireTrap ? 'warn' : coarseMetaToolCoaching ? 'info' : 'pass',
    eagerGateActive: Boolean(eagerGateActive),
    isLocalhostProxy: Boolean(isLocalhostProxy),
    baseUrl: baseUrl || null,
    proxyCacheBackfireTrap,
    coarseMetaToolCoaching,
    coachingNote,
    lints
  };
}

/**
 * BO-MCP-05 (#97616): Scans configured MCP tool definitions and observed Claude Code
 * MCP tool names for `mcp__<server>__<tool>` identifiers exceeding 64 characters.
 */
export function scanMcpToolNameLengthViolations({
  homeDir = getHomeDir(),
  workspacePath = process.cwd(),
  observedToolNames = [],
  manifestDirs = [],
  maxLength = 64,
  repoOnly = false,
  includeClaudeDefaults = true,
  extraMcpFiles = []
} = {}) {
  const disabledServers = new Set();
  const violationsByFullName = new Map();

  const recordViolation = (fullName, serverName, toolName, source) => {
    if (!fullName || fullName.length <= maxLength) return;
    if (disabledServers.has(serverName)) return;
    if (violationsByFullName.has(fullName)) return;
    violationsByFullName.set(fullName, {
      fullName,
      serverName,
      toolName,
      length: fullName.length,
      source
    });
  };

  const inspectServerMap = (serversMap, source) => {
    if (!serversMap || typeof serversMap !== 'object' || Array.isArray(serversMap)) return;
    for (const [serverName, cfg] of Object.entries(serversMap)) {
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      if (cfg.disabled === true || cfg.enabled === false) {
        disabledServers.add(serverName);
        continue;
      }
      disabledServers.delete(serverName);
      for (const field of ['tools', 'eagerTools']) {
        if (!Array.isArray(cfg[field])) continue;
        for (const item of cfg[field]) {
          const toolName =
            typeof item === 'string'
              ? item.trim()
              : item && typeof item === 'object' && typeof item.name === 'string'
                ? item.name.trim()
                : '';
          if (toolName) {
            recordViolation(`mcp__${serverName}__${toolName}`, serverName, toolName, source);
          }
        }
      }
    }
  };

  if (includeClaudeDefaults) {
    const projMcp = parseJsoncReadOnly(path.join(workspacePath, '.mcp.json'));
    if (projMcp.parseOk && projMcp.parsed && typeof projMcp.parsed === 'object') {
      inspectServerMap(extractMcpServersMap(projMcp.parsed), projMcp.path.replace(/\\/g, '/'));
    }

    const claudeJson = repoOnly
      ? { parseOk: false, parsed: null }
      : parseJsoncReadOnly(path.join(homeDir, '.claude.json'));
    if (claudeJson.parseOk && claudeJson.parsed && typeof claudeJson.parsed === 'object') {
      inspectServerMap(claudeJson.parsed.mcpServers, '~/.claude.json');
      const projects = claudeJson.parsed.projects;
      if (projects && typeof projects === 'object') {
        const normWs = path.resolve(workspacePath).replace(/\\/g, '/').toLowerCase();
        for (const [projKey, projCfg] of Object.entries(projects)) {
          if (!projCfg || typeof projCfg !== 'object') continue;
          const normKey = String(projKey || '')
            .replace(/\\/g, '/')
            .toLowerCase();
          if (normKey === normWs && projCfg.mcpServers) {
            inspectServerMap(projCfg.mcpServers, `~/.claude.json#projects[${projKey}]`);
          }
        }
      }
    }
  }

  for (const extraPath of Array.isArray(extraMcpFiles) ? extraMcpFiles : []) {
    if (!extraPath) continue;
    const extraMcp = parseJsoncReadOnly(extraPath);
    if (extraMcp.parseOk && extraMcp.parsed && typeof extraMcp.parsed === 'object') {
      inspectServerMap(extractMcpServersMap(extraMcp.parsed), extraMcp.path.replace(/\\/g, '/'));
    }
  }

  for (const mDir of Array.isArray(manifestDirs) ? manifestDirs : []) {
    if (!mDir || !fs.existsSync(mDir)) continue;
    let serverEntries;
    try {
      serverEntries = fs.readdirSync(mDir, { withFileTypes: true });
    } catch (err) {
      noteSuppressed('cli:mcp_audit_readdir_manifest_root', err);
      serverEntries = [];
    }
    for (const ent of serverEntries) {
      if (!ent.isDirectory()) continue;
      const serverName = ent.name;
      if (disabledServers.has(serverName)) continue;
      const srvDir = path.join(mDir, serverName);
      let files;
      try {
        files = fs.readdirSync(srvDir, { withFileTypes: true });
      } catch (err) {
        noteSuppressed('cli:mcp_audit_readdir_tool_names', err);
        continue;
      }
      for (const f of files) {
        if (!f.isFile() || !/\.json$/i.test(f.name)) continue;
        const filePath = path.join(srvDir, f.name);
        const res = parseJsoncReadOnly(filePath);
        if (!res.parseOk || !res.parsed || typeof res.parsed !== 'object') continue;
        const lowerFile = f.name.toLowerCase();
        const isMetaFile = lowerFile === 'server.json' || lowerFile === 'capabilities.json';
        const toolNames = new Set();
        if (!isMetaFile && typeof res.parsed.name === 'string' && res.parsed.name.trim()) {
          toolNames.add(res.parsed.name.trim());
        }
        if (Array.isArray(res.parsed.tools)) {
          for (const item of res.parsed.tools) {
            if (typeof item === 'string' && item.trim()) toolNames.add(item.trim());
            else if (item && typeof item === 'object' && typeof item.name === 'string' && item.name.trim()) {
              toolNames.add(item.name.trim());
            }
          }
        } else if (!isMetaFile && typeof res.parsed.name !== 'string') {
          const stem = f.name.replace(/\.json$/i, '').trim();
          if (stem) toolNames.add(stem);
        }
        const source = filePath.replace(/\\/g, '/');
        for (const toolName of toolNames) {
          recordViolation(`mcp__${serverName}__${toolName}`, serverName, toolName, source);
        }
      }
    }
  }

  if (Array.isArray(observedToolNames)) {
    for (const rawName of observedToolNames) {
      const name = String(rawName || '').trim();
      const match = name.match(/^mcp__([^_]+(?:_[^_]+)*)__(.+)$/);
      if (!match) continue;
      recordViolation(name, match[1], match[2], 'transcript');
    }
  }

  return {
    maxLength,
    violations: Array.from(violationsByFullName.values())
  };
}

function collectDisabledMcpServers({
  homeDir = getHomeDir(),
  workspacePath = process.cwd(),
  includeClaudeDefaults = true,
  extraMcpFiles = []
} = {}) {
  const disabledServers = new Set();
  const trackServerMap = (serversMap) => {
    if (!serversMap || typeof serversMap !== 'object' || Array.isArray(serversMap)) return;
    for (const [name, cfg] of Object.entries(serversMap)) {
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      if (cfg.disabled === true || cfg.enabled === false) {
        disabledServers.add(name);
      } else {
        disabledServers.delete(name);
      }
    }
  };

  if (includeClaudeDefaults) {
    const projMcp = parseJsoncReadOnly(path.join(workspacePath, '.mcp.json'));
    if (projMcp.parseOk && projMcp.parsed && typeof projMcp.parsed === 'object') {
      trackServerMap(extractMcpServersMap(projMcp.parsed));
    }

    const claudeJson = homeDir
      ? parseJsoncReadOnly(path.join(homeDir, '.claude.json'))
      : { parseOk: false, parsed: null };
    if (claudeJson.parseOk && claudeJson.parsed && typeof claudeJson.parsed === 'object') {
      trackServerMap(claudeJson.parsed.mcpServers);
      const projects = claudeJson.parsed.projects;
      if (projects && typeof projects === 'object') {
        const normWs = path.resolve(workspacePath).replace(/\\/g, '/').toLowerCase();
        for (const [projKey, projCfg] of Object.entries(projects)) {
          if (!projCfg || typeof projCfg !== 'object') continue;
          const normKey = String(projKey || '')
            .replace(/\\/g, '/')
            .toLowerCase();
          if (normKey === normWs && projCfg.mcpServers) {
            trackServerMap(projCfg.mcpServers);
          }
        }
      }
    }
  }

  for (const extraPath of Array.isArray(extraMcpFiles) ? extraMcpFiles : []) {
    if (!extraPath) continue;
    const extraMcp = parseJsoncReadOnly(extraPath);
    if (extraMcp.parseOk && extraMcp.parsed && typeof extraMcp.parsed === 'object') {
      trackServerMap(extractMcpServersMap(extraMcp.parsed));
    }
  }
  return disabledServers;
}

function hasListChangedFlag(doc) {
  if (!doc || typeof doc !== 'object') return false;
  return Boolean(
    doc.capabilities?.tools?.listChanged === true ||
    doc.result?.capabilities?.tools?.listChanged === true ||
    doc.tools?.listChanged === true ||
    doc.listChanged === true
  );
}

/**
 * BO-MCP-06 (#2812, #1923): Scans MCP configs, optional manifest dirs,
 * and runtime notifications for `tools.listChanged: true` / `notifications/tools/list_changed`,
 * guarding suppression when observed prefix <= 20k tokens.
 */
export function scanMcpListChangedCapabilities({
  homeDir = getHomeDir(),
  workspacePath = process.cwd(),
  manifestDirs = [],
  runtimeListChangedServers = [],
  maxObservedCachedPrefixTokens = null,
  cachedPrefixThreshold = LIST_CHANGED_PREFIX_THRESHOLD,
  repoOnly = false,
  includeClaudeDefaults = true,
  extraMcpFiles = []
} = {}) {
  const disabledServers = collectDisabledMcpServers({
    homeDir: repoOnly ? null : homeDir,
    workspacePath,
    includeClaudeDefaults,
    extraMcpFiles
  });
  const flaggedByServer = new Map();

  const recordFlagged = (serverName, reason, source) => {
    const name = String(serverName || '').trim();
    if (!name || disabledServers.has(name) || flaggedByServer.has(name)) return;
    flaggedByServer.set(name, {
      serverName: name,
      reason,
      source: String(source || '').replace(/\\/g, '/')
    });
  };

  const inspectConfigMap = (serversMap, source) => {
    if (!serversMap || typeof serversMap !== 'object' || Array.isArray(serversMap)) return;
    for (const [name, cfg] of Object.entries(serversMap)) {
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      if (cfg.disabled === true || cfg.enabled === false) continue;
      if (hasListChangedFlag(cfg)) {
        recordFlagged(name, 'tools.listChanged: true', source);
      }
    }
  };

  if (includeClaudeDefaults) {
    const projMcp = parseJsoncReadOnly(path.join(workspacePath, '.mcp.json'));
    if (projMcp.parseOk && projMcp.parsed && typeof projMcp.parsed === 'object') {
      inspectConfigMap(extractMcpServersMap(projMcp.parsed), projMcp.path);
    }

    const claudeJson = repoOnly
      ? { parseOk: false, parsed: null }
      : parseJsoncReadOnly(path.join(homeDir, '.claude.json'));
    if (claudeJson.parseOk && claudeJson.parsed && typeof claudeJson.parsed === 'object') {
      inspectConfigMap(claudeJson.parsed.mcpServers, '~/.claude.json');
      const projects = claudeJson.parsed.projects;
      if (projects && typeof projects === 'object') {
        const normWs = path.resolve(workspacePath).replace(/\\/g, '/').toLowerCase();
        for (const [projKey, projCfg] of Object.entries(projects)) {
          if (!projCfg || typeof projCfg !== 'object') continue;
          const normKey = String(projKey || '')
            .replace(/\\/g, '/')
            .toLowerCase();
          if (normKey === normWs && projCfg.mcpServers) {
            inspectConfigMap(projCfg.mcpServers, `~/.claude.json#projects[${projKey}]`);
          }
        }
      }
    }
  }

  for (const extraPath of Array.isArray(extraMcpFiles) ? extraMcpFiles : []) {
    if (!extraPath) continue;
    const extraMcp = parseJsoncReadOnly(extraPath);
    if (extraMcp.parseOk && extraMcp.parsed && typeof extraMcp.parsed === 'object') {
      inspectConfigMap(extractMcpServersMap(extraMcp.parsed), extraMcp.path);
    }
  }

  for (const mDir of Array.isArray(manifestDirs) ? manifestDirs : []) {
    if (!mDir || !fs.existsSync(mDir)) continue;
    let serverEntries;
    try {
      serverEntries = fs.readdirSync(mDir, { withFileTypes: true });
    } catch (err) {
      noteSuppressed('cli:mcp_audit_readdir_list_changed_root', err);
      serverEntries = [];
    }
    for (const ent of serverEntries) {
      if (!ent.isDirectory()) continue;
      const serverName = ent.name;
      if (disabledServers.has(serverName)) continue;
      const srvDir = path.join(mDir, serverName);
      let files;
      try {
        files = fs.readdirSync(srvDir, { withFileTypes: true });
      } catch (err) {
        noteSuppressed('cli:mcp_audit_readdir_list_changed', err);
        continue;
      }
      for (const f of files) {
        if (!f.isFile() || !/\.json$/i.test(f.name)) continue;
        const filePath = path.join(srvDir, f.name);
        const res = parseJsoncReadOnly(filePath);
        if (!res.parseOk || !res.parsed || typeof res.parsed !== 'object') continue;
        if (hasListChangedFlag(res.parsed)) {
          recordFlagged(serverName, 'tools.listChanged: true', filePath);
        }
      }
    }
  }

  if (Array.isArray(runtimeListChangedServers)) {
    for (const item of runtimeListChangedServers) {
      if (typeof item === 'string') {
        recordFlagged(item, 'notifications/tools/list_changed', 'transcript');
      } else if (item && typeof item === 'object' && item.serverName) {
        recordFlagged(item.serverName, item.reason || 'notifications/tools/list_changed', item.source || 'transcript');
      }
    }
  }

  const flaggedServers = Array.from(flaggedByServer.values());
  const hasTelemetryPrefix =
    typeof maxObservedCachedPrefixTokens === 'number' && Number.isFinite(maxObservedCachedPrefixTokens);
  const suppressedByPrefixGuard =
    flaggedServers.length > 0 && hasTelemetryPrefix && maxObservedCachedPrefixTokens <= cachedPrefixThreshold;
  const status = flaggedServers.length === 0 ? 'pass' : suppressedByPrefixGuard ? 'info' : 'warn';

  return {
    status,
    flaggedServers,
    suppressedByPrefixGuard,
    maxObservedCachedPrefixTokens: hasTelemetryPrefix ? maxObservedCachedPrefixTokens : null,
    cachedPrefixThreshold
  };
}

/**
 * BO-MCP-09 (#104791, #98438): Estimates per-subagent `mcp_instructions_delta` tax
 * when > 5 connected MCP servers coexist with spawned or defined subagents.
 */
export function estimateSubagentMcpInstructionsTax({
  connectedServerNames = [],
  subagentCount = 0,
  observedMcpInstructionsDeltaChars = 0,
  minServers = SUBAGENT_MCP_MIN_SERVERS,
  tokensPerServerFallback = DEFAULT_MCP_INSTRUCTIONS_TOKENS_PER_SERVER
} = {}) {
  const uniqueServers = [];
  const seen = new Set();
  for (const raw of Array.isArray(connectedServerNames) ? connectedServerNames : []) {
    const name = String(raw || '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    uniqueServers.push(name);
  }

  const connectedServerCount = uniqueServers.length;
  const count = Math.max(0, Number(subagentCount) || 0);
  const triggered = connectedServerCount > minServers && count > 0;

  if (!triggered) {
    return {
      status: 'pass',
      triggered: false,
      connectedServerCount,
      minServers,
      subagentCount: count,
      perSubagentTokensEst: 0,
      totalTaxTokens: 0,
      isEstimated: true
    };
  }

  const observedChars = Number(observedMcpInstructionsDeltaChars) || 0;
  const isEstimated = !(observedChars > 0);
  const perSubagentTokensEst =
    observedChars > 0 ? Math.ceil(observedChars / 4) : connectedServerCount * tokensPerServerFallback;

  return {
    status: 'warn',
    triggered: true,
    connectedServerCount,
    minServers,
    subagentCount: count,
    perSubagentTokensEst,
    totalTaxTokens: perSubagentTokensEst * count,
    isEstimated
  };
}

/**
 * @param {{ cwd?: string, projectHooks?: any, userHooks?: any, acpAgentCommand?: string | null }} [opts]
 */
function collectAntigravityCommandSources({
  cwd = undefined,
  projectHooks = undefined,
  userHooks = undefined,
  acpAgentCommand = null
} = {}) {
  const sources = [];
  if (typeof acpAgentCommand === 'string' && acpAgentCommand.trim()) {
    sources.push({ source: 'cli:acpAgentCommand', cmd: acpAgentCommand.trim() });
  }
  const pkg = parseJsoncReadOnly(path.join(cwd, 'package.json'));
  if (pkg.parseOk && pkg.parsed?.scripts && typeof pkg.parsed.scripts === 'object') {
    for (const [name, cmd] of Object.entries(pkg.parsed.scripts)) {
      if (typeof cmd === 'string' && cmd.trim()) {
        sources.push({ source: `package.json#scripts.${name}`, cmd: cmd.trim() });
      }
    }
  }
  for (const hookLayer of [projectHooks, userHooks]) {
    const hooksObj = hookLayer?.parsed?.hooks;
    const hookFile = String(hookLayer?.path || 'hooks.json').replace(/\\/g, '/');
    if (!hooksObj || typeof hooksObj !== 'object') continue;
    for (const entries of Object.values(hooksObj)) {
      if (!Array.isArray(entries)) continue;
      for (const ent of entries) {
        const list = Array.isArray(ent?.hooks) ? ent.hooks : [ent];
        for (const item of list) {
          if (typeof item?.command === 'string' && item.command.trim()) {
            sources.push({ source: hookFile, cmd: item.command.trim() });
          }
        }
      }
    }
  }
  return sources;
}

/**
 * Runs Turn-0 startup config, rules-count, and MCP config audit for Google Antigravity.
 */

export { collectClaudeMcpServers, evaluateClaudeEagerMcpGate, collectAntigravityCommandSources };
