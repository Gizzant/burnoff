/**
 * @file test/mode-enforcement.test.mjs
 * PR 2b matrix tests for Off / Coach / Auto enforcement, Ring-0 invariance,
 * `wouldHave` logging in fires.jsonl, Antigravity parity, and legacy pass-through.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { runPostToolUseHook } from '../src/guards/post-tool-engine.mjs';
import { runModelSwitchHook } from '../src/guards/model-switch-hook.mjs';
import { evaluateUserPromptSubmit } from '../src/guards/prompt-guard.mjs';
import { readBreakerStateSnapshot, updateBreakerStateAtomicSync } from '../src/guards/loop-breaker.mjs';
import { clearBurnoffPolicyCache } from '../src/config/policy.mjs';
import { normalizeEditThrashPath } from '../src/guards/rules/det-09-edit-thrash.mjs';
import { readFireLogEntries, recordHookFire } from '../src/storage/fire-log.mjs';

function makeTmpDir(prefix = 'burnoff-mode-enf-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  clearBurnoffPolicyCache();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

function writePolicyYaml(cwd, yamlText) {
  clearBurnoffPolicyCache();
  fs.writeFileSync(path.join(cwd, '.burnoff.yaml'), yamlText, 'utf8');
  clearBurnoffPolicyCache();
}

function writeLargeFixtures(tmpDir) {
  const bigRead = path.join(tmpDir, 'large-notes.txt');
  const lines = Array.from({ length: 550 }, (_, i) => `line_${i}: ${'a'.repeat(100)}`);
  fs.writeFileSync(bigRead, lines.join('\n'), 'utf8');

  const bigCode = path.join(tmpDir, 'rewrite-target.mjs');
  const codeLines = Array.from({ length: 240 }, (_, i) => `export const row_${i} = ${i};`);
  const origCode = codeLines.join('\n');
  fs.writeFileSync(bigCode, origCode, 'utf8');
  const rewrittenCode = [...codeLines.slice(0, 238), 'export const row_238 = 999;', codeLines[239]].join('\n');

  const minBundle = path.join(tmpDir, 'app.min.js');
  fs.writeFileSync(minBundle, 'var a=1;'.repeat(8_000), 'utf8');

  const thrashFile = path.join(tmpDir, 'thrash.mjs');
  fs.writeFileSync(thrashFile, 'export const x = 1;\nexport const y = 2;\n', 'utf8');

  return { bigRead, bigCode, rewrittenCode, minBundle, thrashFile };
}

function buildLoopMatrixCases(tmpDir, fx) {
  const nowMs = Date.now();
  return [
    {
      name: 'DET-04 ask (consecutiveFailures=3)',
      expectedWouldHave: 'ask',
      expectedCoachTipId: 'repeat-failure',
      invoke: (mode) =>
        runPreToolUseHook(
          { session_id: 'm1', cwd: tmpDir, tool_name: 'Bash', tool_input: { command: 'npm test' } },
          { cwd: tmpDir, effectiveMode: mode, persistState: false, consecutiveFailures: 3, maxConsecutiveFailures: 3 }
        ),
      assertAuto: (r) => assert.equal(r.verdict?.decision, 'ask')
    },
    {
      name: 'DET-04 strict deny',
      expectedWouldHave: 'deny',
      expectedCoachTipId: 'repeat-failure',
      invoke: (mode) =>
        runPreToolUseHook(
          { session_id: 'm2', cwd: tmpDir, tool_name: 'Bash', tool_input: { command: 'npm test' } },
          {
            cwd: tmpDir,
            effectiveMode: mode,
            persistState: false,
            consecutiveFailures: 6,
            maxConsecutiveFailures: 3,
            mode: 'strict'
          }
        ),
      assertAuto: (r) => assert.equal(r.verdict?.decision, 'deny')
    },
    {
      name: 'DET-05 subagent fanout deny',
      expectedWouldHave: 'deny',
      invoke: (mode) =>
        runPreToolUseHook(
          {
            session_id: 'm3',
            cwd: tmpDir,
            tool_name: 'Agent',
            tool_input: { subagent_type: 'Explore', prompt: 'search files' }
          },
          {
            cwd: tmpDir,
            effectiveMode: mode,
            persistState: false,
            subagentFanoutAction: 'deny',
            subagentMaxBurstCount: 2,
            recentSpawnTimestampsMs: [nowMs - 5000, nowMs - 3000, nowMs - 1000]
          }
        ),
      assertAuto: (r) => assert.equal(r.verdict?.decision, 'deny')
    },
    {
      name: 'DET-06 read clamp',
      expectedWouldHave: 'clamp',
      expectedCoachTipId: 'read-too-large',
      invoke: (mode) =>
        runPreToolUseHook(
          { session_id: 'm4', cwd: tmpDir, tool_name: 'Read', tool_input: { file_path: fx.bigRead } },
          { cwd: tmpDir, effectiveMode: mode, persistState: false }
        ),
      assertAuto: (r) => assert.ok(JSON.parse(r.stdout).hookSpecificOutput?.updatedInput)
    }
  ];
}

function buildEditSpendMatrixCases(tmpDir, fx) {
  const nowMs = Date.now();
  const recentEdits = [nowMs - 4000, nowMs - 3000, nowMs - 2000, nowMs - 1000];
  return [
    {
      name: 'DET-06 minified bundle deny',
      expectedWouldHave: 'deny',
      expectedCoachTipId: 'read-too-large',
      invoke: (mode) =>
        runPreToolUseHook(
          { session_id: 'm5', cwd: tmpDir, tool_name: 'Read', tool_input: { file_path: fx.minBundle } },
          { cwd: tmpDir, effectiveMode: mode, persistState: false }
        ),
      assertAuto: (r) => assert.equal(r.exitCode, 2)
    },
    {
      name: 'DET-07 stdout flood ask',
      expectedWouldHave: 'ask',
      expectedCoachTipId: 'output-too-long',
      invoke: (mode) =>
        runPreToolUseHook(
          { session_id: 'm6', cwd: tmpDir, tool_name: 'Bash', tool_input: { command: `cat ${fx.bigRead}` } },
          { cwd: tmpDir, effectiveMode: mode, persistState: false }
        ),
      assertAuto: (r) => assert.equal(r.verdict?.decision, 'ask')
    },
    {
      name: 'DET-09 edit thrash ask',
      expectedWouldHave: 'ask',
      expectedCoachTipId: 'edit-thrash',
      invoke: (mode) =>
        runPreToolUseHook(
          {
            session_id: 'm7',
            cwd: tmpDir,
            tool_name: 'Edit',
            tool_input: { file_path: fx.thrashFile, old_string: 'x = 1', new_string: 'x = 2' }
          },
          {
            cwd: tmpDir,
            effectiveMode: mode,
            persistState: false,
            det09Action: 'ask',
            det09MaxEditsPerFile: 4,
            editThrashHistory: { [normalizeEditThrashPath(fx.thrashFile, tmpDir)]: recentEdits }
          }
        ),
      assertAuto: (r) => assert.equal(r.verdict?.decision, 'ask')
    },
    {
      name: 'DET-10 full rewrite ask',
      expectedWouldHave: 'ask',
      expectedCoachTipId: 'full-rewrite',
      invoke: (mode) =>
        runPreToolUseHook(
          {
            session_id: 'm8',
            cwd: tmpDir,
            tool_name: 'Write',
            tool_input: { file_path: fx.bigCode, content: fx.rewrittenCode }
          },
          { cwd: tmpDir, effectiveMode: mode, persistState: false }
        ),
      assertAuto: (r) => assert.equal(r.verdict?.decision, 'ask')
    },
    {
      name: 'DET-20 SPEND_CAP_EXCEEDED',
      expectedWouldHave: 'deny',
      expectedSilentInCoachPreTool: true,
      invoke: (mode) =>
        runPreToolUseHook(
          {
            session_id: `spend-${mode}`,
            cwd: tmpDir,
            tool_name: 'Bash',
            tool_input: { command: 'git status' },
            usage: { input_tokens: 500, output_tokens: 100 }
          },
          { cwd: tmpDir, effectiveMode: mode, persistState: false, budget: { maxSessionTokens: 100 } }
        ),
      assertAuto: (r) => {
        assert.equal(r.exitCode, 2);
        assert.equal(r.verdict?.subType, 'SPEND_CAP_SESSION_TOKENS_EXCEEDED');
      }
    }
  ];
}

function buildPreToolMatrixCases(tmpDir, fx) {
  return [...buildLoopMatrixCases(tmpDir, fx), ...buildEditSpendMatrixCases(tmpDir, fx)];
}

test('PreToolUse enforcement matrix honors off / coach / auto and logs wouldHave', () => {
  const tmpDir = makeTmpDir();
  try {
    const fx = writeLargeFixtures(tmpDir);
    for (const tc of buildPreToolMatrixCases(tmpDir, fx)) {
      const offRes = tc.invoke('off');
      assert.equal(offRes.exitCode, 0, `${tc.name} off exitCode`);
      assert.equal(offRes.stdout, '', `${tc.name} off stdout`);

      const coachRes = tc.invoke('coach');
      assert.equal(coachRes.exitCode, 0, `${tc.name} coach exitCode`);
      if (tc.expectedSilentInCoachPreTool) {
        assert.equal(coachRes.stdout, '', `${tc.name} coach silent in PreToolUse`);
      } else {
        assert.equal(coachRes.wouldHave, tc.expectedWouldHave, `${tc.name} coach wouldHave`);
        const parsed = coachRes.stdout ? JSON.parse(coachRes.stdout) : {};
        assert.equal(parsed.hookSpecificOutput, undefined, `${tc.name} coach no hookSpecificOutput`);
        if (tc.expectedCoachTipId) {
          assert.ok(parsed.systemMessage?.startsWith('Burnoff tip: '), `${tc.name} coach systemMessage`);
          assert.equal(coachRes.tipId, tc.expectedCoachTipId);
          assert.equal(coachRes.shown, true);
        } else {
          assert.equal(coachRes.stdout, '', `${tc.name} unmapped coach check stays silent`);
          assert.equal(coachRes.shown, false);
        }
        const fire = recordHookFire(
          'PreToolUse',
          coachRes,
          { cwd: tmpDir, session_id: 'coach-fires' },
          { cwd: tmpDir }
        );
        assert.equal(fire.recorded, true, `${tc.name} fire recorded`);
        assert.equal(fire.entry?.wouldHave, tc.expectedWouldHave, `${tc.name} fire wouldHave`);
      }

      tc.assertAuto(tc.invoke('auto'));
    }
    const logged = readFireLogEntries(tmpDir, { cwd: tmpDir });
    assert.ok(logged.length >= 8);
  } finally {
    cleanupDir(tmpDir);
  }
});

test('PostToolUse, PreModelSwitch, and UserPromptSubmit honor off / coach / auto', () => {
  const tmpDir = makeTmpDir();
  try {
    const noisyOut =
      Array.from({ length: 120 }, (_, i) => `\x1b[32mPASS test_${i}\x1b[0m`).join('\n') + '\nError: boom';
    const postEv = {
      session_id: 'p1',
      cwd: tmpDir,
      tool_name: 'Bash',
      tool_input: { command: 'pytest' },
      tool_response: noisyOut
    };
    const postOff = runPostToolUseHook(postEv, {
      cwd: tmpDir,
      effectiveMode: 'off',
      persistState: true,
      recordLedger: false
    });
    assert.equal(postOff.exitCode, 0);
    assert.equal(postOff.stdout, '');
    assert.ok(readBreakerStateSnapshot('p1', { cwd: tmpDir })?.lastTurnAtMs);

    const postCoach = runPostToolUseHook(postEv, {
      cwd: tmpDir,
      effectiveMode: 'coach',
      persistState: false,
      recordLedger: false
    });
    assert.equal(postCoach.exitCode, 0);
    assert.equal(postCoach.wouldHave, 'replace');
    assert.equal(postCoach.tipId, 'output-too-long');
    assert.equal(postCoach.shown, true);
    const postParsed = JSON.parse(postCoach.stdout);
    assert.equal(postParsed.hookSpecificOutput, undefined);
    assert.ok(postParsed.systemMessage?.startsWith('Burnoff tip: '));
    const postFire = recordHookFire('PostToolUse', postCoach, postEv, { cwd: tmpDir });
    assert.equal(postFire.entry?.wouldHave, 'replace');
    assert.equal(postFire.entry?.tipId, 'output-too-long');
    assert.equal(postFire.entry?.shown, true);

    const postAuto = runPostToolUseHook(postEv, {
      cwd: tmpDir,
      effectiveMode: 'auto',
      persistState: false,
      recordLedger: false
    });
    assert.ok(JSON.parse(postAuto.stdout).hookSpecificOutput?.updatedToolOutput);

    const nowMs = Date.now();
    updateBreakerStateAtomicSync(
      'ms1',
      () => ({
        schemaVersion: '1.0.0',
        lastModel: 'claude-sonnet-5-5',
        lastPromptTokens: 20_000,
        lastTurnAtMs: nowMs - 10_000
      }),
      { cwd: tmpDir }
    );
    const msEv = {
      hook_event_name: 'PreModelSwitch',
      session_id: 'ms1',
      cwd: tmpDir,
      from_model: 'claude-sonnet-5-5',
      to_model: 'claude-opus-5-5'
    };
    const msPolicy = { guards: { modelSwitchAction: 'deny', modelSwitchWarmMinTokens: 10_000 } };
    assert.equal(runModelSwitchHook(msEv, { cwd: tmpDir, policy: msPolicy, effectiveMode: 'off', nowMs }).stdout, '');
    const msCoach = runModelSwitchHook(msEv, { cwd: tmpDir, policy: msPolicy, effectiveMode: 'coach', nowMs });
    assert.equal(msCoach.exitCode, 0);
    assert.equal(msCoach.wouldHave, 'deny');
    assert.equal(runModelSwitchHook(msEv, { cwd: tmpDir, policy: msPolicy, effectiveMode: 'auto', nowMs }).exitCode, 2);

    const pEv = { session_id: 'pr1', cwd: tmpDir, prompt: 'continue', idle_ms: 600_000 };
    assert.equal(evaluateUserPromptSubmit(pEv, { cwd: tmpDir, effectiveMode: 'off', nowMs }).stdout, '');
    assert.equal(readBreakerStateSnapshot('pr1', { cwd: tmpDir })?.lastTurnAtMs, nowMs);
    assert.match(evaluateUserPromptSubmit(pEv, { cwd: tmpDir, effectiveMode: 'coach', nowMs }).stdout, /BO-TTL-01/);
  } finally {
    cleanupDir(tmpDir);
  }
});

test('Ring-0 protections stay active across off, coach, auto, and softPause', () => {
  const tmpDir = makeTmpDir();
  try {
    const snoozeDoc = { expiresAt: Date.now() + 600_000, allows: [] };
    for (const mode of ['off', 'coach', 'auto']) {
      const det01 = runPreToolUseHook(
        { session_id: 'r0', cwd: tmpDir, tool_name: 'Bash', tool_input: { command: 'rm -rf .git' } },
        { cwd: tmpDir, effectiveMode: mode, snoozeDoc, safetyGuards: 'on', persistState: false }
      );
      assert.equal(det01.exitCode, 2, `DET-01 blocks in ${mode}`);

      const det02 = runPreToolUseHook(
        { session_id: 'r0', cwd: tmpDir, tool_name: 'Read', tool_input: { file_path: path.join(tmpDir, '.env') } },
        { cwd: tmpDir, effectiveMode: mode, snoozeDoc, safetyGuards: 'on', persistState: false }
      );
      assert.equal(det02.exitCode, 2, `DET-02 blocks in ${mode}`);

      const quota = runPreToolUseHook(
        {
          session_id: 'r0',
          cwd: tmpDir,
          tool_name: 'Bash',
          tool_input: { command: 'git status' },
          rateLimits: { fiveHour: { remaining_pct: 0 } }
        },
        { cwd: tmpDir, effectiveMode: mode, snoozeDoc, persistState: false }
      );
      assert.equal(quota.exitCode, 2, `DET-20 quota blocks in ${mode}`);

      const fakeSecret = ['sk', 'ant', 'api03', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ123456'].join('-');
      const scrubbed = runPostToolUseHook(
        {
          session_id: 'r0',
          cwd: tmpDir,
          tool_name: 'Read',
          tool_input: { file_path: path.join(tmpDir, 'session.jsonl') },
          tool_response: `{"msg":"token=${fakeSecret}"}\n`
        },
        { cwd: tmpDir, effectiveMode: mode, snoozeDoc, persistState: false, recordLedger: false }
      );
      const updated = JSON.parse(scrubbed.stdout).hookSpecificOutput?.updatedToolOutput || '';
      assert.equal(updated.includes(fakeSecret), false, `JSONL secret scrubbed in ${mode}`);
    }
  } finally {
    cleanupDir(tmpDir);
  }
});

test('Antigravity coach parity and legacy .burnoff.yaml pass-through behave accurately', () => {
  const tmpDir = makeTmpDir();
  try {
    const agCoach = runPreToolUseHook(
      { agent_action_name: 'run_command', cwd: tmpDir, command_line: 'npm test', workspacePaths: [tmpDir] },
      { client: 'antigravity', cwd: tmpDir, effectiveMode: 'coach', persistState: false, consecutiveFailures: 3 }
    );
    assert.equal(agCoach.exitCode, 0);
    assert.equal(agCoach.wouldHave, 'ask');
    const agParsed = JSON.parse(agCoach.stdout);
    assert.equal(agParsed.decision, 'allow');
    assert.equal(agParsed.reason, undefined);

    writePolicyYaml(tmpDir, 'preset: all\n');
    const ev = { session_id: 'leg1', cwd: tmpDir, tool_name: 'Bash', tool_input: { command: 'npm test' } };
    const legacyRes = runPreToolUseHook(ev, { cwd: tmpDir, persistState: false, consecutiveFailures: 3 });
    const explicitAutoRes = runPreToolUseHook(ev, {
      cwd: tmpDir,
      effectiveMode: 'auto',
      persistState: false,
      consecutiveFailures: 3
    });
    assert.equal(legacyRes.exitCode, explicitAutoRes.exitCode);
    assert.equal(legacyRes.stdout, explicitAutoRes.stdout);
    assert.equal(legacyRes.stderr, explicitAutoRes.stderr);
  } finally {
    cleanupDir(tmpDir);
  }
});
