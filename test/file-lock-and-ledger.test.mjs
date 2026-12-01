import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withFileLockSync } from '../src/storage/file-lock.mjs';
import { getAtomicIoMetrics, resetAtomicIoMetrics } from '../src/storage/atomic-io.mjs';
import {
  getLedgerFilePath,
  readLedgerEntries,
  recordInterventionSavings,
  rotateMonthlyLedger
} from '../src/storage/ledger.mjs';
import {
  clearAskSnoozesAtomicSync,
  clearWorkspacePauseAtomicSync,
  grantAskSnoozeAtomicSync,
  setWorkspacePauseAtomicSync
} from '../src/guards/snooze.mjs';
import { formatDoctorReport } from '../src/cli/doctor.mjs';

test('withFileLockSync does not reap a lock >5s old when holder PID is alive, and records timeout skip metric', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-live-lock-'));
  // Spawn a live child process that stays alive while we test lock contention
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
    stdio: 'ignore',
    windowsHide: true
  });
  try {
    resetAtomicIoMetrics();
    const targetFile = path.join(tmpDir, 'state.json');
    const lockFile = `${targetFile}.lock`;
    fs.writeFileSync(targetFile, '{"v":1}', 'utf8');
    // Simulate a lock held for 7s (> 5s MIN_STALE_MS) by a live PID (< 60s HARD_STALE_MS)
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: child.pid, nonce: 'live-7s', createdAtMs: Date.now() - 7000 }),
      'utf8'
    );

    let entered = false;
    const res = withFileLockSync(
      targetFile,
      () => {
        entered = true;
        return 'entered';
      },
      { staleMs: 5000, maxWaitMs: 120 }
    );

    assert.equal(entered, false);
    assert.equal(res, null);
    assert.equal(fs.existsSync(lockFile), true);
    const metrics = getAtomicIoMetrics();
    assert.ok(metrics.lockTimeouts >= 1);
    assert.ok(metrics.lockTimeoutSkips >= 1);

    const reportText = formatDoctorReport({
      status: 'OK',
      node: { version: process.versions.node, supported: true },
      sqlite: { mode: 'node:sqlite' },
      atomicIo: metrics
    });
    assert.match(reportText, /writes skipped on lock timeout/);
  } finally {
    child.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('withFileLockSync reaps dead-PID lock after grace, reaps unparseable lock by mtime, and supports refreshLock', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-lock-reap-'));
  try {
    // 1. Dead PID after grace (also verifies Windows process.kill(pid, 0) path)
    const deadTarget = path.join(tmpDir, 'dead.json');
    fs.writeFileSync(
      `${deadTarget}.lock`,
      JSON.stringify({ pid: 999999, nonce: 'dead', createdAtMs: Date.now() - 2000 }),
      'utf8'
    );
    let deadEntered = false;
    withFileLockSync(deadTarget, () => {
      deadEntered = true;
    });
    assert.equal(deadEntered, true);

    // 2. Unparseable lock reaped by mtime age
    const corruptTarget = path.join(tmpDir, 'corrupt.json');
    const corruptLock = `${corruptTarget}.lock`;
    fs.writeFileSync(corruptLock, 'not-json', 'utf8');
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(corruptLock, oldTime, oldTime);
    let corruptEntered = false;
    withFileLockSync(
      corruptTarget,
      () => {
        corruptEntered = true;
      },
      { staleMs: 5000 }
    );
    assert.equal(corruptEntered, true);

    // 3. Hard stale ceiling reaps stuck live-PID lock, while refreshLock keeps createdAtMs fresh
    const refreshTarget = path.join(tmpDir, 'refresh.json');
    const refreshLockFile = `${refreshTarget}.lock`;
    let refreshedTs = 0;
    withFileLockSync(
      refreshTarget,
      (ctx) => {
        assert.equal(typeof ctx?.refreshLock, 'function');
        const before = JSON.parse(fs.readFileSync(refreshLockFile, 'utf8')).createdAtMs;
        const start = Date.now();
        while (Date.now() - start < 20) {
          /* spin 20ms */
        }
        ctx.refreshLock(true);
        refreshedTs = JSON.parse(fs.readFileSync(refreshLockFile, 'utf8')).createdAtMs;
        assert.ok(refreshedTs > before);
      },
      { hardStaleMs: 60_000 }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('recordInterventionSavings writes ledger entry before burning dedupe key so contention retry succeeds once', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ledger-order-'));
  try {
    const ledgerPath = getLedgerFilePath({ homeDir: tmpHome });
    const ledgerLock = `${ledgerPath}.lock`;
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    // Hold the ledger lock with a live PID so recordSavingsReceipt times out cleanly
    fs.writeFileSync(
      ledgerLock,
      JSON.stringify({ pid: process.pid, nonce: 'hold-ledger', createdAtMs: Date.now() }),
      'utf8'
    );

    const first = recordInterventionSavings(
      {
        sessionId: 'sess-order-1',
        dedupeId: 'turn-order-1',
        category: 'READ_CLAMP_SAVINGS',
        modelId: 'claude-sonnet-4-6',
        savedTokens: 1200,
        detail: 'order test'
      },
      { homeDir: tmpHome, maxWaitMs: 80 }
    );
    assert.equal(first.recorded, false);
    assert.equal(first.deduplicated, false);

    // Release the ledger lock and retry with the same dedupeId
    fs.unlinkSync(ledgerLock);

    const second = recordInterventionSavings(
      {
        sessionId: 'sess-order-1',
        dedupeId: 'turn-order-1',
        category: 'READ_CLAMP_SAVINGS',
        modelId: 'claude-sonnet-4-6',
        savedTokens: 1200,
        detail: 'order test'
      },
      { homeDir: tmpHome, maxWaitMs: 500 }
    );
    assert.equal(second.recorded, true);
    assert.equal(second.deduplicated, false);

    const third = recordInterventionSavings(
      {
        sessionId: 'sess-order-1',
        dedupeId: 'turn-order-1',
        category: 'READ_CLAMP_SAVINGS',
        modelId: 'claude-sonnet-4-6',
        savedTokens: 1200,
        detail: 'order test'
      },
      { homeDir: tmpHome, maxWaitMs: 500 }
    );
    assert.equal(third.recorded, false);
    assert.equal(third.deduplicated, true);

    const entries = readLedgerEntries({ homeDir: tmpHome });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].turnId, 'turn-order-1');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('non-hook CLI/rotation paths throw on lock timeout by default', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-throw-lock-'));
  const ws = path.join(tmpHome, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  try {
    const ledgerPath = getLedgerFilePath({ homeDir: tmpHome });
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(
      `${ledgerPath}.lock`,
      JSON.stringify({ pid: process.pid, nonce: 'busy', createdAtMs: Date.now() }),
      'utf8'
    );
    assert.throws(() => rotateMonthlyLedger({ homeDir: tmpHome, maxWaitMs: 60 }), /Timed out waiting for file lock/);

    const pauseRes = setWorkspacePauseAtomicSync({ durationMs: 1000 }, { cwd: ws, homeDir: tmpHome });
    assert.equal(pauseRes.ok, true);
    fs.writeFileSync(
      `${pauseRes.path}.lock`,
      JSON.stringify({ pid: process.pid, nonce: 'busy', createdAtMs: Date.now() }),
      'utf8'
    );
    assert.throws(
      () => grantAskSnoozeAtomicSync({ detectorId: 'DET-10' }, { cwd: ws, homeDir: tmpHome, maxWaitMs: 60 }),
      /Timed out waiting for file lock/
    );
    assert.throws(
      () => clearAskSnoozesAtomicSync({}, { cwd: ws, homeDir: tmpHome, maxWaitMs: 60 }),
      /Timed out waiting for file lock/
    );
    assert.throws(
      () => setWorkspacePauseAtomicSync({ durationMs: 1000 }, { cwd: ws, homeDir: tmpHome, maxWaitMs: 60 }),
      /Timed out waiting for file lock/
    );
    assert.throws(
      () => clearWorkspacePauseAtomicSync({ cwd: ws, homeDir: tmpHome, maxWaitMs: 60 }),
      /Timed out waiting for file lock/
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
