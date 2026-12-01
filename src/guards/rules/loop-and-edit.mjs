/**
 * @file src/guards/rules/loop-and-edit.mjs
 * Stage 2 (`loop_and_edit`) PreToolUse rules: DET-04, DET-05, DET-07, DET-08, DET-10, and DET-09.
 */

import {
  SUBAGENT_TOOL_REGEX,
  evaluateDet04ConsecutiveFailures,
  evaluateDet05SubagentFanout,
  evaluateSubagentModelInheritance,
  recordSubagentSpawnAtomicSync
} from '../loop-breaker.mjs';
import { pick2 } from './edit-guard-utils.mjs';
import { det07StdoutFlood } from './det-07-stdout-flood.mjs';
import { det08TestIntegrity } from './det-08-test-integrity.mjs';
import { det10FullRewrite } from './det-10-full-rewrite.mjs';
import { det09EditThrash } from './det-09-edit-thrash.mjs';

/** @type {import('../../types.mjs').Rule} */
const det04RetryLoop = {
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
      pick2(event.consecutiveFailures, options.consecutiveFailures, priorSnap?.consecutiveFailures) || 0
    );
    const verdict = evaluateDet04ConsecutiveFailures({
      consecutiveFailures,
      lastFailedToolKey: priorSnap?.lastFailedToolKey || null,
      toolName,
      command,
      filePath: rawPath,
      mode: guardMode,
      flightMode,
      maxConsecutiveFailures: pick2(options.maxConsecutiveFailures, guardsCfg.det04Threshold, 3)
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

function buildFanoutArgs(ctx, subagentType, promptText, burstWindowSec, nowMs) {
  const { event, options, toolName, guardsCfg, priorSnap, explicitEventModel } = ctx;
  return {
    model: explicitEventModel || priorSnap?.lastModel || '',
    toolName,
    subagentType,
    promptText,
    recentSpawnTimestampsMs: pick2(
      event.recentSpawnTimestampsMs,
      options.recentSpawnTimestampsMs,
      priorSnap?.subagentSpawnTimestampsMs || []
    ),
    recentSpawns: pick2(event.recentSpawns, options.recentSpawns, priorSnap?.recentSpawns || []),
    maxBurstCount: pick2(options.subagentMaxBurstCount, guardsCfg.subagentMaxBurstCount, 4),
    openaiMaxBurstCount: pick2(options.openaiMaxBurstCount, guardsCfg.openaiMaxBurstCount, 2),
    burstWindowSec,
    maxPromptChars: pick2(options.subagentMaxPromptChars, guardsCfg.subagentMaxPromptChars, 8000),
    prefixCheckEnabled: pick2(options.subagentPrefixCheckEnabled, guardsCfg.subagentPrefixCheckEnabled, true),
    minSharedPrefixChars: pick2(options.subagentPrefixMinSharedChars, guardsCfg.subagentPrefixMinSharedChars, 64),
    action: pick2(options.subagentFanoutAction, guardsCfg.subagentFanoutAction, 'advisory'),
    nowMs
  };
}

function evaluateModelInheritance(ctx, subagentType) {
  const { event, client, canonical, toolName, priorSnap, tIn, explicitEventModel } = ctx;
  const inherit = evaluateSubagentModelInheritance({
    toolName,
    rawToolName: canonical.rawToolName || event.rawToolName || '',
    client: client || canonical.client || event.client || '',
    parentModel: explicitEventModel || priorSnap?.lastModel || '',
    childModel: String(tIn.Model || tIn.model || ''),
    subagentRole: String(tIn.Role || tIn.role || tIn.TypeName || tIn.typeName || subagentType || '')
  });
  return inherit.triggered ? { action: 'advisory', verdict: inherit } : null;
}

/** @type {import('../../types.mjs').Rule} */
const det05SubagentFanout = {
  id: 'DET-05',
  hook: 'PreToolUse',
  stage: 'loop_and_edit',
  tools: SUBAGENT_TOOL_REGEX,
  domain: 'subagent',
  category: 'fanout_bloat',
  severity: 'medium',
  defaultAction: 'advisory',
  summary: 'Subagent burst fan-out, prompt-bloat, and unpinned model inheritance guard',

  evaluate(ctx) {
    const { options, sessionId, cwdOptions, guardsCfg, shouldPersistState, tIn } = ctx;
    if (guardsCfg.subagentFanoutEnabled === false) return null;

    const promptText = String(tIn.prompt || tIn.Prompt || tIn.instructions || tIn.description || '');
    const subagentType = String(
      tIn.subagent_type || tIn.subagentType || tIn.TypeName || tIn.typeName || tIn.Role || tIn.role || ''
    );
    const burstWindowSec = Number(pick2(options.subagentBurstWindowSec, guardsCfg.subagentBurstWindowSec, 60));
    const nowMs = options.nowMs !== undefined ? options.nowMs : Date.now();
    const det05 = evaluateDet05SubagentFanout(buildFanoutArgs(ctx, subagentType, promptText, burstWindowSec, nowMs));

    if (det05.triggered && det05.decision === 'deny') {
      return {
        verdict: det05,
        recordLedgerOnDeny: true,
        ledgerCategory: 'SUBAGENT_FANOUT_BLOCKED',
        ring0Violation: false
      };
    }

    if (shouldPersistState) {
      recordSubagentSpawnAtomicSync(sessionId, { nowMs, burstWindowSec, promptText, subagentType }, cwdOptions);
    }
    if (det05.triggered) {
      ctx.state.advisoryNotice = ctx.appendAdvisory(ctx.state.advisoryNotice, det05);
    }

    return evaluateModelInheritance(ctx, subagentType);
  }
};

export const LOOP_AND_EDIT_RULES = Object.freeze([
  det04RetryLoop,
  det05SubagentFanout,
  det07StdoutFlood,
  det08TestIntegrity,
  det10FullRewrite,
  det09EditThrash
]);
