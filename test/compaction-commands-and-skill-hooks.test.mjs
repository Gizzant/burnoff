import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runSessionLifecycleHook } from '../src/guards/session-hook.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import {
  buildClaudeHooksConfig,
  buildClaudePluginHooksManifest,
  initBurnoff,
  uninstallBurnoff
} from '../src/cli/init.mjs';
import { CLAUDE_WORKTREE_DEDUP_MIN_VERSION, runClaudeStartupAudit } from '../src/cli/startup-audit.mjs';
import { resolveModelRateCard, valuateCall } from '../src/config/pricing.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTmpDir(prefix = 'burnoff-p9-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function extractBasenames(groups = []) {
  const names = [];
  for (const g of groups || []) {
    for (const h of g?.hooks || []) {
      const cmd = String(h?.command || '');
      const m = cmd.match(/([a-z0-9_-]+\.mjs)/i);
      if (m) names.push(m[1]);
    }
  }
  return names;
}

// 2. Hooks Parity + Install/Uninstall Round-Trip
test('Claude hooks config parity with hooks/hooks.json and PreSkillShellCommand install/uninstall round-trip', () => {
  const disk = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf8'));
  const expectedManifest = buildClaudePluginHooksManifest();
  assert.deepEqual(disk, expectedManifest);
  const generated = expectedManifest.hooks;
  const diskKeys = Object.keys(disk.hooks);
  const generatedKeys = Object.keys(generated);

  assert.deepEqual([...generatedKeys].sort(), [...diskKeys].sort());
  for (const key of diskKeys) {
    assert.ok(Array.isArray(generated[key]), `Missing generated hook event: ${key}`);
    assert.deepEqual(extractBasenames(generated[key]), extractBasenames(disk.hooks[key]));
    assert.deepEqual(
      (disk.hooks[key] || []).map((g) => g.matcher ?? null),
      (generated[key] || []).map((g) => g.matcher ?? null),
      `Hook matcher mismatch for ${key}`
    );
  }
  const optInSkillConfig = buildClaudeHooksConfig({ includePreSkillShellCommand: true });
  assert.ok(optInSkillConfig.PreSkillShellCommand?.[0]?.hooks?.[0]?.command?.includes('pre-tool-use.mjs'));

  const dir = makeTmpDir();
  try {
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    const localSettingsPath = path.join(dir, '.claude', 'settings.local.json');
    fs.writeFileSync(
      localSettingsPath,
      JSON.stringify({
        hooks: {
          PreSkillShellCommand: [{ hooks: [{ type: 'command', command: 'echo user-skill-guard' }] }]
        }
      })
    );

    initBurnoff({ cwd: dir, useShim: false, claudeVersion: '2.1.332' });
    const installed = JSON.parse(fs.readFileSync(localSettingsPath, 'utf8'));
    assert.equal(installed.hooks.PreSkillShellCommand.length, 2);

    uninstallBurnoff({ cwd: dir });
    const uninstalled = JSON.parse(fs.readFileSync(localSettingsPath, 'utf8'));
    assert.equal(uninstalled.hooks.PreSkillShellCommand.length, 1);
    assert.equal(uninstalled.hooks.PreSkillShellCommand[0].hooks[0].command, 'echo user-skill-guard');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 3. PreSkillShellCommand end-to-end exit-code contract
test('PreSkillShellCommand blocks destructive inline skill command via exit 2 and never emits PreToolUse JSON', () => {
  const dir = makeTmpDir();
  try {
    const blocked = runPreToolUseHook(
      {
        hook_event_name: 'PreSkillShellCommand',
        session_id: 'p9-skill-block',
        cwd: dir,
        command: 'rm -rf src/'
      },
      { cwd: dir, homeDir: dir, persistState: false, recordLedger: false, safetyGuards: 'on' }
    );
    assert.equal(blocked.exitCode, 2);
    assert.equal(blocked.stdout, '');
    assert.ok(blocked.stderr.length > 0);
    assert.ok(!blocked.stderr.includes('PreToolUse'));

    const allowed = runPreToolUseHook(
      {
        hook_event_name: 'PreSkillShellCommand',
        session_id: 'p9-skill-allow',
        cwd: dir,
        shell_command: 'git status --short'
      },
      { cwd: dir, homeDir: dir, persistState: false, recordLedger: false, safetyGuards: 'on' }
    );
    assert.equal(allowed.exitCode, 0);
    assert.equal(allowed.stdout, '');
    assert.equal(allowed.stderr, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 4. BO-CFG-13 version-gated .claude/worktrees lint
test('BO-CFG-13 warns on Claude Code < 2.1.332 with .claude/worktrees and passes >= 2.1.332 or without worktrees', () => {
  assert.equal(CLAUDE_WORKTREE_DEDUP_MIN_VERSION, '2.1.332');
  const dir = makeTmpDir();
  try {
    fs.mkdirSync(path.join(dir, '.claude', 'worktrees', 'wt1'), { recursive: true });

    const oldRes = runClaudeStartupAudit({
      cwd: dir,
      homeDir: dir,
      repoOnly: true,
      claudeCodeVersion: '2.1.331'
    });
    const bo13 = oldRes.lints.find((l) => l.ruleId === 'BO-CFG-13');
    assert.ok(bo13);
    assert.equal(bo13.severity, 'warn');

    const fixedRes = runClaudeStartupAudit({
      cwd: dir,
      homeDir: dir,
      repoOnly: true,
      claudeCodeVersion: '2.1.332'
    });
    assert.equal(
      fixedRes.lints.some((l) => l.ruleId === 'BO-CFG-13'),
      false
    );

    fs.rmSync(path.join(dir, '.claude', 'worktrees'), { recursive: true, force: true });
    const noWtRes = runClaudeStartupAudit({
      cwd: dir,
      homeDir: dir,
      repoOnly: true,
      claudeCodeVersion: '2.1.331'
    });
    assert.equal(
      noWtRes.lints.some((l) => l.ruleId === 'BO-CFG-13'),
      false
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 5. OpenAI GPT-6.2 Astra & GPT-6.2 Sol pricing cards
test('Pricing: resolves GPT-6.2 Astra and GPT-6.2 Sol below and above the 272k cliff', () => {
  for (const alias of ['gpt-6.2-astra', 'gpt-6-2-astra', 'openai/gpt-6.2-astra']) {
    const shortCard = resolveModelRateCard({ model: alias, promptTokens: 200_000 });
    assert.equal(shortCard.unmappedModel, false);
    assert.equal(shortCard.modelId, 'gpt-6.2-astra');
    assert.equal(shortCard.inputPer1M, 8.0);
    assert.equal(shortCard.cachedReadPer1M, 0.4);
    assert.equal(shortCard.write5mPer1M, 10.0);
    assert.equal(shortCard.write1hPer1M, 20.0);
    assert.equal(shortCard.outputPer1M, 40.0);

    const longCard = resolveModelRateCard({ model: alias, promptTokens: 300_000 });
    assert.equal(longCard.inLongContextCliff, true);
    assert.equal(longCard.inputPer1M, 16.0);
    assert.equal(longCard.cachedReadPer1M, 0.8);
    assert.equal(longCard.outputPer1M, 60.0);
  }

  const solShort = valuateCall({
    model: 'openai/gpt-6.2-sol',
    uncachedTokens: 100_000,
    cachedTokens: 0,
    outputTokens: 50_000
  });
  assert.equal(solShort.card.modelId, 'gpt-6.2-sol');
  assert.ok(Math.abs(solShort.totalEstimatedUsd - 0.7) < 1e-9);

  const solLong = resolveModelRateCard({ model: 'gpt-6-2-sol', promptTokens: 280_000 });
  assert.equal(solLong.inLongContextCliff, true);
  assert.equal(solLong.inputPer1M, 4.0);
  assert.equal(solLong.cachedReadPer1M, 0.2);
  assert.equal(solLong.outputPer1M, 15.0);
});

// 7. BO-CFG-14 & BO-CFG-15 info notes with issueCount === 0
test('BO-CFG-14 and BO-CFG-15 emit info-only notes and keep summary.issueCount === 0', () => {
  const dir = makeTmpDir();
  try {
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.claude', 'settings.json'),
      JSON.stringify({
        enabledPlugins: { 'typescript-lsp@official': true },
        hooks: {
          PreToolUse: [{ matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'npx tsc --noEmit' }] }]
        }
      })
    );

    // With explicit cleanupPeriodDays missing in user settings (~/.claude/settings.json)
    const homeDir = path.join(dir, 'home');
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, '.claude', 'settings.json'),
      JSON.stringify({ model: 'claude-sonnet-5-5', idleCompaction: false })
    );

    const binDir = path.join(dir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(binDir, 'typescript-language-server.cmd'), '@echo off\r\nexit /b 0\r\n');
    } else {
      const binFile = path.join(binDir, 'typescript-language-server');
      fs.writeFileSync(binFile, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.chmodSync(binFile, 0o755);
    }

    const res = runClaudeStartupAudit({
      cwd: dir,
      homeDir,
      repoOnly: false,
      claudeCodeVersion: '2.1.332',
      env: { PATH: binDir, Path: binDir, PATHEXT: '.EXE;.CMD;.BAT;.COM' }
    });
    const bo14 = res.lints.find((l) => l.ruleId === 'BO-CFG-14');
    const bo15 = res.lints.find((l) => l.ruleId === 'BO-CFG-15');
    assert.ok(bo14);
    assert.equal(bo14.severity, 'info');
    assert.ok(bo15);
    assert.equal(bo15.severity, 'info');
    assert.equal(res.summary.issueCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
