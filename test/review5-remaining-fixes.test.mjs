import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { withFileLockSync, withOrderedFileLocksSync } from '../src/storage/file-lock.mjs';
import { DEFAULT_POLICY, clearBurnoffPolicyCache, loadBurnoffPolicy, parseSimpleYaml } from '../src/config/policy.mjs';
import { formatDoctorReport, runDoctor } from '../src/cli/doctor.mjs';
import { parseTranscriptIncremental } from '../src/storage/jsonl-parser.mjs';
import { parseAntigravityTranscript } from '../src/storage/antigravity-parser.mjs';
import { BURNOFF_LOCAL_PATHS_MANIFEST } from '../src/config/local-paths-manifest.mjs';
import { writeBreakerStateSnapshot } from '../src/guards/loop-breaker.mjs';

function makeTmp(t, prefix = 'burnoff-r5rem-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('file-lock: nonce-less lock gaining a live nonce or fresh mtime is never reaped', () => {
  const events = [];
  let inspectReads = 0;
  const target = path.resolve(os.tmpdir(), 'fake-nonce-lock-target.json');
  const lockPath = `${target}.lock`;
  const fakeFs = {
    mkdirSync() {},
    openSync(p, flag) {
      if (p === lockPath && flag === 'wx') {
        const err = new Error('exists');
        err.code = 'EEXIST';
        throw err;
      }
      return 1;
    },
    writeSync() {},
    closeSync() {},
    statSync() {
      return { mtimeMs: Date.now() - 10_000, ino: 42 };
    },
    readFileSync() {
      inspectReads += 1;
      if (inspectReads === 1) return ''; // initial empty/corrupt read (nonce: null)
      return JSON.stringify({ pid: process.pid, createdAtMs: Date.now(), nonce: 'live-holder' });
    },
    renameSync(from, to) {
      events.push(`rename:${path.basename(from)}->${path.basename(to)}`);
    }
  };
  const res = withFileLockSync(target, () => 'ran', {
    fsModule: fakeFs,
    maxWaitMs: 60,
    staleMs: 5000,
    onTimeout: 'skip',
    fallbackValue: 'skipped'
  });
  assert.equal(res, 'skipped');
  assert.equal(events.length, 0);
});

test('file-lock: withOrderedFileLocksSync locks dedupe.json before ledger.jsonl regardless of path order', () => {
  const acquiredOrder = [];
  const fakeFs = {
    mkdirSync() {},
    openSync(p, flag) {
      if (flag === 'wx') acquiredOrder.push(path.basename(p));
      return 1;
    },
    writeSync() {},
    closeSync() {},
    readFileSync() {
      return JSON.stringify({ nonce: 'any' });
    },
    renameSync() {},
    unlinkSync() {}
  };
  const ledgerPath = path.resolve(os.tmpdir(), 'z-dir', 'ledger.jsonl');
  const dedupePath = path.resolve(os.tmpdir(), 'a-dir', 'ledger.jsonl.dedupe.json');
  const zDedupe = path.resolve(os.tmpdir(), 'z-dir', 'ledger.jsonl.dedupe.json');
  const aLedger = path.resolve(os.tmpdir(), 'a-dir', 'ledger.jsonl');

  withOrderedFileLocksSync([ledgerPath, dedupePath], () => 'ok', { fsModule: fakeFs, onTimeout: 'throw' });
  withOrderedFileLocksSync([aLedger, zDedupe], () => 'ok', { fsModule: fakeFs, onTimeout: 'throw' });
  assert.equal(acquiredOrder[0], 'ledger.jsonl.dedupe.json.lock');
  assert.equal(acquiredOrder[1], 'ledger.jsonl.lock');
  assert.equal(acquiredOrder[2], 'ledger.jsonl.dedupe.json.lock');
  assert.equal(acquiredOrder[3], 'ledger.jsonl.lock');
});

test('policy: parseSimpleYaml emits null for empty keys, drops dead keys, and flags unknown keys in doctor', async (t) => {
  const dir = makeTmp(t, 'burnoff-pol-');
  const home = makeTmp(t, 'burnoff-home-');
  clearBurnoffPolicyCache();

  const parsedEmpty = parseSimpleYaml('budget:\n  maxSessionUsd:\nfoo:\nbar: 1\nsecretAllow:\n- "x"\n');
  assert.equal(parsedEmpty.budget.maxSessionUsd, null);
  assert.equal(parsedEmpty.foo, null);
  assert.equal(parsedEmpty.bar, 1);
  assert.deepEqual(parsedEmpty.secretAllow, ['x']);

  for (const deadKey of [
    'det13Enabled',
    'det14Enabled',
    'det17Enabled',
    'explorationBudgetCalls',
    'compactionBatonEnabled',
    'compactionBatonMaxBytes'
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(DEFAULT_POLICY.guards, deadKey), false);
  }

  fs.writeFileSync(path.join(dir, '.burnoff.yaml'), 'preset: core\nguards:\n  safty: on\nextraSection: 1\n', 'utf8');
  const loaded = loadBurnoffPolicy(dir);
  assert.deepEqual(loaded.unknownPolicyKeys, ['guards.safty', 'extraSection']);

  const report = await runDoctor({ cwd: dir, homeDir: home });
  const text = formatDoctorReport(report);
  assert.match(text, /Policy WARN\s+: Unknown \.burnoff\.yaml key\(s\): guards\.safty, extraSection/);
});

test('jsonl-parser: incremental cache handles readOnly hits, tailBytes on append, and same-size mtime edits', (t) => {
  const dir = makeTmp(t, 'burnoff-jsonl-');
  const cacheDir = path.join(dir, 'cache');
  const filePath = path.join(dir, 'sess.jsonl');

  const pad = 'x'.repeat(4200);
  const line1 = JSON.stringify({ uuid: 'u1', parentUuid: null, type: 'user', message: { content: `hello ${pad}` } });
  const line2 = JSON.stringify({
    uuid: 'u2',
    parentUuid: 'u1',
    type: 'assistant',
    message: {
      id: 'm1',
      model: 'claude-sonnet-4-6',
      content: [{ type: 'text', text: 'AAAA' }],
      usage: { input_tokens: 10, output_tokens: 5 }
    }
  });
  fs.writeFileSync(filePath, `${line1}\n${line2}\n`, 'utf8');

  const firstRo = parseTranscriptIncremental(filePath, cacheDir, { readOnly: true });
  const secondRo = parseTranscriptIncremental(filePath, cacheDir, { readOnly: true });
  assert.equal(firstRo.steps.length, 2);
  assert.equal(secondRo.steps.length, 2);
  assert.equal(fs.existsSync(cacheDir), false);

  const line3 = JSON.stringify({
    uuid: 'u3',
    parentUuid: 'u2',
    type: 'assistant',
    message: {
      id: 'm2',
      model: 'claude-sonnet-4-6',
      content: [{ type: 'text', text: 'CCCC' }],
      usage: { input_tokens: 12, output_tokens: 7 }
    }
  });
  fs.appendFileSync(filePath, `${line3}\n`, 'utf8');
  const appended = parseTranscriptIncremental(filePath, cacheDir, { readOnly: false });
  assert.equal(appended.steps.length, 3);

  const line2Edited = line2.replace('AAAA', 'BBBB').replace('"output_tokens":5', '"output_tokens":9');
  assert.equal(line2Edited.length, line2.length);
  fs.writeFileSync(filePath, `${line1}\n${line2Edited}\n${line3}\n`, 'utf8');
  const futureTime = new Date(Date.now() + 5000);
  fs.utimesSync(filePath, futureTime, futureTime);

  const reloaded = parseTranscriptIncremental(filePath, cacheDir, { readOnly: false });
  assert.equal(reloaded.steps.length, 3);
  const editedStep = reloaded.steps.find((s) => s.messageId === 'm1');
  assert.ok(editedStep);
  assert.equal(editedStep.outputTokens, 9);
  assert.equal(editedStep.content, 'BBBB');
});

test('antigravity-parser: streams >8 MiB transcripts without silent truncation and honors explicit tailBytes', (t) => {
  const dir = makeTmp(t, 'burnoff-ag-');
  const agFile = path.join(dir, 'transcript.jsonl');
  const bigStr = 'a'.repeat(4000);
  const rows = [];
  for (let i = 0; i < 2300; i += 1) {
    rows.push(
      JSON.stringify({
        step_index: i,
        type: i === 0 ? 'USER_INPUT' : 'PLANNER_RESPONSE',
        content: i === 0 ? 'first prompt' : bigStr,
        model: 'gemini-2.5-pro',
        input_tokens: 10,
        output_tokens: 5
      })
    );
  }
  fs.writeFileSync(agFile, rows.join('\n') + '\n', 'utf8');
  const stat = fs.statSync(agFile);
  assert.ok(stat.size > 8 * 1024 * 1024);

  const fullParsed = parseAntigravityTranscript(agFile);
  assert.equal(fullParsed.truncated, false);
  assert.equal(fullParsed.truncatedBytes, 0);
  assert.equal(fullParsed.sessionTitle, 'first prompt');
  assert.equal(fullParsed.steps.length, 2299);

  const tailed = parseAntigravityTranscript(agFile, { tailBytes: 64 * 1024 });
  assert.equal(tailed.truncated, true);
  assert.ok(tailed.truncatedBytes > 8 * 1024 * 1024);
  assert.ok(tailed.steps.length > 0 && tailed.steps.length < 2299);
});

test('local-paths-manifest & 0o600: removes baton_<sid>.json, marks .burnoff.yaml read-write, and applies 0o600', (t) => {
  const hasBaton = BURNOFF_LOCAL_PATHS_MANIFEST.some((e) => e.path.includes('baton_'));
  assert.equal(hasBaton, false);
  const policyEntry = BURNOFF_LOCAL_PATHS_MANIFEST.find((e) => e.path === '.burnoff.yaml');
  assert.ok(policyEntry);
  assert.match(policyEntry.access, /^read-write/);

  const dir = makeTmp(t, 'burnoff-perm-');
  const home = makeTmp(t, 'burnoff-perm-home-');
  writeBreakerStateSnapshot('s1', { ok: true }, { cwd: dir, homeDir: home, client: 'antigravity' });
  const cacheDir = path.join(dir, 'cache');
  const jl = path.join(dir, 't.jsonl');
  fs.writeFileSync(jl, JSON.stringify({ uuid: 'u1', type: 'user', message: { content: 'hi' } }) + '\n', 'utf8');
  parseTranscriptIncremental(jl, cacheDir);
  const idxFiles = fs.readdirSync(cacheDir).filter((f) => f.endsWith('.idx.json'));
  assert.equal(idxFiles.length, 1);

  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(cacheDir, idxFiles[0])).mode & 0o777, 0o600);
  }
});
