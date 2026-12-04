/**
 * @file src/guards/pre-tool-context.mjs
 * Builds normalized `PreToolContext` state, snooze evaluators, and advisory helpers for `PreToolUse`.
 */

import path from 'node:path';
import { loadBurnoffPolicy } from '../config/policy.mjs';
import { resolveEffectiveMode } from '../config/mode.mjs';
import { computeTotalPromptTokens } from '../config/loader.mjs';
import { resolveEffortLevel } from '../config/effort.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';
import { appendFireLogEntry, classifyOpClass, sanitizeFireTarget } from '../storage/fire-log.mjs';
import { readBreakerStateSnapshot, updateBreakerStateAtomicSync } from './loop-breaker.mjs';
import { normalizeShellCommandInput, walkCommands } from './shell-walker.mjs';
import { consumeMatchingAskSnoozeAtomicSync, matchesSnoozeEntry, readWorkspaceControlState } from './snooze.mjs';

const SINGLE_EDIT_RE = /^(?:Edit|edit_file|replace_file_content)$/i;
const MULTI_EDIT_RE = /^(?:MultiEdit|multi_replace_file_content)$/i;
const WRITE_TOOL_RE = /^(?:Write|write_file|write_to_file)$/i;

function lineCount(value) {
  return typeof value === 'string' && value.length > 0 ? value.split(/\r?\n/).length : 0;
}

/**
 * Counts the affected line span of an edit/write tool payload.
 * @param {string} toolName
 * @param {Record<string, any>} [tIn]
 */
export function countChangedLinesForEdit(toolName, tIn = {}) {
  const tn = String(toolName || '');
  if (SINGLE_EDIT_RE.test(tn)) {
    return Math.max(
      lineCount(tIn.old_string ?? tIn.TargetContent ?? tIn.Target ?? ''),
      lineCount(tIn.new_string ?? tIn.ReplacementContent ?? tIn.Replacement ?? '')
    );
  }
  if (MULTI_EDIT_RE.test(tn) && Array.isArray(tIn.edits || tIn.ReplacementChunks)) {
    const edits = tIn.edits || tIn.ReplacementChunks;
    return edits.reduce(
      (sum, e) =>
        sum +
        Math.max(
          lineCount(e?.old_string ?? e?.TargetContent ?? e?.Target ?? ''),
          lineCount(e?.new_string ?? e?.ReplacementContent ?? e?.Replacement ?? '')
        ),
      0
    );
  }
  if (WRITE_TOOL_RE.test(tn)) {
    return lineCount(tIn.content ?? tIn.CodeContent ?? tIn.Content ?? '');
  }
  return 0;
}

function warnOnPolicyParseError({ policy, priorSnap, shouldPersistState, sessionId, cwdOptions, options }) {
  if (!policy?.exists || !policy?.parseError || priorSnap?.policyParseErrorWarned) return;
  const writeStderr = options.stderrWrite || ((msg) => globalThis.process?.stderr?.write?.(msg));
  const errDetail = policy.parseErrorMessage ? `: ${policy.parseErrorMessage}` : '';
  writeStderr(
    `[Burnoff Policy Warning] Failed to parse ${path.basename(policy.sourcePath || '.burnoff.yaml')}${errDetail}; falling back to safe defaults.\n`
  );
  if (!shouldPersistState) return;
  try {
    updateBreakerStateAtomicSync(
      sessionId,
      (prior) => ({
        ...(prior && typeof prior === 'object' ? prior : {}),
        schemaVersion: '1.0.0',
        sessionId,
        policyParseErrorWarned: true,
        updatedAt: options.nowMs ?? Date.now()
      }),
      cwdOptions
    );
  } catch (warnErr) {
    noteSuppressed('guards:pre_tool_policy_parse_warn', warnErr);
  }
}

function findSnoozeMatch({ options, verdict, targetText, evalNowMs, shouldPersistState, sessionId, cwdOptions }) {
  if (Array.isArray(options.snoozes)) {
    const memHit = options.snoozes.find((entry) =>
      matchesSnoozeEntry(entry, { detectorId: verdict.detectorId, target: targetText, nowMs: evalNowMs })
    );
    if (!memHit) return null;
    if (memHit.remaining !== null && memHit.remaining !== undefined) {
      memHit.remaining = Math.max(0, Number(memHit.remaining) - 1);
    }
    return { matched: true, source: 'memory', grant: memHit };
  }
  if (!shouldPersistState) return null;
  return consumeMatchingAskSnoozeAtomicSync(
    { sessionId, detectorId: verdict.detectorId, target: targetText, nowMs: evalNowMs },
    cwdOptions
  );
}

// Resolves interactive `ask` verdicts against active workspace soft pause & session/workspace snoozes.
// Security invariant: NEVER invoke for `deny` / `exitCode: 2` verdicts.
function createEvaluateAskWithSnooze({
  options,
  softPause,
  effectiveMode = 'auto',
  finalize,
  shouldPersistState,
  sessionId,
  cwdOptions,
  baseCwd,
  toolName,
  command,
  rawPath
}) {
  const recordOverride = (verdict, evalNowMs) => {
    if (!shouldPersistState || !verdict?.detectorId) return;
    appendFireLogEntry(
      {
        ts: evalNowMs,
        sessionId,
        ruleId: verdict.detectorId,
        action: 'override',
        tool: toolName,
        target: sanitizeFireTarget({ command, filePath: rawPath, cwd: baseCwd }),
        opClass: classifyOpClass({
          ruleId: verdict.detectorId,
          subType: verdict.subType || '',
          tool: toolName,
          command,
          filePath: rawPath
        })
      },
      { ...cwdOptions, cwd: baseCwd }
    );
  };
  return (verdict, targetText = '') => {
    const evalNowMs = options.nowMs ?? Date.now();
    if (effectiveMode === 'off') {
      return {
        snoozed: true,
        paused: false,
        response: finalize({
          exitCode: 0,
          stdout: '',
          stderr: '',
          verdict: { ...verdict, decision: 'allow' }
        })
      };
    }
    if (softPause?.active) {
      recordOverride(verdict, evalNowMs);
      const remMins = Math.max(1, Math.ceil((softPause.remainingMs || 0) / 60_000));
      return {
        snoozed: true,
        paused: true,
        response: finalize({
          exitCode: 0,
          stdout: '',
          stderr: '',
          snoozed: true,
          paused: true,
          verdict: {
            ...verdict,
            decision: 'allow',
            snoozed: true,
            paused: true,
            reason: `[Burnoff Paused] Soft gate ${verdict.detectorId} paused (${remMins}m left).`
          }
        })
      };
    }

    const match = findSnoozeMatch({
      options,
      verdict,
      targetText,
      evalNowMs,
      shouldPersistState,
      sessionId,
      cwdOptions
    });
    if (match?.matched) {
      recordOverride(verdict, evalNowMs);
      return {
        snoozed: true,
        response: finalize({
          exitCode: 0,
          stdout: '',
          stderr: '',
          snoozed: true,
          verdict: {
            ...verdict,
            decision: 'allow',
            snoozed: true,
            snoozeGrantId: match.grant?.id || null,
            reason: `[Burnoff Snoozed ${verdict.detectorId}] Allowed via active ${match.source || 'session'} grant.`
          }
        })
      };
    }

    const askOut = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason: verdict.reason
      }
    };
    return {
      snoozed: false,
      response: finalize({
        exitCode: 0,
        stdout: JSON.stringify(askOut),
        stderr: '',
        verdict
      })
    };
  };
}

function createAppendAdvisory(softPause, effectiveMode = 'auto') {
  return (existing, nextVerdict) => {
    if (!nextVerdict) return existing;
    if ((softPause?.active || effectiveMode === 'off') && !nextVerdict.ring0) return existing;
    if (!existing) return nextVerdict;
    const wouldHave = existing.wouldHave || nextVerdict.wouldHave || null;
    return {
      ...existing,
      ...(wouldHave ? { wouldHave } : {}),
      additionalContext: [
        existing.additionalContext || existing.reason,
        nextVerdict.additionalContext || nextVerdict.reason
      ]
        .filter(Boolean)
        .join('\n'),
      reason: [existing.reason, nextVerdict.reason].filter(Boolean).join('\n')
    };
  };
}

function resolveTargetFilePath(tIn, event) {
  return String(
    tIn.file_path || tIn.notebook_path || tIn.filePath || tIn.path || tIn.Path || tIn.TargetFile || event.filePath || ''
  ).trim();
}

function resolveSubagentFlag(canonical, event) {
  return Boolean(
    canonical.isSidechain ||
    canonical.agentId ||
    canonical.parentToolUseId ||
    event.isSidechain ||
    event.is_sidechain ||
    event.agent_id ||
    event.agentId ||
    event.parent_tool_use_id ||
    event.parentToolUseId
  );
}

function resolvePromptTokens(event) {
  const eventUsage = event.usage || event.context_window?.current_usage || null;
  return Math.max(computeTotalPromptTokens(event), eventUsage ? computeTotalPromptTokens(eventUsage) : 0);
}

function resolveEffortContext(event, canonical, priorSnap, options) {
  const explicitEffort = resolveEffortLevel(event, { explicitEffort: canonical.effort, env: options.env });
  const effortTier =
    explicitEffort ||
    resolveEffortLevel(event, {
      priorEffort: priorSnap?.lastEffort,
      transcriptPath: canonical.transcriptPath,
      env: options.env
    });
  return { explicitEffort, effortTier };
}

function resolvePersistenceFlags(options, canonical, rawCwd) {
  const hasCwd = Boolean(rawCwd || options.cwd);
  return {
    shouldPersistState:
      options.persistState !== false && Boolean(hasCwd || options.breakerStatePath || options.persistState),
    canRecordLedger: options.recordLedger !== false && Boolean(hasCwd || options.ledgerPath || options.recordLedger)
  };
}

function resolveEventIdentityAndModes(canonical, event, options, guardsCfg, sessionId) {
  const model = canonical.model ? String(canonical.model) : '';
  return {
    modelId: model || 'claude-sonnet-5-5',
    explicitEventModel: model.trim(),
    lastUserInput: canonical.lastUserInput || '',
    guardMode: event.mode ?? options.mode ?? guardsCfg.mode ?? 'guard',
    flightMode: event.flightMode ?? options.flightMode,
    ownerId: String(canonical.agentId || event.ownerId || event.agentId || event.subagentId || sessionId),
    strictScopeLockDeny: Boolean(options.scopeLockStrictDeny ?? guardsCfg.scopeLockStrictDeny)
  };
}

/**
 * Constructs the normalized context passed through every PreToolUse stage/rule.
 * @returns {import('../types.mjs').PreToolContext}
 */
export function buildPreToolContext(event, options, client, adapter, canonical, finalize) {
  const toolName = String(canonical.toolName || '');
  const sessionId = String(canonical.sessionId || 'default');
  const rawCwd = canonical.cwd || options.cwd || '';
  const cwdOptions = { ...(rawCwd ? { ...options, cwd: rawCwd } : options), client };
  const baseCwd = rawCwd ? path.resolve(String(rawCwd)) : process.cwd();
  const policy = options.policy || loadBurnoffPolicy(baseCwd);
  const guardsCfg = policy.guards || {};
  const { shouldPersistState, canRecordLedger } = resolvePersistenceFlags(options, canonical, rawCwd);

  const priorSnap = shouldPersistState ? readBreakerStateSnapshot(sessionId, cwdOptions) : null;
  const controlState = shouldPersistState
    ? readWorkspaceControlState({ nowMs: options.nowMs ?? Date.now() }, cwdOptions)
    : { softPause: { active: false }, doc: null };
  const softPause = controlState.softPause;
  const snoozeDoc = options.snoozeDoc !== undefined ? options.snoozeDoc : controlState.doc;
  const effectiveMode = options.effectiveMode || resolveEffectiveMode({ policy, snoozeDoc, env: options.env }).mode;
  warnOnPolicyParseError({ policy, priorSnap, shouldPersistState, sessionId, cwdOptions, options });

  const tIn = canonical.toolInput || {};
  const { explicitEffort, effortTier } = resolveEffortContext(event, canonical, priorSnap, options);
  const modes = resolveEventIdentityAndModes(canonical, event, options, guardsCfg, sessionId);
  const rawSafetyMode = String(options.safetyGuards ?? guardsCfg.safety ?? 'off')
    .trim()
    .toLowerCase();
  const safetyGuardMode = rawSafetyMode === 'on' ? 'on' : 'off';
  const externalSafetyGuards = options.externalSafetyGuards ?? { detected: false, guards: [], sources: [] };

  const command = normalizeShellCommandInput(tIn.command ?? tIn.CommandLine ?? tIn.cmd ?? event.command ?? '');
  const rawPath = resolveTargetFilePath(tIn, event);
  /** @type {Array<Record<string, any>> | null} */
  let walkedCommandsCache = null;
  const getWalkedCommands = () => {
    if (walkedCommandsCache === null) {
      walkedCommandsCache = command ? Array.from(walkCommands(command, { toolName, maxDepth: 4 })) : [];
    }
    return walkedCommandsCache;
  };

  return {
    event,
    options,
    client,
    adapter,
    canonical,
    finalize,
    toolName,
    sessionId,
    rawCwd,
    cwdOptions,
    baseCwd,
    policy,
    guardsCfg,
    safetyGuardMode,
    effectiveMode,
    externalSafetyGuards,
    shouldPersistState,
    canRecordLedger,
    priorSnap,
    softPause,
    tIn,
    command,
    getWalkedCommands,
    rawPath,
    ...modes,
    explicitEffort,
    effortTier,
    isSubagent: resolveSubagentFlag(canonical, event),
    promptTok: resolvePromptTokens(event),
    state: { advisoryNotice: null, det20SnoozedOrPaused: false, sightseeingMode: false },
    evaluateAskWithSnooze: createEvaluateAskWithSnooze({
      options,
      softPause,
      effectiveMode,
      finalize,
      shouldPersistState,
      sessionId,
      cwdOptions,
      baseCwd,
      toolName,
      command,
      rawPath
    }),
    appendAdvisory: createAppendAdvisory(softPause, effectiveMode)
  };
}
