/**
 * @file src/guards/rules/det-09-edit-thrash.mjs
 * DET-09: Same-file rapid edit-thrash breaker between test runs.
 */

import { PHASE5_DEFAULTS, evaluateDet09EditThrash } from '../phase5-detectors.mjs';

const EDIT_WRITE_SCOPE_LOCK_REGEX = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/i;

function pick3(a, b, fallback) {
  if (a !== undefined) return a;
  return b !== undefined ? b : fallback;
}

/** @type {import('../../types.mjs').Rule} */
export default {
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

    const history = pick3(event.editThrashHistory, options.editThrashHistory, priorSnap?.editThrashHistory || {});
    const verdict = evaluateDet09EditThrash({
      toolName,
      filePath: rawPath,
      cwd: baseCwd,
      editThrashHistory: history,
      maxEditsPerFile: pick3(
        options.det09MaxEditsPerFile,
        guardsCfg.det09MaxEditsPerFile,
        PHASE5_DEFAULTS.det09MaxEditsPerFile
      ),
      windowSec: pick3(options.det09WindowSec, guardsCfg.det09WindowSec, PHASE5_DEFAULTS.det09WindowSec),
      mode: guardMode,
      flightMode,
      action: pick3(options.det09Action, guardsCfg.det09Action, PHASE5_DEFAULTS.det09Action),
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
