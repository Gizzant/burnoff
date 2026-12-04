/**
 * @file src/guards/model-switch-hook.mjs
 * Claude Code `PreModelSwitch` / `PostModelSwitch` handler (`BO-MOD-02`).
 *
 * - `PreModelSwitch` (`from_model`, `to_model`): advisory by default; exit `2` only when
 *   `guards.modelSwitchAction: deny` and a warm prefix or A->B->A ping-pong is at stake.
 * - `PostModelSwitch`: observational; records `lastModel` / `recentModels` and emits a concise
 *   cache-rebuild advisory when the switch abandoned a warm prefix.
 *
 * Lives beside (not inside) `prefix-guard.mjs` because `loop-breaker.mjs` already imports
 * `prefix-guard.mjs`; the pure scoring lives in `evaluateModelSwitch` there.
 */

import path from 'node:path';
import { loadBurnoffPolicy } from '../config/policy.mjs';
import { resolveEffectiveMode } from '../config/mode.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';
import { readBreakerStateSnapshot, updateBreakerStateAtomicSync } from './loop-breaker.mjs';
import { readWorkspaceControlState } from './snooze.mjs';
import { evaluateModelSwitch } from './prefix-guard.mjs';

const DEFAULT_CACHE_TTL_5M_MS = 5 * 60 * 1000;
const DEFAULT_CACHE_TTL_1H_MS = 60 * 60 * 1000;

export function isModelSwitchEvent(event = {}, options = {}) {
  const name = String(event?.hook_event_name || event?.hookEventName || options?.hookEventName || '');
  return /^(?:Pre|Post)ModelSwitch$/i.test(name.trim());
}

/**
 * Evaluates a `PreModelSwitch` or `PostModelSwitch` payload and persists post-switch state.
 */
export function runModelSwitchHook(event = {}, options = {}) {
  const hookEventName = String(event.hook_event_name || event.hookEventName || options.hookEventName || '').trim();
  const isPost = /^PostModelSwitch$/i.test(hookEventName);
  const sessionId = String(event.session_id || event.sessionId || options.sessionId || 'default');
  const rawCwd = String(event.cwd || options.cwd || '').trim();
  const baseCwd = rawCwd ? path.resolve(rawCwd) : process.cwd();
  const cwdOptions = { ...(rawCwd ? { ...options, cwd: baseCwd } : options) };
  const policy = options.policy || loadBurnoffPolicy(baseCwd);
  const shouldPersistState =
    options.persistState !== false && Boolean(rawCwd || options.breakerStatePath || options.persistState);

  const rawNow = options.nowMs ?? event.timestamp;
  const nowMs = Number.isFinite(Number(rawNow)) ? Number(rawNow) : Date.now();

  let prior = null;
  if (shouldPersistState) {
    try {
      prior = readBreakerStateSnapshot(sessionId, cwdOptions);
    } catch (err) {
      noteSuppressed('guards:model_switch_read_breaker', err);
    }
  }

  const ttlTier = String(
    event.cacheTtlTier || prior?.cacheTtlTier || policy.guards?.cacheTtlTier || '5m'
  ).toLowerCase();
  const evalResult = evaluateModelSwitch({
    phase: isPost ? 'post' : 'pre',
    event,
    prior,
    policy,
    effectiveTtlMs: ttlTier === '1h' ? DEFAULT_CACHE_TTL_1H_MS : DEFAULT_CACHE_TTL_5M_MS,
    nowMs,
    env: options.env
  });

  if (isPost && shouldPersistState && Object.keys(evalResult.nextStatePatch).length > 0) {
    try {
      updateBreakerStateAtomicSync(
        sessionId,
        (cur) => ({
          schemaVersion: '1.0.0',
          ...(cur && typeof cur === 'object' ? cur : {}),
          ...evalResult.nextStatePatch,
          sessionId,
          updatedAt: nowMs
        }),
        cwdOptions
      );
    } catch (err) {
      noteSuppressed('guards:model_switch_write_breaker', err);
    }
  }

  const snoozeDoc =
    options.snoozeDoc !== undefined
      ? options.snoozeDoc
      : shouldPersistState
        ? readWorkspaceControlState({ nowMs }, cwdOptions).doc
        : null;
  const effectiveMode = options.effectiveMode || resolveEffectiveMode({ policy, snoozeDoc, env: options.env }).mode;

  if (effectiveMode === 'off') {
    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
      detectorIds: [],
      verdict: { triggered: false, decision: 'allow', detectorIds: [], reason: null }
    };
  }

  const detectorIds = [...new Set(evalResult.findings.map((f) => f.detectorId))];
  const subTypes = [...new Set(evalResult.findings.map((f) => f.subType).filter(Boolean))];
  const reason = evalResult.findings.map((f) => f.reason).join('\n');

  if (evalResult.decision === 'deny') {
    if (effectiveMode === 'coach') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ systemMessage: reason }),
        stderr: '',
        detectorIds,
        wouldHave: 'deny',
        verdict: {
          triggered: true,
          detectorId: detectorIds[0],
          detectorIds,
          ...(subTypes[0] ? { subType: subTypes[0], subTypes } : {}),
          decision: 'allow',
          action: 'advisory',
          wouldHave: 'deny',
          reason,
          additionalContext: reason
        }
      };
    }
    return {
      exitCode: 2,
      stdout: '',
      stderr: reason,
      detectorIds,
      verdict: {
        triggered: true,
        detectorId: detectorIds[0],
        detectorIds,
        ...(subTypes[0] ? { subType: subTypes[0], subTypes } : {}),
        decision: 'deny',
        reason
      }
    };
  }

  if (!reason) {
    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
      detectorIds: [],
      verdict: { triggered: false, decision: 'allow', detectorIds: [], reason: null }
    };
  }

  return {
    exitCode: 0,
    stdout: JSON.stringify({ systemMessage: reason }),
    stderr: '',
    detectorIds,
    verdict: {
      triggered: true,
      detectorId: detectorIds[0],
      detectorIds,
      ...(subTypes[0] ? { subType: subTypes[0], subTypes } : {}),
      decision: 'allow',
      reason,
      additionalContext: reason
    }
  };
}

export default { isModelSwitchEvent, runModelSwitchHook };
