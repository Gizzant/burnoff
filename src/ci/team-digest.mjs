/**
 * @file src/ci/team-digest.mjs
 * Concise 5-line weekly Engineering Manager (EM) digest summarizing Claude Code
 * session spend, cache efficiency, top cost driver, Burnoff guard savings, and CI status.
 */

import fs from 'node:fs';
import path from 'node:path';
import { auditClaudeSessions } from '../cli/audit.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';
import { getSavedQuotaReceiptSummary } from '../storage/ledger.mjs';
import { loadCiBudgetPolicy } from './ci-gate.mjs';

/**
 * Aggregates trailing `days` (default 7) session spend + ledger savings for the EM digest.
 */
export function buildTeamDigest(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const explicitHomeDir = typeof options.homeDir === 'string' && options.homeDir.trim() ? options.homeDir.trim() : null;
  const days = Math.max(1, Number(options.days ?? 7));
  const nowMs = Number(options.nowMs || Date.now());
  const cutoffMs = nowMs - days * 24 * 60 * 60 * 1000;

  let sessions = Array.isArray(options.sessions) ? options.sessions : null;
  if (!sessions) {
    const audited = auditClaudeSessions({ cwd, homeDir: explicitHomeDir, limit: options.limit ?? 50 });
    sessions = audited.sessions.filter((s) => !s.mtimeMs || s.mtimeMs >= cutoffMs);
  }

  const prReports = Array.isArray(options.prReports) ? options.prReports : [];
  const ledgerSummary = options.ledgerSummary || getSavedQuotaReceiptSummary({ homeDir: explicitHomeDir, nowMs });
  const policy = loadCiBudgetPolicy(cwd, options.policyOverrides || {});

  let totalSpendUsd = 0;
  let totalTokens = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalCommits = 0;
  let ring0Violations = 0;
  let topDriver = null;

  for (const s of sessions) {
    const spend = Number(s.estimatedCostUsd || 0);
    const tok = Number(s.totalTokens || 0);
    totalSpendUsd += spend;
    totalTokens += tok;
    totalInput += Number(s.inputTokens || 0) + Number(s.cacheWriteTokens || 0);
    totalCacheRead += Number(s.cacheReadTokens || 0);
    const label = s.sessionTitle || s.sessionId || s.fileName || 'session';
    if (!topDriver || spend > topDriver.spendUsd) {
      topDriver = { label: String(label).slice(0, 48), spendUsd: spend, tokens: tok };
    }
  }

  for (const pr of prReports) {
    const sum = pr?.summary || {};
    totalCommits += Number(sum.totalCommits || 0);
    ring0Violations += Number(sum.ring0Violations || 0);
    if (sessions.length === 0) {
      totalSpendUsd += Number(sum.estimatedCostUsd || 0);
      totalTokens += Number(sum.totalTokens || 0);
      totalInput += Number(sum.totalInputTokens || 0);
      totalCacheRead += Number(sum.totalCacheReadTokens || 0);
    }
    const topFile = Array.isArray(pr?.topCostFiles) ? pr.topCostFiles[0] : null;
    if (topFile && (!topDriver || Number(topFile.estimatedCostUsd || 0) > topDriver.spendUsd)) {
      topDriver = {
        label: String(topFile.filePath || 'file'),
        spendUsd: Number(topFile.estimatedCostUsd || 0),
        tokens: Number(topFile.attributedTokens || 0)
      };
    }
  }

  const cacheDenom = totalInput + totalCacheRead;
  const cacheHitPct = cacheDenom > 0 ? Math.round((totalCacheRead / cacheDenom) * 100) : 0;

  const avoidedUsd = Number(ledgerSummary.burnoffAvoidedWriteUSD ?? ledgerSummary.avoidedWriteUSD ?? 0);
  const avoidedTokens = Number(ledgerSummary.burnoffAvoidedWriteTokens ?? ledgerSummary.avoidedWriteTokens ?? 0);
  const interventions = Number(ledgerSummary.buckets?.avoidedWrites?.count ?? ledgerSummary.entryCount ?? 0);

  let resolvedProviderUsage =
    options.providerUsage && typeof options.providerUsage === 'object' ? options.providerUsage : null;
  if (!resolvedProviderUsage && typeof options.providerUsagePath === 'string' && options.providerUsagePath.trim()) {
    try {
      const absUsage = path.resolve(options.providerUsagePath.trim());
      if (fs.existsSync(absUsage)) {
        resolvedProviderUsage = JSON.parse(fs.readFileSync(absUsage, 'utf8'));
      }
    } catch (err) {
      noteSuppressed('ci:team_digest_provider_usage', err);
    }
  }
  const providerVerifiedUsd = Number.isFinite(Number(resolvedProviderUsage?.totalCostUsd))
    ? Number(Number(resolvedProviderUsage.totalCostUsd).toFixed(4))
    : null;
  const providerSource = typeof resolvedProviderUsage?.provider === 'string' ? resolvedProviderUsage.provider : null;

  return {
    ok: true,
    days,
    generatedAt: new Date(nowMs).toISOString(),
    summary: {
      sessions: sessions.length,
      commits: totalCommits,
      totalSpendUsd: Number(totalSpendUsd.toFixed(4)),
      totalTokens,
      cacheHitPct,
      avoidedUsd: Number(avoidedUsd.toFixed(4)),
      avoidedTokens,
      interventions,
      ring0Violations,
      maxPrCostUsd: policy.maxPrCostUsd,
      ...(providerVerifiedUsd !== null ? { providerVerifiedUsd } : {}),
      ...(providerSource ? { providerSource } : {})
    },
    topDriver: topDriver || { label: 'none', spendUsd: 0, tokens: 0 }
  };
}

/**
 * Formats the digest strictly as a 5-line weekly EM summary.
 */
export function formatTeamDigest(digest = {}) {
  const s = digest.summary || {};
  const td = digest.topDriver || { label: 'none', spendUsd: 0, tokens: 0 };
  const days = Number(digest.days ?? 7);
  const lines = [
    `1. Burnoff ${days}d Spend: $${Number(s.totalSpendUsd || 0).toFixed(2)} across ${s.sessions ?? 0} sessions (${s.commits ?? 0} PR commits).`,
    `2. Cache Efficiency: ${s.cacheHitPct ?? 0}% prompt cache hit rate (${((s.totalTokens || 0) / 1000).toFixed(1)}k total tokens).`,
    `3. Top Cost Driver: ${td.label} ($${Number(td.spendUsd || 0).toFixed(2)}, ${((td.tokens || 0) / 1000).toFixed(1)}k tok).`,
    `4. Guard Savings: $${Number(s.avoidedUsd || 0).toFixed(2)} avoided (${((s.avoidedTokens || 0) / 1000).toFixed(1)}k tok across ${s.interventions ?? 0} interventions).`,
    `5. Policy Gate Status: ${s.ring0Violations ?? 0} Ring-0 violations | PR cap <= $${Number(s.maxPrCostUsd ?? 15).toFixed(2)}.`
  ];
  return lines.join('\n') + '\n';
}

export default {
  buildTeamDigest,
  formatTeamDigest
};
