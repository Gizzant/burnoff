/**
 * @file src/guards/pre-tool-engine.mjs
 * Pure ESM orchestrator for Claude Code `PreToolUse` evaluation.
 * Enforces `.burnoff.yaml` policy, `DET-01`..`DET-04` + `DET-20` guards,
 * read-interval overlap trimming, and bounded `Read` (`updatedInput`) clamping.
 */

import fs from 'node:fs';
import path from 'node:path';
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
  evaluateDet04ConsecutiveFailures,
  evaluateScopeAndQuotaBrake,
  readBreakerStateSnapshot
} from './loop-breaker.mjs';
import {
  evaluateShieldReadGuard,
  loadReadSnapStore,
  trimRequestedRangeAgainstIntervals,
  recordReadIntervalEntry,
  updateReadSnapStoreAtomicSync
} from './read-clamp.mjs';

const READ_TOOL_REGEX = /^(?:Read|read_file|view_file)$/i;
const EDIT_WRITE_OR_READ_REGEX = /^(?:Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob|read_file|view_file|grep_search)$/i;

function isTier1ActiveFastPath(toolName, event, options) {
  const tier1Active = Boolean(
    options?.tier1Active ||
      event?.tier1Active ||
      globalThis.process?.env?.BURNOFF_TIER1_ACTIVE === '1'
  );
  return tier1Active && /^(?:Grep|Glob)$/i.test(toolName);
}

/**
 * Evaluates a `PreToolUse` hook event and returns Claude Code's structured exit/stdout contract.
 */
export function runPreToolUseHook(event = {}, options = {}) {
  const toolName = String(event.tool_name || event.toolName || '');
  if (isTier1ActiveFastPath(toolName, event, options)) {
    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
      fastPath: 'tier1_active',
      verdict: { triggered: false, decision: 'allow', reason: 'Handled via Tier-1 fast path' }
    };
  }

  const sessionId = String(event.session_id || event.sessionId || 'default');
  const rawCwd = event.cwd || options.cwd || '';
  const cwdOptions = rawCwd ? { ...options, cwd: rawCwd } : options;
  const baseCwd = rawCwd ? path.resolve(String(rawCwd)) : process.cwd();
  const policy = options.policy || loadBurnoffPolicy(baseCwd);
  const guardsCfg = policy.guards || {};

  const shouldPersistState =
    options.persistState !== false &&
    Boolean(event.cwd || options.cwd || options.breakerStatePath || options.persistState);
  const canRecordLedger =
    options.recordLedger !== false &&
    Boolean(event.cwd || options.cwd || options.ledgerPath || options.recordLedger);

  const priorSnap = shouldPersistState
    ? readBreakerStateSnapshot(sessionId, cwdOptions)
    : null;

  const tIn = event.tool_input || event.toolInput || event.args || {};
  const command = String(tIn.command || tIn.CommandLine || tIn.cmd || event.command || '');
  const rawPath = String(
    tIn.file_path || tIn.notebook_path || tIn.filePath || tIn.path || tIn.Path || tIn.TargetFile || event.filePath || ''
  ).trim();
  const modelId =
    (typeof event.model === 'string' ? event.model : event.model?.id || event.modelId || event.model_id) ||
    'claude-sonnet-5-5';

  let advisoryNotice = null;

  // 1. DET-20: Concurrent file-scope locks & quota hard brakes
  if (guardsCfg.scopeLockEnabled !== false) {
    const isReadOp = READ_TOOL_REGEX.test(toolName);
    const det20 = evaluateScopeAndQuotaBrake(
      {
        targetFilePath: EDIT_WRITE_OR_READ_REGEX.test(toolName) ? rawPath : '',
        isRead: isReadOp,
        toolName,
        ownerId: event.ownerId || event.agentId || event.subagentId || sessionId,
        rateLimits: event.rateLimits || options.rateLimits || {}
      },
      cwdOptions
    );
    if (det20.triggered) {
      if (det20.decision === 'deny') {
        return {
          exitCode: 2,
          stdout: '',
          stderr: det20.reason,
          verdict: det20
        };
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
      lastUserInput: event.prompt || event.lastUserInput || '',
      nowMs: options.nowMs
    });
    if (det01.triggered) {
      if (det01.decision === 'ask') {
        const askOut = {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'ask',
            permissionDecisionReason: det01.reason
          }
        };
        return {
          exitCode: 0,
          stdout: JSON.stringify(askOut),
          stderr: '',
          verdict: det01
        };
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
      return {
        exitCode: 2,
        stdout: '',
        stderr: det01.reason,
        verdict: det01
      };
    }
  }

  // 3. DET-02: Secret & Credential Boundary
  if (guardsCfg.det02Enabled !== false) {
    const det02 = evaluateDet02SecretBoundary({
      toolName,
      filePath: rawPath,
      path: rawPath,
      command
    });
    if (det02.triggered) {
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
      return {
        exitCode: 2,
        stdout: '',
        stderr: det02.reason,
        verdict: det02
      };
    }
  }

  // 4. DET-03: Protected Migration, Lockfile & Workflow Ask Gate
  if (guardsCfg.det03Enabled !== false) {
    const det03 = evaluateDet03ProtectedFilesAskGate({
      toolName,
      filePath: rawPath
    });
    if (det03.triggered && det03.decision === 'ask') {
      const askOut = {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'ask',
          permissionDecisionReason: det03.reason
        }
      };
      return {
        exitCode: 0,
        stdout: JSON.stringify(askOut),
        stderr: '',
        verdict: det03
      };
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
      maxConsecutiveFailures:
        options.maxConsecutiveFailures ?? guardsCfg.det04Threshold ?? 3
    });
    if (det04.triggered && det04.decision === 'deny') {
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
      return {
        exitCode: 2,
        stdout: '',
        stderr: det04.reason,
        verdict: det04
      };
    }
  }

  // 6. Bounded Read Guard & Per-File Read-Interval Cache (`updatedInput`)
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
    if (hasExplicitLineSlice && shouldPersistState && rawCwd) {
      try {
        const absIntPath = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseCwd, rawPath);
        if (fs.existsSync(absIntPath)) {
          const stInt = fs.statSync(absIntPath);
          if (stInt.isFile() && stInt.size > 0 && stInt.size <= 1024 * 1024) {
            const normIntKey = absIntPath.replace(/\\/g, '/').toLowerCase();
            const { store: intStore } = loadReadSnapStore(baseCwd, sessionId);
            const entry = intStore.__readIntervals?.[normIntKey];
            const entryValid =
              entry &&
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
              if (trimRes.status === 'full_covered') {
                const avgBytesPerLine = totalFileLines > 0 ? stInt.size / totalFileLines : 40;
                const savedTok = Math.max(10, Math.round((trimRes.savedLines * avgBytesPerLine) / 4));
                const updatedInput = { ...tIn };
                delete updatedInput.StartLine;
                delete updatedInput.EndLine;
                updatedInput.offset = trimRes.anchorOffset;
                updatedInput.limit = trimRes.anchorLimit;
                if (canRecordLedger) {
                  recordInterventionSavings(
                    {
                      sessionId,
                      category: 'BOUNDED_READ_ENFORCED',
                      modelId,
                      savedTokens: savedTok,
                      dedupeId:
                        event.tool_use_id ||
                        event.toolUseId ||
                        `interval_anchor:${sessionId}:${path.basename(absIntPath)}:${reqStart}:${reqEnd}`,
                      detail: `Read-interval cache anchor on ${path.basename(absIntPath)} L${reqStart}-L${reqEnd}`
                    },
                    cwdOptions
                  );
                }
                const reasonMsg =
                  `[Burnoff Read-Interval Cache] L${reqStart}..L${reqEnd} of ${path.basename(absIntPath)} (${totalFileLines} lines) ` +
                  `already loaded cleanly; anchored to L${trimRes.anchorOffset}..L${trimRes.anchorOffset + trimRes.anchorLimit - 1}.`;
                const allowOut = {
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse',
                    permissionDecision: 'allow',
                    updatedInput,
                    additionalContext: reasonMsg
                  }
                };
                return {
                  exitCode: 0,
                  stdout: JSON.stringify(allowOut),
                  stderr: '',
                  verdict: {
                    triggered: true,
                    detectorId: 'DET-06',
                    subType: 'READ_INTERVAL_ANCHOR',
                    decision: 'allow',
                    updatedInput,
                    savedTokens: savedTok,
                    reason: reasonMsg
                  }
                };
              }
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
      if (shouldPersistState && rawCwd && !shieldVerdict.hugeFileFastClamp) {
        try {
          const absClampPath = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseCwd, rawPath);
          if (fs.existsSync(absClampPath) && fs.statSync(absClampPath).isFile()) {
            const stClamp = fs.statSync(absClampPath);
            const clampStart = shieldVerdict.clampOffset || 1;
            const clampEnd = clampStart + shieldVerdict.clampLimit - 1;
            updateReadSnapStoreAtomicSync(baseCwd, sessionId, (store) => {
              recordReadIntervalEntry(
                store,
                absClampPath.replace(/\\/g, '/').toLowerCase(),
                stClamp,
                clampStart,
                clampEnd
              );
              return store;
            });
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
      return {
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
      };
    }

    if (shieldVerdict.action === 'deny') {
      const denyOut = {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: shieldVerdict.reason
        }
      };
      return {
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
      };
    }

    if (trimmedByInterval) {
      updateReadSnapStoreAtomicSync(baseCwd, sessionId, (store) => {
        recordReadIntervalEntry(
          store,
          trimmedByInterval.normKey,
          trimmedByInterval.statObj,
          trimmedByInterval.offset,
          trimmedByInterval.offset + trimmedByInterval.limit - 1
        );
        return store;
      });
      if (canRecordLedger) {
        recordInterventionSavings(
          {
            sessionId,
            category: 'BOUNDED_READ_ENFORCED',
            modelId,
            savedTokens: trimmedByInterval.savedTokens,
            dedupeId:
              event.tool_use_id ||
              event.toolUseId ||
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
      return {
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
      };
    }

    // Record clean explicit or small full Read interval into read_snapshots_<sid>.json
    if (shouldPersistState && rawCwd) {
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
            updateReadSnapStoreAtomicSync(baseCwd, sessionId, (store) => {
              recordReadIntervalEntry(
                store,
                absRecPath.replace(/\\/g, '/').toLowerCase(),
                stRec,
                recStart,
                recEnd
              );
              return store;
            });
          }
        }
      } catch (recErr) {
        void recErr; // ignore: non-fatal read snapshot record
      }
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
    return {
      exitCode: 0,
      stdout: JSON.stringify(advOut),
      stderr: '',
      verdict: advisoryNotice
    };
  }

  return {
    exitCode: 0,
    stdout: '',
    stderr: '',
    verdict: { triggered: false, decision: 'allow', reason: null }
  };
}

export default { runPreToolUseHook };
