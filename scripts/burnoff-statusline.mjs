#!/usr/bin/env node
/**
 * @file scripts/burnoff-statusline.mjs
 * Zero-dependency, fail-silent status-line renderer for Claude Code `settings.json` `"statusLine"`.
 * Summarizes Burnoff ledger savings + guard interventions alongside live stdin context metrics.
 */

import fs from 'node:fs';
import { readLedgerSummary } from '../src/storage/ledger.mjs';
import { readBreakerStateSnapshot } from '../src/guards/loop-breaker.mjs';
import { normalizeCacheTokenAccounting } from '../src/config/uncached-attribution.mjs';
import { resolveModelRateCard } from '../src/config/pricing.mjs';
import { loadBurnoffPolicy } from '../src/config/policy.mjs';
import { resolveEffectiveMode } from '../src/config/mode.mjs';
import { isOpenAiModel } from '../src/guards/prefix-guard.mjs';
import { readWorkspaceControlState } from '../src/guards/snooze.mjs';
import { readUnreadCoachTipCount } from '../src/cli/tips.mjs';
import { readTrackedSpendSnapshot } from '../src/guards/spend-tracker.mjs';
import { isCliEntrypoint } from '../hooks/hook-io.mjs';
import { noteSuppressed } from '../src/storage/diagnostics.mjs';

const ANTIGRAVITY_BINARY_CLAMP_TOKENS = 256_000;
const ANTIGRAVITY_CLAMP_WARN_PCT = 0.8;

function formatCompactTokens(tokens = 0) {
  const n = Math.max(0, Number(tokens || 0));
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function formatUsd(usd = 0) {
  const n = Math.max(0, Number(usd || 0));
  return `$${n.toFixed(2)}`;
}

function readLedgerSegment(cwd, homeDir, options) {
  let summary = null;
  try {
    summary = readLedgerSummary({
      cwd,
      homeDir,
      windowDays: options.windowDays ?? 7,
      nowMs: options.nowMs
    });
  } catch (err) {
    noteSuppressed('scripts:statusline_ledger_summary', err);
  }
  const savedTokens = Number(summary?.totalSavedTokens || 0);
  const savedUsd = Number(summary?.totalSavedUSD || 0);
  const guardCount = Number(summary?.categories?.loopAndReadGuarded?.count || 0);
  const savedSeg =
    savedUsd >= 0.1
      ? `7d saved: ${formatCompactTokens(savedTokens)} tok (${formatUsd(savedUsd)})`
      : `7d saved: ${formatCompactTokens(savedTokens)} tok`;
  return { savedSeg, guardCount };
}

function firstDefined(values) {
  return values.find((v) => v !== null && v !== undefined);
}

function extractUsageAndContext(payload, telemetryOpt, options) {
  const usedPct = Number(payload.context_window?.used_percentage);
  const modelId = String(
    firstDefined([payload.model?.id, payload.model?.display_name, payload.model, telemetryOpt.model, ''])
  );
  const usageObj =
    firstDefined([payload.context_window?.current_usage, payload.usage, payload.token_usage, telemetryOpt.usage]) ||
    null;
  const acct = usageObj && typeof usageObj === 'object' ? normalizeCacheTokenAccounting(usageObj, modelId) : null;
  const isGemini4 = /gemini[-\s]?4/i.test(modelId);
  const explicitClient = String(firstDefined([options.client, payload.client, payload.harness, ''])).toLowerCase();
  const isAntigravity =
    explicitClient === 'antigravity' ||
    Boolean(payload.antigravity) ||
    Number(payload.context_window?.binary_clamp_tokens) === ANTIGRAVITY_BINARY_CLAMP_TOKENS ||
    (isGemini4 && acct?.accounting === 'gemini_inclusive');
  const explicitPrompt = Number(
    firstDefined([usageObj?.promptTokens, usageObj?.prompt_tokens, usageObj?.totalPromptTokens, 0])
  );
  const acctOrExplicit = Math.max(
    Number(acct?.totalPrompt || 0),
    Number.isFinite(explicitPrompt) && explicitPrompt > 0 ? explicitPrompt : 0
  );
  const contextTokens =
    acctOrExplicit ||
    Number(
      firstDefined([
        payload.context_window?.current_tokens,
        payload.context_window?.used_tokens,
        telemetryOpt.contextTokens,
        0
      ])
    );
  return { usedPct, modelId, usageObj, acct, isGemini4, isAntigravity, contextTokens };
}

function appendCacheAndCliffSegments(parts, payload, telemetryOpt, ctx) {
  const { usedPct, modelId, acct, isGemini4, isAntigravity, contextTokens } = ctx;
  if (Number.isFinite(usedPct) && usedPct >= 0) parts.push(`ctx: ${Math.round(usedPct)}%`);

  if (acct && acct.hitRate !== null && acct.totalPrompt > 0) {
    parts.push(`hit: ${Math.round(acct.hitRate * 100)}%`);
  } else {
    const rawHitPct = firstDefined([telemetryOpt.cacheHitPct, payload.cache_hit_pct, payload.cacheHitPct]);
    const hitPct = rawHitPct === undefined ? NaN : Number(rawHitPct);
    if (Number.isFinite(hitPct) && hitPct >= 0 && hitPct <= 100) parts.push(`hit: ${Math.round(hitPct)}%`);
  }

  const clampThreshold = ANTIGRAVITY_BINARY_CLAMP_TOKENS * ANTIGRAVITY_CLAMP_WARN_PCT;
  if (isGemini4 && isAntigravity && Number.isFinite(contextTokens) && contextTokens >= clampThreshold) {
    parts.push(`clamp: ${Math.round(contextTokens / 1000)}k/256k`);
  }

  const cliffThreshold = modelId
    ? Number(resolveModelRateCard({ model: modelId, promptTokens: contextTokens })?.cliffThresholdTokens || 0)
    : 0;
  if (cliffThreshold > 0 && Number.isFinite(contextTokens) && contextTokens >= Math.floor(cliffThreshold * 0.9)) {
    const crossedTag = contextTokens > cliffThreshold ? ' 2x!' : '!';
    parts.push(`cliff: ${Math.round(contextTokens / 1000)}k/${Math.round(cliffThreshold / 1000)}k${crossedTag}`);
  }

  const sessionCost = Number(payload.cost?.total_cost_usd);
  if (Number.isFinite(sessionCost) && sessionCost > 0) parts.push(`sess: ${formatUsd(sessionCost)}`);
}

function appendPerfSegments(parts, telemetryOpt, payload) {
  const ttftMs = Number(
    firstDefined([
      telemetryOpt.medianTtftMs,
      telemetryOpt.ttftMs,
      telemetryOpt.ttft_ms,
      payload.ttft_ms,
      payload.ttftMs
    ])
  );
  if (Number.isFinite(ttftMs) && ttftMs > 0) {
    const ttftLabel = ttftMs >= 1000 ? `${(ttftMs / 1000).toFixed(1)}s` : `${Math.round(ttftMs)}ms`;
    parts.push(`ttft: ${ttftLabel}`);
  }

  const tokensPerSec = Number(
    firstDefined([
      telemetryOpt.medianTokensPerSec,
      telemetryOpt.tokensPerSec,
      telemetryOpt.tokens_per_sec,
      payload.tokens_per_sec,
      payload.tokensPerSec
    ])
  );
  if (Number.isFinite(tokensPerSec) && tokensPerSec > 0) {
    parts.push(`${tokensPerSec.toFixed(1)} tok/s`);
  }
}

function appendBreakerSegments(parts, snap, ctx, options, payload, nowMs) {
  const lastTurnAtMs = Number(snap.lastTurnAtMs || 0);
  if (Number.isFinite(lastTurnAtMs) && lastTurnAtMs > 0) {
    const ttlTier = String(options.cacheTtlTier || payload.cacheTtlTier || snap.cacheTtlTier || '5m').toLowerCase();
    const effectiveTtlMs = ttlTier === '1h' ? 60 * 60 * 1000 : 5 * 60 * 1000;
    const remMs = effectiveTtlMs - Math.max(0, nowMs - lastTurnAtMs);
    if (remMs <= 0) {
      parts.push('ttl: COLD');
    } else {
      const totalSec = Math.ceil(remMs / 1000);
      parts.push(`ttl: ${Math.floor(totalSec / 60)}m${String(totalSec % 60).padStart(2, '0')}s`);
    }
  }
  if (Number(snap.mcpCallsTotal || 0) === 0 && Number(snap.nonMcpTurnCount || 0) >= 5) {
    parts.push('mcp: idle');
  }
  if (isOpenAiModel(ctx.modelId) && Array.isArray(snap.recentOpenAiInputEvents)) {
    const rollingTpm = snap.recentOpenAiInputEvents
      .filter((e) => e && Number.isFinite(Number(e.ts)) && nowMs - Number(e.ts) <= 60_000)
      .reduce((sum, e) => sum + Math.max(0, Number(e.tokens || 0)), 0);
    if (rollingTpm >= 150_000) parts.push(`tpm: ${Math.round(rollingTpm / 1000)}k/m!`);
  }
  const totalInTok = Number(payload.context_window?.total_input_tokens ?? ctx.contextTokens ?? 0);
  if (
    Number(snap.lastGitCommitAtMs || 0) > 0 &&
    ((Number.isFinite(ctx.usedPct) && ctx.usedPct >= 20) || totalInTok >= 25_000)
  ) {
    parts.push('hint: /clear');
  }
}

function appendThinkingAndPauseSegments(parts, usageObj, telemetryOpt, snap, ctxMeta) {
  const thinkTok = Number(
    firstDefined([
      usageObj?.thinking_tokens,
      usageObj?.thinkingTokens,
      usageObj?.reasoning_tokens,
      usageObj?.reasoningTokens,
      telemetryOpt.thinkingTokens,
      snap?.lastThinkingTokens,
      0
    ])
  );
  if (Number.isFinite(thinkTok) && thinkTok >= 4000) {
    parts.push(`think: ${formatCompactTokens(thinkTok)}`);
  }
  const pause = ctxMeta.softPause;
  if (pause?.active && pause.remainingMs > 0) {
    parts.push(`PAUSED ${Math.max(1, Math.ceil(pause.remainingMs / 60000))}m`);
  }
}

function readControlAndMode(cwd, homeDir, client, nowMs, options) {
  let controlState = null;
  try {
    controlState = readWorkspaceControlState({ nowMs }, { cwd, homeDir, client });
  } catch (err) {
    noteSuppressed('scripts:statusline_control_state', err);
  }
  let policy = null;
  let mode = options.effectiveMode || '';
  try {
    policy = options.policy || loadBurnoffPolicy(cwd);
  } catch (err) {
    noteSuppressed('scripts:statusline_policy', err);
  }
  if (!mode) {
    try {
      mode = resolveEffectiveMode({ policy, snoozeDoc: controlState?.doc ?? null, env: options.env }).mode;
    } catch (err) {
      noteSuppressed('scripts:statusline_mode', err);
      mode = 'coach';
    }
  }
  return { controlState, policy, mode: mode || 'coach' };
}

function formatBudgetLimit(tokens) {
  const n = Math.max(0, Number(tokens || 0));
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (n >= 1_000) {
    const k = n / 1_000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}k`;
  }
  return String(Math.round(n));
}

function buildBudgetShareSegment({ policy, cwd, homeDir, sessionId, nowMs, stateDir, dailySpendPath }) {
  const budget = policy?.budget || {};
  const maxDaily = Number(budget.maxDailyTokens ?? budget.perUserDailyTokens ?? 0);
  const maxSession = Number(budget.maxSessionTokens ?? 0);
  if (!(maxDaily > 0) && !(maxSession > 0)) return '';
  const snap = readTrackedSpendSnapshot({
    sessionId: sessionId || 'default',
    cwd,
    homeDir,
    nowMs,
    stateDir,
    dailySpendPath
  });
  if (maxDaily > 0) {
    const pct = Math.max(0, Math.round((snap.dailyTokens / maxDaily) * 100));
    return `today about ${pct}% of ${formatBudgetLimit(maxDaily)}`;
  }
  const pct = Math.max(0, Math.round((snap.sessionTokens / maxSession) * 100));
  return `session about ${pct}% of ${formatBudgetLimit(maxSession)}`;
}

function resolveStatusColorSupport(options = {}) {
  const env = options.env ?? process.env;
  if (env && env.NO_COLOR !== undefined && String(env.NO_COLOR) !== '') return false;
  return options.color !== undefined ? Boolean(options.color) : Boolean(process.stdout?.isTTY);
}

function buildContextBarSegment(ctx) {
  const hasCtx = ctx.contextTokens > 0 || (Number.isFinite(ctx.usedPct) && ctx.usedPct >= 0);
  if (!hasCtx) return '';
  const card = resolveModelRateCard({ model: ctx.modelId || '', promptTokens: ctx.contextTokens || 0 });
  const ceiling = Number(card?.contextCeiling) > 0 ? Number(card.contextCeiling) : 200_000;
  const softCeiling =
    Number(card?.operationalSoftCeiling) > 0 ? Number(card.operationalSoftCeiling) : Math.round(ceiling * 0.8);
  const fillRatio = ctx.contextTokens > 0 ? Math.min(1, ctx.contextTokens / ceiling) : Math.min(1, ctx.usedPct / 100);
  const filled = Math.max(0, Math.min(10, Math.round(fillRatio * 10)));
  const cachedTok = Number(ctx.acct?.cacheRead || 0);
  const solidCap =
    ctx.contextTokens > 0 && cachedTok > 0
      ? Math.round((Math.min(cachedTok, ctx.contextTokens) / ceiling) * 10)
      : Math.max(1, Math.min(10, Math.round((softCeiling / ceiling) * 10)));
  const solid = Math.min(filled, Math.max(0, solidCap));
  const bar = '▓'.repeat(solid) + '▒'.repeat(Math.max(0, filled - solid)) + '░'.repeat(10 - filled);
  const sizeLabel =
    ctx.contextTokens > 0
      ? ctx.contextTokens >= 1000
        ? `${Math.round(ctx.contextTokens / 1000)}k`
        : String(Math.round(ctx.contextTokens))
      : `${Math.round(ctx.usedPct)}%`;
  return `${bar} ${sizeLabel}`;
}

function formatModeAndContextPrefix({ mode, ctx, options, unreadTips }) {
  const rawBadge = `[${String(mode || 'coach').toUpperCase()}]`;
  const useColor = resolveStatusColorSupport(options);
  const colorCode = mode === 'off' ? '2' : mode === 'auto' ? '32' : '36';
  const badge = useColor ? `\x1b[${colorCode}m${rawBadge}\x1b[0m` : rawBadge;
  const tipSeg = unreadTips > 0 ? `${unreadTips} new ${unreadTips === 1 ? 'tip' : 'tips'}` : '';
  const barSeg = buildContextBarSegment(ctx);
  return { badge, tipSeg, barSeg };
}

function buildStatusPrefixParts({ mode, ctx, options, policy, cwd, homeDir, sessionId, nowMs, savedSeg, guardCount }) {
  const unreadTips = readUnreadCoachTipCount({ cwd, homeDir, stateDir: options.stateDir, sessionId });
  const { badge, tipSeg, barSeg } = formatModeAndContextPrefix({ mode, ctx, options, unreadTips });
  const budgetSeg = buildBudgetShareSegment({
    policy,
    cwd,
    homeDir,
    sessionId,
    nowMs,
    stateDir: options.stateDir,
    dailySpendPath: options.dailySpendPath
  });
  const head = [badge, tipSeg, barSeg].filter(Boolean).join(' ');
  const parts = barSeg || tipSeg ? [head] : [`${badge} burnoff`];
  if (budgetSeg) parts.push(budgetSeg);
  if (barSeg || tipSeg) parts.push('burnoff');
  parts.push(savedSeg, `guards: ${guardCount}`);
  return parts;
}

/**
 * Renders a single compact terminal status line from Claude Code stdin JSON + Burnoff ledger.
 */
export function renderBurnoffStatusLine(inputJson = {}, options = {}) {
  /** @type {Record<string, any>} */
  const payload = inputJson && typeof inputJson === 'object' ? inputJson : {};
  const cwd = options.cwd || payload.workspace?.current_dir || payload.cwd || process.cwd();
  const homeDir = options.homeDir;
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const sessionId = String(payload.session_id || payload.sessionId || options.sessionId || '').trim();
  const { savedSeg, guardCount } = readLedgerSegment(cwd, homeDir, options);
  const telemetryOpt = options.telemetry || payload.telemetry || payload.metrics || {};
  const ctx = extractUsageAndContext(payload, telemetryOpt, options);
  const { controlState, policy, mode } = readControlAndMode(cwd, homeDir, options.client, nowMs, options);
  const parts = buildStatusPrefixParts({
    mode,
    ctx,
    options,
    policy,
    cwd,
    homeDir,
    sessionId,
    nowMs,
    savedSeg,
    guardCount
  });

  appendCacheAndCliffSegments(parts, payload, telemetryOpt, ctx);
  appendPerfSegments(parts, telemetryOpt, payload);

  let snap = null;
  if (sessionId) {
    try {
      snap = readBreakerStateSnapshot(sessionId, { cwd, homeDir, client: options.client });
    } catch {
      snap = null; // ignore: missing/unreadable breaker snapshot omits runtime badges
    }
    if (snap && typeof snap === 'object') appendBreakerSegments(parts, snap, ctx, options, payload, nowMs);
  }

  appendThinkingAndPauseSegments(parts, ctx.usageObj, telemetryOpt, snap, {
    softPause: controlState?.softPause ?? null
  });
  return parts.join(' | ');
}

function readStdinSyncSafe() {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    if (!raw) return {};
    return JSON.parse(raw);
  } catch (err) {
    noteSuppressed('scripts:statusline_read_stdin', err);
    return {};
  }
}

if (isCliEntrypoint(import.meta.url)) {
  const stdinPayload = readStdinSyncSafe();
  process.stdout.write(`${renderBurnoffStatusLine(stdinPayload)}\n`);
}

export default {
  renderBurnoffStatusLine
};
