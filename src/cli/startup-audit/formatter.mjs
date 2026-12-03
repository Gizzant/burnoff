/**
 * @file src/cli/startup-audit/formatter.mjs
 * Terminal report formatting and GitHub Actions CI verdict/annotation evaluation.
 */

import path from 'node:path';

function hasMatchingIdleCompactionLint(lints, note) {
  return Array.isArray(lints) && lints.some((l) => l?.ruleId === 'BO-CFG-10' && l?.message === note);
}

/**
 * Formats `runClaudeStartupAudit()` for terminal output with zero em dashes.
 */
export function formatClaudeStartupAuditReport(report) {
  if (!report?.ok) return 'Burnoff Startup Audit failed\n';
  const s = report.summary || {};
  const c = report.claudeCode?.checks;
  const r = report.rulesAudit?.byHarness?.claudeCode;
  const lines = [
    `Burnoff Claude Code Turn-0 Startup Audit | Findings: ${s.issueCount ?? 0} | Reclaimable: ~${Number(s.estimatedTurn0ReclaimableTokens || 0).toLocaleString('en-US')} tok/turn (est.) (~$${Number(s.estimatedWeeklySavingsUsd || 0).toFixed(2)}/wk)`
  ];

  if (c) {
    lines.push(`  - ${c.mcpStartupTax.summaryLine}`);
    if (c.mcpStartupTax.unusedEagerServers?.length) {
      lines.push(
        `    Unused eager servers (7d): ${c.mcpStartupTax.unusedEagerServers.map((x) => `${x.name} (~${x.tokensEst} tok)`).join(', ')}`
      );
    }
    if (c.chromeDefaultEnabled.status === 'warn') {
      lines.push(
        `  - [warn] Chrome default enabled in ~/.claude.json with 0 browser calls in 7d (~${c.chromeDefaultEnabled.reclaimableTokensPerTurn} tok/turn est.)`
      );
      lines.push(`    Fix: ${c.chromeDefaultEnabled.fix}`);
    } else {
      lines.push('  - [pass] Chrome default disabled (or actively used)');
    }
    if (c.artifactTool.status === 'warn') {
      lines.push(
        `  - [warn] Artifact built-in tool active (${c.artifactTool.entrypoint}, 0 calls in 7d, ~${c.artifactTool.reclaimableTokensPerTurn} tok/turn est.)`
      );
      lines.push(`    Note: ${c.artifactTool.oneWayLockWarning}`);
      if (c.artifactTool.fixes?.migrateDeprecated) {
        lines.push(`    Fix (migrate): ${c.artifactTool.fixes.migrateDeprecated}`);
      }
      if (c.artifactTool.fixes?.occasionalArtifacts) {
        lines.push(`    Fix (occasional): ${c.artifactTool.fixes.occasionalArtifacts}`);
      }
    } else {
      lines.push(`  - [pass] Artifact tool (${c.artifactTool.entrypoint})`);
    }
    if (c.bundledSkillsAndWorkflows.status === 'warn' && c.bundledSkillsAndWorkflows.fix) {
      const prio = c.bundledSkillsAndWorkflows.priority === 'high' ? ' [HIGH: Anthropic SDK markers detected]' : '';
      lines.push(
        `  - [warn] Bundled skills/workflows enabled${prio} (~${c.bundledSkillsAndWorkflows.reclaimableTokensPerTurn} tok/turn est.)`
      );
      lines.push(`    Fix: ${c.bundledSkillsAndWorkflows.fix}`);
    } else {
      lines.push('  - [pass] Repo-local Turn-0 focus (no unverified global settings keys recommended)');
    }
    if (c.subagentMcpInstructionsTax?.triggered) {
      lines.push(
        `  - [warn] Subagent mcp_instructions_delta tax (#104791): ~${c.subagentMcpInstructionsTax.perSubagentTokensEst.toLocaleString('en-US')} tok/subagent across ${c.subagentMcpInstructionsTax.subagentCount} subagents (${c.subagentMcpInstructionsTax.connectedServerCount} servers)`
      );
    }
    if (
      c.idleCompactionRoi?.status === 'warn' &&
      c.idleCompactionRoi.coachingNote &&
      !hasMatchingIdleCompactionLint(report.lints, c.idleCompactionRoi.coachingNote)
    ) {
      lines.push(`  - [warn] ${c.idleCompactionRoi.coachingNote}`);
    } else if (c.idleCompactionRoi?.coachingMode === 'surgical_idle_disabled_overflow_protected') {
      lines.push(`  - [pass] ${c.idleCompactionRoi.coachingNote}`);
    }
    if (c.sdkCliQuotaHeuristic?.detected && c.sdkCliQuotaHeuristic.message) {
      lines.push(`  - [info] ${c.sdkCliQuotaHeuristic.message}`);
    }
    if (c.mcpProxyAndMetaTool?.coachingNote) {
      lines.push(`  - [${c.mcpProxyAndMetaTool.status}] ${c.mcpProxyAndMetaTool.coachingNote}`);
    }
  }

  if (r) {
    lines.push(
      `  - Rules [${r.status}]: ${r.files.length} file(s), ${r.totalRuleCount} discrete rules, ~${r.totalTokensEst.toLocaleString('en-US')} est. tokens`
    );
    for (const adv of r.advisories || []) {
      lines.push(`    Advisories: ${adv}`);
    }
  }

  if (report.mcpIntrospection && Array.isArray(report.mcpIntrospection.servers)) {
    const mi = report.mcpIntrospection;
    lines.push(
      `  - MCP Introspection (tools/list): ${mi.servers.length} server(s), ${mi.totalTools} tool(s), ${Number(mi.totalSchemaTokens || 0).toLocaleString('en-US')} measured schema tokens`
    );
    for (const srv of mi.servers) {
      if (srv.ok) {
        const tag = srv.fromCache ? 'cached' : 'live';
        lines.push(
          `    - ${srv.name} [${tag}]: ${srv.toolCount} tool(s), ${srv.schemaTokens} tok (${srv.schemaBytes} B)${srv.listChanged ? ', listChanged=true' : ''}`
        );
      } else {
        lines.push(`    - ${srv.name} [error]: ${srv.error || 'failed'}`);
      }
    }
  }

  if (Array.isArray(report.lints) && report.lints.length > 0) {
    lines.push('  Silent-Failure & Security Lints:');
    for (const l of report.lints) {
      lines.push(`    - [${l.severity}] ${l.ruleId}: ${l.message}`);
    }
  }

  return lines.join('\n') + '\n';
}

/**
 * Formats `runAntigravityStartupAudit()` for terminal output.
 */
export function formatAntigravityStartupAuditReport(report) {
  if (!report?.ok) return 'Burnoff Antigravity Startup Audit failed\n';
  const s = report.summary || {};
  const c = report.antigravity?.checks;
  const r = report.rulesAudit?.byHarness?.antigravity;
  const lines = [
    `Burnoff Antigravity Turn-0 Startup Audit | Findings: ${s.issueCount ?? 0} | Reclaimable: ~${Number(s.estimatedTurn0ReclaimableTokens || 0).toLocaleString('en-US')} tok/turn (est.) (~$${Number(s.estimatedWeeklySavingsUsd || 0).toFixed(2)}/wk)`
  ];
  if (c?.mcpCheck) {
    lines.push(`  - [${c.mcpCheck.status}] ${c.mcpCheck.summaryLine}`);
  }
  if (c?.mcpProxyAndMetaTool?.coachingNote) {
    lines.push(`  - [${c.mcpProxyAndMetaTool.status}] ${c.mcpProxyAndMetaTool.coachingNote}`);
  }
  if (Number(c?.coldSubagentTax?.subagentSpawns || 0) > 0) {
    const cst = c.coldSubagentTax;
    lines.push(
      `  - Cold Subagents [${cst.status}]: ${cst.subagentSpawns} spawn(s), median ${Number(cst.medianColdStartInputTokens || 0).toLocaleString('en-US')} step-1 input tok (${cst.installedSkillCount} skills, ${cst.installedPluginCount} plugins)`
    );
  }
  if (r) {
    lines.push(
      `  - Rules [${r.status}]: ${r.files.length} file(s), ${r.totalRuleCount} always-on rules (${r.onDemandCount} on-demand), ~${r.totalTokensEst.toLocaleString('en-US')} est. tokens`
    );
    for (const adv of r.advisories || []) {
      lines.push(`    Advisories: ${adv}`);
    }
  }
  if (report.mcpIntrospection && Array.isArray(report.mcpIntrospection.servers)) {
    const mi = report.mcpIntrospection;
    lines.push(
      `  - MCP Introspection (tools/list): ${mi.servers.length} server(s), ${mi.totalTools} tool(s), ${Number(mi.totalSchemaTokens || 0).toLocaleString('en-US')} measured schema tokens`
    );
    for (const srv of mi.servers) {
      if (srv.ok) {
        const tag = srv.fromCache ? 'cached' : 'live';
        lines.push(
          `    - ${srv.name} [${tag}]: ${srv.toolCount} tool(s), ${srv.schemaTokens} tok (${srv.schemaBytes} B)${srv.listChanged ? ', listChanged=true' : ''}`
        );
      } else {
        lines.push(`    - ${srv.name} [error]: ${srv.error || 'failed'}`);
      }
    }
  }
  if (Array.isArray(report.lints) && report.lints.length > 0) {
    lines.push('  JSON & Config Lints:');
    for (const l of report.lints) {
      lines.push(`    - [${l.severity}] ${l.ruleId}: ${l.message}`);
    }
  }
  return lines.join('\n') + '\n';
}

/**
 * Unified startup audit supporting `--client claude|antigravity|both|auto`.
 */

export function formatStartupAuditReport(report) {
  if (report?.harnessesAudited?.length === 1 && report.harnessesAudited[0] === 'antigravity') {
    return formatAntigravityStartupAuditReport(report);
  }
  if (report?.harnessesAudited?.includes('antigravity') && report?.claudeCode) {
    const claudeSummary = report.summaryByHarness?.['claude-code'] || report.summary;
    const agSummary = report.summaryByHarness?.antigravity || report.summary;
    const claudeLints =
      report.lintsByHarness?.['claude-code'] ||
      (report.lints || []).filter((l) => !(l.file?.includes('.agents') || l.file?.includes('.gemini')));
    const agLints =
      report.lintsByHarness?.antigravity ||
      (report.lints || []).filter((l) => l.file?.includes('.agents') || l.file?.includes('.gemini'));
    return (
      formatClaudeStartupAuditReport({
        ...report,
        lints: claudeLints,
        summary: claudeSummary
      }) +
      '\n' +
      formatAntigravityStartupAuditReport({
        ok: report.ok,
        antigravity: report.antigravity,
        rulesAudit: report.rulesAudit,
        lints: agLints,
        summary: agSummary
      })
    );
  }
  return formatClaudeStartupAuditReport(report);
}

function escapeGhAnnotationValue(text = '') {
  return String(text || '')
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

function toRepoRelativePath(filePath, cwd = process.cwd()) {
  const raw = String(filePath || '').trim();
  if (!raw) return '.';
  if (!path.isAbsolute(raw)) return raw.replace(/\\/g, '/');
  const resolvedCwd = path.resolve(cwd);
  const rel = path.relative(resolvedCwd, path.resolve(raw));
  if (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
    return rel.replace(/\\/g, '/');
  }
  return raw.replace(/\\/g, '/');
}

/**
 * Evaluates a `runStartupAudit({ ci: true })` report for CI pass/warn/fail exit codes
 * and formats GitHub Actions `::error` / `::warning` workflow annotations.
 */
export function evaluateStartupAuditCi(report = {}, { strict = false, cwd = process.cwd() } = {}) {
  const lints = Array.isArray(report?.lints) ? report.lints : [];
  let errorCount = 0;
  let warnCount = 0;
  let infoCount = 0;
  const annotations = [];

  for (const l of lints) {
    const sev = String(l?.severity || 'warn').toLowerCase();
    const rel = toRepoRelativePath(l?.file || '.', cwd);
    const ruleId = String(l?.ruleId || 'BO-CFG');
    const msg = escapeGhAnnotationValue(l?.message || ruleId);
    if (sev === 'error') {
      errorCount += 1;
      annotations.push(`::error file=${rel},title=${ruleId}::${msg}`);
    } else if (sev === 'info') {
      infoCount += 1;
    } else {
      warnCount += 1;
      annotations.push(`::warning file=${rel},title=${ruleId}::${msg}`);
    }
  }

  for (const harnessKey of ['claudeCode', 'antigravity']) {
    const bucket = report?.rulesAudit?.byHarness?.[harnessKey];
    if (bucket && bucket.status === 'warn') {
      warnCount += 1;
      const firstFile = bucket.files?.[0]?.path || '.';
      const rel = toRepoRelativePath(firstFile, cwd);
      const adv = (bucket.advisories || []).join('; ') || 'Static Turn-0 rule threshold exceeded.';
      annotations.push(`::warning file=${rel},title=BO-RULE-01::${escapeGhAnnotationValue(adv)}`);
    }
  }

  const issueCount = Number(report?.summary?.issueCount || 0);
  let verdict = 'PASS';
  let exitCode = 0;
  if (errorCount > 0 || (Boolean(strict) && (warnCount > 0 || issueCount > 0))) {
    verdict = 'FAIL';
    exitCode = 1;
  } else if (warnCount > 0 || issueCount > 0) {
    verdict = 'WARN';
    exitCode = 0;
  }

  return {
    verdict,
    exitCode,
    strict: Boolean(strict),
    repoOnly: true,
    errorCount,
    warnCount,
    infoCount,
    issueCount,
    annotations
  };
}
