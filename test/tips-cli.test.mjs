/**
 * @file test/tips-cli.test.mjs
 * Tests `burnoff tips`, status line unread tip count, and `burnoff report` clearing unread state.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../bin/burnoff.mjs';
import { appendFireLogEntry } from '../src/storage/fire-log.mjs';
import { readUnreadCoachTipCount } from '../src/cli/tips.mjs';
import { renderBurnoffStatusLine } from '../scripts/burnoff-statusline.mjs';

function makeIo() {
  let out = '';
  let err = '';
  return {
    stdout: { write: (s) => (out += s) },
    stderr: { write: (s) => (err += s) },
    getOut: () => out,
    getErr: () => err
  };
}

test('burnoff tips handles empty sessions, newest-first listing, --session filter, redaction, and unread statusline count', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-tips-cli-'));
  const prevHome = process.env.BURNOFF_HOME;
  const homeDir = path.join(tmpDir, 'home');
  const wsDir = path.join(tmpDir, 'repo');
  process.env.BURNOFF_HOME = path.join(homeDir, '.burnoff');
  fs.mkdirSync(wsDir, { recursive: true });
  try {
    const emptyIo = makeIo();
    assert.equal(await runCli(['tips', '--cwd', wsDir, '--home', homeDir], emptyIo), 0);
    assert.match(emptyIo.getOut(), /No Coach tips yet/);
    assert.equal(readUnreadCoachTipCount({ cwd: wsDir, homeDir }), 0);

    const t0 = Date.now() + 100;
    const fakeSecret = ['sk', 'ant', 'api03', 'XyZ123AbC456DeF789GhI012JkL345MnO678'].join('-');
    appendFireLogEntry(
      {
        ts: t0 + 1000,
        sessionId: 'sess-a',
        ruleId: 'DET-06',
        action: 'advisory',
        wouldHave: 'clamp',
        tipId: 'read-too-large',
        shown: true,
        estTokens: 12_400,
        target: `src/leak-${fakeSecret}.txt`
      },
      { cwd: wsDir, homeDir }
    );
    assert.equal(readUnreadCoachTipCount({ cwd: wsDir, homeDir, sessionId: 'sess-a' }), 1);
    const slOne = renderBurnoffStatusLine({ session_id: 'sess-a', cwd: wsDir }, { cwd: wsDir, homeDir });
    assert.ok(slOne.startsWith('[COACH] 1 new tip | burnoff'), `got: ${slOne}`);

    appendFireLogEntry(
      {
        ts: t0 + 5000,
        sessionId: 'sess-a',
        ruleId: 'POST_TOOL_COMPRESS',
        action: 'advisory',
        wouldHave: 'replace',
        tipId: 'output-too-long',
        shown: false,
        estTokens: 9_100,
        target: 'npm test'
      },
      { cwd: wsDir, homeDir }
    );
    appendFireLogEntry(
      {
        ts: t0 + 9000,
        sessionId: 'sess-b',
        ruleId: 'DET-04',
        action: 'advisory',
        wouldHave: 'ask',
        tipId: 'repeat-failure',
        shown: true,
        tipCount: 4,
        target: 'npm test'
      },
      { cwd: wsDir, homeDir }
    );

    const slTwo = renderBurnoffStatusLine({ session_id: 'sess-a', cwd: wsDir }, { cwd: wsDir, homeDir });
    assert.ok(slTwo.startsWith('[COACH] 2 new tips | burnoff'), `got: ${slTwo}`);

    // --json does NOT clear unread badge, returns newest first, redacts secrets
    const jsonIo = makeIo();
    assert.equal(await runCli(['tips', '--session', 'sess-a', '--json', '--cwd', wsDir, '--home', homeDir], jsonIo), 0);
    const parsed = JSON.parse(jsonIo.getOut());
    assert.equal(parsed.sessionId, 'sess-a');
    assert.equal(parsed.tips.length, 2);
    assert.equal(parsed.tips[0].tipId, 'output-too-long');
    assert.equal(parsed.tips[1].tipId, 'read-too-large');
    assert.equal(parsed.tips[1].estTokens, 12_400);
    assert.equal(JSON.stringify(parsed).includes(fakeSecret), false);
    assert.equal(readUnreadCoachTipCount({ cwd: wsDir, homeDir, sessionId: 'sess-a' }), 2);

    // Human `burnoff tips` lists session tips and clears unread badge
    const humanIo = makeIo();
    assert.equal(await runCli(['tips', '--session', 'sess-a', '--cwd', wsDir, '--home', homeDir], humanIo), 0);
    assert.match(humanIo.getOut(), /Burnoff tip: A command printed about 9,100 tokens/);
    assert.match(humanIo.getOut(), /about 12,400 tokens/);
    assert.equal(readUnreadCoachTipCount({ cwd: wsDir, homeDir, sessionId: 'sess-a' }), 0);
    const slCleared = renderBurnoffStatusLine({ session_id: 'sess-a', cwd: wsDir }, { cwd: wsDir, homeDir });
    assert.equal(slCleared.includes('new tip'), false);
  } finally {
    if (prevHome !== undefined) process.env.BURNOFF_HOME = prevHome;
    else delete process.env.BURNOFF_HOME;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('burnoff report clears unread Coach tip badge on the status line', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-tips-rep-'));
  const prevHome = process.env.BURNOFF_HOME;
  const homeDir = path.join(tmpDir, 'home');
  const wsDir = path.join(tmpDir, 'repo');
  process.env.BURNOFF_HOME = path.join(homeDir, '.burnoff');
  fs.mkdirSync(wsDir, { recursive: true });
  try {
    appendFireLogEntry(
      {
        ts: Date.now() + 50_000,
        sessionId: 'sess-a',
        ruleId: 'DET-06',
        action: 'advisory',
        wouldHave: 'clamp',
        tipId: 'read-too-large',
        shown: true,
        estTokens: 5000,
        target: 'README.md'
      },
      { cwd: wsDir, homeDir }
    );
    assert.equal(readUnreadCoachTipCount({ cwd: wsDir, homeDir, sessionId: 'sess-a' }), 1);
    const trPath = path.join(wsDir, 'sess-a.jsonl');
    fs.writeFileSync(
      trPath,
      JSON.stringify({
        type: 'user',
        sessionId: 'sess-a',
        timestamp: '2026-12-05T10:00:00Z',
        message: { content: 'hi' }
      }) +
        '\n' +
        JSON.stringify({
          type: 'assistant',
          sessionId: 'sess-a',
          timestamp: '2026-12-05T10:00:05Z',
          message: { model: 'claude-sonnet-4-5', usage: { input_tokens: 1000, output_tokens: 50 } }
        }) +
        '\n',
      'utf8'
    );
    const repIo = makeIo();
    assert.equal(
      await runCli(['report', trPath, '--cwd', wsDir, '--home', homeDir, '--out', path.join(tmpDir, 'r.html')], repIo),
      0
    );
    assert.equal(readUnreadCoachTipCount({ cwd: wsDir, homeDir, sessionId: 'sess-a' }), 0);
  } finally {
    if (prevHome !== undefined) process.env.BURNOFF_HOME = prevHome;
    else delete process.env.BURNOFF_HOME;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
