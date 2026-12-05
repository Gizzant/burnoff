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

function allocateWellCells(step, byId, cellTok, maxCells) {
  const live = [];
  let sumTok = 0;
  for (const id of step?.itemIds || []) {
    const it = byId.get(id);
    if (it && it.estTokens > 0) {
      live.push(it);
      sumTok += it.estTokens;
    }
  }
  const promptTok = Number(step?.promptTokens ?? sumTok);
  const targetCells = promptTok > 0 ? Math.min(maxCells, Math.max(1, Math.round(promptTok / cellTok))) : 0;
  if (targetCells === 0 || live.length === 0 || sumTok <= 0) return [];
  const exact = live.map((it) => (targetCells * it.estTokens) / sumTok);
  const counts = exact.map((v) => Math.floor(v));
  const rem = targetCells - counts.reduce((s, c) => s + c, 0);
  const order = exact.map((v, i) => ({ i, f: v - counts[i] })).sort((a, b) => b.f - a.f || a.i - b.i);
  for (let k = 0; k < rem; k += 1) counts[order[k % order.length].i] += 1;
  const cells = [];
  for (let i = 0; i < live.length; i += 1) {
    for (let c = 0; c < counts[i] && cells.length < maxCells; c += 1) cells.push(live[i]);
  }
  return cells;
}

function buildPeakWellCellsHtml(model) {
  const cap = Math.max(1000, Number(model.window?.capacityTokens || 200_000));
  const softCap = Math.max(1000, Number(model.window?.compactionThresholdTokens || cap * 0.8));
  const cellTok = Math.max(100, Math.ceil(cap / 100));
  const rows = Math.ceil(Math.max(COLS, Math.ceil(cap / cellTok)) / COLS);
  const maxCells = rows * COLS;
  const peakIdx = Math.max(0, Number(model.window?.peakStep || 0));
  const byId = new Map((model.items || []).map((it) => [it.id, it]));
  const arrived = allocateWellCells(model.perStep?.[peakIdx], byId, cellTok, maxCells);
  const cells = [];
  for (let r = rows - 1; r >= 0; r -= 1) {
    for (let c = 0; c < COLS; c += 1) {
      const idx = r * COLS + c;
      const item = arrived[idx];
      const meta = item ? META_BY_KEY.get(item.category) || CATEGORY_META[5] : null;
      const cls = ['cell', meta ? meta.cls : 'empty'].join(' ');
      const title = item ? `${item.label} (~${fmtTokens(item.estTokens)} est. tok)` : 'Unused capacity';
      const dataAttr = item ? ` data-id="${escapeHtml(item.id)}"` : '';
      cells.push(`<div class="${cls}"${dataAttr} title="${escapeHtml(title)}"></div>`);
    }
  }
  const compPct = Math.min(96, Math.max(4, Math.round((softCap / cap) * 100)));
  return { html: cells.join(''), cellTok, compPct, cap, softCap, rows };
}

function buildBreakdownHtml(step, byId) {
  const sums = new Map();
  for (const id of step?.itemIds || []) {
    const it = byId.get(id);
    if (it && it.estTokens > 0) sums.set(it.category, (sums.get(it.category) || 0) + it.estTokens);
  }
  return CATEGORY_META.filter((m) => (sums.get(m.key) || 0) > 0)
    .map(
      (m) =>
        `<span class="chip"><span class="dot ${m.cls}"></span>${escapeHtml(m.label)}: ${escapeHtml(fmtTokens(sums.get(m.key)))}</span>`
    )
    .join('');
}

function buildKpiCardsHtml(model, cap, softCap) {
  const s = model.session || {};
  const t = model.totals || {};
  const w = model.window || {};
  const totalUsd =
    t.estInputUsd === null ? 'unpriced' : `${fmtUsd(Number(t.estInputUsd || 0) + Number(t.estOutputUsd || 0))} est.`;
  const subCost =
    t.estInputUsd === null
      ? `${t.coveragePct ?? 0}% priced`
      : `In ${fmtUsd(t.estInputUsd)} / Out ${fmtUsd(t.estOutputUsd)}`;
  const peakPct = Math.round((Number(w.peakTokens || 0) / cap) * 1000) / 10;
  const cmpCount = (model.perStep || []).filter((ps) => ps.hadCompactionBefore).length;
  const cards = [
    ['Estimated Cost', totalUsd, subCost],
    [
      'Peak Context',
      `${fmtTokens(w.peakTokens || 0)} (${peakPct}%)`,
      `Step ${Number(w.peakStep || 0) + 1} of ${Math.max(1, Number(s.steps || 0))} · ${fmtTokens(cap)} cap`
    ],
    ['Cumulative Carry', fmtTokens(t.promptTokenTurns || 0), `Billed input token-turns`],
    ['Compactions', String(cmpCount), `Soft ceiling ${fmtTokens(softCap)}`]
  ];
  return cards
    .map(
      ([lbl, val, sub]) =>
        `<div class="kpi"><div class="kpi-l">${escapeHtml(lbl)}</div><div class="kpi-v">${escapeHtml(val)}</div><div class="kpi-s">${escapeHtml(sub)}</div></div>`
    )
    .join('');
}

function buildCoachSummaryLine(model) {
  if (model.suggestion || model.mode?.effective !== 'coach') return '';
  const wh = model.mode?.wouldHave || {};
  const parts = [];
  if (wh.deny > 0) parts.push(`blocked ${wh.deny} action(s)`);
  if (wh.ask > 0) parts.push(`prompted on ${wh.ask} action(s)`);
  if (wh.clamp > 0) parts.push(`clamped ${wh.clamp} read(s)`);
  if (wh.replace > 0) parts.push(`compressed ${wh.replace} output(s)`);
  if (parts.length === 0) return '';
  return `<p class="notice" id="coach-summary">Auto mode would have ${escapeHtml(parts.join(', '))}.</p>`;
}

function buildTopTableRows(items) {
  if (items.length === 0) return '<tr><td colspan="5">No context items recorded.</td></tr>';
  return items
    .map((it) => {
      const meta = META_BY_KEY.get(it.category) || CATEGORY_META[5];
      const countTag = it.occurrences > 1 ? ` ×${it.occurrences}` : '';
      const barW = Math.min(100, Math.max(2, Math.round(it.sharePct)));
      return `<tr><td class="lbl-col"><span class="mono">${escapeHtml(it.label)}${countTag}</span></td><td><span class="pill"><span class="dot ${meta.cls}"></span>${escapeHtml(meta.label)}</span></td><td class="num">~${escapeHtml(fmtTokens(it.avgTokensEst))} est.</td><td class="num">${it.carriedSteps}</td><td class="num"><div>${escapeHtml(fmtUsd(it.estCarryUsd))} est. <span class="mut">(${it.sharePct}%)</span></div><div class="bar-bg"><div class="bar-fg ${meta.cls}" style="width:${barW}%"></div></div></td></tr>`;
    })
    .join('');
}

function buildReportCss() {
  return `:root{--bg:#f8fafc;--fg:#0f172a;--card:#fff;--mut:#64748b;--bd:#e2e8f0;--pill:#f1f5f9;--base:#475569;--read:#2563eb;--tool:#d97706;--conv:#059669;--cmp:#7c3aed;--misc:#94a3b8;--empty:#e2e8f0}
@media(prefers-color-scheme:dark){:root{--bg:#0b1120;--fg:#e2e8f0;--card:#111827;--mut:#94a3b8;--bd:#1e293b;--pill:#1e293b;--empty:#1e293b}}
*{box-sizing:border-box}body{margin:0;padding:20px;font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--fg)}
.wrap{max-width:980px;margin:0 auto;display:grid;gap:14px}.hdr,.panel{background:var(--card);border:1px solid var(--bd);border-radius:10px;padding:16px}
.hdr-top{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap}.hdr h1{margin:0;font-size:17px;line-height:1.3}
.badges{display:flex;gap:6px;flex-wrap:wrap}.pill{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;background:var(--pill);font-size:12px;font-weight:500;white-space:nowrap}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px}.kpi{background:var(--card);border:1px solid var(--bd);border-radius:10px;padding:12px 14px}
.kpi-l{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--mut)}.kpi-v{font-size:20px;font-weight:700;margin:2px 0}.kpi-s{font-size:12px;color:var(--mut)}
.sec-h{margin:0 0 2px;font-size:15px}.sec-s{margin:0 0 12px;font-size:12px;color:var(--mut)}
.well-wrap{display:flex;gap:20px;align-items:flex-start;flex-wrap:wrap}.well-box{position:relative;padding:8px;border:1px solid var(--bd);border-radius:8px;background:var(--bg)}
.well{display:grid;grid-template-columns:repeat(10,24px);gap:3px}.cell{width:24px;height:14px;border-radius:3px;transition:transform .08s}.cell[data-id]{cursor:pointer}.cell[data-id]:hover{transform:scale(1.12);outline:2px solid var(--fg)}
.cell.empty{background:var(--empty)}.cmp-line{position:absolute;left:4px;right:4px;border-top:2px dashed #ef4444;pointer-events:none}
.cmp-tag{position:absolute;right:0;top:-17px;font-size:10px;font-weight:600;padding:1px 5px;border-radius:4px;background:#ef4444;color:#fff}
.cat-base{background:var(--base)}.cat-read{background:var(--read)}.cat-tool{background:var(--tool)}.cat-conv{background:var(--conv)}.cat-cmp{background:var(--cmp)}.cat-misc{background:var(--misc)}
.scrub{flex:1;min-width:260px;display:grid;gap:10px}.step-top{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}
.step-hl{font-weight:600;font-size:14px;font-variant-numeric:tabular-nums}.btns{display:flex;gap:6px;flex-wrap:wrap}
button{border:1px solid var(--bd);background:var(--pill);color:var(--fg);padding:4px 9px;border-radius:6px;font:12px inherit;cursor:pointer}button:hover{filter:brightness(.95)}
.scrub input[type=range]{width:100%;accent-color:var(--read)}.chips{display:flex;flex-wrap:wrap;gap:6px}
.chip{display:inline-flex;align-items:center;gap:5px;padding:3px 8px;border-radius:6px;background:var(--pill);font-size:12px}
.dot{width:9px;height:9px;border-radius:2px;display:inline-block;flex-shrink:0}
.inspector{padding:8px 10px;border:1px dashed var(--bd);border-radius:6px;font-size:12px;color:var(--mut);min-height:34px}
.legend{display:flex;flex-wrap:wrap;gap:12px;font-size:12px;margin-top:12px;padding-top:10px;border-top:1px solid var(--bd)}
.leg-item{display:inline-flex;align-items:center;gap:6px}.swatch{width:12px;height:12px;border-radius:3px;display:inline-block}
table{width:100%;border-collapse:collapse;font-size:13px}th,td{padding:8px;border-bottom:1px solid var(--bd);vertical-align:middle}
th{text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.03em;color:var(--mut)}th.num,td.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.lbl-col{max-width:340px;word-break:break-word}.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px}.mut{color:var(--mut)}
.bar-bg{width:90px;height:4px;background:var(--bd);border-radius:2px;margin-left:auto;margin-top:4px;overflow:hidden}.bar-fg{height:100%}
.notice{margin:0;padding:10px 12px;border-left:3px solid var(--read);background:var(--card);border-radius:6px}footer{color:var(--mut);font-size:12px}`;
}

function buildScrubberScript() {
  return `(function(){
var el=document.getElementById('burnoff-report-data');if(!el)return;
var data=JSON.parse(el.textContent);var scrub=document.getElementById('step-scrubber');
var well=document.getElementById('context-well');var lbl=document.getElementById('step-label');
var chips=document.getElementById('step-breakdown');var insp=document.getElementById('cell-inspector');
if(!scrub||!well||!data.perStep||!data.perStep.length)return;
var byId={};(data.items||[]).forEach(function(it){byId[it.id]=it;});
var meta=[['baseline','Baseline','cat-base'],['file_read','File reads','cat-read'],['tool_output','Tool output','cat-tool'],['conversation','Conversation','cat-conv'],['compaction_summary','Compaction summary','cat-cmp'],['unattributed','Unattributed','cat-misc']];
var clsMap={},lblMap={};meta.forEach(function(m){clsMap[m[0]]=m[2];lblMap[m[0]]=m[1];});
var cap=Math.max(1000,(data.window&&data.window.capacityTokens)||200000);
var peakIdx=Math.max(0,(data.window&&data.window.peakStep)||0);
var cellTok=Math.max(100,Math.ceil(cap/100));var rows=Math.ceil(Math.max(10,Math.ceil(cap/cellTok))/10);var maxC=rows*10;
var cmpSteps=[];data.perStep.forEach(function(ps,i){if(ps.hadCompactionBefore)cmpSteps.push(i);});
var cmpBtn=document.getElementById('btn-cmp');if(cmpBtn&&cmpSteps.length===0)cmpBtn.hidden=true;
function fmt(n){var v=Math.max(0,Math.round(n||0));return v>=1e6?(v/1e6).toFixed(1)+'M':v>=1e3?(v/1e3).toFixed(1)+'k':String(v);}
function alloc(ps){
  var live=[],sum=0;(ps.itemIds||[]).forEach(function(id){var it=byId[id];if(it&&it.estTokens>0){live.push(it);sum+=it.estTokens;}});
  var target=ps.promptTokens>0?Math.min(maxC,Math.max(1,Math.round(ps.promptTokens/cellTok))):0;
  if(!target||!live.length||sum<=0)return[];
  var exact=live.map(function(it){return(target*it.estTokens)/sum;}),cnt=exact.map(Math.floor),rem=target-cnt.reduce(function(a,b){return a+b;},0);
  var ord=exact.map(function(v,i){return{i:i,f:v-cnt[i]};}).sort(function(a,b){return b.f-a.f||a.i-b.i;});
  for(var k=0;k<rem;k++)cnt[ord[k%ord.length].i]++;
  var out=[];for(var i=0;i<live.length;i++)for(var c=0;c<cnt[i]&&out.length<maxC;c++)out.push(live[i]);return out;
}
function inspect(it){
  if(!insp)return;
  if(!it){insp.textContent='Hover or click any colored block to inspect its item, size, and lifetime.';return;}
  insp.textContent=it.label+' ('+(lblMap[it.category]||it.category)+') · ~'+fmt(it.estTokens)+' est. · Steps '+(it.enteredStep+1)+'–'+(it.leftStep+1)+' ('+it.carriedSteps+' carried)';
}
function renderStep(idx){
  idx=Math.max(0,Math.min(data.perStep.length-1,idx));scrub.value=String(idx);
  var ps=data.perStep[idx];if(!ps)return;
  var pct=Math.round((ps.promptTokens/cap)*1000)/10;
  var tag=(idx===peakIdx?'Peak · ':'')+'Step '+(idx+1)+'/'+data.perStep.length+' — '+fmt(ps.promptTokens)+' / '+fmt(cap)+' tok ('+pct+'%)'+(ps.hadCompactionBefore?' · post-compaction':'');
  if(lbl)lbl.textContent=tag;
  var arr=alloc(ps);while(well.firstChild)well.removeChild(well.firstChild);
  for(var r=rows-1;r>=0;r--){for(var c=0;c<10;c++){var d=document.createElement('div');var it=arr[r*10+c];d.className='cell '+(it?(clsMap[it.category]||'cat-misc'):'empty');if(it){d.setAttribute('data-id',it.id);d.title=it.label+' (~'+fmt(it.estTokens)+' est. tok)';}well.appendChild(d);}}
  if(chips){while(chips.firstChild)chips.removeChild(chips.firstChild);var sums={};(ps.itemIds||[]).forEach(function(id){var it=byId[id];if(it&&it.estTokens>0)sums[it.category]=(sums[it.category]||0)+it.estTokens;});meta.forEach(function(m){if(!sums[m[0]])return;var sp=document.createElement('span');sp.className='chip';var dot=document.createElement('span');dot.className='dot '+m[2];sp.appendChild(dot);sp.appendChild(document.createTextNode(m[1]+': '+fmt(sums[m[0]])));chips.appendChild(sp);});}
}
well.addEventListener('mouseover',function(e){var id=e.target&&e.target.getAttribute&&e.target.getAttribute('data-id');if(id&&byId[id])inspect(byId[id]);});
well.addEventListener('click',function(e){var id=e.target&&e.target.getAttribute&&e.target.getAttribute('data-id');inspect(id&&byId[id]?byId[id]:null);});
scrub.addEventListener('input',function(){renderStep(Number(scrub.value)||0);});
var pBtn=document.getElementById('btn-prev'),nBtn=document.getElementById('btn-next'),kBtn=document.getElementById('btn-peak');
if(pBtn)pBtn.addEventListener('click',function(){renderStep((Number(scrub.value)||0)-1);});
if(nBtn)nBtn.addEventListener('click',function(){renderStep((Number(scrub.value)||0)+1);});
if(kBtn)kBtn.addEventListener('click',function(){renderStep(peakIdx);});
if(cmpBtn)cmpBtn.addEventListener('click',function(){var cur=Number(scrub.value)||0;var nxt=cmpSteps.find(function(s){return s>cur;});renderStep(nxt!==undefined?nxt:cmpSteps[0]);});
})();`;
}

/**
 * Renders a self-contained single-file HTML context carry-cost report.
 * @param {Record<string, any>} model
 * @returns {string}
 */
export function renderCarryReportHtml(model) {
  const s = model.session || {};
  const w = model.window || {};
  const well = buildPeakWellCellsHtml(model);
  const topRows = buildTopTableRows(groupTopCarryItems(model.items || [], 5));
  const maxStep = Math.max(0, (model.perStep?.length || 1) - 1);
  const peakIdx = Math.min(maxStep, Math.max(0, Number(w.peakStep || 0)));
  const peakPs = model.perStep?.[peakIdx];
  const byId = new Map((model.items || []).map((it) => [it.id, it]));
  const peakPct = Math.round((Number(w.peakTokens || 0) / well.cap) * 1000) / 10;
  const legendHtml = CATEGORY_META.map(
    (m) =>
      `<span class="leg-item"><span class="swatch ${m.cls}"></span><span>${escapeHtml(m.label)} (${m.tag})</span></span>`
  ).join('');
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
  <div class="hdr-top">
    <h1>Session ${escapeHtml(s.idShort || 'session')}${escapeHtml(titleText)}</h1>
    <div class="badges">
      <span class="pill">${escapeHtml(s.client || 'claude')}</span>
      <span class="pill">${escapeHtml(s.model || 'unknown')}</span>
      <span class="pill">mode: ${escapeHtml(model.mode?.effective || 'coach')}</span>
    </div>
  </div>
</header>
<section class="kpis">${buildKpiCardsHtml(model, well.cap, well.softCap)}</section>
<section class="panel">
  <h2 class="sec-h">Context Window Utilization</h2>
  <p class="sec-s">Each block represents ~${escapeHtml(fmtTokens(well.cellTok))} tokens, stacked bottom-left to top-right in arrival order out of ${escapeHtml(fmtTokens(well.cap))} capacity.</p>
  <div class="well-wrap">
    <div class="well-box">
      <div class="cmp-line" style="bottom:${well.compPct}%"><span class="cmp-tag">Soft ceiling ${escapeHtml(fmtTokens(well.softCap))}</span></div>
      <div id="context-well" class="well" aria-label="Context window usage grid">${well.html}</div>
    </div>
    <div class="scrub">
      <div class="step-top">
        <div id="step-label" class="step-hl">Peak · Step ${peakIdx + 1}/${Math.max(1, model.perStep?.length || 0)} — ${escapeHtml(fmtTokens(w.peakTokens || 0))} / ${escapeHtml(fmtTokens(well.cap))} tok (${peakPct}%)</div>
        <div class="btns">
          <button type="button" id="btn-prev" aria-label="Previous step">‹ Prev</button>
          <button type="button" id="btn-next" aria-label="Next step">Next ›</button>
          <button type="button" id="btn-peak">Peak</button>
          <button type="button" id="btn-cmp">Compaction</button>
        </div>
      </div>
      <input id="step-scrubber" type="range" min="0" max="${maxStep}" value="${peakIdx}" aria-label="Scrub conversation steps">
      <div id="step-breakdown" class="chips">${buildBreakdownHtml(peakPs, byId)}</div>
      <div id="cell-inspector" class="inspector">Hover or click any colored block to inspect its item, size, and lifetime.</div>
    </div>
  </div>
  <div class="legend">${legendHtml}</div>
</section>
<section class="panel">
  <h2 class="sec-h">Top 5 Heaviest Context Items</h2>
  <p class="sec-s">Ranked by cumulative carry cost (size × steps kept in context). Repeated items across compactions are grouped as ×N.</p>
  <table>
    <thead><tr><th>Item (grouped)</th><th>Category</th><th class="num">Est. size</th><th class="num">Carried steps</th><th class="num">Est. carry cost (share)</th></tr></thead>
    <tbody>${topRows}</tbody>
  </table>
</section>
${buildCoachSummaryLine(model)}
<footer>Sizes are estimates calibrated to billed usage. Generated locally by Burnoff ${escapeHtml(model.burnoffVersion || '2.5.0')}. Nothing was uploaded.</footer>
</main>
<script id="burnoff-report-data" type="application/json">${escapeJsonForHtmlScript(model)}</script>
<script>${buildScrubberScript()}</script>
</body>
</html>`;
}

export default { escapeHtml, escapeJsonForHtmlScript, groupTopCarryItems, renderCarryReportHtml };
