/**
 * @file src/guards/session-hook.mjs
 * Session lifecycle handler for Claude Code `SessionStart` and `PreCompact` hooks.
 * Invalidates stale per-session read snapshots (`read_snapshots_<sid>.json`) across compaction,
 * resume, clear, and startup, and emits a 1-line last-session savings receipt on `SessionStart`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getHomeDir } from '../config/paths.mjs';
import { loadBurnoffPolicy } from '../config/policy.mjs';
import { resolveEffectiveMode } from '../config/mode.mjs';
import { resolveModelRateCard } from '../config/pricing.mjs';
import { getClientAdapter } from '../clients/detect.mjs';
import { RULES_THRESHOLDS, auditRulesFiles } from './rules-hygiene.mjs';
import { classifyLedgerBucket, LEDGER_BUCKETS, readLedgerEntries } from '../storage/ledger.mjs';
import { appendFireLogEntry, classifyOpClass, sanitizeFireTarget } from '../storage/fire-log.mjs';
import { renderCoachHookOutput, resolveCoachTipDecision } from './coach-delivery.mjs';
import { formatCoachTipMessage } from './coach-tips.mjs';
import { readBreakerStateSnapshot, releaseScopeLock, updateBreakerStateAtomicSync } from './loop-breaker.mjs';
import { findRepeatedFullRead, getReadSnapFilePath } from './read-clamp.mjs';
import { patchWorkspaceControlStateAtomicSync, readWorkspaceControlState } from './snooze.mjs';
import { readTrackedSpendSnapshot } from './spend-tracker.mjs';
import { isModelSwitchEvent, runModelSwitchHook } from './model-switch-hook.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';

function normalizeCwdKey(cwdPath = '') {
  const raw = String(cwdPath || '').trim();
  if (!raw) return '';
  return path.resolve(raw).replace(/\\/g, '/').toLowerCase();
}

function formatTokenCount(tokens) {
  const n = Math.max(0, Math.round(Number(tokens) || 0));
  if (n >= 1000) {
    return `~${(n / 1000).toFixed(1)}k tokens`;
  }
  return `~${n} tokens`;
}

/**
 * Deletes the cached read-interval snapshot file for `sessionId` so post-compaction,
 * resumed, or cleared sessions start with a fresh view of loaded file intervals.
 */
export function invalidateReadSnapshots(cwd, sessionId = 'default', options = {}) {
  if (!cwd) return { removed: false, path: null };
  const sid = String(sessionId || 'default').trim() || 'default';
  const snapPath = getReadSnapFilePath(cwd, sid, options);
  if (!snapPath) return { removed: false, path: null };

  try {
    if (fs.existsSync(snapPath)) {
      fs.unlinkSync(snapPath);
      return { removed: true, path: snapPath };
    }
    return { removed: false, path: snapPath };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      // ignore: snapshot file already absent
      return { removed: false, path: snapPath };
    }
    void err; // ignore: fail-open snapshot invalidation
    return { removed: false, path: snapPath };
  }
}

/**
 * Summarizes the most recent prior session's Burnoff guard activity from the ledger into a single
 * concise status line for the `SessionStart` `systemMessage`, or `null` when nothing occurred.
 */
export function buildLastSessionReceipt(cwd, currentSessionId = '', options = {}) {
  const homeDir = options.homeDir || getHomeDir();
  const allEntries = readLedgerEntries({
    ...options,
    homeDir
  });
  if (!Array.isArray(allEntries) || allEntries.length === 0) {
    return null;
  }

  const curSid = String(currentSessionId || '').trim();
  const normCwd = cwd ? normalizeCwdKey(cwd) : '';
  const sessions = new Map();

  for (const entry of allEntries) {
    if (!entry || typeof entry !== 'object') continue;
    const sid = String(entry.sessionId || '').trim();
    if (!sid || (curSid && sid === curSid)) continue;
    if (normCwd && entry.cwd && normalizeCwdKey(entry.cwd) !== normCwd) continue;

    let agg = sessions.get(sid);
    if (!agg) {
      agg = {
        sessionId: sid,
        latestTs: 0,
        readsBounded: 0,
        loopsStopped: 0,
        guardsBlocked: 0,
        tokensNotLoaded: 0
      };
      sessions.set(sid, agg);
    }
    const ts = Number(entry.timestamp || 0);
    if (Number.isFinite(ts) && ts > agg.latestTs) {
      agg.latestTs = ts;
    }

    const cat = String(entry.category || '')
      .trim()
      .toUpperCase();
    const detectorId = String(entry.detectorId || '')
      .trim()
      .toUpperCase();
    if (cat === 'BOUNDED_READ_ENFORCED' || cat === 'READ_CLAMPED') {
      agg.readsBounded += 1;
    } else if (
      cat === 'LOOP_TURN_PREVENTED' ||
      cat === 'DET_04_LOOP_BREAKER' ||
      (cat === 'RING0_VIOLATION_BLOCKED' && detectorId === 'DET-04')
    ) {
      agg.loopsStopped += 1;
    } else if (cat === 'RING0_VIOLATION_BLOCKED' || cat === 'SUBAGENT_FANOUT_BLOCKED' || cat === 'SCOPE_QUOTA_BRAKE') {
      agg.guardsBlocked += 1;
    }

    if (classifyLedgerBucket(entry) === LEDGER_BUCKETS.AVOIDED_WRITE) {
      agg.tokensNotLoaded += Math.max(0, Math.round(Number(entry.savedTokens || 0)));
    }
  }

  const candidates = [...sessions.values()]
    .filter((s) => s.readsBounded > 0 || s.loopsStopped > 0 || s.guardsBlocked > 0 || s.tokensNotLoaded > 0)
    .sort((a, b) => b.latestTs - a.latestTs);

  if (candidates.length === 0) {
    return null;
  }

  const latest = candidates[0];
  const parts = [];
  if (latest.readsBounded > 0) {
    parts.push(`${latest.readsBounded} read${latest.readsBounded === 1 ? '' : 's'} bounded`);
  }
  if (latest.loopsStopped > 0) {
    parts.push(`${latest.loopsStopped} loop${latest.loopsStopped === 1 ? '' : 's'} stopped`);
  }
  if (latest.guardsBlocked > 0) {
    parts.push(`${latest.guardsBlocked} guard${latest.guardsBlocked === 1 ? '' : 's'} blocked`);
  }

  const tokPart = latest.tokensNotLoaded > 0 ? `${formatTokenCount(latest.tokensNotLoaded)} kept out of context` : '';

  if (parts.length > 0 && tokPart) {
    return `Burnoff: Last session — ${parts.join(', ')} (${tokPart})`;
  }
  if (parts.length > 0) {
    return `Burnoff: Last session — ${parts.join(', ')}`;
  }
  if (tokPart) {
    return `Burnoff: Last session — ${tokPart}`;
  }
  return null;
}

function firstNonEmptyString(values, fallback = '') {
  for (const val of values) {
    if (val === undefined || val === null) continue;
    const str = String(val).trim();
    if (str) return str;
  }
  return fallback;
}

function logPermissionDeniedFireEvent(event, sessionId, cwd, options) {
  try {
    const toolName = String(event.tool_name || event.toolName || '');
    const tIn = event.tool_input || event.toolInput || {};
    const command = firstNonEmptyString([tIn.command, tIn.CommandLine, tIn.cmd, event.command]);
    const filePath = firstNonEmptyString([
      tIn.file_path,
      tIn.filePath,
      tIn.notebook_path,
      tIn.path,
      tIn.Path,
      tIn.TargetFile,
      event.filePath,
      event.file_path
    ]);
    const agentId = firstNonEmptyString([event.agent_id, event.agentId, event.subagent_id, event.subagentId]);
    appendFireLogEntry(
      {
        ts: options.nowMs ?? Date.now(),
        sessionId,
        ...(agentId ? { agentId } : {}),
        ruleId: 'permission',
        action: 'block',
        tool: toolName,
        target: sanitizeFireTarget({ toolInput: tIn, command, filePath, cwd }),
        opClass: classifyOpClass({ ruleId: 'permission', tool: toolName, command, filePath })
      },
      { ...options, cwd }
    );
  } catch (err) {
    noteSuppressed('guards:session_permission_denied_fire_log', err);
  }
}

function selectDailyBudgetTip(policy, controlState, sessionId, cwd, options, nowMs) {
  const budget = policy?.budget || {};
  const maxDaily = Number(budget.maxDailyTokens ?? budget.perUserDailyTokens ?? 0);
  if (!(maxDaily > 0)) return null;
  const snap = readTrackedSpendSnapshot({
    sessionId,
    cwd,
    homeDir: options.homeDir,
    nowMs,
    stateDir: options.stateDir,
    dailySpendPath: options.dailySpendPath
  });
  const ratio = snap.dailyTokens / maxDaily;
  const shownMap = controlState?.doc?.coachBudgetShown;
  const shownToday = Array.isArray(shownMap?.[snap.dateKey]) ? shownMap[snap.dateKey] : [];
  const milestones = [
    { threshold: 1.0, tipId: 'budget-full' },
    { threshold: 0.8, tipId: 'budget-80' },
    { threshold: 0.5, tipId: 'budget-half' }
  ];
  for (const { threshold, tipId } of milestones) {
    if (ratio >= threshold && !shownToday.includes(tipId)) {
      return { tipId, dateKey: snap.dateKey, values: {} };
    }
  }
  return null;
}

/**
 * Resolves the context window used for the Stop long-session tip. Claude Code >= 2.1.345 reports the real
 * window as `context_window.context_window_size` (and `model`) on Stop payloads; older clients omit both, so
 * this falls back to the catalog ceiling of the last recorded model.
 */
function resolveStopContextCeiling(event, priorSnap) {
  const reported = Number(event?.context_window?.context_window_size);
  if (Number.isFinite(reported) && reported > 0) return reported;
  const eventModel = typeof event?.model === 'string' ? event.model : event?.model?.id;
  const model = priorSnap?.lastModel || (typeof eventModel === 'string' ? eventModel : '') || '';
  return Number(resolveModelRateCard({ model })?.contextCeiling || 200_000);
}

function selectHabitStopTip({ event, priorSnap, sessionId, cwd, options }) {
  const promptTok = Math.max(0, Number(priorSnap?.lastPromptTokens || 0));
  const ceiling = resolveStopContextCeiling(event, priorSnap);
  const steps =
    Math.max(0, Number(priorSnap?.nonMcpTurnCount || 0)) + Math.max(0, Number(priorSnap?.mcpCallsTotal || 0));
  if ((ceiling > 0 && promptTok >= Math.round(ceiling / 2)) || steps >= 100) {
    return {
      tipId: 'long-session',
      values: { N: promptTok > 0 ? promptTok : Math.round(ceiling / 2) },
      ...(promptTok > 0 ? { estTokens: promptTok } : {}),
      ruleId: 'LONG_SESSION',
      opClass: 'long-session',
      target: ''
    };
  }
  const reread = findRepeatedFullRead(cwd, sessionId, options);
  if (reread && reread.count >= 3) {
    return {
      tipId: 'reread',
      values: { file: reread.filePath, k: reread.count },
      tipCount: reread.count,
      ruleId: 'REREAD',
      opClass: 'reread',
      target: reread.filePath
    };
  }
  return null;
}

function recordStopCoachFireAndBudget(candidate, decision, sessionId, nowMs, client, cwdOptions) {
  appendFireLogEntry(
    {
      ts: nowMs,
      sessionId,
      ruleId: candidate.ruleId || 'BUDGET_TIP',
      action: 'advisory',
      tipId: candidate.tipId,
      shown: decision.shown,
      ...(candidate.estTokens ? { estTokens: candidate.estTokens } : {}),
      ...(candidate.tipCount ? { tipCount: candidate.tipCount } : {}),
      tool: 'Stop',
      target: candidate.target ?? candidate.dateKey ?? '',
      opClass: candidate.opClass || 'budget'
    },
    cwdOptions
  );
  if (candidate.dateKey && (decision.shown || client === 'antigravity')) {
    try {
      patchWorkspaceControlStateAtomicSync((doc) => {
        const prev = doc.coachBudgetShown && typeof doc.coachBudgetShown === 'object' ? doc.coachBudgetShown : {};
        const list = Array.isArray(prev[candidate.dateKey]) ? prev[candidate.dateKey] : [];
        const nextList = list.includes(candidate.tipId) ? list : [...list, candidate.tipId];
        return { coachBudgetShown: { [candidate.dateKey]: nextList } };
      }, cwdOptions);
    } catch (err) {
      noteSuppressed('guards:coach_budget_shown_write', err);
    }
  }
}

function evaluateStopCoachTips(event, sessionId, cwd, options, baseRes) {
  const rawTimestamp = options.nowMs ?? event.timestamp;
  const nowMs = Number.isFinite(Number(rawTimestamp)) ? Number(rawTimestamp) : Date.now();
  const client = options.client || getClientAdapter(event)?.CLIENT_ID || 'claude-code';
  const cwdOptions = { ...options, cwd, client };
  const policy = options.policy || loadBurnoffPolicy(cwd);
  const controlState = readWorkspaceControlState({ nowMs }, cwdOptions);
  const effectiveMode =
    options.effectiveMode || resolveEffectiveMode({ policy, snoozeDoc: controlState.doc, env: options.env }).mode;
  if (effectiveMode !== 'coach') return baseRes;

  const shouldPersistState = options.persistState !== false;
  const priorSnap = options.priorSnap || (shouldPersistState ? readBreakerStateSnapshot(sessionId, cwdOptions) : null);
  const candidate =
    selectDailyBudgetTip(policy, controlState, sessionId, cwd, options, nowMs) ||
    selectHabitStopTip({ event, priorSnap, sessionId, cwd, options });
  if (!candidate) return baseRes;

  const decision = resolveCoachTipDecision({
    tipId: candidate.tipId,
    values: candidate.values,
    client,
    sessionId,
    cwd,
    priorSnap,
    shouldPersistState,
    nowMs,
    cwdOptions
  });
  if (shouldPersistState) {
    recordStopCoachFireAndBudget(candidate, decision, sessionId, nowMs, client, cwdOptions);
  }
  const rendered = renderCoachHookOutput({ client, message: decision.message, shown: decision.shown });
  return {
    ...baseRes,
    ...rendered,
    ...(decision.tipId ? { tipId: decision.tipId, shown: decision.shown } : {})
  };
}

function handleScopeLockReleaseEvent(event, hookEventName, sessionId, cwd, options) {
  const isPermissionDenied = /^PermissionDenied$/i.test(hookEventName);
  const ownerId = firstNonEmptyString(
    [event.agent_id, event.agentId, event.subagent_id, event.subagentId, event.ownerId, sessionId],
    sessionId
  );
  const tIn = event.tool_input || event.toolInput || {};
  const targetScope = isPermissionDenied
    ? firstNonEmptyString([tIn.file_path, tIn.filePath, tIn.path, event.filePath, event.file_path])
    : '';
  let released = false;
  try {
    const releaseRes = releaseScopeLock(ownerId, {
      ...options,
      cwd,
      ...(targetScope ? { scope: targetScope } : {})
    });
    released = Boolean(releaseRes?.released);
  } catch (err) {
    noteSuppressed('guards:session_release_scope_lock', err);
  }
  if (isPermissionDenied) {
    logPermissionDeniedFireEvent(event, sessionId, cwd, options);
  }
  const baseRes = {
    exitCode: 0,
    stdout: '',
    stderr: '',
    releasedScopeLock: released,
    ownerId
  };
  if (/^Stop$/i.test(hookEventName)) {
    return evaluateStopCoachTips(event, sessionId, cwd, options, baseRes);
  }
  return baseRes;
}

function handlePreCompactEvent(event, sessionId, cwd, policy, invalidated, nowMs, options) {
  let snap = null;
  try {
    snap = readBreakerStateSnapshot(sessionId, { ...options, cwd });
  } catch (err) {
    noteSuppressed('guards:session_compact_read_breaker', err);
  }
  return {
    exitCode: 0,
    stdout: '',
    stderr: '',
    invalidated,
    batonWritten: false,
    batonPath: null,
    promptTokens: Number(snap?.lastPromptTokens || 0)
  };
}

function patchBreakerStateSafely(sessionId, patch, cwd, nowMs, options, errTag) {
  try {
    updateBreakerStateAtomicSync(
      sessionId,
      (cur) => ({
        schemaVersion: '1.0.0',
        ...(cur && typeof cur === 'object' ? cur : {}),
        sessionId,
        ...patch,
        updatedAt: nowMs
      }),
      { ...options, cwd }
    );
  } catch (err) {
    noteSuppressed(errTag, err);
  }
}

function syncSessionStartBreakerFlags(source, sessionId, cwd, nowMs, options) {
  const shouldPersist =
    options.persistState !== false && Boolean(cwd || options.breakerStatePath || options.persistState);
  if (!shouldPersist) return;

  // /compact and /clear rebuild the cache anyway, so the sticky fast-mode header state resets with them.
  if (source === 'compact' || source === 'clear') {
    try {
      const snapForFast = readBreakerStateSnapshot(sessionId, { ...options, cwd });
      if (snapForFast?.fastHeaderSent === true || snapForFast?.lastFastMode === 'fast') {
        // Unknown until the next turn reports its speed: a post-compaction fast turn is a compaction
        // rebuild, not a fast-mode activation.
        patchBreakerStateSafely(
          sessionId,
          { fastHeaderSent: false, lastFastMode: '' },
          cwd,
          nowMs,
          options,
          'guards:session_reset_fast_mode'
        );
      }
    } catch (err) {
      noteSuppressed('guards:session_reset_fast_mode', err);
    }
  }

  if (source === 'resume') {
    patchBreakerStateSafely(
      sessionId,
      { pendingResumeCheck: true, lastResumedAtMs: nowMs },
      cwd,
      nowMs,
      options,
      'guards:session_write_resume_flag'
    );
    return;
  }

  if (source === 'startup' || source === 'clear') {
    try {
      const existingSnap = readBreakerStateSnapshot(sessionId, { ...options, cwd });
      if (existingSnap?.pendingResumeCheck === true) {
        patchBreakerStateSafely(
          sessionId,
          { pendingResumeCheck: false },
          cwd,
          nowMs,
          options,
          'guards:session_clear_resume_flag'
        );
      }
    } catch (err) {
      noteSuppressed('guards:session_clear_resume_flag', err);
    }
  }
}

function formatPlainCoachRulesNotice(rulesAudit) {
  const findings = [];
  const totalTokens = Math.round(Number(rulesAudit?.totalTokensEst || 0));
  if (totalTokens >= RULES_THRESHOLDS.cautionTokenWarning) {
    findings.push(
      `Your rules file is about ${totalTokens.toLocaleString('en-US')} tokens and is sent on every step. Shorter rules save tokens all session.`
    );
  }
  const contradictions = Array.isArray(rulesAudit?.contradictions) ? rulesAudit.contradictions.length : 0;
  if (contradictions > 0) {
    findings.push(
      `Your rules file has ${contradictions} conflicting rule${contradictions === 1 ? '' : 's'}. Removing duplicates helps the agent follow them.`
    );
  }
  const totalRules = Math.round(Number(rulesAudit?.totalRuleCount || 0));
  if (findings.length < 2 && totalRules >= RULES_THRESHOLDS.cautionRuleCount) {
    findings.push(`Your rules file has ${totalRules} rules. Moving rarely used ones to skills saves tokens.`);
  }
  return findings.length > 0 ? findings.slice(0, 2).join(' ') : null;
}

function auditSessionStartRulesNotice(cwd, options, effectiveMode = 'coach') {
  if (options.auditRules === false) return null;
  try {
    const ruleCandidates = [
      path.join(cwd, 'CLAUDE.md'),
      path.join(cwd, '.claude', 'CLAUDE.md'),
      path.join(cwd, 'AGENTS.md'),
      path.join(cwd, '.cursorrules')
    ].filter((p) => fs.existsSync(p));
    if (ruleCandidates.length === 0) return null;
    const rulesAudit = auditRulesFiles(ruleCandidates);
    if (
      (rulesAudit.status === 'warn' || rulesAudit.status === 'caution') &&
      Array.isArray(rulesAudit.advisories) &&
      rulesAudit.advisories.length > 0
    ) {
      if (effectiveMode === 'coach') {
        return formatPlainCoachRulesNotice(rulesAudit);
      }
      return `Burnoff Startup Notice (BO-CFG-12): ${rulesAudit.advisories.slice(0, 2).join(' | ')}`;
    }
  } catch (auditErr) {
    noteSuppressed('guards:session_rules_audit', auditErr);
  }
  return null;
}

function maybeResolveCoachWelcomeTip({ effectiveMode, client, controlState, cwd, options }) {
  if (effectiveMode !== 'coach' || client === 'antigravity') return null;
  if (controlState?.doc?.coachWelcomeShown === true) return null;
  const msg = formatCoachTipMessage('welcome');
  if (options.persistState !== false && options.readOnly !== true && cwd) {
    try {
      patchWorkspaceControlStateAtomicSync({ coachWelcomeShown: true }, { ...options, cwd, client });
    } catch (err) {
      noteSuppressed('guards:coach_welcome_shown_write', err);
    }
  }
  return msg;
}

function buildPolicyParseWarning(policy) {
  if (!policy?.exists || !policy?.parseError) return null;
  const label = policy.sourcePath ? path.basename(policy.sourcePath) : '.burnoff.yaml';
  const detail = policy.parseErrorMessage || 'invalid YAML';
  return `[Burnoff Policy Warning] ${label} failed to parse (${detail}); built-in default policy is in effect.`;
}

function formatSessionStartResponse(combinedMessage, policyWarning, batonContext, invalidated, source) {
  const resumeExtra = source === 'resume' ? { resumed: true } : {};
  if (!combinedMessage) {
    return { exitCode: 0, stdout: '', stderr: '', invalidated, ...resumeExtra };
  }
  const stdoutPayload = { systemMessage: combinedMessage };
  if (batonContext) {
    stdoutPayload.hookSpecificOutput = {
      hookEventName: 'SessionStart',
      additionalContext: batonContext
    };
  }
  return {
    exitCode: 0,
    stdout: JSON.stringify(stdoutPayload),
    stderr: policyWarning ? `${policyWarning}\n` : '',
    systemMessage: combinedMessage,
    ...(batonContext ? { batonContext, hookSpecificOutput: stdoutPayload.hookSpecificOutput } : {}),
    invalidated,
    ...resumeExtra
  };
}

/**
 * Evaluates a `SessionStart` or `PreCompact` lifecycle hook payload.
 */
export function runSessionLifecycleHook(event = {}, options = {}) {
  const hookEventName = firstNonEmptyString([event.hook_event_name, event.hookEventName, options.hookEventName]);
  // Model-switch hooks share this entrypoint but must NOT invalidate read snapshots.
  if (isModelSwitchEvent(event, options)) {
    return runModelSwitchHook(event, options);
  }
  const source = firstNonEmptyString([event.source, options.source]).toLowerCase();
  const sessionId = firstNonEmptyString([event.session_id, event.sessionId, options.sessionId], 'default');
  const cwd = path.resolve(firstNonEmptyString([event.cwd, options.cwd], process.cwd()));

  // Release DET-20 scope locks on PermissionDenied, Stop, or SubagentStop so declined/aborted turns never deadlock other agents.
  if (/^(?:PermissionDenied|Stop|SubagentStop)$/i.test(hookEventName)) {
    return handleScopeLockReleaseEvent(event, hookEventName, sessionId, cwd, options);
  }

  const invalidated = invalidateReadSnapshots(cwd, sessionId, options);
  const rawTimestamp = options.nowMs ?? event.timestamp;
  const nowMs = Number.isFinite(Number(rawTimestamp)) ? Number(rawTimestamp) : Date.now();
  const isExplicitSessionStart = /^SessionStart$/i.test(hookEventName);
  const hasCompactTiming = event.cacheCold !== undefined || event.idle_ms !== undefined || event.idleMs !== undefined;
  const isCompactEvent =
    /^PreCompact$/i.test(hookEventName) || (!isExplicitSessionStart && source === 'compact' && hasCompactTiming);

  const policy = options.policy || loadBurnoffPolicy(cwd);
  if (isCompactEvent) {
    return handlePreCompactEvent(event, sessionId, cwd, policy, invalidated, nowMs, options);
  }

  syncSessionStartBreakerFlags(source, sessionId, cwd, nowMs, options);
  const client = options.client || getClientAdapter(event)?.CLIENT_ID || 'claude-code';
  const controlState = readWorkspaceControlState({ nowMs }, { ...options, cwd, client });
  const effectiveMode =
    options.effectiveMode || resolveEffectiveMode({ policy, snoozeDoc: controlState.doc, env: options.env }).mode;
  const receipt = buildLastSessionReceipt(cwd, sessionId, options);
  const welcomeTip = maybeResolveCoachWelcomeTip({ effectiveMode, client, controlState, cwd, options });
  const rulesNotice = auditSessionStartRulesNotice(cwd, options, effectiveMode);
  const batonContext = null;
  const policyWarning = buildPolicyParseWarning(policy);
  const combinedMessage = [policyWarning, welcomeTip, receipt, rulesNotice].filter(Boolean).join('\n');
  return formatSessionStartResponse(combinedMessage, policyWarning, batonContext, invalidated, source);
}

export default {
  invalidateReadSnapshots,
  buildLastSessionReceipt,
  runSessionLifecycleHook
};
