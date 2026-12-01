/**
 * @file src/guards/rules/det-01-destructive.mjs
 * DET-01: Destructive shell command, recursive root/source delete, and git history/hook-bypass guard.
 */

import { SHELL_TOOL_REGEX, evaluateDet01GitAndShellSafety } from '../shell-guard.mjs';

/** @type {import('../../types.mjs').Rule} */
export default {
  id: 'DET-01',
  hook: 'PreToolUse',
  stage: 'hard_safety',
  tools: SHELL_TOOL_REGEX,
  domain: 'safety',
  category: 'shell_git',
  severity: 'critical',
  defaultAction: 'deny',
  summary: 'Destructive shell, recursive root/source delete, and git history/hook-bypass guard',

  evaluate(ctx) {
    const { event, options, toolName, guardsCfg, priorSnap, command, lastUserInput } = ctx;
    if (guardsCfg.det01Enabled === false || !command) return null;

    const verdict = evaluateDet01GitAndShellSafety({
      toolName,
      command,
      mode: event.mode ?? options.mode ?? guardsCfg.mode ?? 'guard',
      flightMode: event.flightMode ?? options.flightMode,
      recentGitStashAtMs: event.recentGitStashAtMs ?? options.recentGitStashAtMs ?? priorSnap?.lastGitStashAtMs ?? null,
      strictTestIntegrity:
        options.strictTestIntegrity ?? event.strictTestIntegrity ?? guardsCfg.strictTestIntegrity ?? false,
      lastUserInput,
      nowMs: options.nowMs
    });
    if (!verdict?.triggered) return null;

    return {
      verdict,
      snoozeTarget: command,
      recordLedgerOnDeny: true,
      ledgerCategory: 'RING0_VIOLATION_BLOCKED',
      ring0Violation: true
    };
  }
};
