/**
 * @file src/cli/startup-audit/claude-checks.mjs
 * Modular helper stages for `runClaudeStartupAudit()`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { compareSemver } from '../../config/semver.mjs';
import { collectClaudeMdImports, resolveAutoMemoryIndex } from './context-footprint.mjs';
import { auditApiKeyBillingPrecedence } from './api-key-precedence.mjs';
import { resolveClaudeConfigPaths } from '../../config/paths.mjs';
import {
  buildClaudeCliCommand,
  parseJsoncReadOnly,
  collectStrictJsonLints,
  auditMisplacedChromeKey,
  auditLocalSettingsSecrets,
  makeMissingJsoncStub,
  filterFilesWithinCwd,
  formatConfigStatus,
  estimateWeeklySavingsUsd
} from './jsonc.mjs';
import {
  RULES_THRESHOLDS,
  listMarkdownFilesInDir,
  auditVolatilePromptPrefix,
  auditSkillFrontmatterLimits,
  auditModelSwitchConfigRisks
} from './rules-hygiene.mjs';
import {
  evaluateMcpProxyAndMetaToolCoaching,
  scanMcpToolNameLengthViolations,
  scanMcpListChangedCapabilities,
  estimateSubagentMcpInstructionsTax
} from './mcp-audit.mjs';
import {
  scanClaudeTelemetrySummary,
  createEmptyClaudeTelemetryStub,
  auditRetiredModelsAndDeprecatedFlags,
  auditIdleCompactionConfig
} from './telemetry-scan.mjs';
import {
  auditConfiguredHooks,
  auditPromptCachingEnvAndTtl,
  auditClaudeConfigDirAncestorLeak,
  auditCodeIntelPluginBinaries
} from './hook-audit.mjs';

export function loadClaudeStartupInputs({
  homeDir,
  cwd,
  hostPlatform,
  days,
  claudeCodeVersion,
  nowMs,
  maxTelemetryFiles,
  maxTelemetryBytes,
  isRepoOnly,
  env = {}
}) {
  const paths = resolveClaudeConfigPaths({ homeDir, cwd, platform: hostPlatform });
  const telemetry = isRepoOnly
    ? createEmptyClaudeTelemetryStub()
    : scanClaudeTelemetrySummary({
        projectsDir: paths.projectsDir,
        days,
        nowMs,
        maxFiles: maxTelemetryFiles,
        maxTotalBytes: maxTelemetryBytes
      });

  const detectedClaudeVersion = claudeCodeVersion || telemetry.claudeCodeVersion || null;
  const observedEntrypoint =
    telemetry.entrypoints.length === 1 && telemetry.entrypoints[0] === 'sdk-ts'
      ? 'sdk-ts'
      : telemetry.entrypoints[0] || 'cli';

  const claudeJson = isRepoOnly ? makeMissingJsoncStub(paths.claudeJson) : parseJsoncReadOnly(paths.claudeJson);
  const userSettings = isRepoOnly ? makeMissingJsoncStub(paths.userSettings) : parseJsoncReadOnly(paths.userSettings);
  const projectSettings = parseJsoncReadOnly(paths.projectSettings);
  const projectLocalSettings = parseJsoncReadOnly(paths.projectLocalSettings);
  const projectMcp = parseJsoncReadOnly(paths.projectMcpJson);

  const settingsLayers = isRepoOnly
    ? [
        { doc: projectSettings, label: '.claude/settings.json' },
        { doc: projectLocalSettings, label: '.claude/settings.local.json' }
      ]
    : [
        { doc: userSettings, label: '~/.claude/settings.json' },
        { doc: projectSettings, label: '.claude/settings.json' },
        { doc: projectLocalSettings, label: '.claude/settings.local.json' }
      ];
  const layers = settingsLayers.map((l) => l.doc.parsed).filter(Boolean);
  const rawRuleCandidates = isRepoOnly
    ? [...paths.rulesFiles, ...listMarkdownFilesInDir(paths.projectRulesDir)]
    : [
        ...paths.rulesFiles,
        ...listMarkdownFilesInDir(paths.projectRulesDir),
        ...listMarkdownFilesInDir(paths.userRulesDir)
      ];
  const scopedRulesFiles = isRepoOnly ? filterFilesWithinCwd(rawRuleCandidates, paths.cwd) : rawRuleCandidates;
  // Turn-0 context that loads with the rules files: `@path` imports and the auto-memory index.
  const rulesContextExtras = {
    imports: collectClaudeMdImports(scopedRulesFiles, { homeDir: paths.homeDir, cwd: paths.cwd, repoOnly: isRepoOnly }),
    autoMemory: resolveAutoMemoryIndex({
      homeDir: paths.homeDir,
      cwd: paths.cwd,
      settingsLayers,
      env,
      repoOnly: isRepoOnly
    })
  };

  const strictJsonSyntax = collectStrictJsonLints(
    isRepoOnly
      ? [{ res: projectSettings }, { res: projectLocalSettings }, { res: projectMcp }]
      : [
          { res: claudeJson },
          { res: userSettings },
          { res: projectSettings },
          { res: projectLocalSettings },
          { res: projectMcp }
        ]
  );

  return {
    paths,
    telemetry,
    detectedClaudeVersion,
    observedEntrypoint,
    claudeJson,
    userSettings,
    projectSettings,
    projectLocalSettings,
    projectMcp,
    settingsLayers,
    layers,
    scopedRulesFiles,
    rulesContextExtras,
    strictJsonSyntax
  };
}

function buildArtifactToolCheck({ layers, telemetry, observedEntrypoint, env, artifactDisallowedCmd, tokens }) {
  let enableArtifactValue = null;
  let deprecatedDisableArtifactPresent = false;
  for (const layer of layers) {
    if (layer.enableArtifact !== undefined) enableArtifactValue = layer.enableArtifact;
    if (layer.disableArtifact === true) deprecatedDisableArtifactPresent = true;
  }
  const sdkTsDropsArtifact = observedEntrypoint === 'sdk-ts' && String(env?.CLAUDE_CODE_ARTIFACT || '').trim() !== '1';
  const hasObservedTelemetry = telemetry.sessionsScanned > 0;
  let artifactStatus = 'pass';
  let artifactReclaimable = 0;
  if (deprecatedDisableArtifactPresent) {
    artifactStatus = 'warn';
    artifactReclaimable = enableArtifactValue === false ? 0 : tokens;
  } else if (
    hasObservedTelemetry &&
    !sdkTsDropsArtifact &&
    enableArtifactValue !== false &&
    telemetry.artifactCalls7d === 0
  ) {
    artifactStatus = 'warn';
    artifactReclaimable = tokens;
  }

  let fixes = null;
  if (artifactStatus === 'warn') {
    fixes = {
      ...(deprecatedDisableArtifactPresent
        ? {
            migrateDeprecated:
              'Replace deprecated "disableArtifact": true with "enableArtifact": false in ~/.claude/settings.json.'
          }
        : {}),
      occasionalArtifacts: `Leave "enableArtifact" unset and run terminal coding with: ${artifactDisallowedCmd}`
    };
  }

  return {
    status: artifactStatus,
    enableArtifactValue,
    deprecatedDisableArtifactPresent,
    entrypoint: observedEntrypoint,
    artifactCalls7d: telemetry.artifactCalls7d,
    oneWayLockWarning:
      'Setting enableArtifact: false in settings.json is a one-way global lock and cannot be re-enabled per session with --settings.',
    reclaimableTokensPerTurn: artifactReclaimable,
    isEstimated: true,
    fixes
  };
}

export function evaluateClaudeTurn0CoreChecks({
  claudeJson,
  layers,
  settingsLayers,
  telemetry,
  observedEntrypoint,
  env,
  hostPlatform,
  calibrationManifest,
  repoMentionsAnthropicSdk
}) {
  const chromeOnDemandCmd = buildClaudeCliCommand(['--chrome'], { platform: hostPlatform });
  const artifactDisallowedCmd = buildClaudeCliCommand(['--disallowedTools', 'Artifact'], { platform: hostPlatform });

  const chromeVal = claudeJson.parsed?.claudeInChromeDefaultEnabled === true;
  const chromeWarn = chromeVal && telemetry.browserToolCalls7d === 0;
  const misplacedChromeKey = auditMisplacedChromeKey(settingsLayers);
  const chromeDefaultEnabled = {
    status: chromeWarn ? 'warn' : 'pass',
    keyLocation: '~/.claude.json',
    value: Boolean(claudeJson.parsed?.claudeInChromeDefaultEnabled),
    browserToolCalls7d: telemetry.browserToolCalls7d,
    misplacedInSettingsFiles: misplacedChromeKey.misplacedFiles,
    reclaimableTokensPerTurn: chromeWarn ? calibrationManifest.claudeCodeTurn0.chromeTools.tokens : 0,
    isEstimated: true,
    fix: chromeWarn
      ? `Set "claudeInChromeDefaultEnabled": false in ~/.claude.json and launch browser sessions on demand with: ${chromeOnDemandCmd}`
      : null
  };

  const artifactTool = buildArtifactToolCheck({
    layers,
    telemetry,
    observedEntrypoint,
    env,
    artifactDisallowedCmd,
    tokens: calibrationManifest.claudeCodeTurn0.artifactTool.tokens
  });

  let disableBundledSkills = false;
  let workflowsDisabled = false;
  for (const layer of layers) {
    if (layer.disableBundledSkills === true) disableBundledSkills = true;
    if (layer.disableWorkflows === true || layer.enableWorkflows === false) workflowsDisabled = true;
  }
  const bundledSkillsAndWorkflows = {
    status: 'pass',
    disableBundledSkills,
    workflowsDisabled,
    repoMentionsAnthropicSdk,
    priority: repoMentionsAnthropicSdk ? 'high' : 'normal',
    reclaimableTokensPerTurn: 0,
    isEstimated: true,
    unverifiedGlobalKeysRemoved: true,
    fix: null
  };

  return { chromeDefaultEnabled, misplacedChromeKey, artifactTool, bundledSkillsAndWorkflows };
}

function layerHasTsLspPlugin(layer) {
  const enabledMap = layer?.enabledPlugins && typeof layer.enabledPlugins === 'object' ? layer.enabledPlugins : null;
  if (
    enabledMap &&
    Object.entries(enabledMap).some(([name, val]) => Boolean(val) && /typescript-lsp/i.test(String(name)))
  ) {
    return true;
  }
  if (!Array.isArray(layer?.plugins)) return false;
  return layer.plugins.some((entry) => {
    if (typeof entry === 'string') return /typescript-lsp/i.test(entry);
    if (entry && typeof entry === 'object') {
      return entry.enabled !== false && /typescript-lsp/i.test(String(entry.name || entry.id || entry.plugin || ''));
    }
    return false;
  });
}

function layerHasTsEditHook(layer) {
  const hooksObj = layer?.hooks && typeof layer.hooks === 'object' ? layer.hooks : null;
  if (!hooksObj) return false;
  for (const ev of ['PreToolUse', 'PostToolUse']) {
    const groups = Array.isArray(hooksObj[ev]) ? hooksObj[ev] : [];
    for (const group of groups) {
      if (!/Edit|Write/i.test(String(group?.matcher || ''))) continue;
      const inner = Array.isArray(group?.hooks) ? group.hooks : [];
      if (inner.some((h) => /typescript-lsp|\btsc\b/i.test(String(h?.command || '')))) {
        return true;
      }
    }
  }
  return false;
}

function appendClaudeMcpAndRuleLints(lints, ctx) {
  const {
    rulesBucket,
    mcpStartupTax,
    mcpToolViolations,
    mcpListChanged,
    subagentMcpInstructionsTax,
    customAgents,
    paths
  } = ctx;

  for (const conflict of rulesBucket.contradictions || []) {
    lints.push({
      ruleId: 'BO-CFG-12',
      severity: 'warn',
      harness: 'claude-code',
      file: conflict.file || 'CLAUDE.md',
      message: `Rule contradiction (BO-CFG-12): conflicting directives on L${conflict.linePos} ("${conflict.textPos}") vs L${conflict.lineNeg} ("${conflict.textNeg}").`,
      remediation: 'Resolve or delete conflicting Always/NEVER directives in rules markdown files.'
    });
  }
  if (mcpStartupTax.gateReasons.includes('ssh_forced_disable_experimental_betas')) {
    lints.push({
      ruleId: 'BO-CFG-03',
      severity: 'warn',
      harness: 'claude-code',
      file: 'env',
      message:
        'SSH ToolSearch Override (#112307): Desktop/SSH sessions force CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1, disabling ToolSearch deferral (~15k-70k eager leak). Disable unused MCP servers before starting SSH sessions.',
      remediation: 'Disable unused MCP servers before starting SSH sessions.'
    });
  }
  if (
    mcpStartupTax.gateReasons.includes('custom_gateway_toolsearch_fallback') ||
    mcpStartupTax.gateReasons.includes('custom_gateway_claude_code_lt_2.1.304')
  ) {
    lints.push({
      ruleId: 'BO-CFG-04',
      severity: 'warn',
      harness: 'claude-code',
      file: 'env',
      message:
        'Gateway ToolSearch Fallback (#95087): Custom ANTHROPIC_BASE_URL gateways rejecting beta headers trigger v2.1.305+ silent retry without ToolSearch, dumping full MCP schemas on every turn. Audit /context to confirm deferral.',
      remediation: 'Audit /context to confirm deferral or verify gateway beta header support.'
    });
  }
  for (const v of mcpToolViolations.violations) {
    lints.push({
      ruleId: 'BO-MCP-05',
      severity: 'warn',
      harness: 'claude-code',
      file: v.source,
      message: `ToolSearch 64-Char Session Brick Risk (#97616): Tool ${v.fullName} (${v.length} chars > 64) causes permanent API 400 errors on ToolSearch load. Shorten the MCP server alias in config.`,
      remediation: `Shorten MCP server alias "${v.serverName}" so mcp__<server>__<tool> <= 64 chars.`
    });
  }
  if (mcpListChanged.status === 'warn') {
    for (const fsrv of mcpListChanged.flaggedServers) {
      lints.push({
        ruleId: 'BO-MCP-06',
        severity: 'warn',
        harness: 'claude-code',
        file: fsrv.source,
        message: `Dynamic MCP Cache Bust Risk (#2812): Server "${fsrv.serverName}" advertises ${fsrv.reason}, which mutates the tool prefix and invalidates KV prompt caches mid-session.`,
        remediation: `Pin tools statically or disconnect "${fsrv.serverName}" between sessions when not needed.`
      });
    }
  }
  if (subagentMcpInstructionsTax.triggered) {
    const allowNote =
      customAgents.narrowToolsAgents > 0
        ? ` (${customAgents.narrowToolsAgents} custom agent(s) use narrow tools: allowlists that do not filter MCP instructions)`
        : '';
    lints.push({
      ruleId: 'BO-MCP-09',
      severity: 'warn',
      harness: 'claude-code',
      file: paths.projectMcpJson.replace(/\\/g, '/'),
      message: `Subagent mcp_instructions_delta Multiplication (#104791): ${subagentMcpInstructionsTax.connectedServerCount} connected MCP servers x ${subagentMcpInstructionsTax.subagentCount} subagents inject ~${subagentMcpInstructionsTax.perSubagentTokensEst.toLocaleString('en-US')} tok/subagent (~${subagentMcpInstructionsTax.totalTaxTokens.toLocaleString('en-US')} tok total)${allowNote}.`,
      remediation: 'Disconnect unused MCP servers between sessions before spawning subagents.'
    });
  }
}

function appendClaudeVersionAndConfigLints(lints, ctx) {
  const { paths, detectedClaudeVersion, isRepoOnly, userSettings, layers, rulesBucket, customAgents, thresholds } = ctx;
  const worktreesDirPath = path.join(paths.cwd, '.claude', 'worktrees');
  let emittedWorktreeUpgradeWarn = false;
  if (
    detectedClaudeVersion &&
    compareSemver(String(detectedClaudeVersion), thresholds.worktreeDedupMinVersion) < 0 &&
    fs.existsSync(worktreesDirPath)
  ) {
    emittedWorktreeUpgradeWarn = true;
    const alsoNeeds331 = compareSemver(String(detectedClaudeVersion), thresholds.cacheResumeMinVersion) < 0;
    lints.push({
      ruleId: 'BO-CFG-13',
      severity: 'warn',
      harness: 'claude-code',
      file: worktreesDirPath.replace(/\\/g, '/'),
      message: `Worktree Duplicate CLAUDE.md/Rules Injection (< v${thresholds.worktreeDedupMinVersion}): Claude Code v${detectedClaudeVersion} with ".claude/worktrees" re-injects CLAUDE.md and rules files on worktree transition.`,
      remediation: alsoNeeds331
        ? `Upgrade Claude Code to >= ${thresholds.worktreeDedupMinVersion} (fixes duplicate worktree context injection plus v2.1.330/v${thresholds.cacheResumeMinVersion} Code Mode --resume cache drops, post-compaction freezes, and 30-minute MCP hangs).`
        : `Upgrade Claude Code to >= ${thresholds.worktreeDedupMinVersion}, which fixes duplicate worktree context injection.`
    });
  }

  if (
    !emittedWorktreeUpgradeWarn &&
    detectedClaudeVersion &&
    compareSemver(String(detectedClaudeVersion), thresholds.cacheResumeMinVersion) < 0
  ) {
    lints.push({
      ruleId: 'BO-CFG-17',
      severity: 'info',
      harness: 'claude-code',
      file: paths.userSettings.replace(/\\/g, '/'),
      message: `Claude Code Upgrade Available (< v${thresholds.cacheResumeMinVersion}): Claude Code v${detectedClaudeVersion} precedes v2.1.330/v${thresholds.cacheResumeMinVersion} fixes for Code Mode --resume cache drops, post-compaction freezes, and 30-minute malformed MCP hangs.`,
      remediation: `Upgrade Claude Code to >= ${thresholds.worktreeDedupMinVersion} for resume cache fixes, compaction stability, and PreSkillShellCommand hook support.`
    });
  }

  const hasExplicitCleanupPeriod = layers.some(
    (layer) => typeof layer?.cleanupPeriodDays === 'number' && Number.isFinite(layer.cleanupPeriodDays)
  );
  if (!isRepoOnly && userSettings.exists && !hasExplicitCleanupPeriod) {
    lints.push({
      ruleId: 'BO-CFG-14',
      severity: 'info',
      harness: 'claude-code',
      file: paths.userSettings.replace(/\\/g, '/'),
      message:
        'Transcript Retention Window Unset (BO-CFG-14): cleanupPeriodDays is unset, so Claude Code defaults to deleting JSONL transcripts after 30 days.',
      remediation:
        'Set "cleanupPeriodDays" explicitly in ~/.claude/settings.json if you want longer burnoff audit history.'
    });
  }

  if (layers.some(layerHasTsLspPlugin) && layers.some(layerHasTsEditHook)) {
    lints.push({
      ruleId: 'BO-CFG-15',
      severity: 'info',
      harness: 'claude-code',
      file: paths.projectSettings.replace(/\\/g, '/'),
      message:
        'TypeScript LSP + Edit Hook Overlap (BO-CFG-15): both a typescript-lsp plugin and an Edit/Write tsc/LSP hook are configured. Validate on your repo, as Evil Martians (n=13 benchmark) observed a pass-rate drop when stacking plugin + edit hook.',
      remediation:
        'Benchmark task accuracy and token spend with the plugin alone vs edit hook alone in this repository.'
    });
  }

  lints.push(...auditSkillFrontmatterLimits({ cwd: paths.cwd, harness: 'claude-code' }));

  const candidates = customAgents?.omitClaudeMdCandidates;
  if (
    detectedClaudeVersion &&
    compareSemver(String(detectedClaudeVersion), thresholds.omitClaudeMdMinVersion) >= 0 &&
    Number(rulesBucket?.totalTokensEst || 0) >= thresholds.omitClaudeMdMinRootTokens &&
    Array.isArray(candidates) &&
    candidates.length > 0
  ) {
    const names = candidates.map((a) => a.name).join(', ');
    lints.push({
      ruleId: 'BO-CFG-18',
      severity: 'info',
      harness: 'claude-code',
      file: candidates[0].path,
      message: `Subagent omitClaudeMd Opportunity (BO-CFG-18): Lookup/search/log-reading agent(s) [${names}] inherit root CLAUDE.md (~${Number(rulesBucket.totalTokensEst).toLocaleString('en-US')} tokens) on spawn.`,
      remediation: `On Claude Code >= v${thresholds.omitClaudeMdMinVersion}, add "omitClaudeMd: true" in .claude/agents/*.md frontmatter for narrow search/lookup/log subagents whose delegation prompt is self-contained (managed policies still load; built-in Explore/Plan already skip CLAUDE.md; ignored when run via --agent).`
    });
  }
}

export function collectClaudeStartupLints(ctx) {
  const {
    strictJsonSyntax,
    misplacedChromeKey,
    localSettingsSecrets,
    idleCompactionRoi,
    volatilePrefix,
    deprecatedModelsAndFlags,
    mcpProxyAndMetaTool,
    hookInjectionAudit,
    promptCachingEnv,
    configDirLeak,
    codeIntelPlugins,
    modelSwitchConfig
  } = ctx;

  const lints = [
    ...strictJsonSyntax.lints,
    ...misplacedChromeKey.lints,
    ...localSettingsSecrets.lints,
    ...idleCompactionRoi.lints,
    ...volatilePrefix.lints
  ];
  appendClaudeMcpAndRuleLints(lints, ctx);
  lints.push(
    ...deprecatedModelsAndFlags.lints,
    ...mcpProxyAndMetaTool.lints,
    ...hookInjectionAudit.lints,
    ...promptCachingEnv.lints,
    ...configDirLeak.lints,
    ...(ctx.apiKeyPrecedence?.lints || []),
    ...codeIntelPlugins.lints,
    ...modelSwitchConfig.lints,
    ...(ctx.safetyPosture?.lints || [])
  );
  appendClaudeVersionAndConfigLints(lints, ctx);
  return lints;
}

export function summarizeClaudeStartupIssues({
  chromeDefaultEnabled,
  artifactTool,
  bundledSkillsAndWorkflows,
  mcpStartupTax,
  rulesBucket,
  lints
}) {
  let issueCount = 0;
  let estimatedTurn0ReclaimableTokens = 0;
  for (const chk of [chromeDefaultEnabled, artifactTool, bundledSkillsAndWorkflows]) {
    if (chk.status === 'warn') {
      issueCount += 1;
      estimatedTurn0ReclaimableTokens += Number(chk.reclaimableTokensPerTurn || 0);
    }
  }
  const disableArtifactAlreadyCounted =
    artifactTool.status === 'warn' && artifactTool.deprecatedDisableArtifactPresent === true;
  let mcpTaxCounted = false;
  if (mcpStartupTax.eagerGateActive && mcpStartupTax.startupTaxTokensPerTurn > 0) {
    issueCount += 1;
    estimatedTurn0ReclaimableTokens += mcpStartupTax.startupTaxTokensPerTurn;
    mcpTaxCounted = true;
  }
  if (rulesBucket.status === 'warn' || rulesBucket.status === 'caution') {
    issueCount += 1;
    estimatedTurn0ReclaimableTokens += Math.max(
      0,
      Number(rulesBucket.totalTokensEst || 0) - RULES_THRESHOLDS.tokenWarning
    );
  }
  for (const l of lints) {
    if (l.severity === 'info') continue;
    if ((l.ruleId === 'BO-CFG-03' || l.ruleId === 'BO-CFG-04') && mcpTaxCounted) continue;
    if (l.ruleId === 'BO-CFG-09' && disableArtifactAlreadyCounted && l.message.includes('"disableArtifact"')) continue;
    issueCount += 1;
  }
  return { issueCount, estimatedTurn0ReclaimableTokens };
}

function evaluateClaudeMcpAndAgentChecks({
  projectLocalSettings,
  paths,
  settingsLayers,
  telemetry,
  env,
  nowMs,
  isRepoOnly,
  manifestDirs,
  detectedClaudeVersion,
  mcpStartupTax,
  customAgents,
  introspectedMcp = null
}) {
  const localSettingsSecrets = auditLocalSettingsSecrets(projectLocalSettings, paths.cwd);
  const mergedObservedToolNames = [
    ...(Array.isArray(telemetry.observedMcpToolNames) ? telemetry.observedMcpToolNames : []),
    ...(Array.isArray(introspectedMcp?.observedToolNames) ? introspectedMcp.observedToolNames : [])
  ];
  const mergedListChanged = [
    ...(telemetry.runtimeListChangedServers || []),
    ...(Array.isArray(introspectedMcp?.listChangedServers) ? introspectedMcp.listChangedServers : [])
  ];
  const mcpToolViolations = scanMcpToolNameLengthViolations({
    homeDir: paths.homeDir,
    workspacePath: paths.cwd,
    observedToolNames: mergedObservedToolNames,
    manifestDirs,
    repoOnly: isRepoOnly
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
    runtimeListChangedServers: mergedListChanged,
    maxObservedCachedPrefixTokens: telemetry.maxCachedPrefixTokens,
    repoOnly: isRepoOnly
  });
  const subagentCount =
    telemetry.subagentSpawns7d || (telemetry.sidechainTurns7d > 0 ? 1 : 0) || customAgents.totalAgents;
  const subagentMcpInstructionsTax = estimateSubagentMcpInstructionsTax({
    connectedServerNames: mcpStartupTax.configuredServerNames,
    subagentCount,
    observedMcpInstructionsDeltaChars: telemetry.observedMcpInstructionsDeltaChars
  });
  const deprecatedModelsAndFlags = auditRetiredModelsAndDeprecatedFlags({
    cwd: paths.cwd,
    homeDir: paths.homeDir,
    env,
    settingsLayers,
    nowMs,
    harness: 'claude-code',
    isCustomGateway: mcpStartupTax.isCustomGateway,
    repoOnly: isRepoOnly
  });
  const idleCompactionRoi = auditIdleCompactionConfig({
    settingsLayers,
    env,
    claudeCodeVersion: detectedClaudeVersion,
    observedModels: telemetry.observedModels || [],
    maxObservedPrefixTokens: telemetry.maxCachedPrefixTokens
  });
  return {
    localSettingsSecrets,
    mcpToolViolations,
    mcpToolNameLength,
    mcpListChanged,
    subagentMcpInstructionsTax,
    deprecatedModelsAndFlags,
    idleCompactionRoi
  };
}

function evaluateClaudeHooksAndModelChecks({
  paths,
  scopedRulesFiles,
  settingsLayers,
  telemetry,
  env,
  isRepoOnly,
  hostPlatform,
  mcpStartupTax,
  detectedClaudeVersion = null
}) {
  const volatilePrefix = auditVolatilePromptPrefix({
    ruleFilePaths: scopedRulesFiles,
    settingsLayers,
    harness: 'claude-code'
  });
  const hookInjectionAudit = auditConfiguredHooks({
    settingsLayers,
    cwd: paths.cwd,
    homeDir: paths.homeDir,
    repoOnly: isRepoOnly
  });
  const promptCachingEnv = auditPromptCachingEnvAndTtl({ settingsLayers, env, telemetry, repoOnly: isRepoOnly });
  const configDirLeak = auditClaudeConfigDirAncestorLeak({
    settingsLayers,
    env,
    cwd: paths.cwd,
    homeDir: paths.homeDir,
    repoOnly: isRepoOnly,
    claudeCodeVersion: detectedClaudeVersion
  });
  const apiKeyPrecedence = auditApiKeyBillingPrecedence({
    settingsLayers,
    env,
    homeDir: paths.homeDir,
    platform: hostPlatform,
    repoOnly: isRepoOnly
  });
  const codeIntelPlugins = auditCodeIntelPluginBinaries({
    settingsLayers,
    homeDir: paths.homeDir,
    env,
    platform: hostPlatform,
    repoOnly: isRepoOnly
  });
  const modelSwitchConfig = auditModelSwitchConfigRisks({
    settingsLayers,
    cwd: paths.cwd,
    homeDir: paths.homeDir,
    env,
    repoOnly: isRepoOnly,
    harness: 'claude-code'
  });
  const mcpProxyAndMetaTool = evaluateMcpProxyAndMetaToolCoaching({
    harness: 'claude-code',
    eagerGateActive: mcpStartupTax.eagerGateActive,
    baseUrl: mcpStartupTax.baseUrl,
    isLocalhostProxy: mcpStartupTax.isLocalhostProxy,
    gatewayVerified: mcpStartupTax.gatewayVerified,
    toolSearchDisabled: mcpStartupTax.toolSearchDisabled,
    disableExperimentalBetas: mcpStartupTax.disableExperimentalBetas,
    isSshSession: mcpStartupTax.isSshSession,
    configuredServerCount: mcpStartupTax.configuredServerCount,
    configuredServerNames: mcpStartupTax.configuredServerNames,
    startupTaxTokensPerTurn: mcpStartupTax.startupTaxTokensPerTurn,
    file: 'env'
  });
  const safetyPosture = { status: 'pass', lints: [] };
  return {
    volatilePrefix,
    hookInjectionAudit,
    promptCachingEnv,
    configDirLeak,
    apiKeyPrecedence,
    codeIntelPlugins,
    modelSwitchConfig,
    mcpProxyAndMetaTool,
    safetyPosture
  };
}

export function evaluateSecondaryClaudeLintModules(opts) {
  return {
    ...evaluateClaudeMcpAndAgentChecks(opts),
    ...evaluateClaudeHooksAndModelChecks(opts)
  };
}

export function buildClaudeStartupAuditResult({
  hostPlatform,
  detectedClaudeVersion,
  observedEntrypoint,
  telemetry,
  claudeJson,
  userSettings,
  projectSettings,
  projectLocalSettings,
  projectMcp,
  chromeDefaultEnabled,
  artifactTool,
  bundledSkillsAndWorkflows,
  mcpStartupTax,
  strictJsonSyntax,
  misplacedChromeKey,
  customAgents,
  secondary,
  rulesBucket,
  lints,
  nowMs,
  sdkCliMultiplier
}) {
  const sdkCliDetected = telemetry.entrypoints.includes('sdk-cli');
  const sdkCliSessionsCount = telemetry.sdkCliSessions7d || (sdkCliDetected ? 1 : 0);
  const sdkCliQuotaHeuristic = {
    detected: sdkCliDetected,
    sessions7d: telemetry.sdkCliSessions7d || 0,
    multiplier: sdkCliMultiplier,
    isHeuristic: true,
    status: sdkCliDetected ? 'info' : 'pass',
    message: sdkCliDetected
      ? `Headless claude -p (sdk-cli) observed in ${sdkCliSessionsCount} session(s): observational telemetry indicates ~1.8x 5h quota burn per token vs interactive CLI (#97074; heuristic estimate, not a guaranteed constant).`
      : null
  };
  const { issueCount, estimatedTurn0ReclaimableTokens } = summarizeClaudeStartupIssues({
    chromeDefaultEnabled,
    artifactTool,
    bundledSkillsAndWorkflows,
    mcpStartupTax,
    rulesBucket,
    lints
  });
  return {
    ok: true,
    schemaVersion: '1.0.0',
    platform: hostPlatform,
    harnessesAudited: ['claude-code'],
    calibration: {
      claudeCodeVersion: detectedClaudeVersion,
      entrypointObserved: observedEntrypoint,
      valuesAreEstimated: true,
      telemetrySessionsScanned: telemetry.sessionsScanned,
      telemetryBytesScanned: telemetry.bytesScanned,
      telemetryScanTruncated: telemetry.scanTruncated
    },
    claudeCode: {
      configFiles: {
        claudeJson: formatConfigStatus(claudeJson),
        userSettings: formatConfigStatus(userSettings),
        projectSettings: formatConfigStatus(projectSettings),
        projectLocalSettings: formatConfigStatus(projectLocalSettings),
        projectMcp: formatConfigStatus(projectMcp)
      },
      checks: {
        chromeDefaultEnabled,
        artifactTool,
        bundledSkillsAndWorkflows,
        mcpStartupTax,
        strictJsonSyntax,
        misplacedChromeKey,
        customAgents,
        sdkCliQuotaHeuristic,
        mcpToolNameLength: secondary.mcpToolNameLength,
        mcpListChanged: secondary.mcpListChanged,
        subagentMcpInstructionsTax: secondary.subagentMcpInstructionsTax,
        localSettingsSecrets: secondary.localSettingsSecrets,
        deprecatedModelsAndFlags: secondary.deprecatedModelsAndFlags,
        idleCompactionRoi: secondary.idleCompactionRoi,
        volatilePrefix: secondary.volatilePrefix,
        hookInjectionAudit: secondary.hookInjectionAudit,
        promptCachingEnv: secondary.promptCachingEnv,
        configDirLeak: secondary.configDirLeak,
        codeIntelPlugins: secondary.codeIntelPlugins,
        modelSwitchConfig: secondary.modelSwitchConfig,
        mcpProxyAndMetaTool: secondary.mcpProxyAndMetaTool,
        safetyPosture: secondary.safetyPosture
      }
    },
    rulesAudit: {
      thresholds: RULES_THRESHOLDS,
      byHarness: { claudeCode: rulesBucket }
    },
    lints,
    summary: {
      issueCount,
      estimatedTurn0ReclaimableTokens,
      estimatedWeeklySavingsUsd: estimateWeeklySavingsUsd(estimatedTurn0ReclaimableTokens, nowMs)
    }
  };
}
