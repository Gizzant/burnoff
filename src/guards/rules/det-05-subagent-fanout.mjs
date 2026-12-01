/**
 * @file src/guards/rules/det-05-subagent-fanout.mjs
 * DET-05: Subagent burst fan-out, prompt-bloat, and unpinned model inheritance guard.
 */

import {
  SUBAGENT_TOOL_REGEX,
  evaluateDet05SubagentFanout,
  evaluateSubagentModelInheritance,
  recordSubagentSpawnAtomicSync
} from '../loop-breaker.mjs';

function pickCfg(a, b, fallback) {
  if (a !== undefined) return a;
  return b !== undefined ? b : fallback;
}

function buildFanoutArgs(ctx, subagentType, promptText, burstWindowSec, nowMs) {
  const { event, options, toolName, guardsCfg, priorSnap, explicitEventModel } = ctx;
  return {
    model: explicitEventModel || priorSnap?.lastModel || '',
    toolName,
    subagentType,
    promptText,
    recentSpawnTimestampsMs: pickCfg(
      event.recentSpawnTimestampsMs,
      options.recentSpawnTimestampsMs,
      priorSnap?.subagentSpawnTimestampsMs || []
    ),
    recentSpawns: pickCfg(event.recentSpawns, options.recentSpawns, priorSnap?.recentSpawns || []),
    maxBurstCount: pickCfg(options.subagentMaxBurstCount, guardsCfg.subagentMaxBurstCount, 4),
    openaiMaxBurstCount: pickCfg(options.openaiMaxBurstCount, guardsCfg.openaiMaxBurstCount, 2),
    burstWindowSec,
    maxPromptChars: pickCfg(options.subagentMaxPromptChars, guardsCfg.subagentMaxPromptChars, 8000),
    prefixCheckEnabled: pickCfg(options.subagentPrefixCheckEnabled, guardsCfg.subagentPrefixCheckEnabled, true),
    minSharedPrefixChars: pickCfg(options.subagentPrefixMinSharedChars, guardsCfg.subagentPrefixMinSharedChars, 64),
    action: pickCfg(options.subagentFanoutAction, guardsCfg.subagentFanoutAction, 'advisory'),
    nowMs
  };
}

/** @type {import('../../types.mjs').Rule} */
export default {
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
    const {
      event,
      options,
      client,
      canonical,
      toolName,
      sessionId,
      cwdOptions,
      guardsCfg,
      shouldPersistState,
      priorSnap,
      tIn,
      explicitEventModel
    } = ctx;
    if (guardsCfg.subagentFanoutEnabled === false) return null;

    const promptText = String(tIn.prompt || tIn.Prompt || tIn.instructions || tIn.description || '');
    const subagentType = String(
      tIn.subagent_type || tIn.subagentType || tIn.TypeName || tIn.typeName || tIn.Role || tIn.role || ''
    );
    const burstWindowSec = Number(pickCfg(options.subagentBurstWindowSec, guardsCfg.subagentBurstWindowSec, 60));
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

    const inherit = evaluateSubagentModelInheritance({
      toolName,
      rawToolName: canonical.rawToolName || event.rawToolName || '',
      client: client || canonical.client || event.client || '',
      parentModel: explicitEventModel || priorSnap?.lastModel || '',
      childModel: String(tIn.Model || tIn.model || ''),
      subagentRole: String(tIn.Role || tIn.role || tIn.TypeName || tIn.typeName || subagentType || '')
    });
    if (inherit.triggered) {
      return { action: 'advisory', verdict: inherit };
    }
    return null;
  }
};
