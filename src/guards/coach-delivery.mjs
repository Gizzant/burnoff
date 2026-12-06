/**
 * @file src/guards/coach-delivery.mjs
 * User-only Coach tip delivery, session/cooldown limits, and Antigravity/Claude formatting.
 * Zero extra file reads on silent hooks; writes breaker state only when a tip is actually shown.
 */

import { noteSuppressed } from '../storage/diagnostics.mjs';
import { formatCoachTipMessage, mapRuleToCoachTip } from './coach-tips.mjs';
import { updateBreakerStateAtomicSync } from './loop-breaker.mjs';

export const COACH_DELIVERY_CHANNEL = 'origin'; // 'origin' | 'stop'
export const COACH_TIP_COOLDOWN_MS = 5 * 60 * 1000;

function extractVerdictTokenEstimate(verdict = {}) {
  const candidates = [
    verdict.estTokens,
    verdict.rawClampedTokens,
    verdict.savedTokens,
    verdict.savings?.tokens,
    verdict.fileBytes ? Math.ceil(Number(verdict.fileBytes) / 4) : 0
  ];
  for (const val of candidates) {
    const n = Number(val);
    if (Number.isFinite(n) && n > 0) return Math.round(n);
  }
  const m = typeof verdict.reason === 'string' ? verdict.reason.match(/~(\d[\d,]*)\s+est\.\s+tok/i) : null;
  if (m && m[1]) {
    const parsed = Number(m[1].replace(/,/g, ''));
    if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
  }
  return 0;
}

/**
 * Extracts `{ tipId, values, estTokens, tipCount }` from a fired hook verdict, or `{ tipId: null }` when unmapped.
 */
export function extractCoachTipContext({ verdict = null, rawPath = '', command = '' } = {}) {
  if (!verdict || typeof verdict !== 'object') {
    return { tipId: null, values: {}, estTokens: 0, tipCount: 0 };
  }
  const tipId = mapRuleToCoachTip(verdict.detectorId || verdict.ruleId, verdict.subType);
  if (!tipId) {
    return { tipId: null, values: {}, estTokens: 0, tipCount: 0 };
  }
  const estTokens = extractVerdictTokenEstimate(verdict);
  const rawCount = Number(verdict.consecutiveFailures ?? verdict.editCount ?? verdict.tipCount ?? 0);
  const tipCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.round(rawCount) : 0;
  const file = String(verdict.targetFilePath || verdict.filePath || verdict.fileKey || rawPath || command || '');
  const displayTokens = tipId === 'output-too-long' && estTokens <= 0 ? 4000 : estTokens;
  return {
    tipId,
    estTokens,
    tipCount,
    values: {
      file,
      N: displayTokens,
      k: tipCount || 3
    }
  };
}

function persistShownCoachTipState(sessionId, tipId, nowMs, cwdOptions) {
  try {
    updateBreakerStateAtomicSync(
      sessionId,
      (cur) => {
        const base = cur && typeof cur === 'object' ? { ...cur } : {};
        const prev = base.coachTips && typeof base.coachTips === 'object' ? base.coachTips : {};
        const prevIds = Array.isArray(prev.shownTipIds) ? prev.shownTipIds : [];
        const shownTipIds = prevIds.includes(tipId) ? prevIds : [...prevIds, tipId].slice(-32);
        return {
          schemaVersion: '1.0.0',
          ...base,
          sessionId,
          coachTips: {
            shownTipIds,
            lastShownAtMs: nowMs
          },
          updatedAt: nowMs
        };
      },
      cwdOptions
    );
  } catch (err) {
    noteSuppressed('guards:coach_tip_state_write', err);
  }
}

/**
 * Resolves whether a mapped Coach tip should be shown right now (respecting 1/tip/session,
 * 5-minute cooldown, and Antigravity silent hook rules) without reading any extra files.
 * @param {{
 *   tipId?: string | null,
 *   values?: Record<string, any>,
 *   client?: string,
 *   sessionId?: string,
 *   cwd?: string,
 *   priorSnap?: Record<string, any> | null,
 *   shouldPersistState?: boolean,
 *   nowMs?: number,
 *   cwdOptions?: Record<string, any>
 * }} [params]
 */
export function resolveCoachTipDecision({
  tipId = null,
  values = {},
  client = 'claude-code',
  sessionId = 'default',
  cwd = '',
  priorSnap = null,
  shouldPersistState = true,
  nowMs = Date.now(),
  cwdOptions = {}
} = {}) {
  if (!tipId) {
    return { tipId: null, shown: false, message: null };
  }
  const message = formatCoachTipMessage(tipId, values, { cwd });
  if (!message) {
    return { tipId: null, shown: false, message: null };
  }
  if (client === 'antigravity') {
    return { tipId, shown: false, message };
  }

  const coachTips = priorSnap?.coachTips && typeof priorSnap.coachTips === 'object' ? priorSnap.coachTips : {};
  const shownIds = Array.isArray(coachTips.shownTipIds) ? coachTips.shownTipIds : [];
  const lastShownAtMs = Number(coachTips.lastShownAtMs || 0);
  const inCooldown = lastShownAtMs > 0 && nowMs - lastShownAtMs < COACH_TIP_COOLDOWN_MS;
  if (shownIds.includes(tipId) || inCooldown) {
    return { tipId, shown: false, message };
  }

  if (shouldPersistState) {
    persistShownCoachTipState(sessionId, tipId, nowMs, cwdOptions);
  }
  return { tipId, shown: true, message };
}

/**
 * Formats user-only Coach hook output for Claude Code (`systemMessage` only) or Antigravity (plain allow).
 */
export function renderCoachHookOutput({ client = 'claude-code', message = null, shown = false } = {}) {
  if (client === 'antigravity') {
    return { exitCode: 0, stdout: JSON.stringify({ decision: 'allow' }), stderr: '' };
  }
  if (shown && message) {
    return { exitCode: 0, stdout: JSON.stringify({ systemMessage: message }), stderr: '' };
  }
  return { exitCode: 0, stdout: '', stderr: '' };
}

export default {
  COACH_DELIVERY_CHANNEL,
  COACH_TIP_COOLDOWN_MS,
  extractCoachTipContext,
  renderCoachHookOutput,
  resolveCoachTipDecision
};
