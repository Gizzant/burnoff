/**
 * @file src/cli/audit.mjs
 * Claude Code JSONL transcript auditor (`burnoff audit`).
 * Discovers `~/.claude/projects/*.jsonl`, parses via `parseTranscriptIncremental()`,
 * and calculates per-session & aggregate token/USD spend and pricing-cliff hits.
 */

import path from 'node:path';
import { getHomeDir } from '../config/paths.mjs';
import { calculateTurnCostUSD } from '../config/loader.mjs';
import {
  discoverClaudeCodeSessions,
  parseTranscriptIncremental
} from '../storage/jsonl-parser.mjs';
import { getSavedQuotaReceiptSummary } from '../storage/ledger.mjs';

function summarizeParsedSession(meta, parsed, options = {}) {
  const steps = Array.isArray(parsed?.steps) ? parsed.steps : [];
  let inputTokens = 0;
  let cacheWriteTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let estimatedCostUsd = 0;
  let cliffTurns = 0;
  let unknownModelTurns = 0;
  let lastModel = 'claude-sonnet-5-5';

  for (const step of steps) {
    const u = step?.tokenUsage || step || {};
    const inTok = Number(u.freshInputTokens ?? u.inputTokens ?? 0);
    const w5m = Number(u.cacheCreationEphemeral5mInputTokens ?? 0);
    const w1h = Number(u.cacheCreationEphemeral1hInputTokens ?? 0);
    const cwTok = Number(u.cacheCreationTokens ?? w5m + w1h ?? 0);
    const crTok = Number(u.cacheReadTokens ?? 0);
    const outTok = Number(u.outputTokens ?? 0);
    const thinkTok = Number(u.thinkingTokens ?? 0);
    if (inTok + cwTok + crTok + outTok + thinkTok === 0) continue;

    if (step.model) lastModel = step.model;
    const costRes = calculateTurnCostUSD(
      {
        model: step.model || lastModel,
        inputTokens: inTok,
        cacheWrite5mTokens: w5m,
        cacheWrite1hTokens: w1h,
        cacheWriteTokens: cwTok,
        cacheReadTokens: crTok,
        outputTokens: outTok,
        thinkingTokens: thinkTok
      },
      options
    );

    inputTokens += inTok;
    cacheWriteTokens += cwTok;
    cacheReadTokens += crTok;
    outputTokens += outTok;
    thinkingTokens += thinkTok;

    if (costRes.unknownModel) {
      unknownModelTurns += 1;
    } else {
      estimatedCostUsd += Number(costRes.costsUSD.totalActualSpendUSD || 0);
      if (costRes.cliffTriggered) cliffTurns += 1;
    }
  }

  const totalTokens = inputTokens + cacheWriteTokens + cacheReadTokens + outputTokens + thinkingTokens;
  const cacheDenom = inputTokens + cacheWriteTokens + cacheReadTokens;
  const cacheHitPct = cacheDenom > 0 ? Math.round((cacheReadTokens / cacheDenom) * 100) : 0;

  return {
    sessionId: meta.sessionId || path.basename(meta.filePath || 'session.jsonl', '.jsonl'),
    fileName: path.basename(meta.filePath || ''),
    projectSlug: meta.projectSlug || '',
    sessionTitle: parsed?.sessionTitle || '',
    modelId: lastModel,
    turns: steps.length,
    inputTokens,
    cacheWriteTokens,
    cacheReadTokens,
    outputTokens,
    thinkingTokens,
    totalTokens,
    cacheHitPct,
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(4)),
    cliffTurns,
    unknownModelTurns,
    rewindBranches: Array.isArray(parsed?.claudeDag?.rewindBranches)
      ? parsed.claudeDag.rewindBranches.length
      : 0,
    mtimeMs: meta.mtimeMs || 0
  };
}

/**
 * Audits local Claude Code JSONL transcripts (or a single `--session <path>` file).
 */
export function auditClaudeSessions(options = {}) {
  const homeDir = options.homeDir || getHomeDir();
  const limit = Math.max(1, Number(options.limit ?? 20));
  const candidates = options.sessionPath
    ? [
        {
          filePath: path.resolve(options.sessionPath),
          sessionId: path.basename(options.sessionPath, '.jsonl'),
          projectSlug: '',
          mtimeMs: 0
        }
      ]
    : discoverClaudeCodeSessions(homeDir, options).slice(0, limit);

  const sessions = [];
  for (const meta of candidates) {
    const parsed = parseTranscriptIncremental(meta.filePath, {
      homeDir,
      tailBytes: options.tailBytes
    });
    sessions.push(summarizeParsedSession(meta, parsed, options));
  }

  const totals = sessions.reduce(
    (acc, s) => {
      acc.sessions += 1;
      acc.turns += s.turns;
      acc.inputTokens += s.inputTokens;
      acc.cacheWriteTokens += s.cacheWriteTokens;
      acc.cacheReadTokens += s.cacheReadTokens;
      acc.outputTokens += s.outputTokens;
      acc.thinkingTokens += s.thinkingTokens;
      acc.totalTokens += s.totalTokens;
      acc.estimatedCostUsd = Number((acc.estimatedCostUsd + s.estimatedCostUsd).toFixed(4));
      acc.cliffTurns += s.cliffTurns;
      acc.rewindBranches += s.rewindBranches;
      return acc;
    },
    {
      sessions: 0,
      turns: 0,
      inputTokens: 0,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      totalTokens: 0,
      cacheHitPct: 0,
      estimatedCostUsd: 0,
      cliffTurns: 0,
      rewindBranches: 0
    }
  );
  const denom = totals.inputTokens + totals.cacheWriteTokens + totals.cacheReadTokens;
  totals.cacheHitPct = denom > 0 ? Math.round((totals.cacheReadTokens / denom) * 100) : 0;

  const ledger = getSavedQuotaReceiptSummary({ homeDir });

  return {
    ok: true,
    totals,
    ledger: {
      avoidedWriteUSD: ledger.burnoffAvoidedWriteUSD,
      avoidedWriteTokens: ledger.burnoffAvoidedWriteTokens,
      platformCacheUSD: ledger.platformCacheDiscountUSD
    },
    sessions
  };
}

/**
 * Formats an `auditClaudeSessions()` report for terminal output.
 */
export function formatAuditReport(report = {}) {
  const t = report.totals || {};
  const lines = [
    `Burnoff Claude Code Session Audit (${t.sessions ?? 0} sessions, ${t.turns ?? 0} steps)`,
    `  Total Tokens   : ${(t.totalTokens ?? 0).toLocaleString('en-US')} (cache hit ${t.cacheHitPct ?? 0}%)`,
    `  Estimated Cost : $${Number(t.estimatedCostUsd || 0).toFixed(4)} | 200k-cliff turns=${t.cliffTurns ?? 0} | rewind branches=${t.rewindBranches ?? 0}`,
    `  Guard Savings  : $${Number(report.ledger?.avoidedWriteUSD || 0).toFixed(4)} avoided (${(report.ledger?.avoidedWriteTokens || 0).toLocaleString('en-US')} tok)`
  ];
  if (Array.isArray(report.sessions) && report.sessions.length > 0) {
    lines.push('', '  Recent Sessions:');
    for (const s of report.sessions.slice(0, 10)) {
      const title = s.sessionTitle ? ` "${s.sessionTitle.slice(0, 36)}"` : '';
      lines.push(
        `    - ${s.sessionId.slice(0, 16)} | ${s.turns} steps | ${(s.totalTokens / 1000).toFixed(1)}k tok | ${s.cacheHitPct}% hit | $${s.estimatedCostUsd.toFixed(4)}${title}`
      );
    }
  }
  return lines.join('\n') + '\n';
}

export default {
  auditClaudeSessions,
  formatAuditReport
};
