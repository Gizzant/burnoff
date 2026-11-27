/**
 * @file src/guards/pre-tool-engine.mjs
 * Pure ESM orchestrator for Claude Code `PreToolUse` evaluation.
 * Enforces `.burnoff.yaml` policy, `DET-01`..`DET-04` + `DET-20` guards,
 * read-interval overlap trimming, and bounded `Read` (`updatedInput`) clamping.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getClientAdapter, normalizeHookEvent } from '../clients/detect.mjs';
import { loadBurnoffPolicy } from '../config/policy.mjs';
import { computeTotalPromptTokens } from '../config/loader.mjs';
import { recordInterventionSavings, recordSavingsReceipt } from '../storage/ledger.mjs';
import {
  SHELL_TOOL_REGEX,
  evaluateDet01GitAndShellSafety,
  evaluateDet02SecretBoundary,
  evaluateDet03ProtectedFilesAskGate
} from './shell-guard.mjs';
import {
  SUBAGENT_TOOL_REGEX,
  acquireScopeLock,
  evaluateDet04ConsecutiveFailures,
  evaluateDet05SubagentFanout,
  evaluateScopeAndQuotaBrake,
  readBreakerStateSnapshot,
  recordSubagentSpawnAtomicSync,
  updateBreakerStateAtomicSync
} from './loop-breaker.mjs';
import {
  DEFAULT_READ_INTERVAL_TTL_MS,
  evaluateShieldReadGuard,
  loadReadSnapStore,
  trimRequestedRangeAgainstIntervals,
  recordReadIntervalEntry,
  updateReadSnapStoreAtomicSync
} from './read-clamp.mjs';
import {
  consumeMatchingAskSnoozeAtomicSync,
  matchesSnoozeEntry
} from './snooze.mjs';
import {
  PHASE5_DEFAULTS,
  evaluateDet07CommandOutputGuard,
  evaluateDet08EditIntegrityGuard,
  evaluateDet09EditThrash
} from './phase5-detectors.mjs';

const READ_TOOL_REGEX = /^(?:Read|read_file|view_file)$/i;
const EDIT_WRITE_OR_READ_REGEX = /^(?:Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob|read_file|view_file|grep_search)$/i;
const EDIT_WRITE_SCOPE_LOCK_REGEX = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/i;

function isTier1ActiveFastPath(toolName, event, options) {
  const tier1Active = Boolean(
    options?.tier1Active ||
      event?.tier1Active ||
      globalThis.process?.env?.BURNOFF_TIER1_ACTIVE === '1'
  );
  return tier1Active && /^(?:Grep|Glob)$/i.test(toolName);
}

function evaluatePreToolUseCore(event = {}, options = {}) {
  const { client, adapter, canonical } =
    event && event.__canonical === true
      ? { client: event.client || 'claude-code', adapter: getClientAdapter(event.client || 'claude-code'), canonical: event }
      : normalizeHookEvent(event, options);

  const finalize = (res) => (client === 'antigravity' ? adapter.renderPre(res) : res);

  const toolName = String(canonical.toolName || '');
  if (isTier1ActiveFastPath(toolName, event, options)) {
    return finalize({
      exitCode: 0,
      stdout: '',
      stderr: '',
      fastPath: 'tier1_active',
      verdict: { triggered: false, decision: 'allow', reason: 'Handled via Tier-1 fast path' }
    });
  }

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
  const command = String(tIn.command || tIn.CommandLine || tIn.cmd || event.command || '');
  const rawPath = String(
    tIn.file_path || tIn.notebook_path || tIn.filePath || tIn.path || tIn.Path || tIn.TargetFile || event.filePath || ''
  ).trim();
  const modelId = canonical.model || 'claude-sonnet-5-5';
  const lastUserInput = canonical.lastUserInput || '';
  const guardMode = event.mode ?? options.mode ?? guardsCfg.mode ?? 'guard';
  const flightMode = event.flightMode ?? options.flightMode;
  const ownerId = String(
    canonical.agentId || event.ownerId || event.agentId || event.subagentId || sessionId
  );

  // Resolves interactive `ask` verdicts against active session/workspace snoozes.
  // Security invariant: NEVER invoke for `deny` / `exitCode: 2` verdicts.
  const evaluateAskWithSnooze = (verdict, targetText = '') => {
    const evalNowMs = options.nowMs ?? Date.now();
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

  let advisoryNotice = null;
  const appendAdvisory = (existing, nextVerdict) => {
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
      advisoryNotice = appendAdvisory(advisoryNotice, verdict);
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

  // 1. DET-20: Concurrent file-scope locks & quota hard brakes
  if (guardsCfg.scopeLockEnabled !== false) {
    const isReadOp = READ_TOOL_REGEX.test(toolName);
    const det20 = evaluateScopeAndQuotaBrake(
      {
        targetFilePath: EDIT_WRITE_OR_READ_REGEX.test(toolName) ? rawPath : '',
        isRead: isReadOp,
        toolName,
        ownerId,
        rateLimits: event.rateLimits || options.rateLimits || {}
      },
      cwdOptions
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
      advisoryNotice = det20;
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
    const burstWindowSec = Number(
      options.subagentBurstWindowSec ?? guardsCfg.subagentBurstWindowSec ?? 60
    );
    const nowSubagentMs = options.nowMs ?? Date.now();
    const det05 = evaluateDet05SubagentFanout({
      toolName,
      promptText: subagentPromptText,
      recentSpawnTimestampsMs:
        event.recentSpawnTimestampsMs ??
        options.recentSpawnTimestampsMs ??
        priorSnap?.subagentSpawnTimestampsMs ??
        [],
      maxBurstCount:
        options.subagentMaxBurstCount ?? guardsCfg.subagentMaxBurstCount ?? 4,
      burstWindowSec,
      maxPromptChars:
        options.subagentMaxPromptChars ?? guardsCfg.subagentMaxPromptChars ?? 8000,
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
        { nowMs: nowSubagentMs, burstWindowSec },
        cwdOptions
      );
    }

    if (det05.triggered) {
      advisoryNotice = appendAdvisory(advisoryNotice, det05);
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
        options.det08CheckEmptyCatch ?? guardsCfg.det08CheckEmptyCatch ?? PHASE5_DEFAULTS.det08CheckEmptyCatch
    });
    const det08Response = handlePhase5Verdict(det08, rawPath, 'EDIT_INTEGRITY_GUARDED');
    if (det08Response) return det08Response;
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

  // 6. Bounded Read Guard & Per-File Read-Interval Cache (`updatedInput`)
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
  const isReadTool = READ_TOOL_REGEX.test(toolName);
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
    if (!isSubagent && hasExplicitLineSlice && shouldPersistState && rawCwd) {
      try {
        const absIntPath = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseCwd, rawPath);
        if (fs.existsSync(absIntPath)) {
          const stInt = fs.statSync(absIntPath);
          if (stInt.isFile() && stInt.size > 0 && stInt.size <= 1024 * 1024) {
            const normIntKey = absIntPath.replace(/\\/g, '/').toLowerCase();
            const { store: intStore } = loadReadSnapStore(baseCwd, sessionId, cwdOptions);
            const entry = intStore.__readIntervals?.[normIntKey];
            const recordedAt = Number(entry?.recordedAt || 0);
            const entryFresh = recordedAt > 0 && nowSnapMs - recordedAt <= readIntervalTtlMs;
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
              const reqEnd = effectiveSliceLimit
                ? Math.min(totalFileLines, reqStart + effectiveSliceLimit - 1)
                : totalFileLines;
              const trimRes = trimRequestedRangeAgainstIntervals(reqStart, reqEnd, entry.intervals);
              if (trimRes.status === 'trimmed') {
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

    const eventUsage = event.usage || event.context_window?.current_usage || null;
    const promptTok = Math.max(
      computeTotalPromptTokens(event),
      eventUsage ? computeTotalPromptTokens(eventUsage) : 0
    );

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
      forceActive: Boolean(options.shieldForceActive),
      recordLedger: canRecordLedger,
      ledgerPath: options.ledgerPath
    });

    if (shieldVerdict.action === 'clamp') {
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
                  absClampPath.replace(/\\/g, '/').toLowerCase(),
                  stClamp,
                  clampStart,
                  clampEnd,
                  nowSnapMs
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
      const clampOut = {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          updatedInput,
          additionalContext: shieldVerdict.reason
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
          reason: shieldVerdict.reason,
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
      const denyOut = {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: shieldVerdict.reason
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
          reason: shieldVerdict.reason,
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
            nowSnapMs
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
      const allowOut = {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          updatedInput,
          additionalContext: trimReason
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
          reason: trimReason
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
                  absRecPath.replace(/\\/g, '/').toLowerCase(),
                  stRec,
                  recStart,
                  recEnd,
                  nowSnapMs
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

  // Acquire DET-20 concurrent scope lock when allowing Edit/Write/MultiEdit/NotebookEdit
  if (
    EDIT_WRITE_SCOPE_LOCK_REGEX.test(toolName) &&
    rawPath &&
    shouldPersistState &&
    guardsCfg.scopeLockEnabled !== false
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
        decision: 'deny',
        subType: 'SCOPE_LOCK_CONFLICT',
        conflictingOwner: scopeLockRes.conflict.ownerId,
        conflictingScope: scopeLockRes.conflict.conflictingScope,
        targetFilePath: rawPath,
        reason:
          `[Burnoff DET-20 Concurrent Scope Lock] File "${rawPath}" is locked by active worker "${scopeLockRes.conflict.ownerId}" ` +
          `(scope "${scopeLockRes.conflict.conflictingScope}"). Wait for lock release before editing.`
      };
      return finalize({
        exitCode: 2,
        stdout: '',
        stderr: conflictVerdict.reason,
        verdict: conflictVerdict
      });
    }
  }

  if (advisoryNotice) {
    const advOut = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        additionalContext: advisoryNotice.additionalContext || advisoryNotice.reason
      }
    };
    return finalize({
      exitCode: 0,
      stdout: JSON.stringify(advOut),
      stderr: '',
      verdict: advisoryNotice
    });
  }

  return finalize({
    exitCode: 0,
    stdout: '',
    stderr: '',
    verdict: { triggered: false, decision: 'allow', reason: null }
  });
}

/**
 * Evaluates a `PreToolUse` hook event and returns the host-formatted exit/stdout contract.
 */
export function runPreToolUseHook(event = {}, options = {}) {
  return evaluatePreToolUseCore(event, options);
}

export default { runPreToolUseHook };
