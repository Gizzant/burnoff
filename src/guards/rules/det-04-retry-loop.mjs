/**
 * @file src/guards/rules/det-04-retry-loop.mjs
 * DET-04: Consecutive identical tool-failure loop breaker.
 */

import { evaluateDet04ConsecutiveFailures } from '../loop-breaker.mjs';

function opt(a, b, fallback) {
  if (a !== undefined) return a;
  return b !== undefined ? b : fallback;
}

/** @type {import('../../types.mjs').Rule} */
export default {
  id: 'DET-04',
  hook: 'PreToolUse',
  stage: 'loop_and_edit',
  tools: '*',
  domain: 'loop',
  category: 'retry_breaker',
  severity: 'high',
  defaultAction: 'ask',
  summary: 'Consecutive identical tool-failure loop breaker',

  evaluate(ctx) {
    const { event, options, toolName, guardsCfg, priorSnap, command, rawPath, guardMode, flightMode } = ctx;
    if (guardsCfg.det04Enabled === false) return null;

    const consecutiveFailures = Number(
      opt(event.consecutiveFailures, options.consecutiveFailures, priorSnap?.consecutiveFailures) || 0
    );
    const verdict = evaluateDet04ConsecutiveFailures({
      consecutiveFailures,
      lastFailedToolKey: priorSnap?.lastFailedToolKey || null,
      toolName,
      command,
      filePath: rawPath,
      mode: guardMode,
      flightMode,
      maxConsecutiveFailures: opt(options.maxConsecutiveFailures, guardsCfg.det04Threshold, 3)
    });
    if (!verdict?.triggered) return null;

    const isAsk = verdict.decision === 'ask';
    return {
      verdict,
      snoozeTarget: rawPath || command,
      recordLedgerOnAsk: isAsk,
      recordLedgerOnDeny: !isAsk,
      ledgerCategory: isAsk ? 'LOOP_TURN_PREVENTED' : 'RING0_VIOLATION_BLOCKED',
      ring0Violation: !isAsk
    };
  }
};
