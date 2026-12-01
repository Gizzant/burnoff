import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withFileLockSync } from '../src/storage/file-lock.mjs';
import {
  atomicWriteFileSync,
  getAtomicIoMetrics,
  resetAtomicIoMetrics
} from '../src/storage/atomic-io.mjs';
import { readBreakerStateSnapshot } from '../src/guards/loop-breaker.mjs';
import { resolveIpcPath } from '../src/ipc/protocol.mjs';
import { resolveFastIpcPipePath } from '../src/ipc/fast-client.mjs';
import { grantAskSnoozeAtomicSync, setWorkspacePauseAtomicSync, getWorkspacePauseStatus } from '../src/guards/snooze.mjs';
import { writeCompactionBatonAtomicSync, consumeCompactionBatonSync } from '../src/guards/compaction-baton.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const POST_HOOK_PATH = path.join(REPO_ROOT, 'hooks', 'post-tool-use.mjs');

function spawnHook(hookPath, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookPath], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

test('8 parallel Bash failure PostToolUse hooks yield consecutiveFailures === 8', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-conc-'));
  const sessionId = `parallel-${Date.now()}`;
  try {
    const runs = Array.from({ length: 8 }, (_, idx) =>
      spawnHook(POST_HOOK_PATH, {
        session_id: sessionId,
        cwd: tmpDir,
        tool_name: 'Bash',
        tool_input: { command: 'npm test -- --shard=0' },
        is_error: true,
        exit_code: 1,
        tool_response: { stdout: '', stderr: `Error: failure ${idx}` }
      })
    );
    const results = await Promise.all(runs);
    for (const r of results) {
      assert.equal(r.code, 0, `Unexpected non-zero exit code: ${r.stderr}`);
    }
    const snap = readBreakerStateSnapshot(sessionId, { cwd: tmpDir });
    assert.equal(snap?.consecutiveFailures, 8);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('withFileLockSync reaps stale dead-PID lockfiles cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-lock-'));
  try {
    const targetFile = path.join(tmpDir, 'state.json');
    const lockFile = `${targetFile}.lock`;
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: 999999, nonce: 'dead', createdAt: Date.now() - 60_000 }),
      'utf8'
    );

    let entered = false;
    withFileLockSync(
      targetFile,
      () => {
        entered = true;
        fs.writeFileSync(targetFile, '{"ok":true}', 'utf8');
      },
      { staleLockAgeMs: 1000, maxWaitMs: 3000 }
    );

    assert.equal(entered, true);
    assert.equal(fs.existsSync(lockFile), false);
    assert.equal(JSON.parse(fs.readFileSync(targetFile, 'utf8')).ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('withFileLockSync enforces >=5000ms stale threshold and skips mutator on live lock timeout (BUG-11)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-lock-timeout-'));
  try {
    const targetFile = path.join(tmpDir, 'state.json');
    const lockFile = `${targetFile}.lock`;
    fs.writeFileSync(targetFile, '{"count":1}', 'utf8');
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: process.pid, nonce: 'live-holder', createdAtMs: Date.now() }),
      'utf8'
    );

    let mutated = false;
    const res = withFileLockSync(
      targetFile,
      () => {
        mutated = true;
        fs.writeFileSync(targetFile, '{"count":2}', 'utf8');
        return { ok: true };
      },
      { staleMs: 50, maxWaitMs: 60 }
    );

    assert.equal(mutated, false);
    assert.equal(res, null);
    assert.equal(fs.existsSync(lockFile), true);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), '{"count":1}');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('atomicWriteFileSync retries transient Windows EPERM/EBUSY renames and records metrics', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-atomic-'));
  try {
    resetAtomicIoMetrics();
    const target = path.join(tmpDir, 'out.json');
    let renameCalls = 0;
    const mockFs = {
      ...fs,
      renameSync(src, dst) {
        renameCalls += 1;
        if (renameCalls <= 2) {
          const err = new Error('EPERM: transient lock');
          err.code = 'EPERM';
          throw err;
        }
        return fs.renameSync(src, dst);
      }
    };

    atomicWriteFileSync(target, '{"retried":true}', { fsModule: mockFs, maxRetries: 5 });
    const metrics = getAtomicIoMetrics();
    assert.equal(metrics.renameRetries, 2);
    assert.equal(metrics.renameExhausted, 0);
    assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).retried, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('workspace-scoped IPC paths differ across distinct workspaces', () => {
  const prevEnv = process.env.BURNOFF_IPC_PATH;
  delete process.env.BURNOFF_IPC_PATH;
  try {
    const a = resolveIpcPath({ cwd: path.join(os.tmpdir(), 'ws-alpha') });
    const b = resolveIpcPath({ cwd: path.join(os.tmpdir(), 'ws-beta') });
    assert.notEqual(a, b);
    assert.equal(a, resolveFastIpcPipePath({ cwd: path.join(os.tmpdir(), 'ws-alpha') }));
  } finally {
    if (prevEnv !== undefined) process.env.BURNOFF_IPC_PATH = prevEnv;
  }
});

test('BUG-05: workspace allow-once / snooze preserves active softPause', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-bug05-'));
  try {
    const nowMs = 1_750_000_000_000;
    setWorkspacePauseAtomicSync({ durationMs: 30 * 60_000, nowMs }, { cwd: tmpDir, homeDir: tmpDir });
    const before = getWorkspacePauseStatus({ nowMs: nowMs + 1000 }, { cwd: tmpDir, homeDir: tmpDir });
    assert.equal(before.active, true);

    grantAskSnoozeAtomicSync(
      { detectorId: 'DET-07', scope: 'huge.log', count: 1, ttlMs: 30 * 60_000, nowMs: nowMs + 2000 },
      { cwd: tmpDir, homeDir: tmpDir }
    );
    const after = getWorkspacePauseStatus({ nowMs: nowMs + 3000 }, { cwd: tmpDir, homeDir: tmpDir });
    assert.equal(after.active, true, 'softPause must survive workspace snooze grant');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-15: consumeCompactionBatonSync consumes baton atomically once', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-bug15-'));
  try {
    const nowMs = 1_750_000_000_000;
    writeCompactionBatonAtomicSync(
      tmpDir,
      'baton-sess',
      {
        recentEditedFiles: ['src/app.mjs'],
        recentCommands: ['[passed] npm test'],
        activeConstraints: ['Keep single baton']
      },
      { homeDir: tmpDir, nowMs }
    );
    const first = consumeCompactionBatonSync(tmpDir, 'baton-sess', { homeDir: tmpDir, nowMs: nowMs + 100 });
    const second = consumeCompactionBatonSync(tmpDir, 'baton-sess', { homeDir: tmpDir, nowMs: nowMs + 200 });
    assert.ok(first?.context);
    assert.equal(second, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-07 & BUG-08: ledger appends lock against rotation and JsonlFallbackDatabaseSync serializes concurrent inserts', async () => {
  const { recordSavingsReceipt, rotateMonthlyLedger, readLedgerEntries } = await import('../src/storage/ledger.mjs');
  const { JsonlFallbackDatabaseSync } = await import('../src/storage/sqlite-client.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-bug0708-'));
  try {
    const ledgerPath = path.join(tmpDir, 'ledger.jsonl');
    const nowMs = Date.parse('2026-11-15T12:00:00.000Z');
    const oldMs = Date.parse('2026-10-10T12:00:00.000Z');
    recordSavingsReceipt({ sessionId: 's-old', savedTokens: 100, timestamp: oldMs }, { ledgerPath, nowMs: oldMs });
    rotateMonthlyLedger({ ledgerPath, nowMs });
    recordSavingsReceipt({ sessionId: 's-cur', savedTokens: 250, timestamp: nowMs }, { ledgerPath, nowMs });
    const entries = readLedgerEntries({ ledgerPath, nowMs });
    assert.equal(entries.length, 2);

    // BUG-08: two independent fallback instances mutating the same file preserve both inserts
    const dbPath = path.join(tmpDir, 'tool_logs.db');
    const db1 = new JsonlFallbackDatabaseSync(dbPath);
    const db2 = new JsonlFallbackDatabaseSync(dbPath);
    db1.exec('CREATE VIRTUAL TABLE IF NOT EXISTS tool_logs USING fts5(session_id, turn_id, command, exit_code, raw_output, created_at);');
    db1.prepare('INSERT INTO tool_logs (session_id, turn_id, command, exit_code, raw_output, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      's1', 't1', 'npm test', '0', 'out1', '2026-11-29T00:00:00Z'
    );
    db2.prepare('INSERT INTO tool_logs (session_id, turn_id, command, exit_code, raw_output, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      's2', 't2', 'git status', '0', 'out2', '2026-11-29T00:00:01Z'
    );
    const db3 = new JsonlFallbackDatabaseSync(dbPath);
    const rows = db3.prepare('SELECT session_id, turn_id FROM tool_logs').all();
    assert.equal(rows.length, 2, 'Concurrent fallback inserts must not overwrite each other');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
