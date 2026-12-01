/**
 * @file src/guards/rules/det-09-edit-thrash.mjs
 * `DET-09`: Same-file rapid edit-thrash breaker between verification runs.
 */

import path from 'node:path';
import {
  EDIT_WRITE_SCOPE_LOCK_REGEX,
  EDIT_WRITE_TOOL_RE,
  GUARD_DETECTOR_DEFAULTS,
  isExemptMcpConfigFile,
  normalizeEditThrashPath,
  pick2,
  resolveGuardDecision
} from './edit-guard-utils.mjs';

export { normalizeEditThrashPath };

/**
 * DET-09: Same-File Rapid Edit-Thrash Breaker.
 */
export function evaluateDet09EditThrash(params = {}) {
  const toolName = String(params.toolName || '');
  const filePath = String(params.filePath || '').trim();
  const basePass = {
    detectorId: 'DET-09',
    triggered: false,
    decision: 'allow',
    subType: null,
    editCount: 0,
    maxEditsPerFile: Number(params.maxEditsPerFile ?? GUARD_DETECTOR_DEFAULTS.det09MaxEditsPerFile),
    windowSec: Number(params.windowSec ?? GUARD_DETECTOR_DEFAULTS.det09WindowSec),
    fileKey: '',
    reason: null,
    additionalContext: null
  };

  if (!filePath || !EDIT_WRITE_TOOL_RE.test(toolName) || isExemptMcpConfigFile(filePath)) {
    return basePass;
  }

  const guardMode = params.mode ?? params.flightMode ?? 'guard';
  const resolvedDecision = resolveGuardDecision(params.action ?? GUARD_DETECTOR_DEFAULTS.det09Action, guardMode);
  if (resolvedDecision === 'allow') {
    return basePass;
  }

  const nowMs = Number.isFinite(Number(params.nowMs)) ? Number(params.nowMs) : Date.now();
  const maxEditsPerFile = Math.max(1, Number(params.maxEditsPerFile ?? GUARD_DETECTOR_DEFAULTS.det09MaxEditsPerFile));
  const windowSec = Math.max(10, Number(params.windowSec ?? GUARD_DETECTOR_DEFAULTS.det09WindowSec));
  const windowStartMs = nowMs - windowSec * 1000;

  const fileKey = normalizeEditThrashPath(filePath, params.cwd);
  const historyObj =
    params.editThrashHistory && typeof params.editThrashHistory === 'object' ? params.editThrashHistory : {};
  const priorTimestamps = Array.isArray(historyObj[fileKey]) ? historyObj[fileKey] : [];
  const activeTimestamps = priorTimestamps
    .map((ts) => Number(ts))
    .filter((ts) => Number.isFinite(ts) && ts >= windowStartMs && ts <= nowMs);
  const editCount = activeTimestamps.length + 1;

  if (editCount <= maxEditsPerFile) {
    return {
      ...basePass,
      editCount,
      maxEditsPerFile,
      windowSec,
      fileKey
    };
  }

  const reason =
    `[Burnoff DET-09 Edit-Thrash Breaker] Edit #${editCount} to "${path.basename(filePath)}" within ${windowSec}s ` +
    `(cap: ${maxEditsPerFile}) without a passing verification run. Run tests/build to verify your current state or consolidate remaining edits.`;
  const finalDecision = resolvedDecision === 'advisory' ? 'allow' : resolvedDecision;

  return {
    detectorId: 'DET-09',
    triggered: true,
    decision: finalDecision,
    subType: 'SAME_FILE_EDIT_THRASH',
    editCount,
    maxEditsPerFile,
    windowSec,
    fileKey,
    reason,
    additionalContext: finalDecision === 'allow' ? reason : null
  };
}

/** @type {import('../../types.mjs').Rule} */
export const det09EditThrash = {
  id: 'DET-09',
  hook: 'PreToolUse',
  stage: 'loop_and_edit',
  tools: EDIT_WRITE_SCOPE_LOCK_REGEX,
  domain: 'loop',
  category: 'edit_thrash',
  severity: 'medium',
  defaultAction: 'ask',
  summary: 'Same-file rapid edit-thrash breaker between test runs',

  evaluate(ctx) {
    const { event, options, toolName, baseCwd, guardsCfg, priorSnap, rawPath, guardMode, flightMode } = ctx;
    if (guardsCfg.det09Enabled === false || !rawPath) return null;

    const history = pick2(event.editThrashHistory, options.editThrashHistory, priorSnap?.editThrashHistory || {});
    const verdict = evaluateDet09EditThrash({
      toolName,
      filePath: rawPath,
      cwd: baseCwd,
      editThrashHistory: history,
      maxEditsPerFile: pick2(
        options.det09MaxEditsPerFile,
        guardsCfg.det09MaxEditsPerFile,
        GUARD_DETECTOR_DEFAULTS.det09MaxEditsPerFile
      ),
      windowSec: pick2(options.det09WindowSec, guardsCfg.det09WindowSec, GUARD_DETECTOR_DEFAULTS.det09WindowSec),
      mode: guardMode,
      flightMode,
      action: pick2(options.det09Action, guardsCfg.det09Action, GUARD_DETECTOR_DEFAULTS.det09Action),
      nowMs: options.nowMs !== undefined ? options.nowMs : Date.now()
    });
    if (!verdict?.triggered) return null;

    return {
      verdict,
      snoozeTarget: rawPath,
      recordLedgerOnAsk: true,
      recordLedgerOnDeny: true,
      ledgerCategory: 'EDIT_THRASH_GUARDED',
      ring0Violation: false
    };
  }
};
