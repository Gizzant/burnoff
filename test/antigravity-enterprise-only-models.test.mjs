/**
 * @file test/antigravity-enterprise-only-models.test.mjs
 * Regression tests for the item approved from the 2026-12-14 AI dev workflow brief:
 * Antigravity still lists Gemini 4 Argon and Gemini 3.8 Flash for Enterprise plans, so BO-CFG-09 must
 * warn ("removed from Free/Pro/Ultra; still listed for Enterprise") rather than report an error-level sunset.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { RETIRED_MODELS_SPEC } from '../src/cli/startup-audit/telemetry-scan.mjs';
import { runAntigravityStartupAudit } from '../src/cli/startup-audit.mjs';

function auditWithModel(model, nowIso) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-brief-1214-'));
  try {
    const home = path.join(tmp, 'home');
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    const res = runAntigravityStartupAudit({
      homeDir: home,
      cwd: ws,
      env: { GEMINI_MODEL: model },
      nowMs: Date.parse(nowIso)
    });
    return res.lints.filter((l) => l.ruleId === 'BO-CFG-09' && l.message.includes(model));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('RETIRED_MODELS_SPEC marks Argon and 3.8 Flash enterprise-only on Antigravity', () => {
  for (const id of ['gemini-4-argon', 'gemini-3.8-flash']) {
    assert.equal(RETIRED_MODELS_SPEC[id].antigravity.status, 'enterprise_only', id);
    assert.equal(RETIRED_MODELS_SPEC[id].antigravity.checkedOn, '2026-12-21', id);
  }
  assert.equal(RETIRED_MODELS_SPEC['claude-opus-4-6'].antigravity.status, 'leaving_soon');
});

test('BO-CFG-09 warns (never errors) for enterprise-only Antigravity models after the plan removal date', () => {
  for (const model of ['gemini-4-argon', 'gemini-3.8-flash']) {
    for (const nowIso of ['2026-11-27T12:00:00Z', '2026-12-14T12:00:00Z']) {
      const lints = auditWithModel(model, nowIso);
      assert.equal(lints.length, 1, `${model} @ ${nowIso}`);
      assert.equal(lints[0].severity, 'warn', `${model} @ ${nowIso}`);
      assert.match(lints[0].message, /Enterprise/);
      assert.doesNotMatch(lints[0].message, /sunset/);
      assert.equal(lints[0].checkedOn, '2026-12-21');
    }
  }
});

test('BO-CFG-09 Argon warning mentions the Gemini API reroute to Carbon', () => {
  const [lint] = auditWithModel('gemini-4-argon', '2026-12-21T12:00:00Z');
  assert.match(lint.remediation, /gemini-4-carbon/);
  assert.match(lint.remediation, /2026-12-15/);
});

test('BO-CFG-09 still errors for models that left Antigravity entirely', () => {
  const lints = auditWithModel('claude-opus-4-6', '2026-12-14T12:00:00Z');
  assert.equal(lints.length, 1);
  assert.equal(lints[0].severity, 'error');
  assert.match(lints[0].message, /Antigravity sunset 2026-11-30/);
});
