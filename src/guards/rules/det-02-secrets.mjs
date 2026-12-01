/**
 * @file src/guards/rules/det-02-secrets.mjs
 * DET-02: Sensitive secret, key, and credential read/shell boundary.
 */

import { evaluateDet02SecretBoundary } from '../shell-guard.mjs';

/** @type {import('../../types.mjs').Rule} */
export default {
  id: 'DET-02',
  hook: 'PreToolUse',
  stage: 'hard_safety',
  tools: '*',
  domain: 'safety',
  category: 'secret_boundary',
  severity: 'critical',
  defaultAction: 'deny',
  summary: 'Sensitive secret, key, and credential read/shell boundary',

  evaluate(ctx) {
    const { options, toolName, baseCwd, guardsCfg, rawPath, command, guardMode, flightMode } = ctx;
    if (guardsCfg.det02Enabled === false) return null;

    const verdict = evaluateDet02SecretBoundary({
      toolName,
      filePath: rawPath,
      path: rawPath,
      cwd: baseCwd,
      command,
      mode: guardMode,
      flightMode,
      secretAllow: options.secretAllow ?? guardsCfg.secretAllow ?? []
    });
    if (!verdict?.triggered) return null;

    return {
      verdict,
      snoozeTarget: rawPath || command,
      recordLedgerOnDeny: true,
      ledgerCategory: 'RING0_VIOLATION_BLOCKED',
      ring0Violation: true
    };
  }
};
