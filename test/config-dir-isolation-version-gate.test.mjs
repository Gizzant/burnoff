/**
 * @file test/config-dir-isolation-version-gate.test.mjs
 * Regression tests for the item approved from the 2026-12-15 AI dev workflow brief:
 * Claude Code v2.1.347 stops loading `~/.claude` instructions when `CLAUDE_CONFIG_DIR` is set,
 * so BO-CFG-27 must not warn about the ancestor leak on >= 2.1.347.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  auditClaudeConfigDirAncestorLeak,
  CLAUDE_CONFIG_DIR_ISOLATION_MIN_VERSION
} from '../src/cli/startup-audit/hook-audit.mjs';
import { runClaudeStartupAudit } from '../src/cli/startup-audit.mjs';

function setupFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-brief-1215-'));
  const home = path.join(tmp, 'home');
  const project = path.join(home, 'personal', 'some-project');
  const profile = path.join(home, '.claude-personal');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '# Work rules\n'.repeat(200), 'utf8');
  return { tmp, home, project, profile };
}

function run(fx, claudeCodeVersion) {
  return auditClaudeConfigDirAncestorLeak({
    env: { CLAUDE_CONFIG_DIR: fx.profile },
    cwd: fx.project,
    homeDir: fx.home,
    claudeCodeVersion
  });
}

test('BO-CFG-27 isolation threshold is 2.1.347', () => {
  assert.equal(CLAUDE_CONFIG_DIR_ISOLATION_MIN_VERSION, '2.1.347');
});

test('BO-CFG-27 on >= 2.1.347 drops the leak warning and emits an info note instead', () => {
  const fx = setupFixture();
  try {
    for (const version of ['2.1.347', '2.1.353']) {
      const res = run(fx, version);
      assert.equal(res.status, 'info', version);
      assert.equal(res.lints.length, 1, version);
      const lint = res.lints[0];
      assert.equal(lint.ruleId, 'BO-CFG-27');
      assert.equal(lint.severity, 'info');
      assert.match(lint.message, /no longer load/);
      assert.match(lint.remediation, /@~\/\.claude\/CLAUDE\.md/);
      assert.doesNotMatch(lint.remediation, /claudeMdExcludes/);
      assert.equal(res.estTokens, 0);
    }
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test('BO-CFG-27 keeps the warning below 2.1.347 and when the version is unknown', () => {
  const fx = setupFixture();
  try {
    for (const version of ['2.1.346', null, undefined, 'not-a-version']) {
      const res = run(fx, version);
      assert.equal(res.status, 'warn', String(version));
      assert.equal(res.lints[0].severity, 'warn');
      assert.match(res.lints[0].remediation, /claudeMdExcludes/);
    }
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test('BO-CFG-27 is silent on >= 2.1.347 when the profile CLAUDE.md already imports ~/.claude/CLAUDE.md', () => {
  const fx = setupFixture();
  try {
    fs.writeFileSync(path.join(fx.profile, 'CLAUDE.md'), '# Personal\n@~/.claude/CLAUDE.md\n', 'utf8');
    const res = run(fx, '2.1.347');
    assert.equal(res.status, 'pass');
    assert.deepEqual(res.lints, []);
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test('runClaudeStartupAudit passes the detected Claude Code version into BO-CFG-27', () => {
  const fx = setupFixture();
  try {
    const base = { homeDir: fx.home, cwd: fx.project, env: { CLAUDE_CONFIG_DIR: fx.profile } };
    const pick = (r) => r.lints.filter((l) => l.ruleId === 'BO-CFG-27').map((l) => l.severity);
    assert.deepEqual(pick(runClaudeStartupAudit({ ...base, claudeCodeVersion: '2.1.353' })), ['info']);
    assert.deepEqual(pick(runClaudeStartupAudit({ ...base, claudeCodeVersion: '2.1.340' })), ['warn']);
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});
