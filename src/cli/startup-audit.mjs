/**
 * @file src/cli/startup-audit.mjs
 * Standalone Claude Code & Google Antigravity Turn-0 startup config, rules, and MCP auditor
 * (`burnoff audit --startup`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { compareSemver } from '../config/semver.mjs';
import { SUBSCRIPTION_QUOTA_CONSTANTS } from '../config/pricing.mjs';
import {
  getHomeDir,
  canonicalizePath,
  resolveClaudeConfigPaths,
  resolveAntigravityConfigPaths
} from '../config/paths.mjs';
import {
  VERIFIED_CLAUDE_FLAGS,
  FORBIDDEN_WORKAROUND_FLAGS,
  formatJsonCliArg,
  validateClaudeCliCommand,
  buildClaudeCliCommand,
  inspectJsoncSyntax,
  parseJsoncString,
  parseJsoncReadOnly,
  estimateWeeklySavingsUsd,
  formatConfigStatus,
  collectStrictJsonLints,
  auditMisplacedChromeKey,
  auditLocalSettingsSecrets,
  makeMissingJsoncStub,
  filterFilesWithinCwd
} from './startup-audit/jsonc.mjs';
import {
  RULES_THRESHOLDS,
  SKILL_DESCRIPTION_MAX_CHARS,
  countDiscreteRules,
  detectRuleContradictions,
  auditRulesFiles,
  scanVolatilePromptPatterns,
  auditVolatilePromptPrefix,
  parseSkillFrontmatter,
  auditSkillFrontmatterLimits,
  auditAntigravitySkillDirs,
  auditModelSwitchConfigRisks,
  listMarkdownFilesInDir,
  auditAntigravityRulesFiles
} from './startup-audit/rules-hygiene.mjs';
import {
  LIST_CHANGED_PREFIX_THRESHOLD,
  SUBAGENT_MCP_MIN_SERVERS,
  DEFAULT_MCP_INSTRUCTIONS_TOKENS_PER_SERVER,
  COARSE_META_TOOL_MIN_SERVERS,
  COARSE_META_TOOL_MIN_TOKENS,
  evaluateClaudeEagerMcpGate,
  isLocalhostBaseUrl,
  evaluateMcpProxyAndMetaToolCoaching,
  scanMcpToolNameLengthViolations,
  scanMcpListChangedCapabilities,
  estimateSubagentMcpInstructionsTax,
  collectAntigravityCommandSources
} from './startup-audit/mcp-audit.mjs';
import {
  DEFAULT_TELEMETRY_MAX_FILES,
  DEFAULT_TELEMETRY_MAX_BYTES,
  IDLE_COMPACTION_MIN_VERSION,
  DEFAULT_IDLE_COMPACT_MIN_TOKENS,
  RETIRED_MODELS_SPEC,
  scanClaudeTelemetrySummary,
  scanClaudeCustomAgentSpecs,
  scanAntigravityCustomAgentSpecs,
  scanAntigravityTelemetrySummary,
  detectAnthropicSdkMarkers,
  auditRetiredModelsAndDeprecatedFlags,
  auditIdleCompactionConfig,
  createEmptyClaudeTelemetryStub
} from './startup-audit/telemetry-scan.mjs';
import {
  isBurnoffHookCommand,
  auditConfiguredHooks,
  auditPromptCachingEnvAndTtl,
  auditClaudeConfigDirAncestorLeak,
  KNOWN_LSP_PLUGIN_BINARIES,
  auditCodeIntelPluginBinaries
} from './startup-audit/hook-audit.mjs';
import {
  formatClaudeStartupAuditReport,
  formatAntigravityStartupAuditReport,
  formatStartupAuditReport,
  evaluateStartupAuditCi
} from './startup-audit/formatter.mjs';

export const CALIBRATION_MANIFEST = Object.freeze({
  claudeCodeTurn0: Object.freeze({
    artifactTool: Object.freeze({
      tokens: 8500,
      measuredOnVersion: '2.1.325',
      measuredDate: '2026-11-27',
      source: 'est.'
    }),
    bundledSkills: Object.freeze({
      tokens: 3500,
      measuredOnVersion: '2.1.325',
      measuredDate: '2026-11-27',
      source: 'est.'
    }),
    workflows: Object.freeze({
      tokens: 2500,
      measuredOnVersion: '2.1.325',
      measuredDate: '2026-11-27',
      source: 'est.'
    }),
    chromeTools: Object.freeze({
      tokens: 12000,
      measuredOnVersion: '2.1.325',
      measuredDate: '2026-11-27',
      source: 'est.'
    })
  })
});

export const CLAUDE_WORKTREE_DEDUP_MIN_VERSION = '2.1.332';
export const CLAUDE_CACHE_RESUME_MIN_VERSION = '2.1.331';
export const CLAUDE_OMIT_CLAUDE_MD_MIN_VERSION = '2.1.271';
export const OMIT_CLAUDE_MD_MIN_ROOT_TOKENS = 1500;
export const SDK_CLI_QUOTA_MULTIPLIER_HEURISTIC = 1.8;
export const ANTIGRAVITY_ACP_STDIO_MANIFEST_MAX_BYTES = 16384;

export {
  RULES_THRESHOLDS,
  LIST_CHANGED_PREFIX_THRESHOLD,
  SUBAGENT_MCP_MIN_SERVERS,
  DEFAULT_MCP_INSTRUCTIONS_TOKENS_PER_SERVER,
  IDLE_COMPACTION_MIN_VERSION,
  SKILL_DESCRIPTION_MAX_CHARS,
  DEFAULT_IDLE_COMPACT_MIN_TOKENS,
  COARSE_META_TOOL_MIN_SERVERS,
  COARSE_META_TOOL_MIN_TOKENS,
  VERIFIED_CLAUDE_FLAGS,
  FORBIDDEN_WORKAROUND_FLAGS,
  DEFAULT_TELEMETRY_MAX_FILES,
  DEFAULT_TELEMETRY_MAX_BYTES,
  RETIRED_MODELS_SPEC,
  formatJsonCliArg,
  validateClaudeCliCommand,
  inspectJsoncSyntax,
  parseJsoncString,
  parseJsoncReadOnly,
  countDiscreteRules,
  detectRuleContradictions,
  auditRulesFiles,
  scanClaudeCustomAgentSpecs,
  isLocalhostBaseUrl,
  evaluateMcpProxyAndMetaToolCoaching,
  scanMcpToolNameLengthViolations,
  scanMcpListChangedCapabilities,
  estimateSubagentMcpInstructionsTax,
  auditIdleCompactionConfig,
  scanVolatilePromptPatterns,
  auditVolatilePromptPrefix,
  parseSkillFrontmatter,
  auditSkillFrontmatterLimits,
  auditModelSwitchConfigRisks,
  isBurnoffHookCommand,
  auditConfiguredHooks,
  auditPromptCachingEnvAndTtl,
  auditClaudeConfigDirAncestorLeak,
  KNOWN_LSP_PLUGIN_BINARIES,
  auditCodeIntelPluginBinaries,
  formatClaudeStartupAuditReport,
  formatAntigravityStartupAuditReport,
  formatStartupAuditReport,
  evaluateStartupAuditCi
};

/**
 * Runs Turn-0 startup config, rules-count, and eager-only MCP audit for Claude Code.
 */
export function runClaudeStartupAudit({
  homeDir = getHomeDir(),
  cwd = process.cwd(),
  hostPlatform = process.platform,
  days = 7,
  env = process.env,
  claudeCodeVersion = null,
  nowMs = Date.now(),
  manifestDirs = [],
  maxTelemetryFiles = DEFAULT_TELEMETRY_MAX_FILES,
  maxTelemetryBytes = DEFAULT_TELEMETRY_MAX_BYTES,
  repoOnly = false,
  ci = false
} = {}) {
  const isRepoOnly = Boolean(repoOnly || ci);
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
  const layers = isRepoOnly
    ? [projectSettings.parsed, projectLocalSettings.parsed].filter(Boolean)
    : [userSettings.parsed, projectSettings.parsed, projectLocalSettings.parsed].filter(Boolean);
  const scopedRulesFiles = isRepoOnly ? filterFilesWithinCwd(paths.rulesFiles, paths.cwd) : paths.rulesFiles;

  const chromeOnDemandCmd = buildClaudeCliCommand(['--chrome'], { platform: hostPlatform });
  const artifactDisallowedCmd = buildClaudeCliCommand(['--disallowedTools', 'Artifact'], { platform: hostPlatform });

  // Check 1: Chrome default enabled strictly in ~/.claude.json
  const chromeVal = claudeJson.parsed?.claudeInChromeDefaultEnabled === true;
  const chromeWarn = chromeVal && telemetry.browserToolCalls7d === 0;
  const misplacedChromeKey = auditMisplacedChromeKey(settingsLayers);
  const chromeDefaultEnabled = {
    status: chromeWarn ? 'warn' : 'pass',
    keyLocation: '~/.claude.json',
    value: Boolean(claudeJson.parsed?.claudeInChromeDefaultEnabled),
    browserToolCalls7d: telemetry.browserToolCalls7d,
    misplacedInSettingsFiles: misplacedChromeKey.misplacedFiles,
    reclaimableTokensPerTurn: chromeWarn ? CALIBRATION_MANIFEST.claudeCodeTurn0.chromeTools.tokens : 0,
    isEstimated: true,
    fix: chromeWarn
      ? `Set "claudeInChromeDefaultEnabled": false in ~/.claude.json and launch browser sessions on demand with: ${chromeOnDemandCmd}`
      : null
  };

  // Check 2: Artifact built-in tool & one-way global lock
  // Only warn when explicitly configured with deprecated `disableArtifact: true` or backed by observed local telemetry.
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
    artifactReclaimable = enableArtifactValue === false ? 0 : CALIBRATION_MANIFEST.claudeCodeTurn0.artifactTool.tokens;
  } else if (
    hasObservedTelemetry &&
    !sdkTsDropsArtifact &&
    enableArtifactValue !== false &&
    telemetry.artifactCalls7d === 0
  ) {
    artifactStatus = 'warn';
    artifactReclaimable = CALIBRATION_MANIFEST.claudeCodeTurn0.artifactTool.tokens;
  }

  const artifactTool = {
    status: artifactStatus,
    enableArtifactValue,
    deprecatedDisableArtifactPresent,
    entrypoint: observedEntrypoint,
    artifactCalls7d: telemetry.artifactCalls7d,
    oneWayLockWarning:
      'Setting enableArtifact: false in settings.json is a one-way global lock and cannot be re-enabled per session with --settings.',
    reclaimableTokensPerTurn: artifactReclaimable,
    isEstimated: true,
    fixes:
      artifactStatus === 'warn'
        ? {
            ...(deprecatedDisableArtifactPresent
              ? {
                  migrateDeprecated:
                    'Replace deprecated "disableArtifact": true with "enableArtifact": false in ~/.claude/settings.json.'
                }
              : {}),
            occasionalArtifacts: `Leave "enableArtifact" unset and run terminal coding with: ${artifactDisallowedCmd}`
          }
        : null
  };

  // Check 3: Repo-local Turn-0 focus (suppress speculative global findings & unverified global keys)
  let disableBundledSkills = false;
  let workflowsDisabled = false;
  for (const layer of layers) {
    if (layer.disableBundledSkills === true) disableBundledSkills = true;
    if (layer.disableWorkflows === true || layer.enableWorkflows === false) workflowsDisabled = true;
  }
  const repoMentionsAnthropicSdk = detectAnthropicSdkMarkers(paths.cwd);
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

  // Check 4: Eager-only MCP gate
  const mcpStartupTax = evaluateClaudeEagerMcpGate({
    paths,
    env,
    claudeCodeVersion: detectedClaudeVersion,
    claudeJsonParsed: claudeJson.parsed,
    userSettingsParsed: userSettings.parsed,
    projSettingsParsed: projectSettings.parsed,
    projLocalSettingsParsed: projectLocalSettings.parsed,
    mcpToolCalls7d: telemetry.mcpToolCalls7d,
    schemaTokensByServer: telemetry.schemaTokensByServer
  });

  const rulesBucket = auditRulesFiles(scopedRulesFiles);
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
  const localSettingsSecrets = auditLocalSettingsSecrets(projectLocalSettings, paths.cwd);
  const mcpToolViolations = scanMcpToolNameLengthViolations({
    homeDir: paths.homeDir,
    workspacePath: paths.cwd,
    observedToolNames: telemetry.observedMcpToolNames || [],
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
    runtimeListChangedServers: telemetry.runtimeListChangedServers,
    maxObservedCachedPrefixTokens: telemetry.maxCachedPrefixTokens,
    repoOnly: isRepoOnly
  });
  const customAgents = scanClaudeCustomAgentSpecs({
    homeDir: paths.homeDir,
    cwd: paths.cwd,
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
  const promptCachingEnv = auditPromptCachingEnvAndTtl({
    settingsLayers,
    env,
    telemetry,
    repoOnly: isRepoOnly
  });
  const configDirLeak = auditClaudeConfigDirAncestorLeak({
    settingsLayers,
    env,
    cwd: paths.cwd,
    homeDir: paths.homeDir,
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
  const sdkCliDetected = telemetry.entrypoints.includes('sdk-cli');
  const sdkCliSessionsCount = telemetry.sdkCliSessions7d || (sdkCliDetected ? 1 : 0);
  const sdkCliQuotaHeuristic = {
    detected: sdkCliDetected,
    sessions7d: telemetry.sdkCliSessions7d || 0,
    multiplier: SDK_CLI_QUOTA_MULTIPLIER_HEURISTIC,
    isHeuristic: true,
    status: sdkCliDetected ? 'info' : 'pass',
    message: sdkCliDetected
      ? `Headless claude -p (sdk-cli) observed in ${sdkCliSessionsCount} session(s): observational telemetry indicates ~1.8x 5h quota burn per token vs interactive CLI (#97074; heuristic estimate, not a guaranteed constant).`
      : null
  };

  const lints = [
    ...strictJsonSyntax.lints,
    ...misplacedChromeKey.lints,
    ...localSettingsSecrets.lints,
    ...idleCompactionRoi.lints,
    ...volatilePrefix.lints
  ];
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
  lints.push(...deprecatedModelsAndFlags.lints);
  lints.push(...mcpProxyAndMetaTool.lints);
  lints.push(...hookInjectionAudit.lints);
  lints.push(...promptCachingEnv.lints);
  lints.push(...configDirLeak.lints);
  lints.push(...codeIntelPlugins.lints);
  lints.push(...modelSwitchConfig.lints);

  const worktreesDirPath = path.join(paths.cwd, '.claude', 'worktrees');
  let emittedWorktreeUpgradeWarn = false;
  if (
    detectedClaudeVersion &&
    compareSemver(String(detectedClaudeVersion), CLAUDE_WORKTREE_DEDUP_MIN_VERSION) < 0 &&
    fs.existsSync(worktreesDirPath)
  ) {
    emittedWorktreeUpgradeWarn = true;
    const alsoNeeds331 = compareSemver(String(detectedClaudeVersion), CLAUDE_CACHE_RESUME_MIN_VERSION) < 0;
    lints.push({
      ruleId: 'BO-CFG-13',
      severity: 'warn',
      harness: 'claude-code',
      file: worktreesDirPath.replace(/\\/g, '/'),
      message: `Worktree Duplicate CLAUDE.md/Rules Injection (< v${CLAUDE_WORKTREE_DEDUP_MIN_VERSION}): Claude Code v${detectedClaudeVersion} with ".claude/worktrees" re-injects CLAUDE.md and rules files on worktree transition.`,
      remediation: alsoNeeds331
        ? `Upgrade Claude Code to >= ${CLAUDE_WORKTREE_DEDUP_MIN_VERSION} (fixes duplicate worktree context injection plus v2.1.330/v${CLAUDE_CACHE_RESUME_MIN_VERSION} Code Mode --resume cache drops, post-compaction freezes, and 30-minute MCP hangs).`
        : `Upgrade Claude Code to >= ${CLAUDE_WORKTREE_DEDUP_MIN_VERSION}, which fixes duplicate worktree context injection.`
    });
  }

  if (
    !emittedWorktreeUpgradeWarn &&
    detectedClaudeVersion &&
    compareSemver(String(detectedClaudeVersion), CLAUDE_CACHE_RESUME_MIN_VERSION) < 0
  ) {
    lints.push({
      ruleId: 'BO-CFG-17',
      severity: 'info',
      harness: 'claude-code',
      file: paths.userSettings.replace(/\\/g, '/'),
      message: `Claude Code Upgrade Available (< v${CLAUDE_CACHE_RESUME_MIN_VERSION}): Claude Code v${detectedClaudeVersion} precedes v2.1.330/v${CLAUDE_CACHE_RESUME_MIN_VERSION} fixes for Code Mode --resume cache drops, post-compaction freezes, and 30-minute malformed MCP hangs.`,
      remediation: `Upgrade Claude Code to >= ${CLAUDE_WORKTREE_DEDUP_MIN_VERSION} for resume cache fixes, compaction stability, and PreSkillShellCommand hook support.`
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

  const hasTsLspPlugin = layers.some((layer) => {
    const enabledMap = layer?.enabledPlugins && typeof layer.enabledPlugins === 'object' ? layer.enabledPlugins : null;
    if (
      enabledMap &&
      Object.entries(enabledMap).some(([name, val]) => Boolean(val) && /typescript-lsp/i.test(String(name)))
    ) {
      return true;
    }
    if (Array.isArray(layer?.plugins)) {
      return layer.plugins.some((entry) => {
        if (typeof entry === 'string') return /typescript-lsp/i.test(entry);
        if (entry && typeof entry === 'object') {
          return (
            entry.enabled !== false && /typescript-lsp/i.test(String(entry.name || entry.id || entry.plugin || ''))
          );
        }
        return false;
      });
    }
    return false;
  });
  const hasTsEditHook = layers.some((layer) => {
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
  });
  if (hasTsLspPlugin && hasTsEditHook) {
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

  if (
    detectedClaudeVersion &&
    compareSemver(String(detectedClaudeVersion), CLAUDE_OMIT_CLAUDE_MD_MIN_VERSION) >= 0 &&
    Number(rulesBucket?.totalTokensEst || 0) >= OMIT_CLAUDE_MD_MIN_ROOT_TOKENS &&
    Array.isArray(customAgents?.omitClaudeMdCandidates) &&
    customAgents.omitClaudeMdCandidates.length > 0
  ) {
    const names = customAgents.omitClaudeMdCandidates.map((a) => a.name).join(', ');
    lints.push({
      ruleId: 'BO-CFG-18',
      severity: 'info',
      harness: 'claude-code',
      file: customAgents.omitClaudeMdCandidates[0].path,
      message: `Subagent omitClaudeMd Opportunity (BO-CFG-18): Lookup/search/log-reading agent(s) [${names}] inherit root CLAUDE.md (~${Number(rulesBucket.totalTokensEst).toLocaleString('en-US')} tokens) on spawn.`,
      remediation: `On Claude Code >= v${CLAUDE_OMIT_CLAUDE_MD_MIN_VERSION}, add "omitClaudeMd: true" in .claude/agents/*.md frontmatter for narrow search/lookup/log subagents whose delegation prompt is self-contained (managed policies still load; built-in Explore/Plan already skip CLAUDE.md; ignored when run via --agent).`
    });
  }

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
  }
  for (const l of lints) {
    if (l.severity === 'info') continue;
    if ((l.ruleId === 'BO-CFG-03' || l.ruleId === 'BO-CFG-04') && mcpTaxCounted) continue;
    if (l.ruleId === 'BO-CFG-09' && disableArtifactAlreadyCounted && l.message.includes('"disableArtifact"')) continue;
    issueCount += 1;
  }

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
        mcpToolNameLength,
        mcpListChanged,
        subagentMcpInstructionsTax,
        customAgents,
        localSettingsSecrets,
        deprecatedModelsAndFlags,
        idleCompactionRoi,
        volatilePrefix,
        hookInjectionAudit,
        promptCachingEnv,
        configDirLeak,
        codeIntelPlugins,
        modelSwitchConfig,
        mcpProxyAndMetaTool,
        sdkCliQuotaHeuristic
      }
    },
    rulesAudit: {
      thresholds: RULES_THRESHOLDS,
      byHarness: {
        claudeCode: rulesBucket
      }
    },
    lints,
    summary: {
      issueCount,
      estimatedTurn0ReclaimableTokens,
      estimatedWeeklySavingsUsd: estimateWeeklySavingsUsd(estimatedTurn0ReclaimableTokens, nowMs)
    }
  };
}

/**
 * Formats `runClaudeStartupAudit()` for terminal output with zero em dashes.
 */

/**
 * Runs Turn-0 startup config, rules-count, and MCP config audit for Google Antigravity.
 */
export function runAntigravityStartupAudit({
  homeDir = getHomeDir(),
  cwd = process.cwd(),
  hostPlatform = process.platform,
  nowMs = Date.now(),
  repoOnly = false,
  ci = false,
  env = process.env,
  manifestDirs = [],
  acpStdio = false,
  acpAgentCommand = null,
  antigravityVersion = null
} = {}) {
  const isRepoOnly = Boolean(repoOnly || ci);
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

  const configuredServers = [];
  const activeServersMap = {};
  let hasExplicitEagerServer = false;
  for (const src of [userMcp.parsed, projectMcp.parsed]) {
    const serversMap = src && typeof src === 'object' ? src.mcpServers || src.servers : null;
    if (serversMap && typeof serversMap === 'object' && !Array.isArray(serversMap)) {
      for (const [name, cfg] of Object.entries(serversMap)) {
        if (!cfg || typeof cfg !== 'object' || cfg.disabled === true || cfg.enabled === false) continue;
        configuredServers.push(name);
        activeServersMap[name] = cfg;
        if (cfg.eager === true || String(cfg.loading || '').toLowerCase() === 'eager') {
          hasExplicitEagerServer = true;
        }
      }
    }
  }
  const uniqueServers = [...new Set(configuredServers)];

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
  const mcpTaxTokens = eagerGateActive ? uniqueServers.length * DEFAULT_MCP_INSTRUCTIONS_TOKENS_PER_SERVER : 0;
  const mcpStatus = eagerGateActive && uniqueServers.length >= SUBAGENT_MCP_MIN_SERVERS ? 'warn' : 'pass';
  const mcpCheck = {
    status: mcpStatus,
    eagerGateActive,
    hasExplicitEagerServer,
    acpStdioDetected,
    configuredServerNames: uniqueServers,
    startupTaxTokensPerTurn: mcpTaxTokens,
    isEstimated: true,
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

  const agMcpFiles = isRepoOnly ? [paths.projectMcpJson] : [paths.projectMcpJson, paths.userMcpJson];
  const mcpToolViolations = scanMcpToolNameLengthViolations({
    homeDir: paths.homeDir,
    workspacePath: paths.cwd,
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
    repoOnly: isRepoOnly,
    includeClaudeDefaults: false,
    extraMcpFiles: agMcpFiles
  });

  const totalMcpManifestBytes =
    Object.keys(activeServersMap).length > 0
      ? Buffer.byteLength(JSON.stringify({ mcpServers: activeServersMap }), 'utf8')
      : 0;
  let installedPluginCount = 0;
  let installedSkillCount = 0;
  if (!isRepoOnly) {
    const pluginsDir = path.join(paths.geminiConfigDir, 'plugins');
    if (fs.existsSync(pluginsDir)) {
      try {
        installedPluginCount = fs
          .readdirSync(pluginsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory()).length;
      } catch {
        installedPluginCount = 0; // ignore: unreadable Antigravity plugins dir
      }
    }
    const skillsDir = path.join(paths.geminiConfigDir, 'skills');
    if (fs.existsSync(skillsDir)) {
      try {
        installedSkillCount = fs
          .readdirSync(skillsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory() || (d.isFile() && /\.md$/i.test(d.name))).length;
      } catch {
        installedSkillCount = 0; // ignore: unreadable Antigravity skills dir
      }
    }
  }
  const acpManifestOverflow = Boolean(
    acpStdioDetected && totalMcpManifestBytes > ANTIGRAVITY_ACP_STDIO_MANIFEST_MAX_BYTES
  );
  const acpStdioManifest = {
    status: acpManifestOverflow ? 'warn' : 'pass',
    acpStdioDetected,
    totalMcpManifestBytes,
    thresholdBytes: ANTIGRAVITY_ACP_STDIO_MANIFEST_MAX_BYTES,
    installedPluginCount
  };

  const customAgentMatches = [];
  const customAgentRe = new RegExp(`\\b(acp|${'a'}gy)\\b[^\\n]*--agent(?:\\s+|=)([^\\s"']+)`, 'i');
  for (const item of cmdSources) {
    const m = item.cmd.match(customAgentRe);
    if (m && m[2]) {
      customAgentMatches.push({
        source: item.source,
        cliForm: m[1].toLowerCase(),
        agentName: m[2]
      });
    }
  }
  const acpCustomAgent = {
    status: customAgentMatches.length > 0 ? 'warn' : 'pass',
    multiplierEst: SUBSCRIPTION_QUOTA_CONSTANTS.ACP_CUSTOM_AGENT_MULTIPLIER,
    matches: customAgentMatches
  };

  const deprecatedModelsAndFlags = auditRetiredModelsAndDeprecatedFlags({
    cwd: paths.cwd,
    homeDir: paths.homeDir,
    env,
    nowMs,
    harness: 'antigravity',
    antigravityConfigFiles: [
      { label: paths.projectMcpJson, doc: projectMcp },
      { label: paths.userMcpJson, doc: userMcp },
      { label: paths.projectHooksJson, doc: projectHooks },
      { label: paths.userHooksJson, doc: userHooks },
      { label: projectSettings.path, doc: projectSettings },
      { label: userSettings.path, doc: userSettings }
    ],
    antigravityRuleFiles: ruleFiles,
    repoOnly: isRepoOnly
  });

  const lints = [
    ...strictJsonSyntax.lints,
    ...volatilePrefix.lints,
    ...mcpProxyAndMetaTool.lints,
    ...deprecatedModelsAndFlags.lints
  ];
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
      message: `ACP --stdio ForceAllToolsEager Manifest Overflow (#1530): Active MCP manifest (${totalMcpManifestBytes.toLocaleString('en-US')} bytes > ${ANTIGRAVITY_ACP_STDIO_MANIFEST_MAX_BYTES.toLocaleString('en-US')} bytes) risks dropped tools under ACP --stdio${pluginNote}. ACP loads every MCP tool eagerly, and tools that do not fit the shared token budget are dropped rather than left available through call_mcp_tool (acknowledged by a collaborator on #2055, a duplicate of #1530).`,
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

  // BO-CFG-16: project .agents/skills + user ~/.agents/skills (Antigravity v2.36.0+) frontmatter and ~/.gemini shadowing.
  lints.push(
    ...auditAntigravitySkillDirs({
      cwd: paths.cwd || cwd,
      homeDir,
      geminiSkillsDir: path.join(paths.geminiConfigDir, 'skills'),
      repoOnly: isRepoOnly
    })
  );

  let issueCount = lints.filter((l) => l.severity !== 'info').length;
  let estimatedTurn0ReclaimableTokens = 0;
  if (mcpStatus === 'warn') {
    issueCount += 1;
    estimatedTurn0ReclaimableTokens += mcpTaxTokens;
  }
  if (rulesBucket.status === 'warn' || rulesBucket.status === 'caution') {
    issueCount += 1;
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
        mcpCheck,
        mcpProxyAndMetaTool,
        mcpToolNameLength,
        mcpListChanged,
        acpStdioManifest,
        acpCustomAgent,
        customAgents: agCustomAgents,
        coldSubagentTax,
        deprecatedModelsAndFlags,
        strictJsonSyntax,
        volatilePrefix
      }
    },
    rulesAudit: {
      thresholds: RULES_THRESHOLDS,
      byHarness: {
        antigravity: rulesBucket
      }
    },
    lints,
    summary: {
      issueCount,
      estimatedTurn0ReclaimableTokens,
      estimatedWeeklySavingsUsd: estimateWeeklySavingsUsd(estimatedTurn0ReclaimableTokens, nowMs)
    }
  };
}

/**
 * Formats `runAntigravityStartupAudit()` for terminal output.
 */

/**
 * Unified startup audit supporting `--client claude|antigravity|both|auto`.
 */
export function runStartupAudit(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const homeDir = options.homeDir || getHomeDir();
  const isRepoOnly = Boolean(options.repoOnly || options.ci);
  const rawClient = String(options.client || 'auto')
    .trim()
    .toLowerCase();

  let target = rawClient;
  if (rawClient === 'auto') {
    const hasAg = isRepoOnly
      ? fs.existsSync(path.join(cwd, '.agents')) || fs.existsSync(path.join(cwd, 'GEMINI.md'))
      : fs.existsSync(path.join(cwd, '.agents')) ||
        fs.existsSync(path.join(cwd, 'GEMINI.md')) ||
        fs.existsSync(path.join(homeDir, '.gemini', 'config', 'hooks.json'));
    const hasClaude = isRepoOnly
      ? fs.existsSync(path.join(cwd, '.claude')) ||
        fs.existsSync(path.join(cwd, 'CLAUDE.md')) ||
        fs.existsSync(path.join(cwd, '.mcp.json'))
      : fs.existsSync(path.join(cwd, '.claude')) || fs.existsSync(path.join(homeDir, '.claude'));
    if (hasAg && hasClaude) target = 'both';
    else if (hasAg) target = 'antigravity';
    else target = 'claude';
  }

  const forwardedOpts = { ...options, repoOnly: isRepoOnly };
  if (target === 'antigravity' || target === 'ag') {
    return runAntigravityStartupAudit(forwardedOpts);
  }
  if (target === 'both') {
    const claudeReport = runClaudeStartupAudit(forwardedOpts);
    const agReport = runAntigravityStartupAudit(forwardedOpts);
    const claudeLints = claudeReport.lints || [];
    const agLints = agReport.lints || [];
    return {
      ...claudeReport,
      harnessesAudited: ['claude-code', 'antigravity'],
      antigravity: agReport.antigravity,
      rulesAudit: {
        thresholds: RULES_THRESHOLDS,
        byHarness: {
          ...claudeReport.rulesAudit.byHarness,
          ...agReport.rulesAudit.byHarness
        }
      },
      lints: [...claudeLints, ...agLints],
      lintsByHarness: {
        'claude-code': claudeLints,
        antigravity: agLints
      },
      summaryByHarness: {
        'claude-code': claudeReport.summary,
        antigravity: agReport.summary
      },
      summary: {
        issueCount: (claudeReport.summary?.issueCount || 0) + (agReport.summary?.issueCount || 0),
        estimatedTurn0ReclaimableTokens:
          (claudeReport.summary?.estimatedTurn0ReclaimableTokens || 0) +
          (agReport.summary?.estimatedTurn0ReclaimableTokens || 0),
        estimatedWeeklySavingsUsd: Number(
          (
            (claudeReport.summary?.estimatedWeeklySavingsUsd || 0) + (agReport.summary?.estimatedWeeklySavingsUsd || 0)
          ).toFixed(2)
        )
      }
    };
  }
  return runClaudeStartupAudit(options);
}

export default {
  CALIBRATION_MANIFEST,
  RULES_THRESHOLDS,
  DEFAULT_TELEMETRY_MAX_FILES,
  DEFAULT_TELEMETRY_MAX_BYTES,
  LIST_CHANGED_PREFIX_THRESHOLD,
  SUBAGENT_MCP_MIN_SERVERS,
  DEFAULT_MCP_INSTRUCTIONS_TOKENS_PER_SERVER,
  IDLE_COMPACTION_MIN_VERSION,
  CLAUDE_WORKTREE_DEDUP_MIN_VERSION,
  CLAUDE_CACHE_RESUME_MIN_VERSION,
  CLAUDE_OMIT_CLAUDE_MD_MIN_VERSION,
  OMIT_CLAUDE_MD_MIN_ROOT_TOKENS,
  SKILL_DESCRIPTION_MAX_CHARS,
  DEFAULT_IDLE_COMPACT_MIN_TOKENS,
  SDK_CLI_QUOTA_MULTIPLIER_HEURISTIC,
  COARSE_META_TOOL_MIN_SERVERS,
  COARSE_META_TOOL_MIN_TOKENS,
  ANTIGRAVITY_ACP_STDIO_MANIFEST_MAX_BYTES,
  RETIRED_MODELS_SPEC,
  VERIFIED_CLAUDE_FLAGS,
  FORBIDDEN_WORKAROUND_FLAGS,
  isLocalhostBaseUrl,
  evaluateMcpProxyAndMetaToolCoaching,
  formatJsonCliArg,
  validateClaudeCliCommand,
  inspectJsoncSyntax,
  parseJsoncString,
  parseJsoncReadOnly,
  countDiscreteRules,
  detectRuleContradictions,
  auditRulesFiles,
  scanClaudeCustomAgentSpecs,
  scanMcpToolNameLengthViolations,
  scanMcpListChangedCapabilities,
  estimateSubagentMcpInstructionsTax,
  auditIdleCompactionConfig,
  scanVolatilePromptPatterns,
  auditVolatilePromptPrefix,
  parseSkillFrontmatter,
  auditSkillFrontmatterLimits,
  runClaudeStartupAudit,
  formatClaudeStartupAuditReport,
  runAntigravityStartupAudit,
  formatAntigravityStartupAuditReport,
  runStartupAudit,
  formatStartupAuditReport,
  evaluateStartupAuditCi
};
