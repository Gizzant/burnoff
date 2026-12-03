/**
 * @file src/cli/preview.mjs
 * Fast (<2.5s), strictly read-only 0-commitment quick preview (`npx burnoff` / `burnoff preview`).
 * Zero filesystem mutations in `cwd` or `homeDir`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHomeDir } from '../config/paths.mjs';
import { getCatalogMetadata } from '../config/pricing.mjs';
import { auditClaudeSessions } from './audit.mjs';
import { runStartupAudit } from './startup-audit.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');

function readPackageVersionSafe() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'));
    if (pkg?.version) return String(pkg.version);
  } catch (err) {
    noteSuppressed('cli:preview_read_package_version', err);
  }
  return '2.4.1';
}

function readJsonSafeReadOnly(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    noteSuppressed('cli:preview_read_json', err);
    return null;
  }
}

function hooksContainBurnoff(hooksObj) {
  if (!hooksObj || typeof hooksObj !== 'object') return false;
  return JSON.stringify(hooksObj).toLowerCase().includes('burnoff');
}

/**
 * Detects local Claude Code & Google Antigravity configs and hook wiring read-only.
 */
export function detectClientsReadOnly({ cwd = process.cwd(), homeDir = getHomeDir() } = {}) {
  const baseCwd = path.resolve(cwd);
  const resolvedHome = homeDir ? path.resolve(homeDir) : getHomeDir();

  const claudeLocalSettings = path.join(baseCwd, '.claude', 'settings.local.json');
  const claudeGlobalSettings = path.join(resolvedHome, '.claude', 'settings.json');
  const claudeProjectDir = path.join(baseCwd, '.claude');
  const claudeGlobalDir = path.join(resolvedHome, '.claude');

  const claudeLocalDoc = readJsonSafeReadOnly(claudeLocalSettings);
  const claudeGlobalDoc = readJsonSafeReadOnly(claudeGlobalSettings);
  const claudeLocalWired = hooksContainBurnoff(claudeLocalDoc?.hooks);
  const claudeGlobalWired = hooksContainBurnoff(claudeGlobalDoc?.hooks);
  const claudePresent =
    claudeLocalWired ||
    claudeGlobalWired ||
    fs.existsSync(claudeProjectDir) ||
    fs.existsSync(claudeGlobalDir) ||
    fs.existsSync(path.join(baseCwd, 'CLAUDE.md')) ||
    fs.existsSync(path.join(baseCwd, '.mcp.json'));

  const agLocalHooks = path.join(baseCwd, '.agents', 'hooks.json');
  const agGlobalHooks = path.join(resolvedHome, '.gemini', 'config', 'hooks.json');
  const agLocalDoc = readJsonSafeReadOnly(agLocalHooks);
  const agGlobalDoc = readJsonSafeReadOnly(agGlobalHooks);
  const agLocalWired = hooksContainBurnoff(agLocalDoc?.burnoff || agLocalDoc?.hooks || agLocalDoc);
  const agGlobalWired = hooksContainBurnoff(agGlobalDoc?.burnoff || agGlobalDoc?.hooks || agGlobalDoc);
  const agPresent =
    agLocalWired ||
    agGlobalWired ||
    fs.existsSync(path.join(baseCwd, '.agents')) ||
    fs.existsSync(path.join(resolvedHome, '.gemini')) ||
    fs.existsSync(path.join(baseCwd, 'GEMINI.md'));

  const clientsDetected = [];
  if (claudePresent) clientsDetected.push('claude-code');
  if (agPresent) clientsDetected.push('antigravity');

  const hookScopes = [];
  if (claudeLocalWired) hookScopes.push('.claude/settings.local.json');
  if (claudeGlobalWired) hookScopes.push('~/.claude/settings.json');
  if (agLocalWired) hookScopes.push('.agents/hooks.json');
  if (agGlobalWired) hookScopes.push('~/.gemini/config/hooks.json');

  return {
    clientsDetected,
    hooksInstalled: hookScopes.length > 0,
    hookScopes,
    claude: {
      detected: claudePresent,
      installed: claudeLocalWired || claudeGlobalWired,
      scope: claudeLocalWired ? 'project' : claudeGlobalWired ? 'global' : 'none'
    },
    antigravity: {
      detected: agPresent,
      installed: agLocalWired || agGlobalWired,
      scope: agLocalWired ? 'project' : agGlobalWired ? 'global' : 'none'
    }
  };
}

/**
 * Runs a bounded, strictly read-only quick preview of local sessions and repo Turn-0 hygiene.
 */
export function runQuickPreview({
  cwd = process.cwd(),
  homeDir = getHomeDir(),
  days = 7,
  maxFiles = 10,
  timeBudgetMs = 2500,
  client = 'auto',
  nowMs = Date.now()
} = {}) {
  const startedAt = Date.now();
  const safeBudgetMs = Math.max(250, Number(timeBudgetMs || 2500));
  const deadlineMs = startedAt + safeBudgetMs;
  const baseCwd = path.resolve(cwd);
  const resolvedHome = homeDir ? path.resolve(homeDir) : getHomeDir();
  const safeDays = Math.max(1, Number(days || 7));
  const safeLimit = Math.max(1, Number(maxFiles || 10));

  const detection = detectClientsReadOnly({ cwd: baseCwd, homeDir: resolvedHome });

  let transcriptReport = null;
  let transcriptSkippedReason = null;
  if (Date.now() < deadlineMs - 100) {
    try {
      transcriptReport = auditClaudeSessions({
        cwd: baseCwd,
        homeDir: resolvedHome,
        client,
        limit: safeLimit,
        days: safeDays,
        nowMs,
        tailBytes: 512 * 1024,
        readOnly: true
      });
    } catch (err) {
      transcriptSkippedReason = err?.message || 'transcript scan unavailable';
    }
  } else {
    transcriptSkippedReason = 'time budget reached';
  }

  let startupReport = null;
  let startupSkippedReason = null;
  if (Date.now() < deadlineMs - 30) {
    try {
      startupReport = runStartupAudit({
        cwd: baseCwd,
        homeDir: resolvedHome,
        client,
        ci: true,
        repoOnly: true
      });
    } catch (err) {
      startupSkippedReason = err?.message || 'startup hygiene check unavailable';
    }
  } else {
    startupSkippedReason = 'time budget reached';
  }

  const totals = transcriptReport?.totals || {};
  const uncachedAttr = transcriptReport?.uncachedAttribution || {};
  const ledger = reportLedgerOrFallback(transcriptReport?.ledger);
  const buckets = uncachedAttr?.buckets && typeof uncachedAttr.buckets === 'object' ? uncachedAttr.buckets : null;
  const actionableRebuildBuckets = [
    'compaction_rebuild',
    'model_or_effort_switch',
    'idle_ttl_miss',
    'unexplained_prefix_reset'
  ];
  const coldCalls = buckets
    ? actionableRebuildBuckets.reduce((sum, key) => sum + Number(buckets[key]?.calls || 0), 0)
    : Number(totals.cliffTurns || 0);
  const actionableWasteTokens = Number(uncachedAttr?.wasteSummary?.actionableWasteTokens || 0);
  const missedCacheTokens = actionableWasteTokens || Number(uncachedAttr?.totalUncachedTokens || 0);
  const bucketUsd = buckets
    ? actionableRebuildBuckets.reduce((sum, key) => sum + Number(buckets[key]?.estimatedUsd || 0), 0)
    : 0;
  const estMissedUsd =
    bucketUsd > 0
      ? Number(bucketUsd.toFixed(4))
      : actionableWasteTokens > 0
        ? Number(((actionableWasteTokens / 1_000_000) * 3.0).toFixed(4))
        : 0;
  const lints = Array.isArray(startupReport?.lints) ? startupReport.lints : [];

  const elapsedMs = Math.max(0, Date.now() - startedAt);
  return {
    ok: true,
    readOnly: true,
    version: readPackageVersionSafe(),
    cwd: baseCwd,
    days: safeDays,
    maxFiles: safeLimit,
    timeBudgetMs: safeBudgetMs,
    elapsedMs,
    withinBudget: elapsedMs <= safeBudgetMs,
    detection,
    pricingMeta: transcriptReport?.pricingMeta || getCatalogMetadata(),
    transcripts: {
      scanned: transcriptReport !== null,
      skippedReason: transcriptSkippedReason,
      sessions: Number(totals.sessions || 0),
      turns: Number(totals.turns || 0),
      totalTokens: Number(totals.totalTokens || 0),
      estimatedCostUsd: Number(totals.estimatedCostUsd || 0),
      cacheHitPct: Number(totals.cacheHitPct || 0),
      coldCacheRebuilds: coldCalls,
      missedCacheTokens,
      estimatedMissedUsd: estMissedUsd,
      ledgerAvoidedUsd: Number(ledger.avoidedWriteUSD || 0),
      ledgerAvoidedTokens: Number(ledger.avoidedWriteTokens || 0)
    },
    startup: {
      scanned: startupReport !== null,
      skippedReason: startupSkippedReason,
      issueCount: Number(startupReport?.summary?.issueCount ?? lints.filter((l) => l.severity !== 'info').length),
      estimatedTurn0ReclaimableTokens: Number(startupReport?.summary?.estimatedTurn0ReclaimableTokens || 0),
      estimatedWeeklySavingsUsd: Number(startupReport?.summary?.estimatedWeeklySavingsUsd || 0),
      topLints: lints
        .filter((l) => l.severity !== 'info')
        .slice(0, 3)
        .map((l) => ({
          ruleId: l.ruleId || l.id || 'BO-CFG',
          severity: l.severity || 'warn',
          message: String(l.message || l.summary || l.detail || '')
            .replace(/\s+/g, ' ')
            .trim()
        }))
    }
  };
}

function truncateLine(text, maxLen = 68) {
  const s = String(text || '');
  return s.length <= maxLen ? s : `${s.slice(0, maxLen - 3)}...`;
}

function reportLedgerOrFallback(ledger) {
  return ledger && typeof ledger === 'object' ? ledger : {};
}

/**
 * Formats a compact, <=72-column screenshot-worthy read-only preview receipt.
 */
export function formatPreviewReceipt(report = {}) {
  const version = report.version || readPackageVersionSafe();
  const det = report.detection || {};
  const tr = report.transcripts || {};
  const st = report.startup || {};
  const bar = '─'.repeat(70);

  const clientLabel =
    Array.isArray(det.clientsDetected) && det.clientsDetected.length > 0
      ? det.clientsDetected.join(' + ')
      : 'none detected yet';
  const hooksLabel = det.hooksInstalled
    ? `wired (${(det.hookScopes || []).join(', ')})`
    : 'not wired (read-only preview)';

  const lines = [
    bar,
    `burnoff v${version} — 0-Commitment Preview (0 files written, ${report.elapsedMs ?? 0}ms)`,
    bar,
    `  Workspace : ${truncateLine(path.basename(report.cwd || process.cwd()) || '.', 56)}`,
    `  Clients   : ${truncateLine(clientLabel, 56)}`,
    `  Hooks     : ${truncateLine(hooksLabel, 56)}`
  ];

  if (!tr.scanned) {
    lines.push(`  Sessions  : skipped (${truncateLine(tr.skippedReason || 'budget', 48)})`);
  } else if (tr.sessions === 0) {
    lines.push(`  Sessions  : 0 recent transcripts in last ${report.days || 7}d`);
  } else {
    const priceDate = report.pricingMeta?.catalogDate || '2026-11-15';
    const spend = `$${Number(tr.estimatedCostUsd || 0).toFixed(2)} est.`;
    const tokTotal = Number(tr.totalTokens || 0) > 0 ? `${(Number(tr.totalTokens) / 1000).toFixed(1)}k tok | ` : '';
    const coldNote = tr.coldCacheRebuilds > 0 ? ` | ${tr.coldCacheRebuilds} cold` : '';
    const daysTag = `${report.days || 7}d`;
    lines.push(
      truncateLine(
        `  Last ${daysTag.padEnd(3)}  : ${tr.sessions} sess / ${tr.turns}t | ${tokTotal}${spend} | ${tr.cacheHitPct}% hit${coldNote}`,
        72
      )
    );
    lines.push(`  Prices    : estimate, prices as of ${priceDate}`);
    if (tr.ledgerAvoidedTokens > 0 || tr.ledgerAvoidedUsd >= 0.1) {
      lines.push(
        truncateLine(
          `  Saved     : ${Number(tr.ledgerAvoidedTokens || 0).toLocaleString('en-US')} tok avoided (~$${Number(tr.ledgerAvoidedUsd).toFixed(2)} est.)`,
          72
        )
      );
    } else if (tr.estimatedMissedUsd >= 0.05) {
      lines.push(
        truncateLine(
          `  Reclaim   : ~$${Number(tr.estimatedMissedUsd).toFixed(2)} est. (~${Number(tr.missedCacheTokens || 0).toLocaleString('en-US')} uncached tok)`,
          72
        )
      );
    }
  }

  if (!st.scanned) {
    lines.push(`  Repo Lint : skipped (${truncateLine(st.skippedReason || 'budget', 48)})`);
  } else if (st.issueCount === 0) {
    lines.push('  Repo Lint : 0 Turn-0 rule/MCP/secret issues detected');
  } else {
    const tok = Number(st.estimatedTurn0ReclaimableTokens || 0);
    const tokLabel = tok > 0 ? ` (~${tok.toLocaleString('en-US')} Turn-0 tok reclaimable)` : '';
    lines.push(`  Repo Lint : ${st.issueCount} issue(s)${tokLabel}`);
    for (const lint of st.topLints || []) {
      lines.push(`    - ${lint.ruleId}: ${truncateLine(lint.message, 56)}`);
    }
  }

  lines.push(bar);
  lines.push(det.hooksInstalled ? '  Run diagnostics: npx burnoff doctor' : '  Install hooks  : npx burnoff init');
  lines.push('  All commands   : burnoff --help');
  lines.push(bar);
  return `${lines.join('\n')}\n`;
}

export default {
  detectClientsReadOnly,
  runQuickPreview,
  formatPreviewReceipt
};
