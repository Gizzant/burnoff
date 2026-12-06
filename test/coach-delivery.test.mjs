/**
 * @file test/coach-delivery.test.mjs
 * Tests user-only Coach tip delivery for Claude Code & Antigravity, session/cooldown limits,
 * fire-log `tipId`/`shown`, unchanged Auto/Off behavior, and Ring-0 blocks.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { runPostToolUseHook } from '../src/guards/post-tool-engine.mjs';
import { recordHookFire, readFireLogEntries } from '../src/storage/fire-log.mjs';

function makeWs(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const bigFile = path.join(dir, 'src', 'large-notes.txt');
  fs.mkdirSync(path.dirname(bigFile), { recursive: true });
  fs.writeFileSync(bigFile, Array.from({ length: 550 }, (_, i) => `line_${i}: ${'x'.repeat(100)}`).join('\n'), 'utf8');
  return { dir, bigFile };
}

test('Claude Code Coach delivery emits systemMessage only and logs tipId/shown with cooldown limits', () => {
  const { dir, bigFile } = makeWs('burnoff-coach-cc-');
  const prevHome = process.env.BURNOFF_HOME;
  const homeDir = path.join(dir, 'home');
  process.env.BURNOFF_HOME = path.join(homeDir, '.burnoff');
  try {
    const t0 = 1_796_100_000_000;
    const readEv = { session_id: 's1', cwd: dir, tool_name: 'Read', tool_input: { file_path: bigFile } };
    const r1 = runPreToolUseHook(readEv, { cwd: dir, homeDir, effectiveMode: 'coach', nowMs: t0 });
    const out1 = JSON.parse(r1.stdout);
    assert.match(out1.systemMessage, /^Burnoff tip: The agent read all of src\/large-notes\.txt/);
    assert.equal(out1.hookSpecificOutput, undefined);
    assert.equal(r1.tipId, 'read-too-large');
    assert.equal(r1.shown, true);
    recordHookFire('PreToolUse', r1, readEv, { cwd: dir, homeDir, nowMs: t0 });

    // Same tip again after 6 minutes in the same session stays suppressed
    const r2 = runPreToolUseHook(readEv, { cwd: dir, homeDir, effectiveMode: 'coach', nowMs: t0 + 360_000 });
    assert.equal(r2.stdout, '');
    assert.equal(r2.shown, false);
    recordHookFire('PreToolUse', r2, readEv, { cwd: dir, homeDir, nowMs: t0 + 360_000 });

    // Different tip within 5-minute cooldown is suppressed; after 5 minutes it shows
    const failEv = { session_id: 's1', cwd: dir, tool_name: 'Bash', tool_input: { command: 'npm test' } };
    const r3 = runPreToolUseHook(failEv, {
      cwd: dir,
      homeDir,
      effectiveMode: 'coach',
      nowMs: t0 + 60_000,
      consecutiveFailures: 3
    });
    assert.equal(r3.stdout, '');
    assert.equal(r3.tipId, 'repeat-failure');
    assert.equal(r3.shown, false);
    recordHookFire('PreToolUse', r3, failEv, { cwd: dir, homeDir, nowMs: t0 + 60_000 });

    const r4 = runPreToolUseHook(failEv, {
      cwd: dir,
      homeDir,
      effectiveMode: 'coach',
      nowMs: t0 + 310_000,
      consecutiveFailures: 3
    });
    assert.match(JSON.parse(r4.stdout).systemMessage, /^Burnoff tip: The same command has failed 3 times/);
    assert.equal(r4.shown, true);
    recordHookFire('PreToolUse', r4, failEv, { cwd: dir, homeDir, nowMs: t0 + 310_000 });

    const fires = readFireLogEntries(dir, { homeDir, sessionIds: ['s1'] });
    assert.deepEqual(
      fires.map((f) => ({ ruleId: f.ruleId, tipId: f.tipId, shown: f.shown })),
      [
        { ruleId: 'DET-06', tipId: 'read-too-large', shown: true },
        { ruleId: 'DET-06', tipId: 'read-too-large', shown: false },
        { ruleId: 'DET-04', tipId: 'repeat-failure', shown: false },
        { ruleId: 'DET-04', tipId: 'repeat-failure', shown: true }
      ]
    );
  } finally {
    if (prevHome !== undefined) process.env.BURNOFF_HOME = prevHome;
    else delete process.env.BURNOFF_HOME;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Coach mode silences unmapped checks and Antigravity reasons while preserving Auto/Off & Ring-0', () => {
  const { dir, bigFile } = makeWs('burnoff-coach-ag-');
  const prevHome = process.env.BURNOFF_HOME;
  process.env.BURNOFF_HOME = path.join(dir, 'home', '.burnoff');
  try {
    // Unmapped DET-05 returns empty stdout but still logs fire
    const fanoutEv = {
      session_id: 's2',
      cwd: dir,
      tool_name: 'Agent',
      tool_input: { subagent_type: 'Explore', prompt: 'hi' }
    };
    const fanoutRes = runPreToolUseHook(fanoutEv, {
      cwd: dir,
      effectiveMode: 'coach',
      persistState: false,
      subagentFanoutAction: 'deny',
      subagentMaxBurstCount: 1,
      recentSpawnTimestampsMs: [Date.now() - 1000, Date.now() - 500]
    });
    assert.equal(fanoutRes.stdout, '');
    assert.equal(fanoutRes.coachFire, true);
    assert.equal(fanoutRes.shown, false);

    // Antigravity Coach returns plain allow with zero reason
    const agRes = runPreToolUseHook(
      { toolCall: { name: 'view_file', args: { AbsolutePath: bigFile } }, workspacePaths: [dir] },
      { client: 'antigravity', cwd: dir, effectiveMode: 'coach', persistState: false }
    );
    assert.deepEqual(JSON.parse(agRes.stdout), { decision: 'allow' });
    assert.equal(agRes.tipId, 'read-too-large');
    assert.equal(agRes.shown, false);

    // PostToolUse Coach suppresses BO-TTL-04 when output is short
    const quietPost = runPostToolUseHook(
      { session_id: 's2', cwd: dir, tool_name: 'Agent', tool_input: { prompt: 'x' }, tool_response: 'ok' },
      { cwd: dir, effectiveMode: 'coach', persistState: false }
    );
    assert.equal(quietPost.stdout, '');

    // Auto and Off behavior + Ring-0 invariant
    const readAuto = runPreToolUseHook(
      { session_id: 's-auto', cwd: dir, tool_name: 'Read', tool_input: { file_path: bigFile } },
      { cwd: dir, effectiveMode: 'auto', persistState: false }
    );
    assert.ok(JSON.parse(readAuto.stdout).hookSpecificOutput?.updatedInput);
    const readOff = runPreToolUseHook(
      { session_id: 's-off', cwd: dir, tool_name: 'Read', tool_input: { file_path: bigFile } },
      { cwd: dir, effectiveMode: 'off', persistState: false }
    );
    assert.equal(readOff.stdout, '');
  } finally {
    if (prevHome !== undefined) process.env.BURNOFF_HOME = prevHome;
    else delete process.env.BURNOFF_HOME;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
