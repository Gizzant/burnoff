/**
 * @file src/cli/report/render-modes.mjs
 * Coach and Off mode view builders for `burnoff report`.
 */

function escStr(escapeHtml, s) {
  return escapeHtml(s);
}

function plural(n, singular, pluralWord) {
  return n === 1 ? singular : pluralWord || `${singular}s`;
}

function formatCoachTipRow(g) {
  const n = g.count || 0;
  if (g.group === 'read_trimmed') {
    return {
      title: `${n} ${plural(n, 'file read')} ${n === 1 ? 'was' : 'were'} larger than needed`,
      desc: 'Try this: ask the agent to read only the function or lines it needs.',
      descClass: 'sub-dark'
    };
  }
  if (g.group === 'output_shortened') {
    return {
      title: `${n} ${plural(n, 'command output')} ${n === 1 ? 'was' : 'were'} very long`,
      desc: 'Try this: ask for only the errors or the last 50 lines.',
      descClass: 'sub-dark'
    };
  }
  if (g.group === 'loop_stopped') {
    const k = g.repeatCount || 3;
    return {
      title: `${n} ${plural(n, 'command')} failed the same way ${k} ${plural(k, 'time')}`,
      desc: 'Try this: after the second failure, tell the agent to stop and try another way.',
      descClass: 'sub-dark'
    };
  }
  return { title: `Other (${n})`, desc: '', descClass: 'sub-dark' };
}

function formatOffReplayRow(g) {
  const n = g.count || 0;
  if (g.group === 'read_trimmed') {
    return { title: `${n} ${plural(n, 'file read')} larger than needed`, desc: '' };
  }
  if (g.group === 'output_shortened') {
    return { title: `${n} very long ${plural(n, 'command output')}`, desc: '' };
  }
  if (g.group === 'loop_stopped') {
    const k = g.repeatCount || 3;
    return { title: `${n} ${plural(n, 'command')} that failed ${k} ${plural(k, 'time')}`, desc: '' };
  }
  return { title: `Other (${n})`, desc: '' };
}

function renderCtaBox({ title, body, cmd, btnLabel, modeTarget, target }) {
  const actionHtml =
    target === 'panel'
      ? `<button type="button" class="cta-btn" data-set-mode="${modeTarget}">${btnLabel}</button>`
      : `<code>${cmd}</code><button type="button" class="cta-btn" data-copy-cmd="${cmd}">Copy command</button>`;
  return `<div class="cta"><div class="cta-t">${title}</div><div class="sub-dark">${body}</div><div class="cta-row">${actionHtml}</div></div>`;
}

function renderCoachView(model, target, helpers) {
  const { fmtTokens, escapeHtml, renderBarRows, renderContextColumn } = helpers;
  const f = model.facts || {};
  const tips = model.tips || {};
  const tipCount = (tips.events || []).length;
  const hasTips = tipCount > 0 && (tips.tokensKeptOut || 0) > 0;
  const headline = hasTips
    ? `<h1>You could have saved <span class="accent">${escStr(escapeHtml, fmtTokens(tips.tokensKeptOut))} ${plural(tips.tokensKeptOut, 'token')}</span> in this session.</h1>`
    : '<h1>Burnoff had no tips for this session.</h1>';
  const lead = hasTips
    ? `<p class="lead">In Coach mode, Burnoff gives tips and changes nothing. It gave ${tipCount} ${plural(tipCount, 'tip')} here. In Auto mode it would have acted on them for you.</p>`
    : `<p class="lead">In Coach mode, Burnoff gives tips and changes nothing. At its fullest, the context held ${escStr(escapeHtml, fmtTokens(f.peakTokens))} tokens.</p>`;
  const accCls = hasTips ? 'fv acc' : 'fv';
  const facts = `<div class="facts"><div class="fact"><div class="${accCls}">${escStr(escapeHtml, fmtTokens(tips.tokensKeptOut || 0))}</div><div class="fl">tokens you could have kept out</div></div><div class="fact"><div class="${accCls}">${escStr(escapeHtml, fmtTokens(tips.estTokensNotSentAgain || 0))} <span class="est">est.</span></div><div class="fl">tokens that were sent again because of them</div></div><div class="fact"><div class="fv">${tipCount}</div><div class="fl">${plural(tipCount, 'tip')} given, 0 changes made</div></div><div class="fact"><div class="fv">${escStr(escapeHtml, fmtTokens(f.totalSentTokens || 0))}</div><div class="fl">tokens sent in total over ${f.steps} ${plural(f.steps, 'step')}</div></div></div>`;

  const rows = (tips.byGroup || []).slice(0, 4).map((g) => ({ ...formatCoachTipRow(g), tokens: g.tokens }));
  const listHtml = hasTips
    ? renderBarRows(rows, 'bar-acc')
    : '<p class="sub">Burnoff had no tips for this session.</p>';
  const cta = renderCtaBox({
    title: 'Want Burnoff to do this for you?',
    body: 'Auto mode acts on these tips as they come up. It keeps the errors and the parts the agent asked for. You can switch back at any time.',
    cmd: 'burnoff mode auto',
    btnLabel: 'Switch to Auto',
    modeTarget: 'auto',
    target
  });
  const leftCol = `<section class="col"><h2>The tips, biggest first</h2>${listHtml}${cta}</section>`;
  return {
    top: `<section class="sec">${headline}${lead}</section>${facts}`,
    cols: `<div class="cols">${leftCol}${renderContextColumn(model)}</div>`
  };
}

function renderOffView(model, target, helpers) {
  const { fmtTokens, escapeHtml, renderBarRows, renderContextColumn } = helpers;
  const f = model.facts || {};
  const headline = '<h1>Burnoff is off. It measured this session and changed nothing.</h1>';
  const lead = `<p class="lead">At its fullest, the context held ${escStr(escapeHtml, fmtTokens(f.peakTokens))} tokens. Over ${f.steps} ${plural(f.steps, 'step')}, the session sent ${escStr(escapeHtml, fmtTokens(f.totalSentTokens))} tokens in total.</p>`;
  const facts = `<div class="facts"><div class="fact"><div class="fv">${escStr(escapeHtml, fmtTokens(f.peakTokens))}</div><div class="fl">tokens in the context at its fullest</div></div><div class="fact"><div class="fv">${escStr(escapeHtml, fmtTokens(f.totalSentTokens))}</div><div class="fl">tokens sent in total</div></div><div class="fact"><div class="fv">${f.steps}</div><div class="fl">${plural(f.steps, 'step')} in one conversation</div></div><div class="fact"><div class="fv">0</div><div class="fl">tokens saved by Burnoff</div></div></div>`;

  const rt = model.replayTips;
  const hasReplay = Boolean(rt && Array.isArray(rt.byGroup) && rt.byGroup.length > 0 && rt.total > 0);
  let rightBody = '<p class="prose">Turn on Coach to get tips as you work.</p>';
  if (hasReplay) {
    const rows = rt.byGroup.slice(0, 4).map((g) => ({ ...formatOffReplayRow(g), tokens: g.tokens }));
    const cta = renderCtaBox({
      title: 'Turn on Coach to see tips like these as you work',
      body: 'Coach only gives tips. It never blocks a command and never changes what the agent sees.',
      cmd: 'burnoff mode coach',
      btnLabel: 'Switch to Coach',
      modeTarget: 'coach',
      target
    });
    rightBody = `<p class="sub">Burnoff checked nothing while the session ran. These figures come from replaying the session afterwards.</p>${renderBarRows(rows, 'bar-coach')}${cta}`;
  }
  const rightCol = `<section class="col"><h2>What Coach mode would have pointed out</h2>${rightBody}</section>`;
  return {
    top: `<section class="sec">${headline}${lead}</section>${facts}`,
    cols: `<div class="cols">${renderContextColumn(model)}${rightCol}</div>`
  };
}

/**
 * Dispatches Coach and Off mode report view rendering.
 * @param {Record<string, any>} model
 * @param {'coach' | 'off'} mode
 * @param {'file' | 'panel'} target
 * @param {Record<string, any>} helpers
 */
export function renderModeView(model, mode, target, helpers) {
  if (mode === 'coach') return renderCoachView(model, target, helpers);
  if (mode === 'off') return renderOffView(model, target, helpers);
  return null;
}
