/**
 * @file src/guards/prompt-guard.mjs
 * `UserPromptSubmit` guard engine:
 * - `DET-04`: Frustration / repeated-failure prompt cue coaching
 * - `BO-TTL-01`: Cold-cache resume warning when idle exceeds 5m / 1h cache TTL
 * - `BO-MOD-02`: Mid-session model, effort, or static prefix integrity warnings
 */

import path from 'node:path';
import { loadBurnoffPolicy } from '../config/policy.mjs';
import { resolveEffectiveMode } from '../config/mode.mjs';
import { readBreakerStateSnapshot, updateBreakerStateAtomicSync } from './loop-breaker.mjs';
import { readWorkspaceControlState } from './snooze.mjs';
import { evaluatePrefixIntegrity, resolveObservedTtlTier } from './prefix-guard.mjs';
import { resolveEffortLevel } from '../config/effort.mjs';
import { resolveModelRateCard } from '../config/pricing.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';

const DEFAULT_CACHE_TTL_5M_MS = 5 * 60 * 1000;
const DEFAULT_CACHE_TTL_1H_MS = 60 * 60 * 1000;
const RETRY_FRUSTRATION_RE =
  /\b(?:still\s+(?:broken|failing|errors?)|same\s+error|try\s+again|didn'?t\s+work|not\s+working|why\s+is\s+this\s+(?:still\s+)?failing)\b/i;

function normalizeModelValue(event = {}) {
  if (typeof event.model === 'string') return event.model.trim();
  if (event.model && typeof event.model === 'object') return String(event.model.id || event.model.name || '').trim();
  return '';
}

function firstDefinedPromptString(...values) {
  for (const val of values) {
    if (val === undefined || val === null) continue;
    const str = String(val);
    if (str) return str;
  }
  return '';
}

/**
 * Describes what a cold resume re-writes: the last recorded context size and, when the session model has a
 * priced rate card, the estimated cost at that model's cache-write rate for the active TTL tier.
 * Returns an empty string when no context size was recorded, so the warning keeps its plain wording.
 */
function describeColdResumeRebuild(event, prior, ttlTier) {
  const contextTokens = Math.max(0, Math.round(Number(prior?.lastPromptTokens || 0)));
  if (!(contextTokens > 0)) return '';
  let costNote = '';
  try {
    const model = normalizeModelValue(event) || String(prior?.lastModel || '');
    const card = model ? resolveModelRateCard({ model }) : null;
    const writeRate = Number(ttlTier === '1h' ? card?.write1hPer1M : card?.write5mPer1M);
    if (card && card.unmappedModel !== true && Number.isFinite(writeRate) && writeRate > 0) {
      const usd = (contextTokens / 1_000_000) * writeRate;
      costNote = ` (~$${usd.toFixed(2)} est. at the ${ttlTier} cache-write list rate)`;
    }
  } catch (err) {
    noteSuppressed('guards:prompt_ttl_rebuild_cost', err);
  }
  return ` This turn will re-write about ${contextTokens.toLocaleString('en-US')} context tokens${costNote}.`;
}

function evaluatePromptTtlChecks(event, prior, policy, nowMs, addFinding) {
  const observedTtlTier = resolveObservedTtlTier(event, {
    transcriptPath: event.transcript_path || event.transcriptPath || ''
  });
  const prevTtlTier = String(prior?.cacheTtlTier || policy.guards?.cacheTtlTier || '5m').toLowerCase();
  const ttlTier = String(observedTtlTier || event.cacheTtlTier || prevTtlTier || '5m').toLowerCase();
  const effectiveTtlMs = ttlTier === '1h' ? DEFAULT_CACHE_TTL_1H_MS : DEFAULT_CACHE_TTL_5M_MS;
  const explicitIdleMs = Number(event.idle_ms ?? event.idleMs);
  const elapsedMs = Number.isFinite(explicitIdleMs)
    ? explicitIdleMs
    : prior?.lastTurnAtMs
      ? Math.max(0, nowMs - Number(prior.lastTurnAtMs))
      : 0;
  let ttlWarningShownAtTurn = false;
  if (elapsedMs > effectiveTtlMs) {
    ttlWarningShownAtTurn = true;
    addFinding(
      'BO-TTL-01',
      `[Burnoff BO-TTL-01 Cold-Cache Resume Warning] Idle gap (${Math.round(elapsedMs / 1000)}s) exceeded the ${ttlTier} prompt-cache TTL. Cached prefix tokens have expired and will rebuild on this turn; consider /compact or starting a clean task.${describeColdResumeRebuild(event, prior, ttlTier)}`
    );
  }
  return { observedTtlTier, ttlTier, effectiveTtlMs, ttlWarningShownAtTurn };
}

function formatPromptSubmitResponse(warnings, detectorIds) {
  if (warnings.length === 0) {
    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
      detectorIds: [],
      verdict: { triggered: false, decision: 'allow', detectorIds: [], reason: null }
    };
  }
  const combined = warnings.join('\n');
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: combined },
      systemMessage: combined
    }),
    stderr: '',
    detectorIds,
    verdict: {
      triggered: true,
      detectorId: detectorIds[0],
      detectorIds,
      decision: 'allow',
      reason: combined,
      additionalContext: combined
    }
  };
}

/**
 * Evaluates a `UserPromptSubmit` hook payload synchronously and persists prompt-level session telemetry.
 */
export function evaluateUserPromptSubmit(event = {}, options = {}) {
  const promptText = firstDefinedPromptString(event.prompt, event.user_prompt, event.message, event.text);
  const sessionId = firstDefinedPromptString(event.session_id, event.sessionId, event.conversationId) || 'default';
  const rawCwd = firstDefinedPromptString(event.cwd, options.cwd).trim();
  const baseCwd = rawCwd ? path.resolve(rawCwd) : process.cwd();
  const cwdOptions = { ...(rawCwd ? { ...options, cwd: baseCwd } : options), client: options.client || 'claude-code' };
  const policy = options.policy || loadBurnoffPolicy(baseCwd);
  const guardsCfg = policy.guards || {};
  const shouldPersistState =
    options.persistState !== false && Boolean(rawCwd || options.breakerStatePath || options.persistState);
  const rawNow = event.timestamp ?? options.nowMs;
  const nowMs = Number.isFinite(Number(rawNow)) ? Number(rawNow) : Date.now();
  const prior = shouldPersistState ? readBreakerStateSnapshot(sessionId, cwdOptions) : null;

  const warnings = [];
  const detectorIds = [];
  const addFinding = (id, msg) => {
    if (!detectorIds.includes(id)) detectorIds.push(id);
    warnings.push(msg);
  };

  const consecutiveFailures = Math.max(0, Number(prior?.consecutiveFailures || 0));
  if (consecutiveFailures >= 2 && RETRY_FRUSTRATION_RE.test(promptText)) {
    const failedTool = prior?.lastFailedToolKey || 'recent tool';
    addFinding(
      'DET-04',
      `[Burnoff DET-04 Retry Loop Coach] Previous action failed ${consecutiveFailures} consecutive times (${failedTool}). Inspect the failing line/stack trace before retrying, or /rewind to the last clean checkpoint (keeping the prefix warm).`
    );
  }

  const ttlState = evaluatePromptTtlChecks(event, prior, policy, nowMs, addFinding);
  const incomingModel = normalizeModelValue(event);
  const incomingEffort = resolveEffortLevel(event, { env: options.env });
  const prefixEval = evaluatePrefixIntegrity({
    event,
    prior,
    policy,
    cwd: baseCwd,
    homeDir: options.homeDir,
    effectiveTtlMs: ttlState.effectiveTtlMs,
    nowMs,
    explicitModel: incomingModel,
    explicitEffort: incomingEffort,
    env: options.env
  });
  for (const finding of prefixEval.findings) {
    addFinding(finding.detectorId, finding.reason);
  }

  if (shouldPersistState && guardsCfg.promptGuardPersist !== false) {
    const patch = {
      ...prefixEval.nextStatePatch,
      lastTurnAtMs: nowMs,
      updatedAt: nowMs,
      ...(ttlState.observedTtlTier || event.cacheTtlTier ? { cacheTtlTier: ttlState.ttlTier } : {}),
      ...(ttlState.ttlWarningShownAtTurn ? { lastTtlWarnedAtMs: nowMs } : {}),
      ...(incomingModel ? { lastModel: incomingModel } : {}),
      ...(incomingEffort ? { lastEffort: incomingEffort } : {})
    };
    try {
      updateBreakerStateAtomicSync(
        sessionId,
        (cur) => ({
          schemaVersion: '1.0.0',
          ...(cur && typeof cur === 'object' ? cur : {}),
          ...patch,
          sessionId,
          promptCount: Math.max(0, Number(cur?.promptCount || 0)) + 1
        }),
        cwdOptions
      );
    } catch (err) {
      noteSuppressed('guards:prompt_guard_write_breaker', err);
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
    return formatPromptSubmitResponse([], []);
  }
  return formatPromptSubmitResponse(warnings, detectorIds);
}

export function runUserPromptSubmitHook(event = {}, options = {}) {
  return evaluateUserPromptSubmit(event, options);
}

export default { evaluateUserPromptSubmit, runUserPromptSubmitHook };
