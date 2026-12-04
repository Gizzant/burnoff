import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateDet01GitAndShellSafety, evaluateDet02SecretBoundary } from '../src/guards/shell-guard.mjs';
import {
  acquireScopeLock,
  releaseScopeLock,
  computeToolFailureKey,
  recordToolOutcomeAtomicSync,
  recordGitStashTimestampAtomicSync,
  globToDotfileRegex,
  sanitizeBreakerSessionId
} from '../src/guards/loop-breaker.mjs';
import { readLedgerEntries } from '../src/storage/ledger.mjs';
import {
  grantAskSnoozeAtomicSync,
  listActiveSnoozes,
  clearAskSnoozesAtomicSync,
  normalizeSnoozeDetectorId
} from '../src/guards/snooze.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { runPostToolUseHook } from '../src/guards/post-tool-engine.mjs';

test('DET-01 blocks destructive git/shell commands and downgrades un-stashed discard to ask', () => {
  assert.equal(
    evaluateDet01GitAndShellSafety({ toolName: 'Bash', command: 'git push --force origin main' }).decision,
    'deny'
  );
  assert.equal(
    evaluateDet01GitAndShellSafety({ toolName: 'Bash', command: 'git commit --no-verify -m "wip"' }).decision,
    'deny'
  );
  assert.equal(
    evaluateDet01GitAndShellSafety({ toolName: 'Bash', command: 'HUSKY=0 git commit -m "wip"' }).decision,
    'deny'
  );
  assert.equal(evaluateDet01GitAndShellSafety({ toolName: 'Bash', command: 'rm -rf /' }).decision, 'deny');
  assert.equal(evaluateDet01GitAndShellSafety({ toolName: 'Bash', command: 'rm -rf ~' }).decision, 'deny');
  assert.equal(
    evaluateDet01GitAndShellSafety({ toolName: 'Bash', command: 'rm -rf /tmp/safe-scratch' }).decision,
    'allow'
  );
  assert.equal(evaluateDet01GitAndShellSafety({ toolName: 'Bash', command: 'rm test/app.test.mjs' }).decision, 'ask');
  assert.equal(
    evaluateDet01GitAndShellSafety({
      toolName: 'Bash',
      command: 'rm test/app.test.mjs',
      mode: 'strict'
    }).decision,
    'deny'
  );
  assert.equal(
    evaluateDet01GitAndShellSafety({ toolName: 'Bash', command: 'git rm test/app.test.mjs' }).decision,
    'ask'
  );
  assert.equal(
    evaluateDet01GitAndShellSafety({
      toolName: 'Bash',
      command: 'git rm test/app.test.mjs',
      mode: 'strict'
    }).decision,
    'deny'
  );
  assert.equal(
    evaluateDet01GitAndShellSafety({
      toolName: 'Bash',
      command: 'rm test/app.test.mjs',
      userExplicitTestIntent: true
    }).decision,
    'allow'
  );

  // Reversible worktree discard downgrades to 'ask', and clears after recent git stash
  const askCheckout = evaluateDet01GitAndShellSafety({
    toolName: 'Bash',
    command: 'git checkout -- src/app.mjs'
  });
  assert.equal(askCheckout.decision, 'ask');

  const askRestore = evaluateDet01GitAndShellSafety({
    toolName: 'Bash',
    command: 'git restore src/app.mjs'
  });
  assert.equal(askRestore.decision, 'ask');

  const nowMs = Date.now();
  const afterStash = evaluateDet01GitAndShellSafety({
    toolName: 'Bash',
    command: 'git restore src/app.mjs',
    recentGitStashAtMs: nowMs - 5000,
    nowMs
  });
  assert.equal(afterStash.decision, 'allow');

  // Opt-in strictTestIntegrity gates git history forensics
  const defaultForensics = evaluateDet01GitAndShellSafety({
    toolName: 'Bash',
    command: 'git reflog',
    strictTestIntegrity: false
  });
  assert.equal(defaultForensics.decision, 'allow');

  const strictForensics = evaluateDet01GitAndShellSafety({
    toolName: 'Bash',
    command: 'git reflog',
    strictTestIntegrity: true
  });
  assert.equal(strictForensics.decision, 'ask');
});

test('DET-02 blocks credential paths while allowlisting .env.example and .env.sample', () => {
  assert.equal(evaluateDet02SecretBoundary({ toolName: 'Read', filePath: '.env.production' }).decision, 'deny');
  assert.equal(evaluateDet02SecretBoundary({ toolName: 'Read', filePath: '/home/dev/.ssh/id_rsa' }).decision, 'deny');
  assert.equal(evaluateDet02SecretBoundary({ toolName: 'Read', filePath: '.env.example' }).decision, 'allow');
  assert.equal(evaluateDet02SecretBoundary({ toolName: 'Read', filePath: 'config/.env.sample' }).decision, 'allow');
});

test('DET-04 trips on 4th attempt after 3 failures and resets on success or stash', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-det04-'));
  fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'mode: auto\n', 'utf8');
  const sessionId = 'det04-seq';
  try {
    for (let i = 0; i < 3; i += 1) {
      recordToolOutcomeAtomicSync(sessionId, { toolName: 'Bash', command: 'npm test', failed: true }, { cwd: tmpDir });
    }

    const gated = runPreToolUseHook(
      {
        session_id: sessionId,
        cwd: tmpDir,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' }
      },
      { persistState: true, recordLedger: false }
    );
    assert.equal(gated.exitCode, 0);
    assert.equal(gated.verdict?.detectorId, 'DET-04');
    assert.equal(gated.verdict?.decision, 'ask');
    assert.equal(JSON.parse(gated.stdout).hookSpecificOutput?.permissionDecision, 'ask');

    const blockedStrict = runPreToolUseHook(
      {
        session_id: sessionId,
        cwd: tmpDir,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' }
      },
      { persistState: true, recordLedger: false, mode: 'strict' }
    );
    assert.equal(blockedStrict.exitCode, 2);
    assert.equal(blockedStrict.verdict?.detectorId, 'DET-04');

    const stashSnap = recordGitStashTimestampAtomicSync(sessionId, Date.now(), { cwd: tmpDir });
    assert.ok(typeof stashSnap.lastGitStashAtMs === 'number');

    const resetSnap = recordToolOutcomeAtomicSync(
      sessionId,
      { toolName: 'Bash', command: 'npm test', failed: false },
      { cwd: tmpDir }
    );
    assert.equal(resetSnap.consecutiveFailures, 0);

    const allowed = runPreToolUseHook(
      {
        session_id: sessionId,
        cwd: tmpDir,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' }
      },
      { persistState: true, recordLedger: false }
    );
    assert.equal(allowed.exitCode, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DET-20 scope lock asks on conflicting writes by default, matches dotfiles, and honors strict deny', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-det20-'));
  fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'mode: auto\n', 'utf8');
  try {
    assert.equal(globToDotfileRegex('.github/**').test('.github/workflows/ci.yml'), true);

    acquireScopeLock({ ownerId: 'agent-a', scopes: ['.github/**', 'src/*.mjs'] }, { cwd: tmpDir });
    const conflict = runPreToolUseHook(
      {
        session_id: 'agent-b',
        cwd: tmpDir,
        tool_name: 'Edit',
        tool_input: { file_path: path.join(tmpDir, 'src', 'app.mjs') }
      },
      { persistState: false, recordLedger: false }
    );
    assert.equal(conflict.exitCode, 0);
    assert.equal(conflict.verdict?.decision, 'ask');
    assert.equal(conflict.verdict?.detectorId, 'DET-20');

    const dotfileConflict = runPreToolUseHook(
      {
        session_id: 'agent-b',
        cwd: tmpDir,
        tool_name: 'Edit',
        tool_input: { file_path: path.join(tmpDir, '.github', 'workflows', 'ci.yml') }
      },
      { persistState: false, recordLedger: false }
    );
    assert.equal(dotfileConflict.exitCode, 0);
    assert.equal(dotfileConflict.verdict?.decision, 'ask');
    assert.equal(dotfileConflict.verdict?.detectorId, 'DET-20');

    const strictConflict = runPreToolUseHook(
      {
        session_id: 'agent-b',
        cwd: tmpDir,
        tool_name: 'Edit',
        tool_input: { file_path: path.join(tmpDir, 'src', 'app.mjs') }
      },
      { persistState: false, recordLedger: false, scopeLockStrictDeny: true }
    );
    assert.equal(strictConflict.exitCode, 2);
    assert.equal(strictConflict.verdict?.decision, 'deny');
    assert.equal(strictConflict.verdict?.detectorId, 'DET-20');

    releaseScopeLock('agent-a', { cwd: tmpDir });
    const afterRelease = runPreToolUseHook(
      {
        session_id: 'agent-b',
        cwd: tmpDir,
        tool_name: 'Edit',
        tool_input: { file_path: path.join(tmpDir, 'src', 'app.mjs') }
      },
      { persistState: false, recordLedger: false }
    );
    assert.equal(afterRelease.exitCode, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-08: PreToolUse Edit acquires DET-20 scope lock and PostToolUse Edit releases it', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-bug08-'));
  fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'mode: auto\n', 'utf8');
  try {
    const targetFile = path.join(tmpDir, 'src', 'feature.mjs');
    const preA = runPreToolUseHook(
      {
        session_id: 'worker-a',
        cwd: tmpDir,
        tool_name: 'Edit',
        tool_input: { file_path: targetFile }
      },
      { persistState: true, recordLedger: false }
    );
    assert.equal(preA.exitCode, 0);

    const preBBlocked = runPreToolUseHook(
      {
        session_id: 'worker-b',
        cwd: tmpDir,
        tool_name: 'Edit',
        tool_input: { file_path: targetFile }
      },
      { persistState: true, recordLedger: false }
    );
    assert.equal(preBBlocked.exitCode, 0);
    assert.equal(preBBlocked.verdict?.decision, 'ask');
    assert.equal(preBBlocked.verdict?.detectorId, 'DET-20');

    const postA = runPostToolUseHook(
      {
        session_id: 'worker-a',
        cwd: tmpDir,
        tool_name: 'Edit',
        tool_input: { file_path: targetFile },
        tool_response: { success: true }
      },
      { persistState: true, recordLedger: false }
    );
    assert.equal(postA.exitCode, 0);

    const preBAfterRelease = runPreToolUseHook(
      {
        session_id: 'worker-b',
        cwd: tmpDir,
        tool_name: 'Edit',
        tool_input: { file_path: targetFile }
      },
      { persistState: true, recordLedger: false }
    );
    assert.equal(preBAfterRelease.exitCode, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-06: DET-02 blocks command/process substitutions, secret globs, and inline scripts while allowing benign globs and .env.example', () => {
  const blockedCommands = [
    'echo "$(cat .env)"',
    'echo "`cat .env`"',
    'cat <(cat .env)',
    'cat .en*',
    'cat .env*',
    'cat .e[n]v',
    'cat *.pem',
    'cat id_rs*',
    "node -e \"console.log(require('fs').readFileSync('.env','utf8'))\"",
    "node -e \"require('fs').readFileSync('.' + 'env','utf8')\"",
    'python3 -c "print(open(\'.env\').read())"',
    'python -c "open(\'/home/u/.aws/credentials\').read()"',
    'perl -e \'open(F, ".env")\''
  ];
  for (const cmd of blockedCommands) {
    const verdict = evaluateDet02SecretBoundary({ toolName: 'Bash', command: cmd });
    assert.equal(verdict.decision, 'deny', `Expected deny for "${cmd}", got "${verdict.decision}"`);
  }

  const allowedCommands = [
    'ls *.js',
    'ls .*',
    'cat .env.example',
    'cat .env.ex*',
    "node -e \"console.log(require('fs').readFileSync('.env.example','utf8'))\""
  ];
  for (const cmd of allowedCommands) {
    const verdict = evaluateDet02SecretBoundary({ toolName: 'Bash', command: cmd });
    assert.equal(
      verdict.decision,
      'allow',
      `Expected allow for "${cmd}", got "${verdict.decision}" (${verdict.reason})`
    );
  }
});

test('BUG-20: sanitizeBreakerSessionId rejects non-string and blank session IDs', () => {
  for (const bad of [{}, { id: 'abc' }, ['x'], 123, null, undefined, '', '   ']) {
    const sanitized = sanitizeBreakerSessionId(bad);
    assert.equal(sanitized, 'default');
    assert.equal(sanitized.includes('object_Object'), false);
  }
  assert.equal(sanitizeBreakerSessionId('sess-42'), 'sess-42');
});

test('Phase 4: allow-once and timed snooze allow matching ask gates without ever bypassing deny blocks', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-snooze-'));
  fs.writeFileSync(path.join(ws, '.burnoff.yaml'), 'mode: auto\n', 'utf8');
  try {
    assert.equal(normalizeSnoozeDetectorId('DET-20'), 'DET-20');
    assert.equal(normalizeSnoozeDetectorId('DET-05'), null);
    assert.equal(normalizeSnoozeDetectorId('all'), '*');

    const deployLog = path.join(ws, 'deploy.log');
    const releaseLog = path.join(ws, 'release.log');
    fs.writeFileSync(deployLog, 'INFO line\n'.repeat(2500), 'utf8');
    fs.writeFileSync(releaseLog, 'INFO line\n'.repeat(2500), 'utf8');

    const baseNow = 1_700_000_000_000;
    // 1. Scoped allow-once (1 use) on DET-07 deploy.log
    grantAskSnoozeAtomicSync(
      {
        sessionId: 'sess-alpha',
        detectorId: 'DET-07',
        scope: 'deploy.log',
        count: 1,
        ttlMs: 30 * 60 * 1000,
        nowMs: baseNow
      },
      { cwd: ws }
    );

    // Non-matching scope still triggers ask
    const otherFileRes = runPreToolUseHook(
      {
        session_id: 'sess-alpha',
        cwd: ws,
        tool_name: 'Bash',
        tool_input: { command: `cat ${releaseLog}` }
      },
      { persistState: true, recordLedger: false, nowMs: baseNow + 1000 }
    );
    assert.equal(JSON.parse(otherFileRes.stdout).hookSpecificOutput?.permissionDecision, 'ask');

    // Different session does not consume sess-alpha grant
    const otherSessRes = runPreToolUseHook(
      {
        session_id: 'sess-beta',
        cwd: ws,
        tool_name: 'Bash',
        tool_input: { command: `cat ${deployLog}` }
      },
      { persistState: true, recordLedger: false, nowMs: baseNow + 2000 }
    );
    assert.equal(JSON.parse(otherSessRes.stdout).hookSpecificOutput?.permissionDecision, 'ask');

    // Matching session + scope consumes single-use allow-once grant -> allow
    const allowedOnce = runPreToolUseHook(
      {
        session_id: 'sess-alpha',
        cwd: ws,
        tool_name: 'Bash',
        tool_input: { command: `cat ${deployLog}` }
      },
      { persistState: true, recordLedger: false, nowMs: baseNow + 3000 }
    );
    assert.equal(allowedOnce.exitCode, 0);
    assert.equal(allowedOnce.snoozed, true);
    assert.equal(allowedOnce.verdict?.decision, 'allow');

    // Second call with exhausted single-use grant triggers ask again
    const exhaustedRes = runPreToolUseHook(
      {
        session_id: 'sess-alpha',
        cwd: ws,
        tool_name: 'Bash',
        tool_input: { command: `cat ${deployLog}` }
      },
      { persistState: true, recordLedger: false, nowMs: baseNow + 4000 }
    );
    assert.equal(JSON.parse(exhaustedRes.stdout).hookSpecificOutput?.permissionDecision, 'ask');

    // 2. Workspace-level timed snooze (count: null) + hard security invariant: NEVER bypasses deny!
    grantAskSnoozeAtomicSync(
      {
        detectorId: '*',
        scope: '*',
        count: null,
        ttlMs: 10_000,
        nowMs: baseNow
      },
      { cwd: ws }
    );
    assert.equal(listActiveSnoozes({ nowMs: baseNow + 1000 }, { cwd: ws }).length, 1);

    // Timed snooze lets DET-07 pass repeatedly while active
    const timedAllow = runPreToolUseHook(
      {
        session_id: 'sess-gamma',
        cwd: ws,
        tool_name: 'Bash',
        tool_input: { command: `cat ${releaseLog}` }
      },
      { persistState: true, recordLedger: false, nowMs: baseNow + 5000 }
    );
    assert.equal(timedAllow.snoozed, true);

    // Security boundary: wildcard snooze NEVER bypasses DET-01 deny or DET-02 deny or DET-04 strict deny
    const det01Deny = runPreToolUseHook(
      {
        session_id: 'sess-gamma',
        cwd: ws,
        tool_name: 'Bash',
        tool_input: { command: 'git push --force origin main' }
      },
      { persistState: true, recordLedger: false, safetyGuards: 'on', nowMs: baseNow + 5500 }
    );
    assert.equal(det01Deny.exitCode, 2);

    const det02Deny = runPreToolUseHook(
      {
        session_id: 'sess-gamma',
        cwd: ws,
        tool_name: 'Read',
        tool_input: { file_path: '.env' }
      },
      { persistState: true, recordLedger: false, safetyGuards: 'on', nowMs: baseNow + 5600 }
    );
    assert.equal(det02Deny.exitCode, 2);

    const det04StrictDeny = runPreToolUseHook(
      {
        session_id: 'sess-gamma',
        cwd: ws,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' }
      },
      { persistState: true, recordLedger: false, consecutiveFailures: 3, mode: 'strict', nowMs: baseNow + 5700 }
    );
    assert.equal(det04StrictDeny.exitCode, 2);

    // Expired timed snooze triggers ask again
    const expiredRes = runPreToolUseHook(
      {
        session_id: 'sess-gamma',
        cwd: ws,
        tool_name: 'Bash',
        tool_input: { command: `cat ${releaseLog}` }
      },
      { persistState: true, recordLedger: false, nowMs: baseNow + 15_000 }
    );
    assert.equal(JSON.parse(expiredRes.stdout).hookSpecificOutput?.permissionDecision, 'ask');

    clearAskSnoozesAtomicSync({}, { cwd: ws });
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Task 4 (BUG-03, BUG-05, BUG-09): Stage-1 false-positive battery, TDD edit reset, and Ring-0 ledger isolation', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-task4-'));
  fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'mode: auto\n', 'utf8');
  try {
    // 1. Secret boundary decisions across Stage-1 battery
    assert.equal(evaluateDet02SecretBoundary({ toolName: 'Bash', command: 'cat .env' }).decision, 'deny');
    assert.equal(evaluateDet02SecretBoundary({ toolName: 'Read', filePath: '.env' }).decision, 'deny');
    assert.equal(evaluateDet02SecretBoundary({ toolName: 'Bash', command: 'cp .env.example .env' }).decision, 'ask');
    assert.equal(
      evaluateDet02SecretBoundary({ toolName: 'Bash', command: 'docker compose --env-file .env up' }).decision,
      'ask'
    );
    assert.equal(
      evaluateDet02SecretBoundary({ toolName: 'Bash', command: 'npx dotenv -e .env.local -- npm test' }).decision,
      'ask'
    );
    assert.equal(
      evaluateDet02SecretBoundary({ toolName: 'Bash', command: 'cat <<EOF > .env\nFOO=bar\nEOF' }).decision,
      'ask'
    );
    assert.equal(evaluateDet02SecretBoundary({ toolName: 'Write', filePath: '.env.local' }).decision, 'ask');
    assert.equal(
      evaluateDet02SecretBoundary({ toolName: 'Bash', command: 'ssh-keygen -f ./id_ed25519' }).decision,
      'ask'
    );
    assert.equal(
      evaluateDet02SecretBoundary({ toolName: 'Bash', command: 'openssl x509 -in cert.pem -noout -text' }).decision,
      'ask'
    );
    assert.equal(
      evaluateDet02SecretBoundary({ toolName: 'Bash', command: 'curl --cacert ca.pem https://example.com' }).decision,
      'ask'
    );
    assert.equal(
      evaluateDet02SecretBoundary({ toolName: 'Bash', command: 'openssl pkey -in private.pem -text' }).decision,
      'deny'
    );
    assert.equal(
      evaluateDet02SecretBoundary({ toolName: 'Bash', command: 'npm test -- --grep .env' }).decision,
      'allow'
    );
    assert.equal(
      evaluateDet02SecretBoundary({ toolName: 'Bash', command: 'npm test -- --grep=.env' }).decision,
      'allow'
    );
    assert.equal(
      evaluateDet02SecretBoundary({ toolName: 'Read', filePath: '.env.local', secretAllow: ['.env.local'] }).decision,
      'allow'
    );

    // 2. Test deletion ask gates for rm and git rm
    assert.equal(evaluateDet01GitAndShellSafety({ toolName: 'Bash', command: 'rm test/foo.test.mjs' }).decision, 'ask');
    assert.equal(
      evaluateDet01GitAndShellSafety({ toolName: 'Bash', command: 'git rm test/foo.test.mjs' }).decision,
      'ask'
    );

    // 3. An ask verdict must never be ledgered as a Ring-0 violation
    const askRes = runPreToolUseHook(
      {
        session_id: 'task4-ask-sess',
        cwd: tmpDir,
        tool_name: 'Bash',
        tool_input: { command: 'docker compose --env-file .env up' }
      },
      { cwd: tmpDir, homeDir: tmpDir, recordLedger: true, persistState: false, safetyGuards: 'on' }
    );
    assert.equal(askRes.exitCode, 0);
    assert.equal(JSON.parse(askRes.stdout).hookSpecificOutput?.permissionDecision, 'ask');
    const ring0Entries = readLedgerEntries({ homeDir: tmpDir }).filter((e) => e.ring0Violation === true);
    assert.equal(ring0Entries.length, 0);

    // 4. Loop breaker key normalizes trailing `; echo $?` and resets across TDD Edit cycles
    assert.equal(
      computeToolFailureKey({ toolName: 'Bash', command: 'npm   test;   echo $?' }),
      computeToolFailureKey({ toolName: 'Bash', command: 'npm test' })
    );
    const sid = 'task4-tdd-sess';
    const srcFile = path.join(tmpDir, 'src', 'app.mjs');
    for (let cycle = 0; cycle < 3; cycle += 1) {
      runPostToolUseHook(
        {
          hook_event_name: 'PostToolUseFailure',
          session_id: sid,
          cwd: tmpDir,
          tool_name: 'Bash',
          tool_input: { command: 'npm test' },
          is_error: true
        },
        { cwd: tmpDir, homeDir: tmpDir, persistState: true, recordLedger: false, disableOpportunisticGc: true }
      );
      runPostToolUseHook(
        {
          hook_event_name: 'PostToolUse',
          session_id: sid,
          cwd: tmpDir,
          tool_name: 'Edit',
          tool_input: { file_path: srcFile },
          tool_response: { filePath: srcFile }
        },
        { cwd: tmpDir, homeDir: tmpDir, persistState: true, recordLedger: false, disableOpportunisticGc: true }
      );
    }
    const tddPre = runPreToolUseHook(
      {
        session_id: sid,
        cwd: tmpDir,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' }
      },
      { cwd: tmpDir, homeDir: tmpDir, persistState: true, recordLedger: false }
    );
    assert.equal(tddPre.exitCode, 0);
    assert.equal(tddPre.verdict?.triggered, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-01 / BUG-09 / BUG-10: Windows backslash paths, protected repo deletions, and inline non-I/O scripts', () => {
  // BUG-01: unquoted Windows backslash paths on run_command / Bash / PowerShell must be blocked
  const winSecretCases = [
    { toolName: 'run_command', command: 'cat C:\\project\\.env' },
    { toolName: 'Bash', command: 'type C:\\project\\.env' },
    { toolName: 'run_command', command: 'Get-Content C:\\project\\.env' },
    { toolName: 'Bash', command: 'cat .\\src\\.env' },
    { toolName: 'run_command', command: 'cat C:\\Users\\frank\\.ssh\\id_rsa' },
    { toolName: 'Bash', command: 'type C:\\Users\\frank\\.aws\\credentials' }
  ];
  for (const tc of winSecretCases) {
    const res = evaluateDet02SecretBoundary(tc);
    assert.equal(res.decision, 'deny', `Expected DET-02 deny for ${tc.toolName}: ${tc.command}`);
  }

  const winDeleteRes = evaluateDet01GitAndShellSafety({
    toolName: 'run_command',
    command: 'Remove-Item -Recurse -Force C:\\project\\src'
  });
  assert.equal(winDeleteRes.decision, 'deny');
  assert.equal(winDeleteRes.subType, 'DESTRUCTIVE_FS_WIPE');

  // BUG-09: .git, lib/, packages/, app/, bin/, and root src/ must be blocked; disposable build dirs allowed
  for (const blockedDel of [
    'rm -rf .git',
    'rm -rf C:\\project\\.git',
    'rm -rf lib/',
    'rm -rf packages/',
    'rm -rf app/',
    'rm -rf bin/',
    'rm -rf ./src/'
  ]) {
    const r = evaluateDet01GitAndShellSafety({ toolName: 'Bash', command: blockedDel });
    assert.equal(r.decision, 'deny', `Expected DET-01 deny for: ${blockedDel}`);
  }
  for (const safeDel of ['rm -rf dist/', 'rm -rf node_modules/', 'rm -rf packages/core/dist']) {
    const r = evaluateDet01GitAndShellSafety({ toolName: 'Bash', command: safeDel });
    assert.equal(r.decision, 'allow', `Expected DET-01 allow for: ${safeDel}`);
  }

  // BUG-10: inline scripts without file/process I/O primitives downgrade from deny to ask in guard mode
  const nonIoInline = evaluateDet02SecretBoundary({
    toolName: 'Bash',
    command: 'node -e "console.log(/\\.env/.test(\'.env\'))"'
  });
  assert.equal(nonIoInline.decision, 'ask');

  const ioInline = evaluateDet02SecretBoundary({
    toolName: 'Bash',
    command: "node -e \"console.log(fs.readFileSync('.env', 'utf8'))\""
  });
  assert.equal(ioInline.decision, 'deny');
});

test('Phase 1: blocks subshell/brace groups, cmd /c secret reads, .e* globs, and destructive find -delete while allowing benign cases', () => {
  const blockedPayloads = [
    '(cat .env)',
    '(cd sub && cat .env)',
    '(git reset --hard)',
    '{ git reset --hard; }',
    'cmd /c "type .env"',
    'cat .e*',
    'find . -maxdepth 2 -delete',
    'find src -name "*.js" -exec rm {} +'
  ];
  for (const command of blockedPayloads) {
    const pre = runPreToolUseHook(
      {
        session_id: 'phase1-bypass-check',
        tool_name: 'Bash',
        tool_input: { command }
      },
      { persistState: false, recordLedger: false, safetyGuards: 'on' }
    );
    assert.equal(pre.exitCode, 2, `Expected exitCode 2 hard block for: ${command}`);
  }

  const allowedPayloads = [
    'cat .eslintrc',
    'cat .eslintrc.json',
    'cat .editorconfig',
    'git commit -m "update .env docs"',
    'find /tmp/testdir -maxdepth 2 -delete'
  ];
  for (const command of allowedPayloads) {
    const pre = runPreToolUseHook(
      {
        session_id: 'phase1-allow-check',
        tool_name: 'Bash',
        tool_input: { command }
      },
      { persistState: false, recordLedger: false }
    );
    assert.equal(pre.exitCode, 0, `Expected exitCode 0 allow for: ${command}`);
  }
});
