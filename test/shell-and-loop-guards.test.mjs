import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  evaluateDet01GitAndShellSafety,
  evaluateDet02SecretBoundary,
  evaluateDet03ProtectedFilesAskGate
} from '../src/guards/shell-guard.mjs';
import {
  acquireScopeLock,
  releaseScopeLock,
  recordToolOutcomeAtomicSync,
  recordGitStashTimestampAtomicSync,
  globToDotfileRegex
} from '../src/guards/loop-breaker.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';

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
  assert.equal(
    evaluateDet01GitAndShellSafety({ toolName: 'Bash', command: 'rm -rf /' }).decision,
    'deny'
  );
  assert.equal(
    evaluateDet01GitAndShellSafety({ toolName: 'Bash', command: 'rm -rf ~' }).decision,
    'deny'
  );
  assert.equal(
    evaluateDet01GitAndShellSafety({ toolName: 'Bash', command: 'rm -rf /tmp/safe-scratch' }).decision,
    'allow'
  );
  assert.equal(
    evaluateDet01GitAndShellSafety({ toolName: 'Bash', command: 'rm test/app.test.mjs' }).decision,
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
  assert.equal(
    evaluateDet02SecretBoundary({ toolName: 'Read', filePath: '.env.production' }).decision,
    'deny'
  );
  assert.equal(
    evaluateDet02SecretBoundary({ toolName: 'Read', filePath: '/home/dev/.ssh/id_rsa' }).decision,
    'deny'
  );
  assert.equal(
    evaluateDet02SecretBoundary({ toolName: 'Read', filePath: '.env.example' }).decision,
    'allow'
  );
  assert.equal(
    evaluateDet02SecretBoundary({ toolName: 'Read', filePath: 'config/.env.sample' }).decision,
    'allow'
  );
});

test('DET-03 gates lockfiles and workflow edits with ask', () => {
  assert.equal(
    evaluateDet03ProtectedFilesAskGate({ toolName: 'Edit', filePath: 'package-lock.json' }).decision,
    'ask'
  );
  assert.equal(
    evaluateDet03ProtectedFilesAskGate({ toolName: 'Write', filePath: '.github/workflows/ci.yml' }).decision,
    'ask'
  );
});

test('DET-04 trips on 4th attempt after 3 failures and resets on success or stash', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-det04-'));
  const sessionId = 'det04-seq';
  try {
    for (let i = 0; i < 3; i += 1) {
      recordToolOutcomeAtomicSync(
        sessionId,
        { toolName: 'Bash', command: 'npm test', failed: true },
        { cwd: tmpDir }
      );
    }

    const blocked = runPreToolUseHook(
      {
        session_id: sessionId,
        cwd: tmpDir,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' }
      },
      { persistState: true, recordLedger: false }
    );
    assert.equal(blocked.exitCode, 2);
    assert.equal(blocked.verdict?.detectorId, 'DET-04');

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

test('DET-20 scope lock blocks conflicting writes and matches dotfiles', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-det20-'));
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
    assert.equal(conflict.exitCode, 2);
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
    assert.equal(dotfileConflict.exitCode, 2);
    assert.equal(dotfileConflict.verdict?.detectorId, 'DET-20');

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
