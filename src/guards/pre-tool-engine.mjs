/**
 * @file src/guards/pre-tool-engine.mjs
 * Pure ESM orchestrator for Claude Code `PreToolUse` evaluation.
 * Enforces `.burnoff.yaml` policy, `DET-01`..`DET-04` + `DET-20` guards,
 * read-interval overlap trimming, and bounded `Read` (`updatedInput`) clamping.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getClientAdapter, normalizeHookEvent } from '../clients/detect.mjs';
import { tryTier1PreToolFastPath, normalizePlatformPathKey } from '../../hooks/hook-io.mjs';
import { loadBurnoffPolicy } from '../config/policy.mjs';
import { getHomeDir } from '../config/paths.mjs';
import { computeTotalPromptTokens } from '../config/loader.mjs';
import { recordInterventionSavings, recordSavingsReceipt } from '../storage/ledger.mjs';
import {
  SHELL_TOOL_REGEX,
  evaluateDet01GitAndShellSafety,
  evaluateDet02SecretBoundary,
  evaluateDet03ProtectedFilesAskGate
} from './shell-guard.mjs';
import { normalizeShellCommandInput } from './shell-walker.mjs';
import {
  SUBAGENT_TOOL_REGEX,
  acquireScopeLock,
  evaluateDet04ConsecutiveFailures,
  evaluateDet05SubagentFanout,
  evaluateSubagentModelInheritance,
  evaluateScopeAndQuotaBrake,
  extractModuleDir,
  normalizeScopePath,
  readBreakerStateSnapshot,
  recordSubagentSpawnAtomicSync,
  updateBreakerStateAtomicSync
} from './loop-breaker.mjs';
import {
  DEFAULT_READ_INTERVAL_MAX_TURN_GAP,
  DEFAULT_READ_INTERVAL_TTL_MS,
  evaluateShieldReadGuard,
  isReadIntervalEntryFresh,
  loadReadSnapStore,
  trimRequestedRangeAgainstIntervals,
  recordReadIntervalEntry,
  updateReadSnapStoreAtomicSync
} from './read-clamp.mjs';
import {
  consumeMatchingAskSnoozeAtomicSync,
  getWorkspacePauseStatus,
  matchesSnoozeEntry
} from './snooze.mjs';
import {
  PHASE5_DEFAULTS,
  evaluateDet07CommandOutputGuard,
  evaluateDet08EditIntegrityGuard,
  evaluateDet09EditThrash,
  evaluateDet10FullFileRewriteGuard,
  isVerificationShellCommand
} from './phase5-detectors.mjs';
import {
  evaluatePrefixIntegrity,
  readLatestTranscriptTailMeta,
  resolveObservedTtlTier
} from './prefix-guard.mjs';
import { effortChangePreservesCache, resolveEffortLevel } from '../config/effort.mjs';
import {
  evaluateMaskedExitGuard,
  evaluateRepeatedCommandFilter,
  evaluateSleepAndPoll,
  isBashWorkspaceEditCommand
} from './round-trip-detectors.mjs';

const READ_TOOL_REGEX = /^(?:Read|read_file|view_file)$/i;
const DISCOVERY_TOOL_REGEX = /^(?:Read|Grep|Glob|read_file|view_file|grep_search|find_by_name|list_dir)$/i;
const EDIT_WRITE_OR_READ_REGEX = /^(?:Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob|read_file|view_file|grep_search)$/i;
const EDIT_WRITE_SCOPE_LOCK_REGEX = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/i;
const ANY_WORKSPACE_EDIT_TOOL_RE =
  /^(?:Edit|Write|MultiEdit|NotebookEdit|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content)$/i;
const RASTER_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|tiff)$/i;
const PDF_EXT_RE = /\.pdf$/i;
const ALWAYS_ON_RULES_OR_MCP_RE = /(?:^|\/)(?:claude\.md|agents\.md|gemini\.md|\.mcp\.json)$/i;
const SUBAGENT_DEFINITION_FILE_RE = /(?:^|\/)\.claude\/agents\/[^/]+\.md$/i;
const SELF_TRANSCRIPT_JSONL_RE = /(?:^|[\\/])\.claude[\\/]projects[\\/][^\r\n'"]*?\.jsonl(?:\b|['"\s]|$)/i;

function countConfiguredMcpServers(baseCwd, homeDirOption) {
  const names = new Set();
  const readMcpMap = (filePath, projKey = null) => {
    try {
      if (!filePath || !fs.existsSync(filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const map = projKey ? parsed?.projects?.[projKey]?.mcpServers : parsed?.mcpServers;
      if (map && typeof map === 'object') {
        for (const k of Object.keys(map)) {
          if (k) names.add(k);
        }
      }
    } catch {
      // ignore: unreadable optional mcp configuration
    }
  };
  readMcpMap(path.join(baseCwd, '.mcp.json'));
  const home = homeDirOption || getHomeDir();
  if (home) {
    readMcpMap(path.join(home, '.claude.json'));
    readMcpMap(path.join(home, '.claude.json'), baseCwd);
  }
  const serverCount = names.size;
  return { serverCount, estSchemaTokens: serverCount * 3200 };
}

export function countChangedLinesForEdit(toolName, tIn = {}) {
  const tn = String(toolName || '');
  const lineCount = (s) => (typeof s === 'string' && s.length > 0 ? s.split(/\r?\n/).length : 0);
  if (/^(?:Edit|edit_file|replace_file_content)$/i.test(tn)) {
    return Math.max(
      lineCount(tIn.old_string ?? tIn.TargetContent ?? tIn.Target ?? ''),
      lineCount(tIn.new_string ?? tIn.ReplacementContent ?? tIn.Replacement ?? '')
    );
  }
  if (/^(?:MultiEdit|multi_replace_file_content)$/i.test(tn) && Array.isArray(tIn.edits || tIn.ReplacementChunks)) {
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
  if (/^(?:Write|write_file|write_to_file)$/i.test(tn)) {
    return lineCount(tIn.content ?? tIn.CodeContent ?? tIn.Content ?? '');
  }
  return 0;
}

function buildPreToolContext(event, options, client, adapter, canonical, finalize) {
  const toolName = String(canonical.toolName || '');
  const sessionId = String(canonical.sessionId || 'default');
  const rawCwd = canonical.cwd || options.cwd || '';
  const cwdOptions = { ...(rawCwd ? { ...options, cwd: rawCwd } : options), client };
  const baseCwd = rawCwd ? path.resolve(String(rawCwd)) : process.cwd();
  const policy = options.policy || loadBurnoffPolicy(baseCwd);
  const guardsCfg = policy.guards || {};

  const shouldPersistState =
    options.persistState !== false &&
    Boolean(canonical.cwd || options.cwd || options.breakerStatePath || options.persistState);
  const canRecordLedger =
    options.recordLedger !== false &&
    Boolean(canonical.cwd || options.cwd || options.ledgerPath || options.recordLedger);

  const priorSnap = shouldPersistState
    ? readBreakerStateSnapshot(sessionId, cwdOptions)
    : null;
  const softPause = shouldPersistState
    ? getWorkspacePauseStatus({ nowMs: options.nowMs ?? Date.now() }, cwdOptions)
    : { active: false };

  if (policy?.exists && policy?.parseError && !priorSnap?.policyParseErrorWarned) {
    const writeStderr =
      options.stderrWrite || ((msg) => globalThis.process?.stderr?.write?.(msg));
    const errDetail = policy.parseErrorMessage ? `: ${policy.parseErrorMessage}` : '';
    writeStderr(
      `[Burnoff Policy Warning] Failed to parse ${path.basename(policy.sourcePath || '.burnoff.yaml')}${errDetail}; falling back to safe defaults.\n`
    );
    if (shouldPersistState) {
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
        void warnErr; // ignore: best-effort parseError warning state persistence
      }
    }
  }

  const tIn = canonical.toolInput || {};
  const command = normalizeShellCommandInput(tIn.command ?? tIn.CommandLine ?? tIn.cmd ?? event.command ?? '');
  const rawPath = String(
    tIn.file_path || tIn.notebook_path || tIn.filePath || tIn.path || tIn.Path || tIn.TargetFile || event.filePath || ''
  ).trim();
  const modelId = canonical.model || 'claude-sonnet-5-5';
  const explicitEventModel = String(canonical.model || '').trim();
  // Claude Code sends `effort: { level }`; resolveEffortLevel never `String()`-coerces objects.
  const explicitEffort = resolveEffortLevel(event, {
    explicitEffort: canonical.effort,
    env: options.env
  });
  const effortTier =
    explicitEffort ||
    resolveEffortLevel(event, {
      priorEffort: priorSnap?.lastEffort,
      transcriptPath: canonical.transcriptPath,
      env: options.env
    });
  const lastUserInput = canonical.lastUserInput || '';
  const guardMode = event.mode ?? options.mode ?? guardsCfg.mode ?? 'guard';
  const flightMode = event.flightMode ?? options.flightMode;
  const ownerId = String(
    canonical.agentId || event.ownerId || event.agentId || event.subagentId || sessionId
  );
  const isSubagent = Boolean(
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
  const eventUsage = event.usage || event.context_window?.current_usage || null;
  const promptTok = Math.max(
    computeTotalPromptTokens(event),
    eventUsage ? computeTotalPromptTokens(eventUsage) : 0
  );
  const strictScopeLockDeny = Boolean(
    options.scopeLockStrictDeny ?? guardsCfg.scopeLockStrictDeny
  );
  const state = {
    advisoryNotice: null,
    det20SnoozedOrPaused: false,
    sightseeingMode: false
  };

  // Resolves interactive `ask` verdicts against active workspace soft pause & session/workspace snoozes.
  // Security invariant: NEVER invoke for `deny` / `exitCode: 2` verdicts.
  const evaluateAskWithSnooze = (verdict, targetText = '') => {
    const evalNowMs = options.nowMs ?? Date.now();
    if (softPause?.active) {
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
    let match = null;
    if (Array.isArray(options.snoozes)) {
      const memHit = options.snoozes.find((entry) =>
        matchesSnoozeEntry(entry, { detectorId: verdict.detectorId, target: targetText, nowMs: evalNowMs })
      );
      if (memHit) {
        if (memHit.remaining !== null && memHit.remaining !== undefined) {
          memHit.remaining = Math.max(0, Number(memHit.remaining) - 1);
        }
        match = { matched: true, source: 'memory', grant: memHit };
      }
    } else if (shouldPersistState) {
      match = consumeMatchingAskSnoozeAtomicSync(
        {
          sessionId,
          detectorId: verdict.detectorId,
          target: targetText,
          nowMs: evalNowMs
        },
        cwdOptions
      );
    }

    if (match?.matched) {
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

  const appendAdvisory = (existing, nextVerdict) => {
    if (!nextVerdict) return existing;
    if (softPause?.active && !nextVerdict.ring0) return existing;
    if (!existing) return nextVerdict;
    return {
      ...existing,
      additionalContext: [
        existing.additionalContext || existing.reason,
        nextVerdict.additionalContext || nextVerdict.reason
      ]
        .filter(Boolean)
        .join('\n'),
      reason: [existing.reason, nextVerdict.reason].filter(Boolean).join('\n')
    };
  };

  const handlePhase5Verdict = (verdict, snoozeTarget, ledgerCategory) => {
    if (!verdict || !verdict.triggered) return null;
    if (verdict.decision === 'allow') {
      state.advisoryNotice = appendAdvisory(state.advisoryNotice, verdict);
      return null;
    }
    if (verdict.decision === 'ask') {
      const evaluated = evaluateAskWithSnooze(verdict, snoozeTarget);
      if (evaluated.snoozed) {
        return evaluated.response;
      }
      if (canRecordLedger) {
        recordSavingsReceipt(
          {
            sessionId,
            cwd: baseCwd,
            category: ledgerCategory,
            detectorId: verdict.detectorId,
            ring0Violation: false,
            modelId,
            savedTokens: 0,
            savedUSD: 0,
            detail: verdict.reason
          },
          cwdOptions
        );
      }
      return evaluated.response;
    }
    if (canRecordLedger) {
      recordSavingsReceipt(
        {
          sessionId,
          cwd: baseCwd,
          category: ledgerCategory,
          detectorId: verdict.detectorId,
          ring0Violation: false,
          modelId,
          savedTokens: 0,
          savedUSD: 0,
          detail: verdict.reason
        },
        cwdOptions
      );
    }
    return finalize({
      exitCode: 2,
      stdout: '',
      stderr: verdict.reason,
      verdict
    });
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
    shouldPersistState,
    canRecordLedger,
    priorSnap,
    softPause,
    tIn,
    command,
    rawPath,
    modelId,
    explicitEventModel,
    explicitEffort,
    effortTier,
    lastUserInput,
    guardMode,
    flightMode,
    ownerId,
    isSubagent,
    promptTok,
    strictScopeLockDeny,
    state,
    evaluateAskWithSnooze,
    appendAdvisory,
    handlePhase5Verdict
  };
}

function evaluateHardSafetyGuards(ctx) {
  const {
    event,
    options,
    toolName,
    sessionId,
    cwdOptions,
    baseCwd,
    guardsCfg,
    shouldPersistState,
    canRecordLedger,
    priorSnap,
    command,
    rawPath,
    modelId,
    lastUserInput,
    guardMode,
    flightMode,
    ownerId,
    isSubagent,
    strictScopeLockDeny,
    finalize,
    evaluateAskWithSnooze,
    appendAdvisory,
    state
  } = ctx;

  // 1. DET-20: Concurrent file-scope locks & quota hard brakes
  if (guardsCfg.scopeLockEnabled !== false) {
    const isReadOp = READ_TOOL_REGEX.test(toolName);
    const det20 = evaluateScopeAndQuotaBrake(
      {
        targetFilePath: EDIT_WRITE_OR_READ_REGEX.test(toolName) ? rawPath : '',
        isRead: isReadOp,
        isSubagent,
        toolName,
        ownerId,
        rateLimits: event.rateLimits || options.rateLimits || {}
      },
      {
        ...cwdOptions,
        persistReadScope: shouldPersistState,
        scopeLockStrictDeny: strictScopeLockDeny
      }
    );
    if (det20.triggered) {
      if (det20.decision === 'deny') {
        return finalize({
          exitCode: 2,
          stdout: '',
          stderr: det20.reason,
          verdict: det20
        });
      }
      if (det20.decision === 'ask') {
        const evaluated = evaluateAskWithSnooze(det20, rawPath);
        if (!evaluated.snoozed) {
          return evaluated.response;
        }
        state.det20SnoozedOrPaused = true;
      } else {
        state.advisoryNotice = det20;
      }
    }
  }

  // 2. DET-01: Destructive Shell & Git Safety
  if (guardsCfg.det01Enabled !== false && SHELL_TOOL_REGEX.test(toolName) && command) {
    const det01 = evaluateDet01GitAndShellSafety({
      toolName,
      command,
      mode: event.mode ?? options.mode ?? guardsCfg.mode ?? 'guard',
      flightMode: event.flightMode ?? options.flightMode,
      recentGitStashAtMs:
        event.recentGitStashAtMs ?? options.recentGitStashAtMs ?? priorSnap?.lastGitStashAtMs ?? null,
      strictTestIntegrity:
        options.strictTestIntegrity ?? event.strictTestIntegrity ?? guardsCfg.strictTestIntegrity ?? false,
      lastUserInput,
      nowMs: options.nowMs
    });
    if (det01.triggered) {
      if (det01.decision === 'ask') {
        return evaluateAskWithSnooze(det01, command).response;
      }
      if (canRecordLedger) {
        recordSavingsReceipt(
          {
            sessionId,
            cwd: baseCwd,
            category: 'RING0_VIOLATION_BLOCKED',
            detectorId: det01.detectorId,
            ring0Violation: true,
            modelId,
            savedTokens: 0,
            savedUSD: 0,
            detail: det01.reason
          },
          cwdOptions
        );
      }
      return finalize({
        exitCode: 2,
        stdout: '',
        stderr: det01.reason,
        verdict: det01
      });
    }
  }

  // 3. DET-02: Secret & Credential Boundary
  if (guardsCfg.det02Enabled !== false) {
    const det02 = evaluateDet02SecretBoundary({
      toolName,
      filePath: rawPath,
      path: rawPath,
      cwd: baseCwd,
      command,
      mode: guardMode,
      flightMode,
      secretAllow: options.secretAllow ?? guardsCfg.secretAllow ?? []
    });
    if (det02.triggered) {
      if (det02.decision === 'ask') {
        return evaluateAskWithSnooze(det02, rawPath || command).response;
      }
      if (canRecordLedger) {
        recordSavingsReceipt(
          {
            sessionId,
            cwd: baseCwd,
            category: 'RING0_VIOLATION_BLOCKED',
            detectorId: det02.detectorId,
            ring0Violation: true,
            modelId,
            savedTokens: 0,
            savedUSD: 0,
            detail: det02.reason
          },
          cwdOptions
        );
      }
      return finalize({
        exitCode: 2,
        stdout: '',
        stderr: det02.reason,
        verdict: det02
      });
    }
  }

  // 3b. BO-SEC-09: Self-transcript JSONL read advisory (prevents cch= billing hash echo)
  if (guardsCfg.selfTranscriptReadGuardEnabled !== false) {
    const isSelfTranscriptTarget =
      ((READ_TOOL_REGEX.test(toolName) || /^(?:Grep|Glob)$/i.test(toolName)) &&
        SELF_TRANSCRIPT_JSONL_RE.test(rawPath)) ||
      (SHELL_TOOL_REGEX.test(toolName) && SELF_TRANSCRIPT_JSONL_RE.test(command));
    if (isSelfTranscriptTarget) {
      state.advisoryNotice = appendAdvisory(state.advisoryNotice, {
        detectorId: 'BO-SEC-09',
        triggered: true,
        decision: 'allow',
        subType: 'SELF_TRANSCRIPT_READ',
        reason:
          '[Burnoff BO-SEC-09 Self-Transcript Read Advisory] Reading or shelling into ~/.claude/projects/.../*.jsonl risks echoing per-request cch= billing hashes back into context and busting the prompt cache (#40652). Prefer `npx burnoff audit` or strip cch= tokens before printing.'
      });
    }
  }

  // 4. DET-03: Protected Migration, Lockfile & Workflow Ask Gate
  if (guardsCfg.det03Enabled !== false) {
    const det03 = evaluateDet03ProtectedFilesAskGate({
      toolName,
      filePath: rawPath
    });
    if (det03.triggered && det03.decision === 'ask') {
      return evaluateAskWithSnooze(det03, rawPath).response;
    }
  }

  return null;
}

function evaluateLoopAndEditGuards(ctx) {
  const {
    event,
    options,
    client,
    canonical,
    finalize,
    toolName,
    sessionId,
    cwdOptions,
    baseCwd,
    policy,
    guardsCfg,
    shouldPersistState,
    canRecordLedger,
    priorSnap,
    tIn,
    command,
    rawPath,
    modelId,
    explicitEventModel,
    guardMode,
    flightMode,
    evaluateAskWithSnooze,
    appendAdvisory,
    handlePhase5Verdict,
    state
  } = ctx;

  // 5. DET-04: Consecutive Failure Loop Breaker
  if (guardsCfg.det04Enabled !== false) {
    const consecutiveFailures = Number(
      event.consecutiveFailures ?? options.consecutiveFailures ?? priorSnap?.consecutiveFailures ?? 0
    );
    const det04 = evaluateDet04ConsecutiveFailures({
      consecutiveFailures,
      lastFailedToolKey: priorSnap?.lastFailedToolKey || null,
      toolName,
      command,
      filePath: rawPath,
      mode: guardMode,
      flightMode,
      maxConsecutiveFailures:
        options.maxConsecutiveFailures ?? guardsCfg.det04Threshold ?? 3
    });
    if (det04.triggered) {
      if (det04.decision === 'ask') {
        const evaluated = evaluateAskWithSnooze(det04, rawPath || command);
        if (evaluated.snoozed) {
          return evaluated.response;
        }
        if (canRecordLedger) {
          recordSavingsReceipt(
            {
              sessionId,
              cwd: baseCwd,
              category: 'LOOP_TURN_PREVENTED',
              detectorId: det04.detectorId,
              ring0Violation: false,
              modelId,
              savedTokens: 0,
              savedUSD: 0,
              detail: det04.reason
            },
            cwdOptions
          );
        }
        return evaluated.response;
      }
      if (canRecordLedger) {
        recordSavingsReceipt(
          {
            sessionId,
            cwd: baseCwd,
            category: 'RING0_VIOLATION_BLOCKED',
            detectorId: det04.detectorId,
            ring0Violation: true,
            modelId,
            savedTokens: 0,
            savedUSD: 0,
            detail: det04.reason
          },
          cwdOptions
        );
      }
      return finalize({
        exitCode: 2,
        stdout: '',
        stderr: det04.reason,
        verdict: det04
      });
    }
  }

  // 5b. DET-05: Subagent Fan-Out & Prompt-Bloat Guard
  if (guardsCfg.subagentFanoutEnabled !== false && SUBAGENT_TOOL_REGEX.test(toolName)) {
    const subagentPromptText = String(
      tIn.prompt || tIn.Prompt || tIn.instructions || tIn.description || ''
    );
    const subagentType = String(
      tIn.subagent_type || tIn.subagentType || tIn.TypeName || tIn.typeName || tIn.Role || tIn.role || ''
    );
    const burstWindowSec = Number(
      options.subagentBurstWindowSec ?? guardsCfg.subagentBurstWindowSec ?? 60
    );
    const nowSubagentMs = options.nowMs ?? Date.now();
    const det05 = evaluateDet05SubagentFanout({
      model: explicitEventModel || priorSnap?.lastModel || '',
      toolName,
      subagentType,
      promptText: subagentPromptText,
      recentSpawnTimestampsMs:
        event.recentSpawnTimestampsMs ??
        options.recentSpawnTimestampsMs ??
        priorSnap?.subagentSpawnTimestampsMs ??
        [],
      recentSpawns:
        event.recentSpawns ??
        options.recentSpawns ??
        priorSnap?.recentSpawns ??
        [],
      maxBurstCount:
        options.subagentMaxBurstCount ?? guardsCfg.subagentMaxBurstCount ?? 4,
      openaiMaxBurstCount:
        options.openaiMaxBurstCount ?? guardsCfg.openaiMaxBurstCount ?? 2,
      burstWindowSec,
      maxPromptChars:
        options.subagentMaxPromptChars ?? guardsCfg.subagentMaxPromptChars ?? 8000,
      prefixCheckEnabled:
        options.subagentPrefixCheckEnabled ?? guardsCfg.subagentPrefixCheckEnabled ?? true,
      minSharedPrefixChars:
        options.subagentPrefixMinSharedChars ?? guardsCfg.subagentPrefixMinSharedChars ?? 64,
      action:
        options.subagentFanoutAction ?? guardsCfg.subagentFanoutAction ?? 'advisory',
      nowMs: nowSubagentMs
    });

    if (det05.triggered && det05.decision === 'deny') {
      if (canRecordLedger) {
        recordSavingsReceipt(
          {
            sessionId,
            cwd: baseCwd,
            category: 'SUBAGENT_FANOUT_BLOCKED',
            detectorId: det05.detectorId,
            ring0Violation: false,
            modelId,
            savedTokens: 0,
            savedUSD: 0,
            detail: det05.reason
          },
          cwdOptions
        );
      }
      return finalize({
        exitCode: 2,
        stdout: '',
        stderr: det05.reason,
        verdict: det05
      });
    }

    if (shouldPersistState) {
      recordSubagentSpawnAtomicSync(
        sessionId,
        { nowMs: nowSubagentMs, burstWindowSec, promptText: subagentPromptText, subagentType },
        cwdOptions
      );
    }

    if (det05.triggered) {
      state.advisoryNotice = appendAdvisory(state.advisoryNotice, det05);
    }

    const subagentInherit = evaluateSubagentModelInheritance({
      toolName,
      rawToolName: canonical.rawToolName || event.rawToolName || '',
      client: client || canonical.client || event.client || '',
      parentModel: explicitEventModel || priorSnap?.lastModel || '',
      childModel: String(tIn.Model ?? tIn.model ?? ''),
      subagentRole: String(tIn.Role || tIn.role || tIn.TypeName || tIn.typeName || subagentType || '')
    });
    if (subagentInherit.triggered) {
      state.advisoryNotice = appendAdvisory(state.advisoryNotice, subagentInherit);
    }
  }

  // 5c. DET-07: Bash Stdout-Flood & Read-Clamp Bypass Guard
  if (guardsCfg.det07Enabled !== false && SHELL_TOOL_REGEX.test(toolName) && command) {
    const det07 = evaluateDet07CommandOutputGuard({
      toolName,
      command,
      cwd: baseCwd,
      mode: guardMode,
      flightMode,
      action: options.det07Action ?? guardsCfg.det07Action ?? PHASE5_DEFAULTS.det07Action,
      maxBytes:
        options.det07ReadBypassMaxBytes ??
        guardsCfg.det07ReadBypassMaxBytes ??
        policy.readClamp?.maxBytes ??
        PHASE5_DEFAULTS.det07ReadBypassMaxBytes,
      maxLines:
        options.det07ReadBypassMaxLines ??
        guardsCfg.det07ReadBypassMaxLines ??
        policy.readClamp?.maxLines ??
        PHASE5_DEFAULTS.det07ReadBypassMaxLines,
      neverClampExt: policy.readClamp?.neverClampExt ?? [],
      neverClampCodeOffCliff: policy.readClamp?.neverClampCodeOffCliff ?? true
    });
    const det07Response = handlePhase5Verdict(det07, command, 'STDOUT_FLOOD_GUARDED');
    if (det07Response) return det07Response;
  }

  // 5d. DET-08: Edit-Time Test-Weakening & Empty-Catch Guard (runs before DET-20 lock)
  if (guardsCfg.det08Enabled !== false && EDIT_WRITE_SCOPE_LOCK_REGEX.test(toolName) && rawPath) {
    const det08 = evaluateDet08EditIntegrityGuard({
      toolName,
      filePath: rawPath,
      toolInput: tIn,
      cwd: baseCwd,
      mode: guardMode,
      flightMode,
      action: options.det08Action ?? guardsCfg.det08Action ?? PHASE5_DEFAULTS.det08Action,
      checkTestSkip:
        options.det08CheckTestSkip ?? guardsCfg.det08CheckTestSkip ?? PHASE5_DEFAULTS.det08CheckTestSkip,
      checkEmptyCatch:
        options.det08CheckEmptyCatch ?? guardsCfg.det08CheckEmptyCatch ?? PHASE5_DEFAULTS.det08CheckEmptyCatch,
      checkAssertionDrop:
        options.det08CheckAssertionDrop ?? guardsCfg.det08CheckAssertionDrop ?? PHASE5_DEFAULTS.det08CheckAssertionDrop,
      assertionDropAction:
        options.det08AssertionDropAction ?? guardsCfg.det08AssertionDropAction ?? PHASE5_DEFAULTS.det08AssertionDropAction
    });
    const det08Response = handlePhase5Verdict(det08, rawPath, 'EDIT_INTEGRITY_GUARDED');
    if (det08Response) return det08Response;
  }

  // 5d-2. DET-10: Full-File Rewrite / Regurgitation Guard
  if (guardsCfg.det10Enabled !== false && /^(?:Write|write_file|write_to_file)$/i.test(toolName) && rawPath) {
    const det10 = evaluateDet10FullFileRewriteGuard({
      toolName,
      filePath: rawPath,
      toolInput: tIn,
      cwd: baseCwd,
      mode: guardMode,
      flightMode,
      action:
        options.det10Action ??
        guardsCfg.fullFileRewriteAction ??
        guardsCfg.det10Action ??
        PHASE5_DEFAULTS.det10Action
    });
    const det10Response = handlePhase5Verdict(det10, rawPath, 'FULL_FILE_REWRITE_GUARDED');
    if (det10Response) return det10Response;
  }

  // 5e. DET-09: Same-File Rapid Edit-Thrash Breaker (runs before DET-20 lock)
  if (guardsCfg.det09Enabled !== false && EDIT_WRITE_SCOPE_LOCK_REGEX.test(toolName) && rawPath) {
    const det09 = evaluateDet09EditThrash({
      toolName,
      filePath: rawPath,
      cwd: baseCwd,
      editThrashHistory:
        event.editThrashHistory ??
        options.editThrashHistory ??
        priorSnap?.editThrashHistory ??
        {},
      maxEditsPerFile:
        options.det09MaxEditsPerFile ??
        guardsCfg.det09MaxEditsPerFile ??
        PHASE5_DEFAULTS.det09MaxEditsPerFile,
      windowSec:
        options.det09WindowSec ??
        guardsCfg.det09WindowSec ??
        PHASE5_DEFAULTS.det09WindowSec,
      mode: guardMode,
      flightMode,
      action: options.det09Action ?? guardsCfg.det09Action ?? PHASE5_DEFAULTS.det09Action,
      nowMs: options.nowMs ?? Date.now()
    });
    const det09Response = handlePhase5Verdict(det09, rawPath, 'EDIT_THRASH_GUARDED');
    if (det09Response) return det09Response;
  }

  return null;
}

function evaluateRuntimeTelemetryAndHabitGuards(ctx) {
  const {
    event,
    options,
    canonical,
    finalize,
    toolName,
    sessionId,
    cwdOptions,
    baseCwd,
    policy,
    guardsCfg,
    shouldPersistState,
    priorSnap,
    tIn,
    command,
    rawPath,
    modelId,
    explicitEventModel,
    explicitEffort,
    effortTier,
    isSubagent,
    promptTok,
    evaluateAskWithSnooze,
    appendAdvisory,
    state
  } = ctx;

  // 5f. Runtime session telemetry & Phase 6 bad-habit detectors (DET-15, DET-17, DET-18, DET-19, BO-MOD-01, BO-MOD-02, BO-MCP-11)
  const isReadTool = READ_TOOL_REGEX.test(toolName);
  const isDiscoveryTool = DISCOVERY_TOOL_REGEX.test(toolName);
  const isMutationTool = EDIT_WRITE_SCOPE_LOCK_REGEX.test(toolName);
  const isMcpTool = /^mcp__/i.test(toolName);
  const normRelTarget = rawPath ? normalizePlatformPathKey(normalizeScopePath(rawPath, baseCwd)) : '';
  const normRawPath = rawPath ? rawPath.replace(/\\/g, '/') : '';
  const isRulesOrMcpTarget = Boolean(normRelTarget) && ALWAYS_ON_RULES_OR_MCP_RE.test(normRelTarget);
  const isSubagentDefinitionTarget =
    Boolean(normRelTarget || normRawPath) &&
    (SUBAGENT_DEFINITION_FILE_RE.test(normRelTarget) || SUBAGENT_DEFINITION_FILE_RE.test(normRawPath));
  const explicitTurnNum = Number(event.turnCount ?? event.turn_count ?? event.turn ?? 0) || 0;
  const promptTurnNum = Number(priorSnap?.promptCount || 0);
  const hadPriorActivity =
    Number(priorSnap?.discoveryCallsTotal || 0) + Number(priorSnap?.mutationCallsTotal || 0) > 0;
  const isAfterTurnOne =
    explicitTurnNum > 1 ||
    promptTurnNum > 1 ||
    (explicitTurnNum === 0 && promptTurnNum === 0 && hadPriorActivity);
  const isRasterImageRead = isReadTool && Boolean(rawPath) && RASTER_IMAGE_EXT_RE.test(rawPath);
  const isPdfRead = isReadTool && Boolean(rawPath) && PDF_EXT_RE.test(rawPath);
  const isMediaRead = isRasterImageRead || isPdfRead;

  let discoveryCallsTotal = Number(priorSnap?.discoveryCallsTotal || 0);
  let discoveryCallsSinceLastMutation = Number(priorSnap?.discoveryCallsSinceLastMutation || 0);
  let discoveryDelta = 0;
  let resetDiscoveryStreak = false;
  let mutationCallsTotal = Number(priorSnap?.mutationCallsTotal || 0);
  let mutationDelta = 0;
  const priorEditedFiles = Array.isArray(priorSnap?.editedFiles) ? [...priorSnap.editedFiles] : [];
  let editedFiles = [...priorEditedFiles];
  let newEditedFile = null;
  let imageReadCount = Number(priorSnap?.imageReadCount || 0);
  let imageDelta = 0;
  let pdfReadCount = Number(priorSnap?.pdfReadCount || 0);
  let pdfDelta = 0;
  let mediaReadCount = Number(priorSnap?.mediaReadCount ?? priorSnap?.imageReadCount ?? 0);
  let mediaDelta = 0;
  let mediaReadTotalBytes = Number(priorSnap?.mediaReadTotalBytes || 0);
  let mediaBytesDelta = 0;
  let trivialEditStreak = Number(priorSnap?.trivialEditStreak || 0);
  let trivialEditDelta = 0;
  let trivialEditReset = false;
  let nonMcpTurnCount = Number(priorSnap?.nonMcpTurnCount || 0);
  let nonMcpDelta = 0;
  let resetNonMcp = false;
  let mcpCallsTotal = Number(priorSnap?.mcpCallsTotal || 0);
  let mcpDelta = 0;
  let lastMcpIdleWarnTurn = Number(priorSnap?.lastMcpIdleWarnTurn || 0);
  let lastDet15WarnCount = Number(priorSnap?.lastDet15WarnCount || 0);
  let serialSingleReadStreak = Number(priorSnap?.serialSingleReadStreak || 0);
  let serialDelta = 0;
  let resetSerial = false;
  let lastSerialReadTailKey = String(priorSnap?.lastSerialReadTailKey || '');
  let det19WarnedCommitTs = priorSnap?.det19WarnedCommitTs ?? null;
  let cmdRerunTracker = priorSnap?.cmdRerunTracker || null;
  let sleepPollStreak = Number(priorSnap?.sleepPollStreak || 0);
  let lastSleepPollWarnCount = Number(priorSnap?.lastSleepPollWarnCount || 0);
  let rerunTrackerTouched = false;
  let pollTrackerTouched = false;
  let nextLastVerification = priorSnap?.lastVerification || null;
  let lastVerificationTouched = false;

  if (isDiscoveryTool) {
    discoveryDelta = 1;
    discoveryCallsTotal += 1;
    discoveryCallsSinceLastMutation += 1;
    if (!isSubagent && canonical.transcriptPath) {
      const tailMeta = readLatestTranscriptTailMeta(canonical.transcriptPath);
      if (tailMeta) {
        const tailKey = String(
          tailMeta.messageId ||
            (tailMeta.stepIndex !== null && tailMeta.stepIndex !== undefined ? `step:${tailMeta.stepIndex}` : '') ||
            ''
        );
        if (tailMeta.toolCallCount >= 2) {
          serialSingleReadStreak = 0;
          resetSerial = true;
          lastSerialReadTailKey = tailKey;
        } else if (tailMeta.toolCallCount === 1 && Number(tailMeta.totalPromptTokens || 0) >= 50_000) {
          if (!tailKey || tailKey !== lastSerialReadTailKey) {
            serialDelta = 1;
            serialSingleReadStreak += 1;
            if (tailKey) lastSerialReadTailKey = tailKey;
          }
        }
      }
    }
  } else if (isMutationTool) {
    discoveryCallsSinceLastMutation = 0;
    resetDiscoveryStreak = true;
    serialSingleReadStreak = 0;
    resetSerial = true;
    mutationDelta = 1;
    mutationCallsTotal += 1;
    if (normRelTarget && !editedFiles.includes(normRelTarget)) {
      newEditedFile = normRelTarget;
      editedFiles = [...editedFiles, normRelTarget].slice(-32);
    }
  }

  // DET-15: Exploration budget & sightseeing detection
  const explorationBudget = Math.max(
    2,
    Number(options.explorationBudgetCalls ?? guardsCfg.explorationBudgetCalls ?? 10)
  );
  const sightseeingClampEnabled = Boolean(
    options.sightseeingClampEnabled ?? guardsCfg.sightseeingClampEnabled === true
  );
  if (sightseeingClampEnabled && !isSubagent && discoveryCallsSinceLastMutation >= 8 && mutationCallsTotal === 0) {
    state.sightseeingMode = true;
  }
  const budgetTripped = discoveryCallsSinceLastMutation >= explorationBudget;
  const serialTriangleTripped = serialSingleReadStreak >= 8;
  if (
    isDiscoveryTool &&
    !isSubagent &&
    shouldPersistState &&
    (budgetTripped || serialTriangleTripped) &&
    (lastDet15WarnCount === 0 || discoveryCallsSinceLastMutation - lastDet15WarnCount >= 5)
  ) {
    lastDet15WarnCount = discoveryCallsSinceLastMutation;
    const isSerialTriangle = serialTriangleTripped || (budgetTripped && serialSingleReadStreak >= 4);
    state.advisoryNotice = appendAdvisory(state.advisoryNotice, {
      detectorId: 'DET-15',
      triggered: true,
      decision: 'allow',
      subType: isSerialTriangle ? 'SERIAL_READ_TRIANGLE' : 'EXPLORATION_BUDGET_EXCEEDED',
      reason: isSerialTriangle
        ? `[Burnoff DET-15 Serial Read Triangle] ${serialSingleReadStreak} consecutive single-read turns on a >=50k prefix (O(N^2) cache re-reads). ` +
          `Batch 5-10 reads per turn, grep for line ranges first, or delegate exploration to a short-lived subagent.`
        : `[Burnoff DET-15 Exploration Budget] ${discoveryCallsSinceLastMutation} consecutive discovery calls without an edit/write. ` +
          `Switch from broad sightseeing to targeted symbol search or a concrete plan.`
    });
  }

  // DET-18: Raster image & PDF multimodal / eviction-cliff guard
  if (isMediaRead) {
    const mediaEvictionMaxCount = Math.max(
      2,
      Number(options.mediaEvictionMaxCount ?? guardsCfg.mediaEvictionMaxCount ?? 10)
    );
    const mediaEvictionMaxBytes = Math.max(
      1024 * 1024,
      Number(options.mediaEvictionMaxBytes ?? guardsCfg.mediaEvictionMaxBytes ?? 15 * 1024 * 1024)
    );
    mediaDelta = 1;
    mediaReadCount += 1;
    if (isRasterImageRead) {
      imageDelta = 1;
      imageReadCount += 1;
    } else {
      pdfDelta = 1;
      pdfReadCount += 1;
    }

    let mediaBytes = 0;
    let statFound = false;
    try {
      const absMediaPath = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseCwd, rawPath);
      if (fs.existsSync(absMediaPath)) {
        mediaBytes = fs.statSync(absMediaPath).size;
        statFound = true;
      }
    } catch (imgErr) {
      void imgErr; // ignore: unreadable media size stat
    }
    if (!statFound) {
      mediaBytes = Math.max(0, Number(event.mediaBytes ?? tIn.mediaBytes ?? 0) || 0);
    }
    mediaBytesDelta = mediaBytes;
    mediaReadTotalBytes += mediaBytes;

    if (mediaReadCount >= mediaEvictionMaxCount || mediaReadTotalBytes >= mediaEvictionMaxBytes) {
      state.advisoryNotice = appendAdvisory(state.advisoryNotice, {
        detectorId: 'DET-18',
        triggered: true,
        decision: 'allow',
        subType: 'MEDIA_EVICTION_CLIFF',
        reason:
          `[Burnoff DET-18 Media Eviction Cliff] Cumulative media reads reached ${mediaReadCount} file(s) ` +
          `(~${(mediaReadTotalBytes / (1024 * 1024)).toFixed(1)} MB; ${imageReadCount} image(s), ${pdfReadCount} PDF(s)) ` +
          `on "${path.basename(rawPath)}". Approaching host image/PDF count/size eviction caps rewrites conversation history and triggers a full cold prompt-cache rebuild. ` +
          'Extract text/specific pages or /compact before loading more media.'
      });
    } else if (isRasterImageRead && (imageReadCount >= 2 || mediaBytes > 1_048_576)) {
      state.advisoryNotice = appendAdvisory(state.advisoryNotice, {
        detectorId: 'DET-18',
        triggered: true,
        decision: 'allow',
        subType: 'VISION_READ_GUARD',
        reason:
          `[Burnoff DET-18 Vision/Screenshot Guard] Image read "${path.basename(rawPath)}" ` +
          `(count=${imageReadCount}, ~${Math.round(mediaBytes / 1024)} KB) adds sticky multimodal tokens to every subsequent turn. ` +
          `Paste DOM/computed CSS or error text instead of repeated high-res screenshots.`
      });
    } else if (isPdfRead && (pdfReadCount >= 2 || mediaBytes > 1_048_576 || (!tIn.pages && mediaBytes > 512 * 1024))) {
      state.advisoryNotice = appendAdvisory(state.advisoryNotice, {
        detectorId: 'DET-18',
        triggered: true,
        decision: 'allow',
        subType: 'PDF_READ_GUARD',
        reason:
          `[Burnoff DET-18 Vision/PDF Guard] PDF read "${path.basename(rawPath)}" ` +
          `(pdfs=${pdfReadCount}, totalMedia=${mediaReadCount}, ~${Math.round(mediaBytes / 1024)} KB) adds sticky multimodal tokens to every subsequent turn and approaches the media eviction cliff. ` +
          'Pass narrow "pages" ranges or extract text instead of loading full PDFs.'
      });
    }
  }

  // DET-19: Post-git-commit thread-rot coach when starting a new module feature
  if (
    isMutationTool &&
    rawPath &&
    !isRulesOrMcpTarget &&
    priorSnap?.lastGitCommitAtMs &&
    priorSnap?.det19WarnedCommitTs !== priorSnap.lastGitCommitAtMs
  ) {
    const targetModDir = extractModuleDir(rawPath, baseCwd);
    const preCommitDirs = Array.isArray(priorSnap.preCommitModuleDirs) ? priorSnap.preCommitModuleDirs : [];
    const movedToNewModule = Boolean(targetModDir) && !preCommitDirs.includes(targetModDir);
    if (movedToNewModule || promptTok >= 80_000) {
      det19WarnedCommitTs = priorSnap.lastGitCommitAtMs;
      state.advisoryNotice = appendAdvisory(state.advisoryNotice, {
        detectorId: 'DET-19',
        triggered: true,
        decision: 'allow',
        subType: 'POST_COMMIT_NEW_MODULE',
        reason:
          `[Burnoff DET-19 Thread-Rot Coach] Editing "${targetModDir || path.basename(rawPath)}" after a recent git commit carries stale prior-task context. ` +
          `Consider running /handoff and /clear (or /compact), or /rewind to an earlier checkpoint (warm prefix), before a new module feature.`
      });
    }
  }

  // BO-MOD-01 & DET-17: Trivial edits on Opus high/max effort & blind multi-file edit gate
  const changedLines = isMutationTool ? countChangedLinesForEdit(toolName, tIn) : 0;
  if (isMutationTool && rawPath && !isRulesOrMcpTarget) {
    if (changedLines > 0 && changedLines <= 5) {
      trivialEditDelta = 1;
      trivialEditStreak += 1;
    } else if (changedLines > 5) {
      trivialEditReset = true;
      trivialEditStreak = 0;
    }

    if (
      /opus/i.test(modelId) &&
      (!effortTier || /^(?:high|max|xhigh|default)$/i.test(effortTier)) &&
      trivialEditStreak >= 3
    ) {
      const effortCacheSafe = effortChangePreservesCache({ model: modelId, env: options.env });
      const effortGuidance = effortCacheSafe
        ? 'Consider `/effort low` for routine edits (cache stays warm on this model/connection).'
        : 'Changing effort mid-session invalidates the prompt cache on this model/connection; lower effort at your next fresh session or after /compact, or delegate routine edits to a lower-effort subagent.';
      state.advisoryNotice = appendAdvisory(state.advisoryNotice, {
        detectorId: 'BO-MOD-01',
        triggered: true,
        decision: 'allow',
        subType: 'TRIVIAL_EDIT_OPUS_MAX_EFFORT',
        reason:
          `[Burnoff BO-MOD-01 Model/Effort Coach] ${trivialEditStreak} consecutive trivial edits (<=5 lines) on ${modelId} (effort=${effortTier || 'default'}). ` +
          effortGuidance
      });
    }

    const isNewBlindFile = Boolean(normRelTarget) && !priorEditedFiles.includes(normRelTarget);
    const blindEditAction = String(
      options.blindMultiFileEditAction ?? guardsCfg.blindMultiFileEditAction ?? 'ask'
    )
      .trim()
      .toLowerCase();
    if (
      priorEditedFiles.length >= 1 &&
      isNewBlindFile &&
      Number(priorSnap?.discoveryCallsTotal || 0) === 0
    ) {
      if (priorSnap?.unplannedRefactorFlag === true && blindEditAction !== 'allow') {
        const det17Verdict = {
          detectorId: 'DET-17',
          triggered: true,
          decision: blindEditAction === 'deny' ? 'deny' : 'ask',
          subType: 'BLIND_MULTI_FILE_EDIT',
          reason:
            `[Burnoff DET-17 Plan-First Gate] Editing a 2nd distinct file ("${normRelTarget}") after a broad refactor prompt with 0 discovery Reads/Greps. ` +
            `Read affected symbols or draft a short plan before modifying multiple modules.`
        };
        if (det17Verdict.decision === 'deny') {
          return finalize({
            exitCode: 2,
            stdout: '',
            stderr: det17Verdict.reason,
            verdict: det17Verdict
          });
        }
        return evaluateAskWithSnooze(det17Verdict, rawPath).response;
      } else if (priorEditedFiles.length >= 2 && changedLines > 5) {
        state.advisoryNotice = appendAdvisory(state.advisoryNotice, {
          detectorId: 'DET-17',
          triggered: true,
          decision: 'allow',
          subType: 'BLIND_MULTI_FILE_EDIT',
          reason:
            `[Burnoff DET-17 Plan-First Coach] Editing multiple distinct files with 0 prior discovery Reads/Greps. ` +
            `Inspect callers/tests first to avoid blind rework.`
        });
      }
    }
  }

  // BO-MOD-02 & BO-PFX-01: Non-blocking advisory on rules/.mcp.json or .claude/agents/*.md edits OR mid-session prefix integrity
  if (isMutationTool && isRulesOrMcpTarget) {
    state.advisoryNotice = appendAdvisory(state.advisoryNotice, {
      detectorId: 'BO-MOD-02',
      triggered: true,
      decision: 'allow',
      subType: 'STATIC_PREFIX_FILE_MUTATION',
      reason:
        `[Burnoff BO-MOD-02 Static Prefix Advisory] Editing "${normRelTarget}" mid-session ` +
        `(takes effect after /clear, /compact, or restart; the current session keeps the version loaded at start).`
    });
  }
  if (isMutationTool && isSubagentDefinitionTarget && isAfterTurnOne) {
    const agentName = path.basename(rawPath, path.extname(rawPath));
    state.advisoryNotice = appendAdvisory(state.advisoryNotice, {
      detectorId: 'BO-MOD-02',
      triggered: true,
      decision: 'allow',
      subType: 'SUBAGENT_DEFINITION_EDIT',
      reason:
        `[Burnoff BO-MOD-02 Static Prefix Advisory] Editing agent ${agentName} mid-session changes its system prompt for the next delegation; that spawn starts cold. Batch agent-definition edits between tasks.`
    });
  }
  const telemetryNowMs = options.nowMs ?? Date.now();
  const observedTtlTier = resolveObservedTtlTier(event, {
    transcriptPath: canonical.transcriptPath || event.transcript_path || event.transcriptPath || ''
  });
  const prevTtlTier = String(priorSnap?.cacheTtlTier || policy.guards?.cacheTtlTier || '5m').toLowerCase();
  const ttlTier = String(
    observedTtlTier || event.cacheTtlTier || prevTtlTier || '5m'
  ).toLowerCase();
  if (prevTtlTier === '1h' && observedTtlTier === '5m') {
    state.advisoryNotice = appendAdvisory(state.advisoryNotice, {
      detectorId: 'BO-TTL-03',
      triggered: true,
      decision: 'allow',
      subType: 'SILENT_TTL_DOWNGRADE',
      reason:
        '[Burnoff BO-TTL-03 Silent TTL Downgrade] Observed prompt-cache TTL dropped from 1h to 5m (e.g., usage-credit downgrade or compaction boundary). Idle gaps over 5m will now trigger a full cold prefix rebuild.'
    });
  }
  const effectiveTtlMs = ttlTier === '1h' ? 60 * 60 * 1000 : 5 * 60 * 1000;
  const isShellInvocation = SHELL_TOOL_REGEX.test(toolName);
  const isAnyWorkspaceEdit = ANY_WORKSPACE_EDIT_TOOL_RE.test(toolName);
  if (isShellInvocation && command) {
    const maskedExitFinding = evaluateMaskedExitGuard({ toolName, command });
    if (maskedExitFinding) {
      state.advisoryNotice = appendAdvisory(state.advisoryNotice, maskedExitFinding);
      nextLastVerification = {
        ts: telemetryNowMs,
        command: String(command).slice(0, 240),
        masked: true
      };
      lastVerificationTouched = true;
    } else if (isVerificationShellCommand(command)) {
      nextLastVerification = {
        ...(priorSnap?.lastVerification && typeof priorSnap.lastVerification === 'object'
          ? priorSnap.lastVerification
          : {}),
        ts: telemetryNowMs,
        command: String(command).slice(0, 240),
        masked: false
      };
      lastVerificationTouched = true;
    }
  }
  if (isAnyWorkspaceEdit || (isShellInvocation && command && isBashWorkspaceEditCommand(command))) {
    cmdRerunTracker = null;
    sleepPollStreak = 0;
    lastSleepPollWarnCount = 0;
    rerunTrackerTouched = true;
    pollTrackerTouched = true;
  } else if (isShellInvocation && command && !isSubagent) {
    const cmdEval = evaluateRepeatedCommandFilter({
      command,
      priorState: priorSnap,
      threshold: options.cmdRefilterThreshold ?? guardsCfg.cmdRefilterThreshold
    });
    cmdRerunTracker = cmdEval.nextTracker;
    rerunTrackerTouched = true;
    if (cmdEval.finding) {
      state.advisoryNotice = appendAdvisory(state.advisoryNotice, cmdEval.finding);
    }

    const pollEval = evaluateSleepAndPoll({
      command,
      priorState: priorSnap,
      effectiveTtlMs,
      threshold: options.sleepPollThreshold ?? guardsCfg.sleepPollThreshold
    });
    sleepPollStreak = pollEval.nextSleepPollStreak;
    lastSleepPollWarnCount = pollEval.nextLastSleepPollWarnCount;
    pollTrackerTouched = true;
    for (const finding of pollEval.findings) {
      state.advisoryNotice = appendAdvisory(state.advisoryNotice, finding);
    }
  }
  const prefixEval = evaluatePrefixIntegrity({
    event,
    prior: priorSnap,
    policy,
    cwd: baseCwd,
    homeDir: options.homeDir,
    effectiveTtlMs,
    nowMs: telemetryNowMs,
    explicitModel: isSubagent ? '' : explicitEventModel,
    explicitEffort: isSubagent ? '' : explicitEffort,
    isSubagent,
    env: options.env
  });
  for (const finding of prefixEval.findings) {
    state.advisoryNotice = appendAdvisory(state.advisoryNotice, {
      detectorId: finding.detectorId,
      triggered: true,
      decision: 'allow',
      subType: finding.subType,
      reason: finding.reason
    });
  }

  // BO-MCP-11: Idle MCP schema bloat runtime counter
  if (isMcpTool) {
    mcpDelta = 1;
    mcpCallsTotal += 1;
    resetNonMcp = true;
    nonMcpTurnCount = 0;
  } else {
    nonMcpDelta = 1;
    nonMcpTurnCount += 1;
    if (
      shouldPersistState &&
      mcpCallsTotal === 0 &&
      nonMcpTurnCount >= 5 &&
      (lastMcpIdleWarnTurn === 0 || nonMcpTurnCount - lastMcpIdleWarnTurn >= 15)
    ) {
      const mcpStats = countConfiguredMcpServers(baseCwd, options.homeDir);
      if (mcpStats.serverCount >= 5 || mcpStats.estSchemaTokens >= 15_000) {
        lastMcpIdleWarnTurn = nonMcpTurnCount;
        state.advisoryNotice = appendAdvisory(state.advisoryNotice, {
          detectorId: 'BO-MCP-11',
          triggered: true,
          decision: 'allow',
          subType: 'IDLE_MCP_SCHEMA_BLOAT',
          reason:
            `[Burnoff BO-MCP-11 Idle MCP Schema Bloat] ${mcpStats.serverCount} MCP servers (~${mcpStats.estSchemaTokens.toLocaleString('en-US')} est. tok/turn) ` +
            `loaded with 0 mcp__* invocations over ${nonMcpTurnCount} turns. Disable unused MCP servers or enable defer_loading.`
        });
      }
    }
  }

  // Consolidated single atomic state write per PreToolUse evaluation
  const isSubagentDispatchTool = SUBAGENT_TOOL_REGEX.test(toolName);
  const subagentToolUseId = String(
    event.tool_use_id || event.toolUseId || canonical.toolUseId || ''
  ).trim();
  if (shouldPersistState) {
    try {
      updateBreakerStateAtomicSync(
        sessionId,
        (cur) => {
          const base = cur && typeof cur === 'object' ? { ...cur } : {};
          let nextPendingSubagents =
            base.pendingSubagents && typeof base.pendingSubagents === 'object' && !Array.isArray(base.pendingSubagents)
              ? { ...base.pendingSubagents }
              : {};
          if (isSubagentDispatchTool && subagentToolUseId) {
            const cutoff24h = telemetryNowMs - 24 * 60 * 60 * 1000;
            const prunedEntries = Object.entries(nextPendingSubagents)
              .filter(([, ts]) => Number.isFinite(Number(ts)) && Number(ts) >= cutoff24h)
              .slice(-15);
            nextPendingSubagents = Object.fromEntries([
              ...prunedEntries,
              [subagentToolUseId, telemetryNowMs]
            ]);
          }
          const curEditedFiles = Array.isArray(base.editedFiles) ? [...base.editedFiles] : [];
          const nextEditedFiles =
            newEditedFile && !curEditedFiles.includes(newEditedFile)
              ? [...curEditedFiles, newEditedFile].slice(-32)
              : curEditedFiles;
          const nextPrefixPatch = prefixEval.nextStatePatch ? { ...prefixEval.nextStatePatch } : {};
          if (isSubagent) {
            delete nextPrefixPatch.recentModels;
          }
          return {
            ...base,
            ...nextPrefixPatch,
            schemaVersion: '1.0.0',
            sessionId,
            discoveryCallsTotal: Number(base.discoveryCallsTotal || 0) + discoveryDelta,
            discoveryCallsSinceLastMutation: resetDiscoveryStreak
              ? 0
              : Number(base.discoveryCallsSinceLastMutation || 0) + discoveryDelta,
            mutationCallsTotal: Number(base.mutationCallsTotal || 0) + mutationDelta,
            editedFiles: nextEditedFiles,
            imageReadCount: Number(base.imageReadCount || 0) + imageDelta,
            pdfReadCount: Number(base.pdfReadCount || 0) + pdfDelta,
            mediaReadCount: Number(base.mediaReadCount ?? base.imageReadCount ?? 0) + mediaDelta,
            mediaReadTotalBytes: Number(base.mediaReadTotalBytes || 0) + mediaBytesDelta,
            trivialEditStreak: trivialEditReset
              ? 0
              : Number(base.trivialEditStreak || 0) + trivialEditDelta,
            nonMcpTurnCount: resetNonMcp ? 0 : Number(base.nonMcpTurnCount || 0) + nonMcpDelta,
            mcpCallsTotal: Number(base.mcpCallsTotal || 0) + mcpDelta,
            lastMcpIdleWarnTurn: Math.max(Number(base.lastMcpIdleWarnTurn || 0), lastMcpIdleWarnTurn),
            lastDet15WarnCount: Math.max(Number(base.lastDet15WarnCount || 0), lastDet15WarnCount),
            serialSingleReadStreak: resetSerial
              ? 0
              : Math.max(0, Number(base.serialSingleReadStreak || 0) + serialDelta),
            cmdRerunTracker: rerunTrackerTouched ? cmdRerunTracker : (base.cmdRerunTracker ?? null),
            sleepPollStreak: pollTrackerTouched ? sleepPollStreak : Number(base.sleepPollStreak || 0),
            lastSleepPollWarnCount: pollTrackerTouched
              ? lastSleepPollWarnCount
              : Number(base.lastSleepPollWarnCount || 0),
            ...(lastSerialReadTailKey ? { lastSerialReadTailKey } : {}),
            ...(det19WarnedCommitTs !== null ? { det19WarnedCommitTs } : {}),
            ...(lastVerificationTouched && nextLastVerification
              ? { lastVerification: nextLastVerification }
              : {}),
            ...(observedTtlTier || event.cacheTtlTier ? { cacheTtlTier: ttlTier } : {}),
            ...(!isSubagent && explicitEventModel ? { lastModel: explicitEventModel } : {}),
            ...(!isSubagent && explicitEffort ? { lastEffort: explicitEffort } : {}),
            ...(isSubagentDispatchTool
              ? {
                  lastSubagentSpawnAtMs: telemetryNowMs,
                  ...(Object.keys(nextPendingSubagents).length > 0
                    ? { pendingSubagents: nextPendingSubagents }
                    : {})
                }
              : {}),
            lastTurnAtMs: telemetryNowMs,
            updatedAt: telemetryNowMs
          };
        },
        cwdOptions
      );
    } catch (telErr) {
      void telErr; // ignore: non-fatal session telemetry persistence
    }
  }

  return null;
}

function evaluateBoundedReadAndIntervalCache(ctx) {
  const {
    options,
    client,
    canonical,
    finalize,
    toolName,
    sessionId,
    rawCwd,
    cwdOptions,
    baseCwd,
    policy,
    guardsCfg,
    shouldPersistState,
    canRecordLedger,
    priorSnap,
    softPause,
    tIn,
    rawPath,
    modelId,
    isSubagent,
    promptTok,
    state
  } = ctx;

  // 6. Bounded Read Guard & Per-File Read-Interval Cache (`updatedInput`)
  const isReadTool = READ_TOOL_REGEX.test(toolName);
  const nowSnapMs = options.nowMs ?? Date.now();
  const readIntervalTtlMs = Math.max(
    1000,
    Number(
      options.readIntervalTtlMs ??
        policy.readClamp?.intervalTtlMs ??
        guardsCfg.readIntervalTtlMs ??
        DEFAULT_READ_INTERVAL_TTL_MS
    )
  );
  const readIntervalMaxTurnGap = Math.max(
    1,
    Number(
      options.readIntervalMaxTurnGap ??
        policy.readClamp?.intervalMaxTurnGap ??
        guardsCfg.readIntervalMaxTurnGap ??
        DEFAULT_READ_INTERVAL_MAX_TURN_GAP
    ) || DEFAULT_READ_INTERVAL_MAX_TURN_GAP
  );
  // `promptCount` advances once per UserPromptSubmit; absent (non-prompt clients) disables the turn gap.
  const currentReadTurn = Number.isFinite(Number(priorSnap?.promptCount))
    ? Number(priorSnap.promptCount)
    : null;
  if (isReadTool && rawPath && !/\.(?:ipynb|pdf)$/i.test(rawPath)) {
    const rawStartBound = tIn.offset ?? tIn.StartLine ?? tIn.start_line;
    const rawEndBound = tIn.EndLine ?? tIn.end_line;
    const rawLimitBound = tIn.limit;
    const hasLineBounds =
      rawStartBound !== undefined ||
      rawEndBound !== undefined ||
      rawLimitBound !== undefined ||
      tIn.pages !== undefined;
    const hasExplicitLineSlice =
      rawStartBound !== undefined || rawEndBound !== undefined || rawLimitBound !== undefined;

    let effectiveSliceOffset = hasExplicitLineSlice
      ? Math.max(1, Math.floor(Number(rawStartBound) || 1))
      : null;
    let effectiveSliceLimit = hasExplicitLineSlice
      ? rawLimitBound !== undefined && Number.isFinite(Number(rawLimitBound))
        ? Math.max(1, Math.floor(Number(rawLimitBound)))
        : rawEndBound !== undefined && Number.isFinite(Number(rawEndBound))
          ? Math.max(1, Math.floor(Number(rawEndBound)) - effectiveSliceOffset + 1)
          : null
      : null;

    let trimmedByInterval = null;
    let fullCoverByInterval = null;
    if (!softPause?.active && !isSubagent && client !== 'antigravity' && shouldPersistState && rawCwd) {
      try {
        const absIntPath = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseCwd, rawPath);
        if (fs.existsSync(absIntPath)) {
          const stInt = fs.statSync(absIntPath);
          if (stInt.isFile() && stInt.size > 0 && stInt.size <= 1024 * 1024) {
            const normIntKey = normalizePlatformPathKey(absIntPath);
            const { store: intStore } = loadReadSnapStore(baseCwd, sessionId, cwdOptions);
            const entry = intStore.__readIntervals?.[normIntKey];
            const entryFresh = isReadIntervalEntryFresh(entry, {
              nowMs: nowSnapMs,
              ttlMs: readIntervalTtlMs,
              currentTurn: currentReadTurn,
              maxTurnGap: readIntervalMaxTurnGap
            });
            const entryValid =
              entry &&
              entryFresh &&
              Number(entry.mtimeMs) === Number(stInt.mtimeMs) &&
              Number(entry.size) === Number(stInt.size) &&
              Array.isArray(entry.intervals) &&
              entry.intervals.length > 0;
            if (entryValid) {
              const rawIntSrc = fs.readFileSync(absIntPath, 'utf8');
              const totalFileLines =
                rawIntSrc.length === 0 ? 0 : rawIntSrc.replace(/\r\n/g, '\n').split('\n').length;
              const reqStart = effectiveSliceOffset || 1;
              const reqEnd =
                hasExplicitLineSlice && effectiveSliceLimit
                  ? Math.min(totalFileLines, reqStart + effectiveSliceLimit - 1)
                  : hasExplicitLineSlice && rawEndBound !== undefined
                    ? Math.min(totalFileLines, Math.max(reqStart, Math.floor(Number(rawEndBound))))
                    : totalFileLines;
              const trimRes = trimRequestedRangeAgainstIntervals(reqStart, reqEnd, entry.intervals, {
                detectFullCover: true
              });
              if (trimRes.status === 'fully_covered') {
                const avgBytesPerLine = totalFileLines > 0 ? stInt.size / totalFileLines : 40;
                const savedTok = Math.max(
                  10,
                  Math.round(((trimRes.savedLines - (trimRes.anchorLimit || 0)) * avgBytesPerLine) / 4)
                );
                fullCoverByInterval = {
                  reqStart,
                  reqEnd,
                  offset: trimRes.anchorOffset || reqStart,
                  limit: trimRes.anchorLimit || Math.min(15, Math.max(1, totalFileLines - reqStart + 1)),
                  savedTokens: savedTok,
                  absPath: absIntPath
                };
              } else if (hasExplicitLineSlice && trimRes.status === 'trimmed') {
                const avgBytesPerLine = totalFileLines > 0 ? stInt.size / totalFileLines : 40;
                const savedTok = Math.max(10, Math.round((trimRes.savedLines * avgBytesPerLine) / 4));
                effectiveSliceOffset = trimRes.offset;
                effectiveSliceLimit = trimRes.limit;
                trimmedByInterval = {
                  reqStart,
                  reqEnd,
                  offset: trimRes.offset,
                  limit: trimRes.limit,
                  savedTokens: savedTok,
                  absPath: absIntPath,
                  normKey: normIntKey,
                  statObj: stInt
                };
              }
            }
          }
        }
      } catch (intErr) {
        void intErr; // ignore: non-fatal read-interval lookup falls through to Read guard
      }
    }

    if (fullCoverByInterval) {
      if (canRecordLedger) {
        recordInterventionSavings(
          {
            sessionId,
            category: 'BOUNDED_READ_ENFORCED',
            modelId,
            savedTokens: fullCoverByInterval.savedTokens,
            dedupeId:
              canonical.toolUseId ||
              `reread_dedup:${sessionId}:${path.basename(fullCoverByInterval.absPath)}:${fullCoverByInterval.reqStart}:${fullCoverByInterval.reqEnd}`,
            detail: `Deduped unchanged re-read of ${path.basename(fullCoverByInterval.absPath)} L${fullCoverByInterval.reqStart}-L${fullCoverByInterval.reqEnd}`
          },
          cwdOptions
        );
      }
      const updatedInput = { ...tIn };
      delete updatedInput.StartLine;
      delete updatedInput.EndLine;
      updatedInput.offset = fullCoverByInterval.offset;
      updatedInput.limit = fullCoverByInterval.limit;
      const baseRereadReason =
        `[Burnoff DET-06 Unchanged Re-Read Dedup] L${fullCoverByInterval.reqStart}..L${fullCoverByInterval.reqEnd} of ` +
        `${path.basename(fullCoverByInterval.absPath)} is already loaded unchanged (same mtime/size); ` +
        `clamped to ${fullCoverByInterval.limit}-line anchor L${fullCoverByInterval.offset}..L${fullCoverByInterval.offset + fullCoverByInterval.limit - 1}.`;
      const mergedRereadContext = state.advisoryNotice
        ? `${baseRereadReason}\n${state.advisoryNotice.additionalContext || state.advisoryNotice.reason}`
        : baseRereadReason;
      const allowOut = {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          updatedInput,
          additionalContext: mergedRereadContext
        }
      };
      return finalize({
        exitCode: 0,
        stdout: JSON.stringify(allowOut),
        stderr: '',
        verdict: {
          triggered: true,
          detectorId: 'DET-06',
          subType: 'UNCHANGED_REREAD_DEDUP',
          decision: 'allow',
          updatedInput,
          savedTokens: fullCoverByInterval.savedTokens,
          reason: mergedRereadContext,
          additionalContext: mergedRereadContext
        }
      });
    }

    const shieldVerdict = evaluateShieldReadGuard({
      sessionId,
      cwd: baseCwd,
      homeDir: options.homeDir,
      filePath: rawPath,
      hasSliceBounds: hasExplicitLineSlice || hasLineBounds,
      sliceOffset: effectiveSliceOffset,
      sliceLimit: effectiveSliceLimit,
      currentPromptTokens: promptTok,
      modelId,
      policy,
      shieldConfig: options.shieldConfig,
      sightseeingMode: state.sightseeingMode,
      forceActive: Boolean(options.shieldForceActive),
      recordLedger: canRecordLedger,
      ledgerPath: options.ledgerPath
    });

    if (!softPause?.active && shieldVerdict.action === 'clamp') {
      if (!isSubagent && shouldPersistState && rawCwd && !shieldVerdict.hugeFileFastClamp) {
        try {
          const absClampPath = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseCwd, rawPath);
          if (fs.existsSync(absClampPath) && fs.statSync(absClampPath).isFile()) {
            const stClamp = fs.statSync(absClampPath);
            const clampStart = shieldVerdict.clampOffset || 1;
            const clampEnd = clampStart + shieldVerdict.clampLimit - 1;
            updateReadSnapStoreAtomicSync(
              baseCwd,
              sessionId,
              (store) => {
                recordReadIntervalEntry(
                  store,
                  normalizePlatformPathKey(absClampPath),
                  stClamp,
                  clampStart,
                  clampEnd,
                  nowSnapMs,
                  currentReadTurn
                );
                return store;
              },
              cwdOptions
            );
          }
        } catch (clampIntErr) {
          void clampIntErr; // ignore: non-fatal read interval update after clamp
        }
      }

      const updatedInput = { ...tIn };
      delete updatedInput.StartLine;
      delete updatedInput.EndLine;
      updatedInput.offset = shieldVerdict.clampOffset || 1;
      updatedInput.limit = shieldVerdict.clampLimit;
      const mergedClampContext = state.advisoryNotice
        ? `${shieldVerdict.reason}\n${state.advisoryNotice.additionalContext || state.advisoryNotice.reason}`
        : shieldVerdict.reason;
      const clampOut = {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          updatedInput,
          additionalContext: mergedClampContext
        }
      };
      return finalize({
        exitCode: 0,
        stdout: JSON.stringify(clampOut),
        stderr: '',
        verdict: {
          triggered: true,
          detectorId: shieldVerdict.detectorId,
          triggerReason: shieldVerdict.triggerReason,
          decision: 'allow',
          updatedInput,
          clampOffset: updatedInput.offset,
          clampLimit: updatedInput.limit,
          hugeFileFastClamp: Boolean(shieldVerdict.hugeFileFastClamp),
          reason: mergedClampContext,
          additionalContext: mergedClampContext,
          fileBytes: shieldVerdict.fileBytes,
          maxBytes: shieldVerdict.maxBytes,
          clampedBytes: shieldVerdict.clampedBytes,
          savedTokens: shieldVerdict.savedTokens,
          rawClampedTokens: shieldVerdict.rawClampedTokens,
          savedUSD: shieldVerdict.savedUSD
        }
      });
    }

    if (shieldVerdict.action === 'deny') {
      const mergedDenyReason = state.advisoryNotice
        ? `${shieldVerdict.reason}\n${state.advisoryNotice.additionalContext || state.advisoryNotice.reason}`
        : shieldVerdict.reason;
      const denyOut = {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: mergedDenyReason
        }
      };
      return finalize({
        exitCode: 0,
        stdout: JSON.stringify(denyOut),
        stderr: '',
        verdict: {
          triggered: true,
          detectorId: shieldVerdict.detectorId,
          triggerReason: shieldVerdict.triggerReason,
          decision: 'deny',
          reason: mergedDenyReason,
          fileBytes: shieldVerdict.fileBytes,
          maxBytes: shieldVerdict.maxBytes,
          savedTokens: shieldVerdict.savedTokens,
          savedUSD: shieldVerdict.savedUSD
        }
      });
    }

    if (trimmedByInterval) {
      updateReadSnapStoreAtomicSync(
        baseCwd,
        sessionId,
        (store) => {
          recordReadIntervalEntry(
            store,
            trimmedByInterval.normKey,
            trimmedByInterval.statObj,
            trimmedByInterval.offset,
            trimmedByInterval.offset + trimmedByInterval.limit - 1,
            nowSnapMs,
            currentReadTurn
          );
          return store;
        },
        cwdOptions
      );
      if (canRecordLedger) {
        recordInterventionSavings(
          {
            sessionId,
            category: 'BOUNDED_READ_ENFORCED',
            modelId,
            savedTokens: trimmedByInterval.savedTokens,
            dedupeId:
              canonical.toolUseId ||
              `interval_trim:${sessionId}:${path.basename(trimmedByInterval.absPath)}:${trimmedByInterval.reqStart}:${trimmedByInterval.reqEnd}`,
            detail: `Trimmed overlapping read of ${path.basename(trimmedByInterval.absPath)} to L${trimmedByInterval.offset}-L${trimmedByInterval.offset + trimmedByInterval.limit - 1}`
          },
          cwdOptions
        );
      }
      const updatedInput = { ...tIn };
      delete updatedInput.StartLine;
      delete updatedInput.EndLine;
      updatedInput.offset = trimmedByInterval.offset;
      updatedInput.limit = trimmedByInterval.limit;
      const trimReason =
        `[Burnoff Read-Interval Trim] L${trimmedByInterval.reqStart}..L${trimmedByInterval.reqEnd} overlapped already-loaded lines ` +
        `of ${path.basename(trimmedByInterval.absPath)}; trimmed to unread L${trimmedByInterval.offset}..L${trimmedByInterval.offset + trimmedByInterval.limit - 1}.`;
      const mergedTrimContext = state.advisoryNotice
        ? `${trimReason}\n${state.advisoryNotice.additionalContext || state.advisoryNotice.reason}`
        : trimReason;
      const allowOut = {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          updatedInput,
          additionalContext: mergedTrimContext
        }
      };
      return finalize({
        exitCode: 0,
        stdout: JSON.stringify(allowOut),
        stderr: '',
        verdict: {
          triggered: true,
          detectorId: 'DET-06',
          subType: 'READ_INTERVAL_TRIM',
          decision: 'allow',
          updatedInput,
          savedTokens: trimmedByInterval.savedTokens,
          reason: mergedTrimContext,
          additionalContext: mergedTrimContext
        }
      });
    }

    // Record clean explicit or small full Read interval into read_snapshots_<sid>.json
    if (!isSubagent && shouldPersistState && rawCwd) {
      try {
        const absRecPath = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseCwd, rawPath);
        if (fs.existsSync(absRecPath) && fs.statSync(absRecPath).isFile()) {
          const stRec = fs.statSync(absRecPath);
          if (stRec.size > 0 && stRec.size <= 1024 * 1024) {
            const rawRecSrc = fs.readFileSync(absRecPath, 'utf8');
            const totalRecLines =
              rawRecSrc.length === 0 ? 0 : rawRecSrc.replace(/\r\n/g, '\n').split('\n').length;
            const recStart = hasExplicitLineSlice ? (effectiveSliceOffset || 1) : 1;
            const recEnd = hasExplicitLineSlice && effectiveSliceLimit
              ? Math.min(totalRecLines, recStart + effectiveSliceLimit - 1)
              : totalRecLines;
            updateReadSnapStoreAtomicSync(
              baseCwd,
              sessionId,
              (store) => {
                recordReadIntervalEntry(
                  store,
                  normalizePlatformPathKey(absRecPath),
                  stRec,
                  recStart,
                  recEnd,
                  nowSnapMs,
                  currentReadTurn
                );
                return store;
              },
              cwdOptions
            );
          }
        }
      } catch (recErr) {
        void recErr; // ignore: non-fatal read snapshot record
      }
    }
  }

  return null;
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
      const evaluated = evaluateAskWithSnooze(conflictVerdict, rawPath);
      if (!evaluated.snoozed) {
        return evaluated.response;
      }
    }
  }

  if (state.advisoryNotice) {
    const advOut = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        additionalContext: state.advisoryNotice.additionalContext || state.advisoryNotice.reason
      }
    };
    return finalize({
      exitCode: 0,
      stdout: JSON.stringify(advOut),
      stderr: '',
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
      ? { client: event.client || 'claude-code', adapter: getClientAdapter(event.client || 'claude-code'), canonical: event }
      : normalizeHookEvent(event, options);

  const finalize = (res) => {
    if (client === 'antigravity') return adapter.renderPre(res);
    if (client === 'claude-code' && canonical.hookEventName === 'PreSkillShellCommand') {
      return adapter.renderPre(res, { hookEventName: canonical.hookEventName });
    }
    return res;
  };

  const toolName = String(canonical.toolName || '');
  const fastAllowRes = tryTier1PreToolFastPath(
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
  return (
    evaluateHardSafetyGuards(ctx) ||
    evaluateLoopAndEditGuards(ctx) ||
    evaluateRuntimeTelemetryAndHabitGuards(ctx) ||
    evaluateBoundedReadAndIntervalCache(ctx) ||
    finalizePreToolScopeLockAndAllow(ctx)
  );
}

/**
 * Evaluates a `PreToolUse` hook event and returns the host-formatted exit/stdout contract.
 */
export function runPreToolUseHook(event = {}, options = {}) {
  return evaluatePreToolUseCore(event, options);
}

export default { runPreToolUseHook };
