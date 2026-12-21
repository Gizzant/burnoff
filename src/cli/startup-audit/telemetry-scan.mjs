/**
 * @file src/cli/startup-audit/telemetry-scan.mjs
 * Bounded JSONL telemetry scanning, custom agent inspection, idle compaction, and retired-model checks.
 */

import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { compareSemver } from '../../config/semver.mjs';
import { getHomeDir, canonicalizePath } from '../../config/paths.mjs';
import { discoverAntigravityTranscripts } from '../../storage/antigravity-parser.mjs';
import { noteSuppressed } from '../../storage/diagnostics.mjs';
import { parseJsoncReadOnly } from './jsonc.mjs';
import { parseSkillFrontmatter, listMarkdownFilesInDir } from './rules-hygiene.mjs';

export const IDLE_COMPACTION_MIN_VERSION = '2.1.290';
export const DEFAULT_IDLE_COMPACT_MIN_TOKENS = 200000;

function collectJsonlFiles(rootDir, cutoffMs) {
  const out = [];
  if (!rootDir || !fs.existsSync(rootDir)) return out;
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      noteSuppressed('cli:telemetry_readdir_jsonl', err);
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        try {
          const st = fs.statSync(full);
          if (!cutoffMs || st.mtimeMs >= cutoffMs) {
            out.push({ path: full, mtimeMs: st.mtimeMs });
          }
        } catch (err) {
          noteSuppressed('cli:telemetry_stat_jsonl', err);
        }
      }
    }
  };
  walk(rootDir);
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

export const DEFAULT_TELEMETRY_MAX_FILES = 50;
export const DEFAULT_TELEMETRY_MAX_BYTES = 16 * 1024 * 1024;
const TELEMETRY_READ_CHUNK_BYTES = 64 * 1024;

function scanJsonlFileChunked(filePath, { maxBytesRemaining = Infinity, onLine = (_line) => {} } = {}) {
  let fd = null;
  let bytesRead = 0;
  let truncated = false;
  const decoder = new StringDecoder('utf8');
  let carry = '';
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(TELEMETRY_READ_CHUNK_BYTES);
    while (bytesRead < maxBytesRemaining) {
      const toRead = Math.min(TELEMETRY_READ_CHUNK_BYTES, Math.max(0, maxBytesRemaining - bytesRead));
      if (toRead <= 0) {
        truncated = true;
        break;
      }
      const n = fs.readSync(fd, buf, 0, toRead, null);
      if (n <= 0) break;
      bytesRead += n;
      const chunkText = carry + decoder.write(buf.subarray(0, n));
      const parts = chunkText.split(/\r?\n/);
      carry = parts.pop() || '';
      for (const line of parts) {
        if (line.trim()) onLine(line);
      }
      if (bytesRead >= maxBytesRemaining) {
        truncated = true;
        break;
      }
    }
    if (!truncated) {
      const tail = carry + decoder.end();
      if (tail.trim()) onLine(tail);
    }
  } catch (err) {
    noteSuppressed('cli:telemetry_read_jsonl_chunks', err);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        noteSuppressed('cli:telemetry_close_jsonl_fd', closeErr);
      }
    }
  }
  return { bytesRead, truncated };
}

function createClaudeTelemetryScanState() {
  return {
    latestVersion: null,
    latestVersionMtime: -1,
    entrypoints: new Set(),
    browserToolCalls7d: 0,
    artifactCalls7d: 0,
    mcpToolCalls7d: {},
    schemaTokensByServer: {},
    observedMcpToolNames: new Set(),
    maxCachedPrefixTokens: null,
    runtimeListChangedServers: new Set(),
    subagentSpawns7d: 0,
    sidechainTurns7d: 0,
    observedMcpInstructionsDeltaChars: 0,
    observedModels: new Set(),
    sdkCliSessions7d: 0,
    idleGapsOver5m7d: 0
  };
}

function recordAssistantToolUseBlock(blk, state) {
  if (blk?.type !== 'tool_use' || !blk.name) return;
  const toolName = String(blk.name);
  if (toolName === 'Artifact') state.artifactCalls7d += 1;
  if (toolName === 'Agent' || toolName === 'Task' || toolName === 'invoke_subagent') {
    state.subagentSpawns7d += 1;
  }
  if (/^mcp__claude-in-chrome__/i.test(toolName) || /(?:^|__)chrome(?:__|$)/i.test(toolName)) {
    state.browserToolCalls7d += 1;
  }
  if (toolName.startsWith('mcp__')) {
    state.observedMcpToolNames.add(toolName);
  }
  const mcpMatch = toolName.match(/^mcp__([^_]+(?:_[^_]+)*)__(.+)$/);
  if (mcpMatch) {
    const srv = mcpMatch[1];
    state.mcpToolCalls7d[srv] = (state.mcpToolCalls7d[srv] || 0) + 1;
  }
}

function processAssistantTelemetryRow(row, state, fileState) {
  const rawTs = row.timestamp ?? row.ts;
  const tsMs = typeof rawTs === 'number' ? rawTs : rawTs ? Date.parse(String(rawTs)) : NaN;
  if (Number.isFinite(tsMs) && tsMs > 0) {
    if (fileState.lastAssistantTsMs !== null) {
      const gapMs = tsMs - fileState.lastAssistantTsMs;
      if (gapMs > 5 * 60 * 1000 && gapMs <= 60 * 60 * 1000) {
        state.idleGapsOver5m7d += 1;
      }
    }
    fileState.lastAssistantTsMs = tsMs;
  }
  if (row.message?.model) {
    state.observedModels.add(String(row.message.model).trim());
  }
  const u = row.message?.usage;
  if (
    u &&
    typeof u === 'object' &&
    (u.cache_read_input_tokens !== undefined || u.cache_creation_input_tokens !== undefined)
  ) {
    const prefixTok = Number(u.cache_read_input_tokens || 0) + Number(u.cache_creation_input_tokens || 0);
    if (Number.isFinite(prefixTok) && prefixTok >= 0) {
      state.maxCachedPrefixTokens =
        state.maxCachedPrefixTokens === null ? prefixTok : Math.max(state.maxCachedPrefixTokens, prefixTok);
    }
  }
  if (Array.isArray(row.message?.content)) {
    for (const blk of row.message.content) {
      recordAssistantToolUseBlock(blk, state);
    }
  }
}

function recordListChangedRow(row, state) {
  const sysText =
    [row.text, row.content, row.attachment?.text, row.attachment?.content].find((v) => typeof v === 'string') || '';
  const hasSysListChanged =
    (row.type === 'system' || row.type === 'attachment') && sysText.includes('notifications/tools/list_changed');
  if (
    row.method !== 'notifications/tools/list_changed' &&
    row.subtype !== 'mcp_tools_list_changed' &&
    !hasSysListChanged
  ) {
    return;
  }
  const srvName = String(row.server || row.serverName || row.params?.server || 'unknown').trim() || 'unknown';
  state.runtimeListChangedServers.add(srvName);
}

function recordMcpDeltaRow(row, state) {
  const isDelta =
    (row.type === 'attachment' && row.attachment?.type === 'mcp_instructions_delta') ||
    row.subtype === 'mcp_instructions_delta';
  if (!isDelta) return;
  const payload = row.attachment?.content ?? row.attachment?.text ?? row.content ?? row.text ?? row.attachment ?? row;
  const charLen = typeof payload === 'string' ? payload.length : JSON.stringify(payload || '').length;
  if (charLen > state.observedMcpInstructionsDeltaChars) {
    state.observedMcpInstructionsDeltaChars = charLen;
  }
}

function recordListChangedAndDeltaRow(row, state) {
  recordListChangedRow(row, state);
  recordMcpDeltaRow(row, state);
}

function processSystemAndToolsTelemetryRow(row, state) {
  recordListChangedAndDeltaRow(row, state);
  if (row.type !== 'tools-used') return;
  if (Array.isArray(row.tools)) {
    for (const t of row.tools) {
      const name = typeof t === 'string' ? t : t && typeof t === 'object' ? t.name : null;
      if (typeof name === 'string' && name.startsWith('mcp__')) {
        state.observedMcpToolNames.add(name);
      }
    }
  }
  if (row.serverSchemas && typeof row.serverSchemas === 'object') {
    for (const [srv, tok] of Object.entries(row.serverSchemas)) {
      const n = Number(tok);
      if (Number.isFinite(n) && n > 0) state.schemaTokensByServer[srv] = n;
    }
  }
}

function processClaudeTelemetryRow(line, fileInfo, state, fileState) {
  let row;
  try {
    row = JSON.parse(line);
  } catch (err) {
    noteSuppressed('cli:telemetry_parse_jsonl_line', err);
    return;
  }
  if (row.version && fileInfo.mtimeMs >= state.latestVersionMtime) {
    state.latestVersion = String(row.version).trim();
    state.latestVersionMtime = fileInfo.mtimeMs;
  }
  if (row.entrypoint) {
    const ep = String(row.entrypoint).trim();
    state.entrypoints.add(ep);
    if (ep === 'sdk-cli') fileState.hasSdkCli = true;
  }
  if (row.isSidechain === true) state.sidechainTurns7d += 1;
  if (row.type === 'assistant') processAssistantTelemetryRow(row, state, fileState);
  processSystemAndToolsTelemetryRow(row, state);
}

function scanClaudeTelemetrySummary({
  projectsDir = '',
  days = 7,
  nowMs = Date.now(),
  maxFiles = DEFAULT_TELEMETRY_MAX_FILES,
  maxTotalBytes = DEFAULT_TELEMETRY_MAX_BYTES
} = {}) {
  const cutoffMs = days > 0 ? nowMs - days * 86_400_000 : 0;
  const files = collectJsonlFiles(projectsDir, cutoffMs);
  const fileCap = Math.max(1, Number(maxFiles) || DEFAULT_TELEMETRY_MAX_FILES);
  const byteCap = Math.max(1024, Number(maxTotalBytes) || DEFAULT_TELEMETRY_MAX_BYTES);
  const filesToScan = files.slice(0, fileCap);
  let scanTruncated = files.length > filesToScan.length;
  let bytesScanned = 0;
  let sessionsScanned = 0;
  const state = createClaudeTelemetryScanState();

  for (const fileInfo of filesToScan) {
    if (bytesScanned >= byteCap) {
      scanTruncated = true;
      break;
    }
    const fileState = { hasSdkCli: false, lastAssistantTsMs: null };
    const res = scanJsonlFileChunked(fileInfo.path, {
      maxBytesRemaining: byteCap - bytesScanned,
      onLine: (line) => processClaudeTelemetryRow(line, fileInfo, state, fileState)
    });
    sessionsScanned += 1;
    bytesScanned += res.bytesRead;
    if (res.truncated) scanTruncated = true;
    if (fileState.hasSdkCli) state.sdkCliSessions7d += 1;
  }

  return {
    sessionsScanned,
    bytesScanned,
    scanTruncated,
    claudeCodeVersion: state.latestVersion,
    entrypoints: Array.from(state.entrypoints),
    browserToolCalls7d: state.browserToolCalls7d,
    artifactCalls7d: state.artifactCalls7d,
    mcpToolCalls7d: state.mcpToolCalls7d,
    schemaTokensByServer: state.schemaTokensByServer,
    observedMcpToolNames: Array.from(state.observedMcpToolNames),
    maxCachedPrefixTokens: state.maxCachedPrefixTokens,
    runtimeListChangedServers: Array.from(state.runtimeListChangedServers),
    subagentSpawns7d: state.subagentSpawns7d,
    sidechainTurns7d: state.sidechainTurns7d,
    observedMcpInstructionsDeltaChars: state.observedMcpInstructionsDeltaChars,
    observedModels: Array.from(state.observedModels),
    sdkCliSessions7d: state.sdkCliSessions7d,
    idleGapsOver5m7d: state.idleGapsOver5m7d
  };
}

/**
 * Strictly read-only scan of `~/.claude/agents/*.md` and `<cwd>/.claude/agents/*.md`
 * to count custom subagent definitions and narrow frontmatter `tools:` allowlists.
 */
export function scanClaudeCustomAgentSpecs({ homeDir = getHomeDir(), cwd = process.cwd(), repoOnly = false } = {}) {
  const dirs = repoOnly
    ? [path.join(cwd, '.claude', 'agents')]
    : [path.join(homeDir, '.claude', 'agents'), path.join(cwd, '.claude', 'agents')];
  const seen = new Set();
  const agents = [];
  let narrowToolsAgents = 0;

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      noteSuppressed('cli:telemetry_readdir_claude_agents', err);
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !/\.md$/i.test(ent.name)) continue;
      const fullPath = path.join(dir, ent.name);
      let key = canonicalizePath(fullPath);
      try {
        key = canonicalizePath(fs.realpathSync(fullPath));
      } catch (err) {
        noteSuppressed('cli:telemetry_realpath_claude_agent', err);
      }
      if (seen.has(key)) continue;
      seen.add(key);

      let hasNarrowTools = false;
      let omitClaudeMd = false;
      let agentName = ent.name.replace(/\.md$/i, '');
      let description = '';
      try {
        const raw = fs.readFileSync(fullPath, 'utf8');
        const fm = parseSkillFrontmatter(raw);
        if (fm.name) agentName = fm.name;
        if (fm.description) description = fm.description;
        const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
        if (fmMatch) {
          if (/(?:^|\r?\n)tools\s*:/i.test(fmMatch[1])) {
            hasNarrowTools = true;
            narrowToolsAgents += 1;
          }
          if (/(?:^|\r?\n)omitClaudeMd\s*:\s*true\b/i.test(fmMatch[1])) {
            omitClaudeMd = true;
          }
        }
      } catch (err) {
        noteSuppressed('cli:telemetry_read_claude_agent', err);
      }
      const roleText = `${agentName} ${description}`;
      const isBuiltIn = /^(?:explore|plan)$/i.test(agentName.trim());
      const isReviewOrEditRole =
        /\b(?:review|reviewer|code-review|audit|architect|implement|refactor|edit|writer|coder|developer)\b/i.test(
          roleText
        );
      const isLookupSearchLogRole =
        /\b(?:search|lookup|look-up|finder|grep|log|logs|log-read|log-reader|log-triage|scout|fetch|query|index)\b/i.test(
          roleText
        );
      const isLookupSearchLogCandidate = !isBuiltIn && !isReviewOrEditRole && isLookupSearchLogRole;
      agents.push({
        name: agentName,
        path: fullPath.replace(/\\/g, '/'),
        hasNarrowTools,
        omitClaudeMd,
        isLookupSearchLogCandidate
      });
    }
  }

  return {
    totalAgents: agents.length,
    narrowToolsAgents,
    omitClaudeMdCandidates: agents.filter((a) => a.isLookupSearchLogCandidate && !a.omitClaudeMd),
    agents
  };
}

/**
 * Strictly read-only scan of `~/.gemini/config/agents/*.md` and `<cwd>/.agents/agents/*.md`
 * to identify lookup/search/research Antigravity subagents that omit `model:` (or set `model: inherit`).
 */
export function scanAntigravityCustomAgentSpecs({
  homeDir = getHomeDir(),
  cwd = process.cwd(),
  repoOnly = false
} = {}) {
  const dirs =
    repoOnly || !homeDir
      ? [path.join(cwd, '.agents', 'agents')]
      : [path.join(homeDir, '.gemini', 'config', 'agents'), path.join(cwd, '.agents', 'agents')];
  const seen = new Set();
  const agents = [];

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      noteSuppressed('cli:telemetry_readdir_ag_agents', err);
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !/\.md$/i.test(ent.name)) continue;
      const fullPath = path.join(dir, ent.name);
      let key = canonicalizePath(fullPath);
      try {
        key = canonicalizePath(fs.realpathSync(fullPath));
      } catch (err) {
        noteSuppressed('cli:telemetry_realpath_ag_agent', err);
      }
      if (seen.has(key)) continue;
      seen.add(key);

      let agentName = ent.name.replace(/\.md$/i, '');
      let description = '';
      let model = '';
      let hasNarrowTools = false;
      let excludeDefaultComponents = false;
      try {
        const raw = fs.readFileSync(fullPath, 'utf8');
        const fm = parseSkillFrontmatter(raw);
        if (fm.name) agentName = fm.name;
        if (fm.description) description = fm.description;
        const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
        if (fmMatch) {
          const modelMatch = fmMatch[1].match(/(?:^|\r?\n)model\s*:\s*([^\r\n#]+)/i);
          if (modelMatch && modelMatch[1]) {
            model = modelMatch[1]
              .trim()
              .replace(/^["']|["']$/g, '')
              .trim();
          }
          if (/(?:^|\r?\n)tools\s*:/i.test(fmMatch[1])) {
            hasNarrowTools = true;
          }
          if (/(?:^|\r?\n)excludeDefaultComponents\s*:\s*true\b/i.test(fmMatch[1])) {
            excludeDefaultComponents = true;
          }
        }
      } catch (err) {
        noteSuppressed('cli:telemetry_read_ag_agent', err);
      }

      const roleText = `${agentName} ${description}`;
      const isBuiltIn = /^(?:explore|plan)$/i.test(agentName.trim());
      const isReviewOrEditRole =
        /\b(?:review|reviewer|code-review|audit|architect|implement|refactor|edit|writer|coder|developer)\b/i.test(
          roleText
        );
      const isLookupSearchLogRole =
        /\b(?:search|lookup|look-up|finder|grep|log|logs|log-read|log-reader|log-triage|scout|fetch|query|index|research|researcher|explorer|read-only|readonly)\b/i.test(
          roleText
        );
      const isLookupSearchLogCandidate = !isBuiltIn && !isReviewOrEditRole && isLookupSearchLogRole;
      const inheritsParentModel = !model || model.toLowerCase() === 'inherit';

      agents.push({
        name: agentName,
        path: fullPath.replace(/\\/g, '/'),
        model: model || null,
        inheritsParentModel,
        hasNarrowTools,
        excludeDefaultComponents,
        isLookupSearchLogCandidate
      });
    }
  }

  return {
    totalAgents: agents.length,
    inheritModelCandidates: agents.filter((a) => a.isLookupSearchLogCandidate && a.inheritsParentModel),
    agents
  };
}

function detectAnthropicSdkMarkers(cwd) {
  const pkg = parseJsoncReadOnly(path.join(cwd, 'package.json'));
  if (pkg.parseOk && pkg.parsed && typeof pkg.parsed === 'object') {
    const allDeps = {
      ...(pkg.parsed.dependencies || {}),
      ...(pkg.parsed.devDependencies || {}),
      ...(pkg.parsed.peerDependencies || {})
    };
    for (const depName of Object.keys(allDeps)) {
      if (depName === '@anthropic-ai/sdk' || /^@anthropic-ai\//i.test(depName) || /^claude-/i.test(depName)) {
        return true;
      }
    }
  }
  for (const docName of ['README.md', 'readme.md']) {
    const fp = path.join(cwd, docName);
    if (!fs.existsSync(fp)) continue;
    try {
      const head = fs.readFileSync(fp, 'utf8').slice(0, 16384);
      if (/@anthropic-ai\/sdk|cache_control|prompt caching/i.test(head)) return true;
    } catch (err) {
      noteSuppressed('cli:telemetry_read_readme', err);
    }
  }
  return false;
}

export const RETIRED_MODELS_SPEC = Object.freeze({
  'gemini-3.8-flash': Object.freeze({
    replacement: 'gemini-4-hydrogen',
    antigravity: Object.freeze({
      // Removed from Free/Pro/Ultra on 2026-11-30; the models page still lists it for Enterprise.
      status: 'enterprise_only',
      sunsetUtc: '2026-11-30T00:00:00Z',
      sourceUrl: 'https://antigravity.google/docs/models',
      checkedOn: '2026-12-21'
    }),
    anthropicApi: null
  }),
  'gemini-4-argon': Object.freeze({
    replacement: 'gemini-4-hydrogen',
    antigravity: Object.freeze({
      // Removed from Free/Pro/Ultra on 2026-11-30; the models page still lists it for Enterprise.
      status: 'enterprise_only',
      sunsetUtc: '2026-11-30T00:00:00Z',
      sourceUrl: 'https://antigravity.google/docs/models',
      checkedOn: '2026-12-21',
      note: 'Gemini API requests to gemini-4-argon route to gemini-4-carbon at Carbon rates from 2026-12-15.'
    }),
    anthropicApi: null
  }),
  'claude-opus-4-6': Object.freeze({
    replacement: 'claude-opus-5-5',
    antigravity: Object.freeze({
      status: 'leaving_soon',
      sunsetUtc: '2026-11-30T00:00:00Z',
      sourceUrl: 'https://antigravity.google/docs/models',
      checkedOn: '2026-11-27'
    }),
    anthropicApi: Object.freeze({
      status: 'active',
      deprecationUtc: null,
      notSoonerThanUtc: '2027-02-05T00:00:00Z',
      sourceUrl: 'https://platform.claude.com/docs/en/about-claude/model-deprecations',
      checkedOn: '2026-11-27'
    })
  }),
  'claude-sonnet-4-6': Object.freeze({
    replacement: 'claude-sonnet-5-5',
    antigravity: Object.freeze({
      status: 'leaving_soon',
      sunsetUtc: '2026-11-30T00:00:00Z',
      sourceUrl: 'https://antigravity.google/docs/models',
      checkedOn: '2026-11-27'
    }),
    anthropicApi: Object.freeze({
      status: 'active',
      deprecationUtc: null,
      notSoonerThanUtc: '2027-02-05T00:00:00Z',
      sourceUrl: 'https://platform.claude.com/docs/en/about-claude/model-deprecations',
      checkedOn: '2026-11-27'
    })
  }),
  'gpt-oss-120b': Object.freeze({
    replacement: 'gemini-4-hydrogen',
    antigravity: Object.freeze({
      status: 'leaving_soon',
      sunsetUtc: '2026-11-30T00:00:00Z',
      sourceUrl: 'https://antigravity.google/docs/models',
      checkedOn: '2026-11-27'
    }),
    anthropicApi: null
  }),
  'claude-sonnet-4-5': Object.freeze({
    replacement: 'claude-sonnet-5-5',
    antigravity: null,
    anthropicApi: Object.freeze({
      status: 'retired',
      deprecationUtc: null,
      retirementUtc: '2026-11-30T00:00:00Z',
      notSoonerThanUtc: '2026-11-30T00:00:00Z',
      sourceUrl: 'https://platform.claude.com/docs/en/release-notes/overview',
      checkedOn: '2026-11-30'
    })
  }),
  'claude-opus-4-5': Object.freeze({
    replacement: 'claude-opus-5-5',
    antigravity: null,
    anthropicApi: Object.freeze({
      status: 'deprecated',
      deprecationUtc: '2026-11-23T00:00:00Z',
      retirementUtc: '2027-01-22T00:00:00Z',
      notSoonerThanUtc: '2027-01-22T00:00:00Z',
      sourceUrl: 'https://docs.claude.com/en/release-notes/api',
      checkedOn: '2026-11-28'
    })
  })
});

function normalizeRetiredModelCandidate(raw) {
  let s = String(raw || '')
    .trim()
    .toLowerCase();
  if (!s) return '';
  s = s.replace(/\[[12]m\]/gi, '').replace(/@\d{8}$/, '');
  s = s.replace(/^claude-(opus|sonnet|haiku)-4\.6/, 'claude-$1-4-6');
  s = s.replace(/^claude-(opus|sonnet|haiku)-4\.5/, 'claude-$1-4-5');
  s = s.replace(/^gemini-3-8-flash/, 'gemini-3.8-flash');
  let prev = '';
  while (s !== prev) {
    prev = s;
    s = s.replace(/-(?:\d{8}|low|medium|med|high|xhigh|extra-high|tiered-high|tiered-medium|tiered-low)$/, '');
  }
  return s;
}

function extractFrontmatterModelPin(markdown = '') {
  const fmMatch = String(markdown || '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) return null;
  const m = fmMatch[1].match(/^\s*model\s*:\s*["']?([^"'\r\n#]+)["']?/im);
  return m && m[1] ? m[1].trim() : null;
}

function recordAntigravityRetiredModel(rawModel, normalized, spec, source, nowMs, findings, lints) {
  const pSpec = spec.antigravity;
  if (!pSpec) return;
  const sunsetMs = Date.parse(pSpec.sunsetUtc);
  const retired = Number.isFinite(sunsetMs) && nowMs >= sunsetMs;
  const enterpriseOnly = pSpec.status === 'enterprise_only';
  const severity = retired && !enterpriseOnly ? 'error' : 'warn';
  const sunsetDate = pSpec.sunsetUtc.slice(0, 10);
  const message = enterpriseOnly
    ? `Enterprise-Only Model (Antigravity): ${rawModel} was removed from Free/Pro/Ultra plans on ${sunsetDate} and is still listed for Enterprise only (checked ${pSpec.checkedOn}); replace it with ${spec.replacement} unless you are on Enterprise (found in ${source}).`
    : `Deprecated / Retired Model (Antigravity): Replace ${rawModel} (Antigravity sunset ${sunsetDate}) with ${spec.replacement} (found in ${source}).`;
  const remediation = enterpriseOnly
    ? `Migrate ${rawModel} to ${spec.replacement} on non-Enterprise plans (${pSpec.sourceUrl}).${pSpec.note ? ` ${pSpec.note}` : ''}`
    : `Migrate ${rawModel} to ${spec.replacement} before ${sunsetDate} (${pSpec.sourceUrl}).`;
  findings.push({
    kind: 'retired_model',
    harness: 'antigravity',
    modelId: normalized,
    rawModel: String(rawModel),
    sunsetUtc: pSpec.sunsetUtc,
    replacement: spec.replacement,
    sourceUrl: pSpec.sourceUrl,
    checkedOn: pSpec.checkedOn,
    severity,
    source
  });
  lints.push({
    ruleId: 'BO-CFG-09',
    severity,
    harness: 'antigravity',
    file: source,
    sourceUrl: pSpec.sourceUrl,
    checkedOn: pSpec.checkedOn,
    message,
    remediation
  });
}

function recordGatewayModelNote(rawModel, normalized, spec, source, findings, lints) {
  const agSunsetDate = spec.antigravity?.sunsetUtc ? spec.antigravity.sunsetUtc.slice(0, 10) : '2026-11-30';
  const sourceUrl = spec.antigravity?.sourceUrl || 'https://antigravity.google/docs/models';
  const checkedOn = spec.antigravity?.checkedOn || '2026-11-27';
  findings.push({
    kind: 'gateway_model_info',
    harness: 'claude-code',
    modelId: normalized,
    rawModel: String(rawModel),
    replacement: spec.replacement,
    sourceUrl,
    checkedOn,
    severity: 'info',
    source
  });
  lints.push({
    ruleId: 'BO-CFG-09',
    severity: 'info',
    harness: 'claude-code',
    file: source,
    sourceUrl,
    checkedOn,
    message: `Gateway Model Note: ${rawModel} is an Antigravity / third-party gateway model (Antigravity sunset ${agSunsetDate}; recommended replacement ${spec.replacement}) (found in ${source}).`,
    remediation: `Verify gateway model lifecycle for ${rawModel} (${sourceUrl}).`
  });
}

function recordAnthropicApiModelStatus(rawModel, normalized, spec, source, nowMs, findings, lints) {
  const pSpec = spec.anthropicApi;
  const retirementMs = pSpec.retirementUtc ? Date.parse(pSpec.retirementUtc) : NaN;
  const depMs = pSpec.deprecationUtc ? Date.parse(pSpec.deprecationUtc) : NaN;
  let severity = 'info';
  if (Number.isFinite(retirementMs) && nowMs >= retirementMs) {
    severity = 'error';
  } else if (pSpec.deprecationUtc && (!Number.isFinite(depMs) || nowMs >= depMs)) {
    severity = 'warn';
  }
  const notSoonerDate = pSpec.notSoonerThanUtc ? pSpec.notSoonerThanUtc.slice(0, 10) : 'TBD';
  const message =
    severity === 'info'
      ? `Newer model available: ${spec.replacement} (${rawModel} is Active on Anthropic API; retirement not sooner than ${notSoonerDate}) (found in ${source}).`
      : `Deprecated / Retired Model (Anthropic API): Replace ${rawModel} with ${spec.replacement} (found in ${source}).`;
  findings.push({
    kind: severity === 'info' ? 'newer_model_available' : 'retired_model',
    harness: 'claude-code',
    modelId: normalized,
    rawModel: String(rawModel),
    notSoonerThanUtc: pSpec.notSoonerThanUtc || null,
    deprecationUtc: pSpec.deprecationUtc || null,
    retirementUtc: pSpec.retirementUtc || null,
    replacement: spec.replacement,
    sourceUrl: pSpec.sourceUrl,
    checkedOn: pSpec.checkedOn,
    severity,
    source
  });
  lints.push({
    ruleId: 'BO-CFG-09',
    severity,
    harness: 'claude-code',
    file: source,
    sourceUrl: pSpec.sourceUrl,
    checkedOn: pSpec.checkedOn,
    message,
    remediation:
      severity === 'info'
        ? `Consider upgrading ${rawModel} to ${spec.replacement} (${pSpec.sourceUrl}).`
        : `Migrate ${rawModel} to ${spec.replacement} (${pSpec.sourceUrl}).`
  });
}

function scanAgentMarkdownModelPins(dirs, targetHarness, addModelFinding) {
  for (const dir of dirs) {
    for (const fp of listMarkdownFilesInDir(dir)) {
      try {
        const text = fs.readFileSync(fp, 'utf8');
        const pin = extractFrontmatterModelPin(text);
        if (pin) addModelFinding(pin, fp.replace(/\\/g, '/'), targetHarness);
      } catch (err) {
        noteSuppressed('cli:telemetry_read_agent_model_pin', err);
      }
    }
  }
}

function scanClaudePackageScriptsForRetiredModels(cwd, addModelFinding, seenKeys, findings, lints) {
  const pkg = parseJsoncReadOnly(path.join(cwd, 'package.json'));
  const scripts = pkg.parseOk && pkg.parsed && typeof pkg.parsed === 'object' ? pkg.parsed.scripts : null;
  if (!scripts || typeof scripts !== 'object') return;
  const retiredPattern =
    /\b(gemini-3[.-]8-flash|gemini-4-argon|claude-opus-4[.-]5|claude-opus-4[.-]6|claude-sonnet-4[.-]5|claude-sonnet-4[.-]6|gpt-oss-120b)(?:-[a-z0-9-]+)?\b/gi;
  for (const [scriptName, scriptCmd] of Object.entries(scripts)) {
    if (typeof scriptCmd !== 'string') continue;
    const source = `package.json#scripts.${scriptName}`;
    if (/\bclaude\b/.test(scriptCmd) && !/\b(?:antigravity|gemini)\b/i.test(scriptCmd)) {
      for (const m of scriptCmd.matchAll(retiredPattern)) {
        addModelFinding(m[0], source, 'claude-code');
      }
    }
    if (/\bclaude\b[^\n]*\s--tools(?:\s|=|$)/.test(scriptCmd) && !seenKeys.has(`flag:--tools:${source}`)) {
      seenKeys.add(`flag:--tools:${source}`);
      findings.push({ kind: 'forbidden_flag', flag: '--tools', severity: 'warn', source });
      lints.push({
        ruleId: 'BO-CFG-09',
        severity: 'warn',
        harness: 'claude-code',
        file: source,
        message: `Deprecated / Retired Model or Flag: Never use strict allowlist --tools in ${source}; use --disallowedTools Artifact instead.`,
        remediation: 'Replace --tools with --disallowedTools Artifact.'
      });
    }
  }
}

function checkOpus48FastModeRemoval(settingsLayers, opus48Sources, findings, lints) {
  // Fast mode for Claude Opus 4.8 was removed on 2026-11-30: requests to claude-opus-4-8 with
  // speed "fast" now return an error (Opus 4.8 itself stays available).
  let fastModeSource = '';
  for (const layerEntry of settingsLayers) {
    const doc = layerEntry?.doc?.parsed;
    if (doc && typeof doc === 'object' && typeof doc.fastMode === 'boolean') {
      fastModeSource = doc.fastMode ? String(layerEntry?.label || layerEntry?.doc?.path || 'settings.json') : '';
    }
  }
  if (!fastModeSource || opus48Sources.length === 0) return;
  const pinSource = opus48Sources[0];
  findings.push({
    kind: 'fast_mode_removed',
    harness: 'claude-code',
    modelId: 'claude-opus-4-8',
    replacement: 'claude-opus-5-5',
    sourceUrl: 'https://platform.claude.com/docs/en/release-notes/overview',
    checkedOn: '2026-12-01',
    severity: 'warn',
    source: fastModeSource,
    modelSource: pinSource
  });
  lints.push({
    ruleId: 'BO-CFG-09',
    severity: 'warn',
    harness: 'claude-code',
    file: fastModeSource,
    sourceUrl: 'https://platform.claude.com/docs/en/release-notes/overview',
    checkedOn: '2026-12-01',
    message:
      `Deprecated / Retired Model or Flag: fastMode is on in ${fastModeSource} while claude-opus-4-8 is pinned in ${pinSource}; ` +
      'fast mode for Claude Opus 4.8 was removed on 2026-11-30, so Claude API requests with speed "fast" now return an error.',
    remediation:
      'Set "fastMode": false (standard Opus 4.8 stays available), or migrate to claude-opus-5-5 and keep fast mode ' +
      '(https://platform.claude.com/docs/en/release-notes/overview).'
  });
}

function auditClaudeSettingsLayerModels(settingsLayers, addModelFinding, seenKeys, findings, lints) {
  const envKeys = [
    'ANTHROPIC_MODEL',
    'CLAUDE_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL'
  ];
  for (const layerEntry of settingsLayers) {
    const doc = layerEntry?.doc?.parsed;
    const source = layerEntry?.label || layerEntry?.doc?.path || 'settings.json';
    if (!doc || typeof doc !== 'object') continue;
    for (const k of ['model', 'defaultModel']) {
      if (typeof doc[k] === 'string' && doc[k].trim()) addModelFinding(doc[k].trim(), source, 'claude-code');
    }
    if (doc.env && typeof doc.env === 'object') {
      for (const ek of envKeys) {
        if (typeof doc.env[ek] === 'string' && doc.env[ek].trim()) {
          addModelFinding(doc.env[ek].trim(), `${source}#env.${ek}`, 'claude-code');
        }
      }
    }
    if (doc.disableArtifact === true && !seenKeys.has(`flag:disableArtifact:${source}`)) {
      seenKeys.add(`flag:disableArtifact:${source}`);
      findings.push({ kind: 'deprecated_flag', flag: 'disableArtifact', severity: 'warn', source });
      lints.push({
        ruleId: 'BO-CFG-09',
        severity: 'warn',
        harness: 'claude-code',
        file: source,
        message: `Deprecated / Retired Model or Flag: Migrate deprecated "disableArtifact": true in ${source} to "enableArtifact": false or --disallowedTools Artifact.`,
        remediation: 'Replace "disableArtifact": true with "enableArtifact": false or pass --disallowedTools Artifact.'
      });
    }
  }
}

function auditClaudeRetiredSources({
  cwd,
  homeDir,
  env,
  settingsLayers,
  repoOnly,
  addModelFinding,
  seenKeys,
  findings,
  lints,
  opus48Sources
}) {
  auditClaudeSettingsLayerModels(settingsLayers, addModelFinding, seenKeys, findings, lints);
  for (const ek of ['ANTHROPIC_MODEL', 'CLAUDE_MODEL']) {
    if (env && typeof env[ek] === 'string' && env[ek].trim())
      addModelFinding(env[ek].trim(), `env:${ek}`, 'claude-code');
  }
  const claudeAgentDirs =
    repoOnly || !homeDir
      ? [path.join(cwd, '.claude', 'agents')]
      : [path.join(homeDir, '.claude', 'agents'), path.join(cwd, '.claude', 'agents')];
  scanAgentMarkdownModelPins(claudeAgentDirs, 'claude-code', addModelFinding);
  scanClaudePackageScriptsForRetiredModels(cwd, addModelFinding, seenKeys, findings, lints);
  checkOpus48FastModeRemoval(settingsLayers, opus48Sources, findings, lints);
}

function auditAntigravityDocModelPins(doc, source, addModelFinding) {
  if (!doc || typeof doc !== 'object') return;
  for (const k of ['model', 'defaultModel']) {
    if (typeof doc[k] === 'string' && doc[k].trim()) addModelFinding(doc[k].trim(), source, 'antigravity');
  }
  if (!doc.env || typeof doc.env !== 'object') return;
  for (const ek of ['GEMINI_MODEL', 'ANTIGRAVITY_MODEL', 'ANTHROPIC_MODEL']) {
    if (typeof doc.env[ek] === 'string' && doc.env[ek].trim()) {
      addModelFinding(doc.env[ek].trim(), `${source}#env.${ek}`, 'antigravity');
    }
  }
}

function auditAntigravityConfigModels(antigravityConfigFiles, env, addModelFinding) {
  for (const ek of ['GEMINI_MODEL', 'ANTIGRAVITY_MODEL']) {
    if (env && typeof env[ek] === 'string' && env[ek].trim()) {
      addModelFinding(env[ek].trim(), `env:${ek}`, 'antigravity');
    }
  }
  for (const cfgEntry of Array.isArray(antigravityConfigFiles) ? antigravityConfigFiles : []) {
    const doc = cfgEntry?.doc?.parsed || cfgEntry?.parsed;
    const rawSource = cfgEntry?.label || cfgEntry?.doc?.path || cfgEntry?.path || '.agents/mcp_config.json';
    auditAntigravityDocModelPins(doc, String(rawSource).replace(/\\/g, '/'), addModelFinding);
  }
}

function auditAntigravityRetiredSources({
  cwd,
  homeDir,
  env,
  antigravityConfigFiles,
  antigravityRuleFiles,
  repoOnly,
  addModelFinding
}) {
  auditAntigravityConfigModels(antigravityConfigFiles, env, addModelFinding);
  const agAgentDirs =
    repoOnly || !homeDir
      ? [path.join(cwd, '.agents', 'agents')]
      : [path.join(homeDir, '.gemini', 'config', 'agents'), path.join(cwd, '.agents', 'agents')];
  scanAgentMarkdownModelPins(agAgentDirs, 'antigravity', addModelFinding);
  for (const rf of Array.isArray(antigravityRuleFiles) ? antigravityRuleFiles : []) {
    if (!rf || !fs.existsSync(rf)) continue;
    try {
      const pin = extractFrontmatterModelPin(fs.readFileSync(rf, 'utf8'));
      if (pin) addModelFinding(pin, String(rf).replace(/\\/g, '/'), 'antigravity');
    } catch (err) {
      noteSuppressed('cli:telemetry_read_ag_rule_pin', err);
    }
  }
  const pkg = parseJsoncReadOnly(path.join(cwd, 'package.json'));
  const scripts = pkg.parseOk && pkg.parsed && typeof pkg.parsed === 'object' ? pkg.parsed.scripts : null;
  if (!scripts || typeof scripts !== 'object') return;
  const retiredPattern =
    /\b(gemini-3[.-]8-flash|gemini-4-argon|claude-opus-4[.-]6|claude-sonnet-4[.-]6|gpt-oss-120b)(?:-[a-z0-9-]+)?\b/gi;
  for (const [scriptName, scriptCmd] of Object.entries(scripts)) {
    if (typeof scriptCmd !== 'string') continue;
    if (/\bclaude\b/.test(scriptCmd) && !/\b(?:antigravity|gemini)\b/i.test(scriptCmd)) continue;
    for (const m of scriptCmd.matchAll(retiredPattern)) {
      addModelFinding(m[0], `package.json#scripts.${scriptName}`, 'antigravity');
    }
  }
}

function auditRetiredModelsAndDeprecatedFlags({
  cwd = '',
  homeDir = null,
  env = process.env,
  settingsLayers = [],
  nowMs = Date.now(),
  harness = 'claude-code',
  isCustomGateway = false,
  antigravityConfigFiles = [],
  antigravityRuleFiles = [],
  repoOnly = false
} = {}) {
  const findings = [];
  const lints = [];
  const seenKeys = new Set();
  const opus48Sources = [];

  const addModelFinding = (rawModel, source, targetHarness = harness) => {
    const normalized = normalizeRetiredModelCandidate(rawModel);
    if (targetHarness === 'claude-code' && normalized === 'claude-opus-4-8' && !opus48Sources.includes(source)) {
      opus48Sources.push(source);
    }
    const spec = RETIRED_MODELS_SPEC[normalized];
    if (!spec) return;
    const dedupeKey = `model:${targetHarness}:${normalized}:${source}`;
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);
    if (targetHarness === 'antigravity') {
      recordAntigravityRetiredModel(rawModel, normalized, spec, source, nowMs, findings, lints);
    } else if (!spec.anthropicApi) {
      if (isCustomGateway) recordGatewayModelNote(rawModel, normalized, spec, source, findings, lints);
    } else {
      recordAnthropicApiModelStatus(rawModel, normalized, spec, source, nowMs, findings, lints);
    }
  };

  if (harness === 'claude-code') {
    auditClaudeRetiredSources({
      cwd,
      homeDir,
      env,
      settingsLayers,
      repoOnly,
      addModelFinding,
      seenKeys,
      findings,
      lints,
      opus48Sources
    });
  } else if (harness === 'antigravity') {
    auditAntigravityRetiredSources({
      cwd,
      homeDir,
      env,
      antigravityConfigFiles,
      antigravityRuleFiles,
      repoOnly,
      addModelFinding
    });
  }

  const hasError = lints.some((l) => l.severity === 'error');
  const hasWarn = lints.some((l) => l.severity === 'warn');
  return { status: hasError ? 'error' : hasWarn ? 'warn' : lints.length > 0 ? 'info' : 'pass', findings, lints };
}

function collectLayerIdleCompaction(layerEntry, state) {
  const doc = layerEntry?.doc?.parsed;
  const source = layerEntry?.label || layerEntry?.doc?.path || 'settings.json';
  if (!doc || typeof doc !== 'object') return;
  if (typeof doc.idleCompaction === 'boolean') {
    state.idleCompaction = doc.idleCompaction;
    state.idleCompactionSource = source;
  }
  if (typeof doc.autoCompactEnabled === 'boolean') {
    state.autoCompactEnabled = doc.autoCompactEnabled;
    state.autoCompactSource = source;
  }
  if (typeof doc.model === 'string' && doc.model.trim()) state.configuredModels.push(doc.model.trim());
  if (typeof doc.defaultModel === 'string' && doc.defaultModel.trim()) {
    state.configuredModels.push(doc.defaultModel.trim());
  }
  if (!doc.env || typeof doc.env !== 'object') return;
  if (doc.env.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS !== undefined) {
    state.envMinTokensRaw = doc.env.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS;
  }
  for (const mk of ['ANTHROPIC_MODEL', 'CLAUDE_MODEL']) {
    if (typeof doc.env[mk] === 'string' && doc.env[mk].trim()) state.configuredModels.push(doc.env[mk].trim());
  }
}

function extractIdleCompactionSettings(settingsLayers, env) {
  const state = {
    idleCompaction: null,
    idleCompactionSource: null,
    autoCompactEnabled: null,
    autoCompactSource: null,
    envMinTokensRaw: env?.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS,
    configuredModels: []
  };
  for (const layerEntry of settingsLayers) {
    collectLayerIdleCompaction(layerEntry, state);
  }
  if (env?.ANTHROPIC_MODEL) state.configuredModels.push(String(env.ANTHROPIC_MODEL).trim());
  if (env?.CLAUDE_MODEL) state.configuredModels.push(String(env.CLAUDE_MODEL).trim());

  const parsedMinTok = Number(state.envMinTokensRaw);
  const idleCompactMinTokens =
    Number.isFinite(parsedMinTok) && parsedMinTok > 0 ? Math.round(parsedMinTok) : DEFAULT_IDLE_COMPACT_MIN_TOKENS;
  return { ...state, idleCompactMinTokens };
}

function buildIdleCompactionResponse(base, overrides) {
  return {
    status: overrides.status,
    versionSupported: overrides.versionSupported ?? base.versionSupported,
    claudeCodeVersion: base.claudeCodeVersion || null,
    idleCompaction: overrides.idleCompaction !== undefined ? overrides.idleCompaction : base.idleCompaction,
    autoCompactEnabled: base.autoCompactEnabled,
    idleCompactMinTokens: base.idleCompactMinTokens,
    claude55Active: base.claude55Active,
    idleCompactionAlert: overrides.idleCompactionAlert ?? false,
    coachingMode: overrides.coachingMode,
    coachingNote: overrides.coachingNote ?? null,
    fix: overrides.fix ?? null,
    lints: overrides.lints ?? []
  };
}

/**
 * Audits Claude Code `idleCompaction` (~54m idle) vs `autoCompactEnabled` ROI tradeoffs,
 * gating `idleCompaction` checks strictly on `claudeCodeVersion >= 2.1.290`.
 */
export function auditIdleCompactionConfig({
  settingsLayers = [],
  env = {},
  claudeCodeVersion = null,
  observedModels = [],
  maxObservedPrefixTokens = null
} = {}) {
  const {
    idleCompaction,
    idleCompactionSource,
    autoCompactEnabled,
    autoCompactSource,
    idleCompactMinTokens,
    configuredModels
  } = extractIdleCompactionSettings(settingsLayers, env);

  const versionSupported = Boolean(
    claudeCodeVersion && compareSemver(String(claudeCodeVersion), IDLE_COMPACTION_MIN_VERSION) >= 0
  );
  const allModels = [...configuredModels, ...(Array.isArray(observedModels) ? observedModels : [])];
  const claude55Active = allModels.some((m) => /claude-(?:opus|sonnet)-5[.-]5/i.test(String(m || '')));
  const base = {
    versionSupported,
    claudeCodeVersion,
    idleCompaction,
    autoCompactEnabled,
    idleCompactMinTokens,
    claude55Active
  };

  if (autoCompactEnabled === false) {
    const file = autoCompactSource || '~/.claude/settings.json';
    const message =
      'Global autoCompactEnabled: false disables hard overflow protection. Re-enable "autoCompactEnabled": true and set "idleCompaction": false surgically if you want to skip ~54m idle compaction without risking context overflow.';
    return buildIdleCompactionResponse(base, {
      status: 'warn',
      coachingMode: 'restore_auto_compact_use_surgical_idle_disable',
      coachingNote: message,
      fix: { autoCompactEnabled: true, idleCompaction: false },
      lints: [
        {
          ruleId: 'BO-CFG-10',
          severity: 'warn',
          harness: 'claude-code',
          file,
          message,
          remediation: 'Set "autoCompactEnabled": true and use "idleCompaction": false surgically instead.'
        }
      ]
    });
  }
  if (!versionSupported) {
    return buildIdleCompactionResponse(base, {
      status: 'pass',
      versionSupported: false,
      coachingMode: 'unsupported_version'
    });
  }
  if (idleCompaction === false) {
    return buildIdleCompactionResponse(base, {
      status: 'pass',
      idleCompaction: false,
      coachingMode: 'surgical_idle_disabled_overflow_protected',
      coachingNote:
        'Surgical "idleCompaction": false preserves reasoning nuance past 54m idle while keeping autoCompactEnabled active.'
    });
  }

  const hasLargePrefix = Number.isFinite(maxObservedPrefixTokens) && maxObservedPrefixTokens >= idleCompactMinTokens;
  const triggerRoiAlert = Boolean(
    claude55Active || idleCompactMinTokens < DEFAULT_IDLE_COMPACT_MIN_TOKENS || hasLargePrefix
  );
  if (triggerRoiAlert) {
    const coachingMode = claude55Active ? 'claude55_compact_miss_backfire_risk' : 'idle_compaction_roi_tradeoff';
    const file = idleCompactionSource || '~/.claude/settings.json';
    const message = claude55Active
      ? `Idle Compaction ROI Risk (v2.1.290+ & #99624): idleCompaction auto-compacts >=${idleCompactMinTokens.toLocaleString('en-US')} tok sessions at ~54m idle, which on Claude 5.5 can miss the warm cache and bill a full cache write while losing reasoning nuance. Set "idleCompaction": false surgically while keeping "autoCompactEnabled": true for hard overflow protection.`
      : `Idle Compaction ROI Advisory (v2.1.290+): idleCompaction triggers around ~54m idle (threshold ${idleCompactMinTokens.toLocaleString('en-US')} tok) before 1h cache TTL. If preserving multi-step reasoning nuance outweighs cold-resume cost, set "idleCompaction": false surgically and keep "autoCompactEnabled": true for hard overflow protection.`;
    return buildIdleCompactionResponse(base, {
      status: 'warn',
      idleCompactionAlert: true,
      coachingMode,
      coachingNote: message,
      fix: { idleCompaction: false, autoCompactEnabled: true },
      lints: [
        {
          ruleId: 'BO-CFG-10',
          severity: 'warn',
          harness: 'claude-code',
          file,
          message,
          remediation:
            'Set "idleCompaction": false surgically in settings.json while keeping "autoCompactEnabled": true.'
        }
      ]
    });
  }

  return buildIdleCompactionResponse(base, {
    status: 'info',
    coachingMode: 'default_idle_compaction_active',
    coachingNote: `v2.1.290+ idleCompaction (~54m idle, min ${idleCompactMinTokens.toLocaleString('en-US')} tok) active. Only set "idleCompaction": false surgically when reasoning nuance outweighs cold-resume cost; keep "autoCompactEnabled": true.`
  });
}

function createEmptyClaudeTelemetryStub() {
  return {
    sessionsScanned: 0,
    bytesScanned: 0,
    scanTruncated: false,
    browserToolCalls7d: 0,
    artifactCalls7d: 0,
    mcpToolCalls7d: {},
    schemaTokensByServer: {},
    observedMcpToolNames: [],
    runtimeListChangedServers: [],
    maxCachedPrefixTokens: 0,
    subagentSpawns7d: 0,
    sidechainTurns7d: 0,
    observedMcpInstructionsDeltaChars: 0,
    observedModels: [],
    entrypoints: ['cli'],
    sdkCliSessions7d: 0,
    idleGapsOver5m7d: 0,
    claudeCodeVersion: null
  };
}

/**
 * Strictly read-only, bounded telemetry scan across local Antigravity transcripts to measure
 * cold-start step-1 `input_tokens` on spawned subagent conversations (`SYSTEM_MESSAGE` with no
 * preceding `USER_INPUT` and `cache_read_tokens === 0` on the first `PLANNER_RESPONSE`).
 */
export function scanAntigravityTelemetrySummary({
  homeDir = getHomeDir(),
  cwd = process.cwd(),
  maxFiles = 30,
  maxBytes = 2 * 1024 * 1024
} = {}) {
  const discovered = discoverAntigravityTranscripts({
    homeDir,
    cwd,
    allWorkspaces: true
  });
  const candidates = Array.isArray(discovered) ? discovered.slice(0, Math.max(1, Number(maxFiles) || 30)) : [];
  const headProbeBytes = 65_536;
  let sessionsScanned = 0;
  let bytesScanned = 0;
  let scanTruncated = discovered.length > candidates.length;
  const coldStartSamples = [];

  for (const item of candidates) {
    if (!item?.filePath) continue;
    const remainingBudget = Math.max(0, maxBytes - bytesScanned);
    if (remainingBudget <= 0) {
      scanTruncated = true;
      break;
    }
    const readCap = Math.min(headProbeBytes, remainingBudget);
    let fd = null;
    let headText;
    try {
      const st = fs.statSync(item.filePath);
      if (!st.isFile() || st.size === 0) continue;
      const toRead = Math.min(st.size, readCap);
      const buf = Buffer.allocUnsafe(toRead);
      fd = fs.openSync(item.filePath, 'r');
      const bytesRead = fs.readSync(fd, buf, 0, toRead, 0);
      bytesScanned += bytesRead;
      sessionsScanned += 1;
      headText = bytesRead > 0 ? buf.subarray(0, bytesRead).toString('utf8') : '';
    } catch (err) {
      noteSuppressed('cli:telemetry_read_ag_transcript_head', err);
      continue;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch (closeErr) {
          noteSuppressed('cli:telemetry_close_ag_transcript_fd', closeErr);
        }
      }
    }

    if (!headText) continue;
    const lines = headText.split(/\r?\n/);
    let firstEntryType = null;
    let firstEntrySource = null;
    let sawUserInputBeforePlanner = false;
    let firstPlanner = null;

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      let row;
      try {
        row = JSON.parse(trimmed);
      } catch (err) {
        noteSuppressed('cli:telemetry_parse_ag_transcript_line', err);
        continue;
      }
      if (!row || typeof row !== 'object') continue;
      if (firstEntryType === null) {
        firstEntryType = String(row.type || '');
        firstEntrySource = String(row.source || '');
      }
      if (row.type === 'USER_INPUT') {
        sawUserInputBeforePlanner = true;
        break;
      }
      if (row.type === 'PLANNER_RESPONSE') {
        firstPlanner = row;
        break;
      }
    }

    const isSystemSubagent = firstEntryType === 'SYSTEM_MESSAGE' || firstEntrySource === 'SYSTEM';
    if (!isSystemSubagent || sawUserInputBeforePlanner || !firstPlanner) continue;

    const inputTok = Number(firstPlanner.input_tokens ?? firstPlanner.inputTokens ?? 0);
    const cacheReadTok = Number(firstPlanner.cache_read_tokens ?? firstPlanner.cacheReadTokens ?? 0);
    if (Number.isFinite(inputTok) && inputTok > 0 && Number.isFinite(cacheReadTok) && cacheReadTok === 0) {
      coldStartSamples.push(inputTok);
    }
  }

  const sorted = [...coldStartSamples].sort((a, b) => a - b);
  let medianColdStartInputTokens = 0;
  if (sorted.length > 0) {
    const mid = Math.floor(sorted.length / 2);
    medianColdStartInputTokens =
      sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  }
  const totalColdStartInputTokens = sorted.reduce((sum, n) => sum + n, 0);

  return {
    sessionsScanned,
    bytesScanned,
    scanTruncated,
    subagentSpawns: sorted.length,
    medianColdStartInputTokens,
    totalColdStartInputTokens,
    minColdStartInputTokens: sorted.length > 0 ? sorted[0] : 0,
    maxColdStartInputTokens: sorted.length > 0 ? sorted[sorted.length - 1] : 0
  };
}

/**
 * Runs Turn-0 startup config, rules-count, and eager-only MCP audit for Claude Code.
 */

export {
  scanClaudeTelemetrySummary,
  detectAnthropicSdkMarkers,
  auditRetiredModelsAndDeprecatedFlags,
  createEmptyClaudeTelemetryStub
};
