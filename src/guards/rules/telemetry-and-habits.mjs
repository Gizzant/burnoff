/**
 * @file src/guards/rules/telemetry-and-habits.mjs
 * Stage 3 (`telemetry_and_habits`) PreToolUse rules:
 * DET-15, DET-18, DET-19, BO-MOD-01, DET-17, BO-MOD-02/BO-TTL-03,
 * BO-EXIT-01/BO-CMD-01/BO-POL-01, BO-PFX-01, and BO-MCP-11.
 */

import fs from 'node:fs';
import path from 'node:path';
import { effortChangePreservesCache } from '../../config/effort.mjs';
import { getHomeDir } from '../../config/paths.mjs';
import { noteSuppressed } from '../../storage/diagnostics.mjs';
import { extractModuleDir } from '../loop-breaker.mjs';
import { isVerificationShellCommand } from '../phase5-detectors.mjs';
import { evaluatePrefixIntegrity } from '../prefix-guard.mjs';
import {
  evaluateMaskedExitGuard,
  evaluateRepeatedCommandFilter,
  evaluateSleepAndPoll,
  isBashWorkspaceEditCommand
} from '../round-trip-detectors.mjs';
import { countConfiguredMcpServers } from './telemetry-state.mjs';

/** @type {import('../../types.mjs').Rule} */
const det15Sightseeing = {
  id: 'DET-15',
  hook: 'PreToolUse',
  stage: 'telemetry_and_habits',
  tools: '*',
  domain: 'loop',
  category: 'sightseeing',
  severity: 'low',
  defaultAction: 'advisory',
  summary: 'Exploration budget and serial single-read O(N^2) triangle coach',

  evaluate(ctx) {
    const tel = ctx.state.telemetry;
    if (!tel) return null;

    const explorationBudget = Math.max(
      2,
      Number(ctx.options.explorationBudgetCalls ?? ctx.guardsCfg.explorationBudgetCalls ?? 10)
    );
    const sightseeingClampEnabled = Boolean(
      ctx.options.sightseeingClampEnabled ?? ctx.guardsCfg.sightseeingClampEnabled === true
    );
    if (
      sightseeingClampEnabled &&
      !ctx.isSubagent &&
      tel.discoveryCallsSinceLastMutation >= 8 &&
      tel.mutationCallsTotal === 0
    ) {
      ctx.state.sightseeingMode = true;
    }

    const budgetTripped = tel.discoveryCallsSinceLastMutation >= explorationBudget;
    const serialTriangleTripped = tel.serialSingleReadStreak >= 8;
    const shouldWarn =
      tel.isDiscoveryTool &&
      !ctx.isSubagent &&
      ctx.shouldPersistState &&
      (budgetTripped || serialTriangleTripped) &&
      (tel.lastDet15WarnCount === 0 || tel.discoveryCallsSinceLastMutation - tel.lastDet15WarnCount >= 5);

    if (!shouldWarn) return null;

    tel.lastDet15WarnCount = tel.discoveryCallsSinceLastMutation;
    const isSerialTriangle = serialTriangleTripped || (budgetTripped && tel.serialSingleReadStreak >= 4);
    return {
      action: 'advisory',
      verdict: {
        detectorId: 'DET-15',
        triggered: true,
        decision: 'allow',
        subType: isSerialTriangle ? 'SERIAL_READ_TRIANGLE' : 'EXPLORATION_BUDGET_EXCEEDED',
        reason: isSerialTriangle
          ? `[Burnoff DET-15 Serial Read Triangle] ${tel.serialSingleReadStreak} consecutive single-read turns on a >=50k prefix (O(N^2) cache re-reads). ` +
            'Batch 5-10 reads per turn, grep for line ranges first, or delegate exploration to a short-lived subagent.'
          : `[Burnoff DET-15 Exploration Budget] ${tel.discoveryCallsSinceLastMutation} consecutive discovery calls without an edit/write. ` +
            'Switch from broad sightseeing to targeted symbol search or a concrete plan.'
      }
    };
  }
};

function statMediaBytes(ctx) {
  let mediaBytes = 0;
  let statFound = false;
  try {
    const absMediaPath = path.isAbsolute(ctx.rawPath)
      ? path.resolve(ctx.rawPath)
      : path.resolve(ctx.baseCwd, ctx.rawPath);
    if (fs.existsSync(absMediaPath)) {
      mediaBytes = fs.statSync(absMediaPath).size;
      statFound = true;
    }
  } catch (imgErr) {
    noteSuppressed('guards:pre_tool_stat_media_bytes', imgErr);
  }
  if (!statFound) {
    mediaBytes = Math.max(0, Number(ctx.event.mediaBytes ?? ctx.tIn.mediaBytes ?? 0) || 0);
  }
  return mediaBytes;
}

/** @type {import('../../types.mjs').Rule} */
const det18MediaEviction = {
  id: 'DET-18',
  hook: 'PreToolUse',
  stage: 'telemetry_and_habits',
  tools: '*',
  domain: 'context',
  category: 'media_eviction',
  severity: 'medium',
  defaultAction: 'advisory',
  summary: 'Raster image and PDF multimodal token and eviction-cliff guard',

  evaluate(ctx) {
    const tel = ctx.state.telemetry;
    if (!tel || !tel.isMediaRead) return null;

    const maxCount = Math.max(
      2,
      Number(ctx.options.mediaEvictionMaxCount ?? ctx.guardsCfg.mediaEvictionMaxCount ?? 10)
    );
    const maxBytes = Math.max(
      1024 * 1024,
      Number(ctx.options.mediaEvictionMaxBytes ?? ctx.guardsCfg.mediaEvictionMaxBytes ?? 15 * 1024 * 1024)
    );
    tel.mediaDelta = 1;
    tel.mediaReadCount += 1;
    if (tel.isRasterImageRead) {
      tel.imageDelta = 1;
      tel.imageReadCount += 1;
    } else {
      tel.pdfDelta = 1;
      tel.pdfReadCount += 1;
    }

    const mediaBytes = statMediaBytes(ctx);
    tel.mediaBytesDelta = mediaBytes;
    tel.mediaReadTotalBytes += mediaBytes;
    const baseName = path.basename(ctx.rawPath);

    if (tel.mediaReadCount >= maxCount || tel.mediaReadTotalBytes >= maxBytes) {
      return {
        action: 'advisory',
        verdict: {
          detectorId: 'DET-18',
          triggered: true,
          decision: 'allow',
          subType: 'MEDIA_EVICTION_CLIFF',
          reason:
            `[Burnoff DET-18 Media Eviction Cliff] Cumulative media reads reached ${tel.mediaReadCount} file(s) ` +
            `(~${(tel.mediaReadTotalBytes / (1024 * 1024)).toFixed(1)} MB; ${tel.imageReadCount} image(s), ${tel.pdfReadCount} PDF(s)) ` +
            `on "${baseName}". Approaching host image/PDF count/size eviction caps rewrites conversation history and triggers a full cold prompt-cache rebuild. ` +
            'Extract text/specific pages or /compact before loading more media.'
        }
      };
    }

    if (tel.isRasterImageRead && (tel.imageReadCount >= 2 || mediaBytes > 1_048_576)) {
      return {
        action: 'advisory',
        verdict: {
          detectorId: 'DET-18',
          triggered: true,
          decision: 'allow',
          subType: 'VISION_READ_GUARD',
          reason:
            `[Burnoff DET-18 Vision/Screenshot Guard] Image read "${baseName}" ` +
            `(count=${tel.imageReadCount}, ~${Math.round(mediaBytes / 1024)} KB) adds sticky multimodal tokens to every subsequent turn. ` +
            'Paste DOM/computed CSS or error text instead of repeated high-res screenshots.'
        }
      };
    }

    if (
      tel.isPdfRead &&
      (tel.pdfReadCount >= 2 || mediaBytes > 1_048_576 || (!ctx.tIn.pages && mediaBytes > 512 * 1024))
    ) {
      return {
        action: 'advisory',
        verdict: {
          detectorId: 'DET-18',
          triggered: true,
          decision: 'allow',
          subType: 'PDF_READ_GUARD',
          reason:
            `[Burnoff DET-18 Vision/PDF Guard] PDF read "${baseName}" ` +
            `(pdfs=${tel.pdfReadCount}, totalMedia=${tel.mediaReadCount}, ~${Math.round(mediaBytes / 1024)} KB) adds sticky multimodal tokens to every subsequent turn and approaches the media eviction cliff. ` +
            'Pass narrow "pages" ranges or extract text instead of loading full PDFs.'
        }
      };
    }

    return null;
  }
};

/** @type {import('../../types.mjs').Rule} */
const det19ThreadRot = {
  id: 'DET-19',
  hook: 'PreToolUse',
  stage: 'telemetry_and_habits',
  tools: '*',
  domain: 'context',
  category: 'thread_rot',
  severity: 'low',
  defaultAction: 'advisory',
  summary: 'Post-git-commit cross-module thread-rot handoff coach',

  evaluate(ctx) {
    const tel = ctx.state.telemetry;
    const snap = ctx.priorSnap;
    if (
      !tel ||
      !tel.isMutationTool ||
      !ctx.rawPath ||
      tel.isRulesOrMcpTarget ||
      !snap?.lastGitCommitAtMs ||
      snap?.det19WarnedCommitTs === snap.lastGitCommitAtMs
    ) {
      return null;
    }

    const targetModDir = extractModuleDir(ctx.rawPath, ctx.baseCwd);
    const preCommitDirs = Array.isArray(snap.preCommitModuleDirs) ? snap.preCommitModuleDirs : [];
    const movedToNewModule = Boolean(targetModDir) && !preCommitDirs.includes(targetModDir);
    if (!movedToNewModule && ctx.promptTok < 80_000) return null;

    tel.det19WarnedCommitTs = snap.lastGitCommitAtMs;
    return {
      action: 'advisory',
      verdict: {
        detectorId: 'DET-19',
        triggered: true,
        decision: 'allow',
        subType: 'POST_COMMIT_NEW_MODULE',
        reason:
          `[Burnoff DET-19 Thread-Rot Coach] Editing "${targetModDir || path.basename(ctx.rawPath)}" after a recent git commit carries stale prior-task context. ` +
          'Consider running /handoff and /clear (or /compact), or /rewind to an earlier checkpoint (warm prefix), before a new module feature.'
      }
    };
  }
};

/** @type {import('../../types.mjs').Rule} */
const boMod01EffortCoach = {
  id: 'BO-MOD-01',
  hook: 'PreToolUse',
  stage: 'telemetry_and_habits',
  tools: '*',
  domain: 'model_effort',
  category: 'trivial_opus_edit',
  severity: 'low',
  defaultAction: 'advisory',
  summary: 'Repeated trivial edits on Opus at high/max reasoning effort',

  evaluate(ctx) {
    const tel = ctx.state.telemetry;
    if (!tel || !tel.isMutationTool || !ctx.rawPath || tel.isRulesOrMcpTarget) return null;

    if (tel.changedLines > 0 && tel.changedLines <= 5) {
      tel.trivialEditDelta = 1;
      tel.trivialEditStreak += 1;
    } else if (tel.changedLines > 5) {
      tel.trivialEditReset = true;
      tel.trivialEditStreak = 0;
    }

    const highOrDefaultEffort = !ctx.effortTier || /^(?:high|max|xhigh|default)$/i.test(ctx.effortTier);
    if (!/opus/i.test(ctx.modelId) || !highOrDefaultEffort || tel.trivialEditStreak < 3) {
      return null;
    }

    const effortCacheSafe = effortChangePreservesCache({ model: ctx.modelId, env: ctx.options.env });
    const effortGuidance = effortCacheSafe
      ? 'Consider `/effort low` for routine edits (cache stays warm on this model/connection).'
      : 'Changing effort mid-session invalidates the prompt cache on this model/connection; lower effort at your next fresh session or after /compact, or delegate routine edits to a lower-effort subagent.';

    return {
      action: 'advisory',
      verdict: {
        detectorId: 'BO-MOD-01',
        triggered: true,
        decision: 'allow',
        subType: 'TRIVIAL_EDIT_OPUS_MAX_EFFORT',
        reason:
          `[Burnoff BO-MOD-01 Model/Effort Coach] ${tel.trivialEditStreak} consecutive trivial edits (<=5 lines) on ${ctx.modelId} (effort=${ctx.effortTier || 'default'}). ` +
          effortGuidance
      }
    };
  }
};

/** @type {import('../../types.mjs').Rule} */
const det17BlindEdit = {
  id: 'DET-17',
  hook: 'PreToolUse',
  stage: 'telemetry_and_habits',
  tools: '*',
  domain: 'quality',
  category: 'blind_edit',
  severity: 'medium',
  defaultAction: 'ask',
  summary: 'Plan-first multi-file blind edit gate with zero prior reads/greps',

  evaluate(ctx) {
    const tel = ctx.state.telemetry;
    if (!tel || !tel.isMutationTool || !ctx.rawPath || tel.isRulesOrMcpTarget) return null;

    const isNewBlindFile = Boolean(tel.normRelTarget) && !tel.priorEditedFiles.includes(tel.normRelTarget);
    const blindEditAction = String(
      ctx.options.blindMultiFileEditAction ?? ctx.guardsCfg.blindMultiFileEditAction ?? 'ask'
    )
      .trim()
      .toLowerCase();

    if (tel.priorEditedFiles.length < 1 || !isNewBlindFile || Number(ctx.priorSnap?.discoveryCallsTotal || 0) !== 0) {
      return null;
    }

    if (ctx.priorSnap?.unplannedRefactorFlag === true && blindEditAction !== 'allow') {
      return {
        snoozeTarget: ctx.rawPath,
        verdict: {
          detectorId: 'DET-17',
          triggered: true,
          decision: blindEditAction === 'deny' ? 'deny' : 'ask',
          subType: 'BLIND_MULTI_FILE_EDIT',
          reason:
            `[Burnoff DET-17 Plan-First Gate] Editing a 2nd distinct file ("${tel.normRelTarget}") after a broad refactor prompt with 0 discovery Reads/Greps. ` +
            'Read affected symbols or draft a short plan before modifying multiple modules.'
        }
      };
    }

    if (tel.priorEditedFiles.length >= 2 && tel.changedLines > 5) {
      return {
        action: 'advisory',
        verdict: {
          detectorId: 'DET-17',
          triggered: true,
          decision: 'allow',
          subType: 'BLIND_MULTI_FILE_EDIT',
          reason:
            '[Burnoff DET-17 Plan-First Coach] Editing multiple distinct files with 0 prior discovery Reads/Greps. ' +
            'Inspect callers/tests first to avoid blind rework.'
        }
      };
    }

    return null;
  }
};

/** @type {import('../../types.mjs').Rule} */
const boMod02StaticPrefix = {
  id: 'BO-MOD-02',
  hook: 'PreToolUse',
  stage: 'telemetry_and_habits',
  tools: '*',
  domain: 'model_effort',
  category: 'static_prefix_mutation',
  severity: 'low',
  defaultAction: 'advisory',
  summary: 'Mid-session edits to rules, .mcp.json, subagent definitions, and silent TTL downgrades',

  evaluate(ctx) {
    const tel = ctx.state.telemetry;
    if (!tel) return null;

    if (tel.isMutationTool && tel.isRulesOrMcpTarget) {
      ctx.state.advisoryNotice = ctx.appendAdvisory(ctx.state.advisoryNotice, {
        detectorId: 'BO-MOD-02',
        triggered: true,
        decision: 'allow',
        subType: 'STATIC_PREFIX_FILE_MUTATION',
        reason:
          `[Burnoff BO-MOD-02 Static Prefix Advisory] Editing "${tel.normRelTarget}" mid-session ` +
          '(takes effect after /clear, /compact, or restart; the current session keeps the version loaded at start).'
      });
    }

    if (tel.isMutationTool && tel.isSubagentDefinitionTarget && tel.isAfterTurnOne) {
      const agentName = path.basename(ctx.rawPath, path.extname(ctx.rawPath));
      ctx.state.advisoryNotice = ctx.appendAdvisory(ctx.state.advisoryNotice, {
        detectorId: 'BO-MOD-02',
        triggered: true,
        decision: 'allow',
        subType: 'SUBAGENT_DEFINITION_EDIT',
        reason:
          `[Burnoff BO-MOD-02 Static Prefix Advisory] Editing agent ${agentName} mid-session changes its system prompt ` +
          'for the next delegation; that spawn starts cold. Batch agent-definition edits between tasks.'
      });
    }

    if (tel.prevTtlTier === '1h' && tel.observedTtlTier === '5m') {
      ctx.state.advisoryNotice = ctx.appendAdvisory(ctx.state.advisoryNotice, {
        detectorId: 'BO-TTL-03',
        triggered: true,
        decision: 'allow',
        subType: 'SILENT_TTL_DOWNGRADE',
        reason:
          '[Burnoff BO-TTL-03 Silent TTL Downgrade] Observed prompt-cache TTL dropped from 1h to 5m ' +
          '(e.g., usage-credit downgrade or compaction boundary). Idle gaps over 5m will now trigger a full cold prefix rebuild.'
      });
    }

    return null;
  }
};

function trackShellVerification(ctx, tel) {
  const { command, toolName, priorSnap } = ctx;
  const maskedExitFinding = evaluateMaskedExitGuard({ toolName, command });
  if (maskedExitFinding) {
    ctx.state.advisoryNotice = ctx.appendAdvisory(ctx.state.advisoryNotice, maskedExitFinding);
    tel.nextLastVerification = {
      ts: tel.telemetryNowMs,
      command: String(command).slice(0, 240),
      masked: true
    };
    tel.lastVerificationTouched = true;
    return;
  }
  if (isVerificationShellCommand(command)) {
    const prev =
      priorSnap?.lastVerification && typeof priorSnap.lastVerification === 'object' ? priorSnap.lastVerification : {};
    tel.nextLastVerification = {
      ...prev,
      ts: tel.telemetryNowMs,
      command: String(command).slice(0, 240),
      masked: false
    };
    tel.lastVerificationTouched = true;
  }
}

function trackShellRoundTrips(ctx, tel) {
  const { command, priorSnap, options, guardsCfg } = ctx;
  const cmdEval = evaluateRepeatedCommandFilter({
    command,
    priorState: priorSnap,
    threshold: options.cmdRefilterThreshold ?? guardsCfg.cmdRefilterThreshold
  });
  tel.cmdRerunTracker = cmdEval.nextTracker;
  tel.rerunTrackerTouched = true;
  if (cmdEval.finding) {
    ctx.state.advisoryNotice = ctx.appendAdvisory(ctx.state.advisoryNotice, cmdEval.finding);
  }

  const pollEval = evaluateSleepAndPoll({
    command,
    priorState: priorSnap,
    effectiveTtlMs: tel.effectiveTtlMs,
    threshold: options.sleepPollThreshold ?? guardsCfg.sleepPollThreshold
  });
  tel.sleepPollStreak = pollEval.nextSleepPollStreak;
  tel.lastSleepPollWarnCount = pollEval.nextLastSleepPollWarnCount;
  tel.pollTrackerTouched = true;
  for (const finding of pollEval.findings) {
    ctx.state.advisoryNotice = ctx.appendAdvisory(ctx.state.advisoryNotice, finding);
  }
}

/** @type {import('../../types.mjs').Rule} */
const boRoundTrip = {
  id: 'BO-EXIT-01',
  hook: 'PreToolUse',
  stage: 'telemetry_and_habits',
  tools: '*',
  domain: 'round_trip',
  category: 'shell_round_trip',
  severity: 'medium',
  defaultAction: 'advisory',
  summary: 'Masked exit status, repeated command filtering without edits, and sleep/poll loops',

  evaluate(ctx) {
    const tel = ctx.state.telemetry;
    if (!tel) return null;

    if (tel.isShellInvocation && ctx.command) {
      trackShellVerification(ctx, tel);
    }

    if (tel.isAnyWorkspaceEdit || (tel.isShellInvocation && ctx.command && isBashWorkspaceEditCommand(ctx.command))) {
      tel.cmdRerunTracker = null;
      tel.sleepPollStreak = 0;
      tel.lastSleepPollWarnCount = 0;
      tel.rerunTrackerTouched = true;
      tel.pollTrackerTouched = true;
    } else if (tel.isShellInvocation && ctx.command && !ctx.isSubagent) {
      trackShellRoundTrips(ctx, tel);
    }

    return null;
  }
};

/** @type {import('../../types.mjs').Rule} */
const boPfx01PrefixIntegrity = {
  id: 'BO-PFX-01',
  hook: 'PreToolUse',
  stage: 'telemetry_and_habits',
  tools: '*',
  domain: 'prefix_stability',
  category: 'prefix_integrity',
  severity: 'high',
  defaultAction: 'advisory',
  summary: 'Mid-session static prefix mutations, toggles, model flips, and TTL boundaries',

  evaluate(ctx) {
    const tel = ctx.state.telemetry;
    if (!tel) return null;

    const prefixEval = evaluatePrefixIntegrity({
      event: ctx.event,
      prior: ctx.priorSnap,
      policy: ctx.policy,
      cwd: ctx.baseCwd,
      homeDir: ctx.options.homeDir,
      effectiveTtlMs: tel.effectiveTtlMs,
      nowMs: tel.telemetryNowMs,
      explicitModel: ctx.isSubagent ? '' : ctx.explicitEventModel,
      explicitEffort: ctx.isSubagent ? '' : ctx.explicitEffort,
      isSubagent: ctx.isSubagent,
      env: ctx.options.env
    });

    for (const finding of prefixEval.findings) {
      ctx.state.advisoryNotice = ctx.appendAdvisory(ctx.state.advisoryNotice, {
        detectorId: finding.detectorId,
        triggered: true,
        decision: 'allow',
        subType: finding.subType,
        reason: finding.reason
      });
    }
    tel.prefixNextStatePatch = prefixEval.nextStatePatch;
    return null;
  }
};

/** @type {import('../../types.mjs').Rule} */
const boMcp11IdleMcp = {
  id: 'BO-MCP-11',
  hook: 'PreToolUse',
  stage: 'telemetry_and_habits',
  tools: '*',
  domain: 'mcp_tools',
  category: 'idle_mcp_schema_bloat',
  severity: 'medium',
  defaultAction: 'advisory',
  summary: 'Configured MCP servers with zero mcp__* tool calls over sustained turns',

  evaluate(ctx) {
    const tel = ctx.state.telemetry;
    if (!tel) return null;

    if (tel.isMcpTool) {
      tel.mcpDelta = 1;
      tel.mcpCallsTotal += 1;
      tel.resetNonMcp = true;
      tel.nonMcpTurnCount = 0;
      return null;
    }

    tel.nonMcpDelta = 1;
    tel.nonMcpTurnCount += 1;

    const shouldWarn =
      ctx.shouldPersistState &&
      tel.mcpCallsTotal === 0 &&
      tel.nonMcpTurnCount >= 5 &&
      (tel.lastMcpIdleWarnTurn === 0 || tel.nonMcpTurnCount - tel.lastMcpIdleWarnTurn >= 15);
    if (!shouldWarn) return null;

    const mcpStats = countConfiguredMcpServers(ctx.baseCwd, ctx.options.homeDir, getHomeDir);
    if (mcpStats.serverCount < 5 && mcpStats.estSchemaTokens < 15_000) return null;

    tel.lastMcpIdleWarnTurn = tel.nonMcpTurnCount;
    return {
      action: 'advisory',
      verdict: {
        detectorId: 'BO-MCP-11',
        triggered: true,
        decision: 'allow',
        subType: 'IDLE_MCP_SCHEMA_BLOAT',
        reason:
          `[Burnoff BO-MCP-11 Idle MCP Schema Bloat] ${mcpStats.serverCount} MCP servers (~${mcpStats.estSchemaTokens.toLocaleString('en-US')} est. tok/turn) ` +
          `loaded with 0 mcp__* invocations over ${tel.nonMcpTurnCount} turns. Disable unused MCP servers or enable defer_loading.`
      }
    };
  }
};

export const TELEMETRY_AND_HABITS_RULES = Object.freeze([
  det15Sightseeing,
  det18MediaEviction,
  det19ThreadRot,
  boMod01EffortCoach,
  det17BlindEdit,
  boMod02StaticPrefix,
  boRoundTrip,
  boPfx01PrefixIntegrity,
  boMcp11IdleMcp
]);
