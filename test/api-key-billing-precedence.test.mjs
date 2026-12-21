/**
 * @file test/api-key-billing-precedence.test.mjs
 * Regression tests for the item approved from the 2026-12-05 AI dev workflow brief:
 * `ANTHROPIC_API_KEY` outranks a subscription login and is always used by `claude -p` / SDK runs, so
 * the startup audit warns (BO-CFG-29) when a key and a saved Claude login are both present.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { auditApiKeyBillingPrecedence } from '../src/cli/startup-audit/api-key-precedence.mjs';
import { runClaudeStartupAudit } from '../src/cli/startup-audit.mjs';

const SECRET = 'sk-ant-test-DO-NOT-PRINT-123456';

function fixture({ withLogin = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-brief-1205-'));
  const home = path.join(tmp, 'home');
  const ws = path.join(home, 'proj');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  if (withLogin) fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"x":"never read"}', 'utf8');
  return { tmp, home, ws };
}

function audit(fx, env, extra = {}) {
  return auditApiKeyBillingPrecedence({ env, homeDir: fx.home, platform: 'linux', ...extra });
}

test('BO-CFG-29 warns when an API key and a saved Claude login are both present', () => {
  const fx = fixture();
  try {
    const res = audit(fx, { ANTHROPIC_API_KEY: SECRET });
    assert.equal(res.status, 'warn');
    assert.equal(res.lints.length, 1);
    const lint = res.lints[0];
    assert.equal(lint.ruleId, 'BO-CFG-29');
    assert.equal(lint.severity, 'warn');
    assert.match(lint.message, /ANTHROPIC_API_KEY/);
    assert.match(lint.message, /claude -p/);
    assert.match(lint.remediation, /\/status/);
    assert.equal(JSON.stringify(res).includes(SECRET), false, 'key value must never be echoed');

    const token = audit(fx, { ANTHROPIC_AUTH_TOKEN: SECRET });
    assert.match(token.lints[0].message, /ANTHROPIC_AUTH_TOKEN/);
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test('BO-CFG-29 sees a key set in a settings env layer and names that file', () => {
  const fx = fixture();
  try {
    const res = audit(
      fx,
      {},
      {
        settingsLayers: [{ label: '~/.claude/settings.json', doc: { parsed: { env: { ANTHROPIC_API_KEY: SECRET } } } }]
      }
    );
    assert.equal(res.lints.length, 1);
    assert.equal(res.lints[0].file, '~/.claude/settings.json');
    assert.equal(JSON.stringify(res).includes(SECRET), false);
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test('BO-CFG-29 follows CLAUDE_CONFIG_DIR when looking for the saved login', () => {
  const fx = fixture({ withLogin: false });
  try {
    const profile = path.join(fx.home, '.claude-work');
    fs.mkdirSync(profile, { recursive: true });
    fs.writeFileSync(path.join(profile, '.credentials.json'), '{}', 'utf8');
    assert.equal(audit(fx, { ANTHROPIC_API_KEY: SECRET }).lints.length, 0);
    assert.equal(audit(fx, { ANTHROPIC_API_KEY: SECRET, CLAUDE_CONFIG_DIR: profile }).lints.length, 1);
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test('BO-CFG-29 stays quiet without a key, without a login, on cloud providers, gateways, CI, or repo-only', () => {
  const fx = fixture();
  const noLogin = fixture({ withLogin: false });
  try {
    assert.deepEqual(audit(fx, {}).lints, [], 'no key');
    assert.deepEqual(audit(noLogin, { ANTHROPIC_API_KEY: SECRET }).lints, [], 'no saved login');
    for (const flag of ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) {
      assert.deepEqual(audit(fx, { ANTHROPIC_API_KEY: SECRET, [flag]: '1' }).lints, [], flag);
    }
    assert.deepEqual(
      audit(fx, { ANTHROPIC_AUTH_TOKEN: SECRET, ANTHROPIC_BASE_URL: 'https://gw.example.com' }).lints,
      [],
      'custom gateway'
    );
    assert.deepEqual(audit(fx, { ANTHROPIC_API_KEY: SECRET, CI: 'true' }).lints, [], 'CI');
    assert.deepEqual(audit(fx, { ANTHROPIC_API_KEY: SECRET }, { repoOnly: true }).lints, [], 'repo-only');
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
    fs.rmSync(noLogin.tmp, { recursive: true, force: true });
  }
});

test('BO-CFG-29 is an info note on macOS, where the login lives in the Keychain and cannot be seen', () => {
  const fx = fixture({ withLogin: false });
  try {
    const res = audit(fx, { ANTHROPIC_API_KEY: SECRET }, { platform: 'darwin' });
    assert.equal(res.status, 'info');
    assert.equal(res.lints[0].severity, 'info');
    assert.match(res.lints[0].message, /Keychain/);
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test('runClaudeStartupAudit surfaces BO-CFG-29 and never prints the key', () => {
  const fx = fixture();
  try {
    const res = runClaudeStartupAudit({
      homeDir: fx.home,
      cwd: fx.ws,
      env: { ANTHROPIC_API_KEY: SECRET },
      hostPlatform: 'linux'
    });
    assert.equal(res.lints.filter((l) => l.ruleId === 'BO-CFG-29').length, 1);
    assert.equal(JSON.stringify(res).includes(SECRET), false);
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});
