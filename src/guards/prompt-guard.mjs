/**
 * @file src/guards/prompt-guard.mjs
 * `UserPromptSubmit` guard engine:
 * - `DET-04`: Frustration / repeated-failure prompt cue coaching
 * - `DET-13`: LLM-as-linter/formatter detection (>=25 pasted code lines + format-only intent)
 * - `DET-14`: Conversational drip-feeding (>=4 micro-prompts <=15 words within 120s)
 * - `DET-17`: Vague architectural / refactor prompt gate (plan-first coaching)
 * - `BO-TTL-01`: Cold-cache resume warning when idle exceeds 5m / 1h cache TTL
 * - `BO-MOD-02`: Mid-session model or effort switch prefix-invalidation warning
 */

import path from 'node:path';
import { loadBurnoffPolicy } from '../config/policy.mjs';
import { readBreakerStateSnapshot, updateBreakerStateAtomicSync } from './loop-breaker.mjs';
import { evaluatePrefixIntegrity, resolveObservedTtlTier } from './prefix-guard.mjs';
import { resolveEffortLevel } from '../config/effort.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';
import { consumeCompactionBatonSync } from './compaction-baton.mjs';

const DEFAULT_CACHE_TTL_5M_MS = 5 * 60 * 1000;
const DEFAULT_CACHE_TTL_1H_MS = 60 * 60 * 1000;
const DRIP_FEED_WINDOW_MS = 120 * 1000;
const DRIP_FEED_MAX_WORDS = 15;
const DRIP_FEED_MIN_PROMPTS = 4;

const FORMAT_ONLY_INTENT_RE =
  /\b(?:fix\s+(?:the\s+)?indent(?:ation)?|reindent|sort\s+(?:the\s+)?imports?|organize\s+imports?|format\s+(?:this|the\s+code|the\s+file|code|file)|run\s+prettier|prettier|eslint|ruff\s+format|gofmt|rustfmt|tabs?\s+to\s+spaces?|spaces?\s+to\s+tabs?|fix\s+whitespace|clean\s+up\s+formatting|lint\s+(?:this|the\s+code|the\s+file))\b/i;
const FEATURE_OR_BUG_INTENT_RE =
  /\b(?:fix\s+(?:the\s+)?bug|implement|add\s+(?:a\s+)?feature|security\s+vuln|race\s+condition|memory\s+leak|failing\s+test|stack\s+trace|exception)\b/i;

const VAGUE_REFACTOR_INTENT_RE =
  /\b(?:refactor|rewrite|overhaul|redesign|rearchitect|re-architect|modernize|restructure|migrate)\b/i;
const RETRY_FRUSTRATION_RE =
  /\b(?:still\s+(?:broken|failing|errors?)|same\s+error|try\s+again|didn'?t\s+work|not\s+working|why\s+is\s+this\s+(?:still\s+)?failing)\b/i;

function countCodeLinesInPrompt(promptText = '') {
  const text = String(promptText || '');
  const fencedMatches = [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)];
  let fencedLines = 0;
  for (const m of fencedMatches) {
    const block = String(m[1] || '').trim();
    if (block) fencedLines += block.split(/\r?\n/).length;
  }
  const allLines = text.split(/\r?\n/);
  let codeLikeLines = 0;
  for (const line of allLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (
      /^(?:import|export|const|let|var|function|async\s+function|class|interface|type|def|async\s+def|func|pub\s+fn|return)\b/.test(
        trimmed
      ) ||
      /[{};]$/.test(trimmed) ||
      /^\s{2,}\S+/.test(line)
    ) {
      codeLikeLines += 1;
    }
  }
  return {
    totalLines: allLines.length,
    fencedLines,
    codeLikeLines,
    effectiveCodeLines: Math.max(fencedLines, codeLikeLines)
  };
}

function stripFencedBlocks(promptText = '') {
  return String(promptText || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .trim();
}

function countInstructionWords(promptText = '') {
  const plain = stripFencedBlocks(promptText);
  if (!plain) return 0;
  return plain.split(/\s+/).filter(Boolean).length;
}

function hasExplicitScopeOrPlan(promptText = '') {
  const plain = stripFencedBlocks(promptText);
  if (/(?:^|\s)(?:[\w.-]+\/)+[\w.-]+/.test(plain)) return true;
  if (/\b[\w-]+\.(?:mjs|cjs|js|jsx|ts|tsx|py|go|rs|java|rb|json|md|yml|yaml)\b/i.test(plain)) {
    return true;
  }
  if (/^\s*(?:\d+\.|[-*]\s+)\S+/m.test(plain)) return true;
  return false;
}

function normalizeModelValue(event = {}) {
  if (typeof event.model === 'string') return event.model.trim();
  if (event.model && typeof event.model === 'object') {
    return String(event.model.id || event.model.name || '').trim();
  }
  return '';
}

function evaluatePromptCoachChecks(promptText, guardsCfg, prior, nowMs, addFinding) {
  const coachActive = String(guardsCfg.mode || '').toLowerCase() === 'coach' || guardsCfg.promptCoachEnabled === true;
  const det13Active = guardsCfg.det13Enabled ?? coachActive;
  const det14Active = guardsCfg.det14Enabled ?? coachActive;
  const det17Active = guardsCfg.det17Enabled ?? coachActive;

  if (det13Active && promptText) {
    const codeStats = countCodeLinesInPrompt(promptText);
    if (
      FORMAT_ONLY_INTENT_RE.test(promptText) &&
      !FEATURE_OR_BUG_INTENT_RE.test(promptText) &&
      codeStats.effectiveCodeLines >= 25
    ) {
      addFinding(
        'DET-13',
        `[Burnoff DET-13 Local Formatter Coach] Prompt includes ~${codeStats.effectiveCodeLines} lines of pasted code for formatting/import-sorting. Run deterministic formatters locally (\`npx prettier --write\`, \`npx eslint --fix\`, \`ruff format\`, or \`gofmt\`) instead of paying LLM input+output tokens.`
      );
    }
  }

  const instructionWords = countInstructionWords(promptText);
  const prevRecentPrompts = Array.isArray(prior?.recentPrompts) ? prior.recentPrompts : [];
  const nextRecentPrompts = [
    ...prevRecentPrompts.filter(
      (entry) => entry && Number.isFinite(Number(entry.ts)) && nowMs - Number(entry.ts) <= DRIP_FEED_WINDOW_MS
    ),
    ...(promptText.trim() ? [{ ts: nowMs, wordCount: instructionWords }] : [])
  ].slice(-12);

  const recentShortPrompts = nextRecentPrompts.filter(
    (entry) => Number(entry.wordCount) > 0 && Number(entry.wordCount) <= DRIP_FEED_MAX_WORDS
  );
  const dripFeedActive = recentShortPrompts.length >= DRIP_FEED_MIN_PROMPTS;
  if (det14Active && dripFeedActive) {
    addFinding(
      'DET-14',
      `[Burnoff DET-14 Micro-Prompt Batching Coach] Detected ${recentShortPrompts.length} micro-prompts (<=${DRIP_FEED_MAX_WORDS} words) within 120s. Each incremental follow-up replays the full thread prefix; batch related UI/code changes into one numbered specification.`
    );
  }

  let unplannedRefactorFlag = Boolean(prior?.unplannedRefactorFlag);
  if (
    det17Active &&
    promptText &&
    instructionWords > 0 &&
    instructionWords <= 20 &&
    VAGUE_REFACTOR_INTENT_RE.test(promptText) &&
    !hasExplicitScopeOrPlan(promptText)
  ) {
    unplannedRefactorFlag = true;
    const preview = promptText.trim().replace(/\s+/g, ' ').slice(0, 80);
    addFinding(
      'DET-17',
      `[Burnoff DET-17 Plan-First Coach] Broad architectural prompt ("${preview}") lacks target file paths or verification criteria. Inspect affected modules, list acceptance tests, or use /plan before editing multiple files.`
    );
  }

  return { recentPrompts: nextRecentPrompts, dripFeedActive, unplannedRefactorFlag };
}

function evaluatePromptTtlChecks(event, prior, policy, nowMs, addFinding) {
  const observedTtlTier = resolveObservedTtlTier(event, {
    transcriptPath: event.transcript_path || event.transcriptPath || ''
  });
  const prevTtlTier = String(prior?.cacheTtlTier || policy.guards?.cacheTtlTier || '5m').toLowerCase();
  const ttlTier = String(observedTtlTier || event.cacheTtlTier || prevTtlTier || '5m').toLowerCase();
  if (prevTtlTier === '1h' && observedTtlTier === '5m') {
    addFinding(
      'BO-TTL-03',
      '[Burnoff BO-TTL-03 Silent TTL Downgrade] Observed prompt-cache TTL dropped from 1h to 5m (e.g., usage-credit downgrade or compaction boundary). Idle gaps over 5m will now trigger a full cold prefix rebuild.'
    );
  }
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
      `[Burnoff BO-TTL-01 Cold-Cache Resume Warning] Idle gap (${Math.round(elapsedMs / 1000)}s) exceeded the ${ttlTier} prompt-cache TTL. Cached prefix tokens have expired and will rebuild on this turn; consider /compact or starting a clean task.`
    );
  }
  return { observedTtlTier, ttlTier, effectiveTtlMs, ttlWarningShownAtTurn };
}

function persistPromptGuardState(sessionId, cwdOptions, stateUpdate) {
  try {
    updateBreakerStateAtomicSync(
      sessionId,
      (cur) => {
        const base = cur && typeof cur === 'object' ? { ...cur } : {};
        return {
          schemaVersion: '1.0.0',
          ...base,
          ...stateUpdate,
          sessionId,
          promptCount: Math.max(0, Number(base.promptCount || 0)) + 1
        };
      },
      cwdOptions
    );
  } catch (err) {
    noteSuppressed('guards:prompt_guard_write_breaker', err);
  }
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
  const stdoutObj = {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: combined
    },
    systemMessage: combined
  };
  return {
    exitCode: 0,
    stdout: JSON.stringify(stdoutObj),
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

function buildPromptGuardStatePatch(prefixEval, coachState, ttlState, event, incomingModel, incomingEffort, nowMs) {
  const patch = {
    ...prefixEval.nextStatePatch,
    ...coachState,
    lastTurnAtMs: nowMs,
    updatedAt: nowMs
  };
  if (ttlState.observedTtlTier || event.cacheTtlTier) patch.cacheTtlTier = ttlState.ttlTier;
  if (ttlState.ttlWarningShownAtTurn) patch.lastTtlWarnedAtMs = nowMs;
  if (incomingModel) patch.lastModel = incomingModel;
  if (incomingEffort) patch.lastEffort = incomingEffort;
  return patch;
}

function maybeCheckCompactionBatonAndRetry(
  event,
  promptText,
  shouldPersistState,
  guardsCfg,
  baseCwd,
  sessionId,
  cwdOptions,
  nowMs,
  prior,
  addFinding
) {
  if (shouldPersistState && guardsCfg.compactionBatonEnabled !== false) {
    const pendingBaton = consumeCompactionBatonSync(baseCwd, sessionId, { ...cwdOptions, nowMs });
    if (pendingBaton?.context) {
      addFinding('BO-CMP-01', pendingBaton.context);
    }
  }
  const consecutiveFailures = Math.max(0, Number(prior?.consecutiveFailures || 0));
  if (consecutiveFailures >= 2 && RETRY_FRUSTRATION_RE.test(promptText)) {
    const failedTool = prior?.lastFailedToolKey || 'recent tool';
    addFinding(
      'DET-04',
      `[Burnoff DET-04 Retry Loop Coach] Previous action failed ${consecutiveFailures} consecutive times (${failedTool}). Inspect the failing line/stack trace before retrying, or /rewind to the last clean checkpoint (keeping the prefix warm).`
    );
  }
}

function firstDefinedPromptString(...values) {
  for (const val of values) {
    if (val === undefined || val === null) continue;
    const str = String(val);
    if (str) return str;
  }
  return '';
}

function resolvePromptEvalContext(event, options) {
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
  return { promptText, sessionId, baseCwd, cwdOptions, policy, guardsCfg, shouldPersistState, nowMs, prior };
}

/**
 * Evaluates a `UserPromptSubmit` hook payload synchronously and persists prompt-level session telemetry.
 */
export function evaluateUserPromptSubmit(event = {}, options = {}) {
  const { promptText, sessionId, baseCwd, cwdOptions, policy, guardsCfg, shouldPersistState, nowMs, prior } =
    resolvePromptEvalContext(event, options);

  const warnings = [];
  const detectorIds = [];
  const addFinding = (id, msg) => {
    if (!detectorIds.includes(id)) detectorIds.push(id);
    warnings.push(msg);
  };

  maybeCheckCompactionBatonAndRetry(
    event,
    promptText,
    shouldPersistState,
    guardsCfg,
    baseCwd,
    sessionId,
    cwdOptions,
    nowMs,
    prior,
    addFinding
  );

  const coachState = evaluatePromptCoachChecks(promptText, guardsCfg, prior, nowMs, addFinding);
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
    const patch = buildPromptGuardStatePatch(
      prefixEval,
      coachState,
      ttlState,
      event,
      incomingModel,
      incomingEffort,
      nowMs
    );
    persistPromptGuardState(sessionId, cwdOptions, patch);
  }

  return formatPromptSubmitResponse(warnings, detectorIds);
}

export function runUserPromptSubmitHook(event = {}, options = {}) {
  return evaluateUserPromptSubmit(event, options);
}

export default {
  evaluateUserPromptSubmit,
  runUserPromptSubmitHook
};
