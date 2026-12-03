import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateSpendCircuitBreaker, updateSessionSpendFromTranscript } from '../src/guards/spend-tracker.mjs';

const S5 = 'claude-sonnet-5-5';
const asst = (ts, id, model, inp, out, extra = {}) =>
  `${JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, model, usage: { input_tokens: inp, output_tokens: out }, ...extra } })}\n`;
const ag = (tok) =>
  `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-carbon', ...tok })}\n`;
const wJson = (p, o) => fs.writeFileSync(p, JSON.stringify(o));
const tailAt = (tmp, tr, sid, ts, extra = {}) =>
  updateSessionSpendFromTranscript(
    { sessionId: sid, transcriptPath: tr, cwd: tmp, homeDir: tmp },
    { stateDir: tmp, nowMs: Date.parse(ts), ...extra }
  );
const brkAt = (tmp, tr, sid, ts, budget, extra = {}) =>
  evaluateSpendCircuitBreaker(
    { sessionId: sid, transcriptPath: tr, cwd: tmp, budget },
    { cwd: tmp, homeDir: tmp, stateDir: tmp, nowMs: Date.parse(ts), ...extra }
  );
function withTmp(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-r5-'));
  try {
    fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('Spend tracker: streaming deltas, subagents, UTC days, and unmapped model warning', () =>
  withTmp((tmp) => {
    const tr = path.join(tmp, 'sess-stream.jsonl');
    const subDir = path.join(tmp, 'sess-stream', 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(tr, asst('2026-12-01T23:55:00Z', 'm1', S5, 1000, 10));
    assert.equal(tailAt(tmp, tr, 's-stream', '2026-12-01T23:55:10Z').sessionTokens, 1010);

    fs.appendFileSync(tr, asst('2026-12-01T23:55:05Z', 'm1', S5, 1000, 510));
    fs.writeFileSync(path.join(subDir, 'a1.jsonl'), asst('2026-12-02T00:05:00Z', 'sub-m1', S5, 400, 100));
    const r2 = tailAt(tmp, tr, 's-stream', '2026-12-02T00:06:00Z');
    assert.equal(r2.sessionTokens, 2010);
    assert.equal(r2.todayTokens, 500);

    const unkTr = path.join(tmp, 'unk.jsonl');
    fs.writeFileSync(unkTr, asst('2026-12-02T00:10:00Z', 'u1', 'claude-unknown-future', 5000, 1000));
    const unk = brkAt(tmp, unkTr, 's-unk', '2026-12-02T00:06:00Z', { maxSessionUsd: 5 });
    assert.equal(unk?.subType, 'SPEND_CAP_UNPRICED_MODEL');
    assert.deepEqual(unk?.unmappedModels, ['claude-unknown-future']);
  }));

test('Spend tracker: v1.0.0 migration avoids double-count and missing transcript isolates UTC day', () =>
  withTmp((tmp) => {
    const tr = path.join(tmp, 'legacy.jsonl');
    const m1 = asst('2026-12-01T10:00:00Z', 'm1', S5, 900, 100);
    fs.writeFileSync(tr, m1);
    const cp = path.join(tmp, 'spend_cursor_s-leg.json');
    const off = Buffer.byteLength(m1);
    wJson(cp, { schemaVersion: '1.0.0', sessionId: 's-leg', offset: off, sessionTokens: 1000, seenIds: ['msg:m1'] });
    fs.appendFileSync(tr, m1);
    assert.equal(tailAt(tmp, tr, 's-leg', '2026-12-01T10:05:00Z', { spendCursorPath: cp }).sessionTokens, 1000);

    const d2 = path.join(tmp, 'spend_cursor_s-day2.json');
    const b1 = { '2026-12-01': { usd: 1.5, tokens: 5000 } };
    wJson(d2, { schemaVersion: '1.1.0', sessionId: 's-day2', sessionUsd: 1.5, sessionTokens: 5000, dailyBuckets: b1 });
    const missPath = path.join(tmp, 'missing.jsonl');
    const miss = tailAt(tmp, missPath, 's-day2', '2026-12-02T01:00:00Z', { spendCursorPath: d2 });
    assert.equal(miss.sessionTokens, 5000);
    assert.equal(miss.todayTokens, 0);
    assert.equal(miss.todayUsd, 0);
  }));

test('Spend tracker: lock-timeout contention fails safe and >64 KiB lines + subagent AG steps stay accurate', () =>
  withTmp((tmp) => {
    const ledgerFile = path.join(tmp, 'daily-spend-2026-12-02.json');
    const tr = path.join(tmp, 'sess-big.jsonl');
    const subDir = path.join(tmp, 'sess-big', 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    const huge = asst(1796169600, 'big-1', S5, 700, 300, { content: [{ type: 'text', text: 'A'.repeat(75_000) }] });
    fs.writeFileSync(tr, `${huge}${ag({ input_tokens: 200, output_tokens: 50 })}`);
    fs.writeFileSync(path.join(subDir, 'ag-sub.jsonl'), ag({ cache_creation_input_tokens: 300 }));
    wJson(ledgerFile, { schemaVersion: '1.0.0', date: '2026-12-02', sessions: { other: { usd: 0.5, tokens: 9000 } } });
    wJson(path.join(tmp, 'spend_cursor_s-lock.json.lock'), {
      pid: process.pid,
      createdAtMs: Date.now(),
      nonce: 'held'
    });
    wJson(`${ledgerFile}.lock`, { pid: process.pid, createdAtMs: Date.now(), nonce: 'held' });

    const verdict = brkAt(tmp, tr, 's-lock', '2026-12-02T02:00:00Z', { maxDailyTokens: 10_000 }, { lockMaxWaitMs: 50 });
    assert.equal(verdict?.decision, 'deny');
    assert.equal(verdict?.subType, 'SPEND_CAP_DAILY_TOKENS_EXCEEDED');
    assert.equal(verdict?.sessionTokens, 1550);
    assert.equal(verdict?.dailyTokens, 10550);
    assert.equal(fs.existsSync(path.join(tmp, 'spend_cursor_s-lock.json')), false);
  }));
