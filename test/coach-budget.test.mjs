/**
 * @file test/coach-budget.test.mjs
 * Tests daily/session budget share in the status line, Stop budget threshold tips,
 * missing/corrupt spend file safety, and `burnoff init --daily-tokens`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../bin/burnoff.mjs';
import { resolveEffectiveMode } from '../src/config/mode.mjs';
import { clearBurnoffPolicyCache, loadBurnoffPolicy } from '../src/config/policy.mjs';
import { runSessionLifecycleHook } from '../src/guards/session-hook.mjs';
import { readFireLogEntries } from '../src/storage/fire-log.mjs';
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

test('burnoff init --daily-tokens creates .burnoff.yaml when absent and prints snippet without rewriting existing policy', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-daily-init-'));
  const prevHome = process.env.BURNOFF_HOME;
  const homeDir = path.join(tmpDir, 'home');
  const wsNew = path.join(tmpDir, 'ws-new');
  const wsExisting = path.join(tmpDir, 'ws-existing');
  process.env.BURNOFF_HOME = path.join(homeDir, '.burnoff');
  fs.mkdirSync(wsNew, { recursive: true });
  fs.mkdirSync(wsExisting, { recursive: true });
  try {
    const ioNew = makeIo();
    assert.equal(await runCli(['init', '--daily-tokens', '2000000', '--cwd', wsNew, '--home', homeDir], ioNew), 0);
    const yamlNew = fs.readFileSync(path.join(wsNew, '.burnoff.yaml'), 'utf8');
    assert.match(yamlNew, /maxDailyTokens:\s*2000000/);
    clearBurnoffPolicyCache();
    const policyNew = loadBurnoffPolicy(wsNew);
    assert.equal(policyNew.budget.maxDailyTokens, 2_000_000);
    assert.equal(resolveEffectiveMode({ policy: policyNew }).mode, 'coach');

    const existingYaml = 'mode: coach\npreset: core\n';
    fs.writeFileSync(path.join(wsExisting, '.burnoff.yaml'), existingYaml, 'utf8');
    const ioExisting = makeIo();
    assert.equal(
      await runCli(['init', '--daily-tokens', '1500000', '--cwd', wsExisting, '--home', homeDir], ioExisting),
      0
    );
    assert.equal(fs.readFileSync(path.join(wsExisting, '.burnoff.yaml'), 'utf8'), existingYaml);
    assert.match(ioExisting.getOut(), /maxDailyTokens:\s*1500000/);
  } finally {
    clearBurnoffPolicyCache();
    if (prevHome !== undefined) process.env.BURNOFF_HOME = prevHome;
    else delete process.env.BURNOFF_HOME;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('status line shows daily/session budget share safely and stays quiet without a budget', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-sl-budget-'));
  const prevHome = process.env.BURNOFF_HOME;
  const homeDir = path.join(tmpDir, 'home');
  const wsDir = path.join(tmpDir, 'repo');
  const spendDir = path.join(homeDir, '.burnoff', 'state');
  process.env.BURNOFF_HOME = path.join(homeDir, '.burnoff');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(spendDir, { recursive: true });
  try {
    const nowMs = Date.UTC(2026, 11, 5, 12, 0, 0);
    const baseLine = renderBurnoffStatusLine({ session_id: 's1', cwd: wsDir }, { cwd: wsDir, homeDir, nowMs });
    assert.equal(baseLine.includes('today about'), false);
    assert.equal(baseLine.includes('session about'), false);

    // Corrupt spend file with maxDailyTokens set never throws
    fs.writeFileSync(path.join(wsDir, '.burnoff.yaml'), 'mode: coach\nbudget:\n  maxDailyTokens: 2000000\n', 'utf8');
    clearBurnoffPolicyCache();
    fs.writeFileSync(path.join(spendDir, 'daily-spend-2026-12-05.json'), '{broken json', 'utf8');
    const badLine = renderBurnoffStatusLine(
      { session_id: 's1', cwd: wsDir, context_window: { used_percentage: 20 } },
      { cwd: wsDir, homeDir, nowMs }
    );
    assert.match(badLine, /today about 0% of 2M/);

    fs.writeFileSync(
      path.join(spendDir, 'daily-spend-2026-12-05.json'),
      JSON.stringify({ totalTokens: 900_000, sessions: { s1: { tokens: 400_000 } } }),
      'utf8'
    );
    const dailyLine = renderBurnoffStatusLine(
      { session_id: 's1', cwd: wsDir, context_window: { used_percentage: 40 } },
      { cwd: wsDir, homeDir, nowMs }
    );
    assert.match(dailyLine, /today about 45% of 2M/);

    fs.writeFileSync(path.join(wsDir, '.burnoff.yaml'), 'mode: coach\nbudget:\n  maxSessionTokens: 500000\n', 'utf8');
    clearBurnoffPolicyCache();
    const sessLine = renderBurnoffStatusLine(
      { session_id: 's1', cwd: wsDir, context_window: { used_percentage: 40 } },
      { cwd: wsDir, homeDir, nowMs }
    );
    assert.match(sessLine, /session about 80% of 500k/);
  } finally {
    clearBurnoffPolicyCache();
    if (prevHome !== undefined) process.env.BURNOFF_HOME = prevHome;
    else delete process.env.BURNOFF_HOME;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stop fires budget-half, budget-80, and budget-full once each per calendar day in Coach mode without blocking', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-stop-budget-'));
  const prevHome = process.env.BURNOFF_HOME;
  const homeDir = path.join(tmpDir, 'home');
  const wsDir = path.join(tmpDir, 'repo');
  const spendDir = path.join(homeDir, '.burnoff', 'state');
  process.env.BURNOFF_HOME = path.join(homeDir, '.burnoff');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(spendDir, { recursive: true });
  try {
    fs.writeFileSync(path.join(wsDir, '.burnoff.yaml'), 'mode: coach\nbudget:\n  maxDailyTokens: 1000000\n', 'utf8');
    clearBurnoffPolicyCache();
    const t0 = Date.UTC(2026, 11, 5, 10, 0, 0);
    const spendPath = path.join(spendDir, 'daily-spend-2026-12-05.json');

    const runStopAt = (tokens, sid, ts) => {
      fs.writeFileSync(spendPath, JSON.stringify({ totalTokens: tokens, sessions: { [sid]: { tokens } } }), 'utf8');
      return runSessionLifecycleHook(
        { hook_event_name: 'Stop', session_id: sid, cwd: wsDir },
        { cwd: wsDir, homeDir, nowMs: ts }
      );
    };

    const r50 = runStopAt(520_000, 's-b1', t0);
    assert.equal(r50.exitCode, 0);
    assert.match(JSON.parse(r50.stdout).systemMessage, /half of today's token budget/);

    // Repeating at 55% stays silent
    const r55 = runStopAt(550_000, 's-b2', t0 + 400_000);
    assert.equal(r55.stdout, '');

    const r80 = runStopAt(810_000, 's-b2', t0 + 800_000);
    assert.match(JSON.parse(r80.stdout).systemMessage, /About 80% of today's token budget is used/);

    const r100 = runStopAt(1_050_000, 's-b3', t0 + 1_200_000);
    assert.equal(r100.exitCode, 0);
    assert.match(JSON.parse(r100.stdout).systemMessage, /Today's token budget is used up/);

    // Repeating at 110% stays silent
    assert.equal(runStopAt(1_100_000, 's-b4', t0 + 1_600_000).stdout, '');
    const fires = readFireLogEntries(wsDir, { homeDir });
    assert.deepEqual(
      fires.map((f) => f.tipId),
      ['budget-half', 'budget-80', 'budget-full']
    );
  } finally {
    clearBurnoffPolicyCache();
    if (prevHome !== undefined) process.env.BURNOFF_HOME = prevHome;
    else delete process.env.BURNOFF_HOME;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
