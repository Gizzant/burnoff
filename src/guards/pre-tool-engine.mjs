/**
 * @file src/guards/pre-tool-engine.mjs
 * Pure ESM orchestrator for Claude Code `PreToolUse` evaluation.
 * Enforces `.burnoff.yaml` policy via the stage-ordered dispatching rule registry.
 */

import { getClientAdapter, normalizeHookEvent } from '../clients/detect.mjs';
import { tryTier1PreToolFastPath } from './tier1-fast-path.mjs';
import { acquireScopeLock } from './loop-breaker.mjs';
import { buildPreToolContext, countChangedLinesForEdit } from './pre-tool-context.mjs';
import { runPreToolRules } from './rules/index.mjs';
import { extractCoachTipContext, renderCoachHookOutput, resolveCoachTipDecision } from './coach-delivery.mjs';

const EDIT_WRITE_SCOPE_LOCK_REGEX = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/i;

export { countChangedLinesForEdit };

function finalizeCoachAdvisory(ctx, rawPath, options, cwdOptions, shouldPersistState) {
  const { finalize, state } = ctx;
  const tipCtx = extractCoachTipContext({
    verdict: state.advisoryNotice,
    rawPath,
    command: ctx.command
  });
  const coachDecision = resolveCoachTipDecision({
    tipId: tipCtx.tipId,
    values: tipCtx.values,
    client: ctx.client,
    sessionId: ctx.sessionId,
    cwd: ctx.baseCwd,
    priorSnap: ctx.priorSnap,
    shouldPersistState,
    nowMs: options.nowMs ?? Date.now(),
    cwdOptions
  });
  const rendered = renderCoachHookOutput({
    client: ctx.client,
    message: coachDecision.message,
    shown: coachDecision.shown
  });
  return finalize({
    ...rendered,
    coachFire: true,
    coachSilent: true,
    ...(coachDecision.tipId ? { tipId: coachDecision.tipId } : {}),
    shown: coachDecision.shown,
    ...(tipCtx.tipCount > 0 ? { tipCount: tipCtx.tipCount } : {}),
    ...(tipCtx.estTokens > 0 ? { estTokens: tipCtx.estTokens } : {}),
    ...(state.advisoryNotice.wouldHave ? { wouldHave: state.advisoryNotice.wouldHave } : {}),
    verdict: {
      ...state.advisoryNotice,
      coachSilent: true,
      ...(coachDecision.tipId ? { tipId: coachDecision.tipId } : {}),
      shown: coachDecision.shown,
      ...(tipCtx.estTokens > 0 ? { estTokens: tipCtx.estTokens } : {})
    }
  });
}

function finalizePreToolScopeLockAndAllow(ctx) {
  const {
    options,
    finalize,
    toolName,
    cwdOptions,
    guardsCfg,
    shouldPersistState,
    softPause,
    rawPath,
    ownerId,
    strictScopeLockDeny,
    evaluateAskWithSnooze,
    state
  } = ctx;

  // Acquire DET-20 concurrent scope lock when allowing Edit/Write/MultiEdit/NotebookEdit
  if (
    EDIT_WRITE_SCOPE_LOCK_REGEX.test(toolName) &&
    rawPath &&
    shouldPersistState &&
    guardsCfg.scopeLockEnabled !== false &&
    !softPause?.active &&
    ctx.effectiveMode !== 'off' &&
    !state.det20SnoozedOrPaused
  ) {
    const scopeLockRes = acquireScopeLock(
      {
        ownerId,
        scopes: [rawPath],
        ttlMs: Number(options.scopeLockTtlMs ?? guardsCfg.scopeLockTtlMs ?? 120_000),
        mergeOwnerScopes: true
      },
      { ...cwdOptions, nowMs: options.nowMs ?? Date.now() }
    );
    if (scopeLockRes && scopeLockRes.acquired === false && scopeLockRes.conflict) {
      const conflictVerdict = {
        detectorId: 'DET-20',
        triggered: true,
        decision: strictScopeLockDeny ? 'deny' : 'ask',
        subType: 'SCOPE_LOCK_CONFLICT',
        conflictingOwner: scopeLockRes.conflict.ownerId,
        conflictingScope: scopeLockRes.conflict.conflictingScope,
        targetFilePath: rawPath,
        reason:
          `[Burnoff DET-20 Concurrent Scope Lock] File "${rawPath}" is locked by worker "${scopeLockRes.conflict.ownerId}" ` +
          `(scope "${scopeLockRes.conflict.conflictingScope}"). Approve to continue, or run "burnoff allow DET-20" / "burnoff pause 15m" if that worker is inactive.`
      };
      if (strictScopeLockDeny) {
        return finalize({
          exitCode: 2,
          stdout: '',
          stderr: conflictVerdict.reason,
          verdict: conflictVerdict
        });
      }
      if (ctx.effectiveMode === 'coach') {
        state.advisoryNotice = ctx.appendAdvisory(state.advisoryNotice, {
          ...conflictVerdict,
          decision: 'allow',
          action: 'advisory',
          wouldHave: 'ask',
          additionalContext: conflictVerdict.reason
        });
      } else {
        const evaluated = evaluateAskWithSnooze(conflictVerdict, rawPath);
        if (!evaluated.snoozed) {
          return evaluated.response;
        }
      }
    }
  }

  if (state.advisoryNotice) {
    if (ctx.effectiveMode === 'coach') {
      return finalizeCoachAdvisory(ctx, rawPath, options, cwdOptions, shouldPersistState);
    }
    const advOut = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: state.advisoryNotice.additionalContext || state.advisoryNotice.reason
      }
    };
    return finalize({
      exitCode: 0,
      stdout: JSON.stringify(advOut),
      stderr: '',
      ...(state.advisoryNotice.wouldHave ? { wouldHave: state.advisoryNotice.wouldHave } : {}),
      verdict: state.advisoryNotice
    });
  }

  return finalize({
    exitCode: 0,
    stdout: '',
    stderr: '',
    verdict: { triggered: false, decision: 'allow', reason: null }
  });
}

function evaluatePreToolUseCore(event = {}, options = {}) {
  const { client, adapter, canonical } =
    event && event.__canonical === true
      ? {
          client: event.client || 'claude-code',
          adapter: getClientAdapter(event.client || 'claude-code'),
          canonical: event
        }
      : normalizeHookEvent(event, options);

  const finalize = (res) => {
    if (client === 'antigravity') return adapter.renderPre(res);
    if (client === 'claude-code' && canonical.hookEventName === 'PreSkillShellCommand') {
      return adapter.renderPre(res, { hookEventName: canonical.hookEventName });
    }
    return res;
  };

  const toolName = String(canonical.toolName || '');
  const fastAllowRes =
    options.noCache === true || options.noFastPath === true || options.stateDir
      ? null
      : tryTier1PreToolFastPath(
          {
            ...event,
            toolName,
            toolInput: canonical.toolInput,
            cwd: canonical.cwd || options.cwd || ''
          },
          options
        );
  if (fastAllowRes) {
    return finalize(fastAllowRes);
  }

  const ctx = buildPreToolContext(event, options, client, adapter, canonical, finalize);
  return runPreToolRules(ctx) || finalizePreToolScopeLockAndAllow(ctx);
}

/**
 * Evaluates a `PreToolUse` hook event and returns the host-formatted exit/stdout contract.
 */
export function runPreToolUseHook(event = {}, options = {}) {
  return evaluatePreToolUseCore(event, options);
}

export default { runPreToolUseHook };
