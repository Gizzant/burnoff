import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getDiagnosticsLogPath,
  getSuppressedDiagnosticsSnapshot,
  noteSuppressed,
  readPersistedDiagnosticsSummary,
  resetSuppressedDiagnostics
} from '../src/storage/diagnostics.mjs';
import { formatDoctorReport, runDoctor } from '../src/cli/doctor.mjs';

test('noteSuppressed counts in-memory errors, filters benign codes unless BURNOFF_DEBUG=1, and rotates', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-diag-'));
  const prevDebug = process.env.BURNOFF_DEBUG;
  resetSuppressedDiagnostics();
  try {
    delete process.env.BURNOFF_DEBUG;

    const enoent = Object.assign(new Error('missing file'), { code: 'ENOENT' });
    noteSuppressed('file-lock:stat', enoent, { homeDir: tmpHome });

    const snap1 = getSuppressedDiagnosticsSnapshot();
    assert.equal(snap1.total, 1);
    assert.equal(snap1.bySite['file-lock:stat']?.count, 1);
    assert.equal(fs.existsSync(getDiagnosticsLogPath(tmpHome)), false);

    const eacces = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    noteSuppressed('ledger:append', eacces, { homeDir: tmpHome });
    assert.equal(fs.existsSync(getDiagnosticsLogPath(tmpHome)), true);

    process.env.BURNOFF_DEBUG = '1';
    noteSuppressed('file-lock:stat', enoent, { homeDir: tmpHome });

    const summary = readPersistedDiagnosticsSummary({ homeDir: tmpHome });
    assert.equal(summary.total, 2);
    assert.equal(summary.bySite['ledger:append'], 1);
    assert.equal(summary.bySite['file-lock:stat'], 1);

    // Rotation at small maxBytes threshold
    noteSuppressed('ledger:append', eacces, { homeDir: tmpHome, maxBytes: 10 });
    assert.equal(fs.existsSync(path.join(path.dirname(getDiagnosticsLogPath(tmpHome)), 'diagnostics.1.jsonl')), true);
  } finally {
    resetSuppressedDiagnostics();
    if (prevDebug === undefined) delete process.env.BURNOFF_DEBUG;
    else process.env.BURNOFF_DEBUG = prevDebug;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('noteSuppressed fails open when logPath is unwritable', () => {
  resetSuppressedDiagnostics();
  try {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-diag-unwritable-'));
    try {
      // Point logPath inside a regular file so mkdirSync/openSync fails
      const blockerFile = path.join(tmpDir, 'not-a-dir');
      fs.writeFileSync(blockerFile, 'x', 'utf8');
      assert.doesNotThrow(() => {
        noteSuppressed('test:failopen', new Error('boom'), { logPath: path.join(blockerFile, 'diagnostics.jsonl') });
      });
      assert.equal(getSuppressedDiagnosticsSnapshot().bySite['test:failopen']?.count, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    resetSuppressedDiagnostics();
  }
});

test('burnoff doctor surfaces suppressed error counts by site', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-doc-diag-'));
  const tmpHome = path.join(tmpRoot, 'home');
  const tmpCwd = path.join(tmpRoot, 'repo');
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(tmpCwd, { recursive: true });
  resetSuppressedDiagnostics();
  try {
    noteSuppressed('jsonl-parser:parseLine', new Error('bad json'), { homeDir: tmpHome });
    noteSuppressed('jsonl-parser:parseLine', new Error('bad json 2'), { homeDir: tmpHome });
    const report = await runDoctor({ cwd: tmpCwd, homeDir: tmpHome });
    assert.ok(report.diagnostics);
    assert.ok(report.diagnostics.inMemory.total >= 2);
    const formatted = formatDoctorReport(report);
    assert.match(formatted, /Diagnostics\s+:\s+\d+\s+suppressed error\(s\).*jsonl-parser:parseLine=/);
  } finally {
    resetSuppressedDiagnostics();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
