/**
 * @file src/cli/replay.mjs
 * Offline transcript replay (`burnoff replay <transcript>`).
 * Replays recorded Claude Code or Antigravity session tool calls through PreToolUse hooks
 * in an isolated temp state dir and reconciles 6-bucket prompt-cache forensics.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseTranscriptIncremental } from '../storage/jsonl-parser.mjs';
import { isAntigravityTranscriptFile, parseAntigravityTranscript } from '../storage/antigravity-parser.mjs';
import { extractActionFromResult, extractRuleIdFromResult } from '../storage/fire-log.mjs';
import { attributeUncachedTokens, ATTRIBUTION_BUCKETS } from '../config/uncached-attribution.mjs';
import { runPreToolUseHook } from '../guards/pre-tool-engine.mjs';

function buildAttributionCallsFromSteps(steps, sessionId) {
  const calls = [];
  for (let i = 0; i < steps.length; i += 1) {
    const st = steps[i];
    if (!st || typeof st !== 'object') continue;
    const u = st.tokenUsage || st;
    const inTok = Number(u.freshInputTokens ?? u.inputTokens ?? 0);
    const w5m = Number(u.cacheCreationEphemeral5mInputTokens ?? 0);
    const w1h = Number(u.cacheCreationEphemeral1hInputTokens ?? 0);
    const cwTok = Number(u.cacheCreationTokens ?? w5m + w1h);
    const crTok = Number(u.cacheReadTokens ?? 0);
    const outTok = Number(u.outputTokens ?? 0);
    if (inTok + cwTok + crTok + outTok === 0) continue;
    calls.push({
      conv: sessionId,
      idx: st.stepIndex ?? i,
      model: st.model || 'claude-sonnet-5-5',
      freshInputTokens: inTok,
      cacheCreationTokens: cwTok,
      cacheCreationEphemeral5mInputTokens: w5m,
      cacheCreationEphemeral1hInputTokens: w1h,
      cacheReadTokens: crTok,
      outputTokens: outTok,
      createdAt: st.createdAt || null,
      hadCompactionBefore: Boolean(st.hadCompactionBefore),
      hadResumeBefore: Boolean(st.hadResumeBefore),
      isCompactSummary: Boolean(st.isCompactSummary),
      isCompactionBoundary: Boolean(st.isCompactionBoundary),
      isSidechain: Boolean(st.isSidechain),
      entrypoint: st.entrypoint || null,
      shapeHash: st.shapeHash || null,
      cacheTtlTier: st.cacheTtlTier || (w1h > 0 ? '1h' : '5m')
    });
  }
  return calls;
}

function summarizeCacheForensics(steps, sessionId) {
  const calls = buildAttributionCallsFromSteps(steps, sessionId);
  const attr = attributeUncachedTokens(calls);
  const providerUncachedTokens = Number(attr.totalUncachedTokens || 0);
  let attributedBucketSum = 0;
  for (const b of ATTRIBUTION_BUCKETS) {
    attributedBucketSum += Number(attr.buckets?.[b]?.tokens || 0);
  }
  const reconciliationDeltaTokens = Number(
    attr.reconciliationDeltaTokens ?? providerUncachedTokens - attributedBucketSum
  );
  const reconciliationErrorPct =
    providerUncachedTokens > 0
      ? Number(((Math.abs(reconciliationDeltaTokens) / providerUncachedTokens) * 100).toFixed(4))
      : 0;
  return {
    callsAnalyzed: calls.length,
    providerUncachedTokens,
    attributedBucketSum,
    reconciliationDeltaTokens,
    reconciliationErrorPct
  };
}

function estimateVerdictTokensAffected(res) {
  const v = res?.verdict;
  if (!v) return 0;
  for (const cand of [v.savedTokens, v.rawClampedTokens, v.savings?.tokens]) {
    if (Number.isFinite(Number(cand)) && Number(cand) > 0) return Number(cand);
  }
  if (Number.isFinite(Number(v.fileBytes)) && Number.isFinite(Number(v.clampedBytes))) {
    return Math.max(0, Math.round((Number(v.fileBytes) - Number(v.clampedBytes)) / 4));
  }
  if (Number.isFinite(Number(v.originalBytes)) && Number.isFinite(Number(v.clampedBytes))) {
    return Math.max(0, Math.round((Number(v.originalBytes) - Number(v.clampedBytes)) / 4));
  }
  return 0;
}

function recordReplayVerdict(firesByRule, res) {
  const ruleId = extractRuleIdFromResult(res);
  if (!ruleId) return false;
  const action = extractActionFromResult(res, ruleId) || 'advisory';
  const tokens = estimateVerdictTokensAffected(res);
  if (!firesByRule[ruleId]) {
    firesByRule[ruleId] = { fires: 0, block: 0, ask: 0, clamp: 0, advisory: 0, tokensAffected: 0 };
  }
  firesByRule[ruleId].fires += 1;
  if (action in firesByRule[ruleId]) firesByRule[ruleId][action] += 1;
  firesByRule[ruleId].tokensAffected += tokens;
  return true;
}

function replayToolCallsInTempDir({ steps, client, sessionId, cwd, preset }) {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-replay-'));
  const firesByRule = {};
  let toolCallsReplayed = 0;
  let totalFires = 0;
  let totalTokensAffected = 0;
  try {
    for (const step of steps) {
      const toolCalls = Array.isArray(step?.toolCalls) ? step.toolCalls : [];
      for (const tc of toolCalls) {
        if (!tc || !tc.name) continue;
        toolCallsReplayed += 1;
        const event = {
          session_id: sessionId,
          tool_name: tc.name,
          tool_input: tc.args && typeof tc.args === 'object' ? tc.args : {},
          cwd,
          ...(client === 'antigravity' ? { agent_tool_name: tc.name } : {})
        };
        const res = runPreToolUseHook(event, {
          cwd,
          homeDir: tmpHome,
          client,
          persistState: true,
          recordLedger: false,
          preset,
          noCache: true
        });
        if (recordReplayVerdict(firesByRule, res)) {
          totalFires += 1;
          totalTokensAffected += estimateVerdictTokensAffected(res);
        }
      }
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
  return { toolCallsReplayed, totalFires, totalTokensAffected, firesByRule };
}

/**
 * Replays a recorded Claude Code or Antigravity transcript offline against Burnoff's PreToolUse hooks
 * and reconciles prompt-cache uncached attribution buckets.
 * @param {string} transcriptPath
 * @param {{ cwd?: string, preset?: 'core' | 'all', tailBytes?: number }} [options]
 */
export function replayTranscriptSession(transcriptPath, options = {}) {
  if (!transcriptPath || typeof transcriptPath !== 'string') {
    return { ok: false, error: 'Missing transcript path. Usage: burnoff replay <transcript>' };
  }
  const absPath = path.resolve(transcriptPath);
  if (!fs.existsSync(absPath)) {
    return { ok: false, error: `Transcript file not found: ${absPath}` };
  }
  const isAg = isAntigravityTranscriptFile(absPath);
  const parsed = isAg
    ? parseAntigravityTranscript(absPath, { tailBytes: options.tailBytes })
    : parseTranscriptIncremental(absPath, { readOnly: true, tailBytes: options.tailBytes });
  const client = isAg ? 'antigravity' : 'claude-code';
  const sessionId = parsed?.sessionId || path.basename(absPath, '.jsonl');
  const steps = Array.isArray(parsed?.steps) ? parsed.steps : [];
  const replayCwd = options.cwd || parsed?.workspacePath || path.dirname(absPath);
  const preset = String(options.preset || 'core').toLowerCase() === 'all' ? 'all' : 'core';

  const replayStats = replayToolCallsInTempDir({ steps, client, sessionId, cwd: replayCwd, preset });
  const cacheForensicsReconciliation = summarizeCacheForensics(steps, sessionId);

  return {
    ok: true,
    format: 'burnoff-replay/v1',
    filePath: absPath,
    client,
    clientVersion: parsed?.parseCoverage?.clientVersion || null,
    preset,
    transcriptSteps: steps.length,
    ...replayStats,
    cacheForensicsReconciliation,
    parseCoverage: parsed?.parseCoverage || null
  };
}

/**
 * Formats a `replayTranscriptSession()` report for terminal display.
 */
export function formatReplayReport(report = {}) {
  if (!report.ok) return `Burnoff replay error: ${report.error || 'failed'}\n`;
  const rec = report.cacheForensicsReconciliation || {};
  const lines = [
    `Burnoff Offline Replay (${report.client}${report.clientVersion ? ` v${report.clientVersion}` : ''}, preset=${report.preset})`,
    `  Steps / Calls   : ${report.transcriptSteps ?? 0} steps, ${report.toolCallsReplayed ?? 0} tool calls replayed`,
    `  Hook Fires      : ${report.totalFires ?? 0} total (${Number(report.totalTokensAffected || 0).toLocaleString('en-US')} est. tok affected)`,
    `  Cache Forensics : ${rec.providerUncachedTokens ?? 0} uncached tok, 6-bucket sum=${rec.attributedBucketSum ?? 0}, delta=${rec.reconciliationDeltaTokens ?? 0} (${rec.reconciliationErrorPct ?? 0}% error)`
  ];
  const entries = Object.entries(report.firesByRule || {});
  if (entries.length > 0) {
    lines.push('  Rules Triggered :');
    for (const [ruleId, info] of entries) {
      lines.push(`    - ${ruleId}: ${info.fires} fire(s) (tok=${info.tokensAffected})`);
    }
  }
  return `${lines.join('\n')}\n`;
}
