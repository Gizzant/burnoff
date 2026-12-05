/**
 * @file test/report-html.test.mjs
 * PR 5a tests for CSP, XSS breakout immunity, zero external URLs, Option C grouping, and peak well structure.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeJsonForHtmlScript, groupTopCarryItems, renderCarryReportHtml } from '../src/cli/report/render-html.mjs';

function makeSampleModel(overrides = {}) {
  return {
    schemaVersion: '1.0.0',
    burnoffVersion: '2.4.3',
    session: {
      idShort: 'abc123',
      client: 'claude',
      model: 'claude-sonnet-4-5',
      title: 'Sample',
      steps: 2,
      startedAt: null
    },
    totals: { promptTokenTurns: 40_000, estInputUsd: 0.12, estOutputUsd: 0.02, coveragePct: 100 },
    window: { capacityTokens: 200_000, compactionThresholdTokens: 160_000, peakTokens: 25_000, peakStep: 1 },
    items: [
      {
        id: 'it_1',
        category: 'baseline',
        label: 'Baseline (system, tools, rules)',
        estTokens: 10_000,
        enteredStep: 0,
        leftStep: 1,
        carriedSteps: 2,
        carryTokenSteps: 20_000,
        estCarryUsd: 0.06,
        sharePct: 50
      },
      {
        id: 'it_2',
        category: 'file_read',
        label: 'Read src/app.mjs',
        estTokens: 15_000,
        enteredStep: 1,
        leftStep: 1,
        carriedSteps: 1,
        carryTokenSteps: 15_000,
        estCarryUsd: 0.06,
        sharePct: 37.5
      }
    ],
    perStep: [
      {
        step: 0,
        promptTokens: 15_000,
        outputTokens: 100,
        estInputUsd: 0.05,
        hadCompactionBefore: false,
        itemIds: ['it_1']
      },
      {
        step: 1,
        promptTokens: 25_000,
        outputTokens: 100,
        estInputUsd: 0.07,
        hadCompactionBefore: false,
        itemIds: ['it_1', 'it_2']
      }
    ],
    mode: { effective: 'coach', wouldHave: { deny: 0, ask: 1, clamp: 3, replace: 0 } },
    suggestion: null,
    ...overrides
  };
}

test('renderCarryReportHtml includes strict CSP, escapes JSON/XSS payloads, and has zero external URLs', () => {
  const xss = '</script><img src=x onerror=alert(1)>';
  const model = makeSampleModel({
    session: { idShort: 'xss1', client: 'claude', model: 'claude-sonnet-4-5', title: xss, steps: 2, startedAt: null },
    items: [
      {
        id: 'it_1',
        category: 'tool_output',
        label: `Bash: ${xss}`,
        estTokens: 10_000,
        enteredStep: 0,
        leftStep: 1,
        carriedSteps: 2,
        carryTokenSteps: 20_000,
        estCarryUsd: 0.06,
        sharePct: 100
      }
    ]
  });

  const escapedJson = escapeJsonForHtmlScript({ x: xss });
  assert.equal(escapedJson.includes('<'), false);

  const html = renderCarryReportHtml(model);
  assert.match(html, /http-equiv="Content-Security-Policy"/);
  assert.match(html, /default-src 'none'/);
  assert.equal(html.includes('<img src=x'), false);
  assert.equal(html.includes('</script><img'), false);
  assert.equal(/https?:\/\//i.test(html), false);
  assert.equal(/\.innerHTML\s*=/i.test(html), false);
  assert.match(html, /Auto mode would have prompted on 1 action\(s\), clamped 3 read\(s\)\./);
  assert.match(html, /Nothing was uploaded\./);
});

test('groupTopCarryItems merges repeated items across compactions (Option C)', () => {
  const grouped = groupTopCarryItems(
    [
      {
        category: 'file_read',
        label: 'Read src/core.mjs',
        estTokens: 4_000,
        carriedSteps: 10,
        carryTokenSteps: 40_000,
        estCarryUsd: 0.1
      },
      {
        category: 'file_read',
        label: 'Read src/core.mjs',
        estTokens: 6_000,
        carriedSteps: 10,
        carryTokenSteps: 60_000,
        estCarryUsd: 0.15
      },
      {
        category: 'file_read',
        label: 'Read src/core.mjs',
        estTokens: 5_000,
        carriedSteps: 5,
        carryTokenSteps: 25_000,
        estCarryUsd: 0.05
      },
      {
        category: 'baseline',
        label: 'Baseline',
        estTokens: 10_000,
        carriedSteps: 5,
        carryTokenSteps: 50_000,
        estCarryUsd: 0.12
      }
    ],
    5
  );
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].label, 'Read src/core.mjs');
  assert.equal(grouped[0].occurrences, 3);
  assert.equal(grouped[0].carryTokenSteps, 125_000);
  assert.ok(Math.abs(grouped[0].estCarryUsd - 0.3) < 1e-9);

  const html = renderCarryReportHtml(
    makeSampleModel({
      items: [
        {
          id: 'a1',
          category: 'file_read',
          label: 'Read src/core.mjs',
          estTokens: 5_000,
          enteredStep: 0,
          leftStep: 0,
          carriedSteps: 5,
          carryTokenSteps: 25_000,
          estCarryUsd: 0.1,
          sharePct: 50
        },
        {
          id: 'a2',
          category: 'file_read',
          label: 'Read src/core.mjs',
          estTokens: 5_000,
          enteredStep: 1,
          leftStep: 1,
          carriedSteps: 5,
          carryTokenSteps: 25_000,
          estCarryUsd: 0.1,
          sharePct: 50
        }
      ]
    })
  );
  assert.match(html, /Read src\/core\.mjs ×2/);
});

test('renderCarryReportHtml peak-step grid renders 10-column well matching static structure and proportional fill', () => {
  const html = renderCarryReportHtml(makeSampleModel()).replace(/\s+/g, ' ');
  assert.match(html, /<div id="context-well" class="well" aria-label="Context window usage grid">.*?<\/div>/);
  const cellMatches = html.match(/class="cell /g) || [];
  assert.equal(cellMatches.length, 100);
  const readMatches = html.match(/class="cell cat-read/g) || [];
  assert.equal(readMatches.length, 8);
  assert.match(html, /Context Window Utilization/);
  assert.match(html, /Top 5 Heaviest Context Items/);

  // 80 small items totaling 500k in a 1M window should occupy ~50/100 cells, NOT 100/100
  const manyItems = Array.from({ length: 80 }, (_, i) => ({
    id: `m_${i}`,
    category: 'tool_output',
    label: `Bash: cmd_${i}`,
    estTokens: 6_250,
    enteredStep: 0,
    leftStep: 0,
    carriedSteps: 1,
    carryTokenSteps: 6_250,
    estCarryUsd: 0.01,
    sharePct: 1.25
  }));
  const manyHtml = renderCarryReportHtml(
    makeSampleModel({
      window: { capacityTokens: 1_000_000, compactionThresholdTokens: 200_000, peakTokens: 500_000, peakStep: 0 },
      items: manyItems,
      perStep: [
        {
          step: 0,
          promptTokens: 500_000,
          outputTokens: 100,
          estInputUsd: 0.8,
          hadCompactionBefore: false,
          itemIds: manyItems.map((x) => x.id)
        }
      ]
    })
  );
  const filledMany = (manyHtml.match(/class="cell cat-/g) || []).length;
  assert.equal(filledMany, 50);
});
