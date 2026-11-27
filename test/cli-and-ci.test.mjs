import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initBurnoff, uninstallBurnoff } from '../src/cli/init.mjs';
import { runDoctor, formatDoctorReport } from '../src/cli/doctor.mjs';
import { hasNativeNodeSqlite } from '../src/config/paths.mjs';
import { buildPrCostAttribution, formatPrAttributionMarkdown } from '../src/ci/pr-cost.mjs';
import { evaluateCiBudgetGate } from '../src/ci/ci-gate.mjs';
import { buildTeamDigest, formatTeamDigest } from '../src/ci/team-digest.mjs';
import { openBurnoffDb } from '../src/storage/sqlite-client.mjs';
import { recordSavingsReceipt } from '../src/storage/ledger.mjs';
import { runCli } from '../bin/burnoff.mjs';

function makeCaptureStream() {
  let buf = '';
  return {
    stream: {
      write(chunk) {
        buf += String(chunk);
        return true;
      }
    },
    read: () => buf
  };
}

test('burnoff init and uninstall keep git status spotless and leave settings.json untouched', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-init-'));
  try {
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpDir, 'README.md'), '# Sample\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync(
      'git',
      ['-c', 'user.name=Burnoff Test', '-c', 'user.email=test@burnoff.local', 'commit', '-m', 'init'],
      { cwd: tmpDir, stdio: 'ignore' }
    );

    const initRes = initBurnoff({ cwd: tmpDir });
    assert.equal(initRes.ok, true);
    assert.equal(fs.existsSync(path.join(tmpDir, '.claude', 'settings.local.json')), true);
    assert.equal(fs.existsSync(path.join(tmpDir, '.claude', 'settings.json')), false);

    const localSettings = JSON.parse(
      fs.readFileSync(path.join(tmpDir, '.claude', 'settings.local.json'), 'utf8')
    );
    assert.equal(Array.isArray(localSettings.hooks?.PreToolUse), true);
    assert.equal(Array.isArray(localSettings.hooks?.PostToolUse), true);

    const excludeText = fs.readFileSync(path.join(tmpDir, '.git', 'info', 'exclude'), 'utf8');
    assert.match(excludeText, /# burnoff-managed:start/);
    assert.match(excludeText, /\.claude\/settings\.local\.json/);

    const statusAfterInit = execFileSync('git', ['status', '--porcelain'], {
      cwd: tmpDir,
      encoding: 'utf8'
    }).trim();
    assert.equal(statusAfterInit, '');

    const uninstallRes = uninstallBurnoff({ cwd: tmpDir });
    assert.equal(uninstallRes.ok, true);
    assert.equal(uninstallRes.removedSettings, true);
    assert.equal(fs.existsSync(path.join(tmpDir, '.claude', 'settings.local.json')), false);

    const excludeAfter = fs.readFileSync(path.join(tmpDir, '.git', 'info', 'exclude'), 'utf8');
    assert.equal(/# burnoff-managed:start/.test(excludeAfter), false);

    const statusAfterUninstall = execFileSync('git', ['status', '--porcelain'], {
      cwd: tmpDir,
      encoding: 'utf8'
    }).trim();
    assert.equal(statusAfterUninstall, '');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('doctor --gc prunes expired FTS5 rows, reaps stale cache files, and rotates prior-month ledger', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-doctor-gc-'));
  const prevBurnoffHome = process.env.BURNOFF_HOME;
  delete process.env.BURNOFF_HOME;
  try {
    const homeDir = path.join(tmpDir, 'home');
    const wsDir = path.join(tmpDir, 'ws');
    const homeCacheDir = path.join(homeDir, '.burnoff', 'cache');
    fs.mkdirSync(homeCacheDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });

    const staleCacheFile = path.join(homeCacheDir, 'stale.idx.json');
    fs.writeFileSync(staleCacheFile, '{"stale":true}', 'utf8');
    const oldDate = new Date(Date.now() - 25 * 86_400_000);
    fs.utimesSync(staleCacheFile, oldDate, oldDate);

    const nowMs = Date.parse('2026-11-26T18:00:00Z');
    const oldIso = new Date(nowMs - 45 * 86_400_000).toISOString();
    const ftsDbPath = path.join(homeCacheDir, 'tool_logs_fts5.db');
    const db = openBurnoffDb(ftsDbPath, { readOnly: false });
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS tool_logs USING fts5(
          session_id, turn_id, command, exit_code, raw_output, created_at
        );
      `);
      db.prepare(
        'INSERT INTO tool_logs (session_id, turn_id, command, exit_code, raw_output, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run('s1', 'turn-old', 'pytest', '0', 'stale output', oldIso);
    } finally {
      db.close();
    }

    const ledgerPath = path.join(homeDir, '.burnoff', 'ledger', 'burnoff_ledger.jsonl');
    recordSavingsReceipt(
      {
        timestamp: Date.parse('2026-10-12T12:00:00Z'),
        sessionId: 's-oct',
        turnId: 't-oct',
        category: 'BOUNDED_READ_ENFORCED',
        savedTokens: 1000,
        savedUSD: 0.003
      },
      { ledgerPath }
    );

    const unwiredReport = await runDoctor({
      cwd: wsDir,
      homeDir,
      nowMs,
      gc: false,
      skipDaemonCheck: true
    });
    assert.equal(unwiredReport.status, 'WARN');

    initBurnoff({ cwd: wsDir });

    const report = await runDoctor({
      cwd: wsDir,
      homeDir,
      nowMs,
      gc: true,
      skipDaemonCheck: true
    });

    assert.equal(report.ok, true);
    assert.equal(report.gc.performed, true);
    assert.equal(report.gc.reapedCacheFiles >= 1, true);
    assert.equal(fs.existsSync(staleCacheFile), false);
    assert.equal(report.gc.fts5Pruned.deletedRows, 1);
    assert.equal(report.gc.ledgerRotation.rotatedCount, 1);

    const formatted = formatDoctorReport(report);
    const expectedDoctorStatus = hasNativeNodeSqlite(process.versions.node) ? 'OK' : 'WARN';
    assert.match(formatted, new RegExp(`Burnoff Doctor: ${expectedDoctorStatus}`));
    assert.match(formatted, /pruned=1 FTS5 rows/);
  } finally {
    if (prevBurnoffHome !== undefined) process.env.BURNOFF_HOME = prevBurnoffHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pr-cost scrubs local paths, reconciles --provider-usage, and ci-gate enforces .burnoff.yaml', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ci-gate-'));
  try {
    const usageFile = path.join(tmpDir, 'provider-usage.json');
    fs.writeFileSync(usageFile, JSON.stringify({ totalCostUsd: 2.5 }), 'utf8');

    const policyYaml = [
      'ciBudgetGate:',
      '  maxPrCostUsd: 1.0',
      '  minCacheHitPct: 70',
      '  maxRing0Violations: 0',
      '  mode: advisory'
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), policyYaml, 'utf8');

    const report = buildPrCostAttribution({
      cwd: tmpDir,
      base: 'main',
      head: 'HEAD',
      readSessions: false,
      readLedger: false,
      providerUsagePath: usageFile,
      commits: [
        {
          sha: '1234567890abcdef',
          shortSha: '1234567',
          timestampIso: '2026-11-26T12:00:00Z',
          timestampMs: Date.parse('2026-11-26T12:00:00Z'),
          author: 'Dev',
          subject: 'feat: core engine',
          files: [
            { filePath: '.claude/settings.local.json', additions: 20, deletions: 0 },
            { filePath: 'C:/Users/alice/repo/src/app.mjs', additions: 50, deletions: 10 }
          ]
        }
      ],
      steps: [
        {
          timestampMs: Date.parse('2026-11-26T11:55:00Z'),
          inputTokens: 200_000,
          cacheReadTokens: 10_000,
          outputTokens: 50_000,
          filePath: 'src/app.mjs'
        }
      ]
    });

    assert.equal(report.ok, true);
    assert.equal(report.format, 'burnoff-pr-attribution/v1');
    assert.equal(report.summary.reconciledCostUsd, 2.5);
    assert.equal(typeof report.summary.attributionVariancePct, 'number');
    assert.equal(
      report.topCostFiles.some((f) => f.filePath.includes('settings.local.json')),
      false
    );

    const md = formatPrAttributionMarkdown(report);
    assert.equal(/settings\.local\.json/.test(md), false);
    assert.equal(/Users\/alice/i.test(md), false);
    assert.match(md, /Provider Reconciled Cost/);

    const advisoryGate = evaluateCiBudgetGate({ cwd: tmpDir, attribution: report });
    assert.equal(advisoryGate.verdict, 'WARN');
    assert.equal(advisoryGate.exitCode, 0);

    const strictGate = evaluateCiBudgetGate({ cwd: tmpDir, attribution: report, strict: true });
    assert.equal(strictGate.verdict, 'FAIL');
    assert.equal(strictGate.exitCode, 1);
    assert.ok(strictGate.annotations.some((a) => a.startsWith('::error ')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('team-digest formats strictly 5 lines and burnoff search CLI awaits FTS5 results', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-digest-search-'));
  try {
    const digest = buildTeamDigest({
      cwd: tmpDir,
      sessions: [
        {
          sessionId: 'sess-1',
          sessionTitle: 'Refactor hooks',
          estimatedCostUsd: 4.2,
          totalTokens: 120_000,
          inputTokens: 20_000,
          cacheWriteTokens: 10_000,
          cacheReadTokens: 90_000
        }
      ],
      ledgerSummary: {
        burnoffAvoidedWriteUSD: 1.25,
        burnoffAvoidedWriteTokens: 42_000,
        buckets: { avoidedWrites: { count: 7 } }
      }
    });
    const text = formatTeamDigest(digest);
    const nonEmptyLines = text.trim().split(/\r?\n/);
    assert.equal(nonEmptyLines.length, 5);
    assert.match(nonEmptyLines[0], /^1\. Burnoff 7d Spend:/);
    assert.match(nonEmptyLines[4], /^5\. Policy Gate Status:/);

    const dbPath = path.join(tmpDir, 'search.db');
    const db = openBurnoffDb(dbPath, { readOnly: false });
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS tool_logs USING fts5(
          session_id, turn_id, command, exit_code, raw_output, created_at
        );
      `);
      db.prepare(
        'INSERT INTO tool_logs (session_id, turn_id, command, exit_code, raw_output, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run('s1', 'turn-cli-99', 'npm test', '1', 'line ok\nError: needle_found_here\nline tail', new Date().toISOString());
    } finally {
      db.close();
    }

    const out = makeCaptureStream();
    const err = makeCaptureStream();
    const code = await runCli(['search', 'turn-cli-99', 'needle_found_here', '--db', dbPath], {
      stdout: out.stream,
      stderr: err.stream
    });
    assert.equal(code, 0);
    assert.match(out.read(), /\[turn-cli-99:L2\] Error: needle_found_here/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
