import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';

import { parseTranscriptIncremental } from '../src/storage/jsonl-parser.mjs';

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

const STEP_KEYS = [
  'stepIndex',
  'type',
  'messageId',
  'content',
  'inputTokens',
  'cacheReadTokens',
  'cacheCreationTokens',
  'outputTokens',
  'totalPromptTokens',
  'hadCompactionBefore',
  'appendedPositionsSincePrevCall',
  'model',
  'entrypoint',
  'shapeHash'
];
const normSteps = (steps) => (steps || []).map((s) => Object.fromEntries(STEP_KEYS.map((k) => [k, s[k]])));
const normSummary = (r) => ({
  steps: normSteps(r.steps),
  rewindDetected: r.rewindDetected,
  leafUuid: r.claudeDag?.leafUuid,
  rewindBranches: r.claudeDag?.rewindBranches,
  restorePoints: r.claudeDag?.restorePoints,
  genMetadata: r.genMetadata ? { ...r.genMetadata, createdAt: r.genMetadata.createdAt ? 'TS' : null } : null,
  sessionTitle: r.sessionTitle,
  workspacePath: r.workspacePath,
  entrypoint: r.entrypoint,
  toolsUsed: r.toolsUsed,
  cov: [r.parseCoverage?.totalLines, r.parseCoverage?.recognizedLines, r.parseCoverage?.unrecognizedLines]
});

function assertIncrementalEqualsFull(inc, full, label = '') {
  assert.deepEqual(normSummary(inc), normSummary(full), `${label} parity`);
  assert.equal(inc.truncated, false, `${label} truncated`);
  assert.equal(inc.truncatedBytes, 0, `${label} truncatedBytes`);
}

function buildGeneratedLines(ops, cwdPath) {
  const lines = [];
  const uuids = [];
  const baseMs = Date.parse('2026-12-01T10:00:00Z');
  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i];
    const ts = new Date(baseMs + i * 5000).toISOString();
    const prev = uuids[uuids.length - 1] || null;
    if (op.kind === 'stream' && uuids.length > 0) {
      const [u1, u2, id, requestId] = [`u-${i}a`, `u-${i}b`, `msg-s-${i}`, `req-s-${i}`];
      const u1Usage = { input_tokens: op.inTok, cache_read_input_tokens: op.cacheTok, output_tokens: 10 };
      const u2Usage = { input_tokens: op.inTok, cache_read_input_tokens: op.cacheTok, output_tokens: op.outTok };
      lines.push(mkAsst(u1, prev, `P1-${i}`, u1Usage, { id, requestId, ts, cwd: cwdPath }));
      lines.push(mkAsst(u2, u1, `P1-${i} P2-${i}`, u2Usage, { id, requestId, ts }));
      uuids.push(u1, u2);
      continue;
    }
    const u = `u-${i}`;
    const parent = op.kind === 'rewind' && uuids.length >= 2 ? uuids[op.forkIdx % (uuids.length - 1)] : prev;
    if (op.kind === 'compact') {
      lines.push(
        JSON.stringify({ uuid: u, parentUuid: parent, type: 'system', subtype: 'compact_boundary', timestamp: ts })
      );
    } else if (op.kind === 'user' || uuids.length === 0) {
      lines.push(
        mkUser(u, parent, `P ${i}: ${'w '.repeat(op.pad)}`, ts, {
          cwd: cwdPath,
          entrypoint: op.setEntry ? 'cli' : undefined
        })
      );
    } else {
      const usage = {
        input_tokens: op.inTok,
        cache_read_input_tokens: op.cacheTok,
        cache_creation_input_tokens: op.writeTok,
        output_tokens: op.outTok
      };
      lines.push(mkAsst(u, parent, `R ${i}: ${'d '.repeat(op.pad)}`, usage, { id: `m-${i}`, requestId: `r-${i}`, ts }));
    }
    uuids.push(u);
    if (op.withLeaf) {
      lines.push(
        JSON.stringify({ uuid: `snap-${i}`, parentUuid: null, leafUuid: u, type: 'file-history-snapshot', files: {} })
      );
    }
  }
  return lines;
}

test('split streamed assistant messages across incremental boundary do not double-count', () => {
  const tmp = makeTmp('burnoff-inc-stream-');
  try {
    for (const [name, useMsgId] of [
      ['msg.jsonl', true],
      ['req.jsonl', false]
    ]) {
      const file = path.join(tmp, name);
      const cache = path.join(tmp, `c-${name}`);
      const fresh = path.join(tmp, `f-${name}`);
      const ts = '2026-12-01T10:00:00Z';
      const idOpt = useMsgId ? { id: 'msg-s1' } : { id: undefined };
      fs.writeFileSync(
        file,
        [
          mkUser('u-0', null, `Hi ${'x'.repeat(200)}`, ts, { cwd: tmp }),
          mkAsst(
            'u-1',
            'u-0',
            'Half ',
            { input_tokens: 1000, output_tokens: 20 },
            { ...idOpt, requestId: 'req-s1', ts }
          )
        ].join('\n') + '\n'
      );
      parseTranscriptIncremental(file, cache);
      fs.appendFileSync(
        file,
        mkAsst(
          'u-2',
          'u-1',
          'Half Full',
          { input_tokens: 1000, output_tokens: 85 },
          { ...idOpt, requestId: 'req-s1', ts }
        ) + '\n'
      );
      const inc = parseTranscriptIncremental(file, cache);
      const full = parseTranscriptIncremental(file, fresh);
      assert.equal(inc.steps.length, 2);
      assert.deepEqual(sumTokens(inc.steps), { input: 1000, output: 85 });
      assertIncrementalEqualsFull(inc, full, name);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('/rewind fork appended across incremental boundary without leafUuid matches full parse', () => {
  const tmp = makeTmp('burnoff-inc-rewind-');
  try {
    const [file, cache, fresh] = [path.join(tmp, 'r.jsonl'), path.join(tmp, 'c'), path.join(tmp, 'f')];
    const ts = '2026-12-01T10:00:00Z';
    fs.writeFileSync(
      file,
      [
        mkUser('u-0', null, 'Start', ts, { cwd: tmp }),
        mkAsst('u-1', 'u-0', 'Dead1', { input_tokens: 100, output_tokens: 500 }, { ts, output_tokens: 500 }),
        mkAsst('u-2', 'u-1', 'Dead2', { input_tokens: 100, output_tokens: 300 }, { ts, output_tokens: 300 })
      ].join('\n') + '\n'
    );
    parseTranscriptIncremental(file, cache);
    fs.appendFileSync(file, mkAsst('u-3', 'u-0', 'Live', { input_tokens: 120, output_tokens: 40 }, { ts }) + '\n');
    const inc = parseTranscriptIncremental(file, cache);
    const full = parseTranscriptIncremental(file, fresh);
    assert.equal(inc.steps.length, 2);
    assert.equal(inc.rewindDetected, true);
    assert.equal(inc.claudeDag?.rewindBranches?.length, 1);
    assertIncrementalEqualsFull(inc, full, '/rewind fork');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fast-check: incremental parse matches full parse across streamed chunks, rewinds, and compactions', () => {
  const tmp = makeTmp('burnoff-fc-');
  try {
    const opArb = fc.record({
      kind: fc.constantFrom('user', 'assistant', 'stream', 'rewind', 'compact'),
      inTok: fc.integer({ min: 10, max: 2000 }),
      cacheTok: fc.integer({ min: 0, max: 5000 }),
      writeTok: fc.integer({ min: 0, max: 1500 }),
      outTok: fc.integer({ min: 15, max: 800 }),
      pad: fc.integer({ min: 1, max: 10 }),
      forkIdx: fc.integer({ min: 0, max: 20 }),
      setEntry: fc.boolean(),
      withLeaf: fc.boolean()
    });
    let run = 0;
    fc.assert(
      fc.property(
        fc.array(opArb, { minLength: 5, maxLength: 16 }),
        fc.double({ min: 0.1, max: 0.9, noNaN: true }),
        fc.double({ min: 0.1, max: 0.9, noNaN: true }),
        (ops, r1, r2) => {
          run += 1;
          const lines = buildGeneratedLines(ops, tmp);
          if (lines.length < 3) return;
          const c1 = Math.max(1, Math.min(lines.length - 1, Math.floor(r1 * lines.length)));
          const c2 = Math.max(c1, Math.min(lines.length - 1, Math.floor(r2 * lines.length)));
          const [file, ic, fullC] = [
            path.join(tmp, `p-${run}.jsonl`),
            path.join(tmp, `ic-${run}`),
            path.join(tmp, `fc-${run}`)
          ];
          fs.writeFileSync(file, lines.slice(0, c1).join('\n') + '\n');
          parseTranscriptIncremental(file, ic);
          if (c2 > c1) {
            fs.appendFileSync(file, lines.slice(c1, c2).join('\n') + '\n');
            parseTranscriptIncremental(file, ic);
          }
          fs.appendFileSync(file, lines.slice(c2).join('\n') + '\n');
          assertIncrementalEqualsFull(
            parseTranscriptIncremental(file, ic),
            parseTranscriptIncremental(file, fullC),
            `run=${run}`
          );
        }
      ),
      { numRuns: 60 }
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
