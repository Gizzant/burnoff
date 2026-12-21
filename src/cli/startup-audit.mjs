/**
 * @file src/cli/startup-audit.mjs
 * Standalone Claude Code & Google Antigravity Turn-0 startup config, rules, and MCP auditor
 * (`burnoff audit --startup`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { getHomeDir } from '../config/paths.mjs';
import {
  VERIFIED_CLAUDE_FLAGS,
  FORBIDDEN_WORKAROUND_FLAGS,
  formatJsonCliArg,
  validateClaudeCliCommand,
  inspectJsoncSyntax,
  parseJsoncString,
  parseJsoncReadOnly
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
  auditModelSwitchConfigRisks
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
  estimateSubagentMcpInstructionsTax
} from './startup-audit/mcp-audit.mjs';
import {
  DEFAULT_TELEMETRY_MAX_FILES,
  DEFAULT_TELEMETRY_MAX_BYTES,
  IDLE_COMPACTION_MIN_VERSION,
  DEFAULT_IDLE_COMPACT_MIN_TOKENS,
  RETIRED_MODELS_SPEC,
  scanClaudeCustomAgentSpecs,
  detectAnthropicSdkMarkers,
  auditRetiredModelsAndDeprecatedFlags,
  auditIdleCompactionConfig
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
  loadClaudeStartupInputs,
  evaluateClaudeTurn0CoreChecks,
  evaluateSecondaryClaudeLintModules,
  collectClaudeStartupLints,
  buildClaudeStartupAuditResult
} from './startup-audit/claude-checks.mjs';
import {
  loadAntigravityStartupInputs,
  evaluateAntigravityMcpAndAcp,
  collectAntigravityMcpAndAcpLints,
  evaluateAntigravityAgentsAndColdTax,
  buildAntigravityStartupAuditResult
} from './startup-audit/antigravity-checks.mjs';
import {
  formatClaudeStartupAuditReport,
  formatAntigravityStartupAuditReport,
  formatStartupAuditReport,
  evaluateStartupAuditCi
} from './startup-audit/formatter.mjs';
import {
  MCP_INTROSPECT_CI_REFUSED_CODE,
  assertMcpIntrospectionAllowed,
  introspectConfiguredMcpServers
} from './startup-audit/mcp-introspect.mjs';
import {
  formatUnifiedDiff,
  planStartupAuditFixes,
  applyStartupAuditFixes,
  formatStartupAuditFixReport
} from './startup-audit/auto-fix.mjs';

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
  evaluateStartupAuditCi,
  MCP_INTROSPECT_CI_REFUSED_CODE,
  assertMcpIntrospectionAllowed,
  introspectConfiguredMcpServers,
  formatUnifiedDiff,
  planStartupAuditFixes,
  applyStartupAuditFixes,
  formatStartupAuditFixReport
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
  ci = false,
  introspectedMcp = null
} = {}) {
  const isRepoOnly = Boolean(repoOnly || ci);
  const inputs = loadClaudeStartupInputs({
    homeDir,
    cwd,
    hostPlatform,
    days,
    claudeCodeVersion,
    nowMs,
    maxTelemetryFiles,
    maxTelemetryBytes,
    isRepoOnly,
    env
  });
  const { paths, telemetry, detectedClaudeVersion, claudeJson, userSettings, projectSettings, projectLocalSettings } =
    inputs;

  const coreChecks = evaluateClaudeTurn0CoreChecks({
    ...inputs,
    env,
    hostPlatform,
    calibrationManifest: CALIBRATION_MANIFEST,
    repoMentionsAnthropicSdk: detectAnthropicSdkMarkers(paths.cwd)
  });
  const mcpStartupTax = evaluateClaudeEagerMcpGate({
    paths,
    env,
    claudeCodeVersion: detectedClaudeVersion,
    claudeJsonParsed: claudeJson.parsed,
    userSettingsParsed: userSettings.parsed,
    projSettingsParsed: projectSettings.parsed,
    projLocalSettingsParsed: projectLocalSettings.parsed,
    mcpToolCalls7d: telemetry.mcpToolCalls7d,
    schemaTokensByServer: telemetry.schemaTokensByServer,
    introspectedByServer: introspectedMcp?.byServer || {}
  });
  const rulesBucket = auditRulesFiles(inputs.scopedRulesFiles, inputs.rulesContextExtras);
  const customAgents = scanClaudeCustomAgentSpecs({ homeDir: paths.homeDir, cwd: paths.cwd, repoOnly: isRepoOnly });
  const secondary = evaluateSecondaryClaudeLintModules({
    ...inputs,
    env,
    nowMs,
    isRepoOnly,
    hostPlatform,
    manifestDirs,
    mcpStartupTax,
    customAgents,
    introspectedMcp
  });
  const lints = collectClaudeStartupLints({
    ...inputs,
    ...coreChecks,
    ...secondary,
    rulesBucket,
    mcpStartupTax,
    customAgents,
    isRepoOnly,
    thresholds: {
      worktreeDedupMinVersion: CLAUDE_WORKTREE_DEDUP_MIN_VERSION,
      cacheResumeMinVersion: CLAUDE_CACHE_RESUME_MIN_VERSION,
      omitClaudeMdMinVersion: CLAUDE_OMIT_CLAUDE_MD_MIN_VERSION,
      omitClaudeMdMinRootTokens: OMIT_CLAUDE_MD_MIN_ROOT_TOKENS
    }
  });

  const result = buildClaudeStartupAuditResult({
    ...inputs,
    ...coreChecks,
    hostPlatform,
    mcpStartupTax,
    customAgents,
    secondary,
    rulesBucket,
    lints,
    nowMs,
    sdkCliMultiplier: SDK_CLI_QUOTA_MULTIPLIER_HEURISTIC
  });
  if (introspectedMcp) {
    result.mcpIntrospection = introspectedMcp;
  }
  return result;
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
  antigravityVersion = null,
  introspectedMcp = null
} = {}) {
  const isRepoOnly = Boolean(repoOnly || ci);
  const agInputs = loadAntigravityStartupInputs({ homeDir, cwd, hostPlatform, isRepoOnly });
  const { paths, projectHooks, userHooks, projectMcp, userMcp, projectSettings, userSettings, ruleFiles, rulesBucket } =
    agInputs;

  const mcpAcp = evaluateAntigravityMcpAndAcp({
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
    acpManifestMaxBytes: ANTIGRAVITY_ACP_STDIO_MANIFEST_MAX_BYTES,
    introspectedMcp
  });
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
  const agentAndCold = evaluateAntigravityAgentsAndColdTax({
    paths,
    customAgentMatches: mcpAcp.customAgentMatches,
    isRepoOnly,
    installedSkillCount: mcpAcp.installedSkillCount,
    installedPluginCount: mcpAcp.installedPluginCount
  });
  const safetyPosture = { status: 'pass', lints: [] };
  agentAndCold.safetyPosture = safetyPosture;
  const lints = [
    ...agInputs.strictJsonSyntax.lints,
    ...agInputs.volatilePrefix.lints,
    ...mcpAcp.mcpProxyAndMetaTool.lints,
    ...deprecatedModelsAndFlags.lints,
    ...collectAntigravityMcpAndAcpLints({
      ...mcpAcp,
      projectMcp,
      paths,
      antigravityVersion,
      acpManifestMaxBytes: ANTIGRAVITY_ACP_STDIO_MANIFEST_MAX_BYTES
    }),
    ...agentAndCold.lints,
    // BO-CFG-16: project .agents/skills + user ~/.agents/skills (Antigravity v2.36.0+) frontmatter and ~/.gemini shadowing.
    ...auditAntigravitySkillDirs({
      cwd: paths.cwd || cwd,
      homeDir,
      geminiSkillsDir: path.join(paths.geminiConfigDir, 'skills'),
      repoOnly: isRepoOnly
    })
  ];

  const agResult = buildAntigravityStartupAuditResult({
    hostPlatform,
    projectHooks,
    userHooks,
    projectMcp,
    userMcp,
    mcpAcp,
    agentAndCold,
    deprecatedModelsAndFlags,
    strictJsonSyntax: agInputs.strictJsonSyntax,
    volatilePrefix: agInputs.volatilePrefix,
    rulesBucket,
    lints,
    nowMs
  });
  if (introspectedMcp) {
    agResult.mcpIntrospection = introspectedMcp;
  }
  return agResult;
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
      : fs.existsSync(path.join(cwd, '.claude')) ||
        fs.existsSync(path.join(cwd, 'CLAUDE.md')) ||
        fs.existsSync(path.join(cwd, '.mcp.json')) ||
        fs.existsSync(path.join(homeDir, '.claude'));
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
  return runClaudeStartupAudit(forwardedOpts);
}

/**
 * Async startup audit supporting optional live `--introspect-mcp` server probing
 * before delegating to the synchronous audit pipeline.
 */
export async function runStartupAuditAsync(options = {}) {
  if (!options.introspectMcp) {
    return runStartupAudit(options);
  }
  const env = options.env || process.env;
  const ci = Boolean(options.ci);
  const gate = assertMcpIntrospectionAllowed({ ci, env });
  if (!gate.allowed) {
    return {
      ok: false,
      errorCode: gate.errorCode,
      error: gate.error
    };
  }
  const introspectedMcp = await introspectConfiguredMcpServers({
    cwd: options.cwd || process.cwd(),
    homeDir: options.homeDir || getHomeDir(),
    client: options.client || 'auto',
    repoOnly: Boolean(options.repoOnly || ci),
    ci,
    env,
    nowMs: options.nowMs,
    timeoutMs: options.introspectTimeoutMs,
    noCache: Boolean(options.noIntrospectCache),
    onBeforeSpawn: options.onBeforeSpawn,
    stderrStream: options.stderrStream
  });
  if (!introspectedMcp.ok) {
    return {
      ok: false,
      errorCode: introspectedMcp.errorCode || 'MCP_INTROSPECT_FAILED',
      error: introspectedMcp.error || 'MCP introspection failed'
    };
  }
  return runStartupAudit({ ...options, introspectedMcp });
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
