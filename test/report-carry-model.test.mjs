/**
 * @file test/report-carry-model.test.mjs
 * Property-based conservation invariants and 5 unit fixtures for `src/cli/report/carry-model.mjs`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { buildCarryModel } from '../src/cli/report/carry-model.mjs';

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
