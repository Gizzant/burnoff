/**
 * @file src/guards/prefix-guard.mjs
 * Shared runtime prompt-prefix integrity guard (`BO-MOD-02` & `BO-PFX-01`)
 * invoked by `UserPromptSubmit` and `PreToolUse` hooks.
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveModelRateCard } from '../config/pricing.mjs';
import { effortChangePreservesCache, resolveEffortLevel } from '../config/effort.mjs';

export function isOpenAiModel(modelId = '') {
  return /^(?:openai\/)?(?:gpt-|o[134](?:-|$)|codex)/i.test(String(modelId || '').trim());
}

function hashText(str = '') {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function readMcpSection(filePath, cwd) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const keys = new Set();
    if (parsed?.mcpServers && typeof parsed.mcpServers === 'object') {
      for (const k of Object.keys(parsed.mcpServers)) {
        if (k) keys.add(k);
      }
    }
    if (cwd && parsed?.projects?.[cwd]?.mcpServers && typeof parsed.projects[cwd].mcpServers === 'object') {
      for (const k of Object.keys(parsed.projects[cwd].mcpServers)) {
        if (k) keys.add(k);
      }
    }
    return {
      len: raw.length,
      hash: hashText(raw),
      keys: [...keys].sort()
    };
  } catch (err) {
    void err; // ignore: unreadable or malformed optional MCP config
    return null;
  }
}

/**
 * Computes a deterministic fingerprint of `.mcp.json` (cwd) and `~/.claude.json` (homeDir)
 * so mid-session MCP server edits/reloads can be detected across turns.
 */
export function computeMcpConfigFingerprint(cwd = '', homeDir = '') {
  const parts = [];
  if (cwd) {
    const cwdSection = readMcpSection(path.join(cwd, '.mcp.json'), cwd);
    if (cwdSection) {
      parts.push(`cwd:${cwdSection.len}:${cwdSection.hash}:${cwdSection.keys.join(',')}`);
    }
  }
  if (homeDir) {
    const homeSection = readMcpSection(path.join(homeDir, '.claude.json'), cwd);
    if (homeSection && homeSection.keys.length > 0) {
      parts.push(`home:${homeSection.len}:${homeSection.hash}:${homeSection.keys.join(',')}`);
    }
  }
  return parts.join('|');
}

/**
 * Extracts normalized cache-read, cache-creation, uncached, prompt-token, and message-count
 * metrics from Anthropic, Gemini, or synthetic hook usage payloads.
 */
export function extractUsageMetrics(event = {}) {
  const u =
    (event.usage && typeof event.usage === 'object' ? event.usage : null) ||
    (event.context_window?.current_usage && typeof event.context_window.current_usage === 'object'
      ? event.context_window.current_usage
      : null) ||
    event ||
    {};

  const cacheRead = Math.max(
    0,
    Number(
      u.cache_read_input_tokens ??
        u.cachedTokens ??
        u.cacheReadTokens ??
        u.cached_tokens ??
        0
    ) || 0
  );

  const explicitCreation =
    u.cache_creation_input_tokens ?? u.cacheCreationTokens ?? u.cache_creation_tokens;
  const splitCreation =
    Number(u.cacheWrite5mTokens ?? u.cache_write_5m_tokens ?? 0) +
    Number(u.cacheWrite1hTokens ?? u.cache_write_1h_tokens ?? 0);
  const cacheCreation = Math.max(
    0,
    explicitCreation !== undefined && explicitCreation !== null
      ? Number(explicitCreation) || 0
      : splitCreation || 0
  );

  const uncached = Math.max(
    0,
    Number(u.input_tokens ?? u.uncachedTokens ?? u.uncached_tokens ?? 0) || 0
  );

  const rawPrompt =
    u.promptTokens ??
    u.prompt_tokens ??
    event.promptTokens ??
    event.context_window?.total_input_tokens;
  const promptTokens =
    rawPrompt !== undefined && rawPrompt !== null && Number.isFinite(Number(rawPrompt))
      ? Math.max(0, Number(rawPrompt))
      : cacheRead + cacheCreation + uncached;

  let messageCount = null;
  if (Array.isArray(event.messages)) {
    messageCount = event.messages.length;
  } else {
    const rawMsgCount = event.messageCount ?? event.message_count;
    if (rawMsgCount !== undefined && rawMsgCount !== null && Number.isFinite(Number(rawMsgCount))) {
      messageCount = Math.max(0, Math.floor(Number(rawMsgCount)));
    }
  }

  const thinkingTokens = Math.max(
    0,
    Number(
      u.thinking_tokens ??
        u.thinkingTokens ??
        u.output_tokens_details?.thinking_tokens ??
        u.output_tokens_details?.reasoning_tokens ??
        u.completion_tokens_details?.reasoning_tokens ??
        u.reasoning_tokens ??
        u.reasoningTokens ??
        0
    ) || 0
  );
  const thinkingTokensEstimated = Boolean(
    u.thinkingTokensEstimated ?? event.thinkingTokensEstimated ?? false
  );
  const outputTokens = Math.max(
    0,
    Number(u.output_tokens ?? u.outputTokens ?? u.completion_tokens ?? 0) || 0
  );

  return {
    cacheRead,
    cacheCreation,
    uncached,
    promptTokens,
    thinkingTokens,
    thinkingTokensEstimated,
    outputTokens,
    messageCount
  };
}

function resolveModel(event = {}, explicitModel = '') {
  if (explicitModel) return String(explicitModel).trim();
  if (typeof event.model === 'string') return event.model.trim();
  if (event.model && typeof event.model === 'object') {
    return String(event.model.id || event.model.name || '').trim();
  }
  return '';
}

function resolveEffort(event = {}, explicitEffort = '', env = undefined) {
  return resolveEffortLevel(event, { explicitEffort, env });
}

/**
 * Evaluates whether prompt tokens are approaching or crossing the active model's
 * global long-context pricing cliff (`BO-CLF-01`, default 90% warn ratio).
 */
export function evaluatePreCliffAlarm({
  model = '',
  promptTokens = 0,
  policy = null,
  prior = null
} = {}) {
  const prevStage = prior?.lastCliffStage || null;
  if (!model || policy?.guards?.preCliffEnabled === false || !(promptTokens > 0)) {
    return { finding: null, nextCliffStage: prevStage };
  }
  const card = resolveModelRateCard({ model, promptTokens });
  const cliff = Number(card?.cliffThresholdTokens || 0);
  if (!cliff || !Number.isFinite(cliff)) {
    return { finding: null, nextCliffStage: prevStage };
  }

  const rawRatio = Number(policy?.guards?.preCliffWarnRatio ?? 0.90);
  const warnRatio = Number.isFinite(rawRatio) && rawRatio > 0 && rawRatio < 1 ? rawRatio : 0.90;
  const warnAt = Math.floor(cliff * warnRatio);

  if (promptTokens > cliff) {
    if (prevStage !== 'crossed') {
      return {
        nextCliffStage: 'crossed',
        finding: {
          detectorId: 'BO-CLF-01',
          subType: 'CLIFF_CROSSED',
          reason:
            `[Burnoff BO-CLF-01 Long-Context Cliff Crossed] Context (${promptTokens.toLocaleString('en-US')} tok) crossed ` +
            `${card.modelId}'s ${cliff.toLocaleString('en-US')}-token pricing cliff, doubling rates across the full request. ` +
            'Run /compact or /handoff + /clear before continuing.'
        }
      };
    }
    return { finding: null, nextCliffStage: 'crossed' };
  }

  if (promptTokens >= warnAt) {
    if (prevStage !== 'warn' && prevStage !== 'crossed') {
      const headroom = Math.max(0, cliff - promptTokens);
      return {
        nextCliffStage: 'warn',
        finding: {
          detectorId: 'BO-CLF-01',
          subType: 'PRE_CLIFF_WARNING',
          reason:
            `[Burnoff BO-CLF-01 Pre-Cliff Alarm] Context at ${promptTokens.toLocaleString('en-US')} tok ` +
            `(${headroom.toLocaleString('en-US')} tok below ${card.modelId}'s ${cliff.toLocaleString('en-US')}-token 2x pricing cliff). ` +
            'Consider /compact or /handoff + /clear soon to avoid global rate escalation.'
        }
      };
    }
    return { finding: null, nextCliffStage: prevStage };
  }

  if (promptTokens < Math.floor(warnAt * 0.8)) {
    return { finding: null, nextCliffStage: null };
  }
  return { finding: null, nextCliffStage: prevStage };
}

/**
 * Evaluates mid-session prompt-prefix integrity across MCP/toolset mutations,
 * model/effort switches (including A->B->A router ping-pong), history slicing/truncation,
 * long-context pricing cliffs (`BO-CLF-01`), OpenAI TPM velocity (`BO-TPM-01`), and thinking spend (`BO-THK-01`).
 */
export function evaluatePrefixIntegrity({
  event = {},
  prior = null,
  policy = null,
  cwd = '',
  homeDir = '',
  effectiveTtlMs = 300_000,
  nowMs = Date.now(),
  explicitModel = '',
  explicitEffort = '',
  env = undefined
} = {}) {
  const mcpFingerprint = computeMcpConfigFingerprint(cwd, homeDir);
  const toolsetHash = String(event.toolsetHash || event.toolset_hash || '').trim();
  const incomingModel = resolveModel(event, explicitModel);
  const incomingEffort = resolveEffort(event, explicitEffort, env);
  const effectiveModel = incomingModel || String(prior?.lastModel || '');
  const effectiveEffort = incomingEffort || String(prior?.lastEffort || '');
  const incomingStreamKey =
    incomingModel || incomingEffort ? `${effectiveModel}|${effectiveEffort}` : '';

  const hasPriorTurn = Boolean(
    prior &&
      (Number(prior.promptCount || 0) >= 1 ||
        Number(prior.lastTurnAtMs || 0) > 0 ||
        prior.lastModel ||
        prior.lastMcpFingerprint ||
        Number(prior.lastPromptTokens || 0) > 0)
  );

  const explicitIdleMs = Number(event.idle_ms ?? event.idleMs);
  const elapsedMs = Number.isFinite(explicitIdleMs)
    ? Math.max(0, explicitIdleMs)
    : prior?.lastTurnAtMs
      ? Math.max(0, nowMs - Number(prior.lastTurnAtMs))
      : 0;
  const isIdleExpired = elapsedMs > effectiveTtlMs;

  const findings = [];
  let toolsetChanged = false;
  let modelChanged = false;
  let effortChanged = false;
  let effortSwitchPreservesCache = false;

  // 1. MCP / Toolset mid-session change (BO-MOD-02)
  if (hasPriorTurn) {
    toolsetChanged = Boolean(
      event.hadToolsetChange === true ||
        event.hadMcpReload === true ||
        (toolsetHash && prior.lastToolsetHash && toolsetHash !== prior.lastToolsetHash) ||
        (mcpFingerprint && prior.lastMcpFingerprint && mcpFingerprint !== prior.lastMcpFingerprint)
    );
    if (toolsetChanged) {
      findings.push({
        detectorId: 'BO-MOD-02',
        subType: 'MID_SESSION_TOOLSET_CHANGE',
        reason:
          '[Burnoff BO-MOD-02 Mid-Session Prefix Invalidation] MCP/toolset configuration changed mid-session, ' +
          'invalidating the cached prompt prefix. Queue toolset changes between sessions or after /compact.'
      });
    }
  }

  // 2. Model/Effort switch & A->B->A Router Ping-Pong (BO-MOD-02)
  const prevRecentModels = Array.isArray(prior?.recentModels) ? [...prior.recentModels] : [];
  if (hasPriorTurn) {
    modelChanged = Boolean(incomingModel && prior.lastModel && incomingModel !== prior.lastModel);
    effortChanged = Boolean(incomingEffort && prior.lastEffort && incomingEffort !== prior.lastEffort);
    // 5.5-generation / Fable 5.1+ models on first-party API keep the cache warm across effort-only
    // changes, so those must not raise a cache-invalidation warning (state is still updated).
    const effortOnlyChange = effortChanged && !modelChanged;
    effortSwitchPreservesCache =
      effortOnlyChange && effortChangePreservesCache({ model: effectiveModel, env });
    if (modelChanged || (effortChanged && !effortSwitchPreservesCache)) {
      const priorNonAdjacent = prevRecentModels.length > 1 ? prevRecentModels.slice(0, -1) : [];
      const isPingPong = Boolean(
        incomingStreamKey && priorNonAdjacent.some((entry) => entry?.streamKey === incomingStreamKey)
      );
      const fromLabel = `${prior.lastModel || 'current'}/${prior.lastEffort || 'default'}`;
      const toLabel = `${effectiveModel || 'current'}/${effectiveEffort || 'default'}`;
      if (isPingPong) {
        findings.push({
          detectorId: 'BO-MOD-02',
          subType: 'MODEL_ROUTER_PING_PONG',
          reason:
            `[Burnoff BO-MOD-02 Model Router Ping-Pong] Mid-thread A->B->A model/effort detour (${fromLabel} -> ${toLabel}) ` +
            'invalidated cached prefix. Use a subagent for side questions instead of switching models mid-thread.'
        });
      } else {
        findings.push({
          detectorId: 'BO-MOD-02',
          subType: 'MID_SESSION_MODEL_EFFORT_SWITCH',
          reason:
            `[Burnoff BO-MOD-02 Mid-Session Prefix Invalidation] Model/effort switched mid-session (${fromLabel} -> ${toLabel}), ` +
            'invalidating cached prompt prefix. Route side checks to a subagent or fresh thread.'
        });
      }
    }
  }

  const nextRecentModels = [...prevRecentModels];
  if (incomingStreamKey) {
    const lastEntry = nextRecentModels[nextRecentModels.length - 1];
    if (!lastEntry || lastEntry.streamKey !== incomingStreamKey) {
      nextRecentModels.push({
        model: effectiveModel,
        effort: effectiveEffort,
        streamKey: incomingStreamKey
      });
    }
  }
  const boundedRecentModels = nextRecentModels.slice(-4);

  // 3. Mid-History Mutation / Sliding-Window Front-Slice (BO-PFX-01)
  const u = extractUsageMetrics(event);
  if (
    hasPriorTurn &&
    !isIdleExpired &&
    !event.hadCompactionBefore &&
    !event.isCompactionBoundary &&
    !modelChanged &&
    (!effortChanged || effortSwitchPreservesCache) &&
    !toolsetChanged
  ) {
    const prevPrompt = Number(prior.lastPromptTokens || 0);
    const prevCacheRead = Number(prior.lastCacheReadTokens || 0);
    const rebuildTok = u.cacheCreation + u.uncached;
    if (
      prevPrompt >= 10_000 &&
      prevCacheRead >= 4096 &&
      u.promptTokens >= 10_000 &&
      u.cacheRead < prevPrompt * 0.5 &&
      rebuildTok >= 10_000
    ) {
      if (u.cacheRead === 0) {
        findings.push({
          detectorId: 'BO-PFX-01',
          subType: 'FRONT_SLICE_HISTORY_MUTATION',
          reason:
            `[Burnoff BO-PFX-01 Sliding-Window Front-Slice Detected] 0 matched prefix tokens of prior ` +
            `~${prevPrompt.toLocaleString('en-US')} tok (~${rebuildTok.toLocaleString('en-US')} tok cold rebuild). ` +
            'Avoid dropping oldest messages mid-thread; use /compact or start a clean session.'
        });
      } else {
        const pct = ((u.cacheRead / prevPrompt) * 100).toFixed(1);
        findings.push({
          detectorId: 'BO-PFX-01',
          subType: 'MID_HISTORY_MUTATION',
          reason:
            `[Burnoff BO-PFX-01 Mid-History Prefix Mutation] Matched prefix dropped to ` +
            `~${u.cacheRead.toLocaleString('en-US')} tok (${pct}% of prior ~${prevPrompt.toLocaleString('en-US')} tok; ` +
            `~${rebuildTok.toLocaleString('en-US')} tok rebuild). Avoid editing or pruning earlier messages mid-session.`
        });
      }
    }
  }

  // 4. Long-context pricing pre-cliff alarm (BO-CLF-01)
  const cliffEval = evaluatePreCliffAlarm({
    model: effectiveModel,
    promptTokens: u.promptTokens,
    policy,
    prior
  });
  if (cliffEval.finding) {
    findings.push(cliffEval.finding);
  }

  // 5. OpenAI TPM velocity advisory (BO-TPM-01): OpenAI counts cached input tokens 100% toward TPM
  let nextOpenAiEvents = Array.isArray(prior?.recentOpenAiInputEvents)
    ? prior.recentOpenAiInputEvents.filter(
        (e) => e && Number.isFinite(Number(e.ts)) && nowMs - Number(e.ts) <= 60_000
      )
    : [];
  let lastTpmWarnAtMs = prior?.lastTpmWarnAtMs || null;
  if (isOpenAiModel(effectiveModel) && u.promptTokens > 0) {
    nextOpenAiEvents.push({ ts: nowMs, tokens: u.promptTokens });
    nextOpenAiEvents = nextOpenAiEvents.slice(-32);
    const rollingTpm = nextOpenAiEvents.reduce(
      (sum, entry) => sum + Math.max(0, Number(entry.tokens || 0)),
      0
    );
    const tpmWarnThreshold = Math.max(
      10_000,
      Number(policy?.guards?.openaiTpmWarnThreshold ?? 150_000)
    );
    if (
      rollingTpm >= tpmWarnThreshold &&
      (!lastTpmWarnAtMs || nowMs - Number(lastTpmWarnAtMs) >= 60_000)
    ) {
      lastTpmWarnAtMs = nowMs;
      findings.push({
        detectorId: 'BO-TPM-01',
        subType: 'OPENAI_TPM_VELOCITY',
        reason:
          `[Burnoff BO-TPM-01 OpenAI TPM Velocity Advisory] Rolling 60s input throughput on ${effectiveModel} reached ` +
          `~${rollingTpm.toLocaleString('en-US')} tok/min (>= ${tpmWarnThreshold.toLocaleString('en-US')} threshold). ` +
          'OpenAI counts cached input reads 100% toward TPM rate limits (unlike Anthropic ITPM); stagger parallel sweeps/subagents to avoid 429 throttling.'
      });
    }
  }

  // 6. Thinking/reasoning token spend telemetry (BO-THK-01) without recommending cache-breaking mid-session effort toggles
  const thinkTurnWarn = Math.max(500, Number(policy?.guards?.thinkingTokensTurnWarn ?? 4000));
  const thinkShareWarn = Number(policy?.guards?.thinkingSpendWarnShare ?? 0.45);
  let lastThinkingWarnAtMs = prior?.lastThinkingWarnAtMs || null;
  const failureEscalation =
    Number(prior?.consecutiveFailures || 0) >= 1 &&
    u.thinkingTokens >= Math.floor(thinkTurnWarn * 0.5);
  const thinkShare =
    u.thinkingTokens > 0 && u.outputTokens > 0
      ? u.thinkingTokens / Math.max(1, u.thinkingTokens + u.outputTokens)
      : 0;
  const shareExceeded = u.thinkingTokens >= 2000 && thinkShare >= thinkShareWarn;
  if (
    u.thinkingTokens > 0 &&
    (u.thinkingTokens >= thinkTurnWarn || failureEscalation || shareExceeded) &&
    (!lastThinkingWarnAtMs || nowMs - Number(lastThinkingWarnAtMs) >= 120_000)
  ) {
    lastThinkingWarnAtMs = nowMs;
    const thinkEffortCacheSafe = effortChangePreservesCache({ model: effectiveModel, env });
    const thinkGuidance = thinkEffortCacheSafe
      ? 'Lower effort with `/effort medium` or `/effort low` (cache-safe on this model/connection) or tighten the task scope.'
      : 'Do NOT toggle reasoning effort mid-session (which invalidates the prompt cache per BO-MOD-02); ' +
        'lower effort at the start of the next session or delegate narrow checks to a lower-effort subagent.';
    findings.push({
      detectorId: 'BO-THK-01',
      subType: 'HIGH_THINKING_SPEND',
      reason: u.thinkingTokensEstimated
        ? `[Burnoff BO-THK-01 Thinking Spend Advisory] Turn consumed ~${u.thinkingTokens.toLocaleString('en-US')} est. thinking tokens ` +
          `(upper bound from output minus visible text; billed at full uncached output rates). ${thinkGuidance}`
        : `[Burnoff BO-THK-01 Thinking Spend Advisory] Turn consumed ${u.thinkingTokens.toLocaleString('en-US')} thinking tokens ` +
          `(billed at full uncached output rates). ${thinkGuidance}`
    });
  }

  const nextStatePatch = {
    lastMcpFingerprint: mcpFingerprint,
    ...(toolsetHash ? { lastToolsetHash: toolsetHash } : {}),
    recentModels: boundedRecentModels,
    lastCliffStage: cliffEval.nextCliffStage,
    ...(isOpenAiModel(effectiveModel) ? { recentOpenAiInputEvents: nextOpenAiEvents } : {}),
    ...(lastTpmWarnAtMs ? { lastTpmWarnAtMs } : {}),
    ...(u.thinkingTokens > 0 ? { lastThinkingTokens: u.thinkingTokens } : {}),
    ...(lastThinkingWarnAtMs ? { lastThinkingWarnAtMs } : {}),
    ...(u.promptTokens > 0 ? { lastPromptTokens: u.promptTokens, lastCacheReadTokens: u.cacheRead } : {}),
    ...(u.messageCount !== null ? { lastMessageCount: u.messageCount } : {})
  };

  return {
    findings,
    nextStatePatch
  };
}

function pickModelId(...candidates) {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
    if (c && typeof c === 'object') {
      const id = String(c.id || c.name || c.model_id || '').trim();
      if (id) return id;
    }
  }
  return '';
}

/**
 * Pure evaluator for Claude Code `PreModelSwitch` / `PostModelSwitch` events (`BO-MOD-02`).
 *
 * - `phase: 'pre'`: scores warm-cache invalidation cost and A->B->A ping-pong risk; warns by default
 *   and only blocks when `guards.modelSwitchAction === 'deny'` and a warm prefix or ping-pong exists.
 * - `phase: 'post'`: records `lastModel` / `recentModels` and resets cache-read baselines so the next
 *   turn does not double-report the switch or misattribute the rebuild to `BO-PFX-01`.
 */
export function evaluateModelSwitch({
  phase = 'pre',
  event = {},
  prior = null,
  policy = null,
  effectiveTtlMs = 300_000,
  nowMs = Date.now(),
  env = undefined
} = {}) {
  const isPost = String(phase).toLowerCase() === 'post';
  const fromModel = pickModelId(event.from_model, event.fromModel, prior?.lastModel);
  const toModel = pickModelId(event.to_model, event.toModel);
  const effort = resolveEffortLevel(event, { env, priorEffort: prior?.lastEffort });
  const findings = [];
  const noop = { findings, decision: 'allow', stdoutMessage: '', nextStatePatch: {}, fromModel, toModel };
  if (!toModel || (fromModel && fromModel === toModel)) return noop;

  const prevPrompt = Math.max(0, Number(prior?.lastPromptTokens || 0));
  const prevCacheRead = Math.max(0, Number(prior?.lastCacheReadTokens || 0));
  const warmTokens = Math.max(prevPrompt, prevCacheRead);
  const warmMinTokens = Math.max(
    1000,
    Number(policy?.guards?.modelSwitchWarmMinTokens ?? 10_000) || 10_000
  );
  const elapsedMs = prior?.lastTurnAtMs ? Math.max(0, nowMs - Number(prior.lastTurnAtMs)) : 0;
  const isWarmPrefix = warmTokens >= warmMinTokens && elapsedMs <= effectiveTtlMs;

  const recent = Array.isArray(prior?.recentModels) ? prior.recentModels : [];
  const isPingPong = Boolean(
    fromModel &&
      recent.length > 1 &&
      recent.slice(0, -1).some((entry) => entry?.model === toModel && entry.model !== fromModel)
  );

  const fromLabel = fromModel || 'current';
  let message = '';
  if (isPingPong) {
    message =
      `[Burnoff BO-MOD-02 Model Switch Ping-Pong] Switching ${fromLabel} -> ${toModel} returns to a model used earlier in this thread (A->B->A); ` +
      'each hop rebuilds the prompt cache. Use a subagent for side questions instead of switching models mid-thread.';
    findings.push({ detectorId: 'BO-MOD-02', subType: 'MODEL_SWITCH_PING_PONG', reason: message });
  } else if (isWarmPrefix) {
    message =
      `[Burnoff BO-MOD-02 Warm-Cache Model Switch] Switching ${fromLabel} -> ${toModel} abandons a warm ~${warmTokens.toLocaleString('en-US')} tok prefix; ` +
      'the next turn rebuilds it at cache-write rates. Prefer switching after /compact, in a fresh session, or delegating the side task to a subagent.';
    findings.push({ detectorId: 'BO-MOD-02', subType: 'WARM_CACHE_MODEL_SWITCH', reason: message });
  }

  const action = String(policy?.guards?.modelSwitchAction ?? 'allow').trim().toLowerCase();
  const decision = !isPost && findings.length > 0 && action === 'deny' ? 'deny' : 'allow';

  const nextStatePatch = {};
  if (isPost) {
    const streamKey = `${toModel}|${effort}`;
    const nextRecent = [...recent];
    const lastEntry = nextRecent[nextRecent.length - 1];
    if (!lastEntry || lastEntry.streamKey !== streamKey) {
      nextRecent.push({ model: toModel, effort, streamKey });
    }
    Object.assign(nextStatePatch, {
      lastModel: toModel,
      recentModels: nextRecent.slice(-4),
      // The switch rebuilds the cache; zero the cache-read baseline so BO-PFX-01 does not fire on the cold turn.
      lastCacheReadTokens: 0,
      lastModelSwitchAtMs: nowMs
    });
  }

  return {
    findings,
    decision,
    stdoutMessage: message,
    nextStatePatch,
    fromModel,
    toModel
  };
}

export default {
  isOpenAiModel,
  computeMcpConfigFingerprint,
  extractUsageMetrics,
  evaluatePreCliffAlarm,
  evaluatePrefixIntegrity,
  evaluateModelSwitch
};
