/**
 * @file src/config/harness-quirks.mjs
 * Rank 5 expanded upstream harness quirk detectors (`BO-HAB-01`..`BO-HAB-06`).
 * Identifies verified Antigravity and CLI harness regressions without fabricating telemetry.
 */

export const HARNESS_QUIRK_CONSTANTS = Object.freeze({
  ANTIGRAVITY_BINARY_CLAMP_TOKENS: 256_000,
  ANTIGRAVITY_CLAMP_LOW_TOKENS: 245_000,
  ANTIGRAVITY_CLAMP_HIGH_TOKENS: 276_000,
  ANTIGRAVITY_CLAMP_WARN_PCT: 0.8,
  BTW_TRAJECTORY_TYPE: 22,
  RUNAWAY_429_CONSECUTIVE_MIN: 3,
  GEMINI_MD_BLOATED_BYTES: 32_768,
  GEMINI_MD_BLOATED_TOKENS: 8_000
});

export const HARNESS_QUIRK_RULES = Object.freeze({
  'BO-HAB-01': Object.freeze({
    ruleId: 'BO-HAB-01',
    severity: 'error',
    issueRef: '#1609/#1616/#1634',
    title: 'Unsupported THINKING_LEVEL_XHIGH on Hydrogen / Orchestrator'
  }),
  'BO-HAB-02': Object.freeze({
    ruleId: 'BO-HAB-02',
    severity: 'warn',
    issueRef: '#1917/#1548/#1638',
    title: 'Antigravity 1.5.18 Orchestrator Misroute / Cache Collapse'
  }),
  'BO-HAB-03': Object.freeze({
    ruleId: 'BO-HAB-03',
    severity: 'warn',
    issueRef: '#198137/#1646',
    title: '/btw (trajectory_type = 22) KV Miss or Runaway 429 Loop'
  }),
  'BO-HAB-04': Object.freeze({
    ruleId: 'BO-HAB-04',
    severity: 'warn',
    issueRef: '#1245/#878/#1432',
    title: 'Antigravity 0x3e800 (256K) Binary Compaction Clamp'
  }),
  'BO-HAB-05': Object.freeze({
    ruleId: 'BO-HAB-05',
    severity: 'warn',
    issueRef: '#1442',
    title: 'Hook userMessage "/compact" Fallacy'
  }),
  'BO-HAB-06': Object.freeze({
    ruleId: 'BO-HAB-06',
    severity: 'warn',
    issueRef: '#1876',
    title: 'Bloated GEMINI.md / Always-On Rules False-Positive 429'
  })
});

function is429OrExhausted(text = '', status = null) {
  if (Number(status) === 429) return true;
  const s = String(text || '');
  return /\b429\b|RESOURCE_EXHAUSTED|rate[_\s-]?limit/i.test(s);
}

function isXhighThinkingError(text = '', step = {}) {
  const s = String(text || '');
  if (/THINKING_LEVEL_XHIGH/i.test(s)) return true;
  if (/thinking\s+level\s+is\s+unsupported/i.test(s) && /400|INVALID_ARGUMENT/i.test(s)) return true;
  const modelText = `${step.model || ''} ${step.label || ''}`.toLowerCase();
  const level = String(step.thinkingLevel || step.effort || '').toLowerCase();
  if (
    (level === 'xhigh' || level === 'extra') &&
    (modelText.includes('hydrogen') || modelText.includes('orchestrator'))
  ) {
    return /400|INVALID_ARGUMENT/i.test(s) || Boolean(step.isError || step.error);
  }
  return false;
}

function isOrchestratorCarbonModel(model = '', label = '') {
  const s = `${model || ''} ${label || ''}`.toLowerCase();
  return s.includes('orchestrator') && s.includes('carbon');
}

function isOrchestratorNeonOrFlashModel(model = '', label = '') {
  const s = `${model || ''} ${label || ''}`.toLowerCase();
  return (s.includes('orchestrator') && s.includes('neon')) || s.includes('gemini-3.8-flash');
}

function extractCompactHookPayload(item) {
  if (!item) return null;
  if (typeof item === 'string') {
    const trimmed = item.trim();
    if (trimmed.includes('userMessage') && trimmed.includes('/compact')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed?.userMessage === 'string' && /^\s*\/compact\b/i.test(parsed.userMessage)) {
          return parsed;
        }
      } catch {
        // ignore: non-JSON hook payload string falls back to regex match
        if (/["']userMessage["']\s*:\s*["']\s*\/compact\b/i.test(trimmed)) {
          return { userMessage: '/compact' };
        }
      }
    }
    return null;
  }
  if (typeof item === 'object') {
    const msg = item.userMessage ?? item.hookSpecificOutput?.userMessage;
    if (typeof msg === 'string' && /^\s*\/compact\b/i.test(msg)) {
      return item;
    }
  }
  return null;
}

/**
 * Evaluates Rank 5 upstream harness quirks (`BO-HAB-01..06`) over audited sessions,
 * attribution results, hook payloads, and environment overrides.
 */
export function detectHarnessQuirks(input = {}) {
  const sessions = Array.isArray(input.sessions) ? input.sessions : [];
  const uncachedAttribution = input.uncachedAttribution || null;
  const antigravityVersion = input.antigravityVersion ? String(input.antigravityVersion).trim() : null;
  const env = input.env || {};
  const hookPayloads = Array.isArray(input.hookPayloads) ? input.hookPayloads : [];
  const findings = [];
  const seenKeys = new Set();

  const pushFinding = (ruleId, { sessionId = null, message, remediation, details = {} }) => {
    const rule = HARNESS_QUIRK_RULES[ruleId];
    if (!rule) return;
    const dedupKey = `${ruleId}:${sessionId || 'global'}`;
    if (seenKeys.has(dedupKey)) return;
    seenKeys.add(dedupKey);
    findings.push({
      ruleId,
      severity: rule.severity,
      issueRef: rule.issueRef,
      title: rule.title,
      sessionId,
      message,
      remediation,
      details
    });
  };

  let anySessionHas429 = false;

  for (const sess of sessions) {
    if (!sess || typeof sess !== 'object') continue;
    const sid = sess.sessionId || null;
    const steps = Array.isArray(sess.steps) ? sess.steps : [];

    let maxConsecutive429 = 0;
    let curConsecutive429 = 0;
    let xhighHit = false;
    let sawOrchCarbon = false;
    let sawMisroutedNeonOrFlash = false;
    let maxPromptBeforeCompaction = 0;
    let sawClampCompaction = false;
    let prevPrompt = 0;

    if (isXhighThinkingError(sess.errorText, sess)) {
      xhighHit = true;
    }
    if (is429OrExhausted(sess.errorText, sess.status) || sess.hasRateLimit429) {
      anySessionHas429 = true;
    }

    const sessionHooks = Array.isArray(sess.hookPayloads) ? sess.hookPayloads : [];
    for (const hp of sessionHooks) {
      if (extractCompactHookPayload(hp)) {
        pushFinding('BO-HAB-05', {
          sessionId: sid,
          message:
            'Hook returned {"userMessage": "/compact"} (#1442), which sends literal text "/compact" instead of compacting history.',
          remediation:
            'Remove hook userMessage "/compact" overrides and invoke /compact manually at clean commit/phase boundaries.',
          details: { issueRef: '#1442' }
        });
      }
    }

    for (let i = 0; i < steps.length; i += 1) {
      const st = steps[i] || {};
      const errText = st.errorText || st.errorDetailsText || st.error || '';
      if (isXhighThinkingError(errText, st)) {
        xhighHit = true;
      }

      if (is429OrExhausted(errText, st.status)) {
        anySessionHas429 = true;
        curConsecutive429 += 1;
        if (curConsecutive429 > maxConsecutive429) maxConsecutive429 = curConsecutive429;
      } else {
        curConsecutive429 = 0;
      }

      if (isOrchestratorCarbonModel(st.model, st.label)) {
        sawOrchCarbon = true;
      } else if (sawOrchCarbon && isOrchestratorNeonOrFlashModel(st.model, st.label)) {
        sawMisroutedNeonOrFlash = true;
      }

      if (extractCompactHookPayload(st.hookOutput || st.hookPayload || st.userMessage)) {
        pushFinding('BO-HAB-05', {
          sessionId: sid,
          message:
            'Step hook returned {"userMessage": "/compact"} (#1442), sending literal "/compact" text without compacting.',
          remediation:
            'Run /compact manually before ~220k tokens at commit/phase boundaries rather than via lifecycle hook userMessage.',
          details: { stepIndex: st.stepIndex ?? i }
        });
      }

      const u = st.tokenUsage || st;
      const promptTok =
        Number(u.freshInputTokens ?? u.inputTokens ?? 0) +
        Number(u.cacheCreationTokens ?? 0) +
        Number(u.cacheReadTokens ?? 0);

      if (
        (st.hadCompactionBefore || st.isCompactSummary || st.isCompactionBoundary) &&
        prevPrompt >= HARNESS_QUIRK_CONSTANTS.ANTIGRAVITY_CLAMP_LOW_TOKENS &&
        prevPrompt <= HARNESS_QUIRK_CONSTANTS.ANTIGRAVITY_CLAMP_HIGH_TOKENS &&
        /gemini[-\s]?4/i.test(`${st.model || ''} ${sess.modelId || ''}`)
      ) {
        sawClampCompaction = true;
        maxPromptBeforeCompaction = Math.max(maxPromptBeforeCompaction, prevPrompt);
      }
      if (promptTok > 0) prevPrompt = promptTok;
    }

    if (xhighHit) {
      pushFinding('BO-HAB-01', {
        sessionId: sid,
        message:
          'THINKING_LEVEL_XHIGH / Extra thinking triggered HTTP 400 INVALID_ARGUMENT on Hydrogen or Orchestrator (#1609/#1616).',
        remediation: 'Switch thinking level from Extra/xhigh to High or use a non-Orchestrator model.',
        details: { model: sess.modelId || null }
      });
    }

    if (sawMisroutedNeonOrFlash) {
      pushFinding('BO-HAB-02', {
        sessionId: sid,
        message: `Orchestrator Carbon session routed turns to Neon/gemini-3.8-flash (${antigravityVersion || 'Antigravity 1.5.18'} #1917/#1548).`,
        remediation:
          'Pin a single non-Orchestrator model for deep coding phases to prevent silent misroutes and cache collapse (#1638).',
        details: { antigravityVersion }
      });
    }

    const isBtw =
      Number(sess.trajectoryType) === HARNESS_QUIRK_CONSTANTS.BTW_TRAJECTORY_TYPE ||
      steps.some((st) => Number(st?.trajectoryType) === HARNESS_QUIRK_CONSTANTS.BTW_TRAJECTORY_TYPE);
    if (isBtw || maxConsecutive429 >= HARNESS_QUIRK_CONSTANTS.RUNAWAY_429_CONSECUTIVE_MIN) {
      pushFinding('BO-HAB-03', {
        sessionId: sid,
        message: isBtw
          ? '/btw side-question (trajectory_type = 22) forked without cached prefix (100% Turn-1 miss, #198137).'
          : `Runaway consecutive HTTP 429 retry loop detected (${maxConsecutive429} consecutive retries, #1646).`,
        remediation:
          'Avoid /btw mid-session on large cached contexts and abort runaway 429 continuation loops promptly.',
        details: { trajectoryType: sess.trajectoryType ?? null, maxConsecutive429 }
      });
    }

    if (sawClampCompaction) {
      pushFinding('BO-HAB-04', {
        sessionId: sid,
        message: `Premature compaction near ${Math.round(maxPromptBeforeCompaction / 1000)}k tokens matches Antigravity 0x3e800 (256K) binary clamp (#1245/#878/#1432).`,
        remediation:
          'Compact proactively around ~220k tokens at clean phase/commit boundaries before hitting the 256K clamp.',
        details: { maxPromptBeforeCompaction, clampTokens: HARNESS_QUIRK_CONSTANTS.ANTIGRAVITY_BINARY_CLAMP_TOKENS }
      });
    }
  }

  // Global BO-HAB-02 check from attribution orchestratorThrash (#1638)
  const thrash = uncachedAttribution?.buckets?.model_or_effort_switch?.orchestratorThrash;
  if (thrash && thrash.calls > 0 && !findings.some((f) => f.ruleId === 'BO-HAB-02')) {
    pushFinding('BO-HAB-02', {
      sessionId: null,
      message: `Orchestrator/worker model ping-pong thrash (${thrash.calls} calls, ${thrash.tokens.toLocaleString('en-US')} uncached tok, #1638).`,
      remediation: thrash.guidance || 'Pin a homogeneous model during deep coding phases.',
      details: { calls: thrash.calls, tokens: thrash.tokens }
    });
  }

  // Global BO-HAB-04 env override check (*CLI_AUTO_COMPACT_OVERRIDE > 256,000)
  for (const [k, v] of Object.entries(env || {})) {
    if (k.endsWith('CLI_AUTO_COMPACT_OVERRIDE')) {
      const n = Number(v);
      if (Number.isFinite(n) && n > HARNESS_QUIRK_CONSTANTS.ANTIGRAVITY_BINARY_CLAMP_TOKENS) {
        pushFinding('BO-HAB-04', {
          sessionId: null,
          message: `${k}=${n} exceeds Antigravity GetCheckpointConfig 0x3e800 (256,000) clamp and will still be clamped to 256K (#1245).`,
          remediation: 'Compact cleanly before ~220k tokens instead of relying on >256K override values.',
          details: {
            envKey: k,
            configuredValue: n,
            clampTokens: HARNESS_QUIRK_CONSTANTS.ANTIGRAVITY_BINARY_CLAMP_TOKENS
          }
        });
      }
    }
  }

  // Global BO-HAB-05 hookPayloads array
  for (const hp of hookPayloads) {
    if (extractCompactHookPayload(hp)) {
      pushFinding('BO-HAB-05', {
        sessionId: null,
        message:
          'Lifecycle hook returned {"userMessage": "/compact"} (#1442), which sends literal "/compact" text without compacting.',
        remediation: 'Remove hook userMessage "/compact" and trigger /compact manually at phase boundaries.',
        details: { issueRef: '#1442' }
      });
    }
  }

  // Global BO-HAB-06 bloated GEMINI.md + 429 diagnostic (#1876)
  const geminiMdBytes = Number(input.geminiMdBytes ?? 0);
  const geminiMdTokens = Number(input.geminiMdTokens ?? 0);
  const isBloatedGeminiMd =
    (Number.isFinite(geminiMdBytes) && geminiMdBytes > HARNESS_QUIRK_CONSTANTS.GEMINI_MD_BLOATED_BYTES) ||
    (Number.isFinite(geminiMdTokens) && geminiMdTokens >= HARNESS_QUIRK_CONSTANTS.GEMINI_MD_BLOATED_TOKENS);
  if (isBloatedGeminiMd && anySessionHas429) {
    pushFinding('BO-HAB-06', {
      sessionId: null,
      message: `Bloated GEMINI.md / always-on rules (${geminiMdBytes > 0 ? `${geminiMdBytes} bytes` : `${geminiMdTokens} tok`}) paired with HTTP 429 / RESOURCE_EXHAUSTED (#1876).`,
      remediation:
        'Trim GEMINI.md and move specialized instructions to on-demand rules/skills so prompt bloat does not amplify rate-limit 429s.',
      details: { geminiMdBytes, geminiMdTokens }
    });
  }

  const byRuleId = {};
  for (const f of findings) {
    byRuleId[f.ruleId] = (byRuleId[f.ruleId] || 0) + 1;
  }

  return {
    findingCount: findings.length,
    errorCount: findings.filter((f) => f.severity === 'error').length,
    warnCount: findings.filter((f) => f.severity === 'warn').length,
    findings,
    byRuleId
  };
}

export default {
  HARNESS_QUIRK_CONSTANTS,
  HARNESS_QUIRK_RULES,
  detectHarnessQuirks
};
