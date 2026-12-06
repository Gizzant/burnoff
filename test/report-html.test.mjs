/**
 * @file test/report-html.test.mjs
 * Tests for redesigned self-contained HTML report (`renderReportFile`), chart zero-axis, Auto mode, and XSS/CSP safety.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCarryModel } from '../src/cli/report/carry-model.mjs';
import { fmtTokens, renderReportFile } from '../src/cli/report/render-html.mjs';

function makeAutoModel(overrides = {}) {
  const t0 = Date.parse('2026-12-05T10:00:00Z');
  const steps = Array.from({ length: 4 }, (_, i) => ({
    type: 'PLANNER_RESPONSE',
    model: 'claude-sonnet-4-5',
    createdAt: new Date(t0 + i * 10_000).toISOString(),
    totalPromptTokens: [20_000, 120_000, 30_000, 50_000][i],
    freshInputTokens: 5_000,
    cacheReadTokens: 15_000,
    outputTokens: 200,
    hadCompactionBefore: i === 2,
    toolCalls: i === 0 ? [{ id: 't1', name: 'Read', args: { file_path: 'src/app.mjs' } }] : []
  }));
  const base = buildCarryModel({
    parsed: { steps, sessionTitle: 'Refactor parser' },
    harness: 'claude',
    sessionId: 'auto-1',
    modeInfo: { effective: 'auto' },
    ledgerEntries: [
      {
        sessionId: 'auto-1',
        timestamp: t0 + 1000,
        category: 'BOUNDED_READ_ENFORCED',
        detectorId: 'DET-06',
        savedTokens: 15_400
      },
      {
        sessionId: 'auto-1',
        timestamp: t0 + 11_000,
        category: 'LOOP_TURN_PREVENTED',
        detectorId: 'DET-04',
        savedTokens: 5_100,
        detail: '3 consecutive failures'
      }
    ]
  });
  return { ...base, ...overrides };
}

test('renderReportFile enforces strict CSP, escapes hostile XSS payloads, and has zero external URLs or inline handlers', () => {
  const xss = '</script><img src=x onerror=alert(1)>';
  const base = makeAutoModel();
  const model = {
    ...base,
    session: { ...base.session, title: xss },
    context: { ...base.context, mostRereadFile: { label: xss, count: 4 } }
  };
  const html = renderReportFile(model);
  assert.match(html, /http-equiv="Content-Security-Policy"/);
  assert.match(html, /default-src 'none'/);
  assert.equal(html.includes('<img src=x'), false);
  assert.equal(html.includes('</script><img'), false);
  assert.equal(/https?:\/\//i.test(html), false);
  assert.equal(/<[a-z][^>]*\son[a-z]+\s*=/i.test(html), false);
  assert.equal(/context-well|KPI|soft ceiling|\$|USD/i.test(html), false);
});

test('renderReportFile Auto mode renders headline, zero-origin chart even for <1% savings, and singular/plural copy', () => {
  const m = makeAutoModel();
  const html = renderReportFile(m);
  assert.match(html, /Burnoff kept <span class="accent">20,500 tokens<\/span> out of this session\./);
  assert.match(html, /What Burnoff did/);
  assert.match(html, /Trimmed 1 large file read/);
  assert.match(html, /Stopped 1 repeat loop/);
  assert.match(html, /The same command had failed the same way 3 times\./);
  assert.match(html, /What filled the context at its fullest/);
  assert.match(html, />0<\/text>/);
  assert.match(html, /Each dot is a moment Burnoff stepped in\./);

  // <1% savings still keeps chart vertical axis starting at 0
  const tiny = makeAutoModel({
    saved: {
      tokensKeptOut: 500,
      estTokensNotSentAgain: 1000,
      events: [{ step: 1, group: 'read_trimmed', tokens: 500 }],
      byGroup: [{ group: 'read_trimmed', count: 1, tokens: 500 }]
    },
    facts: {
      peakTokens: 500_000,
      peakStep: 2,
      totalSentTokens: 800_000,
      steps: 4,
      compactions: 1,
      peakWithoutBurnoff: 500_500
    }
  });
  const tinyHtml = renderReportFile(tiny);
  assert.match(tinyHtml, />0<\/text>/);
  assert.equal(fmtTokens(999_999), '999,999');
  assert.equal(fmtTokens(1_250_000), '1.3M');
});

test('renderReportFile handles Auto zero-savings and 1-step low-data states cleanly', () => {
  const zeroHtml = renderReportFile(
    makeAutoModel({
      saved: { tokensKeptOut: 0, estTokensNotSentAgain: 0, events: [], byGroup: [] },
      facts: { peakTokens: 120_000, peakStep: 2, totalSentTokens: 220_000, steps: 4, compactions: 1 }
    })
  );
  assert.match(zeroHtml, /Burnoff had nothing to trim in this session\./);
  assert.equal(zeroHtml.includes('Without Burnoff:'), false);
  assert.equal(zeroHtml.includes('Each dot is a moment'), false);

  const oneStepHtml = renderReportFile(
    makeAutoModel({
      perStep: [{ step: 0, promptTokens: 10_000, outputTokens: 100, hadCompactionBefore: false, itemIds: [] }]
    })
  );
  assert.match(oneStepHtml, /There is not enough step data in this session to draw a chart\./);
  assert.equal(oneStepHtml.includes('<svg'), false);
});
