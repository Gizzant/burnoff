/**
 * @file test/report-modes.test.mjs
 * Tests for Coach & Off mode rendering, Off replayTips, edge states, wording/sentence-length rules, and golden files.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runReportCommand } from '../src/cli/report.mjs';
import { setWorkspaceModeOverrideAtomicSync } from '../src/guards/snooze.mjs';
import { buildCarryModel } from '../src/cli/report/carry-model.mjs';
import { renderReportFile } from '../src/cli/report/render-html.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN_DIR = path.join(__dirname, 'fixtures', 'report-golden');
const BANNED_RE =
  /\b(?:carry|carried|token-turns|cumulative|soft ceiling|baseline|unattributed|KPI|utilization|clamp|deny|verdict|Ring-0|detector|USD|cost)\b|\b(?:DET|BO)-[A-Z0-9-]+\b|\$/i;

function extractVisibleTextBlocks(html) {
  const noCode = html
    .replace(/<style[\s\S]*?<\/style>/gi, '\n')
    .replace(/<script[\s\S]*?<\/script>/gi, '\n')
    .replace(/<\/(?:div|p|h1|h2|li|section|header|footer|button|text|svg)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
  return noCode
    .split(/\n+/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function assertWordingRules(html) {
  const blocks = extractVisibleTextBlocks(html);
  for (const blk of blocks) {
    assert.equal(BANNED_RE.test(blk), false, `Banned term found in: ${blk}`);
    const sentences = blk
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const s of sentences) {
      const words = s.split(/\s+/).filter(Boolean);
      assert.ok(words.length <= 22, `Sentence exceeds 22 words (${words.length}): ${s}`);
    }
  }
}

function makeGoldenFixtureModel(effectiveMode) {
  const t0 = Date.parse('2026-12-05T10:00:00Z');
  const steps = Array.from({ length: 5 }, (_, i) => ({
    type: 'PLANNER_RESPONSE',
    model: 'claude-sonnet-4-5',
    createdAt: new Date(t0 + i * 10_000).toISOString(),
    totalPromptTokens: [20_000, 65_000, 115_000, 35_000, 52_000][i],
    freshInputTokens: 5_000,
    cacheReadTokens: 15_000,
    outputTokens: 200,
    hadCompactionBefore: i === 3,
    toolCalls: i < 3 ? [{ id: `r_${i}`, name: 'Read', args: { file_path: 'src/engine.mjs' } }] : []
  }));
  const ledgerEntries = [
    {
      sessionId: 'gold-1',
      timestamp: t0 + 1000,
      category: 'BOUNDED_READ_ENFORCED',
      detectorId: 'DET-06',
      savedTokens: 15_400
    },
    { sessionId: 'gold-1', timestamp: t0 + 11_000, category: 'CLI_FTS5_COMPRESSED', savedTokens: 10_900 },
    {
      sessionId: 'gold-1',
      timestamp: t0 + 21_000,
      category: 'LOOP_TURN_PREVENTED',
      detectorId: 'DET-04',
      savedTokens: 5_100,
      detail: '3 consecutive failures'
    }
  ];
  const fireEntries = [
    {
      sessionId: 'gold-1',
      ts: t0 + 1000,
      ruleId: 'DET-06',
      wouldHave: 'clamp',
      estTokens: 15_400,
      opClass: 'flood-read'
    },
    {
      sessionId: 'gold-1',
      ts: t0 + 11_000,
      ruleId: 'POST_TOOL_COMPRESS',
      wouldHave: 'replace',
      estTokens: 10_900,
      opClass: 'unbounded-shell'
    },
    {
      sessionId: 'gold-1',
      ts: t0 + 21_000,
      ruleId: 'DET-04',
      wouldHave: 'ask',
      estTokens: 5_100,
      opClass: 'loop-repeat'
    }
  ];
  const replayTips =
    effectiveMode === 'off'
      ? {
          total: 31_400,
          byGroup: [
            { group: 'read_trimmed', count: 3, tokens: 15_400 },
            { group: 'output_shortened', count: 3, tokens: 10_900 },
            { group: 'loop_stopped', count: 1, tokens: 5_100 }
          ]
        }
      : null;
  return buildCarryModel({
    parsed: { steps, sessionTitle: 'Review plan' },
    harness: 'antigravity',
    sessionId: 'gold-1',
    burnoffVersion: '2.5.0',
    modeInfo: { effective: effectiveMode },
    ledgerEntries,
    fireEntries,
    replayTips
  });
}

test('golden files for Auto, Coach, and Off satisfy wording rules, headlines, and <=22 word sentences', () => {
  const expectedHeadlines = {
    auto: /Burnoff kept <span class="accent">31,400 tokens<\/span> out of this session\./,
    coach: /You could have saved <span class="accent">31,400 tokens<\/span> in this session\./,
    off: /Burnoff is off\. It measured this session and changed nothing\./
  };
  for (const mode of ['auto', 'coach', 'off']) {
    const html = renderReportFile(makeGoldenFixtureModel(mode));
    assertWordingRules(html);
    assert.match(html, expectedHeadlines[mode]);
    const filePath = path.join(GOLDEN_DIR, `${mode}.html`);
    if (process.env.UPDATE_REPORT_GOLDEN === '1') {
      fs.mkdirSync(GOLDEN_DIR, { recursive: true });
      fs.writeFileSync(filePath, html, 'utf8');
    } else {
      assert.equal(html, fs.readFileSync(filePath, 'utf8'), `Golden mismatch for ${mode}.html`);
    }
  }
});

test('Coach and Off edge states, singular/plural forms, >40% unknown, and multi-compactions render accurately', () => {
  const coachZero = renderReportFile(
    makeGoldenFixtureModel('coach') &&
      (() => {
        const m = makeGoldenFixtureModel('coach');
        m.tips = { tokensKeptOut: 0, estTokensNotSentAgain: 0, events: [], byGroup: [] };
        delete m.facts.peakIfTipsApplied;
        return m;
      })()
  );
  assert.match(coachZero, /Burnoff had no tips for this session\./);
  assert.equal(coachZero.includes('If the tips had been applied:'), false);
  assertWordingRules(coachZero);

  const offNoReplay = renderReportFile({ ...makeGoldenFixtureModel('off'), replayTips: null });
  assert.match(offNoReplay, /Turn on Coach to get tips as you work\./);
  assert.equal(offNoReplay.includes('<code>burnoff mode coach</code>'), false);
  assertWordingRules(offNoReplay);

  const singularCoach = renderReportFile({
    ...makeGoldenFixtureModel('coach'),
    tips: {
      tokensKeptOut: 1200,
      estTokensNotSentAgain: 2400,
      events: [{ step: 1, group: 'read_trimmed', tokens: 1200 }],
      byGroup: [{ group: 'read_trimmed', count: 1, tokens: 1200 }]
    },
    context: {
      atPeak: [
        { category: 'unattributed', tokens: 60_000 },
        { category: 'conversation', tokens: 40_000 }
      ],
      notIdentifiedPct: 60
    },
    facts: {
      peakTokens: 100_000,
      peakStep: 2,
      totalSentTokens: 200_000,
      steps: 5,
      compactions: 2,
      peakIfTipsApplied: 98_800
    }
  });
  assert.match(singularCoach, /1 file read was larger than needed/);
  assert.match(singularCoach, /It gave 1 tip here\./);
  assert.match(singularCoach, /Burnoff could not tell what 60% of the context was\./);
  assert.match(singularCoach, /ran 2 compactions/);
  assertWordingRules(singularCoach);
});

test('burnoff report in Off mode runs replayTranscriptSession and renders replayTips on real session', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-off-rep-'));
  try {
    const ws = path.join(tmpDir, 'ws');
    const home = path.join(tmpDir, 'home');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    setWorkspaceModeOverrideAtomicSync({ mode: 'off' }, { cwd: ws, homeDir: home, client: 'claude-code' });
    const bigFile = path.join(ws, 'big.mjs');
    fs.writeFileSync(
      bigFile,
      Array.from({ length: 2600 }, (_, i) => `export function fn_${i}(v) { return v + ${i}; } // padding`).join('\n'),
      'utf8'
    );
    const tr = path.join(ws, 'off-sess.jsonl');
    fs.writeFileSync(
      tr,
      [
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-05T10:00:00Z',
          cwd: ws,
          message: { role: 'user', content: 'Check big.mjs' }
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-05T10:00:05Z',
          cwd: ws,
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: bigFile } }],
            usage: { input_tokens: 15_000, cache_read_input_tokens: 0, output_tokens: 100 }
          }
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-05T10:00:10Z',
          cwd: ws,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'x'.repeat(20_000) }] }
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-05T10:00:15Z',
          cwd: ws,
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            content: [{ type: 'text', text: 'Done' }],
            usage: { input_tokens: 5_000, cache_read_input_tokens: 15_000, output_tokens: 50 }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    );
    let out = '';
    const outPath = path.join(tmpDir, 'off.html');
    const code = runReportCommand(
      ['report', tr],
      { cwd: ws, home, out: outPath },
      { stdout: { write: (s) => (out += s) }, stderr: { write: () => {} } }
    );
    assert.equal(code, 0, out);
    const html = fs.readFileSync(outPath, 'utf8');
    assert.match(html, /What Coach mode would have pointed out/);
    assert.match(html, /Burnoff checked nothing while the session ran/);
    assertWordingRules(html);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
