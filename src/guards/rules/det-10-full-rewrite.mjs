/**
 * @file src/guards/rules/det-10-full-rewrite.mjs
 * DET-10: Full-file Write regurgitation guard on large existing files.
 */

import { PHASE5_DEFAULTS, evaluateDet10FullFileRewriteGuard } from '../phase5-detectors.mjs';

const WRITE_TOOL_REGEX = /^(?:Write|write_file|write_to_file)$/i;

/** @type {import('../../types.mjs').Rule} */
export default {
  id: 'DET-10',
  hook: 'PreToolUse',
  stage: 'loop_and_edit',
  tools: WRITE_TOOL_REGEX,
  domain: 'quality',
  category: 'full_rewrite',
  severity: 'medium',
  defaultAction: 'ask',
  summary: 'Full-file Write regurgitation guard on large existing files',

  evaluate(ctx) {
    const { options, toolName, baseCwd, guardsCfg, tIn, rawPath, guardMode, flightMode } = ctx;
    if (guardsCfg.det10Enabled === false || !rawPath) return null;

    const action =
      options.det10Action ?? guardsCfg.fullFileRewriteAction ?? guardsCfg.det10Action ?? PHASE5_DEFAULTS.det10Action;
    const verdict = evaluateDet10FullFileRewriteGuard({
      toolName,
      filePath: rawPath,
      toolInput: tIn,
      cwd: baseCwd,
      mode: guardMode,
      flightMode,
      action
    });
    if (!verdict?.triggered) return null;

    return {
      verdict,
      snoozeTarget: rawPath,
      recordLedgerOnAsk: true,
      recordLedgerOnDeny: true,
      ledgerCategory: 'FULL_FILE_REWRITE_GUARDED',
      ring0Violation: false
    };
  }
};
