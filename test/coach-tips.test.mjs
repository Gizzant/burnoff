/**
 * @file test/coach-tips.test.mjs
 * Tests the single plain-word Coach tip catalogue, Ground Rule 7 wording checks,
 * hostile label redaction/truncation, unmapped rule silence, and Coach report alignment.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  BANNED_COACH_WORDS,
  COACH_TIP_CATALOGUE,
  MAX_TIP_LABEL_CHARS,
  MAX_TIP_SENTENCE_WORDS,
  formatCoachReportRow,
  formatCoachTipMessage,
  mapRuleToCoachTip,
  sanitizeTipLabel
} from '../src/guards/coach-tips.mjs';

const RULE_ID_RE = /\b(?:DET|BO)-[A-Z0-9-]+\b/i;

function assertGroundRule7Wording(text, contextLabel) {
  assert.ok(typeof text === 'string' && text.length > 0, `${contextLabel} must be non-empty`);
  assert.equal(RULE_ID_RE.test(text), false, `${contextLabel} contains a rule ID: ${text}`);
  assert.equal(/\$\d|\bUSD\b/i.test(text), false, `${contextLabel} mentions money: ${text}`);
  const lower = text.toLowerCase();
  for (const banned of BANNED_COACH_WORDS) {
    const wordRe = new RegExp(`\\b${banned}\\b`, 'i');
    assert.equal(wordRe.test(lower), false, `${contextLabel} contains banned term "${banned}": ${text}`);
  }
  const sentences = text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const s of sentences) {
    const words = s.split(/\s+/).filter(Boolean);
    assert.ok(
      words.length <= MAX_TIP_SENTENCE_WORDS,
      `${contextLabel} sentence > ${MAX_TIP_SENTENCE_WORDS} words: ${s}`
    );
  }
}

test('COACH_TIP_CATALOGUE formats all 11 tips in plain words passing Ground Rule 7', () => {
  const tipIds = Object.keys(COACH_TIP_CATALOGUE);
  assert.equal(tipIds.length, 11);

  for (const tipId of tipIds) {
    for (const [label, sample] of [
      ['singular', { file: 'src/app.mjs', N: 6200, k: 1 }],
      ['plural', { file: 'src/big-file.mjs', N: 18400, k: 4 }]
    ]) {
      const msg = formatCoachTipMessage(tipId, sample);
      assert.ok(msg.startsWith('Burnoff tip: '), `${tipId} must start with "Burnoff tip:"`);
      assertGroundRule7Wording(msg, `${tipId} (${label})`);
    }
  }

  assert.equal(
    formatCoachTipMessage('repeat-failure', { k: 1 }),
    'Burnoff tip: The same command has failed 1 time. Tell the agent to stop and try another way.'
  );
  assert.equal(
    formatCoachTipMessage('edit-thrash', { file: 'src/index.mjs', k: 1 }),
    'Burnoff tip: The agent has edited src/index.mjs 1 time in a few minutes. Ask it to explain its plan before the next edit.'
  );
  assert.equal(formatCoachTipMessage('unknown-tip', {}), null);
});

test('sanitizeTipLabel redacts secrets, normalizes workspace paths, and caps at 60 chars', () => {
  const cwd = path.join(path.sep, 'repo', 'proj');
  const inside = path.join(cwd, 'src', 'auth.mjs');
  assert.equal(sanitizeTipLabel(inside, cwd), 'src/auth.mjs');

  const fakeSecret = `sk-ant-api03-${'A1b2C3d4E5f6'.repeat(8)}`;
  const hostile = path.join(cwd, 'very', 'deeply', 'nested', 'folder', 'name', `key_${fakeSecret}_end.txt`);
  const clean = sanitizeTipLabel(hostile, cwd);
  assert.ok(clean.length <= MAX_TIP_LABEL_CHARS);
  assert.equal(clean.includes(fakeSecret), false);
});

test('mapRuleToCoachTip maps only catalogued rules and formatCoachReportRow matches catalogue', () => {
  assert.equal(mapRuleToCoachTip('DET-06'), 'read-too-large');
  assert.equal(mapRuleToCoachTip('DET-07'), 'output-too-long');
  assert.equal(mapRuleToCoachTip('POST_TOOL_COMPRESS'), 'output-too-long');
  assert.equal(mapRuleToCoachTip('DET-04'), 'repeat-failure');
  assert.equal(mapRuleToCoachTip('DET-09'), 'edit-thrash');
  assert.equal(mapRuleToCoachTip('DET-10'), 'full-rewrite');

  for (const unmapped of ['DET-01', 'DET-02', 'DET-05', 'DET-17', 'DET-20', 'BO-MOD-02', 'BO-TTL-04']) {
    assert.equal(mapRuleToCoachTip(unmapped), null);
  }

  const readRow = formatCoachReportRow({ group: 'read_trimmed', count: 2 });
  assert.equal(readRow.title, '2 file reads were larger than needed');
  assert.equal(readRow.desc, 'Try this: ask it to read only the function or lines you need.');
  assertGroundRule7Wording(`${readRow.title}. ${readRow.desc}`, 'report read row');

  const budgetRow = formatCoachReportRow({ group: 'budget', count: 1 });
  assert.equal(budgetRow.title, 'Daily token budget updates');
  assertGroundRule7Wording(`${budgetRow.title}. ${budgetRow.desc}`, 'report budget row');
});
