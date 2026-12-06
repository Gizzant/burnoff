/**
 * @file src/cli/report/carry-model.mjs
 * Pure token carry-cost attribution model for `burnoff report` (zero fs/process I/O).
 */

import { resolveModelRateCard, valuateCall } from '../../config/pricing.mjs';
import {
  ACTION_GROUPS,
  buildComparisonSeries,
  buildSchemaV2Fields,
  classifyLedgerActionGroup,
  classifyRuleActionGroup,
  downsampleSeries,
  isIncludedLedgerReceipt
} from './model-metrics.mjs';

export {
  ACTION_GROUPS,
  buildComparisonSeries,
  classifyLedgerActionGroup,
  classifyRuleActionGroup,
  downsampleSeries,
  isIncludedLedgerReceipt
};

export const CARRY_CATEGORIES = Object.freeze([
  'baseline',
  'file_read',
  'tool_output',
  'conversation',
  'compaction_summary',
  'unattributed'
]);

const READ_TOOL_RE = /^(?:Read|read_file|view_file|View)$/i;
const DEFAULT_CAPACITY_TOKENS = 200_000;
const MAX_CMD_CHARS = 80;

const nonNegInt = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);
const nonNegNum = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

function capText(raw, maxLen = MAX_CMD_CHARS) {
  const clean = String(raw || '')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 3)}...`;
}

/**
 * Formats a compact safe label (`Tool target`) from a tool call payload.
 * @param {Record<string, any>} [call]
 * @param {(text: string, kind: 'path' | 'cmd' | 'title') => string} [sanitize]
 */
export function formatToolCallLabel(call = {}, sanitize = (t) => t) {
  const name = String(call?.name || call?.toolName || 'Tool').trim() || 'Tool';
  const args =
    call?.args && typeof call.args === 'object'
      ? call.args
      : call?.input && typeof call.input === 'object'
        ? call.input
        : {};
  const filePath = [args.file_path, args.filePath, args.TargetFile, args.notebook_path, args.path, args.Path].find(
    (v) => typeof v === 'string' && v.trim()
  );
  if (filePath) return `${name} ${sanitize(filePath.trim(), 'path')}`;
  const target = [args.command, args.CommandLine, args.cmd, args.url, args.pattern, args.query, args.Query].find(
    (v) => typeof v === 'string' && v.trim()
  );
  return target ? `${name}: ${sanitize(capText(target.trim(), MAX_CMD_CHARS), 'cmd')}` : name;
}

function largestRemainderAllocate(total, candidates) {
  if (total <= 0 || candidates.length === 0) return [];
  const weights = candidates.map((c) => Math.max(1, Number(c.weight || 1)));
  const totalWeight = weights.reduce((s, w) => s + w, 0);
  if (totalWeight <= 0) return [];
  const exact = weights.map((w) => (total * w) / totalWeight);
  const floors = exact.map((x) => Math.floor(x));
  const rem = total - floors.reduce((s, f) => s + f, 0);
  const order = exact
    .map((x, idx) => ({ idx, frac: x - floors[idx] }))
    .sort((a, b) => b.frac - a.frac || a.idx - b.idx);
  for (let i = 0; i < rem; i += 1) floors[order[i % order.length].idx] += 1;
  return candidates.map((c, idx) => ({ ...c, estTokens: floors[idx] })).filter((c) => c.estTokens > 0);
}

function isPlannerStep(step) {
  if (!step || typeof step !== 'object' || step.isSidechain) return false;
  if (step.type === 'PLANNER_RESPONSE') return true;
  if (step.type === 'USER_INPUT' || step.type === 'SYSTEM' || step.type === 'SUMMARY' || step.isCompactSummary)
    return false;
  return (
    nonNegInt(step.totalPromptTokens) > 0 ||
    nonNegInt(step.freshInputTokens) > 0 ||
    nonNegInt(step.cacheReadTokens) > 0 ||
    nonNegInt(step.outputTokens) > 0 ||
    Boolean(step.model)
  );
}

function collectNormalizedTurns(parsed = {}) {
  const timeline = Array.isArray(parsed.timelineEvents) ? parsed.timelineEvents : [];
  const rawSteps = Array.isArray(parsed.steps) ? parsed.steps : [];
  const userByIdx = new Map();
  for (const ev of timeline) {
    if (ev?.type === 'USER_INPUT' && Number.isFinite(Number(ev.stepIndex))) {
      userByIdx.set(Number(ev.stepIndex), String(ev.content || ''));
    }
  }
  const turns = [];
  let userChars = 0;
  let toolResults = [];
  let compacted = false;
  for (const s of rawSteps) {
    if (!s || typeof s !== 'object' || s.isSidechain) continue;
    if (s.hadCompactionBefore || s.isCompactSummary || s.isCompactionBoundary || s.subtype === 'compact_boundary') {
      compacted = true;
    }
    if (!isPlannerStep(s)) {
      userChars += String(s.content || '').length;
      if (Array.isArray(s.toolResults)) toolResults.push(...s.toolResults);
      continue;
    }
    for (const [ui, txt] of userByIdx.entries()) {
      if (ui < Number(s.stepIndex)) {
        userChars += txt.length;
        userByIdx.delete(ui);
      }
    }
    turns.push({
      step: s,
      compacted: compacted || Boolean(s.hadCompactionBefore),
      userChars,
      incomingResults: toolResults,
      displayIndex: turns.length + 1
    });
    userChars = 0;
    toolResults = [];
    compacted = false;
  }
  return turns;
}

function buildGrowthCandidates(prevTurn, currTurn, sanitize) {
  if (!prevTurn) return [];
  const s = prevTurn.step;
  const byId = new Map();
  for (const r of currTurn.incomingResults || []) {
    if (!r?.toolUseId) continue;
    const len = typeof r.content === 'string' ? r.content.length : JSON.stringify(r.content || '').length;
    byId.set(String(r.toolUseId), Math.max(1, len));
  }
  const calls = Array.isArray(s.toolCalls) ? s.toolCalls : [];
  const hasExact = byId.size > 0;
  const candidates = calls.map((call) => {
    const toolName = String(call?.name || call?.toolName || 'Tool');
    return {
      category: READ_TOOL_RE.test(toolName) ? 'file_read' : 'tool_output',
      label: formatToolCallLabel(call, sanitize),
      weight: Math.max(1, hasExact ? byId.get(String(call?.id || '')) || 200 : 1000)
    };
  });
  const textWeight = nonNegInt(s.outputTokens) * 4 + String(s.content || '').length + nonNegInt(currTurn.userChars);
  if (textWeight > 0 || candidates.length === 0) {
    candidates.push({
      category: 'conversation',
      label: `Turn ${prevTurn.displayIndex} reply & prompt`,
      weight: hasExact ? Math.max(100, textWeight) : Math.max(250, Math.min(2000, textWeight || 250))
    });
  }
  return candidates;
}

function computeStepBilling(step) {
  const uncached = nonNegInt(step.freshInputTokens ?? step.inputTokens);
  const cached = nonNegInt(step.cacheReadTokens);
  const write5m = nonNegInt(step.cacheCreationEphemeral5mInputTokens);
  const write1h = nonNegInt(step.cacheCreationEphemeral1hInputTokens);
  const fallbackWrite = write5m === 0 && write1h === 0 ? nonNegInt(step.cacheCreationTokens) : 0;
  const summed = uncached + cached + write5m + write1h + fallbackWrite;
  const promptTokens =
    step.totalPromptTokens !== undefined && step.totalPromptTokens !== null
      ? nonNegInt(step.totalPromptTokens)
      : summed;
  const outputTokens = nonNegInt(step.outputTokens);
  const model = typeof step.model === 'string' ? step.model.trim() : '';
  if (!model) return { promptTokens, outputTokens, priced: false, inputUsd: null, outputUsd: null, model: '' };
  const val = valuateCall({
    model,
    promptTokens,
    uncachedTokens: uncached,
    cachedTokens: cached,
    write5mTokens: write5m + fallbackWrite,
    write1hTokens: write1h,
    outputTokens
  });
  if (val.card?.unmappedModel) {
    return { promptTokens, outputTokens, priced: false, inputUsd: null, outputUsd: null, model };
  }
  const inputUsd =
    nonNegNum(val.inputUncachedUsd) + nonNegNum(val.inputCachedReadUsd) + nonNegNum(val.cacheWriteTotalUsd);
  return { promptTokens, outputTokens, priced: true, inputUsd, outputUsd: nonNegNum(val.outputUsd), model };
}

function makeItem(state, spec, stepIdx) {
  state.nextId += 1;
  return {
    id: `it_${state.nextId}`,
    category: spec.category,
    label: spec.label,
    estTokens: spec.estTokens,
    enteredStep: stepIdx,
    leftStep: stepIdx,
    carriedSteps: 0,
    carryTokenSteps: 0,
    _usdSum: 0,
    _hasPriced: false
  };
}

function reconcileStepItems(stepIdx, currTurn, prevTurn, promptTokens, live, allItems, sanitize, state) {
  const closeAllTo = (limit, leftStep) => {
    let sum = live.reduce((s, it) => s + it.estTokens, 0);
    while (sum > limit && live.length > 0) {
      const popped = live.pop();
      sum -= popped.estTokens;
      popped.leftStep = leftStep;
      allItems.push(popped);
    }
    return sum;
  };
  if (stepIdx === 0 || currTurn.compacted) {
    closeAllTo(-1, stepIdx - 1);
    if (promptTokens <= 0) return;
    if (stepIdx > 0 && currTurn.compacted) {
      live.push(
        makeItem(
          state,
          { category: 'compaction_summary', label: sanitize('Compaction summary', 'title'), estTokens: promptTokens },
          stepIdx
        )
      );
      return;
    }
    const userEst =
      currTurn.userChars > 0 ? Math.min(promptTokens, Math.max(1, Math.round(currTurn.userChars / 4))) : 0;
    if (promptTokens - userEst > 0) {
      live.push(
        makeItem(
          state,
          { category: 'baseline', label: 'Baseline (system, tools, rules)', estTokens: promptTokens - userEst },
          stepIdx
        )
      );
    }
    if (userEst > 0)
      live.push(makeItem(state, { category: 'conversation', label: 'Turn 1 prompt', estTokens: userEst }, stepIdx));
    return;
  }
  const liveSum = closeAllTo(promptTokens, stepIdx - 1);
  const delta = promptTokens - liveSum;
  if (delta <= 0) return;
  const allocated = largestRemainderAllocate(delta, buildGrowthCandidates(prevTurn, currTurn, sanitize));
  if (allocated.length === 0) {
    live.push(makeItem(state, { category: 'unattributed', label: 'Unattributed context', estTokens: delta }, stepIdx));
    return;
  }
  for (const spec of allocated) live.push(makeItem(state, spec, stepIdx));
}

function formatReportItems(allItems, promptTokenTurns) {
  return allItems
    .map((it) => ({
      id: it.id,
      category: it.category,
      label: it.label,
      estTokens: it.estTokens,
      enteredStep: it.enteredStep,
      leftStep: it.leftStep,
      carriedSteps: it.carriedSteps,
      carryTokenSteps: it.carryTokenSteps,
      estCarryUsd: it._hasPriced ? it._usdSum : null,
      sharePct: promptTokenTurns > 0 ? Number(((it.carryTokenSteps / promptTokenTurns) * 100).toFixed(2)) : 0
    }))
    .sort((a, b) => b.carryTokenSteps - a.carryTokenSteps || a.id.localeCompare(b.id));
}

function buildModeSummary(params) {
  const wh = params.wouldHaveCounts || {};
  return {
    effective: String(params.modeInfo?.effective || 'coach'),
    wouldHave: {
      deny: nonNegInt(wh.deny),
      ask: nonNegInt(wh.ask),
      clamp: nonNegInt(wh.clamp),
      replace: nonNegInt(wh.replace)
    }
  };
}

function buildSessionMeta(params, parsed, turns, acc) {
  const rawTitle = params.sessionTitle || parsed.sessionTitle || '';
  return {
    idShort: String(params.sessionId || parsed.sessionId || 'session').slice(0, 12),
    client: String(params.harness || 'claude'),
    model: acc.lastModel || 'unknown',
    title: rawTitle ? acc.sanitize(rawTitle, 'title') : '',
    steps: turns.length,
    startedAt: turns[0]?.step?.createdAt || null
  };
}

function assembleCarryReport(params, parsed, turns, acc) {
  const card = acc.lastModel ? resolveModelRateCard({ model: acc.lastModel, promptTokens: acc.peakTokens }) : null;
  const capacityTokens = nonNegInt(card?.contextCeiling) || DEFAULT_CAPACITY_TOKENS;
  const compactionThresholdTokens = nonNegInt(card?.operationalSoftCeiling) || Math.round(capacityTokens * 0.8);
  const items = formatReportItems(acc.allItems, acc.promptTokenTurns);
  const matchSessionId = String(params.rawSessionId ?? params.sessionId ?? parsed.sessionId ?? '').trim();
  const v2 = buildSchemaV2Fields({
    turns,
    items,
    perStep: acc.perStep,
    peakTokens: acc.peakTokens,
    peakStep: acc.peakStep,
    promptTokenTurns: acc.promptTokenTurns,
    capacityTokens,
    matchSessionId,
    ledgerEntries: Array.isArray(params.ledgerEntries) ? params.ledgerEntries : [],
    fireEntries: Array.isArray(params.fireEntries) ? params.fireEntries : [],
    sanitize: acc.sanitize
  });

  return {
    schemaVersion: '2.0.0',
    burnoffVersion: String(params.burnoffVersion || '2.5.0'),
    session: buildSessionMeta(params, parsed, turns, acc),
    totals: {
      promptTokenTurns: acc.promptTokenTurns,
      estInputUsd: acc.pricedSteps > 0 ? acc.estInputUsdSum : null,
      estOutputUsd: acc.pricedSteps > 0 ? acc.estOutputUsdSum : null,
      coveragePct: acc.nonZeroSteps > 0 ? Number(((acc.pricedSteps / acc.nonZeroSteps) * 100).toFixed(1)) : 100
    },
    window: { capacityTokens, compactionThresholdTokens, peakTokens: acc.peakTokens, peakStep: acc.peakStep },
    items,
    perStep: acc.perStep,
    mode: buildModeSummary(params),
    ...v2,
    replayTips: params.replayTips ?? null,
    suggestion: null
  };
}

/**
 * Builds the pure §5.2 context carry-cost model from parsed Claude Code or Antigravity transcripts.
 * @param {{
 *   parsed?: Record<string, any>,
 *   harness?: string,
 *   sessionId?: string,
 *   rawSessionId?: string,
 *   sessionTitle?: string,
 *   burnoffVersion?: string,
 *   modeInfo?: { effective?: string },
 *   wouldHaveCounts?: { deny?: number, ask?: number, clamp?: number, replace?: number } | null,
 *   ledgerEntries?: Array<Record<string, any>>,
 *   fireEntries?: Array<Record<string, any>>,
 *   replayTips?: Record<string, any> | null,
 *   formatLabel?: ((text: string, kind: 'path' | 'cmd' | 'title') => string) | null
 * }} [params]
 */
export function buildCarryModel(params = {}) {
  const parsed = params.parsed && typeof params.parsed === 'object' ? params.parsed : {};
  const sanitize = typeof params.formatLabel === 'function' ? params.formatLabel : (t) => String(t || '');
  const turns = collectNormalizedTurns(parsed);
  const live = [];
  const itemState = { nextId: 0 };
  const acc = {
    sanitize,
    allItems: [],
    perStep: [],
    promptTokenTurns: 0,
    estInputUsdSum: 0,
    estOutputUsdSum: 0,
    pricedSteps: 0,
    nonZeroSteps: 0,
    peakTokens: 0,
    peakStep: 0,
    lastModel: ''
  };
  for (let t = 0; t < turns.length; t += 1) {
    const curr = turns[t];
    const billing = computeStepBilling(curr.step);
    if (billing.model) acc.lastModel = billing.model;
    reconcileStepItems(
      t,
      curr,
      t > 0 ? turns[t - 1] : null,
      billing.promptTokens,
      live,
      acc.allItems,
      sanitize,
      itemState
    );
    for (const item of live) {
      item.carriedSteps += 1;
      item.carryTokenSteps += item.estTokens;
      if (billing.priced && billing.promptTokens > 0) {
        item._usdSum += (item.estTokens / billing.promptTokens) * billing.inputUsd;
        item._hasPriced = true;
      }
    }
    acc.promptTokenTurns += billing.promptTokens;
    if (billing.promptTokens > 0 || billing.outputTokens > 0) acc.nonZeroSteps += 1;
    if (billing.priced) {
      acc.pricedSteps += 1;
      acc.estInputUsdSum += billing.inputUsd;
      acc.estOutputUsdSum += billing.outputUsd;
    }
    if (billing.promptTokens > acc.peakTokens || t === 0) {
      acc.peakTokens = billing.promptTokens;
      acc.peakStep = t;
    }
    acc.perStep.push({
      step: t,
      promptTokens: billing.promptTokens,
      outputTokens: billing.outputTokens,
      estInputUsd: billing.priced ? billing.inputUsd : null,
      hadCompactionBefore: Boolean(curr.compacted),
      itemIds: live.map((x) => x.id)
    });
  }
  while (live.length > 0) {
    const rem = live.pop();
    rem.leftStep = Math.max(0, turns.length - 1);
    acc.allItems.push(rem);
  }
  return assembleCarryReport(params, parsed, turns, acc);
}

export default { CARRY_CATEGORIES, formatToolCallLabel, buildCarryModel };
