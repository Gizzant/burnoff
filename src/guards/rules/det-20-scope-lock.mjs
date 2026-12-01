/**
 * @file src/guards/rules/det-20-scope-lock.mjs
 * DET-20: Concurrent multi-agent file-scope lock conflict & 5h/7d quota hard-brake rule.
 */

import { evaluateScopeAndQuotaBrake } from '../loop-breaker.mjs';

const READ_TOOL_REGEX = /^(?:Read|read_file|view_file)$/i;
const EDIT_WRITE_OR_READ_REGEX =
  /^(?:Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob|read_file|view_file|grep_search)$/i;

/** @type {import('../../types.mjs').Rule} */
export default {
  id: 'DET-20',
  hook: 'PreToolUse',
  stage: 'hard_safety',
  tools: '*',
  domain: 'concurrency',
  category: 'scope_lock_quota',
  severity: 'high',
  defaultAction: 'ask',
  summary: 'Concurrent multi-agent file-scope lock and 5h/7d quota hard brake',

  evaluate(ctx) {
    const { event, options, toolName, cwdOptions, guardsCfg, shouldPersistState, rawPath, ownerId, isSubagent } = ctx;
    if (guardsCfg.scopeLockEnabled === false) return null;

    const verdict = evaluateScopeAndQuotaBrake(
      {
        targetFilePath: EDIT_WRITE_OR_READ_REGEX.test(toolName) ? rawPath : '',
        isRead: READ_TOOL_REGEX.test(toolName),
        isSubagent,
        toolName,
        ownerId,
        rateLimits: event.rateLimits || options.rateLimits || {}
      },
      {
        ...cwdOptions,
        persistReadScope: shouldPersistState,
        scopeLockStrictDeny: ctx.strictScopeLockDeny
      }
    );
    if (!verdict?.triggered) return null;

    if (verdict.decision === 'ask') {
      return {
        verdict,
        snoozeTarget: rawPath,
        continueOnSnooze: true
      };
    }
    return { verdict };
  },

  onSnoozed(ctx) {
    ctx.state.det20SnoozedOrPaused = true;
  }
};
