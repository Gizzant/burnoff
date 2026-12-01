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
import {
  PHASE5_DEFAULTS,
  evaluateDet07CommandOutputGuard,
  evaluateDet08EditIntegrityGuard,
  evaluateDet09EditThrash,
  evaluateDet10FullFileRewriteGuard
} from '../phase5-detectors.mjs';
import { SHELL_TOOL_REGEX } from '../shell-guard.mjs';

const EDIT_WRITE_SCOPE_LOCK_REGEX = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/i;
const WRITE_TOOL_REGEX = /^(?:Write|write_file|write_to_file)$/i;

function pick2(a, b, fallback) {
  if (a !== undefined) return a;
  return b !== undefined ? b : fallback;
}

function pick3(a, b, c, fallback) {
  for (const val of [a, b, c]) {
    if (val !== undefined) return val;
  }
  return fallback;
}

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

/** @type {import('../../types.mjs').Rule} */
const det07StdoutFlood = {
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

/** @type {import('../../types.mjs').Rule} */
const det08TestIntegrity = {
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
      action: pick2(options.det08Action, guardsCfg.det08Action, PHASE5_DEFAULTS.det08Action),
      checkTestSkip: pick2(
        options.det08CheckTestSkip,
        guardsCfg.det08CheckTestSkip,
        PHASE5_DEFAULTS.det08CheckTestSkip
      ),
      checkEmptyCatch: pick2(
        options.det08CheckEmptyCatch,
        guardsCfg.det08CheckEmptyCatch,
        PHASE5_DEFAULTS.det08CheckEmptyCatch
      ),
      checkAssertionDrop: pick2(
        options.det08CheckAssertionDrop,
        guardsCfg.det08CheckAssertionDrop,
        PHASE5_DEFAULTS.det08CheckAssertionDrop
      ),
      assertionDropAction: pick2(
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

/** @type {import('../../types.mjs').Rule} */
const det10FullRewrite = {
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

/** @type {import('../../types.mjs').Rule} */
const det09EditThrash = {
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

    const history = pick2(event.editThrashHistory, options.editThrashHistory, priorSnap?.editThrashHistory || {});
    const verdict = evaluateDet09EditThrash({
      toolName,
      filePath: rawPath,
      cwd: baseCwd,
      editThrashHistory: history,
      maxEditsPerFile: pick2(
        options.det09MaxEditsPerFile,
        guardsCfg.det09MaxEditsPerFile,
        PHASE5_DEFAULTS.det09MaxEditsPerFile
      ),
      windowSec: pick2(options.det09WindowSec, guardsCfg.det09WindowSec, PHASE5_DEFAULTS.det09WindowSec),
      mode: guardMode,
      flightMode,
      action: pick2(options.det09Action, guardsCfg.det09Action, PHASE5_DEFAULTS.det09Action),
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

export const LOOP_AND_EDIT_RULES = Object.freeze([
  det04RetryLoop,
  det05SubagentFanout,
  det07StdoutFlood,
  det08TestIntegrity,
  det10FullRewrite,
  det09EditThrash
]);
