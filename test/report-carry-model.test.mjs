/**
 * @file test/report-carry-model.test.mjs
 * Property-based conservation invariants and 5 unit fixtures for `src/cli/report/carry-model.mjs`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { buildCarryModel, buildComparisonSeries, downsampleSeries } from '../src/cli/report/carry-model.mjs';

const mkStep = (prompt, model = 'claude-sonnet-4-5', extra = {}) => ({
  type: 'PLANNER_RESPONSE',
  model,
  totalPromptTokens: prompt,
  freshInputTokens: Math.floor(prompt * 0.25),
  cacheReadTokens: prompt - Math.floor(prompt * 0.25),
  outputTokens: 200,
  toolCalls: [],
  ...extra
});

function assertModelInvariants(model, expectAllPriced) {
  const byId = new Map(model.items.map((it) => [it.id, it]));
  let totalTurns = 0;
  let totalUsd = 0;
  for (const ps of model.perStep) {
    assert.ok(ps.promptTokens >= 0);
    const stepSum = ps.itemIds.reduce((sum, id) => {
      const item = byId.get(id);
      assert.ok(item && item.estTokens >= 0);
      return sum + item.estTokens;
    }, 0);
    assert.equal(stepSum, ps.promptTokens, `Step ${ps.step} item sum mismatch`);
    totalTurns += ps.promptTokens;
    if (ps.estInputUsd !== null) totalUsd += ps.estInputUsd;
  }
  assert.equal(totalTurns, model.totals.promptTokenTurns);
  assert.equal(
    model.items.reduce((sum, it) => sum + it.carryTokenSteps, 0),
    model.totals.promptTokenTurns
  );
  if (expectAllPriced && model.totals.estInputUsd !== null) {
    const itemUsdSum = model.items.reduce((sum, it) => sum + (it.estCarryUsd || 0), 0);
    assert.ok(Math.abs(itemUsdSum - model.totals.estInputUsd) < 1e-9);
    assert.ok(Math.abs(totalUsd - model.totals.estInputUsd) < 1e-9);
  }
}

test('property: conservation, non-negativity, and USD reconciliation hold for arbitrary transcripts', () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          promptTokens: fc.integer({ min: 0, max: 60_000 }),
          outputTokens: fc.integer({ min: 0, max: 4_000 }),
          compacted: fc.boolean(),
          numCalls: fc.integer({ min: 0, max: 3 }),
          unpriced: fc.boolean()
        }),
        { minLength: 0, maxLength: 12 }
      ),
      (specSteps) => {
        const steps = [];
        specSteps.forEach((sp, i) => {
          const modelName = sp.unpriced ? 'custom-unmapped-model-v9' : 'claude-sonnet-4-5';
          const calls = Array.from({ length: sp.numCalls }, (_, j) => ({
            id: `tc_${i}_${j}`,
            name: j % 2 === 0 ? 'Read' : 'Bash',
            args: j % 2 === 0 ? { file_path: `src/f_${j}.mjs` } : { command: `npm test ${j}` }
          }));
          steps.push(
            mkStep(sp.promptTokens, modelName, {
              stepIndex: i * 2,
              outputTokens: sp.outputTokens,
              hadCompactionBefore: i > 0 && sp.compacted,
              toolCalls: calls,
              content: 'working on change'
            }),
            {
              type: 'USER_INPUT',
              stepIndex: i * 2 + 1,
              content: i % 2 === 0 ? 'next step' : '',
              toolResults: calls.map((c, j) => ({ toolUseId: c.id, content: 'x'.repeat(200 * (j + 1)) }))
            }
          );
        });
        const allPriced = specSteps.every((s) => !s.unpriced);
        const anyPriced = specSteps.some((s) => !s.unpriced);
        const m = buildCarryModel({ parsed: { steps }, harness: 'claude', sessionId: 'prop' });
        assertModelInvariants(m, allPriced);
        if (!anyPriced && specSteps.length > 0) assert.equal(m.totals.estInputUsd, null);
      }
    ),
    { numRuns: 60 }
  );
});

test('fixtures: Claude Code compaction and Antigravity sessions', () => {
  const ccModel = buildCarryModel({
    parsed: {
      steps: [
        { type: 'USER_INPUT', content: 'Review auth.mjs' },
        mkStep(20_000, 'claude-sonnet-4-5', {
          toolCalls: [{ id: 't1', name: 'Read', args: { file_path: 'src/auth.mjs' } }]
        }),
        { type: 'USER_INPUT', content: 'looks good', toolResults: [{ toolUseId: 't1', content: 'a'.repeat(4000) }] },
        mkStep(26_000),
        mkStep(12_000, 'claude-sonnet-4-5', { hadCompactionBefore: true })
      ]
    },
    harness: 'claude',
    sessionId: 'cc-compact-1'
  });
  assertModelInvariants(ccModel, true);
  assert.ok(ccModel.items.some((it) => it.category === 'file_read' && it.label.includes('auth.mjs')));
  assert.ok(ccModel.items.some((it) => it.category === 'compaction_summary' && it.enteredStep === 2));
  assert.equal(ccModel.window.peakStep, 1);

  const agModel = buildCarryModel({
    parsed: {
      steps: [
        mkStep(15_000, 'gemini-3.1-pro', {
          stepIndex: 1,
          toolCalls: [{ name: 'view_file', args: { TargetFile: 'app.mjs' } }]
        }),
        mkStep(21_000, 'gemini-3.1-pro', { stepIndex: 3 })
      ],
      timelineEvents: [{ stepIndex: 0, type: 'USER_INPUT', content: 'Inspect app.mjs please' }]
    },
    harness: 'antigravity',
    sessionId: 'ag-1'
  });
  assertModelInvariants(agModel, true);
  assert.equal(agModel.session.client, 'antigravity');
  assert.ok(agModel.items.some((it) => it.category === 'file_read' && it.label.includes('app.mjs')));
});

test('fixtures: unpriced model, empty, and 1-step sessions', () => {
  const unpriced = buildCarryModel({
    parsed: { steps: [mkStep(10_000, 'custom-unmapped-local-llm')] },
    harness: 'claude',
    sessionId: 'unp-1'
  });
  assertModelInvariants(unpriced, false);
  assert.equal(unpriced.totals.estInputUsd, null);
  assert.equal(unpriced.totals.coveragePct, 0);
  assert.ok(unpriced.items.every((it) => it.estCarryUsd === null));

  const empty = buildCarryModel({ parsed: { steps: [] }, harness: 'claude', sessionId: 'empty-1' });
  assertModelInvariants(empty, true);
  assert.equal(empty.session.steps, 0);
  assert.deepEqual(empty.items, []);

  const oneStep = buildCarryModel({
    parsed: { steps: [{ type: 'USER_INPUT', content: 'hi' }, mkStep(8_000)] },
    harness: 'claude',
    sessionId: 'one-1'
  });
  assertModelInvariants(oneStep, true);
  assert.equal(oneStep.totals.promptTokenTurns, 8_000);
  assert.equal(oneStep.suggestion, null);
});

function assertSavingsSummaryInvariants(summary) {
  const evSum = summary.events.reduce((s, ev) => s + ev.tokens, 0);
  const grpSum = summary.byGroup.reduce((s, g) => s + g.tokens, 0);
  assert.equal(evSum, summary.tokensKeptOut);
  assert.equal(grpSum, summary.tokensKeptOut);
}

test('schema v2: saved/tips conservation, bucket filtering, comparison curves, and compaction reset', () => {
  const t0 = Date.parse('2026-12-05T10:00:00Z');
  const readCall = (id) => [{ id, name: 'Read', args: { file_path: 'src/a.mjs' } }];
  const ts = (sec) => new Date(t0 + sec * 1000).toISOString();
  const steps = [
    mkStep(10_000, 'claude-sonnet-4-5', { createdAt: ts(0), toolCalls: readCall('r1') }),
    mkStep(18_000, 'claude-sonnet-4-5', { createdAt: ts(10), toolCalls: readCall('r2') }),
    mkStep(24_000, 'claude-sonnet-4-5', { createdAt: ts(20), toolCalls: readCall('r3') }),
    mkStep(6_000, 'claude-sonnet-4-5', { createdAt: ts(30), hadCompactionBefore: true }),
    mkStep(12_000, 'claude-sonnet-4-5', { createdAt: ts(40) })
  ];
  const row = (dt, cat, tok, extra = {}) => ({
    sessionId: 's2',
    timestamp: t0 + dt,
    category: cat,
    savedTokens: tok,
    ...extra
  });
  const ledgerEntries = [
    row(5_000, 'BOUNDED_READ_ENFORCED', 1200, { detectorId: 'DET-06' }),
    row(15_000, 'CLI_FTS5_COMPRESSED', 800),
    row(15_000, 'LOOP_TURN_PREVENTED', 500, { detectorId: 'DET-04', detail: '4 consecutive failures' }),
    row(35_000, 'BOUNDED_READ_ENFORCED', 400, { detectorId: 'DET-06' }),
    row(15_000, 'CACHE_READ_DISCOUNT', 9999, { ledgerBucket: 'platform_cache_discount' }),
    row(15_000, 'REALIZED_PROMPT_BILL_SAVINGS', 9999, { ledgerBucket: 'realized_prompt_bill' }),
    row(15_000, 'COLD_PREFILL_AVOIDED', 9999),
    row(15_000, 'RING0_VIOLATION_BLOCKED', 0, { detectorId: 'DET-01' })
  ];
  const fireEntries = [
    { sessionId: 's2', ts: t0 + 5_000, ruleId: 'DET-06', wouldHave: 'clamp', estTokens: 1200, opClass: 'flood-read' },
    {
      sessionId: 's2',
      ts: t0 + 15_000,
      ruleId: 'POST_TOOL_COMPRESS',
      wouldHave: 'replace',
      estTokens: 30_000,
      opClass: 'unbounded-shell'
    }
  ];

  const m = buildCarryModel({
    parsed: { steps },
    sessionId: 's2',
    modeInfo: { effective: 'auto' },
    ledgerEntries,
    fireEntries
  });
  assert.equal(m.schemaVersion, '2.0.0');
  assertSavingsSummaryInvariants(m.saved);
  assertSavingsSummaryInvariants(m.tips);
  assert.equal(m.saved.tokensKeptOut, 2900);
  assert.equal(m.saved.estTokensNotSentAgain, 1200 * 2 + 1300 * 1 + 400 * 1);
  assert.equal(m.saved.byGroup.find((g) => g.group === 'loop_stopped')?.repeatCount, 4);
  assert.deepEqual(m.context.mostRereadFile, { label: 'a.mjs', count: 3 });
  assert.deepEqual(m.advice, ['repeated_reads']);

  const cmp = buildComparisonSeries(m.perStep, m.saved, m.tips);
  for (const pt of cmp) {
    assert.ok(pt.withoutBurnoff >= pt.promptTokens);
    assert.ok(pt.ifTipsApplied <= pt.promptTokens && pt.ifTipsApplied >= 0);
  }
  assert.equal(m.facts.peakIfTipsApplied >= 0 && m.facts.peakIfTipsApplied <= m.facts.peakTokens, true);
  assert.ok(m.facts.peakWithoutBurnoff >= m.facts.peakTokens);
});

test('schema v2: property test on comparison lines and downsampleSeries preservation', () => {
  fc.assert(
    fc.property(
      fc.array(fc.record({ promptTokens: fc.integer({ min: 0, max: 50_000 }), hadCompactionBefore: fc.boolean() }), {
        minLength: 1,
        maxLength: 20
      }),
      fc.array(fc.record({ step: fc.integer({ min: 0, max: 19 }), tokens: fc.integer({ min: 0, max: 20_000 }) }), {
        maxLength: 15
      }),
      (perStep, evs) => {
        const clamped = evs.filter((e) => e.step < perStep.length);
        const cmp = buildComparisonSeries(perStep, { events: clamped }, { events: clamped });
        for (const p of cmp) {
          assert.ok(p.withoutBurnoff >= p.promptTokens);
          assert.ok(p.ifTipsApplied <= p.promptTokens && p.ifTipsApplied >= 0);
        }
      }
    ),
    { numRuns: 50 }
  );

  const big = Array.from({ length: 500 }, (_, i) => ({
    step: i,
    promptTokens: i === 211 ? 490_000 : i === 212 ? 32_000 : (i % 100) * 1000 + 5000,
    hadCompactionBefore: i === 212
  }));
  const reduced = downsampleSeries(big, 240);
  assert.ok(reduced.length <= 240);
  assert.equal(reduced[0].step, 0);
  assert.equal(reduced[reduced.length - 1].step, 499);
  assert.ok(reduced.some((p) => p.step === 211 && p.promptTokens === 490_000));
  assert.ok(reduced.some((p) => p.step === 212 && p.promptTokens === 32_000));
});
