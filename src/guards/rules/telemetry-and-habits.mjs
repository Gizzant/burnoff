/**
 * @file src/guards/rules/telemetry-and-habits.mjs
 * Stage 3 (`telemetry_and_habits`) PreToolUse rules:
 * BO-MOD-02 (static prefix file edits) and BO-PFX-01 (prefix integrity).
 */

import path from 'node:path';
import { evaluatePrefixIntegrity } from '../prefix-guard.mjs';

/** @type {import('../../types.mjs').Rule} */
const boMod02StaticPrefix = {
  id: 'BO-MOD-02',
  hook: 'PreToolUse',
  stage: 'telemetry_and_habits',
  tools: '*',
  domain: 'model_effort',
  category: 'static_prefix_mutation',
  severity: 'low',
  defaultAction: 'advisory',
  summary: 'Mid-session edits to rules, .mcp.json, and subagent definitions',

  evaluate(ctx) {
    const tel = ctx.state.telemetry;
    if (!tel) return null;

    if (tel.isMutationTool && tel.isRulesOrMcpTarget) {
      ctx.state.advisoryNotice = ctx.appendAdvisory(ctx.state.advisoryNotice, {
        detectorId: 'BO-MOD-02',
        triggered: true,
        decision: 'allow',
        subType: 'STATIC_PREFIX_FILE_MUTATION',
        reason:
          `[Burnoff BO-MOD-02 Static Prefix Advisory] Editing "${tel.normRelTarget}" mid-session ` +
          '(takes effect after /clear, /compact, or restart; the current session keeps the version loaded at start).'
      });
    }

    if (tel.isMutationTool && tel.isSubagentDefinitionTarget && tel.isAfterTurnOne) {
      const agentName = path.basename(ctx.rawPath, path.extname(ctx.rawPath));
      ctx.state.advisoryNotice = ctx.appendAdvisory(ctx.state.advisoryNotice, {
        detectorId: 'BO-MOD-02',
        triggered: true,
        decision: 'allow',
        subType: 'SUBAGENT_DEFINITION_EDIT',
        reason:
          `[Burnoff BO-MOD-02 Static Prefix Advisory] Editing agent ${agentName} mid-session changes its system prompt ` +
          'for the next delegation; that spawn starts cold. Batch agent-definition edits between tasks.'
      });
    }

    return null;
  }
};

/** @type {import('../../types.mjs').Rule} */
const boPfx01PrefixIntegrity = {
  id: 'BO-PFX-01',
  hook: 'PreToolUse',
  stage: 'telemetry_and_habits',
  tools: '*',
  domain: 'prefix_stability',
  category: 'prefix_integrity',
  severity: 'high',
  defaultAction: 'advisory',
  summary: 'Mid-session static prefix mutations, toggles, model flips, and TTL boundaries',

  evaluate(ctx) {
    const tel = ctx.state.telemetry;
    if (!tel) return null;

    const prefixEval = evaluatePrefixIntegrity({
      event: ctx.event,
      prior: ctx.priorSnap,
      policy: ctx.policy,
      cwd: ctx.baseCwd,
      homeDir: ctx.options.homeDir,
      effectiveTtlMs: tel.effectiveTtlMs,
      nowMs: tel.telemetryNowMs,
      explicitModel: ctx.isSubagent ? '' : ctx.explicitEventModel,
      explicitEffort: ctx.isSubagent ? '' : ctx.explicitEffort,
      isSubagent: ctx.isSubagent,
      env: ctx.options.env
    });

    for (const finding of prefixEval.findings) {
      ctx.state.advisoryNotice = ctx.appendAdvisory(ctx.state.advisoryNotice, {
        detectorId: finding.detectorId,
        triggered: true,
        decision: 'allow',
        subType: finding.subType,
        reason: finding.reason
      });
    }
    tel.prefixNextStatePatch = prefixEval.nextStatePatch;
    return null;
  }
};

export const TELEMETRY_AND_HABITS_RULES = Object.freeze([boMod02StaticPrefix, boPfx01PrefixIntegrity]);
