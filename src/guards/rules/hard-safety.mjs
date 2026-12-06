/**
 * @file src/guards/rules/hard-safety.mjs
 * Stage 1 (`hard_safety`) PreToolUse rules: DET-20, DET-01 (opt-in), DET-02 (opt-in).
 */

import { evaluateScopeAndQuotaBrake } from '../loop-breaker.mjs';
import { evaluateSpendCircuitBreaker } from '../spend-tracker.mjs';
import { SHELL_TOOL_REGEX, evaluateDet01GitAndShellSafety, evaluateDet02SecretBoundary } from '../shell-guard.mjs';

const READ_TOOL_REGEX = /^(?:Read|read_file|view_file)$/i;
const EDIT_WRITE_OR_READ_REGEX =
  /^(?:Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob|read_file|view_file|grep_search)$/i;

/** @type {import('../../types.mjs').Rule} */
const det20ScopeLock = {
  id: 'DET-20',
  hook: 'PreToolUse',
  stage: 'hard_safety',
  tools: '*',
  domain: 'concurrency',
  category: 'scope_lock_quota',
  severity: 'high',
  defaultAction: 'ask',
  summary: 'Concurrent multi-agent file-scope lock, 5h/7d quota, and spend circuit breaker',

  evaluate(ctx) {
    const {
      event,
      options,
      toolName,
      cwdOptions,
      guardsCfg,
      shouldPersistState,
      rawPath,
      ownerId,
      isSubagent,
      sessionId,
      baseCwd,
      policy,
      canonical,
      modelId
    } = ctx;

    const spendVerdict = evaluateSpendCircuitBreaker(
      {
        sessionId: sessionId || event.session_id || event.sessionId || 'default',
        cwd: baseCwd,
        transcriptPath: canonical?.transcriptPath || event.transcript_path || event.transcriptPath || '',
        budget: options?.budget || policy?.budget || {},
        model: modelId || event.model,
        inlineUsage: event.usage || canonical?.raw?.usage
      },
      {
        ...cwdOptions,
        budget: options?.budget || policy?.budget,
        persistState: shouldPersistState
      }
    );
    if (spendVerdict?.triggered && ctx.effectiveMode !== 'coach') {
      if (spendVerdict.decision === 'deny') {
        return {
          action: 'deny',
          verdict: spendVerdict,
          recordLedgerOnDeny: true,
          ledgerCategory: 'RING0_VIOLATION_BLOCKED'
        };
      }
      ctx.state.advisoryNotice = ctx.appendAdvisory(ctx.state.advisoryNotice, spendVerdict);
    }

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

/** @type {import('../../types.mjs').Rule} */
const det01Destructive = {
  id: 'DET-01',
  hook: 'PreToolUse',
  stage: 'hard_safety',
  tools: SHELL_TOOL_REGEX,
  domain: 'safety',
  category: 'shell_git',
  severity: 'critical',
  defaultAction: 'deny',
  summary: 'Opt-in destructive shell, recursive root/source delete, and git history/hook-bypass backstop',

  evaluate(ctx) {
    const { event, options, toolName, guardsCfg, priorSnap, command, lastUserInput } = ctx;
    if (ctx.safetyGuardMode !== 'on' || guardsCfg.det01Enabled === false || !command) return null;

    const verdict = evaluateDet01GitAndShellSafety({
      toolName,
      command,
      walkedCommands: ctx.getWalkedCommands?.(),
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

/** @type {import('../../types.mjs').Rule} */
const det02Secrets = {
  id: 'DET-02',
  hook: 'PreToolUse',
  stage: 'hard_safety',
  tools: '*',
  domain: 'safety',
  category: 'secret_boundary',
  severity: 'critical',
  defaultAction: 'deny',
  summary: 'Opt-in sensitive secret, key, and credential read/shell boundary backstop',

  evaluate(ctx) {
    const { event, options, toolName, baseCwd, guardsCfg, rawPath, tIn, command, guardMode, flightMode } = ctx;
    if (ctx.safetyGuardMode !== 'on' || guardsCfg.det02Enabled === false) return null;

    const verdict = evaluateDet02SecretBoundary({
      toolName,
      filePath: rawPath,
      path: rawPath,
      pattern: tIn?.pattern ?? event.pattern,
      glob: tIn?.glob ?? event.glob,
      cwd: baseCwd,
      command,
      walkedCommands: ctx.getWalkedCommands?.(),
      mode: guardMode,
      flightMode,
      secretAllow: options.secretAllow ?? guardsCfg.secretAllow ?? []
    });
    if (!verdict?.triggered) return null;

    return {
      verdict,
      snoozeTarget: rawPath || command,
      recordLedgerOnDeny: true,
      ledgerCategory: 'RING0_VIOLATION_BLOCKED',
      ring0Violation: true
    };
  }
};

export const HARD_SAFETY_RULES = Object.freeze([det20ScopeLock, det01Destructive, det02Secrets]);
