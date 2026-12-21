/**
 * @file src/guards/rules/index.mjs
 * Central PreToolUse rule dispatch list and stage-ordered runner.
 */

import { isRuleEnabledInPreset } from '../../config/rule-registry.mjs';
import { recordSavingsReceipt } from '../../storage/ledger.mjs';
import { HARD_SAFETY_RULES } from './hard-safety.mjs';
import { LOOP_AND_EDIT_RULES } from './loop-and-edit.mjs';
import { TELEMETRY_AND_HABITS_RULES } from './telemetry-and-habits.mjs';
import det06BoundedRead from './det-06-bounded-read.mjs';
import boRead02ImageHeader from './image-mime-guard.mjs';
import { persistTelemetryState, prepareTelemetryState } from './telemetry-state.mjs';

export const PRE_TOOL_STAGE_ORDER = Object.freeze([
  'hard_safety',
  'loop_and_edit',
  'telemetry_and_habits',
  'bounded_read'
]);

export const VERDICT_PRECEDENCE = Object.freeze({
  deny: 4,
  ask: 3,
  clamp: 2,
  advisory: 1
});

/** @type {readonly import('../../types.mjs').Rule[]} */
export const PRE_TOOL_RULES = Object.freeze([
  ...HARD_SAFETY_RULES,
  ...LOOP_AND_EDIT_RULES,
  ...TELEMETRY_AND_HABITS_RULES,
  boRead02ImageHeader,
  det06BoundedRead
]);

/**
 * Checks whether a rule's `tools` filter matches `toolName`.
 * @param {string[] | RegExp | '*' | undefined} tools
 * @param {string} toolName
 */
export function matchesRuleTools(tools, toolName = '') {
  if (!tools || tools === '*') return true;
  if (tools instanceof RegExp) return tools.test(toolName);
  if (Array.isArray(tools)) {
    const lower = String(toolName || '').toLowerCase();
    return tools.some((t) => String(t || '').toLowerCase() === lower);
  }
  return false;
}

function normalizeVerdictAction(verdict) {
  if (verdict.action) return verdict.action;
  if (verdict.decision === 'deny' || verdict.decision === 'ask' || verdict.decision === 'clamp') {
    return verdict.decision;
  }
  return 'advisory';
}

function recordRuleReceipt(ctx, verdict, ledgerCategory, ring0Violation) {
  if (!ctx.canRecordLedger || !ledgerCategory) return;
  recordSavingsReceipt(
    {
      sessionId: ctx.sessionId,
      cwd: ctx.baseCwd,
      category: ledgerCategory,
      detectorId: verdict.detectorId || verdict.ruleId,
      ring0Violation: Boolean(ring0Violation),
      modelId: ctx.modelId,
      savedTokens: verdict.savings ? verdict.savings.tokens || 0 : 0,
      savedUSD: verdict.savings ? verdict.savings.usd || 0 : 0,
      detail: verdict.reason
    },
    ctx.cwdOptions
  );
}

function unwrapRuleEvaluation(raw, rule) {
  if (!raw) return null;
  const isEnvelope = typeof raw === 'object' && ('verdict' in raw || 'rawResponse' in raw);
  const verdict = isEnvelope ? raw.verdict : raw;
  const meta = isEnvelope ? raw : rule;
  if (!meta.rawResponse && (!verdict || !verdict.triggered)) return null;
  const action = meta.rawResponse ? 'clamp' : normalizeVerdictAction(meta.action ? meta : verdict);
  return { verdict, meta, action };
}

function handleAskVerdict(ctx, rule, verdict, meta) {
  const snoozeTarget = meta.snoozeTarget !== undefined ? meta.snoozeTarget : verdict.snoozeTarget || '';
  const continueOnSnooze = Boolean(meta.continueOnSnooze || rule.continueOnSnooze);
  const evaluated = ctx.evaluateAskWithSnooze(verdict, snoozeTarget);
  if (evaluated.snoozed) {
    if (typeof rule.onSnoozed === 'function') rule.onSnoozed(ctx, verdict);
    return continueOnSnooze ? null : evaluated.response;
  }
  const ledgerCategory = meta.ledgerCategory || rule.ledgerCategory;
  if ((meta.recordLedgerOnAsk || rule.recordLedgerOnAsk) && ledgerCategory) {
    const ring0Flag = meta.ring0Violation !== undefined ? meta.ring0Violation : rule.ring0Violation;
    recordRuleReceipt(ctx, verdict, ledgerCategory, ring0Flag);
  }
  return evaluated.response;
}

function handleDenyVerdict(ctx, rule, verdict, meta) {
  const ledgerCategory = meta.ledgerCategory || rule.ledgerCategory;
  if ((meta.recordLedgerOnDeny || rule.recordLedgerOnDeny) && ledgerCategory) {
    const ring0Flag = meta.ring0Violation !== undefined ? meta.ring0Violation : rule.ring0Violation;
    recordRuleReceipt(ctx, verdict, ledgerCategory, ring0Flag);
  }
  return ctx.finalize({
    exitCode: 2,
    stdout: '',
    stderr: verdict.reason,
    verdict
  });
}

function isRing0Deny(verdict, meta, rule) {
  const id = String(verdict?.detectorId || meta?.detectorId || rule?.id || '').toUpperCase();
  if (id === 'DET-01' || id === 'DET-02') return true;
  if (id === 'DET-20') {
    return !String(verdict?.subType || '').startsWith('SPEND_CAP_');
  }
  return false;
}

function downgradeToCoachAdvisory(ctx, verdict, wouldHave) {
  const msg = verdict?.additionalContext || verdict?.reason || '';
  ctx.state.advisoryNotice = ctx.appendAdvisory(ctx.state.advisoryNotice, {
    ...verdict,
    decision: 'allow',
    action: 'advisory',
    wouldHave,
    ...(msg ? { additionalContext: msg, reason: msg } : {})
  });
  return null;
}

function dispatchEvaluatedRule(ctx, rule, evalResult) {
  const { verdict, meta, action } = evalResult;
  const mode = ctx.effectiveMode || 'auto';
  if (mode === 'off') {
    if (action === 'deny' && isRing0Deny(verdict, meta, rule)) {
      return handleDenyVerdict(ctx, rule, verdict, meta);
    }
    return null;
  }
  if (meta.rawResponse) return meta.rawResponse;
  if (mode === 'coach') {
    if (action === 'deny' && !isRing0Deny(verdict, meta, rule)) {
      return downgradeToCoachAdvisory(ctx, verdict, 'deny');
    }
    if (action === 'ask') {
      return downgradeToCoachAdvisory(ctx, verdict, 'ask');
    }
  }
  if (action === 'advisory') {
    ctx.state.advisoryNotice = ctx.appendAdvisory(ctx.state.advisoryNotice, verdict);
    return null;
  }
  if (action === 'ask') return handleAskVerdict(ctx, rule, verdict, meta);
  if (action === 'deny') return handleDenyVerdict(ctx, rule, verdict, meta);
  return null;
}

/**
 * Selects the highest-precedence terminal verdict from an array of verdicts (`deny > ask > clamp > advisory`).
 * @param {Array<import('../../types.mjs').Verdict | null | undefined>} verdicts
 */
export function selectHighestPrecedenceVerdict(verdicts = []) {
  let best = null;
  let bestRank = 0;
  for (const v of verdicts) {
    if (!v || !v.triggered) continue;
    const rank = VERDICT_PRECEDENCE[normalizeVerdictAction(v)] || 0;
    if (rank > bestRank) {
      best = v;
      bestRank = rank;
    }
  }
  return best;
}

const RULE_EXPLICIT_POLICY_KEY = Object.freeze({
  'DET-05': 'subagentFanoutEnabled',
  'DET-07': 'det07Enabled',
  'DET-20': 'scopeLockEnabled'
});

function shouldEvaluateRuleForPreset(rule, ctx) {
  const preset = String(ctx.options?.preset || ctx.policy?.preset || 'all').toLowerCase();
  if (isRuleEnabledInPreset(rule.id, preset)) return true;
  const overrideKey = RULE_EXPLICIT_POLICY_KEY[rule.id];
  if (
    overrideKey &&
    Array.isArray(ctx.policy?.explicitGuardKeys) &&
    ctx.policy.explicitGuardKeys.includes(overrideKey)
  ) {
    return true;
  }
  if (overrideKey && ctx.options && ctx.options[overrideKey] !== undefined) {
    return true;
  }
  return false;
}

function isDenyResponse(res) {
  return Boolean(res && (res.exitCode === 2 || res.verdict?.decision === 'deny'));
}

function runHardSafetyStage(ctx, rules, hookName) {
  let pendingAsk = null;
  for (const rule of rules) {
    if (!rule || rule.hook !== hookName || rule.stage !== 'hard_safety') continue;
    if (!shouldEvaluateRuleForPreset(rule, ctx)) continue;
    if (!matchesRuleTools(rule.tools, ctx.toolName)) continue;

    const evalResult = unwrapRuleEvaluation(rule.evaluate(ctx), rule);
    if (!evalResult) continue;
    const terminal = dispatchEvaluatedRule(ctx, rule, evalResult);
    if (!terminal) continue;
    if (isDenyResponse(terminal)) return terminal;
    if (!pendingAsk) pendingAsk = terminal;
  }
  return pendingAsk;
}

/**
 * Evaluates registered PreToolUse rules in stage order, merging advisories and
 * returning immediately on terminal `deny`, unsnoozed `ask`, or `clamp` responses.
 * @param {import('../../types.mjs').PreToolContext} ctx
 * @param {Record<string, any>} [options]
 */
export function runPreToolRules(ctx, options = {}) {
  const rules = options.rules || PRE_TOOL_RULES;
  const hookName = options.hook || 'PreToolUse';
  const stageSet = Array.isArray(options.stages) ? new Set(options.stages) : null;
  const isOff = ctx.effectiveMode === 'off';

  for (const stage of PRE_TOOL_STAGE_ORDER) {
    if (stageSet && !stageSet.has(stage)) continue;
    if (isOff && (stage === 'loop_and_edit' || stage === 'bounded_read')) continue;
    if (stage === 'hard_safety') {
      const hardRes = runHardSafetyStage(ctx, rules, hookName);
      if (hardRes) return hardRes;
      continue;
    }
    if (stage === 'telemetry_and_habits') prepareTelemetryState(ctx);
    if (!isOff) {
      for (const rule of rules) {
        if (!rule || rule.hook !== hookName || rule.stage !== stage) continue;
        if (!shouldEvaluateRuleForPreset(rule, ctx)) continue;
        if (!matchesRuleTools(rule.tools, ctx.toolName)) continue;

        const evalResult = unwrapRuleEvaluation(rule.evaluate(ctx), rule);
        if (!evalResult) continue;
        const terminal = dispatchEvaluatedRule(ctx, rule, evalResult);
        if (terminal) return terminal;
      }
    }
    if (stage === 'telemetry_and_habits') persistTelemetryState(ctx);
  }
  return null;
}
