/**
 * @file src/cli/startup-audit/antigravity-checks.mjs
 * Modular helper stages for `runAntigravityStartupAudit()`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { SUBSCRIPTION_QUOTA_CONSTANTS } from '../../config/pricing.mjs';
import { resolveAntigravityConfigPaths } from '../../config/paths.mjs';
import {
  parseJsoncReadOnly,
  collectStrictJsonLints,
  makeMissingJsoncStub,
  filterFilesWithinCwd,
  formatConfigStatus,
  estimateWeeklySavingsUsd
} from './jsonc.mjs';
import {
  RULES_THRESHOLDS,
  auditVolatilePromptPrefix,
  listMarkdownFilesInDir,
  auditAntigravityRulesFiles
} from './rules-hygiene.mjs';
import {
  SUBAGENT_MCP_MIN_SERVERS,
  DEFAULT_MCP_INSTRUCTIONS_TOKENS_PER_SERVER,
  evaluateMcpProxyAndMetaToolCoaching,
  scanMcpToolNameLengthViolations,
  scanMcpListChangedCapabilities,
  collectAntigravityCommandSources
} from './mcp-audit.mjs';
import { scanAntigravityCustomAgentSpecs, scanAntigravityTelemetrySummary } from './telemetry-scan.mjs';

export function loadAntigravityStartupInputs({ homeDir, cwd, hostPlatform, isRepoOnly }) {
  const paths = resolveAntigravityConfigPaths({ homeDir, cwd, platform: hostPlatform });
  const projectHooks = parseJsoncReadOnly(paths.projectHooksJson);
  const userHooks = isRepoOnly ? makeMissingJsoncStub(paths.userHooksJson) : parseJsoncReadOnly(paths.userHooksJson);
  const projectMcp = parseJsoncReadOnly(paths.projectMcpJson);
  const userMcp = isRepoOnly ? makeMissingJsoncStub(paths.userMcpJson) : parseJsoncReadOnly(paths.userMcpJson);
  const projectSettings = parseJsoncReadOnly(path.join(paths.projectAgentsDir, 'settings.json'));
  const userSettings = isRepoOnly
    ? makeMissingJsoncStub(path.join(paths.geminiConfigDir, 'settings.json'))
    : parseJsoncReadOnly(path.join(paths.geminiConfigDir, 'settings.json'));

  const ruleFiles = isRepoOnly
    ? filterFilesWithinCwd([...paths.rulesFiles, ...listMarkdownFilesInDir(paths.projectRulesDir)], cwd)
    : [
        ...paths.rulesFiles,
        ...listMarkdownFilesInDir(paths.projectRulesDir),
        ...listMarkdownFilesInDir(paths.globalRulesDir)
      ];
  const rulesBucket = auditAntigravityRulesFiles(ruleFiles);
  const strictJsonSyntax = collectStrictJsonLints(
    isRepoOnly
      ? [{ res: projectHooks }, { res: projectMcp }, { res: projectSettings }]
      : [
          { res: projectHooks },
          { res: userHooks },
          { res: projectMcp },
          { res: userMcp },
          { res: projectSettings },
          { res: userSettings }
        ],
    { harness: 'antigravity' }
  );
  const volatilePrefix = auditVolatilePromptPrefix({
    ruleFilePaths: ruleFiles,
    settingsLayers: isRepoOnly
      ? [{ label: paths.projectHooksJson, doc: projectHooks }]
      : [
          { label: paths.projectHooksJson, doc: projectHooks },
          { label: paths.userHooksJson, doc: userHooks }
        ],
    harness: 'antigravity'
  });

  return {
    paths,
    projectHooks,
    userHooks,
    projectMcp,
    userMcp,
    projectSettings,
    userSettings,
    ruleFiles,
    rulesBucket,
    strictJsonSyntax,
    volatilePrefix
  };
}

export function scanAntigravityMcpServers(userMcp, projectMcp) {
  const configuredServers = [];
  const activeServersMap = {};
  let hasExplicitEagerServer = false;
  for (const src of [userMcp.parsed, projectMcp.parsed]) {
    const serversMap = src && typeof src === 'object' ? src.mcpServers || src.servers : null;
    if (!serversMap || typeof serversMap !== 'object' || Array.isArray(serversMap)) continue;
    for (const [name, cfg] of Object.entries(serversMap)) {
      if (!cfg || typeof cfg !== 'object' || cfg.disabled === true || cfg.enabled === false) continue;
      configuredServers.push(name);
      activeServersMap[name] = cfg;
      if (cfg.eager === true || String(cfg.loading || '').toLowerCase() === 'eager') {
        hasExplicitEagerServer = true;
      }
    }
  }
  return {
    uniqueServers: [...new Set(configuredServers)],
    activeServersMap,
    hasExplicitEagerServer
  };
}

export function countAntigravityGlobalExtensions(geminiConfigDir, isRepoOnly) {
  if (isRepoOnly) return { installedPluginCount: 0, installedSkillCount: 0 };
  let installedPluginCount = 0;
  let installedSkillCount = 0;
  const pluginsDir = path.join(geminiConfigDir, 'plugins');
  if (fs.existsSync(pluginsDir)) {
    try {
      installedPluginCount = fs.readdirSync(pluginsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).length;
    } catch {
      installedPluginCount = 0; // ignore: unreadable Antigravity plugins dir
    }
  }
  const skillsDir = path.join(geminiConfigDir, 'skills');
  if (fs.existsSync(skillsDir)) {
    try {
      installedSkillCount = fs
        .readdirSync(skillsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() || (d.isFile() && /\.md$/i.test(d.name))).length;
    } catch {
      installedSkillCount = 0; // ignore: unreadable Antigravity skills dir
    }
  }
  return { installedPluginCount, installedSkillCount };
}

function scanAntigravityMcpToolAndManifest({
  paths,
  isRepoOnly,
  manifestDirs,
  acpStdioDetected,
  activeServersMap,
  acpManifestMaxBytes,
  cmdSources,
  introspectedMcp = null
}) {
  const agMcpFiles = isRepoOnly ? [paths.projectMcpJson] : [paths.projectMcpJson, paths.userMcpJson];
  const mcpToolViolations = scanMcpToolNameLengthViolations({
    homeDir: paths.homeDir,
    workspacePath: paths.cwd,
    observedToolNames: Array.isArray(introspectedMcp?.observedToolNames) ? introspectedMcp.observedToolNames : [],
    manifestDirs,
    repoOnly: isRepoOnly,
    includeClaudeDefaults: false,
    extraMcpFiles: agMcpFiles
  });
  const mcpToolNameLength = {
    status: mcpToolViolations.violations.length > 0 ? 'warn' : 'pass',
    maxLength: mcpToolViolations.maxLength,
    violations: mcpToolViolations.violations
  };
  const mcpListChanged = scanMcpListChangedCapabilities({
    homeDir: paths.homeDir,
    workspacePath: paths.cwd,
    manifestDirs,
    runtimeListChangedServers: Array.isArray(introspectedMcp?.listChangedServers)
      ? introspectedMcp.listChangedServers
      : [],
    repoOnly: isRepoOnly,
    includeClaudeDefaults: false,
    extraMcpFiles: agMcpFiles
  });
  const totalMcpManifestBytes =
    Object.keys(activeServersMap).length > 0
      ? Buffer.byteLength(JSON.stringify({ mcpServers: activeServersMap }), 'utf8')
      : 0;
  const { installedPluginCount, installedSkillCount } = countAntigravityGlobalExtensions(
    paths.geminiConfigDir,
    isRepoOnly
  );
  const acpManifestOverflow = Boolean(acpStdioDetected && totalMcpManifestBytes > acpManifestMaxBytes);
  const acpStdioManifest = {
    status: acpManifestOverflow ? 'warn' : 'pass',
    acpStdioDetected,
    totalMcpManifestBytes,
    thresholdBytes: acpManifestMaxBytes,
    installedPluginCount
  };
  const customAgentMatches = [];
  const customAgentRe = new RegExp(`\\b(acp|${'a'}gy)\\b[^\\n]*--agent(?:\\s+|=)([^\\s"']+)`, 'i');
  for (const item of cmdSources) {
    const m = item.cmd.match(customAgentRe);
    if (m && m[2]) customAgentMatches.push({ source: item.source, cliForm: m[1].toLowerCase(), agentName: m[2] });
  }
  const acpCustomAgent = {
    status: customAgentMatches.length > 0 ? 'warn' : 'pass',
    multiplierEst: SUBSCRIPTION_QUOTA_CONSTANTS.ACP_CUSTOM_AGENT_MULTIPLIER,
    matches: customAgentMatches
  };
  return {
    mcpToolViolations,
    mcpToolNameLength,
    mcpListChanged,
    acpManifestOverflow,
    totalMcpManifestBytes,
    installedPluginCount,
    installedSkillCount,
    acpStdioManifest,
    customAgentMatches,
    acpCustomAgent
  };
}

export function evaluateAntigravityMcpAndAcp({
  paths,
  projectMcp,
  userMcp,
  projectHooks,
  userHooks,
  acpStdio,
  acpAgentCommand,
  env,
  isRepoOnly,
  manifestDirs,
  acpManifestMaxBytes,
  introspectedMcp = null
}) {
  const { uniqueServers, activeServersMap, hasExplicitEagerServer } = scanAntigravityMcpServers(userMcp, projectMcp);
  const cmdSources = collectAntigravityCommandSources({
    cwd: paths.cwd,
    projectHooks,
    userHooks,
    acpAgentCommand
  });
  const acpStdioSources = cmdSources
    .filter((item) => /\bacp\b[^\n]*--stdio\b/i.test(item.cmd))
    .map((item) => item.source);
  const acpStdioDetected = Boolean(
    acpStdio || /^(1|true)$/i.test(String(env?.ANTIGRAVITY_ACP_STDIO || '').trim()) || acpStdioSources.length > 0
  );

  const eagerGateActive = hasExplicitEagerServer || (acpStdioDetected && uniqueServers.length > 0);
  const introspectedByServer = introspectedMcp?.byServer || {};
  let mcpTaxTokens = 0;
  let allMeasured = uniqueServers.length > 0;
  if (eagerGateActive) {
    for (const srvName of uniqueServers) {
      const m = introspectedByServer[srvName];
      if (m?.ok && Number(m.schemaTokens) > 0) {
        mcpTaxTokens += Number(m.schemaTokens);
      } else {
        allMeasured = false;
        mcpTaxTokens += DEFAULT_MCP_INSTRUCTIONS_TOKENS_PER_SERVER;
      }
    }
  }
  const mcpStatus = eagerGateActive && uniqueServers.length >= SUBAGENT_MCP_MIN_SERVERS ? 'warn' : 'pass';
  const mcpCheck = {
    status: mcpStatus,
    eagerGateActive,
    hasExplicitEagerServer,
    acpStdioDetected,
    configuredServerNames: uniqueServers,
    startupTaxTokensPerTurn: mcpTaxTokens,
    isEstimated: !allMeasured,
    summaryLine: eagerGateActive
      ? `Antigravity MCP servers active: ${uniqueServers.length} (~${mcpTaxTokens} est. tok/turn)`
      : `Antigravity MCP servers active: ${uniqueServers.length} (lazy IDE loading active; 0 eager Turn-0 tok/turn)`
  };
  const mcpProxyAndMetaTool = evaluateMcpProxyAndMetaToolCoaching({
    harness: 'antigravity',
    eagerGateActive,
    configuredServerCount: uniqueServers.length,
    configuredServerNames: uniqueServers,
    startupTaxTokensPerTurn: mcpTaxTokens,
    file: paths.projectMcpJson.replace(/\\/g, '/')
  });

  const toolAndManifest = scanAntigravityMcpToolAndManifest({
    paths,
    isRepoOnly,
    manifestDirs,
    acpStdioDetected,
    activeServersMap,
    acpManifestMaxBytes,
    cmdSources,
    introspectedMcp
  });
  return { mcpStatus, mcpTaxTokens, mcpCheck, mcpProxyAndMetaTool, ...toolAndManifest };
}

export function collectAntigravityMcpAndAcpLints({
  mcpToolViolations,
  mcpListChanged,
  acpManifestOverflow,
  projectMcp,
  paths,
  totalMcpManifestBytes,
  installedPluginCount,
  customAgentMatches,
  antigravityVersion,
  acpManifestMaxBytes
}) {
  const lints = [];
  for (const v of mcpToolViolations.violations) {
    lints.push({
      ruleId: 'BO-MCP-05',
      severity: 'warn',
      harness: 'antigravity',
      file: v.source,
      message: `MCP 64-Char Tool Name Risk (#97616): Tool ${v.fullName} (${v.length} chars > 64) risks provider validation failures. Shorten the MCP server alias in config.`,
      remediation: `Shorten MCP server alias "${v.serverName}" so mcp__<server>__<tool> <= 64 chars.`
    });
  }
  if (mcpListChanged.status === 'warn') {
    for (const fsrv of mcpListChanged.flaggedServers) {
      lints.push({
        ruleId: 'BO-MCP-06',
        severity: 'warn',
        harness: 'antigravity',
        file: fsrv.source,
        message: `Dynamic MCP Cache Bust Risk (#2812): Server "${fsrv.serverName}" advertises ${fsrv.reason}, which mutates the tool prefix and invalidates KV prompt caches mid-session.`,
        remediation: `Pin tools statically or disconnect "${fsrv.serverName}" between sessions when not needed.`
      });
    }
  }
  if (acpManifestOverflow) {
    const primaryMcpFile = (projectMcp.exists ? paths.projectMcpJson : paths.userMcpJson).replace(/\\/g, '/');
    const pluginNote =
      installedPluginCount > 0
        ? ` and may evict skills across ${installedPluginCount} plugin(s) in ~/.gemini/config/plugins/`
        : '';
    lints.push({
      ruleId: 'BO-MCP-07',
      severity: 'warn',
      harness: 'antigravity',
      file: primaryMcpFile,
      message: `ACP --stdio ForceAllToolsEager Manifest Overflow (#1530): Active MCP manifest (${totalMcpManifestBytes.toLocaleString('en-US')} bytes > ${acpManifestMaxBytes.toLocaleString('en-US')} bytes) risks dropped tools under ACP --stdio${pluginNote}. ACP loads every MCP tool eagerly, and tools that do not fit the shared token budget are dropped rather than left available through call_mcp_tool (acknowledged by a collaborator on #2055, a duplicate of #1530).`,
      remediation:
        'Prune unused MCP servers, plugins, and skills for ACP sessions, or trim schema descriptions, so every tool you need fits the eager budget.'
    });
  }

  const detectedAgVersion =
    typeof antigravityVersion === 'string' && antigravityVersion.trim() ? antigravityVersion.trim() : null;
  const affectedCustomAgentVersions = SUBSCRIPTION_QUOTA_CONSTANTS.ACP_CUSTOM_AGENT_AFFECTED_VERSIONS || [
    SUBSCRIPTION_QUOTA_CONSTANTS.ACP_CUSTOM_AGENT_AFFECTED_VERSION
  ];
  const matchesKnownCustomAgent4xVersion =
    !detectedAgVersion ||
    affectedCustomAgentVersions.some((v) => detectedAgVersion === v || detectedAgVersion.startsWith(v));

  for (const hit of customAgentMatches) {
    const verNote =
      detectedAgVersion && !matchesKnownCustomAgent4xVersion
        ? `unconfirmed on detected Antigravity ${detectedAgVersion}; reported on 1.5.17/1.5.18 -- verify locally with "burnoff probe-usage"`
        : 'unconfirmed outside 1.5.17/1.5.18; verify locally with "burnoff probe-usage"';
    lints.push({
      ruleId: 'BO-CFG-19',
      severity: matchesKnownCustomAgent4xVersion ? 'warn' : 'info',
      harness: 'antigravity',
      file: hit.source,
      message: `Antigravity Custom Agent Quota Multiplier (#1890): Antigravity 1.5.17/1.5.18 "${hit.cliForm || 'acp'} --agent ${hit.agentName}" incurs ~${SUBSCRIPTION_QUOTA_CONSTANTS.ACP_CUSTOM_AGENT_MULTIPLIER.toFixed(1)}x (est.) quota burn vs default workspace agent (${verNote}).`,
      remediation: 'Prefer standard workspace sessions unless custom agent isolation is required.'
    });
  }
  return lints;
}

export function evaluateAntigravityAgentsAndColdTax({
  paths,
  customAgentMatches,
  isRepoOnly,
  installedSkillCount,
  installedPluginCount
}) {
  const lints = [];
  const agCustomAgents = scanAntigravityCustomAgentSpecs({
    homeDir: paths.homeDir,
    cwd: paths.cwd,
    repoOnly: isRepoOnly
  });
  const scriptedAgentNames = new Set(
    customAgentMatches
      .map((m) =>
        String(m.agentName || '')
          .trim()
          .toLowerCase()
      )
      .filter(Boolean)
  );
  const excludeDefaultComponentsCandidates = agCustomAgents.agents.filter(
    (a) => !a.excludeDefaultComponents && (scriptedAgentNames.has(a.name.toLowerCase()) || a.hasNarrowTools)
  );
  agCustomAgents.excludeDefaultComponentsCandidates = excludeDefaultComponentsCandidates;

  if (agCustomAgents.inheritModelCandidates.length > 0) {
    const names = agCustomAgents.inheritModelCandidates.map((a) => a.name).join(', ');
    lints.push({
      ruleId: 'BO-CFG-24',
      severity: 'warn',
      harness: 'antigravity',
      file: agCustomAgents.inheritModelCandidates[0].path,
      message: `Subagent Model Inherit Overhead (BO-CFG-24): Lookup/search/research agent(s) [${names}] omit "model:" (or set "model: inherit"), silently inheriting expensive parent models (e.g., Carbon/Neon) on spawn.`,
      remediation:
        'Set "model: flash" (documented Antigravity subagent tier: inherit, flash, or pro) in .agents/agents/*.md or ~/.gemini/config/agents/*.md frontmatter for read-only lookup subagents.'
    });
  }

  if (excludeDefaultComponentsCandidates.length > 0) {
    const names = excludeDefaultComponentsCandidates.map((a) => a.name).join(', ');
    lints.push({
      ruleId: 'BO-CFG-25',
      severity: 'info',
      harness: 'antigravity',
      file: excludeDefaultComponentsCandidates[0].path,
      message: `Antigravity Custom Agent excludeDefaultComponents Opportunity (BO-CFG-25): Custom agent(s) [${names}] omit "excludeDefaultComponents: true" in frontmatter, sending default prompt sections on every invocation.`,
      remediation:
        'Add "excludeDefaultComponents: true" in .agents/agents/*.md or ~/.gemini/config/agents/*.md frontmatter for minimal scripted or narrow-tool agents (trade-off: this also removes built-in tools while preserving post-invocation hooks).'
    });
  }

  const agTelemetry = isRepoOnly
    ? {
        sessionsScanned: 0,
        bytesScanned: 0,
        scanTruncated: false,
        subagentSpawns: 0,
        medianColdStartInputTokens: 0,
        totalColdStartInputTokens: 0,
        minColdStartInputTokens: 0,
        maxColdStartInputTokens: 0
      }
    : scanAntigravityTelemetrySummary({ homeDir: paths.homeDir, cwd: paths.cwd });
  const coldSubagentTriggered = Boolean(
    !isRepoOnly &&
    agTelemetry.subagentSpawns >= 3 &&
    agTelemetry.medianColdStartInputTokens >= 12_000 &&
    installedSkillCount + installedPluginCount > 0
  );
  const coldSubagentTax = {
    status: coldSubagentTriggered ? 'info' : 'pass',
    subagentSpawns: agTelemetry.subagentSpawns,
    medianColdStartInputTokens: agTelemetry.medianColdStartInputTokens,
    totalColdStartInputTokens: agTelemetry.totalColdStartInputTokens,
    installedSkillCount,
    installedPluginCount
  };
  if (coldSubagentTriggered) {
    lints.push({
      ruleId: 'BO-CFG-26',
      severity: 'info',
      harness: 'antigravity',
      file: path.join(paths.geminiConfigDir, 'skills').replace(/\\/g, '/'),
      message: `Cold Subagent Prompt Tax (BO-CFG-26): ${agTelemetry.subagentSpawns} cold subagent transcript(s) measured median ${agTelemetry.medianColdStartInputTokens.toLocaleString('en-US')} step-1 input tok (${agTelemetry.totalColdStartInputTokens.toLocaleString('en-US')} tok total) with ${installedSkillCount} global skill(s) and ${installedPluginCount} plugin(s) installed.`,
      remediation:
        "Prune unused global skills/plugins in ~/.gemini/config/skills/ and ~/.gemini/config/plugins/ to lower every cold subagent's Turn-0 input tokens."
    });
  }

  return { agCustomAgents, coldSubagentTax, lints };
}

export function buildAntigravityStartupAuditResult({
  hostPlatform,
  projectHooks,
  userHooks,
  projectMcp,
  userMcp,
  mcpAcp,
  agentAndCold,
  deprecatedModelsAndFlags,
  strictJsonSyntax,
  volatilePrefix,
  rulesBucket,
  lints,
  nowMs
}) {
  let issueCount = lints.filter((l) => l.severity !== 'info').length;
  let estimatedTurn0ReclaimableTokens = 0;
  if (mcpAcp.mcpStatus === 'warn') {
    issueCount += 1;
    estimatedTurn0ReclaimableTokens += mcpAcp.mcpTaxTokens;
  }
  if (rulesBucket.status === 'warn' || rulesBucket.status === 'caution') {
    issueCount += 1;
    estimatedTurn0ReclaimableTokens += Math.max(
      0,
      Number(rulesBucket.totalTokensEst || 0) - RULES_THRESHOLDS.tokenWarning
    );
  }

  return {
    ok: true,
    schemaVersion: '1.0.0',
    platform: hostPlatform,
    harnessesAudited: ['antigravity'],
    antigravity: {
      configFiles: {
        projectHooks: formatConfigStatus(projectHooks),
        userHooks: formatConfigStatus(userHooks),
        projectMcp: formatConfigStatus(projectMcp),
        userMcp: formatConfigStatus(userMcp)
      },
      checks: {
        mcpCheck: mcpAcp.mcpCheck,
        mcpProxyAndMetaTool: mcpAcp.mcpProxyAndMetaTool,
        mcpToolNameLength: mcpAcp.mcpToolNameLength,
        mcpListChanged: mcpAcp.mcpListChanged,
        acpStdioManifest: mcpAcp.acpStdioManifest,
        acpCustomAgent: mcpAcp.acpCustomAgent,
        customAgents: agentAndCold.agCustomAgents,
        coldSubagentTax: agentAndCold.coldSubagentTax,
        deprecatedModelsAndFlags,
        strictJsonSyntax,
        volatilePrefix,
        safetyPosture: agentAndCold.safetyPosture
      }
    },
    rulesAudit: {
      thresholds: RULES_THRESHOLDS,
      byHarness: { antigravity: rulesBucket }
    },
    lints,
    summary: {
      issueCount,
      estimatedTurn0ReclaimableTokens,
      estimatedWeeklySavingsUsd: estimateWeeklySavingsUsd(estimatedTurn0ReclaimableTokens, nowMs)
    }
  };
}
