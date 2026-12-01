/**
 * @file src/guards/prefix-guard.mjs
 * Shared runtime prompt-prefix integrity guard (`BO-MOD-02` & `BO-PFX-01`)
 * invoked by `UserPromptSubmit` and `PreToolUse` hooks.
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveModelRateCard } from '../config/pricing.mjs';
import { effortChangePreservesCache, resolveEffortLevel } from '../config/effort.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';

export function isOpenAiModel(modelId = '') {
  return /^(?:openai\/)?(?:gpt-|o[134](?:-|$)|codex)/i.test(String(modelId || '').trim());
}

function hashText(str = '') {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function readMcpSection(filePath, cwd) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const keys = new Set();
    if (parsed?.mcpServers && typeof parsed.mcpServers === 'object') {
      for (const k of Object.keys(parsed.mcpServers)) {
        if (k) keys.add(k);
      }
    }
    if (cwd && parsed?.projects?.[cwd]?.mcpServers && typeof parsed.projects[cwd].mcpServers === 'object') {
      for (const k of Object.keys(parsed.projects[cwd].mcpServers)) {
        if (k) keys.add(k);
      }
    }
    return {
      len: raw.length,
      hash: hashText(raw),
      keys: [...keys].sort()
    };
  } catch (err) {
    noteSuppressed('guards:prefix_read_mcp_section', err);
    return null;
  }
}

/**
 * Computes a deterministic fingerprint of `.mcp.json` (cwd) and `~/.claude.json` (homeDir)
 * so mid-session MCP server edits/reloads can be detected across turns.
 */
export function computeMcpConfigFingerprint(cwd = '', homeDir = '') {
  const parts = [];
  if (cwd) {
    const cwdSection = readMcpSection(path.join(cwd, '.mcp.json'), cwd);
    if (cwdSection) {
      parts.push(`cwd:${cwdSection.len}:${cwdSection.hash}:${cwdSection.keys.join(',')}`);
    }
  }
  if (homeDir) {
    const homeSection = readMcpSection(path.join(homeDir, '.claude.json'), cwd);
    if (homeSection && homeSection.keys.length > 0) {
      parts.push(`home:${homeSection.len}:${homeSection.hash}:${homeSection.keys.join(',')}`);
    }
  }
  return parts.join('|');
}

/**
 * Extracts normalized cache-read, cache-creation, uncached, prompt-token, and message-count
 * metrics from Anthropic, Gemini, or synthetic hook usage payloads.
 */
export function extractUsageMetrics(event = {}) {
  const u =
    (event.usage && typeof event.usage === 'object' ? event.usage : null) ||
    (event.context_window?.current_usage && typeof event.context_window.current_usage === 'object'
      ? event.context_window.current_usage
      : null) ||
    event ||
    {};

  const cacheRead = Math.max(
    0,
    Number(u.cache_read_input_tokens ?? u.cachedTokens ?? u.cacheReadTokens ?? u.cached_tokens ?? 0) || 0
  );

  const explicitCreation = u.cache_creation_input_tokens ?? u.cacheCreationTokens ?? u.cache_creation_tokens;
  const cacheWrite5mTokens = Math.max(
    0,
    Number(
      u.cache_creation?.ephemeral_5m_input_tokens ??
        u.cache_creation_ephemeral_5m_input_tokens ??
        u.cacheWrite5mTokens ??
        u.cache_write_5m_tokens ??
        0
    ) || 0
  );
  const cacheWrite1hTokens = Math.max(
    0,
    Number(
      u.cache_creation?.ephemeral_1h_input_tokens ??
        u.cache_creation_ephemeral_1h_input_tokens ??
        u.cacheWrite1hTokens ??
        u.cache_write_1h_tokens ??
        0
    ) || 0
  );
  const splitCreation = cacheWrite5mTokens + cacheWrite1hTokens;
  const cacheCreation = Math.max(
    0,
    explicitCreation !== undefined && explicitCreation !== null ? Number(explicitCreation) || 0 : splitCreation || 0
  );
  const observedTtlTier = cacheWrite1hTokens > 0 ? '1h' : cacheWrite5mTokens > 0 ? '5m' : null;
  const speed = String(u.speed ?? event.speed ?? '')
    .trim()
    .toLowerCase();
  const stopReason = String(event.stop_reason ?? event.message?.stop_reason ?? '')
    .trim()
    .toLowerCase();

  const uncached = Math.max(0, Number(u.input_tokens ?? u.uncachedTokens ?? u.uncached_tokens ?? 0) || 0);

  const rawPrompt = u.promptTokens ?? u.prompt_tokens ?? event.promptTokens ?? event.context_window?.total_input_tokens;
  const promptTokens =
    rawPrompt !== undefined && rawPrompt !== null && Number.isFinite(Number(rawPrompt))
      ? Math.max(0, Number(rawPrompt))
      : cacheRead + cacheCreation + uncached;

  let messageCount = null;
  if (Array.isArray(event.messages)) {
    messageCount = event.messages.length;
  } else {
    const rawMsgCount = event.messageCount ?? event.message_count;
    if (rawMsgCount !== undefined && rawMsgCount !== null && Number.isFinite(Number(rawMsgCount))) {
      messageCount = Math.max(0, Math.floor(Number(rawMsgCount)));
    }
  }

  const thinkingTokens = Math.max(
    0,
    Number(
      u.thinking_tokens ??
        u.thinkingTokens ??
        u.output_tokens_details?.thinking_tokens ??
        u.output_tokens_details?.reasoning_tokens ??
        u.completion_tokens_details?.reasoning_tokens ??
        u.reasoning_tokens ??
        u.reasoningTokens ??
        0
    ) || 0
  );
  const thinkingTokensEstimated = Boolean(u.thinkingTokensEstimated ?? event.thinkingTokensEstimated ?? false);
  const outputTokens = Math.max(0, Number(u.output_tokens ?? u.outputTokens ?? u.completion_tokens ?? 0) || 0);
  const hasCacheUsageFields = Boolean(
    u.cache_read_input_tokens !== undefined ||
    u.cache_creation_input_tokens !== undefined ||
    u.cache_creation !== undefined ||
    u.cacheReadTokens !== undefined ||
    u.cacheCreationTokens !== undefined ||
    u.cachedTokens !== undefined ||
    u.cached_tokens !== undefined
  );

  return {
    cacheRead,
    cacheCreation,
    cacheWrite5mTokens,
    cacheWrite1hTokens,
    observedTtlTier,
    speed,
    stopReason,
    uncached,
    promptTokens,
    thinkingTokens,
    thinkingTokensEstimated,
    outputTokens,
    messageCount,
    hasCacheUsageFields
  };
}

const TRANSCRIPT_TAIL_BYTES = 32 * 1024;
const TRANSCRIPT_TAIL_CACHE_MAX = 16;
const transcriptTailCache = new Map();

/**
 * Performs a bounded 32 KB reverse-tail read on a Claude Code JSONL transcript
 * and returns usage/TTL metadata from the latest assistant entry, cached by mtime+size.
 */
export function readLatestTranscriptTailMeta(transcriptPath = '') {
  const tPath = String(transcriptPath || '').trim();
  if (!tPath) return null;

  let st;
  try {
    st = fs.statSync(tPath);
    if (!st.isFile() || st.size === 0) return null;
  } catch (err) {
    noteSuppressed('guards:prefix_stat_transcript', err);
    return null;
  }

  const cacheKey = `${tPath}:${st.mtimeMs}:${st.size}`;
  if (transcriptTailCache.has(cacheKey)) {
    return transcriptTailCache.get(cacheKey);
  }

  const startOffset = Math.max(0, st.size - TRANSCRIPT_TAIL_BYTES);
  const bytesToRead = st.size - startOffset;
  let tailText = '';
  let fd = null;
  try {
    fd = fs.openSync(tPath, 'r');
    const buf = Buffer.allocUnsafe(bytesToRead);
    const n = fs.readSync(fd, buf, 0, bytesToRead, startOffset);
    tailText = n > 0 ? buf.subarray(0, n).toString('utf8') : '';
  } catch (err) {
    noteSuppressed('guards:prefix_read_transcript_tail', err);
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        noteSuppressed('guards:prefix_close_transcript_fd', closeErr);
      }
    }
  }

  let result = null;
  if (tailText) {
    const lines = tailText.split(/\r?\n/);
    const minIdx = startOffset > 0 ? 1 : 0;
    for (let i = lines.length - 1; i >= minIdx; i -= 1) {
      const line = lines[i].trim();
      if (!line) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch (err) {
        noteSuppressed('guards:prefix_parse_transcript_line', err);
        continue;
      }
      if (!row || typeof row !== 'object') continue;
      if (row.type === 'PLANNER_RESPONSE') {
        const inputTok = Math.max(0, Number(row.input_tokens ?? row.inputTokens ?? 0));
        const cacheReadTok = Math.max(0, Number(row.cache_read_tokens ?? row.cacheReadTokens ?? 0));
        const outputTok = Math.max(0, Number(row.output_tokens ?? row.outputTokens ?? 0));
        const rawCalls = Array.isArray(row.tool_calls)
          ? row.tool_calls
          : Array.isArray(row.toolCalls)
            ? row.toolCalls
            : [];
        const stepIdx = row.step_index ?? row.stepIndex ?? null;
        result = {
          observedTtlTier: null,
          cacheWrite5mTokens: 0,
          cacheWrite1hTokens: 0,
          speed: null,
          stopReason: String(row.stop_reason ?? row.stopReason ?? '').trim() || null,
          model: String(row.model || '').trim(),
          messageId: String(row.message_id || row.messageId || (stepIdx !== null ? `step:${stepIdx}` : '')).trim(),
          stepIndex: stepIdx,
          cacheRead: cacheReadTok,
          cacheCreation: 0,
          inputTokens: inputTok,
          outputTokens: outputTok,
          totalPromptTokens: inputTok + cacheReadTok,
          toolCallCount: rawCalls.length,
          promptCacheRequested: null,
          hasCacheUsageFields: true
        };
        break;
      }
      const usageObj = row.message?.usage || row.usage;
      const isAssistant =
        row.type === 'assistant' ||
        row.message?.role === 'assistant' ||
        Boolean(usageObj && typeof usageObj === 'object');
      if (!isAssistant || !usageObj || typeof usageObj !== 'object') continue;

      const metrics = extractUsageMetrics({
        usage: usageObj,
        stop_reason: row.message?.stop_reason ?? row.stop_reason,
        speed: usageObj.speed ?? row.speed
      });
      const contentArr = Array.isArray(row.message?.content)
        ? row.message.content
        : Array.isArray(row.content)
          ? row.content
          : [];
      const toolCallCount = contentArr.filter((b) => b && typeof b === 'object' && b.type === 'tool_use').length;
      const stepIdx = row.step_index ?? row.stepIndex ?? null;
      result = {
        observedTtlTier: metrics.observedTtlTier,
        cacheWrite5mTokens: metrics.cacheWrite5mTokens,
        cacheWrite1hTokens: metrics.cacheWrite1hTokens,
        speed: metrics.speed,
        stopReason: metrics.stopReason,
        model: String(row.message?.model || row.model || '').trim(),
        messageId: String(row.message?.id || row.uuid || '').trim(),
        stepIndex: stepIdx,
        cacheRead: metrics.cacheRead,
        cacheCreation: metrics.cacheCreation,
        inputTokens: metrics.uncached,
        outputTokens: metrics.outputTokens,
        totalPromptTokens: metrics.uncached + metrics.cacheRead + metrics.cacheCreation,
        toolCallCount,
        promptCacheRequested: row.promptCacheRequested ?? row.message?.promptCacheRequested ?? null,
        hasCacheUsageFields: metrics.hasCacheUsageFields
      };
      break;
    }
  }

  if (transcriptTailCache.size >= TRANSCRIPT_TAIL_CACHE_MAX) {
    const oldestKey = transcriptTailCache.keys().next().value;
    if (oldestKey !== undefined) transcriptTailCache.delete(oldestKey);
  }
  transcriptTailCache.set(cacheKey, result);
  return result;
}

/**
 * Resolves the live observed prompt-cache TTL tier (`'1h'` | `'5m'` | `null`)
 * from explicit event fields, live usage metrics, or the transcript JSONL tail.
 */
export function resolveObservedTtlTier(event = {}, { transcriptPath = '' } = {}) {
  const explicitTier = String(event.cacheTtlTier ?? event.cache_ttl_tier ?? '')
    .trim()
    .toLowerCase();
  if (explicitTier === '1h' || explicitTier === '5m') return explicitTier;

  const usageTier = extractUsageMetrics(event).observedTtlTier;
  if (usageTier) return usageTier;

  const tPath = String(transcriptPath || event.transcript_path || event.transcriptPath || '').trim();
  if (tPath) {
    return readLatestTranscriptTailMeta(tPath)?.observedTtlTier || null;
  }
  return null;
}

/**
 * Returns true only for bare tool-name-position `permissions.deny` rules
 * (`Bash`, `WebFetch`, `Bash(*)`, `mcp__*`, `mcp__*(*)`, `*`), rejecting scoped rules
 * like `Bash(rm *)` or `WebFetch(domain:example.com)`.
 */
export function isToolNamePositionDenyRule(rule = '') {
  const s = String(rule || '').trim();
  if (!s) return false;
  if (s.includes('(')) {
    return /^[A-Za-z0-9_.*-]+\(\s*\*\s*\)$/.test(s);
  }
  return /^[A-Za-z0-9_.*-]+$/.test(s);
}

function readSettingsJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (err) {
    noteSuppressed('guards:prefix_read_settings_json', err);
    return null;
  }
}

function readLayeredSettingsDocs(cwd = '', homeDir = '') {
  const candidates = [
    homeDir ? path.join(homeDir, '.claude', 'settings.json') : '',
    cwd ? path.join(cwd, '.claude', 'settings.json') : '',
    cwd ? path.join(cwd, '.claude', 'settings.local.json') : ''
  ].filter(Boolean);
  return candidates.map((p) => readSettingsJsonSafe(p)).filter(Boolean);
}

function readLayeredEnvValue(settingsDocs, activeEnv, key) {
  let val = '';
  for (const doc of settingsDocs) {
    if (doc?.env && doc.env[key] !== undefined && String(doc.env[key]).trim() !== '') {
      val = String(doc.env[key]).trim();
    }
  }
  if (activeEnv && activeEnv[key] !== undefined && String(activeEnv[key]).trim() !== '') {
    val = String(activeEnv[key]).trim();
  }
  return val;
}

/**
 * Resolves a non-first-party `ANTHROPIC_BASE_URL` across layered Claude settings and `env`.
 * Returns `''` when unset or pointing directly to `https://api.anthropic.com`.
 */
export function resolveCustomGatewayBaseUrl({ cwd = '', homeDir = '', env = undefined } = {}) {
  const settingsDocs = readLayeredSettingsDocs(cwd, homeDir);
  const activeEnv = env && typeof env === 'object' ? env : globalThis.process?.env || {};
  const baseUrl = readLayeredEnvValue(settingsDocs, activeEnv, 'ANTHROPIC_BASE_URL');
  if (!baseUrl || /^https:\/\/api\.anthropic\.com(?:\/|$)/i.test(baseUrl)) {
    return '';
  }
  return baseUrl;
}

/**
 * Computes a deterministic fingerprint of bare-tool-position `permissions.deny` rules
 * across `~/.claude/settings.json`, `.claude/settings.json`, and `.claude/settings.local.json`.
 * Returns `'deny:0'` when empty so adding the first or removing the last rule always diffs.
 */
export function computeDenyToolRulesFingerprint(cwd = '', homeDir = '') {
  const settingsDocs = readLayeredSettingsDocs(cwd, homeDir);
  const rulesSet = new Set();
  for (const parsed of settingsDocs) {
    const denyList = parsed?.permissions?.deny;
    if (!Array.isArray(denyList)) continue;
    for (const rawRule of denyList) {
      if (typeof rawRule !== 'string') continue;
      const trimmed = rawRule.trim();
      if (isToolNamePositionDenyRule(trimmed)) {
        rulesSet.add(trimmed);
      }
    }
  }

  const rules = [...rulesSet].sort();
  if (rules.length === 0) return 'deny:0';
  return `deny:${rules.length}:${hashText(rules.join('\n'))}:${rules.join(',')}`;
}

/**
 * Returns true when ToolSearch deferral is disabled/unavailable (eager tool loading active),
 * meaning bare-tool deny-rule edits mutate the tool-definitions array and break the cache.
 */
export function isEagerToolLoadingActive({ cwd = '', homeDir = '', env = undefined } = {}) {
  const settingsDocs = readLayeredSettingsDocs(cwd, homeDir);
  const activeEnv = env && typeof env === 'object' ? env : globalThis.process?.env || {};

  if (/^(?:false|0)$/i.test(readLayeredEnvValue(settingsDocs, activeEnv, 'ENABLE_TOOL_SEARCH'))) return true;
  if (/^(?:1|true)$/i.test(readLayeredEnvValue(settingsDocs, activeEnv, 'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS'))) {
    return true;
  }
  if (
    String(activeEnv.SSH_CONNECTION || '').trim() ||
    String(activeEnv.SSH_TTY || '').trim() ||
    String(activeEnv.SSH_CLIENT || '').trim()
  ) {
    return true;
  }

  const baseUrl = resolveCustomGatewayBaseUrl({ cwd, homeDir, env: activeEnv });
  if (baseUrl) {
    const gatewayVerified =
      /^(?:1|true)$/i.test(readLayeredEnvValue(settingsDocs, activeEnv, 'BURNOFF_GATEWAY_VERIFIED_TOOL_SEARCH')) ||
      /^(?:1|true)$/i.test(readLayeredEnvValue(settingsDocs, activeEnv, 'CLAUDE_CODE_GATEWAY_VERIFIED_TOOL_SEARCH'));
    if (!gatewayVerified) return true;
  }

  return false;
}

/**
 * Resolves the live fast-mode state (`'fast'` | `'standard'` | `''`) from event usage,
 * explicit event fields, transcript tail metadata, or layered Claude settings `fastMode`.
 */
export function resolveObservedFastMode(event = {}, { cwd = '', homeDir = '', transcriptPath = '' } = {}) {
  const usageSpeed = extractUsageMetrics(event).speed;
  if (usageSpeed === 'fast' || usageSpeed === 'standard') return usageSpeed;

  const rawBool = event.fastMode ?? event.fast_mode;
  if (typeof rawBool === 'boolean') return rawBool ? 'fast' : 'standard';

  const tPath = String(transcriptPath || event.transcript_path || event.transcriptPath || '').trim();
  if (tPath) {
    const tailSpeed = readLatestTranscriptTailMeta(tPath)?.speed;
    if (tailSpeed === 'fast' || tailSpeed === 'standard') return tailSpeed;
  }

  const settingsDocs = readLayeredSettingsDocs(cwd, homeDir);
  let settingsFastMode = '';
  for (const doc of settingsDocs) {
    if (typeof doc?.fastMode === 'boolean') {
      settingsFastMode = doc.fastMode ? 'fast' : 'standard';
    }
  }
  return settingsFastMode;
}

function hasNonEmptySection(value) {
  if (!value) return false;
  if (typeof value === 'string') return Boolean(value.trim());
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return false;
}

function classifyInstalledPluginKinds(installPath = '') {
  const root = String(installPath || '').trim();
  if (!root || !fs.existsSync(root)) return null;
  const kinds = [];

  const mcpFile = readSettingsJsonSafe(path.join(root, '.mcp.json'));
  const lspFile = readSettingsJsonSafe(path.join(root, '.lsp.json'));
  const manifest = readSettingsJsonSafe(path.join(root, '.claude-plugin', 'plugin.json'));

  const hasMcp =
    Boolean(
      mcpFile && (hasNonEmptySection(mcpFile.mcpServers) || Object.keys(mcpFile).some((k) => k !== 'mcpServers'))
    ) || Boolean(manifest && hasNonEmptySection(manifest.mcpServers));
  const hasLsp =
    Boolean(lspFile && Object.keys(lspFile).length > 0) || Boolean(manifest && hasNonEmptySection(manifest.lspServers));

  if (hasMcp) kinds.push('mcp');
  if (hasLsp) kinds.push('lsp');
  return kinds;
}

function loadInstalledPluginPaths(homeDir = '') {
  const map = new Map();
  if (!homeDir) return map;
  const registry = readSettingsJsonSafe(path.join(homeDir, '.claude', 'plugins', 'installed_plugins.json'));
  if (!registry) return map;

  const entriesSource =
    registry.plugins && typeof registry.plugins === 'object' && !Array.isArray(registry.plugins)
      ? registry.plugins
      : registry;

  for (const [pluginId, rawVal] of Object.entries(entriesSource)) {
    if (!pluginId || pluginId === 'version') continue;
    let installPath = '';
    if (typeof rawVal === 'string') {
      installPath = rawVal.trim();
    } else if (Array.isArray(rawVal)) {
      for (const item of rawVal) {
        if (item && typeof item === 'object' && typeof item.installPath === 'string' && item.installPath.trim()) {
          installPath = item.installPath.trim();
          break;
        }
      }
    } else if (rawVal && typeof rawVal === 'object' && typeof rawVal.installPath === 'string') {
      installPath = rawVal.installPath.trim();
    }
    if (installPath) map.set(pluginId, installPath);
  }
  return map;
}

/**
 * Computes a deterministic fingerprint of enabled MCP-providing and LSP plugins across
 * layered Claude settings, excluding skill/hook/agent/theme-only plugins.
 * Returns `'plugins:0'` when none are enabled.
 */
export function computePluginToolsetFingerprint(cwd = '', homeDir = '') {
  const settingsDocs = readLayeredSettingsDocs(cwd, homeDir);
  const enabledState = new Map();

  for (const doc of settingsDocs) {
    if (doc?.enabledPlugins && typeof doc.enabledPlugins === 'object' && !Array.isArray(doc.enabledPlugins)) {
      for (const [id, enabled] of Object.entries(doc.enabledPlugins)) {
        const key = String(id || '').trim();
        if (key) enabledState.set(key, Boolean(enabled));
      }
    }
    if (Array.isArray(doc?.plugins)) {
      for (const entry of doc.plugins) {
        if (typeof entry === 'string' && entry.trim()) {
          enabledState.set(entry.trim(), true);
        } else if (entry && typeof entry === 'object') {
          const key = String(entry.id || entry.name || entry.plugin || '').trim();
          if (key) enabledState.set(key, entry.enabled !== false);
        }
      }
    }
  }

  const installPaths = loadInstalledPluginPaths(homeDir);
  const included = [];
  for (const [pluginId, isEnabled] of enabledState.entries()) {
    if (!isEnabled) continue;
    const installPath = installPaths.get(pluginId);
    const diskKinds = installPath ? classifyInstalledPluginKinds(installPath) : null;
    if (diskKinds !== null) {
      if (diskKinds.length > 0) {
        included.push(`${pluginId}:${diskKinds.join('+')}`);
      }
      continue;
    }
    if (/(?:^|[-_/@])(?:lsp|mcp)(?:$|[-_/@])/i.test(pluginId)) {
      included.push(pluginId);
    }
  }

  included.sort();
  if (included.length === 0) return 'plugins:0';
  return `plugins:${included.length}:${hashText(included.join('\n'))}:${included.join(',')}`;
}

function normalizeCwdKey(cwd = '') {
  const raw = String(cwd || '').trim();
  if (!raw) return '';
  const normalized = path.resolve(raw).replace(/\\/g, '/').replace(/\/+$/, '');
  return globalThis.process?.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Computes a deterministic fingerprint of thinking configuration (`alwaysThinkingEnabled`
 * and `MAX_THINKING_TOKENS`) across layered Claude settings and `env`.
 */
export function computeThinkingConfigFingerprint({ cwd = '', homeDir = '', env = undefined } = {}) {
  const settingsDocs = readLayeredSettingsDocs(cwd, homeDir);
  const activeEnv = env && typeof env === 'object' ? env : globalThis.process?.env || {};

  let always = 'unset';
  let max = 'unset';
  for (const doc of settingsDocs) {
    if (typeof doc?.alwaysThinkingEnabled === 'boolean') {
      always = doc.alwaysThinkingEnabled ? 'true' : 'false';
    }
    if (
      doc?.maxThinkingTokens !== undefined &&
      doc.maxThinkingTokens !== null &&
      String(doc.maxThinkingTokens).trim() !== ''
    ) {
      max = String(doc.maxThinkingTokens).trim();
    }
    if (doc?.env && doc.env.MAX_THINKING_TOKENS !== undefined && String(doc.env.MAX_THINKING_TOKENS).trim() !== '') {
      max = String(doc.env.MAX_THINKING_TOKENS).trim();
    }
  }
  if (activeEnv?.MAX_THINKING_TOKENS !== undefined && String(activeEnv.MAX_THINKING_TOKENS).trim() !== '') {
    max = String(activeEnv.MAX_THINKING_TOKENS).trim();
  }

  return `thinking:always=${always}|max=${max}`;
}

function resolveModel(event = {}, explicitModel = '') {
  if (explicitModel) return String(explicitModel).trim();
  if (typeof event.model === 'string') return event.model.trim();
  if (event.model && typeof event.model === 'object') {
    return String(event.model.id || event.model.name || '').trim();
  }
  return '';
}

function resolveEffort(event = {}, explicitEffort = '', env = undefined) {
  return resolveEffortLevel(event, { explicitEffort, env });
}

/**
 * Evaluates whether prompt tokens are approaching or crossing the active model's
 * global long-context pricing cliff (`BO-CLF-01`, default 90% warn ratio).
 */
export function evaluatePreCliffAlarm({ model = '', promptTokens = 0, policy = null, prior = null } = {}) {
  const prevStage = prior?.lastCliffStage || null;
  if (!model || policy?.guards?.preCliffEnabled === false || !(promptTokens > 0)) {
    return { finding: null, nextCliffStage: prevStage };
  }
  const card = resolveModelRateCard({ model, promptTokens });
  const cliff = Number(card?.cliffThresholdTokens || 0);
  if (!cliff || !Number.isFinite(cliff)) {
    return { finding: null, nextCliffStage: prevStage };
  }

  const rawRatio = Number(policy?.guards?.preCliffWarnRatio ?? 0.9);
  const warnRatio = Number.isFinite(rawRatio) && rawRatio > 0 && rawRatio < 1 ? rawRatio : 0.9;
  const warnAt = Math.floor(cliff * warnRatio);

  if (promptTokens > cliff) {
    if (prevStage !== 'crossed') {
      return {
        nextCliffStage: 'crossed',
        finding: {
          detectorId: 'BO-CLF-01',
          subType: 'CLIFF_CROSSED',
          reason:
            `[Burnoff BO-CLF-01 Long-Context Cliff Crossed] Context (${promptTokens.toLocaleString('en-US')} tok) crossed ` +
            `${card.modelId}'s ${cliff.toLocaleString('en-US')}-token pricing cliff, doubling rates across the full request. ` +
            'Run /compact or /handoff + /clear, or /rewind to trim dead-end turns on a warm prefix, before continuing.'
        }
      };
    }
    return { finding: null, nextCliffStage: 'crossed' };
  }

  if (promptTokens >= warnAt) {
    if (prevStage !== 'warn' && prevStage !== 'crossed') {
      const headroom = Math.max(0, cliff - promptTokens);
      return {
        nextCliffStage: 'warn',
        finding: {
          detectorId: 'BO-CLF-01',
          subType: 'PRE_CLIFF_WARNING',
          reason:
            `[Burnoff BO-CLF-01 Pre-Cliff Alarm] Context at ${promptTokens.toLocaleString('en-US')} tok ` +
            `(${headroom.toLocaleString('en-US')} tok below ${card.modelId}'s ${cliff.toLocaleString('en-US')}-token 2x pricing cliff). ` +
            'Consider /compact, /handoff + /clear, or /rewind to trim dead-end turns on a warm prefix before hitting the 2x cliff.'
        }
      };
    }
    return { finding: null, nextCliffStage: prevStage };
  }

  if (promptTokens < Math.floor(warnAt * 0.8)) {
    return { finding: null, nextCliffStage: null };
  }
  return { finding: null, nextCliffStage: prevStage };
}

function hasPriorTurnState(prior) {
  if (!prior) return false;
  if (
    Number(prior.promptCount || 0) >= 1 ||
    Number(prior.lastTurnAtMs || 0) > 0 ||
    Number(prior.lastPromptTokens || 0) > 0
  ) {
    return true;
  }
  return Boolean(
    prior.lastModel ||
    prior.lastMcpFingerprint ||
    prior.lastDenyRulesFingerprint ||
    prior.lastFastMode ||
    prior.lastPluginToolsetFingerprint ||
    prior.lastThinkingConfigFingerprint ||
    prior.lastCwd
  );
}

function resolvePrefixElapsedMs(event, prior, nowMs) {
  const explicitIdleMs = Number(event.idle_ms ?? event.idleMs);
  if (Number.isFinite(explicitIdleMs)) return Math.max(0, explicitIdleMs);
  return prior?.lastTurnAtMs ? Math.max(0, nowMs - Number(prior.lastTurnAtMs)) : 0;
}

function collectPrefixContext({
  event,
  prior,
  cwd,
  homeDir,
  effectiveTtlMs,
  nowMs,
  explicitModel,
  explicitEffort,
  isSubagent,
  env
}) {
  const transcriptPath = String(event.transcript_path || event.transcriptPath || '').trim();
  const incomingFastMode = resolveObservedFastMode(event, { cwd, homeDir, transcriptPath });
  const incomingModel = isSubagent ? '' : resolveModel(event, explicitModel);
  const incomingEffort = isSubagent ? '' : resolveEffort(event, explicitEffort, env);
  const effectiveModel = incomingModel || String(prior?.lastModel || '');
  const effectiveEffort = incomingEffort || String(prior?.lastEffort || '');
  const fastCompactionReset = Boolean(event.hadCompactionBefore || event.isCompactionBoundary);
  // Legacy snapshots predate `fastHeaderSent`; a prior 'fast' turn means the header was already sent.
  const fastHeaderSentBefore =
    !fastCompactionReset &&
    (prior?.fastHeaderSent === true || (prior?.fastHeaderSent === undefined && prior?.lastFastMode === 'fast'));

  return {
    cwd,
    homeDir,
    env,
    mcpFingerprint: computeMcpConfigFingerprint(cwd, homeDir),
    denyFingerprint: computeDenyToolRulesFingerprint(cwd, homeDir),
    pluginToolsetFingerprint: computePluginToolsetFingerprint(cwd, homeDir),
    thinkingConfigFingerprint: computeThinkingConfigFingerprint({ cwd, homeDir, env }),
    normalizedCwd: normalizeCwdKey(cwd),
    transcriptPath,
    incomingFastMode,
    toolsetHash: String(event.toolsetHash || event.toolset_hash || '').trim(),
    incomingModel,
    incomingEffort,
    effectiveModel,
    effectiveEffort,
    incomingStreamKey: incomingModel || incomingEffort ? `${effectiveModel}|${effectiveEffort}` : '',
    hasPriorTurn: hasPriorTurnState(prior),
    isIdleExpired: resolvePrefixElapsedMs(event, prior, nowMs) > effectiveTtlMs,
    fastCompactionReset,
    fastHeaderSentBefore,
    nextFastHeaderSent: fastHeaderSentBefore || incomingFastMode === 'fast'
  };
}

function checkToolsetAndCwdMutations(ctx, prior, event, findings) {
  if (!ctx.hasPriorTurn) return false;
  let toolsetChanged = Boolean(
    event.hadToolsetChange === true ||
    event.hadMcpReload === true ||
    (ctx.toolsetHash && prior.lastToolsetHash && ctx.toolsetHash !== prior.lastToolsetHash) ||
    (ctx.mcpFingerprint && prior.lastMcpFingerprint && ctx.mcpFingerprint !== prior.lastMcpFingerprint)
  );
  if (toolsetChanged) {
    findings.push({
      detectorId: 'BO-MOD-02',
      subType: 'MID_SESSION_TOOLSET_CHANGE',
      reason:
        '[Burnoff BO-MOD-02 Mid-Session Prefix Invalidation] MCP/toolset configuration changed mid-session, ' +
        'invalidating the cached prompt prefix. Queue toolset changes between sessions or after /compact.'
    });
  }

  const denyChanged = Boolean(prior.lastDenyRulesFingerprint && ctx.denyFingerprint !== prior.lastDenyRulesFingerprint);
  if (denyChanged && isEagerToolLoadingActive({ cwd: ctx.cwd, homeDir: ctx.homeDir, env: ctx.env })) {
    toolsetChanged = true;
    findings.push({
      detectorId: 'BO-MOD-02',
      subType: 'DENY_RULE_TOOLSET_CHANGE',
      reason:
        '[Burnoff BO-MOD-02 Mid-Session Prefix Invalidation] Bare-tool permissions.deny rules changed mid-session while eager tool loading is active, mutating the tool definitions array and invalidating the cached prompt prefix. Queue bare-tool deny edits between sessions or keep ToolSearch deferral enabled.'
    });
  }

  if (prior.lastPluginToolsetFingerprint && ctx.pluginToolsetFingerprint !== prior.lastPluginToolsetFingerprint) {
    toolsetChanged = true;
    findings.push({
      detectorId: 'BO-MOD-02',
      subType: 'MCP_PLUGIN_TOGGLE',
      reason:
        '[Burnoff BO-MOD-02 Mid-Session Plugin Toggle] Enabled MCP/LSP plugins changed mid-session (e.g., plugin enable/disable or /reload-plugins --force), mutating the tool definitions array and invalidating the cached prompt prefix. Queue MCP/LSP plugin changes between sessions or after /compact.'
    });
  }

  if (ctx.normalizedCwd && prior.lastCwd && ctx.normalizedCwd !== prior.lastCwd) {
    toolsetChanged = true;
    findings.push({
      detectorId: 'BO-MOD-02',
      subType: 'CWD_SESSION_MOVE',
      reason: `[Burnoff BO-MOD-02 Mid-Session Working Directory Move] Session working directory changed (${prior.lastCwd} -> ${ctx.normalizedCwd}, e.g., /cd), which can load project-scoped plugins/.mcp.json and invalidate the cached prompt prefix. Start a fresh session when switching repositories.`
    });
  }
  return toolsetChanged;
}

function checkModelEffortAndRecent(ctx, prior, findings) {
  const prevRecentModels = Array.isArray(prior?.recentModels) ? [...prior.recentModels] : [];
  let modelChanged = false;
  let effortChanged = false;
  let effortSwitchPreservesCache = false;

  if (ctx.hasPriorTurn) {
    modelChanged = Boolean(ctx.incomingModel && prior.lastModel && ctx.incomingModel !== prior.lastModel);
    effortChanged = Boolean(ctx.incomingEffort && prior.lastEffort && ctx.incomingEffort !== prior.lastEffort);
    // 5.5-generation / Fable 5.1+ models on first-party API keep the cache warm across effort-only
    // changes, so those must not raise a cache-invalidation warning (state is still updated).
    effortSwitchPreservesCache =
      effortChanged && !modelChanged && effortChangePreservesCache({ model: ctx.effectiveModel, env: ctx.env });
    if (modelChanged || (effortChanged && !effortSwitchPreservesCache)) {
      const priorNonAdjacent = prevRecentModels.length > 1 ? prevRecentModels.slice(0, -1) : [];
      const isPingPong = Boolean(
        ctx.incomingStreamKey && priorNonAdjacent.some((e) => e?.streamKey === ctx.incomingStreamKey)
      );
      const fromLabel = `${prior.lastModel || 'current'}/${prior.lastEffort || 'default'}`;
      const toLabel = `${ctx.effectiveModel || 'current'}/${ctx.effectiveEffort || 'default'}`;
      findings.push(
        isPingPong
          ? {
              detectorId: 'BO-MOD-02',
              subType: 'MODEL_ROUTER_PING_PONG',
              reason:
                `[Burnoff BO-MOD-02 Model Router Ping-Pong] Mid-thread A->B->A model/effort detour (${fromLabel} -> ${toLabel}) ` +
                'invalidated cached prefix. Use a subagent for side questions instead of switching models mid-thread.'
            }
          : {
              detectorId: 'BO-MOD-02',
              subType: 'MID_SESSION_MODEL_EFFORT_SWITCH',
              reason:
                `[Burnoff BO-MOD-02 Mid-Session Prefix Invalidation] Model/effort switched mid-session (${fromLabel} -> ${toLabel}), ` +
                'invalidating cached prompt prefix. Route side checks to a subagent or fresh thread.'
            }
      );
    }
  }

  const nextRecentModels = [...prevRecentModels];
  if (ctx.incomingStreamKey) {
    const lastEntry = nextRecentModels[nextRecentModels.length - 1];
    if (!lastEntry || lastEntry.streamKey !== ctx.incomingStreamKey) {
      nextRecentModels.push({
        model: ctx.effectiveModel,
        effort: ctx.effectiveEffort,
        streamKey: ctx.incomingStreamKey
      });
    }
  }
  return { modelChanged, effortChanged, effortSwitchPreservesCache, boundedRecentModels: nextRecentModels.slice(-4) };
}

function checkFastAndThinkingConfig(ctx, prior, findings) {
  let fastModeChanged = false;
  let thinkingConfigChanged = false;
  if (!ctx.hasPriorTurn) return { fastModeChanged, thinkingConfigChanged };

  if (
    ctx.incomingFastMode === 'fast' &&
    prior.lastFastMode === 'standard' &&
    !ctx.fastHeaderSentBefore &&
    !ctx.fastCompactionReset
  ) {
    fastModeChanged = true;
    findings.push({
      detectorId: 'BO-MOD-02',
      subType: 'FAST_MODE_HEADER_SWITCH',
      reason:
        '[Burnoff BO-MOD-02 Fast Mode First Activation] Fast mode was enabled for the first time mid-session, adding the fast-mode request header to the cache key; ' +
        'this turn rebuilds the cached prefix at fast-mode rates. Later off/on toggles keep the cache. Enable /fast at the start of a session to avoid the rebuild.'
    });
  }
  if (prior.lastThinkingConfigFingerprint && ctx.thinkingConfigFingerprint !== prior.lastThinkingConfigFingerprint) {
    thinkingConfigChanged = true;
    findings.push({
      detectorId: 'BO-MOD-02',
      subType: 'THINKING_CONFIG_SWITCH',
      reason: `[Burnoff BO-MOD-02 Thinking Config Toggle] Thinking configuration changed mid-session (${prior.lastThinkingConfigFingerprint} -> ${ctx.thinkingConfigFingerprint}; alwaysThinkingEnabled / MAX_THINKING_TOKENS), invalidating the cached prompt prefix. Change thinking settings between sessions or after /compact.`
    });
  }
  return { fastModeChanged, thinkingConfigChanged };
}

function isEligibleForColdRebuildCheck(ctx, flags, event) {
  if (!ctx.hasPriorTurn || ctx.isIdleExpired || event.hadCompactionBefore || event.isCompactionBoundary) return false;
  if (flags.modelChanged || flags.toolsetChanged || flags.fastModeChanged || flags.thinkingConfigChanged) return false;
  return !flags.effortChanged || flags.effortSwitchPreservesCache;
}

function checkColdPrefixRebuild(u, ctx, prior, event, flags, findings) {
  if (!isEligibleForColdRebuildCheck(ctx, flags, event)) return;

  const prevPrompt = Number(prior.lastPromptTokens || 0);
  const prevCacheRead = Number(prior.lastCacheReadTokens || 0);
  const rebuildTok = u.cacheCreation + u.uncached;
  if (prevPrompt < 10_000 || u.promptTokens < 10_000 || rebuildTok < 10_000) return;

  const isPendingResume = Boolean(prior?.pendingResumeCheck || event.hadResumeBefore || event.resumedFromSession);
  const standardCold = prevCacheRead >= 4096 && u.cacheRead < prevPrompt * 0.5;
  const resumeCold = isPendingResume && u.cacheRead === 0;
  if (!standardCold && !resumeCold) return;

  if (isPendingResume) {
    findings.push({
      detectorId: 'BO-PFX-01',
      subType: 'RESUME_CACHE_REBUILD',
      reason:
        `[Burnoff BO-PFX-01 Resume Cache Rebuild] Session resumed (--resume/--continue) inside the prompt-cache TTL but rebuilt ` +
        `~${rebuildTok.toLocaleString('en-US')} tok cold (${u.cacheRead.toLocaleString('en-US')} matched of prior ` +
        `~${prevPrompt.toLocaleString('en-US')} tok; see Claude Code #42338). Avoid exit+resume cycles during warm sessions, or use /handoff + /clear.`
    });
  } else if (u.cacheRead === 0) {
    findings.push({
      detectorId: 'BO-PFX-01',
      subType: 'FRONT_SLICE_HISTORY_MUTATION',
      reason:
        `[Burnoff BO-PFX-01 Sliding-Window Front-Slice Detected] 0 matched prefix tokens of prior ` +
        `~${prevPrompt.toLocaleString('en-US')} tok (~${rebuildTok.toLocaleString('en-US')} tok cold rebuild). ` +
        'Avoid dropping oldest messages mid-thread; use /compact or start a clean session.'
    });
  } else {
    const pct = ((u.cacheRead / prevPrompt) * 100).toFixed(1);
    findings.push({
      detectorId: 'BO-PFX-01',
      subType: 'MID_HISTORY_MUTATION',
      reason:
        `[Burnoff BO-PFX-01 Mid-History Prefix Mutation] Matched prefix dropped to ` +
        `~${u.cacheRead.toLocaleString('en-US')} tok (${pct}% of prior ~${prevPrompt.toLocaleString('en-US')} tok; ` +
        `~${rebuildTok.toLocaleString('en-US')} tok rebuild). Avoid editing or pruning earlier messages mid-session.`
    });
  }
}

function checkOpenAiTpmVelocity(effectiveModel, u, prior, policy, nowMs, findings) {
  let nextOpenAiEvents = Array.isArray(prior?.recentOpenAiInputEvents)
    ? prior.recentOpenAiInputEvents.filter((e) => e && Number.isFinite(Number(e.ts)) && nowMs - Number(e.ts) <= 60_000)
    : [];
  let lastTpmWarnAtMs = prior?.lastTpmWarnAtMs || null;
  if (!isOpenAiModel(effectiveModel) || u.promptTokens <= 0) {
    return { nextOpenAiEvents, lastTpmWarnAtMs };
  }

  nextOpenAiEvents.push({ ts: nowMs, tokens: u.promptTokens });
  nextOpenAiEvents = nextOpenAiEvents.slice(-32);
  const rollingTpm = nextOpenAiEvents.reduce((sum, entry) => sum + Math.max(0, Number(entry.tokens || 0)), 0);
  const tpmWarnThreshold = Math.max(10_000, Number(policy?.guards?.openaiTpmWarnThreshold ?? 150_000));
  if (rollingTpm >= tpmWarnThreshold && (!lastTpmWarnAtMs || nowMs - Number(lastTpmWarnAtMs) >= 60_000)) {
    lastTpmWarnAtMs = nowMs;
    findings.push({
      detectorId: 'BO-TPM-01',
      subType: 'OPENAI_TPM_VELOCITY',
      reason:
        `[Burnoff BO-TPM-01 OpenAI TPM Velocity Advisory] Rolling 60s input throughput on ${effectiveModel} reached ` +
        `~${rollingTpm.toLocaleString('en-US')} tok/min (>= ${tpmWarnThreshold.toLocaleString('en-US')} threshold). ` +
        'OpenAI counts cached input reads 100% toward TPM rate limits (unlike Anthropic ITPM); stagger parallel sweeps/subagents to avoid 429 throttling.'
    });
  }
  return { nextOpenAiEvents, lastTpmWarnAtMs };
}

function checkThinkingSpend(effectiveModel, u, prior, policy, nowMs, env, findings) {
  const thinkTurnWarn = Math.max(500, Number(policy?.guards?.thinkingTokensTurnWarn ?? 4000));
  const thinkShareWarn = Number(policy?.guards?.thinkingSpendWarnShare ?? 0.45);
  let lastThinkingWarnAtMs = prior?.lastThinkingWarnAtMs || null;
  const failureEscalation =
    Number(prior?.consecutiveFailures || 0) >= 1 && u.thinkingTokens >= Math.floor(thinkTurnWarn * 0.5);
  const thinkShare =
    u.thinkingTokens > 0 && u.outputTokens > 0 ? u.thinkingTokens / Math.max(1, u.thinkingTokens + u.outputTokens) : 0;
  const shareExceeded = u.thinkingTokens >= 2000 && thinkShare >= thinkShareWarn;
  const canWarn =
    u.thinkingTokens > 0 &&
    (u.thinkingTokens >= thinkTurnWarn || failureEscalation || shareExceeded) &&
    (!lastThinkingWarnAtMs || nowMs - Number(lastThinkingWarnAtMs) >= 120_000);

  if (canWarn) {
    lastThinkingWarnAtMs = nowMs;
    const thinkEffortCacheSafe = effortChangePreservesCache({ model: effectiveModel, env });
    const thinkGuidance = thinkEffortCacheSafe
      ? 'Lower effort with `/effort medium` or `/effort low` (cache-safe on this model/connection) or tighten the task scope.'
      : 'Do NOT toggle reasoning effort mid-session (which invalidates the prompt cache per BO-MOD-02); ' +
        'lower effort at the start of the next session or delegate narrow checks to a lower-effort subagent.';
    findings.push({
      detectorId: 'BO-THK-01',
      subType: 'HIGH_THINKING_SPEND',
      reason: u.thinkingTokensEstimated
        ? `[Burnoff BO-THK-01 Thinking Spend Advisory] Turn consumed ~${u.thinkingTokens.toLocaleString('en-US')} est. thinking tokens ` +
          `(upper bound from output minus visible text; billed at full uncached output rates). ${thinkGuidance}`
        : `[Burnoff BO-THK-01 Thinking Spend Advisory] Turn consumed ${u.thinkingTokens.toLocaleString('en-US')} thinking tokens ` +
          `(billed at full uncached output rates). ${thinkGuidance}`
    });
  }
  return lastThinkingWarnAtMs;
}

function readCustomGatewayObservation(u, event, transcriptPath, lastGatewayTailSig) {
  if (u.promptTokens > 0 || u.cacheRead > 0 || u.cacheCreation > 0) {
    return {
      hasObservedTurn: true,
      obsPromptTokens: u.promptTokens,
      obsCacheRead: u.cacheRead,
      obsCacheCreation: u.cacheCreation,
      obsHasCacheUsageFields: u.hasCacheUsageFields,
      obsPromptCacheRequested: event.promptCacheRequested ?? event.message?.promptCacheRequested ?? null,
      lastGatewayTailSig
    };
  }
  if (transcriptPath) {
    const tailMeta = readLatestTranscriptTailMeta(transcriptPath);
    const tailSig = tailMeta
      ? `${tailMeta.model}|${tailMeta.inputTokens}|${tailMeta.cacheRead}|${tailMeta.cacheCreation}|${tailMeta.stopReason}`
      : '';
    const tailTotal = tailMeta ? tailMeta.inputTokens + tailMeta.cacheRead + tailMeta.cacheCreation : 0;
    if (tailMeta && tailTotal > 0 && tailSig !== lastGatewayTailSig) {
      return {
        hasObservedTurn: true,
        obsPromptTokens: tailTotal,
        obsCacheRead: tailMeta.cacheRead,
        obsCacheCreation: tailMeta.cacheCreation,
        obsHasCacheUsageFields: Boolean(tailMeta.hasCacheUsageFields),
        obsPromptCacheRequested: tailMeta.promptCacheRequested ?? null,
        lastGatewayTailSig: tailSig
      };
    }
  }
  return { hasObservedTurn: false, lastGatewayTailSig };
}

function checkCustomGatewayZeroCache(u, event, prior, ctx, findings) {
  const customGatewayUrl = resolveCustomGatewayBaseUrl({ cwd: ctx.cwd, homeDir: ctx.homeDir, env: ctx.env });
  let gatewayZeroCacheStreak = Number(prior?.gatewayZeroCacheStreak || 0);
  let gatewayCacheRequestedObserved = Boolean(prior?.gatewayCacheRequestedObserved);
  let lastGatewayWarnStreak = Number(prior?.lastGatewayWarnStreak || 0);
  let lastGatewayTailSig = String(prior?.lastGatewayTailSig || '');

  if (!customGatewayUrl) {
    return {
      customGatewayUrl,
      gatewayZeroCacheStreak: 0,
      gatewayCacheRequestedObserved: false,
      lastGatewayWarnStreak: 0,
      lastGatewayTailSig
    };
  }

  const obs = readCustomGatewayObservation(u, event, ctx.transcriptPath, lastGatewayTailSig);
  lastGatewayTailSig = obs.lastGatewayTailSig;
  if (obs.hasObservedTurn && obs.obsPromptTokens >= 4096) {
    if (obs.obsCacheRead === 0 && obs.obsCacheCreation === 0) {
      gatewayZeroCacheStreak += 1;
      gatewayCacheRequestedObserved = Boolean(gatewayCacheRequestedObserved || obs.obsPromptCacheRequested === true);
      if (gatewayZeroCacheStreak >= 3 && gatewayZeroCacheStreak - lastGatewayWarnStreak >= 3) {
        lastGatewayWarnStreak = gatewayZeroCacheStreak;
        findings.push(
          !obs.obsHasCacheUsageFields
            ? {
                detectorId: 'BO-GW-01',
                subType: 'GATEWAY_USAGE_DROPPED',
                reason:
                  `[Burnoff BO-GW-01 Gateway Usage Dropped] Custom ANTHROPIC_BASE_URL (${customGatewayUrl}) ` +
                  `recorded ${gatewayZeroCacheStreak} consecutive turns >= 4,096 tokens with missing cache usage fields ` +
                  '(cache_read_input_tokens / cache_creation_input_tokens absent). Check gateway response pass-through.'
              }
            : {
                detectorId: 'BO-GW-01',
                subType: 'GATEWAY_CACHE_CONTROL_STRIPPED',
                reason:
                  `[Burnoff BO-GW-01 Gateway Cache Control Stripped] Custom ANTHROPIC_BASE_URL (${customGatewayUrl}) ` +
                  `recorded ${gatewayZeroCacheStreak} consecutive turns >= 4,096 tokens with 0 cache_read and 0 cache_creation tokens` +
                  `${gatewayCacheRequestedObserved ? ' despite promptCacheRequested=true' : ''}. ` +
                  'Verify the proxy preserves cache_control blocks and Anthropic beta headers.'
              }
        );
      }
    } else {
      gatewayZeroCacheStreak = 0;
      gatewayCacheRequestedObserved = false;
      lastGatewayWarnStreak = 0;
    }
  }
  return {
    customGatewayUrl,
    gatewayZeroCacheStreak,
    gatewayCacheRequestedObserved,
    lastGatewayWarnStreak,
    lastGatewayTailSig
  };
}

function checkOutputTruncationLoop(u, prior, policy, transcriptPath, findings) {
  let maxTokensStreak = Number(prior?.maxTokensStreak || 0);
  let lastTruncationWarnStreak = Number(prior?.lastTruncationWarnStreak || 0);
  let lastTruncationTailSig = String(prior?.lastTruncationTailSig || '');
  let hasObservedStop = false;
  let obsStopReason = '';

  if (u.stopReason) {
    hasObservedStop = true;
    obsStopReason = u.stopReason;
  } else if (transcriptPath) {
    const tailMeta = readLatestTranscriptTailMeta(transcriptPath);
    const tailSig = tailMeta
      ? `${tailMeta.messageId || ''}|${tailMeta.model}|${tailMeta.inputTokens}|${tailMeta.outputTokens || 0}|${tailMeta.stopReason}`
      : '';
    if (tailMeta?.stopReason && tailSig !== lastTruncationTailSig) {
      hasObservedStop = true;
      obsStopReason = tailMeta.stopReason;
      lastTruncationTailSig = tailSig;
    }
  }

  if (hasObservedStop) {
    if (obsStopReason === 'max_tokens') {
      maxTokensStreak += 1;
      const truncMinStreak = Math.max(2, Number(policy?.guards?.truncationLoopMinStreak ?? 2) || 2);
      if (
        maxTokensStreak >= truncMinStreak &&
        (lastTruncationWarnStreak === 0 || maxTokensStreak - lastTruncationWarnStreak >= 2)
      ) {
        lastTruncationWarnStreak = maxTokensStreak;
        findings.push({
          detectorId: 'BO-OUT-01',
          subType: 'OUTPUT_TRUNCATION_LOOP',
          reason:
            `[Burnoff BO-OUT-01 Output Truncation Loop] ${maxTokensStreak} consecutive turns ended with stop_reason="max_tokens" ` +
            '(output truncated mid-response, forcing continuation turns that replay the full prompt). ' +
            'Split the edit/output into smaller chunks or files, or raise the max output token limit.'
        });
      }
    } else {
      maxTokensStreak = 0;
      lastTruncationWarnStreak = 0;
    }
  }
  return { maxTokensStreak, lastTruncationWarnStreak, lastTruncationTailSig, hasObservedStop };
}

function buildTruncationAndGatewayPatch(prior, truncState, gwState) {
  const hasTrunc =
    truncState.hasObservedStop ||
    Number(prior?.maxTokensStreak || 0) > 0 ||
    Number(prior?.lastTruncationWarnStreak || 0) > 0;
  const hasGw = gwState.customGatewayUrl || Number(prior?.gatewayZeroCacheStreak || 0) > 0;
  return {
    ...(hasTrunc
      ? {
          maxTokensStreak: truncState.maxTokensStreak,
          lastTruncationWarnStreak: truncState.lastTruncationWarnStreak,
          lastTruncationTailSig: truncState.lastTruncationTailSig
        }
      : {}),
    ...(hasGw
      ? {
          gatewayZeroCacheStreak: gwState.gatewayZeroCacheStreak,
          gatewayCacheRequestedObserved: gwState.gatewayCacheRequestedObserved,
          lastGatewayWarnStreak: gwState.lastGatewayWarnStreak,
          lastGatewayTailSig: gwState.lastGatewayTailSig
        }
      : {})
  };
}

function buildPrefixNextStatePatch({
  ctx,
  prior,
  u,
  modelState,
  cliffEval,
  tpmState,
  lastThinkingWarnAtMs,
  gwState,
  truncState
}) {
  const clearResume =
    prior?.pendingResumeCheck && (u.promptTokens > 0 || u.cacheRead > 0 || u.cacheCreation > 0 || ctx.isIdleExpired);
  return {
    lastMcpFingerprint: ctx.mcpFingerprint,
    lastDenyRulesFingerprint: ctx.denyFingerprint,
    lastPluginToolsetFingerprint: ctx.pluginToolsetFingerprint,
    lastThinkingConfigFingerprint: ctx.thinkingConfigFingerprint,
    ...(ctx.normalizedCwd ? { lastCwd: ctx.normalizedCwd } : {}),
    ...(ctx.incomingFastMode ? { lastFastMode: ctx.incomingFastMode } : {}),
    ...(ctx.nextFastHeaderSent || prior?.fastHeaderSent !== undefined
      ? { fastHeaderSent: ctx.nextFastHeaderSent }
      : {}),
    ...(clearResume ? { pendingResumeCheck: false } : {}),
    ...buildTruncationAndGatewayPatch(prior, truncState, gwState),
    ...(ctx.toolsetHash ? { lastToolsetHash: ctx.toolsetHash } : {}),
    recentModels: modelState.boundedRecentModels,
    lastCliffStage: cliffEval.nextCliffStage,
    ...(isOpenAiModel(ctx.effectiveModel) ? { recentOpenAiInputEvents: tpmState.nextOpenAiEvents } : {}),
    ...(tpmState.lastTpmWarnAtMs ? { lastTpmWarnAtMs: tpmState.lastTpmWarnAtMs } : {}),
    ...(u.thinkingTokens > 0 ? { lastThinkingTokens: u.thinkingTokens } : {}),
    ...(lastThinkingWarnAtMs ? { lastThinkingWarnAtMs } : {}),
    ...(u.promptTokens > 0 ? { lastPromptTokens: u.promptTokens, lastCacheReadTokens: u.cacheRead } : {}),
    ...(u.messageCount !== null ? { lastMessageCount: u.messageCount } : {})
  };
}

/**
 * Evaluates mid-session prompt-prefix integrity across MCP/toolset mutations,
 * model/effort switches (including A->B->A router ping-pong), history slicing/truncation,
 * long-context pricing cliffs (`BO-CLF-01`), OpenAI TPM velocity (`BO-TPM-01`), and thinking spend (`BO-THK-01`).
 */
export function evaluatePrefixIntegrity({
  event = {},
  prior = null,
  policy = null,
  cwd = '',
  homeDir = '',
  effectiveTtlMs = 300_000,
  nowMs = Date.now(),
  explicitModel = '',
  explicitEffort = '',
  isSubagent = false,
  env = undefined
} = {}) {
  const ctx = collectPrefixContext({
    event,
    prior,
    cwd,
    homeDir,
    effectiveTtlMs,
    nowMs,
    explicitModel,
    explicitEffort,
    isSubagent,
    env
  });
  const findings = [];
  const toolsetChanged = checkToolsetAndCwdMutations(ctx, prior, event, findings);
  const modelState = checkModelEffortAndRecent(ctx, prior, findings);
  const cfgFlags = checkFastAndThinkingConfig(ctx, prior, findings);
  const u = extractUsageMetrics(event);

  checkColdPrefixRebuild(u, ctx, prior, event, { ...modelState, ...cfgFlags, toolsetChanged }, findings);
  const cliffEval = evaluatePreCliffAlarm({ model: ctx.effectiveModel, promptTokens: u.promptTokens, policy, prior });
  if (cliffEval.finding) findings.push(cliffEval.finding);

  const tpmState = checkOpenAiTpmVelocity(ctx.effectiveModel, u, prior, policy, nowMs, findings);
  const lastThinkingWarnAtMs = checkThinkingSpend(ctx.effectiveModel, u, prior, policy, nowMs, env, findings);
  const gwState = checkCustomGatewayZeroCache(u, event, prior, ctx, findings);
  const truncState = checkOutputTruncationLoop(u, prior, policy, ctx.transcriptPath, findings);

  return {
    findings,
    nextStatePatch: buildPrefixNextStatePatch({
      ctx,
      prior,
      u,
      modelState,
      cliffEval,
      tpmState,
      lastThinkingWarnAtMs,
      gwState,
      truncState
    })
  };
}

function pickModelId(...candidates) {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
    if (c && typeof c === 'object') {
      const id = String(c.id || c.name || c.model_id || '').trim();
      if (id) return id;
    }
  }
  return '';
}

/**
 * Pure evaluator for Claude Code `PreModelSwitch` / `PostModelSwitch` events (`BO-MOD-02`).
 *
 * - `phase: 'pre'`: scores warm-cache invalidation cost and A->B->A ping-pong risk; warns by default
 *   and only blocks when `guards.modelSwitchAction === 'deny'` and a warm prefix or ping-pong exists.
 * - `phase: 'post'`: records `lastModel` / `recentModels` and resets cache-read baselines so the next
 *   turn does not double-report the switch or misattribute the rebuild to `BO-PFX-01`.
 */
export function evaluateModelSwitch({
  phase = 'pre',
  event = {},
  prior = null,
  policy = null,
  effectiveTtlMs = 300_000,
  nowMs = Date.now(),
  env = undefined
} = {}) {
  const isPost = String(phase).toLowerCase() === 'post';
  const fromModel = pickModelId(event.from_model, event.fromModel, prior?.lastModel);
  const toModel = pickModelId(event.to_model, event.toModel);
  const effort = resolveEffortLevel(event, { env, priorEffort: prior?.lastEffort });
  const findings = [];
  const noop = { findings, decision: 'allow', stdoutMessage: '', nextStatePatch: {}, fromModel, toModel };
  if (!toModel || (fromModel && fromModel === toModel)) return noop;

  const prevPrompt = Math.max(0, Number(prior?.lastPromptTokens || 0));
  const prevCacheRead = Math.max(0, Number(prior?.lastCacheReadTokens || 0));
  const warmTokens = Math.max(prevPrompt, prevCacheRead);
  const warmMinTokens = Math.max(1000, Number(policy?.guards?.modelSwitchWarmMinTokens ?? 10_000) || 10_000);
  const elapsedMs = prior?.lastTurnAtMs ? Math.max(0, nowMs - Number(prior.lastTurnAtMs)) : 0;
  const isWarmPrefix = warmTokens >= warmMinTokens && elapsedMs <= effectiveTtlMs;

  const recent = Array.isArray(prior?.recentModels) ? prior.recentModels : [];
  const isPingPong = Boolean(
    fromModel &&
    recent.length > 1 &&
    recent.slice(0, -1).some((entry) => entry?.model === toModel && entry.model !== fromModel)
  );

  const switchSource = String(event.source ?? event.switch_source ?? event.switchSource ?? event.reason ?? '')
    .trim()
    .toLowerCase();
  const isAutoFallback =
    switchSource === 'auto' ||
    switchSource === 'auto_fallback' ||
    switchSource === 'fallback' ||
    Boolean(event.isAutoFallback || event.autoFallback || event.fallbackCredit || event.fallback_credit);

  const fromLabel = fromModel || 'current';
  let message = '';
  if (isAutoFallback) {
    message =
      `[Burnoff BO-MOD-02 Auto Model Fallback] Automatic model fallback observed (${fromLabel} -> ${toModel}; source=${switchSource || 'auto'}). ` +
      (isWarmPrefix
        ? `Warm ~${warmTokens.toLocaleString('en-US')} tok prefix will rebuild on the fallback model (informational; no action required).`
        : 'Fallback recorded (informational; no action required).');
    findings.push({ detectorId: 'BO-MOD-02', subType: 'AUTO_MODEL_FALLBACK', reason: message });
  } else if (isPingPong) {
    message =
      `[Burnoff BO-MOD-02 Model Switch Ping-Pong] Switching ${fromLabel} -> ${toModel} returns to a model used earlier in this thread (A->B->A); ` +
      'each hop rebuilds the prompt cache. Use a subagent for side questions instead of switching models mid-thread.';
    findings.push({ detectorId: 'BO-MOD-02', subType: 'MODEL_SWITCH_PING_PONG', reason: message });
  } else if (isWarmPrefix) {
    message =
      `[Burnoff BO-MOD-02 Warm-Cache Model Switch] Switching ${fromLabel} -> ${toModel} abandons a warm ~${warmTokens.toLocaleString('en-US')} tok prefix; ` +
      'the next turn rebuilds it at cache-write rates. Prefer switching after /compact, in a fresh session, or delegating the side task to a subagent.';
    findings.push({ detectorId: 'BO-MOD-02', subType: 'WARM_CACHE_MODEL_SWITCH', reason: message });
  }

  const action = String(policy?.guards?.modelSwitchAction ?? 'allow')
    .trim()
    .toLowerCase();
  const decision = !isPost && !isAutoFallback && findings.length > 0 && action === 'deny' ? 'deny' : 'allow';

  const nextStatePatch = {};
  if (isPost) {
    const streamKey = `${toModel}|${effort}`;
    const nextRecent = [...recent];
    const lastEntry = nextRecent[nextRecent.length - 1];
    if (!lastEntry || lastEntry.streamKey !== streamKey) {
      nextRecent.push({ model: toModel, effort, streamKey });
    }
    Object.assign(nextStatePatch, {
      lastModel: toModel,
      recentModels: nextRecent.slice(-4),
      // The switch rebuilds the cache; zero the cache-read baseline so BO-PFX-01 does not fire on the cold turn.
      lastCacheReadTokens: 0,
      lastModelSwitchAtMs: nowMs,
      ...(isAutoFallback ? { lastModelSwitchSource: 'auto' } : {})
    });
  }

  return {
    findings,
    decision,
    stdoutMessage: message,
    nextStatePatch,
    fromModel,
    toModel
  };
}

export default {
  isOpenAiModel,
  computeMcpConfigFingerprint,
  extractUsageMetrics,
  readLatestTranscriptTailMeta,
  resolveObservedTtlTier,
  resolveCustomGatewayBaseUrl,
  resolveObservedFastMode,
  computePluginToolsetFingerprint,
  computeThinkingConfigFingerprint,
  isToolNamePositionDenyRule,
  computeDenyToolRulesFingerprint,
  isEagerToolLoadingActive,
  evaluatePreCliffAlarm,
  evaluatePrefixIntegrity,
  evaluateModelSwitch
};
