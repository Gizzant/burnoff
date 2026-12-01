/**
 * @file src/guards/rules/det-07-stdout-flood.mjs
 * DET-07: Shell stdout-flood and cat/type read-clamp bypass guard.
 */

import { SHELL_TOOL_REGEX } from '../shell-guard.mjs';
import { PHASE5_DEFAULTS, evaluateDet07CommandOutputGuard } from '../phase5-detectors.mjs';

function pick3(a, b, c, fallback) {
  for (const val of [a, b, c]) {
    if (val !== undefined) return val;
  }
  return fallback;
}

/** @type {import('../../types.mjs').Rule} */
export default {
  id: 'DET-07',
  hook: 'PreToolUse',
  stage: 'loop_and_edit',
  tools: SHELL_TOOL_REGEX,
  domain: 'read_clamp',
  category: 'stdout_bypass',
  severity: 'medium',
  defaultAction: 'ask',
  summary: 'Shell stdout-flood and cat/type read-clamp bypass guard',

  evaluate(ctx) {
    const { options, toolName, baseCwd, policy, guardsCfg, command, guardMode, flightMode } = ctx;
    if (guardsCfg.det07Enabled === false || !command) return null;

    const readClamp = policy.readClamp || {};
    const verdict = evaluateDet07CommandOutputGuard({
      toolName,
      command,
      cwd: baseCwd,
      mode: guardMode,
      flightMode,
      action: pick3(options.det07Action, guardsCfg.det07Action, undefined, PHASE5_DEFAULTS.det07Action),
      maxBytes: pick3(
        options.det07ReadBypassMaxBytes,
        guardsCfg.det07ReadBypassMaxBytes,
        readClamp.maxBytes,
        PHASE5_DEFAULTS.det07ReadBypassMaxBytes
      ),
      maxLines: pick3(
        options.det07ReadBypassMaxLines,
        guardsCfg.det07ReadBypassMaxLines,
        readClamp.maxLines,
        PHASE5_DEFAULTS.det07ReadBypassMaxLines
      ),
      neverClampExt: readClamp.neverClampExt || [],
      neverClampCodeOffCliff: readClamp.neverClampCodeOffCliff !== false
    });
    if (!verdict?.triggered) return null;

    return {
      verdict,
      snoozeTarget: command,
      recordLedgerOnAsk: true,
      recordLedgerOnDeny: true,
      ledgerCategory: 'STDOUT_FLOOD_GUARDED',
      ring0Violation: false
    };
  }
};
