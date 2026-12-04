import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  OVERRIDE_RATE_BUDGET_PCT,
  appendFireLogEntry,
  readFireLogEntries,
  summarizeGuardrailPressure
} from '../src/storage/fire-log.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { formatAuditReport } from '../src/cli/audit-format.mjs';

test('W3.2: summarizeGuardrailPressure computes per-rule override rate, 10% budget flag, and read-clamp extra round trips', () => {
  const fireEntries = [
    // DET-09: 4 fires, 1 explicit override -> 25% (> 10% budget)
    {
      ts: 1000,
      sessionId: 's1',
      ruleId: 'DET-09',
      action: 'ask',
      tool: 'Edit',
      target: 'src/a.mjs',
      opClass: 'edit-thrash'
    },
    {
      ts: 1100,
      sessionId: 's1',
      ruleId: 'DET-09',
      action: 'override',
      tool: 'Edit',
      target: 'src/a.mjs',
      opClass: 'edit-thrash'
    },
    {
      ts: 1200,
      sessionId: 's1',
      ruleId: 'DET-09',
      action: 'ask',
      tool: 'Edit',
      target: 'src/a.mjs',
      opClass: 'edit-thrash'
    },
    {
      ts: 1300,
      sessionId: 's1',
      ruleId: 'DET-09',
      action: 'ask',
      tool: 'Edit',
      target: 'src/b.mjs',
      opClass: 'edit-thrash'
    },
    {
      ts: 1400,
      sessionId: 's1',
      ruleId: 'DET-09',
      action: 'ask',
      tool: 'Edit',
      target: 'src/c.mjs',
      opClass: 'edit-thrash'
    },
    // DET-06: 2 clamp fires, 1 followed by second Read of logs/app.log within 5 calls
    {
      ts: 2000,
      sessionId: 's1',
      ruleId: 'DET-06',
      action: 'clamp',
      tool: 'Read',
      target: 'logs/app.log',
      opClass: 'flood-read'
    },
    {
      ts: 5000,
      sessionId: 's1',
      ruleId: 'DET-06',
      action: 'clamp',
      tool: 'Read',
      target: 'logs/other.log',
      opClass: 'flood-read'
    }
  ];
  const sessionToolCallsBySession = new Map([
    [
      's1',
      [
        { ts: 2000, tool: 'Read', filePath: 'logs/app.log' },
        { ts: 2100, tool: 'Bash', command: 'echo ok' },
        { ts: 2200, tool: 'Read', filePath: 'logs/app.log' },
        { ts: 5000, tool: 'Read', filePath: 'logs/other.log' },
        { ts: 5100, tool: 'Bash', command: 'npm test' }
      ]
    ]
  ]);

  const gp = summarizeGuardrailPressure({ fireEntries, sessionToolCallsBySession });
  assert.equal(gp.overrideRateBudgetPct, OVERRIDE_RATE_BUDGET_PCT);
  assert.equal(gp.totalFires, 6);

  const det09 = gp.overrideRatesByRule.find((r) => r.ruleId === 'DET-09');
  assert.ok(det09);
  assert.equal(det09.fires, 4);
  assert.equal(det09.overrides, 1);
  assert.equal(det09.overrideRatePct, 25);
  assert.equal(det09.overBudget, true);

  assert.equal(gp.readClampExtraRoundTrips.clampFires, 2);
  assert.equal(gp.readClampExtraRoundTrips.extraRoundTrips, 1);
  assert.equal(gp.readClampExtraRoundTrips.extraRoundTripRatePct, 50);

  const rendered = formatAuditReport({
    totals: { sessions: 1, turns: 1, totalTokens: 100, cacheHitPct: 0, estimatedCostUsd: 0 },
    guardrailPressure: gp,
    sessions: []
  });
  assert.match(rendered, /Override Rate: DET-09=25% \(1\/4\) \[OVER BUDGET\]/);
  assert.match(rendered, /Clamp Retries: 1\/2 \(50%\) extra same-file read/);
});

test('W3.2: snoozed ask verdict records action=override entry in local fire log', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-w3-override-'));
  fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'mode: auto\n', 'utf8');
  const homeDir = path.join(tmpDir, 'home');
  try {
    fs.mkdirSync(homeDir, { recursive: true });
    const bigLog = path.join(tmpDir, 'huge.log');
    fs.writeFileSync(bigLog, 'INFO line\n'.repeat(2500), 'utf8');
    appendFireLogEntry(
      {
        ts: Date.now() - 1000,
        sessionId: 's-ovr',
        ruleId: 'DET-07',
        action: 'ask',
        tool: 'Bash',
        target: `cat ${bigLog}`,
        opClass: 'unbounded-shell'
      },
      { cwd: tmpDir, homeDir }
    );
    const res = runPreToolUseHook(
      { session_id: 's-ovr', tool_name: 'Bash', tool_input: { command: `cat ${bigLog}` }, cwd: tmpDir },
      {
        cwd: tmpDir,
        homeDir,
        persistState: true,
        recordLedger: false,
        snoozes: [{ id: 'g1', detectorId: 'DET-07', scope: 'huge.log', remaining: 1, expiresAtMs: Date.now() + 60_000 }]
      }
    );
    assert.equal(res.exitCode, 0);
    assert.equal(res.verdict?.snoozed, true);

    const entries = readFireLogEntries(tmpDir, { homeDir });
    assert.ok(entries.some((e) => e.ruleId === 'DET-07' && e.action === 'override'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
