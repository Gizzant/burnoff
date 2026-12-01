/**
 * @file src/guards/rules/det-08-test-integrity.mjs
 * DET-08: Edit-time test weakening (.skip/.only), assertion-drop, and empty catch guard.
 */

import { PHASE5_DEFAULTS, evaluateDet08EditIntegrityGuard } from '../phase5-detectors.mjs';

const EDIT_WRITE_SCOPE_LOCK_REGEX = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/i;

function pickOpt(a, b, fallback) {
  if (a !== undefined) return a;
  return b !== undefined ? b : fallback;
}

/** @type {import('../../types.mjs').Rule} */
export default {
  id: 'DET-08',
  hook: 'PreToolUse',
  stage: 'loop_and_edit',
  tools: EDIT_WRITE_SCOPE_LOCK_REGEX,
  domain: 'quality',
  category: 'test_integrity',
  severity: 'medium',
  defaultAction: 'ask',
  summary: 'Edit-time test weakening (.skip/.only), assertion-drop, and empty catch guard',

  evaluate(ctx) {
    const { options, toolName, baseCwd, guardsCfg, tIn, rawPath, guardMode, flightMode } = ctx;
    if (guardsCfg.det08Enabled === false || !rawPath) return null;

    const verdict = evaluateDet08EditIntegrityGuard({
      toolName,
      filePath: rawPath,
      toolInput: tIn,
      cwd: baseCwd,
      mode: guardMode,
      flightMode,
      action: pickOpt(options.det08Action, guardsCfg.det08Action, PHASE5_DEFAULTS.det08Action),
      checkTestSkip: pickOpt(
        options.det08CheckTestSkip,
        guardsCfg.det08CheckTestSkip,
        PHASE5_DEFAULTS.det08CheckTestSkip
      ),
      checkEmptyCatch: pickOpt(
        options.det08CheckEmptyCatch,
        guardsCfg.det08CheckEmptyCatch,
        PHASE5_DEFAULTS.det08CheckEmptyCatch
      ),
      checkAssertionDrop: pickOpt(
        options.det08CheckAssertionDrop,
        guardsCfg.det08CheckAssertionDrop,
        PHASE5_DEFAULTS.det08CheckAssertionDrop
      ),
      assertionDropAction: pickOpt(
        options.det08AssertionDropAction,
        guardsCfg.det08AssertionDropAction,
        PHASE5_DEFAULTS.det08AssertionDropAction
      )
    });
    if (!verdict?.triggered) return null;

    return {
      verdict,
      snoozeTarget: rawPath,
      recordLedgerOnAsk: true,
      recordLedgerOnDeny: true,
      ledgerCategory: 'EDIT_INTEGRITY_GUARDED',
      ring0Violation: false
    };
  }
};
