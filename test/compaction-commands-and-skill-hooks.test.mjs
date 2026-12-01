import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { recordToolOutcomeAtomicSync } from '../src/guards/loop-breaker.mjs';
import {
  DEFAULT_BATON_MAX_BYTES,
  getCompactionBatonPath,
  writeCompactionBatonAtomicSync,
  consumeCompactionBatonSync
} from '../src/guards/compaction-baton.mjs';
import { runSessionLifecycleHook } from '../src/guards/session-hook.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { evaluateDet08EditIntegrityGuard, countTestAssertions } from '../src/guards/rules/det-08-test-integrity.mjs';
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

// 1. BO-CMP-01 Command Ring Buffer
test('BO-CMP-01: records scrubbed recent pass/fail commands across PreCompact -> SessionStart baton', () => {
  const dir = makeTmpDir();
  try {
    const sid = 'p9-cmp-01';
    const opts = { cwd: dir, homeDir: dir, persistState: true };
    const t0 = 1_800_000_000_000;

    // Duplicate consecutive passed entry should collapse, secret should be redacted, >8 wraps oldest
    for (let i = 1; i <= 9; i += 1) {
      recordToolOutcomeAtomicSync(
        sid,
        {
          toolName: 'Bash',
          command:
            i === 9
              ? 'curl -H "Authorization: Bearer sk-live-secretvalue1234567890abcd" https://api.test'
              : `npm run check-${i}`,
          failed: i % 3 === 0,
          nowMs: t0 + i * 100
        },
        opts
      );
    }
    recordToolOutcomeAtomicSync(
      sid,
      {
        toolName: 'Bash',
        command: 'curl -H "Authorization: Bearer sk-live-secretvalue1234567890abcd" https://api.test',
        failed: true,
        nowMs: t0 + 1000
      },
      opts
    );

    const compactRes = runSessionLifecycleHook(
      { hook_event_name: 'PreCompact', session_id: sid, cwd: dir, model: 'claude-sonnet-5-5' },
      { cwd: dir, homeDir: dir, nowMs: t0 + 2000 }
    );
    assert.equal(compactRes.exitCode, 0);

    const batonPath = getCompactionBatonPath(dir, sid, { homeDir: dir });
    const rawBaton = JSON.parse(fs.readFileSync(batonPath, 'utf8'));
    assert.ok(fs.statSync(batonPath).size <= DEFAULT_BATON_MAX_BYTES);
    assert.equal(rawBaton.recentCommands.length, 8);
    assert.ok(!rawBaton.recentCommands.some((c) => c.includes('check-1')));
    assert.ok(rawBaton.recentCommands[0].includes('check-2'));
    assert.ok(!JSON.stringify(rawBaton.recentCommands).includes('sk-live-secretvalue1234567890abcd'));
    assert.ok(rawBaton.recentCommands[rawBaton.recentCommands.length - 1].startsWith('[failed] '));

    const startRes = runSessionLifecycleHook(
      { hook_event_name: 'SessionStart', source: 'compact', session_id: sid, cwd: dir },
      { cwd: dir, homeDir: dir, nowMs: t0 + 3000 }
    );
    assert.equal(startRes.exitCode, 0);
    assert.match(startRes.stdout, /- Recent commands:/);
    assert.match(startRes.stdout, /\[passed\] npm run check-2/);
    assert.ok(!startRes.stdout.includes('sk-live-secretvalue1234567890abcd'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BO-CMP-01: oldest recentCommands trim first when baton exceeds tight maxBytes', () => {
  const dir = makeTmpDir();
  try {
    const cmds = Array.from({ length: 8 }, (_, idx) => ({
      status: idx % 2 === 0 ? 'passed' : 'failed',
      command: `cmd-slot-${idx + 1} --flag=${'x'.repeat(60)}`
    }));
    const res = writeCompactionBatonAtomicSync(
      dir,
      'p9-trim',
      {
        model: 'claude-opus-5-5',
        recentEditedFiles: ['src/keep-me.mjs'],
        recentCommands: cmds,
        activeConstraints: ['constraint-alpha', 'constraint-beta']
      },
      { homeDir: dir, maxBytes: 700, nowMs: 1_800_000_000_000 }
    );
    assert.equal(res.written, true);
    assert.ok(res.bytes <= 700);
    assert.ok(res.baton.recentCommands.length < 8);
    if (res.baton.recentCommands.length > 0) {
      assert.ok(res.baton.recentCommands[res.baton.recentCommands.length - 1].includes('cmd-slot-8'));
    }
    const consumed = consumeCompactionBatonSync(dir, 'p9-trim', { homeDir: dir, nowMs: 1_800_000_001_000 });
    assert.ok(consumed?.context?.includes('src/keep-me.mjs'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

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
      { cwd: dir, homeDir: dir, persistState: false, recordLedger: false }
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
      { cwd: dir, homeDir: dir, persistState: false, recordLedger: false }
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

// 6. DET-08 ASSERTION_COUNT_DROP advisory + non-test exemption + skip escalation
test('DET-08 ASSERTION_COUNT_DROP emits advisory on >=50% drop in test files and keeps .skip escalation', () => {
  const sixAssertions = [
    'assert.equal(a, 1);',
    'assert.equal(b, 2);',
    'assert.equal(c, 3);',
    'assert.equal(d, 4);',
    'expect(e).toBe(5);',
    'expect(f).toBe(6);'
  ].join('\n');
  const twoAssertions = ['assert.equal(a, 1);', 'assert.equal(b, 2);'].join('\n');

  assert.equal(countTestAssertions(sixAssertions), 6);
  assert.equal(countTestAssertions('// assert.equal(a, 1);\nassert.equal(b, 2);'), 1);

  const adv = evaluateDet08EditIntegrityGuard({
    toolName: 'Edit',
    filePath: 'test/example.test.mjs',
    toolInput: { old_string: sixAssertions, new_string: twoAssertions },
    mode: 'guard'
  });
  assert.equal(adv.triggered, true);
  assert.equal(adv.decision, 'allow');
  assert.equal(adv.subType, 'ASSERTION_COUNT_DROP');
  assert.match(adv.additionalContext, /assertion count drop \(6 -> 2 assertions\)/);

  const nonTest = evaluateDet08EditIntegrityGuard({
    toolName: 'Edit',
    filePath: 'src/helper.mjs',
    toolInput: { old_string: sixAssertions, new_string: twoAssertions },
    mode: 'guard'
  });
  assert.equal(nonTest.triggered, false);

  const skipAndDrop = evaluateDet08EditIntegrityGuard({
    toolName: 'Edit',
    filePath: 'test/example.test.mjs',
    toolInput: { old_string: sixAssertions, new_string: `it.${'skip'}('disabled', () => {});\n${twoAssertions}` },
    mode: 'guard'
  });
  assert.equal(skipAndDrop.triggered, true);
  assert.equal(skipAndDrop.decision, 'ask');
  assert.equal(skipAndDrop.subType, 'TEST_WEAKENING');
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
