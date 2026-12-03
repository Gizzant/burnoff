import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getDiagnosticsLogPath,
  getSuppressedDiagnosticsSnapshot,
  noteSuppressed,
  readPersistedDiagnosticsSummary,
  resetSuppressedDiagnostics
} from '../src/storage/diagnostics.mjs';
import { formatDoctorReport, runDoctor } from '../src/cli/doctor.mjs';
import { initBurnoff } from '../src/cli/init.mjs';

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

function createFakeNpxShimWorkspace(prefix) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const tmpHome = path.join(tmpRoot, 'home');
  const tmpCwd = path.join(tmpRoot, 'repo');
  const fakeNpxRoot = path.join(tmpRoot, '_npx', 'deadbeef', 'node_modules', 'burnoff');
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(tmpCwd, { recursive: true });
  fs.mkdirSync(path.join(fakeNpxRoot, 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(fakeNpxRoot, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(fakeNpxRoot, 'package.json'),
    JSON.stringify({ name: 'burnoff', version: '2.4.0' }),
    'utf8'
  );
  for (const rel of [
    'hooks/pre-tool-use.mjs',
    'hooks/post-tool-use.mjs',
    'hooks/session-lifecycle.mjs',
    'scripts/burnoff-statusline.mjs'
  ]) {
    fs.writeFileSync(path.join(fakeNpxRoot, rel), '// stub hook\n', 'utf8');
  }
  const initRes = initBurnoff({ cwd: tmpCwd, homeDir: tmpHome, client: 'claude', packageRoot: fakeNpxRoot });
  assert.equal(initRes.ok, true);
  assert.equal(fs.existsSync(path.join(tmpCwd, '.claude', 'burnoff-hook-shim.mjs')), true);
  return { tmpRoot, tmpHome, tmpCwd };
}

test('burnoff doctor suppresses zero diagnostics on clean ephemeral npx shim installs', async () => {
  const { tmpRoot, tmpHome, tmpCwd } = createFakeNpxShimWorkspace('burnoff-npx-quiet-');
  resetSuppressedDiagnostics();
  try {
    const report = await runDoctor({
      cwd: tmpCwd,
      homeDir: tmpHome,
      skipDaemonCheck: true,
      skipHookHealth: true,
      skipFormatCoverage: true
    });
    assert.equal(report.status, report.sqlite.nativeFts5 ? 'OK' : 'WARN');
    assert.equal(report.hooks.targetHealth.ok, true);
    assert.equal(report.diagnostics.inMemory.total, 0);
    assert.equal(report.diagnostics.persisted.total, 0);
    assert.match(formatDoctorReport(report), /Diagnostics\s+:\s+0 suppressed errors/);
    assert.equal(fs.existsSync(getDiagnosticsLogPath(tmpHome)), false);
  } finally {
    resetSuppressedDiagnostics();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('burnoff doctor still surfaces non-MODULE_NOT_FOUND shim probe errors in homeDir', async () => {
  const { tmpRoot, tmpHome, tmpCwd } = createFakeNpxShimWorkspace('burnoff-npx-err-');
  const badPkgDir = path.join(tmpCwd, 'node_modules', 'burnoff');
  fs.mkdirSync(badPkgDir, { recursive: true });
  fs.writeFileSync(path.join(badPkgDir, 'package.json'), '{ invalid json', 'utf8');
  resetSuppressedDiagnostics();
  try {
    const report = await runDoctor({
      cwd: tmpCwd,
      homeDir: tmpHome,
      skipDaemonCheck: true,
      skipHookHealth: true,
      skipFormatCoverage: true
    });
    assert.ok((report.diagnostics.inMemory.bySite['cli:doctor_resolve_pkg_shim_target']?.count || 0) >= 1);
    assert.ok((report.diagnostics.persisted.bySite['cli:doctor_resolve_pkg_shim_target'] || 0) >= 1);
    assert.equal(fs.existsSync(getDiagnosticsLogPath(tmpHome)), true);
  } finally {
    resetSuppressedDiagnostics();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('codebase has zero silent empty/comment/void/bare-default catch blocks', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const walkMjs = (dir) => {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walkMjs(full);
      return entry.name.endsWith('.mjs') ? [full] : [];
    });
  };

  const silentCatchRe = /catch\s*(?:\([^)]*\))?\s*\{([\s\S]*?)\}/g;
  const bareDefaultBodyRe = /^(?:return(?:\s+(?:null|false|true|0|''|""|\[\]|\{\}|undefined))?;?|continue;?)$/;
  const files = ['src', 'hooks', 'bin', 'scripts'].flatMap((d) => walkMjs(path.join(repoRoot, d)));
  const violations = [];

  for (const file of files) {
    const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
    if (rel === 'src/storage/diagnostics.mjs') continue;
    const text = fs.readFileSync(file, 'utf8');
    let match;
    while ((match = silentCatchRe.exec(text)) !== null) {
      const body = match[1]
        .replace(/\/\/[^\n]*/g, '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/void\s+[a-zA-Z0-9_$]+;?/g, '')
        .trim();
      if (!body || bareDefaultBodyRe.test(body)) {
        const lineNo = text.slice(0, match.index).split(/\r?\n/).length;
        violations.push(`${rel}:${lineNo}`);
      }
    }
  }

  assert.deepEqual(violations, []);
});
