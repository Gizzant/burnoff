/**
 * @file src/cli/report/model-metrics.mjs
 * Pure schema-v2 session savings, tips, comparison series, context breakdown, and downsampling helpers.
 */

import path from 'node:path';
import { classifyLedgerBucket, LEDGER_BUCKETS } from '../../storage/ledger.mjs';

export const ACTION_GROUPS = Object.freeze([
  'read_trimmed',
  'output_shortened',
  'loop_stopped',
  'edit_thrash',
  'full_rewrite',
  'reread',
  'long_session',
  'budget',
  'other'
]);
const GROUP_ORDER = new Map(ACTION_GROUPS.map((g, idx) => [g, idx]));
const EXCLUDED_AVOIDED_CATEGORIES = new Set(['COLD_PREFILL_AVOIDED', 'PREFIX_MUTATION_DEFERRED']);
const READ_TOOL_RE = /^(?:Read|read_file|view_file|View)$/i;

const READ_LEDGER_CATS = new Set(['BOUNDED_READ_ENFORCED', 'READ_CLAMPED']);
const OUTPUT_LEDGER_CATS = new Set([
  'CLI_FTS5_COMPRESSED',
  'CLI_DUMP_COMPRESSED',
  'ARTIFACT_OFFLOAD_4K',
  'LOSSLESS_POST_SANITIZER',
  'TOOL_OUTPUT_COMPRESSED',
  'STDOUT_FLOOD_GUARDED'
]);
const LOOP_LEDGER_CATS = new Set(['LOOP_TURN_PREVENTED', 'DET_04_LOOP_BREAKER', 'LOOP_HALTED', 'RETRY_CHURN']);

const nonNegInt = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);

/**
 * Classifies a ledger receipt into one of the four plain-language action groups.
 * @param {{ detectorId?: string, category?: string }} [entry]
 * @returns {'read_trimmed' | 'output_shortened' | 'loop_stopped' | 'other'}
 */
export function classifyLedgerActionGroup(entry = {}) {
  const det = String(entry?.detectorId || '')
    .trim()
    .toUpperCase();
  const cat = String(entry?.category || '')
    .trim()
    .toUpperCase();
  if (det === 'DET-06' || READ_LEDGER_CATS.has(cat)) return 'read_trimmed';
  if (det === 'DET-07' || det === 'POST_TOOL_COMPRESS' || OUTPUT_LEDGER_CATS.has(cat)) return 'output_shortened';
  if (det === 'DET-04' || LOOP_LEDGER_CATS.has(cat)) return 'loop_stopped';
  return 'other';
}

/**
 * Classifies a fire-log or replay rule entry into one of the four plain-language action groups.
 * @param {{ ruleId?: string, opClass?: string }} [entry]
 * @returns {'read_trimmed' | 'output_shortened' | 'loop_stopped' | 'other'}
 */
const TIP_TO_GROUP = Object.freeze({
  'read-too-large': 'read_trimmed',
  'output-too-long': 'output_shortened',
  'repeat-failure': 'loop_stopped',
  'edit-thrash': 'edit_thrash',
  'full-rewrite': 'full_rewrite',
  reread: 'reread',
  'long-session': 'long_session',
  'budget-half': 'budget',
  'budget-80': 'budget',
  'budget-full': 'budget'
});
const RULE_TO_GROUP = Object.freeze({
  'DET-06': 'read_trimmed',
  'DET-07': 'output_shortened',
  POST_TOOL_COMPRESS: 'output_shortened',
  'DET-04': 'loop_stopped',
  'DET-09': 'edit_thrash',
  'DET-10': 'full_rewrite'
});
const OPCLASS_TO_GROUP = Object.freeze({
  'flood-read': 'read_trimmed',
  'unbounded-shell': 'output_shortened',
  'command-refilter': 'output_shortened',
  'loop-repeat': 'loop_stopped',
  'edit-thrash': 'edit_thrash',
  'full-rewrite': 'full_rewrite'
});

/**
 * Classifies a fire-log or replay rule entry into one of the plain-language action groups.
 * @param {{ tipId?: string, ruleId?: string, opClass?: string }} [entry]
 * @returns {string}
 */
export function classifyRuleActionGroup(entry = {}) {
  const tipId = String(entry?.tipId || '')
    .trim()
    .toLowerCase();
  if (tipId && Object.hasOwn(TIP_TO_GROUP, tipId)) return TIP_TO_GROUP[tipId];
  const ruleId = String(entry?.ruleId || '')
    .trim()
    .toUpperCase();
  if (ruleId && Object.hasOwn(RULE_TO_GROUP, ruleId)) return RULE_TO_GROUP[ruleId];
  const opClass = String(entry?.opClass || '')
    .trim()
    .toLowerCase();
  return opClass && Object.hasOwn(OPCLASS_TO_GROUP, opClass) ? OPCLASS_TO_GROUP[opClass] : 'other';
}

/**
 * Returns true if a ledger receipt represents tokens kept out of context (avoided writes/clamps/loops).
 * Excludes `platform_cache_discount`, `realized_prompt_bill`, cache-prefix events, and 0-token entries.
 * @param {Record<string, any>} [entry]
 */
export function isIncludedLedgerReceipt(entry = {}) {
  if (!entry || typeof entry !== 'object') return false;
  if (nonNegInt(entry.savedTokens) <= 0) return false;
  const bucket = classifyLedgerBucket(entry);
  if (bucket !== LEDGER_BUCKETS.AVOIDED_WRITE) return false;
  const cat = String(entry.category || '')
    .trim()
    .toUpperCase();
  return !EXCLUDED_AVOIDED_CATEGORIES.has(cat);
}

function matchesSessionId(entrySessionId, targetSessionId) {
  if (!targetSessionId) return true;
  const es = String(entrySessionId || '').trim();
  const ts = String(targetSessionId).trim();
  if (!es) return false;
  return es === ts || ts.startsWith(es);
}

function parseTsMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    if (/^\d+(?:\.\d+)?$/.test(raw.trim())) {
      const n = Number(raw.trim());
      return Number.isFinite(n) && n > 0 ? n : null;
    }
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function mapEntryToStep(entry, stepTsList, stepCount) {
  if (stepCount <= 0) return 0;
  const entryTs = parseTsMs(entry.timestamp ?? entry.ts);
  const hasAnyStepTs = stepTsList.some((ts) => ts !== null);
  if (entryTs !== null && hasAnyStepTs) {
    let matched = 0;
    for (let i = 0; i < stepCount; i += 1) {
      if (stepTsList[i] !== null && stepTsList[i] <= entryTs) matched = i;
    }
    return matched;
  }
  const explicitStep = Number(entry.step);
  if (Number.isInteger(explicitStep) && explicitStep >= 0 && explicitStep < stepCount) return explicitStep;
  return 0;
}

function extractLoopRepeatCount(detail) {
  const m = String(detail || '').match(/(\d+)\s*(?:consecutive|times|identical)/i);
  const parsed = m ? Number(m[1]) : 0;
  return Number.isFinite(parsed) && parsed >= 2 ? Math.round(parsed) : 3;
}

function buildActionSummary(rawEntries, turns, perStep, matchSessionId, isLedger) {
  const stepCount = turns.length;
  const stepTsList = turns.map((t) => parseTsMs(t?.step?.createdAt));
  const compactionSteps = [];
  for (let i = 0; i < perStep.length; i += 1) {
    if (perStep[i]?.hadCompactionBefore) compactionSteps.push(i);
  }

  const events = [];
  const groupAcc = new Map();
  let tokensKeptOut = 0;

  for (const entry of rawEntries || []) {
    if (!entry || typeof entry !== 'object' || !matchesSessionId(entry.sessionId, matchSessionId)) continue;
    if (isLedger && !isIncludedLedgerReceipt(entry)) continue;
    if (!isLedger && !entry.wouldHave) continue;

    const tokens = isLedger ? nonNegInt(entry.savedTokens) : nonNegInt(entry.estTokens);
    const step = mapEntryToStep(entry, stepTsList, stepCount);
    const group = isLedger ? classifyLedgerActionGroup(entry) : classifyRuleActionGroup(entry);
    events.push({ step, group, tokens });
    tokensKeptOut += tokens;

    let acc = groupAcc.get(group);
    if (!acc) {
      acc = { group, count: 0, tokens: 0, maxRepeat: 0 };
      groupAcc.set(group, acc);
    }
    acc.count += 1;
    acc.tokens += tokens;
    if (group === 'loop_stopped') {
      acc.maxRepeat = Math.max(acc.maxRepeat, extractLoopRepeatCount(entry.detail));
    }
  }

  let estTokensNotSentAgain = 0;
  for (const ev of events) {
    if (ev.tokens <= 0 || stepCount <= 1) continue;
    const nextCmp = compactionSteps.find((c) => c > ev.step);
    const endExclusive = nextCmp !== undefined ? nextCmp : stepCount;
    const laterSteps = Math.max(0, endExclusive - 1 - ev.step);
    estTokensNotSentAgain += ev.tokens * laterSteps;
  }

  const byGroup = [...groupAcc.values()]
    .map((g) => ({
      group: g.group,
      count: g.count,
      tokens: g.tokens,
      ...(g.group === 'loop_stopped' ? { repeatCount: g.maxRepeat || 3 } : {})
    }))
    .sort(
      (a, b) =>
        b.tokens - a.tokens || b.count - a.count || (GROUP_ORDER.get(a.group) ?? 9) - (GROUP_ORDER.get(b.group) ?? 9)
    );

  return { tokensKeptOut, estTokensNotSentAgain, events, byGroup };
}

/**
 * Builds per-step comparison curves (`withoutBurnoff` and `ifTipsApplied`), resetting running sums on compactions.
 * @param {Array<{ step: number, promptTokens: number, hadCompactionBefore?: boolean }>} [perStep]
 * @param {{ events?: Array<{ step: number, tokens: number }> }} [saved]
 * @param {{ events?: Array<{ step: number, tokens: number }> }} [tips]
 */
export function buildComparisonSeries(perStep = [], saved = {}, tips = {}) {
  const savedByStep = new Map();
  for (const ev of saved?.events || []) {
    savedByStep.set(ev.step, (savedByStep.get(ev.step) || 0) + nonNegInt(ev.tokens));
  }
  const tipsByStep = new Map();
  for (const ev of tips?.events || []) {
    tipsByStep.set(ev.step, (tipsByStep.get(ev.step) || 0) + nonNegInt(ev.tokens));
  }
  let runSaved = 0;
  let runTips = 0;
  return perStep.map((ps, idx) => {
    if (ps.hadCompactionBefore) {
      runSaved = 0;
      runTips = 0;
    }
    runSaved += savedByStep.get(idx) || 0;
    runTips += tipsByStep.get(idx) || 0;
    const promptTokens = nonNegInt(ps.promptTokens);
    return {
      step: idx,
      promptTokens,
      withoutBurnoff: promptTokens + runSaved,
      ifTipsApplied: Math.max(0, promptTokens - runTips)
    };
  });
}

function extractReadPath(call, sanitize) {
  const name = String(call?.name || call?.toolName || '');
  if (!READ_TOOL_RE.test(name)) return '';
  const args = call?.args || call?.input || {};
  const rawPath = [args.file_path, args.filePath, args.TargetFile, args.notebook_path, args.path, args.Path].find(
    (v) => typeof v === 'string' && v.trim()
  );
  return rawPath ? sanitize(rawPath.trim(), 'path') : '';
}

function findMostRereadFile(turns, sanitize) {
  const readCounts = new Map();
  for (const turn of turns) {
    for (const call of turn?.step?.toolCalls || []) {
      const safePath = extractReadPath(call, sanitize);
      if (safePath) readCounts.set(safePath, (readCounts.get(safePath) || 0) + 1);
    }
  }
  let best = null;
  for (const [safePath, count] of readCounts.entries()) {
    if (count >= 3 && (!best || count > best.count || (count === best.count && safePath < best.safePath))) {
      best = { safePath, label: path.posix.basename(safePath) || safePath, count };
    }
  }
  return best ? { label: best.label, count: best.count } : null;
}

function buildContextAtPeak(turns, items, perStep, peakStep, peakTokens, sanitize) {
  const byId = new Map(items.map((it) => [it.id, it]));
  const catSums = new Map();
  for (const id of perStep[peakStep]?.itemIds || []) {
    const it = byId.get(id);
    if (it && it.estTokens > 0) catSums.set(it.category, (catSums.get(it.category) || 0) + it.estTokens);
  }
  const atPeak = [...catSums.entries()]
    .filter(([, tokens]) => tokens > 0)
    .map(([category, tokens]) => ({ category, tokens }))
    .sort((a, b) => b.tokens - a.tokens || a.category.localeCompare(b.category));

  const mostRereadFile = findMostRereadFile(turns, sanitize);
  const unattributed = catSums.get('unattributed') || 0;
  const notIdentifiedPct = peakTokens > 0 ? Math.round((unattributed / peakTokens) * 100) : 0;
  return {
    atPeak,
    ...(mostRereadFile ? { mostRereadFile } : {}),
    notIdentifiedPct
  };
}

function collectAnchorIndices(points) {
  const n = points.length;
  const anchors = new Set([0, n - 1]);
  let peakIdx = 0;
  for (let i = 0; i < n; i += 1) {
    if (points[i].promptTokens > points[peakIdx].promptTokens) peakIdx = i;
    if (points[i].hadCompactionBefore) {
      if (i > 0) anchors.add(i - 1);
      anchors.add(i);
    }
  }
  anchors.add(peakIdx);
  return anchors;
}

function pickBucketExtremes(points, start, end) {
  let minIdx = start;
  let maxIdx = start;
  for (let i = start + 1; i < end; i += 1) {
    const val = points[i].promptTokens;
    if (val < points[minIdx].promptTokens) minIdx = i;
    if (val > points[maxIdx].promptTokens) maxIdx = i;
  }
  return [minIdx, maxIdx];
}

/**
 * Downsamples a step series to at most `maxPoints` points while preserving first/last, exact peak,
 * and every compaction drop (`c - 1` and `c`) along with each bucket's min and max `promptTokens`.
 * @template {{ promptTokens: number, hadCompactionBefore?: boolean }} T
 * @param {T[]} [points]
 * @param {number} [maxPoints]
 * @returns {T[]}
 */
export function downsampleSeries(points = [], maxPoints = 240) {
  if (!Array.isArray(points) || points.length <= maxPoints) return points;
  const n = points.length;
  const selected = collectAnchorIndices(points);
  const bucketCount = Math.max(1, Math.floor(Math.max(2, maxPoints - selected.size) / 2));
  const bucketSize = n / bucketCount;
  for (let b = 0; b < bucketCount; b += 1) {
    const start = Math.floor(b * bucketSize);
    const end = Math.min(n, Math.floor((b + 1) * bucketSize));
    if (start >= end) continue;
    for (const idx of pickBucketExtremes(points, start, end)) {
      if (selected.size < maxPoints) selected.add(idx);
    }
  }
  return [...selected].sort((a, b) => a - b).map((idx) => points[idx]);
}

/**
 * Builds the schema-v2 fields (`saved`, `tips`, `facts`, `context`, `advice`) from turns and logs.
 * @param {Record<string, any>} ctx
 */
export function buildSchemaV2Fields(ctx) {
  const {
    turns,
    items,
    perStep,
    peakTokens,
    peakStep,
    promptTokenTurns,
    capacityTokens,
    matchSessionId,
    ledgerEntries,
    fireEntries,
    sanitize
  } = ctx;
  const saved = buildActionSummary(ledgerEntries, turns, perStep, matchSessionId, true);
  const tips = buildActionSummary(fireEntries, turns, perStep, matchSessionId, false);
  const compactions = perStep.filter((ps) => ps.hadCompactionBefore).length;
  const comparison = buildComparisonSeries(perStep, saved, tips);
  const peakWithoutBurnoff = comparison.reduce((m, c) => Math.max(m, c.withoutBurnoff), peakTokens);
  const peakIfTipsApplied = comparison.reduce((m, c) => Math.max(m, c.ifTipsApplied), 0);

  const facts = {
    peakTokens,
    peakStep: turns.length > 0 ? peakStep + 1 : 0,
    totalSentTokens: promptTokenTurns,
    steps: turns.length,
    compactions,
    ...(saved.tokensKeptOut > 0 ? { peakWithoutBurnoff } : {}),
    ...(tips.tokensKeptOut > 0 ? { peakIfTipsApplied } : {})
  };
  const context = buildContextAtPeak(turns, items, perStep, peakStep, peakTokens, sanitize);
  const advice = [];
  if (turns.length >= 100 || (capacityTokens > 0 && peakTokens >= capacityTokens / 2)) {
    advice.push('long_session');
  }
  if (context.mostRereadFile && context.mostRereadFile.count >= 3) {
    advice.push('repeated_reads');
  }
  return { saved, tips, facts, context, advice };
}
