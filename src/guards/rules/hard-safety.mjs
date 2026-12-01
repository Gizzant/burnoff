/**
 * @file src/guards/rules/hard-safety.mjs
 * Stage 1 (`hard_safety`) PreToolUse rules: DET-20, DET-01, DET-02, BO-SEC-09, and DET-03.
 *
 * W2 Feature Freeze: DET-01, DET-02, and DET-03 are maintained as an accident backstop only
 * (regression/corpus fixes only; no new safety rules). In `guards.safety: "auto"`, DET-01/02
 * defer to advisory when dedicated guards (`dcg`, `cc-safety-net`) are installed.
 */

import { evaluateScopeAndQuotaBrake } from '../loop-breaker.mjs';
import {
  SHELL_TOOL_REGEX,
  evaluateDet01GitAndShellSafety,
  evaluateDet02SecretBoundary,
  evaluateDet03ProtectedFilesAskGate
} from '../shell-guard.mjs';

const READ_TOOL_REGEX = /^(?:Read|read_file|view_file)$/i;
const EDIT_WRITE_OR_READ_REGEX =
  /^(?:Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob|read_file|view_file|grep_search)$/i;
const SELF_TRANSCRIPT_JSONL_RE = /(?:^|[\\/])\.claude[\\/]projects[\\/][^\r\n'"]*?\.jsonl(?:\b|['"\s]|$)/i;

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

function deferSafetyVerdictIfExternalGuard(ctx, ruleId, rawResult) {
  if (!rawResult || !rawResult.verdict) return rawResult;
  if (ctx.safetyGuardMode === 'auto' && ctx.externalSafetyGuards?.detected) {
    const guardList = ctx.externalSafetyGuards.guards.join(', ');
    return {
      action: 'advisory',
      verdict: {
        ...rawResult.verdict,
        decision: 'allow',
        deferredToExternalGuard: ctx.externalSafetyGuards.guards[0],
        deferredGuards: ctx.externalSafetyGuards.guards,
        reason: `[Burnoff ${ruleId} Deferred to ${guardList}] ${rawResult.verdict.reason}`
      }
    };
  }
  return rawResult;
}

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
  summary: 'Destructive shell, recursive root/source delete, and git history/hook-bypass guard',

  evaluate(ctx) {
    const { event, options, toolName, guardsCfg, priorSnap, command, lastUserInput } = ctx;
    if (ctx.safetyGuardMode === 'off' || guardsCfg.det01Enabled === false || !command) return null;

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

    return deferSafetyVerdictIfExternalGuard(ctx, 'DET-01', {
      verdict,
      snoozeTarget: command,
      recordLedgerOnDeny: true,
      ledgerCategory: 'RING0_VIOLATION_BLOCKED',
      ring0Violation: true
    });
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
  summary: 'Sensitive secret, key, and credential read/shell boundary',

  evaluate(ctx) {
    const { options, toolName, baseCwd, guardsCfg, rawPath, command, guardMode, flightMode } = ctx;
    if (ctx.safetyGuardMode === 'off' || guardsCfg.det02Enabled === false) return null;

    const verdict = evaluateDet02SecretBoundary({
      toolName,
      filePath: rawPath,
      path: rawPath,
      cwd: baseCwd,
      command,
      mode: guardMode,
      flightMode,
      secretAllow: options.secretAllow ?? guardsCfg.secretAllow ?? []
    });
    if (!verdict?.triggered) return null;

    return deferSafetyVerdictIfExternalGuard(ctx, 'DET-02', {
      verdict,
      snoozeTarget: rawPath || command,
      recordLedgerOnDeny: true,
      ledgerCategory: 'RING0_VIOLATION_BLOCKED',
      ring0Violation: true
    });
  }
};

/** @type {import('../../types.mjs').Rule} */
const boSec09SelfTranscript = {
  id: 'BO-SEC-09',
  hook: 'PreToolUse',
  stage: 'hard_safety',
  tools: '*',
  domain: 'security',
  category: 'self_transcript_read',
  severity: 'info',
  defaultAction: 'advisory',
  summary: 'Self-transcript JSONL read advisory avoiding cch= hash echo',

  evaluate(ctx) {
    const { guardsCfg, toolName, rawPath, command } = ctx;
    if (guardsCfg.selfTranscriptReadGuardEnabled === false) return null;

    const isSelfTranscriptTarget =
      ((READ_TOOL_REGEX.test(toolName) || /^(?:Grep|Glob)$/i.test(toolName)) &&
        SELF_TRANSCRIPT_JSONL_RE.test(rawPath)) ||
      (SHELL_TOOL_REGEX.test(toolName) && SELF_TRANSCRIPT_JSONL_RE.test(command));

    if (!isSelfTranscriptTarget) return null;

    return {
      action: 'advisory',
      verdict: {
        detectorId: 'BO-SEC-09',
        triggered: true,
        decision: 'allow',
        subType: 'SELF_TRANSCRIPT_READ',
        reason:
          '[Burnoff BO-SEC-09 Self-Transcript Read Advisory] Reading or shelling into ~/.claude/projects/.../*.jsonl risks echoing per-request cch= billing hashes back into context and busting the prompt cache (#40652). Prefer `npx burnoff audit` or strip cch= tokens before printing.'
      }
    };
  }
};

/** @type {import('../../types.mjs').Rule} */
const det03ProtectedFiles = {
  id: 'DET-03',
  hook: 'PreToolUse',
  stage: 'hard_safety',
  tools: '*',
  domain: 'safety',
  category: 'protected_files',
  severity: 'medium',
  defaultAction: 'ask',
  summary: 'Protected migration, lockfile, and CI workflow modification ask gate',

  evaluate(ctx) {
    const { guardsCfg, toolName, rawPath } = ctx;
    if (ctx.safetyGuardMode === 'off' || guardsCfg.det03Enabled === false) return null;

    const verdict = evaluateDet03ProtectedFilesAskGate({
      toolName,
      filePath: rawPath
    });
    if (!verdict?.triggered || verdict.decision !== 'ask') return null;

    return {
      verdict,
      snoozeTarget: rawPath
    };
  }
};

export const HARD_SAFETY_RULES = Object.freeze([
  det20ScopeLock,
  det01Destructive,
  det02Secrets,
  boSec09SelfTranscript,
  det03ProtectedFiles
]);
