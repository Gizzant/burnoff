/**
 * @file src/guards/rules/index.mjs
 * Central PreToolUse rule dispatch list and stage-ordered runner.
 */

import { recordSavingsReceipt } from '../../storage/ledger.mjs';
import det20ScopeLock from './det-20-scope-lock.mjs';
import det01Destructive from './det-01-destructive.mjs';
import det02Secrets from './det-02-secrets.mjs';
import boSec09SelfTranscript from './bo-sec-09-self-transcript.mjs';
import det03ProtectedFiles from './det-03-protected-files.mjs';
import det04RetryLoop from './det-04-retry-loop.mjs';
import det05SubagentFanout from './det-05-subagent-fanout.mjs';
import det07StdoutFlood from './det-07-stdout-flood.mjs';
import det08TestIntegrity from './det-08-test-integrity.mjs';
import det10FullRewrite from './det-10-full-rewrite.mjs';
import det09EditThrash from './det-09-edit-thrash.mjs';
import det06BoundedRead from './det-06-bounded-read.mjs';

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
  det20ScopeLock,
  det01Destructive,
  det02Secrets,
  boSec09SelfTranscript,
  det03ProtectedFiles,
  det04RetryLoop,
  det05SubagentFanout,
  det07StdoutFlood,
  det08TestIntegrity,
  det10FullRewrite,
  det09EditThrash,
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

function dispatchEvaluatedRule(ctx, rule, evalResult) {
  const { verdict, meta, action } = evalResult;
  if (meta.rawResponse) return meta.rawResponse;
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

  for (const stage of PRE_TOOL_STAGE_ORDER) {
    if (stageSet && !stageSet.has(stage)) continue;
    for (const rule of rules) {
      if (!rule || rule.hook !== hookName || rule.stage !== stage) continue;
      if (!matchesRuleTools(rule.tools, ctx.toolName)) continue;

      const evalResult = unwrapRuleEvaluation(rule.evaluate(ctx), rule);
      if (!evalResult) continue;
      const terminal = dispatchEvaluatedRule(ctx, rule, evalResult);
      if (terminal) return terminal;
    }
  }
  return null;
}
