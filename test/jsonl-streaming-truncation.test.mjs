import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseTranscriptIncremental } from '../src/storage/jsonl-parser.mjs';
import { auditClaudeSessions, formatAuditReport } from '../src/cli/audit.mjs';
import { buildPrCostAttribution } from '../src/ci/pr-cost.mjs';
import { replayTranscriptSession, formatReplayReport } from '../src/cli/replay.mjs';

const makeTmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const mkUser = (uuid, parentUuid, text, ts, extra = {}) =>
  JSON.stringify({ uuid, parentUuid, timestamp: ts, type: 'user', message: { role: 'user', content: text }, ...extra });
const mkAsst = (uuid, parentUuid, text, usage, extra = {}) => {
  const { id = `m-${uuid}`, model = 'claude-sonnet-4-6', ts, ...rest } = extra;
  return JSON.stringify({
    uuid,
    parentUuid,
    timestamp: ts,
    type: 'assistant',
    message: { id, role: 'assistant', model, content: [{ type: 'text', text }], usage },
    ...rest
  });
};
const sumTokens = (steps) =>
  steps.reduce(
    (a, s) => ({ input: a.input + Number(s.inputTokens || 0), output: a.output + Number(s.outputTokens || 0) }),
    { input: 0, output: 0 }
  );

test('>8 MB transcripts stream full tokens by default, respect explicit opt-in tailBytes, and isolate cache', () => {
  const tmp = makeTmp('burnoff-8mb-');
  try {
    const [bigFile, cacheDir, count, pad] = [
      path.join(tmp, 'big-9mb.jsonl'),
      path.join(tmp, 'c'),
      520,
      'A'.repeat(18 * 1024)
    ];
    const fd = fs.openSync(bigFile, 'w');
    let [expectedIn, expectedOut] = [0, 0];
    try {
      for (let i = 0; i < count; i += 1) {
        const [inTok, outTok] = [100 + (i % 7), 25 + (i % 5)];
        expectedIn += inTok;
        expectedOut += outTok;
        const ts = new Date(Date.parse('2026-12-01T10:00:00Z') + i * 1000).toISOString();
        const line =
          i === 0
            ? mkUser('b-0', null, pad, ts, { cwd: tmp, input_tokens: inTok, output_tokens: outTok })
            : mkAsst(`b-${i}`, `b-${i - 1}`, pad, { input_tokens: inTok, output_tokens: outTok }, { ts });
        fs.writeSync(fd, line + '\n', undefined, 'utf8');
      }
    } finally {
      fs.closeSync(fd);
    }
    assert.ok(fs.statSync(bigFile).size > 8 * 1024 * 1024);

    const fullDefault = parseTranscriptIncremental(bigFile, { readOnly: true });
    assert.equal(fullDefault.truncated, false);
    assert.equal(fullDefault.truncatedBytes, 0);
    assert.equal(fullDefault.steps.length, count);
    assert.deepEqual(sumTokens(fullDefault.steps), { input: expectedIn, output: expectedOut });

    const tailed = parseTranscriptIncremental(bigFile, cacheDir, { tailBytes: 256 * 1024 });
    assert.equal(tailed.truncated, true);
    assert.ok(tailed.truncatedBytes > 8 * 1024 * 1024);
    assert.ok(tailed.steps.length > 0 && tailed.steps.length < count);

    const fullAfterTail = parseTranscriptIncremental(bigFile, cacheDir);
    assert.equal(fullAfterTail.truncated, false);
    assert.equal(fullAfterTail.truncatedBytes, 0);
    assert.equal(fullAfterTail.steps.length, count);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('audit, pr-cost, and replay surface TRANSCRIPT_TRUNCATED only on explicit tailBytes', () => {
  const tmp = makeTmp('burnoff-trunc-ui-');
  try {
    const [homeDir, cwd] = [path.join(tmp, 'home'), path.join(tmp, 'repo')];
    const projDir = path.join(homeDir, '.claude', 'projects', 'proj');
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    const sessionPath = path.join(projDir, 'sess-trunc.jsonl');
    const lines = Array.from({ length: 40 }, (_, i) =>
      i % 2 === 0
        ? mkUser(`t-${i}`, i ? `t-${i - 1}` : null, `Turn ${i} ${'z'.repeat(240)}`, '2026-12-02T09:59:00Z', { cwd })
        : mkAsst(
            `t-${i}`,
            `t-${i - 1}`,
            `Ans ${i} ${'y'.repeat(240)}`,
            { input_tokens: 500, output_tokens: 40 },
            { ts: '2026-12-02T09:59:00Z' }
          )
    );
    fs.writeFileSync(sessionPath, lines.join('\n') + '\n', 'utf8');

    const auditFull = auditClaudeSessions({ sessionPath, readOnly: true });
    assert.equal(auditFull.sessions[0].truncated, false);
    assert.ok(!auditFull.notices.some((n) => n.code === 'TRANSCRIPT_TRUNCATED'));

    const auditTailed = auditClaudeSessions({ sessionPath, tailBytes: 1024, readOnly: true });
    assert.equal(auditTailed.sessions[0].truncated, true);
    assert.ok(auditTailed.sessions[0].truncatedBytes > 0);
    assert.ok(auditTailed.notices.some((n) => n.code === 'TRANSCRIPT_TRUNCATED'));
    assert.match(formatAuditReport(auditTailed), /Truncation Warn/);

    assert.equal(replayTranscriptSession(sessionPath).truncated, false);
    const replayTailed = replayTranscriptSession(sessionPath, { tailBytes: 1024 });
    assert.equal(replayTailed.truncated, true);
    assert.ok(replayTailed.truncatedBytes > 0);
    assert.match(formatReplayReport(replayTailed), /Truncation Warn/);

    const prCostTailed = buildPrCostAttribution({
      cwd,
      homeDir,
      tailBytes: 1024,
      readLedger: false,
      commits: [{ sha: 'abc1234', timestamp: '2026-12-02T10:00:00Z', subject: 'test' }]
    });
    assert.ok(prCostTailed.notices.some((n) => n.code === 'TRANSCRIPT_TRUNCATED'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
