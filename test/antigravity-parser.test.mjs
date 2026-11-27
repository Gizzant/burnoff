import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveEffectiveRates } from '../src/config/loader.mjs';
import { resolveModelRateCard } from '../src/config/pricing.mjs';
import {
  discoverAntigravityTranscripts,
  isAntigravityTranscriptFile,
  parseAntigravityTranscript
} from '../src/storage/antigravity-parser.mjs';
import { auditClaudeSessions } from '../src/cli/audit.mjs';
import { buildPrCostAttribution } from '../src/ci/pr-cost.mjs';

test('Gemini model IDs and Antigravity effort-suffixed names reconcile across loader.mjs and pricing.mjs', () => {
  const cases = [
    ['gemini-4-carbon-medium', 50_000, 2.0, 10.0, 0.1],
    ['gemini-4-neon-high', 50_000, 3.0, 15.0, 0.15],
    ['gemini-3.1-pro', 50_000, 2.0, 12.0, 0.2],
    ['gemini-3-1-pro', 250_000, 4.0, 18.0, 0.4],
    ['gemini-2.5-pro', 250_000, 2.5, 15.0, 0.25]
  ];

  for (const [modelId, promptTokens, expIn, expOut, expRead] of cases) {
    const tsMs = Date.parse('2026-11-27T12:00:00Z');
    const loaderRates = resolveEffectiveRates(modelId, promptTokens, { timestampMs: tsMs });
    const cardRates = resolveModelRateCard({ model: modelId, promptTokens, timestampMs: tsMs });
    assert.equal(loaderRates.unknownModel, false, `loader unknownModel for ${modelId}`);
    assert.equal(cardRates.unmappedModel, false, `pricing unmappedModel for ${modelId}`);
    assert.equal(loaderRates.inputPer1M, expIn);
    assert.equal(cardRates.inputPer1M, expIn);
    assert.equal(loaderRates.outputPer1M, expOut);
    assert.equal(cardRates.outputPer1M, expOut);
    assert.equal(loaderRates.readPer1M, expRead);
    assert.equal(cardRates.cachedReadPer1M, expRead);
  }
});

test('antigravity-parser parses real PLANNER_RESPONSE transcripts and integrates with audit and pr-cost', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ag-parser-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ag-parser-home-'));
  try {
    const convDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', 'conv-abc-123', '.system_generated', 'logs');
    fs.mkdirSync(convDir, { recursive: true });
    const transcriptFile = path.join(convDir, 'transcript.jsonl');
    const targetCodeFile = path.join(tmpDir, 'src', 'feature.mjs');

    const lines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-27T18:59:09Z',
        content: '<USER_REQUEST>\nImplement feature module\n</USER_REQUEST>'
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-27T18:59:10Z',
        model: 'gemini-4-carbon-medium',
        input_tokens: 16000,
        cache_read_tokens: 0,
        output_tokens: 250,
        tool_calls: [
          { name: 'read_file', args: { Path: JSON.stringify(targetCodeFile), StartLine: '1', EndLine: '50' } }
        ]
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-27T18:59:20Z',
        model: 'gemini-4-carbon-medium',
        input_tokens: 2000,
        cache_read_tokens: 15000,
        output_tokens: 350,
        tool_calls: [
          { name: 'edit_file', args: { Path: JSON.stringify(targetCodeFile) } }
        ]
      })
    ];
    fs.writeFileSync(transcriptFile, lines.join('\n') + '\n', 'utf8');

    assert.equal(isAntigravityTranscriptFile(transcriptFile), true);
    const discovered = discoverAntigravityTranscripts({ homeDir: tmpHome, cwd: tmpDir });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].sessionId, 'conv-abc-123');

    const parsed = parseAntigravityTranscript(transcriptFile);
    assert.equal(parsed.client, 'antigravity');
    assert.equal(parsed.sessionTitle, 'Implement feature module');
    assert.equal(parsed.steps.length, 2);
    assert.equal(parsed.steps[0].freshInputTokens, 16000);
    assert.equal(parsed.steps[1].cacheReadTokens, 15000);
    assert.equal(parsed.steps[1].toolCalls[0].args.Path, targetCodeFile);

    const auditSingle = auditClaudeSessions({ homeDir: tmpHome, sessionPath: transcriptFile });
    assert.equal(auditSingle.totals.sessions, 1);
    assert.equal(auditSingle.totals.inputTokens, 18000);
    assert.equal(auditSingle.totals.cacheReadTokens, 15000);
    assert.equal(auditSingle.totals.outputTokens, 600);
    assert.ok(auditSingle.totals.estimatedCostUsd > 0);

    const auditAuto = auditClaudeSessions({ homeDir: tmpHome, cwd: tmpDir, client: 'antigravity' });
    assert.equal(auditAuto.totals.sessions, 1);

    const prCost = buildPrCostAttribution({
      cwd: tmpDir,
      homeDir: tmpHome,
      client: 'antigravity',
      readLedger: false,
      commits: [
        {
          sha: 'abcdef1234567890',
          shortSha: 'abcdef1',
          timestampIso: '2026-11-27T19:00:00Z',
          timestampMs: Date.parse('2026-11-27T19:00:00Z'),
          author: 'Dev',
          subject: 'feat: implement module',
          files: [{ filePath: 'src/feature.mjs', additions: 40, deletions: 0 }]
        }
      ]
    });
    assert.equal(prCost.ok, true);
    assert.equal(prCost.summary.totalTokens, 33600);
    assert.ok(prCost.summary.estimatedCostUsd > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
