/**
 * @file src/cli/report/render-html.mjs
 * Self-contained HTML report renderer for `burnoff report` (strict CSP, zero external URLs, zero fs/process).
 */

import { renderContextChartSvg } from './render-chart.mjs';
import { renderModeView } from './render-modes.mjs';

const CLIENT_LABELS = { antigravity: 'Antigravity', claude: 'Claude Code', 'claude-code': 'Claude Code' };

const CONTEXT_META = {
  conversation: { label: 'Conversation', desc: "Your prompts and the agent's replies." },
  file_read: { label: 'File reads', desc: 'Files the agent opened and read.' },
  tool_output: { label: 'Tool output', desc: 'Results from commands, searches and tool calls.' },
  baseline: { label: 'Setup', desc: 'System prompt, tool list and rules files. Sent on every step.' },
  compaction_summary: { label: 'Summary of earlier conversation', desc: 'Short summary from earlier in the session.' },
  unattributed: { label: 'Not identified', desc: 'Other tokens your provider counted.' }
};

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function fmtTokens(n) {
  const v = Math.max(0, Math.round(Number(n || 0)));
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  return v.toLocaleString('en-US');
}

function plural(n, singular, pluralWord) {
  return n === 1 ? singular : pluralWord || `${singular}s`;
}

function normalizeMode(raw) {
  const m = String(raw || 'auto').toLowerCase();
  return m === 'off' || m === 'coach' || m === 'auto' ? m : 'auto';
}

function buildReportCss(mode) {
  const lightAcc = mode === 'auto' ? '#1D5FBF' : mode === 'coach' ? '#B45309' : '#1C1C1C';
  const darkAcc = mode === 'auto' ? '#7FB0F5' : mode === 'coach' ? '#F0A050' : '#EDEDED';
  return `:root{--bg:#FFFFFF;--text:#1C1C1C;--body:#3A3A3A;--muted:#5F5F5F;--hairline:#E3E3E0;--rule:#1C1C1C;--bar:#8A8A85;--coach-bar:#B45309;--code-bg:#F3F3F0;--btn-bg:#1C1C1C;--btn-fg:#FFFFFF;--accent:${lightAcc}}
@media(prefers-color-scheme:dark){:root{--bg:#161616;--text:#EDEDED;--body:#D4D4D4;--muted:#A8A8A8;--hairline:#333333;--rule:#EDEDED;--bar:#8A8A85;--coach-bar:#F0A050;--code-bg:#242424;--btn-bg:#EDEDED;--btn-fg:#161616;--accent:${darkAcc}}}
body.vscode-dark,body.vscode-high-contrast{--bg:#161616;--text:#EDEDED;--body:#D4D4D4;--muted:#A8A8A8;--hairline:#333333;--rule:#EDEDED;--bar:#8A8A85;--coach-bar:#F0A050;--code-bg:#242424;--btn-bg:#EDEDED;--btn-fg:#161616;--accent:${darkAcc}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-variant-numeric:tabular-nums}
.wrap{max-width:1040px;margin:0 auto;padding:40px 40px 48px;display:flex;flex-direction:column;gap:40px}
.hdr{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-end;gap:16px;border-bottom:1px solid var(--rule);padding-bottom:8px}
.hdr-meta{display:flex;flex-direction:column;gap:4px;padding-bottom:8px}.hdr-t{font-size:14px;font-weight:600}.hdr-s{font-size:14px;color:var(--muted)}
.modes{display:flex;align-items:center;gap:4px;flex-wrap:wrap}.mode-lbl{font-size:14px;color:var(--muted);margin-right:8px}
.mbtn{font:inherit;font-size:14px;background:none;border:0;border-bottom:3px solid transparent;min-height:44px;padding:0 14px;color:var(--muted);cursor:pointer}
.mbtn[aria-pressed="true"]{font-weight:600;color:var(--text);border-bottom-color:var(--accent)}
.copy-msg{font-size:13px;color:var(--muted);margin-left:8px}
h1{margin:0;font-weight:500;font-size:44px;line-height:1.15;letter-spacing:-0.01em;max-width:820px}.accent{color:var(--accent)}
.lead{margin:0;font-size:18px;line-height:1.55;color:var(--body);max-width:720px}
.facts{display:flex;flex-wrap:wrap;gap:16px 32px;border-top:1px solid var(--hairline);border-bottom:1px solid var(--hairline);padding:16px 0}
.fact{flex:1 1 180px;display:flex;flex-direction:column;gap:2px}.fv{font-size:24px;font-weight:600}.fv.acc{color:var(--accent)}
.fl{font-size:14px;color:var(--muted);line-height:1.4}.est{font-size:14px;font-weight:400;color:var(--muted)}
.sec{display:flex;flex-direction:column;gap:12px}h2{margin:0;font-size:20px;font-weight:600}
.prose{margin:0;font-size:16px;line-height:1.55;color:var(--body);max-width:760px}
svg{width:100%;height:auto;display:block}
.peak-lbl{paint-order:stroke;stroke:var(--bg);stroke-width:3px;stroke-linejoin:round}
.cap{margin:0;font-size:14px;color:var(--muted);display:flex;align-items:center;gap:8px}
.dot-key{display:inline-block;width:10px;height:10px;border-radius:50%;background:var(--accent)}
.ring-key{display:inline-block;width:8px;height:8px;border-radius:50%;border:2px solid var(--accent)}
.cols{display:flex;flex-wrap:wrap;gap:40px 56px}.col{flex:1 1 380px;min-width:0;display:flex;flex-direction:column;gap:16px}
.row{display:flex;flex-direction:column;gap:6px}.row-top{display:flex;justify-content:space-between;gap:16px;font-size:16px}
.bar{height:8px}.bar-acc{background:var(--accent)}.bar-coach{background:var(--coach-bar)}.bar-grey{background:var(--bar)}
.sub{font-size:14px;color:var(--muted);line-height:1.45}.sub-dark{font-size:14px;color:var(--body);line-height:1.45}
code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px;background:var(--code-bg);padding:2px 6px}
.cta{display:flex;flex-direction:column;gap:10px;border:1px solid var(--rule);padding:16px}
.cta-t{font-size:16px;font-weight:600}.cta-row{display:flex;flex-wrap:wrap;align-items:center;gap:12px}
.cta-btn{font:inherit;font-size:14px;font-weight:600;min-height:44px;padding:0 18px;background:var(--btn-bg);color:var(--btn-fg);border:0;cursor:pointer}
.next{display:flex;flex-direction:column;gap:12px;border-top:1px solid var(--rule);padding-top:24px}
ol{margin:0;padding-left:22px;display:flex;flex-direction:column;gap:8px;font-size:16px;line-height:1.55;max-width:760px}
footer{font-size:13px;line-height:1.5;color:var(--muted)}`;
}

function renderHeaderHtml(model, mode, target) {
  const s = model.session || {};
  const steps = model.facts?.steps ?? s.steps ?? 0;
  const clientName = CLIENT_LABELS[String(s.client || '').toLowerCase()] || s.client || 'Agent';
  const metaParts = [s.title || '', `${steps} ${plural(steps, 'step')}`, clientName, s.model || 'unknown'].filter(
    Boolean
  );
  const buttons = ['off', 'coach', 'auto']
    .map((m) => {
      const label = m[0].toUpperCase() + m.slice(1);
      const active = m === mode;
      const attr = target === 'panel' ? `data-set-mode="${m}"` : active ? '' : `data-copy-cmd="burnoff mode ${m}"`;
      return `<button type="button" class="mbtn" aria-pressed="${active ? 'true' : 'false'}" ${attr}>${label}</button>`;
    })
    .join('');
  const extraPanelBtns =
    target === 'panel'
      ? '<button type="button" class="mbtn" data-panel-act="refresh">Refresh</button><button type="button" class="mbtn" data-panel-act="exportFile">Save HTML</button>'
      : '';
  return `<header class="hdr"><div class="hdr-meta"><div class="hdr-t">Burnoff session report</div><div class="hdr-s">${escapeHtml(metaParts.join(' \u00b7 '))}</div></div><div role="group" aria-label="Mode" class="modes"><span class="mode-lbl">Mode</span>${buttons}${extraPanelBtns}<span id="copy-status" class="copy-msg" aria-live="polite"></span></div></header>`;
}

function describeActionList(byGroup) {
  const phrases = {
    read_trimmed: 'trimmed large file reads',
    output_shortened: 'shortened long outputs',
    loop_stopped: 'stopped repeat loops',
    other: 'handled other trims'
  };
  const list = (byGroup || []).map((g) => phrases[g.group] || phrases.other);
  if (list.length === 0) return 'stepped in';
  if (list.length === 1) return list[0];
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list.slice(0, -1).join(', ')}, and ${list[list.length - 1]}`;
}

function formatAutoGroupRow(g) {
  const n = g.count || 0;
  if (g.group === 'read_trimmed') {
    return {
      title: `Trimmed ${n} large ${plural(n, 'file read')}`,
      desc: 'The agent got the part of the file it asked about, not the whole file.'
    };
  }
  if (g.group === 'output_shortened') {
    return {
      title: `Shortened ${n} long ${plural(n, 'command output')}`,
      desc: 'Errors and the last lines were kept. Repeated lines were dropped.'
    };
  }
  if (g.group === 'loop_stopped') {
    const k = g.repeatCount || 3;
    return {
      title: `Stopped ${n} ${plural(n, 'repeat loop')}`,
      desc: `The same command had failed the same way ${k} ${plural(k, 'time')}.`
    };
  }
  return { title: `Other (${n})`, desc: '' };
}

function renderBarRows(rows, barCls) {
  if (rows.length === 0) return '';
  const maxTok = Math.max(1, ...rows.map((r) => r.tokens));
  return rows
    .map((r) => {
      const pct = Math.max(2, Math.round((r.tokens / maxTok) * 100));
      const descHtml = r.desc ? `<div class="${r.descClass || 'sub'}">${escapeHtml(r.desc)}</div>` : '';
      return `<div class="row"><div class="row-top"><span>${escapeHtml(r.title)}</span><strong>${escapeHtml(fmtTokens(r.tokens))}</strong></div><div class="bar ${barCls}" style="width:${pct}%"></div>${descHtml}</div>`;
    })
    .join('');
}

function renderContextColumn(model) {
  const atPeak = Array.isArray(model.context?.atPeak) ? [...model.context.atPeak] : [];
  atPeak.sort((a, b) => b.tokens - a.tokens);
  const top = atPeak.slice(0, 5);
  const restTokens = atPeak.slice(5).reduce((s, r) => s + (r.tokens || 0), 0);
  const rows = top.map((r) => {
    const meta = CONTEXT_META[r.category] || { label: 'Other', desc: '' };
    let desc = meta.desc;
    if (r.category === 'file_read' && model.context?.mostRereadFile) {
      const mr = model.context.mostRereadFile;
      desc = `One file, ${mr.label}, was read ${mr.count} ${plural(mr.count, 'time')}.`;
    }
    return { title: meta.label, tokens: r.tokens, desc };
  });
  if (restTokens > 0) rows.push({ title: 'Other', tokens: restTokens, desc: '' });
  const unknownNote =
    (model.context?.notIdentifiedPct || 0) > 40
      ? `<p class="sub">Burnoff could not tell what ${model.context.notIdentifiedPct}% of the context was.</p>`
      : '';
  return `<section class="col"><h2>What filled the context at its fullest</h2>${renderBarRows(rows, 'bar-grey')}${unknownNote}</section>`;
}

function renderAutoActionColumn(model) {
  const byGroup = Array.isArray(model.saved?.byGroup) ? model.saved.byGroup : [];
  const rows = byGroup.slice(0, 4).map((g) => ({ ...formatAutoGroupRow(g), tokens: g.tokens }));
  const body =
    rows.length > 0 && model.saved?.tokensKeptOut > 0
      ? renderBarRows(rows, 'bar-acc')
      : '<p class="sub">Burnoff had nothing to trim in this session.</p>';
  return `<section class="col"><h2>What Burnoff did</h2>${body}<p class="sub-dark">Did Burnoff get one wrong? Run <code>burnoff allow</code> to let it through next time.</p></section>`;
}

function renderNextStepHtml(model, mode) {
  const advice = Array.isArray(model.advice) ? model.advice : [];
  if (advice.length === 0) return '';
  const peak = model.facts?.peakTokens || 0;
  const roundedPeak = peak >= 100_000 ? Math.floor(peak / 100_000) * 100_000 : Math.floor(peak / 10_000) * 10_000;
  const baseLead =
    mode === 'coach'
      ? 'The tips above trim what goes into the context. They cannot shorten a long conversation.'
      : mode === 'off'
        ? advice.includes('long_session')
          ? 'This was one long conversation. No mode can shorten that for you.'
          : 'Small changes in how you ask for files save many tokens.'
        : 'Burnoff trims what goes into the context. It cannot shorten a long conversation.';
  const peakNote =
    advice.includes('long_session') && roundedPeak > 0
      ? ` By step ${model.facts.peakStep}, every new step sent more than ${fmtTokens(roundedPeak)} tokens again.`
      : '';
  const items = [];
  if (advice.includes('long_session')) {
    items.push(
      '<li><strong>Start a new session when the task changes.</strong> Ask the agent for a short handoff note first, then paste it into the new session.</li>'
    );
  }
  if (advice.includes('repeated_reads')) {
    items.push(
      '<li><strong>Ask for part of a file, not the whole file.</strong> Name the function or the line range you need.</li>'
    );
  }
  return `<section class="next"><h2>The biggest saving is yours to make</h2><p class="prose">${escapeHtml(baseLead + peakNote)}</p><ol>${items.join('')}</ol></section>`;
}

function renderAutoHeadlineAndFacts(model) {
  const f = model.facts || {};
  const sv = model.saved || {};
  const hasSavings = (sv.tokensKeptOut || 0) > 0;
  const count = (sv.events || []).length;
  const headline = hasSavings
    ? `<h1>Burnoff kept <span class="accent">${escapeHtml(fmtTokens(sv.tokensKeptOut))} ${plural(sv.tokensKeptOut, 'token')}</span> out of this session.</h1>`
    : '<h1>Burnoff had nothing to trim in this session.</h1>';
  const lead = hasSavings
    ? `<p class="lead">In Auto mode, Burnoff ${escapeHtml(describeActionList(sv.byGroup))}. Without it, the context would have peaked at ${escapeHtml(fmtTokens(f.peakWithoutBurnoff || f.peakTokens))} tokens instead of ${escapeHtml(fmtTokens(f.peakTokens))}.</p>`
    : `<p class="lead">At its fullest, the context held ${escapeHtml(fmtTokens(f.peakTokens))} tokens. Over ${f.steps} ${plural(f.steps, 'step')}, the session sent ${escapeHtml(fmtTokens(f.totalSentTokens))} tokens in total.</p>`;
  const accCls = hasSavings ? 'fv acc' : 'fv';
  const facts = `<div class="facts"><div class="fact"><div class="${accCls}">${escapeHtml(fmtTokens(sv.tokensKeptOut || 0))}</div><div class="fl">tokens kept out of the context</div></div><div class="fact"><div class="${accCls}">${escapeHtml(fmtTokens(sv.estTokensNotSentAgain || 0))} <span class="est">est.</span></div><div class="fl">fewer tokens sent again on later steps</div></div><div class="fact"><div class="fv">${count}</div><div class="fl">${plural(count, 'time')} Burnoff stepped in</div></div><div class="fact"><div class="fv">${escapeHtml(fmtTokens(f.totalSentTokens || 0))}</div><div class="fl">tokens sent in total over ${f.steps} ${plural(f.steps, 'step')}</div></div></div>`;
  return `<section class="sec">${headline}${lead}</section>${facts}`;
}

function renderChartSectionHtml(model, mode) {
  const perStep = Array.isArray(model.perStep) ? model.perStep : [];
  const firstCmpIdx = perStep.findIndex((ps, i) => i > 0 && ps.hadCompactionBefore);
  const compactions = model.facts?.compactions || 0;
  const cmpNote =
    compactions === 1
      ? ` At step ${firstCmpIdx + 1} the agent ran a compaction: it replaced the old conversation with a short summary.`
      : compactions > 1
        ? ` The agent ran ${compactions} compactions, first at step ${firstCmpIdx + 1}: it replaced the old conversation with a short summary.`
        : '';
  const svg = renderContextChartSvg(model, mode, fmtTokens, escapeHtml);
  const caption =
    mode === 'auto' && (model.saved?.tokensKeptOut || 0) > 0
      ? '<p class="cap"><span class="dot-key" aria-hidden="true"></span>Each dot is a moment Burnoff stepped in.</p>'
      : mode === 'coach' && (model.tips?.tokensKeptOut || 0) > 0
        ? '<p class="cap"><span class="ring-key" aria-hidden="true"></span>Each ring is a moment Burnoff gave a tip.</p>'
        : '';
  return `<section class="sec"><h2>How full the context was at each step</h2><p class="prose">The context is everything the model is sent on a step. It grows as the agent reads files and runs tools, and all of it is sent again on the next step.${escapeHtml(cmpNote)}</p>${svg}${caption}</section>`;
}

/**
 * Renders the inner report body (all 7 sections, or low-data state) for `file` or `panel`.
 * @param {Record<string, any>} model
 * @param {{ target?: 'file' | 'panel', renderModeView?: (m: Record<string, any>, mode: string, target: string) => { top: string, cols: string } }} [opts]
 */
export function renderReportBody(model, opts = {}) {
  const target = opts.target === 'panel' ? 'panel' : 'file';
  const mode = normalizeMode(model.mode?.effective);
  const perStep = Array.isArray(model.perStep) ? model.perStep : [];
  const usable = perStep.length >= 2 && perStep.some((ps) => (ps.promptTokens || 0) > 0);
  const header = renderHeaderHtml(model, mode, target);
  const footer = `<footer>Token counts for single items are estimates, matched to the totals your provider reported. Made on your computer by Burnoff ${escapeHtml(model.burnoffVersion || '2.5.0')}. Nothing was uploaded.</footer>`;

  if (!usable) {
    return `<div class="wrap">${header}<p class="lead">There is not enough step data in this session to draw a chart.</p>${footer}</div>`;
  }

  const customView =
    mode !== 'auto'
      ? renderModeView(model, mode, target, { fmtTokens, escapeHtml, renderBarRows, renderContextColumn })
      : null;
  const topHtml = customView ? customView.top : renderAutoHeadlineAndFacts(model);
  const colsHtml = customView
    ? customView.cols
    : `<div class="cols">${renderAutoActionColumn(model)}${renderContextColumn(model)}</div>`;
  const chartHtml = renderChartSectionHtml(model, mode);
  const nextHtml = renderNextStepHtml(model, mode);
  return `<div class="wrap">${header}${topHtml}${chartHtml}${colsHtml}${nextHtml}${footer}</div>`;
}

function buildFileCopyScript() {
  return `(function(){
var msg=document.getElementById('copy-status');
function showMsg(){if(msg)msg.textContent='Copied. Paste it in your terminal.';}
function copyText(txt){
  if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(txt).then(showMsg,function(){fallback(txt);});return;}
  fallback(txt);
}
function fallback(txt){
  var ta=document.createElement('textarea');ta.value=txt;ta.style.position='fixed';ta.style.opacity='0';
  document.body.appendChild(ta);ta.select();try{if(document.execCommand('copy'))showMsg();}catch(err){if(msg)msg.textContent=err?txt:txt;}document.body.removeChild(ta);
}
document.querySelectorAll('[data-copy-cmd]').forEach(function(btn){
  btn.addEventListener('click',function(){copyText(btn.getAttribute('data-copy-cmd')||'');});
});
})();`;
}

const NONCE_RE = /^[0-9a-f]{32}$/i;

/**
 * Validates a 32-character hex CSP nonce for `--target panel`.
 * @param {unknown} nonce
 * @returns {boolean}
 */
export function isValidReportNonce(nonce) {
  return typeof nonce === 'string' && NONCE_RE.test(nonce.trim());
}

function buildPanelBridgeScript() {
  return `(function(){
var vscode=typeof acquireVsCodeApi==='function'?acquireVsCodeApi():null;
if(!vscode)return;
document.querySelectorAll('[data-set-mode]').forEach(function(btn){
  btn.addEventListener('click',function(){vscode.postMessage({type:'setMode',mode:btn.getAttribute('data-set-mode')});});
});
document.querySelectorAll('[data-panel-act]').forEach(function(btn){
  btn.addEventListener('click',function(){vscode.postMessage({type:btn.getAttribute('data-panel-act')});});
});
})();`;
}

/**
 * Renders the self-contained single-file HTML report with strict CSP.
 * @param {Record<string, any>} model
 */
export function renderReportFile(model) {
  const mode = normalizeMode(model.mode?.effective);
  const titleMode = mode[0].toUpperCase() + mode.slice(1);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src 'none'; font-src 'none';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Burnoff report, ${escapeHtml(titleMode)} mode</title>
<style>${buildReportCss(mode)}</style>
</head>
<body>
${renderReportBody(model, { target: 'file' })}
<script>${buildFileCopyScript()}</script>
</body>
</html>`;
}

/**
 * Renders the nonce-locked HTML report for the editor WebviewPanel (`--target panel`).
 * @param {Record<string, any>} model
 * @param {{ nonce?: string }} [options]
 */
export function renderReportPanel(model, options = {}) {
  const rawNonce = typeof options?.nonce === 'string' ? options.nonce.trim() : '';
  if (!isValidReportNonce(rawNonce)) {
    throw new Error('Invalid or missing report nonce (expected 32 hex characters).');
  }
  const mode = normalizeMode(model.mode?.effective);
  const titleMode = mode[0].toUpperCase() + mode.slice(1);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${rawNonce}'; img-src data:; connect-src 'none'; font-src 'none';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Burnoff report, ${escapeHtml(titleMode)} mode</title>
<style>${buildReportCss(mode)}</style>
</head>
<body>
${renderReportBody(model, { target: 'panel' })}
<script nonce="${rawNonce}">${buildPanelBridgeScript()}</script>
</body>
</html>`;
}

export { buildReportCss, normalizeMode, plural, renderBarRows, renderContextColumn };
export default { escapeHtml, fmtTokens, isValidReportNonce, renderReportBody, renderReportFile, renderReportPanel };
