/**
 * @file src/storage/fire-log-metrics.mjs
 * Derived false-positive metrics from local fire logs (`fires.jsonl`) and session tool calls:
 *   1. Per-rule override rate (explicit `allow`/`pause` overrides + immediate retries / fires)
 *   2. Read-clamp extra round trips (clamped reads followed by another read of the same file)
 */

export const OVERRIDE_RATE_BUDGET_PCT = 10;
const VALID_WOULD_HAVE = new Set(['deny', 'ask', 'clamp', 'replace']);

export function extractFireLogCoachFields(res = {}) {
  const tipIdRaw = res?.tipId || res?.verdict?.tipId;
  const tipId = typeof tipIdRaw === 'string' && tipIdRaw.trim() ? tipIdRaw.trim() : '';
  const shown =
    typeof res?.shown === 'boolean' ? res.shown : typeof res?.verdict?.shown === 'boolean' ? res.verdict.shown : null;
  const tipCount = res?.tipCount ?? res?.verdict?.tipCount;
  return {
    ...(tipId ? { tipId } : {}),
    ...(shown !== null ? { shown } : {}),
    ...(tipCount !== undefined ? { tipCount } : {})
  };
}

export function buildFireLogRecord(entry, sanitizeTarget) {
  const whRaw = typeof entry.wouldHave === 'string' ? entry.wouldHave.trim().toLowerCase() : '';
  const wouldHave = VALID_WOULD_HAVE.has(whRaw) ? whRaw : null;
  const rawEst =
    entry.estTokens !== undefined && entry.estTokens !== null && entry.estTokens !== '' ? Number(entry.estTokens) : NaN;
  const estTokens = Number.isFinite(rawEst) && rawEst > 0 ? Math.round(rawEst) : null;
  const tipId = typeof entry.tipId === 'string' && entry.tipId.trim() ? entry.tipId.trim() : null;
  const shown = typeof entry.shown === 'boolean' ? entry.shown : null;
  const rawCount = Number(entry.tipCount);
  const tipCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.round(rawCount) : null;
  return {
    ts: Number.isFinite(Number(entry.ts)) ? Number(entry.ts) : Date.now(),
    sessionId: String(entry.sessionId || 'default'),
    ...(entry.agentId ? { agentId: String(entry.agentId) } : {}),
    ruleId: String(entry.ruleId),
    action: String(entry.action),
    ...(wouldHave ? { wouldHave } : {}),
    ...(estTokens !== null ? { estTokens } : {}),
    ...(tipId ? { tipId } : {}),
    ...(shown !== null ? { shown } : {}),
    ...(tipCount !== null ? { tipCount } : {}),
    tool: String(entry.tool || ''),
    target: sanitizeTarget(entry.target || ''),
    opClass: String(entry.opClass || 'unknown')
  };
}
const CLAMP_RULE_IDS = new Set(['DET-06', 'DET-11', 'DET-12']);
const READ_TOOL_RE = /^(?:Read|read_file|view_file)$/i;

function normalizeFileForCompare(rawPath = '') {
  return String(rawPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .toLowerCase();
}

function fileTargetsMatch(clampTarget, candidateFilePath) {
  const a = normalizeFileForCompare(clampTarget);
  const b = normalizeFileForCompare(candidateFilePath);
  if (!a || !b) return false;
  return a === b || b.endsWith(`/${a}`) || a.endsWith(`/${b}`);
}

/**
 * Computes per-rule override rates and flags ask/block rules exceeding `budgetPct` (default 10%).
 * @param {{ fireEntries?: any[], retryMatches?: any[], budgetPct?: number }} [params]
 */
export function computeOverrideRatesByRule({
  fireEntries = [],
  retryMatches = [],
  budgetPct = OVERRIDE_RATE_BUDGET_PCT
} = {}) {
  /** @type {Map<string, { ruleId: string, fires: number, explicitOverrides: number, retryOverrides: number, hasAskOrBlock: boolean }>} */
  const byRule = new Map();
  const ensure = (ruleId) => {
    let rec = byRule.get(ruleId);
    if (!rec) {
      rec = { ruleId, fires: 0, explicitOverrides: 0, retryOverrides: 0, hasAskOrBlock: false };
      byRule.set(ruleId, rec);
    }
    return rec;
  };

  for (const entry of fireEntries) {
    if (!entry || typeof entry !== 'object' || !entry.ruleId) continue;
    const rec = ensure(String(entry.ruleId));
    const action = String(entry.action || 'advisory').toLowerCase();
    if (action === 'override') {
      rec.explicitOverrides += 1;
    } else {
      rec.fires += 1;
      if (action === 'ask' || action === 'block') {
        rec.hasAskOrBlock = true;
      }
    }
  }

  for (const match of retryMatches) {
    if (!match || !match.ruleId) continue;
    ensure(String(match.ruleId)).retryOverrides += 1;
  }

  return [...byRule.values()]
    .filter((r) => r.fires > 0)
    .map((r) => {
      const overrides = r.explicitOverrides + r.retryOverrides;
      const overrideRatePct = Number(((overrides / r.fires) * 100).toFixed(1));
      return {
        ruleId: r.ruleId,
        fires: r.fires,
        explicitOverrides: r.explicitOverrides,
        retryOverrides: r.retryOverrides,
        overrides,
        overrideRatePct,
        hasAskOrBlock: r.hasAskOrBlock,
        overBudget: r.hasAskOrBlock && overrideRatePct > budgetPct
      };
    })
    .sort((a, b) => b.overrideRatePct - a.overrideRatePct || b.fires - a.fires || a.ruleId.localeCompare(b.ruleId));
}

function findClampFollowUpIdx(calls, clampTarget, clampTs, searchFromIdx) {
  for (let i = searchFromIdx; i < calls.length; i += 1) {
    const c = calls[i];
    if (READ_TOOL_RE.test(c.tool) && fileTargetsMatch(clampTarget, c.filePath)) {
      return i + 1;
    }
    if (c.tsMs !== null && clampTs > 0 && c.tsMs > clampTs + 2000) break;
  }
  if (clampTs > 0) {
    for (let i = searchFromIdx; i < calls.length; i += 1) {
      if (calls[i].tsMs !== null && calls[i].tsMs >= clampTs) return i;
    }
  }
  return -1;
}

/**
 * Counts read-clamp fires (`DET-06`/`DET-11`/`DET-12` or `action: 'clamp'`) followed by another
 * read of the same file within `windowCalls` (default 5).
 * @param {{ fireEntries?: any[], sessionToolCallsBySession?: any, normalizeCall?: (c: any) => any, windowCalls?: number }} [params]
 */
export function detectReadClampExtraRoundTrips({
  fireEntries = [],
  sessionToolCallsBySession = new Map(),
  normalizeCall,
  windowCalls = 5
} = {}) {
  const clampsBySession = new Map();
  let clampFires = 0;
  for (const entry of fireEntries) {
    if (!entry || entry.action === 'override') continue;
    const ruleId = String(entry.ruleId || '');
    if (entry.action !== 'clamp' && !CLAMP_RULE_IDS.has(ruleId)) continue;
    clampFires += 1;
    const sid = String(entry.sessionId || '');
    if (!sid || !entry.target) continue;
    if (!clampsBySession.has(sid)) clampsBySession.set(sid, []);
    clampsBySession.get(sid).push(entry);
  }

  let extraRoundTrips = 0;
  for (const [sid, clamps] of clampsBySession.entries()) {
    const rawCalls =
      sessionToolCallsBySession instanceof Map ? sessionToolCallsBySession.get(sid) : sessionToolCallsBySession?.[sid];
    if (!Array.isArray(rawCalls) || rawCalls.length === 0) continue;
    const calls = normalizeCall ? rawCalls.map(normalizeCall).filter(Boolean) : rawCalls;
    const sorted = [...clamps].sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
    let searchFromIdx = 0;
    for (const clamp of sorted) {
      const startIdx = findClampFollowUpIdx(calls, clamp.target, Number(clamp.ts || 0), searchFromIdx);
      if (startIdx === -1 || startIdx >= calls.length) continue;
      searchFromIdx = startIdx;
      const endIdx = Math.min(calls.length, startIdx + windowCalls);
      for (let j = startIdx; j < endIdx; j += 1) {
        if (READ_TOOL_RE.test(calls[j].tool) && fileTargetsMatch(clamp.target, calls[j].filePath)) {
          extraRoundTrips += 1;
          break;
        }
      }
    }
  }

  const extraRoundTripRatePct = clampFires > 0 ? Number(((extraRoundTrips / clampFires) * 100).toFixed(1)) : 0;
  return { clampFires, extraRoundTrips, extraRoundTripRatePct, windowCalls };
}
