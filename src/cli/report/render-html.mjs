/**
 * @file src/cli/report/render-html.mjs
 * Pure self-contained HTML renderer for `burnoff report` (strict CSP, zero external URLs, zero fs/process).
 */

const CATEGORY_META = Object.freeze([
  { key: 'baseline', label: 'Baseline', tag: 'SYS', cls: 'cat-base' },
  { key: 'file_read', label: 'File reads', tag: 'READ', cls: 'cat-read' },
  { key: 'tool_output', label: 'Tool output', tag: 'TOOL', cls: 'cat-tool' },
  { key: 'conversation', label: 'Conversation', tag: 'CONV', cls: 'cat-conv' },
  { key: 'compaction_summary', label: 'Compaction summary', tag: 'CMP', cls: 'cat-cmp' },
  { key: 'unattributed', label: 'Unattributed', tag: 'MISC', cls: 'cat-misc' }
]);

const META_BY_KEY = new Map(CATEGORY_META.map((m) => [m.key, m]));
const COLS = 10;

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeJsonForHtmlScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function fmtTokens(n) {
  const v = Math.max(0, Math.round(Number(n || 0)));
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
}

function fmtUsd(usd) {
  if (usd === null || usd === undefined || !Number.isFinite(Number(usd))) return 'unpriced';
  return `$${Number(usd).toFixed(Number(usd) >= 0.01 ? 2 : 4)}`;
}

/**
 * Groups carried items by `(category, label)` across compactions (Option C) and returns the top N.
 * @param {Array<Record<string, any>>} [items]
 * @param {number} [limit]
 */
export function groupTopCarryItems(items = [], limit = 5) {
  const byKey = new Map();
  let totalTurns = 0;
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    totalTurns += Number(it.carryTokenSteps || 0);
    const key = `${it.category}\u0000${it.label}`;
    let grp = byKey.get(key);
    if (!grp) {
      grp = {
        category: it.category,
        label: it.label,
        estTokensSum: 0,
        occurrences: 0,
        carriedSteps: 0,
        carryTokenSteps: 0,
        estCarryUsd: null,
        _usdAcc: 0,
        _hasUsd: false
      };
      byKey.set(key, grp);
    }
    grp.estTokensSum += Number(it.estTokens || 0);
    grp.occurrences += 1;
    grp.carriedSteps += Number(it.carriedSteps || 0);
    grp.carryTokenSteps += Number(it.carryTokenSteps || 0);
    if (it.estCarryUsd !== null && it.estCarryUsd !== undefined && Number.isFinite(Number(it.estCarryUsd))) {
      grp._usdAcc += Number(it.estCarryUsd);
      grp._hasUsd = true;
    }
  }
  return [...byKey.values()]
    .map((g) => ({
      category: g.category,
      label: g.label,
      avgTokensEst: g.occurrences > 0 ? Math.round(g.estTokensSum / g.occurrences) : 0,
      occurrences: g.occurrences,
      carriedSteps: g.carriedSteps,
      carryTokenSteps: g.carryTokenSteps,
      estCarryUsd: g._hasUsd ? g._usdAcc : null,
      sharePct: totalTurns > 0 ? Number(((g.carryTokenSteps / totalTurns) * 100).toFixed(1)) : 0
    }))
    .sort((a, b) => b.carryTokenSteps - a.carryTokenSteps || a.label.localeCompare(b.label))
    .slice(0, Math.max(1, limit));
}

function buildPeakWellCellsHtml(model) {
  const cap = Math.max(1000, Number(model.window?.capacityTokens || 200_000));
  const cellTok = Math.max(100, Math.ceil(cap / 100));
  const totalCells = Math.max(COLS, Math.ceil(cap / cellTok));
  const rows = Math.ceil(totalCells / COLS);
  const compRowFromBottom = Math.min(
    rows,
    Math.max(1, Math.round((Number(model.window?.compactionThresholdTokens || cap * 0.8) / cap) * rows))
  );
  const peakIdx = Math.max(0, Number(model.window?.peakStep || 0));
  const peakStep = model.perStep?.[peakIdx];
  const byId = new Map((model.items || []).map((it) => [it.id, it]));

  const arrived = [];
  for (const id of peakStep?.itemIds || []) {
    const it = byId.get(id);
    if (!it || it.estTokens <= 0) continue;
    const count = Math.max(1, Math.round(it.estTokens / cellTok));
    for (let k = 0; k < count && arrived.length < rows * COLS; k += 1) {
      arrived.push(it);
    }
  }

  const cells = [];
  for (let r = rows - 1; r >= 0; r -= 1) {
    const isThreshold = r + 1 === compRowFromBottom;
    for (let c = 0; c < COLS; c += 1) {
      const idx = r * COLS + c;
      const item = arrived[idx];
      const meta = item ? META_BY_KEY.get(item.category) || CATEGORY_META[5] : null;
      const cls = ['cell', meta ? meta.cls : 'empty', isThreshold ? 'cmp-line' : ''].filter(Boolean).join(' ');
      const title = item ? `${item.label} (~${fmtTokens(item.estTokens)} est. tok)` : 'Unused capacity';
      cells.push(`<div class="${cls}" title="${escapeHtml(title)}"></div>`);
    }
  }
  return { html: cells.join(''), cellTok, rows };
}

function buildCoachSummaryLine(model) {
  if (model.suggestion) return '';
  if (model.mode?.effective !== 'coach') return '';
  const wh = model.mode?.wouldHave || {};
  const parts = [];
  if (wh.deny > 0) parts.push(`blocked ${wh.deny} action(s)`);
  if (wh.ask > 0) parts.push(`prompted on ${wh.ask} action(s)`);
  if (wh.clamp > 0) parts.push(`clamped ${wh.clamp} read(s)`);
  if (wh.replace > 0) parts.push(`compressed ${wh.replace} output(s)`);
  if (parts.length === 0) return '';
  return `<p class="notice" id="coach-summary">Auto mode would have ${escapeHtml(parts.join(', '))}.</p>`;
}

function buildLegendHtml() {
  return CATEGORY_META.map(
    (m) =>
      `<span class="leg-item"><span class="swatch ${m.cls}"></span><span>${escapeHtml(m.label)} (${m.tag})</span></span>`
  ).join('');
}

function buildTopTableRows(items) {
  if (items.length === 0) return '<tr><td colspan="5">No context items recorded.</td></tr>';
  return items
    .map((it) => {
      const meta = META_BY_KEY.get(it.category) || CATEGORY_META[5];
      const countTag = it.occurrences > 1 ? ` ×${it.occurrences}` : '';
      return `<tr><td>${escapeHtml(it.label)}${countTag}</td><td>${escapeHtml(meta.label)}</td><td>~${escapeHtml(fmtTokens(it.avgTokensEst))} est.</td><td>${it.carriedSteps}</td><td>${escapeHtml(fmtUsd(it.estCarryUsd))} est. (${it.sharePct}%)</td></tr>`;
    })
    .join('');
}

function buildReportCss() {
  return `:root{--bg:#f8fafc;--fg:#0f172a;--card:#fff;--mut:#64748b;--bd:#cbd5e1;--base:#475569;--read:#2563eb;--tool:#d97706;--conv:#059669;--cmp:#7c3aed;--misc:#94a3b8;--empty:#e2e8f0}
@media(prefers-color-scheme:dark){:root{--bg:#0b1120;--fg:#e2e8f0;--card:#111827;--mut:#94a3b8;--bd:#334155;--empty:#1e293b}}
*{box-sizing:border-box}body{margin:0;padding:16px;font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--fg)}
.wrap{max-width:960px;margin:0 auto;display:grid;gap:12px}.hdr,.panel{background:var(--card);border:1px solid var(--bd);border-radius:8px;padding:12px}
.hdr h1{margin:0 0 4px;font-size:16px}.meta{color:var(--mut);font-size:12px;display:flex;flex-wrap:wrap;gap:12px}
.well-wrap{display:flex;gap:16px;align-items:flex-end;flex-wrap:wrap}.well{display:grid;grid-template-columns:repeat(10,20px);gap:2px;padding:6px;border:1px solid var(--bd);border-radius:6px;background:var(--bg)}
.cell{width:20px;height:12px;border-radius:2px}.cell.empty{background:var(--empty)}.cell.cmp-line{box-shadow:inset 0 2px 0 #ef4444}
.cat-base{background:var(--base)}.cat-read{background:var(--read)}.cat-tool{background:var(--tool)}.cat-conv{background:var(--conv)}.cat-cmp{background:var(--cmp)}.cat-misc{background:var(--misc)}
.scrub{flex:1;min-width:220px}.scrub input{width:100%}.legend{display:flex;flex-wrap:wrap;gap:10px;font-size:12px}
.leg-item{display:inline-flex;align-items:center;gap:5px}.swatch{width:12px;height:12px;border-radius:2px;display:inline-block}
table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--bd)}
.notice{margin:0;padding:8px 10px;border-left:3px solid var(--read);background:var(--card);border-radius:4px}
footer{color:var(--mut);font-size:12px}`;
}

function buildScrubberScript() {
  return `(function(){
var el=document.getElementById('burnoff-report-data');if(!el)return;
var data=JSON.parse(el.textContent);var scrub=document.getElementById('step-scrubber');
var well=document.getElementById('context-well');var lbl=document.getElementById('step-label');
if(!scrub||!well||!data.perStep||!data.perStep.length)return;
var byId={};(data.items||[]).forEach(function(it){byId[it.id]=it;});
var clsMap={baseline:'cat-base',file_read:'cat-read',tool_output:'cat-tool',conversation:'cat-conv',compaction_summary:'cat-cmp',unattributed:'cat-misc'};
var cap=Math.max(1000,(data.window&&data.window.capacityTokens)||200000);
var cellTok=Math.max(100,Math.ceil(cap/100));var rows=Math.ceil(Math.max(10,Math.ceil(cap/cellTok))/10);
var compRow=Math.min(rows,Math.max(1,Math.round((((data.window&&data.window.compactionThresholdTokens)||cap*0.8)/cap)*rows)));
function renderStep(idx){
  var ps=data.perStep[idx];if(!ps)return;
  if(lbl)lbl.textContent='Step '+(idx+1)+'/'+data.perStep.length+': '+ps.promptTokens+' tok'+(ps.hadCompactionBefore?' (post-compaction)':'');
  var arr=[];(ps.itemIds||[]).forEach(function(id){var it=byId[id];if(!it||it.estTokens<=0)return;var n=Math.max(1,Math.round(it.estTokens/cellTok));for(var k=0;k<n&&arr.length<rows*10;k++)arr.push(it);});
  while(well.firstChild)well.removeChild(well.firstChild);
  for(var r=rows-1;r>=0;r--){for(var c=0;c<10;c++){var d=document.createElement('div');var it=arr[r*10+c];d.className='cell '+(it?(clsMap[it.category]||'cat-misc'):'empty')+(r+1===compRow?' cmp-line':'');d.title=it?it.label:'Unused';well.appendChild(d);}}
}
scrub.addEventListener('input',function(){renderStep(Number(scrub.value)||0);});
})();`;
}

/**
 * Renders a self-contained single-file HTML context carry-cost report.
 * @param {Record<string, any>} model
 * @returns {string}
 */
export function renderCarryReportHtml(model) {
  const s = model.session || {};
  const t = model.totals || {};
  const w = model.window || {};
  const well = buildPeakWellCellsHtml(model);
  const topRows = buildTopTableRows(groupTopCarryItems(model.items || [], 5));
  const maxStep = Math.max(0, (model.perStep?.length || 1) - 1);
  const peakIdx = Math.min(maxStep, Math.max(0, Number(w.peakStep || 0)));
  const totalCost =
    t.estInputUsd === null ? 'unpriced' : `${fmtUsd(Number(t.estInputUsd || 0) + Number(t.estOutputUsd || 0))} est.`;
  const titleText = s.title ? ` — ${s.title}` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src 'none'; font-src 'none';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Burnoff Context Report (${escapeHtml(s.idShort || 'session')})</title>
<style>${buildReportCss()}</style>
</head>
<body>
<main class="wrap">
<header class="hdr">
  <h1>Session ${escapeHtml(s.idShort || 'session')}${escapeHtml(titleText)}</h1>
  <div class="meta">
    <span>Client: ${escapeHtml(s.client || 'claude')}</span>
    <span>Model: ${escapeHtml(s.model || 'unknown')}</span>
    <span>Steps: ${Number(s.steps || 0)}</span>
    <span>Cost: ${escapeHtml(totalCost)}</span>
    <span>Mode: ${escapeHtml(model.mode?.effective || 'coach')}</span>
  </div>
</header>
<section class="panel">
  <div class="well-wrap">
    <div id="context-well" class="well" aria-label="Context window usage grid">${well.html}</div>
    <div class="scrub">
      <div id="step-label">Peak step ${peakIdx + 1}/${Math.max(1, model.perStep?.length || 0)}: ${escapeHtml(fmtTokens(w.peakTokens || 0))} tok (${escapeHtml(fmtTokens(well.cellTok))}/cell, red line = compaction threshold)</div>
      <input id="step-scrubber" type="range" min="0" max="${maxStep}" value="${peakIdx}" aria-label="Scrub conversation steps">
    </div>
  </div>
</section>
<section class="panel legend">${buildLegendHtml()}</section>
<section class="panel">
  <table>
    <thead><tr><th>Item (grouped)</th><th>Category</th><th>Est. size</th><th>Carried steps</th><th>Est. carry cost (share)</th></tr></thead>
    <tbody>${topRows}</tbody>
  </table>
</section>
${buildCoachSummaryLine(model)}
<footer>Sizes are estimates calibrated to billed usage. Generated locally by Burnoff ${escapeHtml(model.burnoffVersion || '2.4.3')}. Nothing was uploaded.</footer>
</main>
<script id="burnoff-report-data" type="application/json">${escapeJsonForHtmlScript(model)}</script>
<script>${buildScrubberScript()}</script>
</body>
</html>`;
}

export default { escapeHtml, escapeJsonForHtmlScript, groupTopCarryItems, renderCarryReportHtml };
