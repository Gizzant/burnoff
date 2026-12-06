/**
 * @file test/coach-habits-and-session-start.test.mjs
 * Tests Stop habit tips (`long-session`, `reread`), one-time Coach `welcome` tip,
 * plain-word Coach SessionStart rules notice, and unchanged Auto/Off behavior.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BANNED_COACH_WORDS, MAX_TIP_SENTENCE_WORDS } from '../src/guards/coach-tips.mjs';
import { updateBreakerStateAtomicSync } from '../src/guards/loop-breaker.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { runSessionLifecycleHook } from '../src/guards/session-hook.mjs';
import { readFireLogEntries } from '../src/storage/fire-log.mjs';

function checkPlainWording(text, label) {
  assert.equal(/\b(?:DET|BO)-[A-Z0-9-]+\b|\$\d|\bUSD\b/i.test(text), false, `${label}: ${text}`);
  for (const w of BANNED_COACH_WORDS) {
    assert.equal(new RegExp(`\\b${w}\\b`, 'i').test(text), false, `${label} banned "${w}": ${text}`);
  }
  for (const s of text.split(/(?<=[.!?])\s+/).filter(Boolean)) {
    const words = s.split(/\s+/).filter(Boolean);
    assert.ok(words.length <= MAX_TIP_SENTENCE_WORDS, `${label} > ${MAX_TIP_SENTENCE_WORDS}w: ${s}`);
  }
}

test('Stop fires long-session at 50% window or 100 steps and stays quiet below threshold', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-long-sess-'));
  const prevHome = process.env.BURNOFF_HOME;
  const homeDir = path.join(dir, 'home');
  process.env.BURNOFF_HOME = path.join(homeDir, '.burnoff');
  try {
    const opts = { cwd: dir, homeDir, effectiveMode: 'coach', nowMs: 1_796_300_000_000 };
    updateBreakerStateAtomicSync(
      's-under',
      () => ({ schemaVersion: '1.0.0', lastModel: 'claude-sonnet-4-5', lastPromptTokens: 99_999 }),
      opts
    );
    const under = runSessionLifecycleHook({ hook_event_name: 'Stop', session_id: 's-under', cwd: dir }, opts);
    assert.equal(under.stdout, '');

    updateBreakerStateAtomicSync(
      's-at',
      () => ({ schemaVersion: '1.0.0', lastModel: 'claude-sonnet-4-5', lastPromptTokens: 100_000 }),
      opts
    );
    const atHalf = runSessionLifecycleHook({ hook_event_name: 'Stop', session_id: 's-at', cwd: dir }, opts);
    const msg = JSON.parse(atHalf.stdout).systemMessage;
    assert.match(msg, /about 100,000 tokens/);
    checkPlainWording(msg, 'long-session');

    // Step count >= 100 triggers even with low prompt tokens
    updateBreakerStateAtomicSync('s-steps', () => ({ schemaVersion: '1.0.0', nonMcpTurnCount: 100 }), opts);
    const atSteps = runSessionLifecycleHook({ hook_event_name: 'Stop', session_id: 's-steps', cwd: dir }, opts);
    assert.match(JSON.parse(atSteps.stdout).systemMessage, /When the task changes, start a new session/);
  } finally {
    if (prevHome !== undefined) process.env.BURNOFF_HOME = prevHome;
    else delete process.env.BURNOFF_HOME;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Stop fires reread only once a file has been read in full 3 or more times', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-reread-'));
  const prevHome = process.env.BURNOFF_HOME;
  const homeDir = path.join(dir, 'home');
  process.env.BURNOFF_HOME = path.join(homeDir, '.burnoff');
  const smallFile = path.join(dir, 'notes.txt');
  fs.writeFileSync(smallFile, 'hello\nworld\n', 'utf8');
  try {
    const t0 = 1_796_300_100_000;
    const readEv = { session_id: 's-rr', cwd: dir, tool_name: 'Read', tool_input: { file_path: smallFile } };
    runPreToolUseHook(readEv, { cwd: dir, homeDir, effectiveMode: 'coach', nowMs: t0 });
    runPreToolUseHook(readEv, { cwd: dir, homeDir, effectiveMode: 'coach', nowMs: t0 + 1000 });
    const stop2 = runSessionLifecycleHook(
      { hook_event_name: 'Stop', session_id: 's-rr', cwd: dir },
      { cwd: dir, homeDir, effectiveMode: 'coach', nowMs: t0 + 2000 }
    );
    assert.equal(stop2.stdout, '');

    runPreToolUseHook(readEv, { cwd: dir, homeDir, effectiveMode: 'coach', nowMs: t0 + 305_000 });
    const stop3 = runSessionLifecycleHook(
      { hook_event_name: 'Stop', session_id: 's-rr', cwd: dir },
      { cwd: dir, homeDir, effectiveMode: 'coach', nowMs: t0 + 310_000 }
    );
    const msg = JSON.parse(stop3.stdout).systemMessage;
    assert.match(msg, /notes\.txt 3 times/);
    checkPlainWording(msg, 'reread');
    const fires = readFireLogEntries(dir, { homeDir, sessionIds: ['s-rr'] });
    assert.equal(
      fires.some((f) => f.tipId === 'reread' && f.shown === true),
      true
    );
  } finally {
    if (prevHome !== undefined) process.env.BURNOFF_HOME = prevHome;
    else delete process.env.BURNOFF_HOME;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SessionStart shows welcome once per workspace and plain rules notice in Coach without changing Auto/Off', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-welcome-'));
  const prevHome = process.env.BURNOFF_HOME;
  const homeDir = path.join(dir, 'home');
  process.env.BURNOFF_HOME = path.join(homeDir, '.burnoff');
  fs.writeFileSync(
    path.join(dir, 'CLAUDE.md'),
    '# Rules\n- Always use tabs.\n- NEVER use tabs.\n' + 'extra context rule line '.repeat(900),
    'utf8'
  );
  try {
    const first = runSessionLifecycleHook(
      { hook_event_name: 'SessionStart', source: 'startup', session_id: 'w1', cwd: dir },
      { cwd: dir, homeDir }
    );
    const firstMsg = JSON.parse(first.stdout).systemMessage;
    assert.match(firstMsg, /Burnoff is in Coach mode/);
    assert.match(firstMsg, /rules file is about/i);
    assert.match(firstMsg, /conflicting rule/i);
    checkPlainWording(firstMsg, 'session-start');

    const second = runSessionLifecycleHook(
      { hook_event_name: 'SessionStart', source: 'startup', session_id: 'w2', cwd: dir },
      { cwd: dir, homeDir }
    );
    const secondMsg = JSON.parse(second.stdout).systemMessage;
    assert.equal(secondMsg.includes('Burnoff is in Coach mode'), false);

    const autoRes = runSessionLifecycleHook(
      { hook_event_name: 'SessionStart', source: 'startup', session_id: 'w3', cwd: dir },
      { cwd: dir, homeDir, effectiveMode: 'auto' }
    );
    assert.ok(JSON.parse(autoRes.stdout).systemMessage.includes('BO-CFG-12'));
    const offRes = runSessionLifecycleHook(
      { hook_event_name: 'SessionStart', source: 'startup', session_id: 'w4', cwd: dir },
      { cwd: dir, homeDir, effectiveMode: 'off' }
    );
    assert.equal(JSON.parse(offRes.stdout).systemMessage.includes('Burnoff is in Coach mode'), false);
  } finally {
    if (prevHome !== undefined) process.env.BURNOFF_HOME = prevHome;
    else delete process.env.BURNOFF_HOME;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
