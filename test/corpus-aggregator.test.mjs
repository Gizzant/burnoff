import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  aggregateCorpusBundles,
  formatCorpusAggregateMarkdown,
  validateSanitizedPayload
} from '../scripts/aggregate-corpus.mjs';

function makeSessionFixture({
  hash,
  client = 'claude-code',
  billed = 10000,
  gross = 2000,
  penalty = 500,
  det04 = 0,
  clamps = 0,
  extraRt = 0
}) {
  return {
    sessionHash: hash,
    client,
    preset: 'core',
    billedUsage: { totalBilledTokens: billed, estimatedBilledUsd: Number(((billed * 2) / 1e6).toFixed(4)) },
    firesByRule: {
      ...(det04 > 0 ? { 'DET-04': { fires: 1, tokensAffected: det04 } } : {}),
      ...(clamps > 0 ? { 'DET-06': { fires: clamps, clamp: clamps, tokensAffected: gross } } : {})
    },
    savings: {
      grossAvoidedTokens: gross,
      penaltyTokens: penalty,
      netTokensSaved: gross - penalty,
      readClampTokens: clamps > 0 ? gross : 0,
      readClampCount: clamps,
      inducedExtraRoundTrips: extraRt
    },
    cacheForensicsReconciliation: { reconciliationErrorPct: 0 }
  };
}

test('aggregateCorpusBundles deduplicates sessionHash, preserves negative net ROI, and formats Markdown', () => {
  const s1 = makeSessionFixture({ hash: 'h1', billed: 10000, gross: 3000, penalty: 500, det04: 2500 });
  const s2 = makeSessionFixture({
    hash: 'h2',
    client: 'antigravity',
    billed: 10000,
    gross: 400,
    penalty: 900,
    clamps: 2,
    extraRt: 1
  });
  const s3 = makeSessionFixture({ hash: 'h3', billed: 20000, gross: 5000, penalty: 1000, clamps: 2, extraRt: 0 });
  const corpus = { format: 'burnoff-corpus-metrics/v2', sessionCount: 2, sessions: [s1, s2] };
  const ev = {
    format: 'burnoff-evidence/v1',
    sessionsEvaluated: 4,
    totalFires: 10,
    rules: [{ ruleId: 'DET-06', fires: 10, overrides: 1 }],
    readClamp: { clamps: 4, extraRoundTrips: 1, tokensClamped: 4000, avoidedWriteTokens: 4000 }
  };

  const agg = aggregateCorpusBundles([
    { source: 'a/corpus.json', contributorId: 'a', data: corpus },
    { source: 'a/h2.metrics.json', contributorId: 'a', data: s2 },
    { source: 'b/h3.metrics.json', contributorId: 'b', data: s3 },
    { source: 'b/ev.json', contributorId: 'b', data: ev }
  ]);

  assert.equal(agg.ok, true);
  assert.equal(agg.replay.sessionCount, 3);
  assert.equal(agg.replay.duplicateSessionsSkipped, 1);
  assert.equal(agg.replay.contributorCount, 2);
  assert.equal(agg.replay.positiveNetSessions, 2);
  assert.equal(agg.replay.totalBilledTokens, 40000);
  assert.equal(agg.replay.totalNetTokensSaved, 6000);
  assert.equal(agg.replay.netTokensStats.median, 2500);
  assert.equal(agg.replay.netTokensStats.min, -500);
  assert.equal(agg.replay.netTokensStats.max, 4000);
  assert.equal(agg.replay.readClampStats.extraRoundTripRatePct, 25);
  assert.equal(agg.evidence.rules[0].overrideRatePct, 10);
  assert.equal(agg.evidence.rules[0].overBudget, false);
  const md = formatCorpusAggregateMarkdown(agg);
  assert.match(md, /Replay sessions:\*\* `n = 3`/);
  assert.match(md, /\| Read clamp \(`DET-06\/11\/12`\) \| `n = 2`/);
});

test('validateSanitizedPayload rejects raw keys, paths, secret tokens, and NaN fail-closed', () => {
  assert.equal(validateSanitizedPayload({ sessionHash: 'x', filePath: 'src/a.mjs' }).ok, false);
  assert.equal(validateSanitizedPayload({ nested: { command: 'rm -rf /etc', prompt: 'hi' } }).ok, false);
  assert.equal(validateSanitizedPayload({ note: 'C:\\Users\\alice\\repo' }).ok, false);
  assert.equal(validateSanitizedPayload({ note: '/Users/alice/project' }).ok, false);
  assert.equal(validateSanitizedPayload({ note: 'sk-ant-api03-secretvaluehere' }).ok, false);
  assert.equal(validateSanitizedPayload({ billed: Number.NaN }).ok, false);

  const rejected = aggregateCorpusBundles([
    { source: 'bad.json', data: { format: 'burnoff-evidence/v1', prompt: 'raw' } }
  ]);
  assert.equal(rejected.ok, false);
});

test('aggregate-corpus CLI exits 0 on sanitized bundle dir and exits 1 on leaked raw data', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-agg-cli-'));
  try {
    const clean = {
      format: 'burnoff-corpus-metrics/v2',
      sessions: [makeSessionFixture({ hash: 'cli1', billed: 5000, gross: 1500, penalty: 200, det04: 1300 })]
    };
    fs.writeFileSync(path.join(tmpDir, 'clean.json'), JSON.stringify(clean), 'utf8');

    const okRun = spawnSync(process.execPath, ['scripts/aggregate-corpus.mjs', tmpDir, '--json'], {
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(okRun.status, 0, okRun.stderr);
    const parsed = JSON.parse(okRun.stdout);
    assert.equal(parsed.replay.sessionCount, 1);
    assert.equal(parsed.replay.totalNetTokensSaved, 1300);

    fs.writeFileSync(
      path.join(tmpDir, 'leak.json'),
      JSON.stringify({ format: 'burnoff-evidence/v1', cwd: '/Users/x' }),
      'utf8'
    );
    const badRun = spawnSync(process.execPath, ['scripts/aggregate-corpus.mjs', tmpDir, '--json'], {
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(badRun.status, 1);
    assert.match(badRun.stderr, /forbidden raw key "cwd"/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
