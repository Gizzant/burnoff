/**
 * @file src/cli/report/render-chart.mjs
 * Tufte/Few SVG line chart renderer for `burnoff report`.
 */

import { buildComparisonSeries, downsampleSeries } from './carry-model.mjs';

const PLOT = { left: 60, right: 920, top: 30, bottom: 230, w: 860, h: 200 };

export function fmtTick(n) {
  const v = Math.max(0, Math.round(Number(n || 0)));
  if (v === 0) return '0';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (v >= 1_000) return `${Math.round(v / 1_000)}k`;
  return String(v);
}

function niceStep(maxVal) {
  if (maxVal <= 0) return 1000;
  const raw = maxVal / 2.6;
  const mag = 10 ** Math.floor(Math.log10(raw));
  for (const mult of [1, 2, 2.5, 5, 10]) {
    if (mult * mag >= raw) return mult * mag;
  }
  return 10 * mag;
}

function computeYScale(maxVal) {
  const step = niceStep(Math.max(1000, maxVal));
  const ticks = [0];
  for (let i = 1; i <= 3; i += 1) {
    const t = Math.round(step * i);
    ticks.push(t);
    if (t >= maxVal * 1.05 && i >= 2) break;
  }
  const yMax = Math.max(maxVal * 1.08, ticks[ticks.length - 1]);
  return { ticks, yMax };
}

function toX(stepIdx, totalSteps) {
  if (totalSteps <= 1) return PLOT.left;
  return PLOT.left + (stepIdx / (totalSteps - 1)) * PLOT.w;
}

function toY(tokens, yMax) {
  if (yMax <= 0) return PLOT.bottom;
  return PLOT.bottom - (Math.max(0, tokens) / yMax) * PLOT.h;
}

function buildPointsAttr(series, field, totalSteps, yMax) {
  return series.map((pt) => `${toX(pt.step, totalSteps).toFixed(1)},${toY(pt[field], yMax).toFixed(1)}`).join(' ');
}

function buildPeakLabels(ctx) {
  const { model, mode, peakPt, yMax, totalSteps, cmpStep, postCmpTokens, fmtNum, esc } = ctx;
  const px = toX(peakPt.step, totalSteps);
  const py = toY(peakPt.promptTokens, yMax);
  const hasAutoPeak = mode === 'auto' && model.saved?.tokensKeptOut > 0 && model.facts?.peakWithoutBurnoff > 0;
  const topY = hasAutoPeak ? toY(model.facts.peakWithoutBurnoff, yMax) : py;
  const placeLeft = px > 540;
  const lx = placeLeft ? px - 14 : px + 14;
  const anchor = placeLeft ? ' text-anchor="end"' : '';
  const baseY = Math.max(44, Math.min(175, topY - 10));
  const peakStepNum = peakPt.step + 1;
  const lines = [];

  if (hasAutoPeak) {
    lines.push(
      `<text class="peak-lbl" x="${lx.toFixed(1)}" y="${baseY}"${anchor} font-size="13" fill="var(--accent)">Without Burnoff: ${esc(fmtNum(model.facts.peakWithoutBurnoff))}</text>`
    );
    lines.push(
      `<text class="peak-lbl" x="${lx.toFixed(1)}" y="${baseY + 19}"${anchor} font-size="13" font-weight="600" fill="var(--text)">With Burnoff: ${esc(fmtNum(peakPt.promptTokens))} at the fullest, step ${peakStepNum}</text>`
    );
  } else if (mode === 'coach' && model.tips?.tokensKeptOut > 0 && model.facts?.peakIfTipsApplied !== undefined) {
    lines.push(
      `<text class="peak-lbl" x="${lx.toFixed(1)}" y="${baseY}"${anchor} font-size="13" font-weight="600" fill="var(--text)">This session: ${esc(fmtNum(peakPt.promptTokens))} at the fullest, step ${peakStepNum}</text>`
    );
    lines.push(
      `<text class="peak-lbl" x="${lx.toFixed(1)}" y="${baseY + 19}"${anchor} font-size="13" fill="var(--accent)">If the tips had been applied: ${esc(fmtNum(model.facts.peakIfTipsApplied))}</text>`
    );
  } else {
    lines.push(
      `<text class="peak-lbl" x="${lx.toFixed(1)}" y="${baseY}"${anchor} font-size="13" font-weight="600" fill="var(--text)">Fullest: ${esc(fmtNum(peakPt.promptTokens))} tokens at step ${peakStepNum}</text>`
    );
  }
  if (cmpStep !== null && postCmpTokens > 0) {
    const dropY = baseY + lines.length * 19;
    lines.push(
      `<text class="peak-lbl" x="${lx.toFixed(1)}" y="${dropY}"${anchor} font-size="13" fill="var(--muted)">Then compaction cut it to about ${esc(fmtNum(postCmpTokens))}.</text>`
    );
  }
  return lines.join('');
}

function buildMarkersSvg(mode, model, fullSeries, totalSteps, yMax, peakPt) {
  if (mode === 'auto' && model.saved?.tokensKeptOut > 0) {
    const dots = (model.saved.events || [])
      .filter((ev) => ev.tokens > 0 && fullSeries[ev.step])
      .map(
        (ev) =>
          `<circle cx="${toX(ev.step, totalSteps).toFixed(1)}" cy="${toY(fullSeries[ev.step].promptTokens, yMax).toFixed(1)}" r="5"></circle>`
      );
    return `<g fill="var(--accent)" stroke="var(--bg)" stroke-width="1.5">${dots.join('')}</g>`;
  }
  if (mode === 'coach' && model.tips?.tokensKeptOut > 0) {
    const rings = (model.tips.events || [])
      .filter((ev) => fullSeries[ev.step])
      .map(
        (ev) =>
          `<circle cx="${toX(ev.step, totalSteps).toFixed(1)}" cy="${toY(fullSeries[ev.step].promptTokens, yMax).toFixed(1)}" r="5"></circle>`
      );
    return `<g fill="var(--bg)" stroke="var(--accent)" stroke-width="2">${rings.join('')}</g>`;
  }
  return `<circle cx="${toX(peakPt.step, totalSteps).toFixed(1)}" cy="${toY(peakPt.promptTokens, yMax).toFixed(1)}" r="4" fill="var(--text)"></circle>`;
}

function buildGridAndTicks(ticks, yMax, cmpIndices, totalSteps, esc) {
  const gridLines = ticks
    .map((t, idx) => {
      const y = toY(t, yMax).toFixed(1);
      const stroke = idx === 0 ? 'var(--rule)' : 'var(--hairline)';
      return `<line x1="${PLOT.left}" y1="${y}" x2="${PLOT.right}" y2="${y}" stroke="${stroke}" stroke-width="1"></line><text x="52" y="${(Number(y) + 4).toFixed(1)}" text-anchor="end" font-size="12" fill="var(--muted)">${esc(fmtTick(t))}</text>`;
    })
    .join('');
  const cmpTicks = cmpIndices
    .map((idx) => {
      const cx = toX(idx, totalSteps);
      return cx > PLOT.left + 44 && cx < PLOT.right - 36
        ? `<text x="${cx.toFixed(1)}" y="250" text-anchor="middle" font-size="12" fill="var(--muted)">${idx + 1}</text>`
        : '';
    })
    .join('');
  return { gridLines, cmpTicks };
}

function buildChartAria(totalSteps, peakPt, showAutoCmp, showCoachCmp, facts, fmtNum) {
  let ariaExtra = '';
  if (showAutoCmp && facts?.peakWithoutBurnoff) {
    ariaExtra = ` Without Burnoff it would have peaked at ${fmtNum(facts.peakWithoutBurnoff)}.`;
  } else if (showCoachCmp && facts?.peakIfTipsApplied !== undefined) {
    ariaExtra = ` With tips applied it would have peaked at ${fmtNum(facts.peakIfTipsApplied)}.`;
  }
  return `Line chart of context size over ${totalSteps} steps. It reaches ${fmtNum(peakPt.promptTokens)} tokens at step ${peakPt.step + 1}.${ariaExtra}`;
}

/**
 * Renders the Tufte/Few context-size SVG chart for `auto`, `coach`, or `off`.
 * @param {Record<string, any>} model
 * @param {'auto' | 'coach' | 'off'} mode
 * @param {(n: number) => string} fmtNum
 * @param {(s: string) => string} esc
 */
export function renderContextChartSvg(model, mode, fmtNum, esc) {
  const perStep = Array.isArray(model.perStep) ? model.perStep : [];
  const totalSteps = perStep.length;
  const fullSeries = buildComparisonSeries(perStep, model.saved, model.tips);
  const series = downsampleSeries(
    fullSeries.map((pt, i) => ({ ...pt, hadCompactionBefore: Boolean(perStep[i]?.hadCompactionBefore) })),
    240
  );
  const showAutoCmp = mode === 'auto' && (model.saved?.tokensKeptOut || 0) > 0;
  const showCoachCmp = mode === 'coach' && (model.tips?.tokensKeptOut || 0) > 0;
  const maxCmp = showAutoCmp ? model.facts?.peakWithoutBurnoff || 0 : 0;
  const { ticks, yMax } = computeYScale(Math.max(model.facts?.peakTokens || 0, maxCmp));

  let peakPt = fullSeries[0] || { step: 0, promptTokens: 0 };
  for (const pt of fullSeries) {
    if (pt.promptTokens > peakPt.promptTokens) peakPt = pt;
  }
  const cmpIndices = perStep.map((ps, i) => (ps.hadCompactionBefore ? i : -1)).filter((i) => i > 0);
  const firstCmp = cmpIndices.length > 0 ? cmpIndices[0] : null;
  const postCmpTokens = firstCmp !== null ? perStep[firstCmp]?.promptTokens || 0 : 0;
  const { gridLines, cmpTicks } = buildGridAndTicks(ticks, yMax, cmpIndices, totalSteps, esc);

  const cmpField = showAutoCmp ? 'withoutBurnoff' : showCoachCmp ? 'ifTipsApplied' : null;
  const cmpLine = cmpField
    ? `<polyline fill="none" stroke="var(--accent)" stroke-width="1.5" stroke-dasharray="5 4" points="${buildPointsAttr(series, cmpField, totalSteps, yMax)}"></polyline>`
    : '';
  const mainLine = `<polyline fill="none" stroke="var(--text)" stroke-width="2" points="${buildPointsAttr(series, 'promptTokens', totalSteps, yMax)}"></polyline>`;
  const markers = buildMarkersSvg(mode, model, fullSeries, totalSteps, yMax, peakPt);
  const labels = buildPeakLabels({
    model,
    mode,
    peakPt,
    yMax,
    totalSteps,
    cmpStep: firstCmp,
    postCmpTokens,
    fmtNum,
    esc
  });
  const aria = buildChartAria(totalSteps, peakPt, showAutoCmp, showCoachCmp, model.facts, fmtNum);

  return `<svg viewBox="0 0 960 260" role="img" aria-label="${esc(aria)}">${gridLines}<text x="63" y="250" font-size="12" fill="var(--muted)">Step 1</text>${cmpTicks}<text x="${PLOT.right}" y="250" text-anchor="end" font-size="12" fill="var(--muted)">${totalSteps}</text>${cmpLine}${mainLine}${markers}${labels}</svg>`;
}
