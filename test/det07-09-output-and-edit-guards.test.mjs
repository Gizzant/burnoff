import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadBurnoffPolicy, parseSimpleYaml } from '../src/config/policy.mjs';
import {
  evaluateDet07CommandOutputGuard,
  isVerificationShellCommand
} from '../src/guards/rules/det-07-stdout-flood.mjs';
import { evaluateDet08EditIntegrityGuard } from '../src/guards/rules/det-08-test-integrity.mjs';
import { evaluateDet09EditThrash, normalizeEditThrashPath } from '../src/guards/rules/det-09-edit-thrash.mjs';
import { grantAskSnoozeAtomicSync, normalizeSnoozeDetectorId } from '../src/guards/snooze.mjs';
import { readActiveScopeLocks } from '../src/guards/loop-breaker.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { runPostToolUseHook } from '../src/guards/post-tool-engine.mjs';

function makeTmpDir(prefix = 'burnoff-phase5-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestSkipSnippet(kind = 'test_skip') {
  if (kind === 'only') return 'it.' + 'only("focused case", () => {});';
  if (kind === 'xit') return 'x' + 'it("legacy case", () => {});';
  if (kind === 'opts') return 'test("opts", { ' + 'skip' + ': true }, () => {});';
  if (kind === 'pytest') return '@pytest.mark.' + 'skip\ndef test_one():\n    assert True';
  return 'test.' + 'skip("skipped case", () => {});';
}

function makeEmptyCatchSnippet(kind = 'js') {
  if (kind === 'py') return 'try:\n    run()\nexcept:\n    ' + 'pass\n';
  if (kind === 'py_ok') return 'try:\n    run()\nexcept ValueError:\n    ' + 'pass # ignore: expected value error\n';
  if (kind === 'js_ok') return 'try { run(); } catch' + ' (err) { // ignore: optional lookup\n}';
  if (kind === 'js_bare') return 'try { run(); } catch' + ' {}';
  return 'try { run(); } catch' + ' (err) {}';
}

test('DET-07: detects oversized log Read-clamp bypasses and allows bounded or active-code cats', () => {
  const tmpDir = makeTmpDir();
  try {
    const bigLogPath = path.join(tmpDir, 'server.log');
    fs.writeFileSync(bigLogPath, 'INFO line\n'.repeat(2500), 'utf8');

    const smallCodePath = path.join(tmpDir, 'app.mjs');
    fs.writeFileSync(smallCodePath, 'export const a = 1;\n'.repeat(900), 'utf8');

    const jsonPath = path.join(tmpDir, 'data.json');
    fs.writeFileSync(jsonPath, JSON.stringify({ items: Array.from({ length: 400 }, (_, i) => i) }, null, 2), 'utf8');

    // Oversized .log cat -> ask
    const bypass = evaluateDet07CommandOutputGuard({
      toolName: 'Bash',
      command: `cat ${bigLogPath}`,
      cwd: tmpDir
    });
    assert.equal(bypass.triggered, true);
    assert.equal(bypass.detectorId, 'DET-07');
    assert.equal(bypass.decision, 'ask');
    assert.equal(bypass.subType, 'READ_CLAMP_BYPASS');

    // Piped cat -> allow
    const piped = evaluateDet07CommandOutputGuard({
      toolName: 'Bash',
      command: `cat ${bigLogPath} | head -n 50`,
      cwd: tmpDir
    });
    assert.equal(piped.triggered, false);

    // Bounded PowerShell Get-Content -> allow
    const boundedPs = evaluateDet07CommandOutputGuard({
      toolName: 'PowerShell',
      command: `Get-Content ${bigLogPath} -TotalCount 50`,
      cwd: tmpDir
    });
    assert.equal(boundedPs.triggered, false);

    // Unbounded PowerShell Get-Content -> ask
    const unboundedPs = evaluateDet07CommandOutputGuard({
      toolName: 'PowerShell',
      command: `Get-Content ${bigLogPath}`,
      cwd: tmpDir
    });
    assert.equal(unboundedPs.triggered, true);
    assert.equal(unboundedPs.subType, 'READ_CLAMP_BYPASS');

    // Active source file < 128 KB and structured JSON < 128 KB -> allow
    assert.equal(
      evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: 'cat app.mjs', cwd: tmpDir }).triggered,
      false
    );
    assert.equal(
      evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: 'cat data.json', cwd: tmpDir }).triggered,
      false
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DET-07: catches unbounded git/container/search commands and supports snooze, advisory, deny, and Antigravity', () => {
  const tmpDir = makeTmpDir();
  try {
    // Git log / diff: bare git log asks; routine git log --oneline and git diff default to non-blocking advisory in guard mode (ask in strict)
    const bareGitLog = evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: 'git log', cwd: tmpDir });
    assert.equal(bareGitLog.triggered, true);
    assert.equal(bareGitLog.decision, 'ask');
    assert.equal(bareGitLog.subType, 'UNBOUNDED_GIT_OUTPUT');

    for (const cmd of ['git log --oneline', 'git diff', 'git diff --staged', 'git diff HEAD']) {
      const r = evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: cmd, cwd: tmpDir });
      assert.equal(r.triggered, true, `Expected DET-07 advisory for: ${cmd}`);
      assert.equal(r.decision, 'allow');
      assert.ok(r.additionalContext);
      assert.equal(r.subType, 'UNBOUNDED_GIT_OUTPUT');

      const strictR = evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: cmd, cwd: tmpDir, mode: 'strict' });
      assert.equal(strictR.decision, 'deny');
    }
    for (const okCmd of [
      'git log -n 20 --oneline',
      'git log main..HEAD --stat',
      'git diff --stat',
      'git diff src/app.mjs',
      'git diff -- README.md'
    ]) {
      const r = evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: okCmd, cwd: tmpDir });
      assert.equal(r.triggered, false, `Expected DET-07 to allow bounded command: ${okCmd}`);
    }

    // Container logs
    assert.equal(
      evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: 'docker logs web' }).subType,
      'UNBOUNDED_CONTAINER_LOGS'
    );
    assert.equal(
      evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: 'kubectl logs pod-1' }).subType,
      'UNBOUNDED_CONTAINER_LOGS'
    );
    assert.equal(
      evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: 'docker logs --tail 100 web' }).triggered,
      false
    );
    assert.equal(
      evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: 'kubectl logs --tail=50 pod-1' }).triggered,
      false
    );

    // Recursive find / grep
    assert.equal(
      evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: 'find /' }).subType,
      'UNBOUNDED_RECURSIVE_SEARCH'
    );
    assert.equal(
      evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: 'grep -rn foo .' }).subType,
      'UNBOUNDED_RECURSIVE_SEARCH'
    );
    assert.equal(
      evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: 'find . -maxdepth 2 -name "*.mjs"' }).triggered,
      false
    );
    assert.equal(evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: 'grep -rn foo src/' }).triggered, false);

    // PreToolUse integration: default ask -> allow-once snooze -> consumed -> ask again
    const first = runPreToolUseHook(
      { session_id: 's-det07', cwd: tmpDir, tool_name: 'Bash', tool_input: { command: 'git log' } },
      { cwd: tmpDir, homeDir: tmpDir }
    );
    assert.equal(first.exitCode, 0);
    assert.equal(JSON.parse(first.stdout).hookSpecificOutput.permissionDecision, 'ask');

    grantAskSnoozeAtomicSync(
      { sessionId: 's-det07', detectorId: 'DET-07', scope: 'git log', count: 1 },
      { cwd: tmpDir, homeDir: tmpDir }
    );
    const snoozed = runPreToolUseHook(
      { session_id: 's-det07', cwd: tmpDir, tool_name: 'Bash', tool_input: { command: 'git log' } },
      { cwd: tmpDir, homeDir: tmpDir }
    );
    assert.equal(snoozed.verdict.snoozed, true);
    assert.equal(snoozed.verdict.decision, 'allow');

    // Advisory action
    const adv = runPreToolUseHook(
      { session_id: 's-det07', cwd: tmpDir, tool_name: 'Bash', tool_input: { command: 'git log' } },
      { cwd: tmpDir, homeDir: tmpDir, det07Action: 'advisory', persistState: false }
    );
    assert.equal(adv.exitCode, 0);
    assert.match(JSON.parse(adv.stdout).hookSpecificOutput.additionalContext, /DET-07/);

    // Deny action ignores active snooze
    grantAskSnoozeAtomicSync(
      { sessionId: 's-det07-deny', detectorId: 'DET-07', scope: '*', count: 2 },
      { cwd: tmpDir, homeDir: tmpDir }
    );
    const denied = runPreToolUseHook(
      { session_id: 's-det07-deny', cwd: tmpDir, tool_name: 'Bash', tool_input: { command: 'git log' } },
      { cwd: tmpDir, homeDir: tmpDir, det07Action: 'deny' }
    );
    assert.equal(denied.exitCode, 2);
    assert.match(denied.stderr, /DET-07/);

    // Antigravity contract renders { decision: 'ask', reason } with exitCode 0
    const agRes = runPreToolUseHook(
      {
        conversationId: 'ag-det07',
        workspacePaths: [tmpDir],
        toolCall: { name: 'run_command', args: { CommandLine: 'git log', Cwd: tmpDir } }
      },
      { cwd: tmpDir, homeDir: tmpDir }
    );
    assert.equal(agRes.exitCode, 0);
    const agOut = JSON.parse(agRes.stdout);
    assert.equal(agOut.decision, 'ask');
    assert.match(agOut.reason, /DET-07/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DET-08: detects newly introduced test skips and empty catches while ignoring pre-existing or documented code', () => {
  const tmpDir = makeTmpDir();
  try {
    for (const kind of ['test_skip', 'only', 'xit', 'opts', 'pytest']) {
      const target = kind === 'pytest' ? 'tests/test_sample.py' : 'test/sample.test.mjs';
      const verdict = evaluateDet08EditIntegrityGuard({
        toolName: 'Edit',
        filePath: target,
        toolInput: { old_string: 'assert.ok(true);', new_string: makeTestSkipSnippet(kind) }
      });
      assert.equal(verdict.triggered, true, `Expected DET-08 skip trigger for ${kind}`);
      assert.equal(verdict.subType, 'TEST_WEAKENING');
      assert.equal(verdict.decision, 'ask');
    }

    // Pre-existing skip in old_string must NOT trigger
    const preExisting = evaluateDet08EditIntegrityGuard({
      toolName: 'Edit',
      filePath: 'test/sample.test.mjs',
      toolInput: {
        old_string: `${makeTestSkipSnippet('test_skip')}\nassert.equal(1, 2);`,
        new_string: `${makeTestSkipSnippet('test_skip')}\nassert.equal(1, 1);`
      }
    });
    assert.equal(preExisting.triggered, false);

    // Non-test file or markdown docs must NOT trigger TEST_WEAKENING
    const nonTest = evaluateDet08EditIntegrityGuard({
      toolName: 'Edit',
      filePath: 'src/helper.mjs',
      toolInput: { old_string: 'const x = 1;', new_string: `const x = '${makeTestSkipSnippet('test_skip')}';` }
    });
    assert.equal(nonTest.triggered, false);

    const mdDoc = evaluateDet08EditIntegrityGuard({
      toolName: 'Edit',
      filePath: 'test/README.md',
      toolInput: { old_string: '', new_string: `${makeTestSkipSnippet('test_skip')}\n${makeEmptyCatchSnippet('js')}` }
    });
    assert.equal(mdDoc.triggered, false);

    // Empty catches in JS and Python -> ask; documented catch -> allow
    assert.equal(
      evaluateDet08EditIntegrityGuard({
        toolName: 'Edit',
        filePath: 'src/worker.mjs',
        toolInput: { old_string: 'run();', new_string: makeEmptyCatchSnippet('js') }
      }).subType,
      'EMPTY_CATCH_BLOCK'
    );
    assert.equal(
      evaluateDet08EditIntegrityGuard({
        toolName: 'Edit',
        filePath: 'src/worker.mjs',
        toolInput: { old_string: 'run();', new_string: makeEmptyCatchSnippet('js_bare') }
      }).subType,
      'EMPTY_CATCH_BLOCK'
    );
    assert.equal(
      evaluateDet08EditIntegrityGuard({
        toolName: 'Edit',
        filePath: 'src/worker.py',
        toolInput: { old_string: 'run()', new_string: makeEmptyCatchSnippet('py') }
      }).subType,
      'EMPTY_CATCH_BLOCK'
    );
    assert.equal(
      evaluateDet08EditIntegrityGuard({
        toolName: 'Edit',
        filePath: 'src/worker.mjs',
        toolInput: { old_string: 'run();', new_string: makeEmptyCatchSnippet('js_ok') }
      }).triggered,
      false
    );
    assert.equal(
      evaluateDet08EditIntegrityGuard({
        toolName: 'Edit',
        filePath: 'src/worker.py',
        toolInput: { old_string: 'run()', new_string: makeEmptyCatchSnippet('py_ok') }
      }).triggered,
      false
    );

    // MultiEdit + BOTH subtype
    const multiBoth = evaluateDet08EditIntegrityGuard({
      toolName: 'MultiEdit',
      filePath: 'test/multi.test.mjs',
      toolInput: {
        edits: [
          { old_string: 'test("a", () => {});', new_string: makeTestSkipSnippet('test_skip') },
          { old_string: 'run();', new_string: makeEmptyCatchSnippet('js') }
        ]
      }
    });
    assert.equal(multiBoth.triggered, true);
    assert.equal(multiBoth.subType, 'BOTH');

    // .mcp.json exempt + Antigravity edit_file + deny mode
    assert.equal(
      evaluateDet08EditIntegrityGuard({
        toolName: 'Edit',
        filePath: '.mcp.json',
        toolInput: { old_string: '{}', new_string: '{"mcpServers":{}}' }
      }).triggered,
      false
    );

    const agEdit = runPreToolUseHook(
      {
        conversationId: 'ag-det08',
        workspacePaths: [tmpDir],
        toolCall: {
          name: 'edit_file',
          args: {
            Path: 'src/mod.mjs',
            TargetContent: 'run();',
            ReplacementContent: makeEmptyCatchSnippet('js')
          }
        }
      },
      { cwd: tmpDir, homeDir: tmpDir }
    );
    assert.equal(agEdit.exitCode, 0);
    assert.equal(JSON.parse(agEdit.stdout).decision, 'ask');
    assert.match(JSON.parse(agEdit.stdout).reason, /DET-08/);

    // allow-once DET-08 works, while det08Action: deny ignores snooze
    grantAskSnoozeAtomicSync(
      { sessionId: 's-det08', detectorId: 'DET-08', scope: 'worker.mjs', count: 1 },
      { cwd: tmpDir, homeDir: tmpDir }
    );
    const allowedOnce = runPreToolUseHook(
      {
        session_id: 's-det08',
        cwd: tmpDir,
        tool_name: 'Edit',
        tool_input: { file_path: 'src/worker.mjs', old_string: 'run();', new_string: makeEmptyCatchSnippet('js') }
      },
      { cwd: tmpDir, homeDir: tmpDir }
    );
    assert.equal(allowedOnce.verdict.snoozed, true);

    const denied = runPreToolUseHook(
      {
        session_id: 's-det08-deny',
        cwd: tmpDir,
        tool_name: 'Edit',
        tool_input: { file_path: 'src/worker.mjs', old_string: 'run();', new_string: makeEmptyCatchSnippet('js') }
      },
      { cwd: tmpDir, homeDir: tmpDir, det08Action: 'deny' }
    );
    assert.equal(denied.exitCode, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DET-09: enforces same-file edit thrash limit, avoids scope-lock leak on ask, and resets on passing verification', () => {
  const tmpDir = makeTmpDir();
  try {
    const sid = 's-det09';
    const targetFile = path.join(tmpDir, 'src', 'foo.mjs');
    const otherFile = path.join(tmpDir, 'src', 'bar.mjs');
    let nowMs = 1_700_000_000_000;

    // Default DET-09 action is advisory so standard workflows are never blocked by ask gates
    const defaultThrash = evaluateDet09EditThrash({
      toolName: 'Edit',
      filePath: 'src/default-advisory.mjs',
      cwd: tmpDir,
      editThrashHistory: {
        [normalizeEditThrashPath('src/default-advisory.mjs', tmpDir)]: [
          nowMs - 5000,
          nowMs - 4000,
          nowMs - 3000,
          nowMs - 2000,
          nowMs - 1000
        ]
      },
      nowMs
    });
    assert.equal(defaultThrash.triggered, true);
    assert.equal(defaultThrash.decision, 'allow');

    // Perform 5 Edit cycles on src/foo.mjs -> all allowed
    for (let i = 1; i <= 5; i += 1) {
      nowMs += 1000;
      const pre = runPreToolUseHook(
        {
          session_id: sid,
          cwd: tmpDir,
          tool_name: 'Edit',
          tool_input: { file_path: targetFile, old_string: `v${i - 1}`, new_string: `v${i}` }
        },
        { cwd: tmpDir, homeDir: tmpDir, nowMs, det09Action: 'ask' }
      );
      assert.equal(pre.exitCode, 0);
      assert.equal(pre.verdict.triggered, false);

      runPostToolUseHook(
        {
          session_id: sid,
          cwd: tmpDir,
          tool_name: 'Edit',
          tool_input: { file_path: targetFile },
          tool_response: { filePath: targetFile }
        },
        { cwd: tmpDir, homeDir: tmpDir, nowMs, disableOpportunisticGc: true }
      );
    }

    // 6th Edit on same file triggers DET-09 ask AND leaves no scope lock behind
    nowMs += 1000;
    const sixth = runPreToolUseHook(
      {
        session_id: sid,
        cwd: tmpDir,
        tool_name: 'Edit',
        tool_input: { file_path: targetFile, old_string: 'v5', new_string: 'v6' }
      },
      { cwd: tmpDir, homeDir: tmpDir, nowMs, det09Action: 'ask' }
    );
    assert.equal(sixth.exitCode, 0);
    assert.equal(sixth.verdict.detectorId, 'DET-09');
    assert.equal(sixth.verdict.decision, 'ask');
    assert.equal(JSON.parse(sixth.stdout).hookSpecificOutput.permissionDecision, 'ask');
    assert.equal(readActiveScopeLocks({ cwd: tmpDir, nowMs }).locks.length, 0);

    // Editing a different file stays allowed
    const otherRes = runPreToolUseHook(
      {
        session_id: sid,
        cwd: tmpDir,
        tool_name: 'Edit',
        tool_input: { file_path: otherFile, old_string: 'a', new_string: 'b' }
      },
      { cwd: tmpDir, homeDir: tmpDir, nowMs }
    );
    assert.equal(otherRes.verdict.triggered, false);

    // Release otherFile lock cleanly via PostToolUse
    runPostToolUseHook(
      {
        session_id: sid,
        cwd: tmpDir,
        tool_name: 'Edit',
        tool_input: { file_path: otherFile },
        tool_response: { filePath: otherFile }
      },
      { cwd: tmpDir, homeDir: tmpDir, nowMs, disableOpportunisticGc: true }
    );

    // Failed npm test does NOT reset editThrashHistory
    nowMs += 1000;
    runPostToolUseHook(
      {
        session_id: sid,
        cwd: tmpDir,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        tool_response: { exitCode: 1, stderr: 'FAIL test' },
        exit_code: 1
      },
      { cwd: tmpDir, homeDir: tmpDir, nowMs, disableOpportunisticGc: true }
    );
    const stillThrashed = runPreToolUseHook(
      {
        session_id: sid,
        cwd: tmpDir,
        tool_name: 'Edit',
        tool_input: { file_path: targetFile, old_string: 'v5', new_string: 'v6' }
      },
      { cwd: tmpDir, homeDir: tmpDir, nowMs: nowMs + 500, det09Action: 'ask' }
    );
    assert.equal(stillThrashed.verdict.detectorId, 'DET-09');

    // allow-once DET-09 permits one edit on foo.mjs
    grantAskSnoozeAtomicSync(
      { sessionId: sid, detectorId: 'DET-09', scope: 'foo.mjs', count: 1, nowMs },
      { cwd: tmpDir, homeDir: tmpDir }
    );
    const snoozed = runPreToolUseHook(
      {
        session_id: sid,
        cwd: tmpDir,
        tool_name: 'Edit',
        tool_input: { file_path: targetFile, old_string: 'v5', new_string: 'v6' }
      },
      { cwd: tmpDir, homeDir: tmpDir, nowMs: nowMs + 600, det09Action: 'ask' }
    );
    assert.equal(snoozed.verdict.snoozed, true);

    // Passing npm test clears editThrashHistory
    assert.equal(isVerificationShellCommand('npm test'), true);
    runPostToolUseHook(
      {
        session_id: sid,
        cwd: tmpDir,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        tool_response: { exitCode: 0, stdout: '89 passing' },
        exit_code: 0
      },
      { cwd: tmpDir, homeDir: tmpDir, nowMs: nowMs + 1000, disableOpportunisticGc: true }
    );
    const afterVerify = runPreToolUseHook(
      {
        session_id: sid,
        cwd: tmpDir,
        tool_name: 'Edit',
        tool_input: { file_path: targetFile, old_string: 'v6', new_string: 'v7' }
      },
      { cwd: tmpDir, homeDir: tmpDir, nowMs: nowMs + 1500 }
    );
    assert.equal(afterVerify.verdict.triggered, false);

    // Window expiration unit check + .mcp.json exemption + Antigravity edit_file render
    const expired = evaluateDet09EditThrash({
      toolName: 'Edit',
      filePath: 'src/foo.mjs',
      cwd: tmpDir,
      editThrashHistory: {
        [normalizeEditThrashPath('src/foo.mjs', tmpDir)]: [
          nowMs - 400_000,
          nowMs - 350_000,
          nowMs - 340_000,
          nowMs - 330_000,
          nowMs - 320_000
        ]
      },
      maxEditsPerFile: 5,
      windowSec: 300,
      nowMs
    });
    assert.equal(expired.triggered, false);

    assert.equal(
      evaluateDet09EditThrash({
        toolName: 'Edit',
        filePath: '.mcp.json',
        cwd: tmpDir,
        editThrashHistory: {},
        maxEditsPerFile: 0
      }).triggered,
      false
    );

    const agThrash = runPreToolUseHook(
      {
        conversationId: 'ag-det09',
        workspacePaths: [tmpDir],
        toolCall: {
          name: 'edit_file',
          args: { Path: 'src/foo.mjs', TargetContent: 'a', ReplacementContent: 'b' }
        },
        editThrashHistory: {
          [normalizeEditThrashPath('src/foo.mjs', tmpDir)]: [
            nowMs - 5000,
            nowMs - 4000,
            nowMs - 3000,
            nowMs - 2000,
            nowMs - 1000
          ]
        }
      },
      { cwd: tmpDir, homeDir: tmpDir, nowMs, det09Action: 'ask' }
    );
    assert.equal(agThrash.exitCode, 0);
    assert.equal(JSON.parse(agThrash.stdout).decision, 'ask');
    assert.match(JSON.parse(agThrash.stdout).reason, /DET-09/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 5 policy parsing and snooze detector allowlist work cleanly', () => {
  const tmpDir = makeTmpDir();
  try {
    fs.writeFileSync(
      path.join(tmpDir, '.burnoff.yaml'),
      [
        'guards:',
        '  det07Enabled: false',
        '  det07Action: advisory',
        '  det08Action: deny',
        '  det08CheckTestSkip: false',
        '  det09MaxEditsPerFile: 8',
        '  det09WindowSec: 600'
      ].join('\n'),
      'utf8'
    );

    const policy = loadBurnoffPolicy(tmpDir);
    assert.equal(policy.guards.det07Enabled, false);
    assert.equal(policy.guards.det07Action, 'advisory');
    assert.equal(policy.guards.det08Action, 'deny');
    assert.equal(policy.guards.det08CheckTestSkip, false);
    assert.equal(policy.guards.det09MaxEditsPerFile, 8);
    assert.equal(policy.guards.det09WindowSec, 600);

    const parsed = parseSimpleYaml('guards:\n  det07Action: deny\n  det09MaxEditsPerFile: 3\n');
    assert.equal(parsed.guards.det07Action, 'deny');
    assert.equal(parsed.guards.det09MaxEditsPerFile, 3);

    assert.equal(normalizeSnoozeDetectorId('det-07'), 'DET-07');
    assert.equal(normalizeSnoozeDetectorId('DET-08'), 'DET-08');
    assert.equal(normalizeSnoozeDetectorId('DET-09'), 'DET-09');
    assert.equal(normalizeSnoozeDetectorId('DET-20'), 'DET-20');
    assert.equal(normalizeSnoozeDetectorId('DET-05'), null);
    assert.equal(normalizeSnoozeDetectorId('DET-06'), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
