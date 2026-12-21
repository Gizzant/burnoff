import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initBurnoff, uninstallBurnoff } from '../src/cli/init.mjs';
import { runDoctor, formatDoctorReport } from '../src/cli/doctor.mjs';
import { getBurnoffHomeDir, hasNativeNodeSqlite } from '../src/config/paths.mjs';
import { buildPrCostAttribution, formatPrAttributionMarkdown } from '../src/ci/pr-cost.mjs';
import { evaluateCiBudgetGate } from '../src/ci/ci-gate.mjs';
import { buildTeamDigest, formatTeamDigest } from '../src/ci/team-digest.mjs';
import { getDatabaseSyncClass, openBurnoffDb } from '../src/storage/sqlite-client.mjs';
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

    const localSettings = JSON.parse(fs.readFileSync(path.join(tmpDir, '.claude', 'settings.local.json'), 'utf8'));
    assert.equal(initRes.statusLineWired, true);
    assert.equal(localSettings.statusLine?.type, 'command');
    assert.match(localSettings.statusLine?.command || '', /burnoff-statusline\.mjs/);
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

    // Date the stale file from the same fixed clock doctor --gc receives, so the test does not expire with the calendar.
    const nowMs = Date.parse('2026-11-26T18:00:00Z');
    const staleCacheFile = path.join(homeCacheDir, 'stale.idx.json');
    fs.writeFileSync(staleCacheFile, '{"stale":true}', 'utf8');
    const oldDate = new Date(nowMs - 25 * 86_400_000);
    fs.utimesSync(staleCacheFile, oldDate, oldDate);

    const oldIso = new Date(nowMs - 45 * 86_400_000).toISOString();
    const ftsDbPath = path.join(homeCacheDir, 'tool_logs_fts5.db');
    if (getDatabaseSyncClass()) {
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
    assert.equal(report.hooks.postToolFailureHook, true);
    assert.equal(report.gc.performed, true);
    assert.equal(report.gc.reapedCacheFiles >= 1, true);
    assert.equal(fs.existsSync(staleCacheFile), false);
    if (getDatabaseSyncClass()) {
      assert.equal(report.gc.fts5Pruned.deletedRows, 1);
    } else {
      assert.equal(report.gc.fts5Pruned.skipped, true);
    }
    assert.equal(report.gc.ledgerRotation.rotatedCount, 1);

    const formatted = formatDoctorReport(report);
    const expectedDoctorStatus = hasNativeNodeSqlite(process.versions.node) ? 'OK' : 'WARN';
    assert.match(formatted, new RegExp(`Burnoff Doctor: ${expectedDoctorStatus}`));
    assert.match(formatted, /PostToolUseFailure=ok/);
    if (getDatabaseSyncClass()) {
      assert.match(formatted, /pruned=1 FTS5 rows/);
    }

    // Removing PostToolUseFailure must downgrade doctor status to WARN (BUG-04)
    const settingsPath = path.join(wsDir, '.claude', 'settings.local.json');
    const settingsDoc = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    delete settingsDoc.hooks.PostToolUseFailure;
    fs.writeFileSync(settingsPath, JSON.stringify(settingsDoc, null, 2), 'utf8');
    const degradedReport = await runDoctor({
      cwd: wsDir,
      homeDir,
      nowMs,
      gc: false,
      skipDaemonCheck: true
    });
    assert.equal(degradedReport.hooks.postToolFailureHook, false);
    assert.equal(degradedReport.status, 'WARN');
    assert.match(formatDoctorReport(degradedReport), /PostToolUseFailure=missing/);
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
    assert.match(md, /Provider-Reported Cost/);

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

    if (getDatabaseSyncClass()) {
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
        ).run(
          's1',
          'turn-cli-99',
          'npm test',
          '1',
          'line ok\nError: needle_found_here\nline tail',
          new Date().toISOString()
        );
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
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-01: burnoff export --since produces clean attribution JSON for ci-gate and CI fails closed on missing transcripts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-export-ci-'));
  const homeDir = path.join(tmpDir, 'home');
  const repoDir = path.join(tmpDir, 'repo');
  const prevCi = process.env.CI;
  const prevGhActions = process.env.GITHUB_ACTIONS;
  try {
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'index.mjs'), 'export const v = 1;\n', 'utf8');
    execFileSync('git', ['add', 'index.mjs'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync(
      'git',
      ['-c', 'user.name=Burnoff Test', '-c', 'user.email=test@burnoff.local', 'commit', '-m', 'base'],
      { cwd: repoDir, stdio: 'ignore' }
    );
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    fs.writeFileSync(path.join(repoDir, 'index.mjs'), 'export const v = 2;\n', 'utf8');
    execFileSync('git', ['add', 'index.mjs'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync(
      'git',
      ['-c', 'user.name=Burnoff Test', '-c', 'user.email=test@burnoff.local', 'commit', '-m', 'feat: bump'],
      { cwd: repoDir, stdio: 'ignore' }
    );

    const exportOutPath = path.join(repoDir, '.burnoff-ci', 'usage.json');
    const out = makeCaptureStream();
    const err = makeCaptureStream();
    const exportCode = await runCli(
      ['export', '--since', baseSha, '--cwd', repoDir, '--home', homeDir, '--out', exportOutPath],
      { stdout: out.stream, stderr: err.stream }
    );
    assert.equal(exportCode, 0);
    assert.equal(fs.existsSync(exportOutPath), true);

    const exportedRaw = fs.readFileSync(exportOutPath, 'utf8');
    const exported = JSON.parse(exportedRaw);
    assert.equal(exported.ok, true);
    assert.equal(exported.format, 'burnoff-pr-attribution/v1');
    assert.equal(exported.commits.length, 1);
    const realHomeNorm = os.homedir().replace(/\\/g, '/').replace(/\/+$/, '');
    if (realHomeNorm) {
      assert.equal(exportedRaw.replace(/\\/g, '/').includes(realHomeNorm), false);
    }

    process.env.CI = 'true';
    delete process.env.GITHUB_ACTIONS;
    const advisoryOut = makeCaptureStream();
    const advisoryErr = makeCaptureStream();
    const advisoryCode = await runCli(
      ['ci-gate', '--cwd', repoDir, '--home', homeDir, '--input', exportOutPath, '--json'],
      { stdout: advisoryOut.stream, stderr: advisoryErr.stream }
    );
    assert.equal(advisoryCode, 0);
    const advisoryReport = JSON.parse(advisoryOut.read());
    assert.equal(advisoryReport.verdict, 'WARN');
    assert.ok(advisoryReport.notices.some((n) => n.code === 'MISSING_TRANSCRIPTS'));

    const gateOut = makeCaptureStream();
    const gateErr = makeCaptureStream();
    const gateCode = await runCli(
      ['ci-gate', '--cwd', repoDir, '--home', homeDir, '--input', exportOutPath, '--strict', '--json'],
      { stdout: gateOut.stream, stderr: gateErr.stream }
    );
    assert.equal(gateCode, 1);
    const gateReport = JSON.parse(gateOut.read());
    assert.equal(gateReport.verdict, 'FAIL');
    assert.ok(gateReport.violations.some((v) => v.ruleId === 'MISSING_TRANSCRIPTS'));
  } finally {
    if (prevCi !== undefined) process.env.CI = prevCi;
    else delete process.env.CI;
    if (prevGhActions !== undefined) process.env.GITHUB_ACTIONS = prevGhActions;
    else delete process.env.GITHUB_ACTIONS;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-19: explicit --home beats BURNOFF_HOME while omitted --home honors BURNOFF_HOME', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-bug19-'));
  const envBurnoffHome = path.join(tmpDir, 'env-burnoff-home');
  const explicitHome = path.join(tmpDir, 'explicit-home');
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(envBurnoffHome, { recursive: true });
  fs.mkdirSync(explicitHome, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  const prevBurnoffHome = process.env.BURNOFF_HOME;
  process.env.BURNOFF_HOME = envBurnoffHome;
  try {
    assert.equal(getBurnoffHomeDir(), path.resolve(envBurnoffHome));
    assert.equal(getBurnoffHomeDir(explicitHome), path.join(path.resolve(explicitHome), '.burnoff'));

    const outEnv = makeCaptureStream();
    const errEnv = makeCaptureStream();
    const codeEnv = await runCli(['doctor', '--json', '--skip-daemon', '--cwd', repoDir], {
      stdout: outEnv.stream,
      stderr: errEnv.stream
    });
    assert.equal(codeEnv, 0);
    const reportEnv = JSON.parse(outEnv.read());
    assert.equal(reportEnv.burnoffHome, path.resolve(envBurnoffHome));

    const outExplicit = makeCaptureStream();
    const errExplicit = makeCaptureStream();
    const codeExplicit = await runCli(['doctor', '--json', '--skip-daemon', '--cwd', repoDir, '--home', explicitHome], {
      stdout: outExplicit.stream,
      stderr: errExplicit.stream
    });
    assert.equal(codeExplicit, 0);
    const reportExplicit = JSON.parse(outExplicit.read());
    assert.equal(reportExplicit.burnoffHome, path.join(path.resolve(explicitHome), '.burnoff'));
  } finally {
    if (prevBurnoffHome !== undefined) process.env.BURNOFF_HOME = prevBurnoffHome;
    else delete process.env.BURNOFF_HOME;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 4: CLI allow-once and snooze subcommands manage grants cleanly', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-cli-snooze-'));
  try {
    const grantOut = makeCaptureStream();
    const grantCode = await runCli(['allow-once', 'DET-09', '--scope', 'deploy.yml', '--cwd', ws, '--json'], {
      stdout: grantOut.stream,
      stderr: makeCaptureStream().stream
    });
    assert.equal(grantCode, 0);
    const granted = JSON.parse(grantOut.read());
    assert.equal(granted.ok, true);
    assert.equal(granted.grant.detectorId, 'DET-09');
    assert.equal(granted.grant.remaining, 1);

    const listOut = makeCaptureStream();
    const listCode = await runCli(['allow-once', '--list', '--cwd', ws, '--json'], {
      stdout: listOut.stream,
      stderr: makeCaptureStream().stream
    });
    assert.equal(listCode, 0);
    assert.equal(JSON.parse(listOut.read()).count, 1);

    const badOut = makeCaptureStream();
    const badErr = makeCaptureStream();
    const badCode = await runCli(['allow-once', 'DET-05', '--cwd', ws], {
      stdout: badOut.stream,
      stderr: badErr.stream
    });
    assert.equal(badCode, 1);
    assert.match(badErr.read(), /Invalid detector ID/);

    const clearOut = makeCaptureStream();
    const clearCode = await runCli(['allow-once', '--clear', '--cwd', ws, '--json'], {
      stdout: clearOut.stream,
      stderr: makeCaptureStream().stream
    });
    assert.equal(clearCode, 0);
    assert.equal(JSON.parse(clearOut.read()).clearedCount, 1);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Rank 4: burnoff pause & bypass suppress soft ask/clamp gates while Ring-0 deny stays active', async () => {
  const { runPreToolUseHook } = await import('../src/guards/pre-tool-engine.mjs');
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-cli-pause-'));
  fs.writeFileSync(path.join(ws, '.burnoff.yaml'), 'mode: auto\n', 'utf8');
  try {
    const bigLog = path.join(ws, 'huge.log');
    fs.writeFileSync(bigLog, Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join('\n'), 'utf8');

    // Before pause: DET-07 oversized stdout cat asks, DET-06 read clamps
    const unpausedAsk = runPreToolUseHook(
      {
        session_id: 's-pause-1',
        cwd: ws,
        tool_name: 'Bash',
        tool_input: { command: `cat ${bigLog}` }
      },
      { cwd: ws, homeDir: ws }
    );
    assert.equal(unpausedAsk.verdict.decision, 'ask');

    const unpausedClamp = runPreToolUseHook(
      {
        session_id: 's-pause-1',
        cwd: ws,
        tool_name: 'Read',
        tool_input: { file_path: bigLog }
      },
      { cwd: ws, homeDir: ws, shieldForceActive: true }
    );
    assert.equal(unpausedClamp.verdict.detectorId, 'DET-06');

    // Pause for 15m
    const pauseOut = makeCaptureStream();
    assert.equal(
      await runCli(['pause', '15m', '--cwd', ws, '--home', ws, '--json'], {
        stdout: pauseOut.stream,
        stderr: makeCaptureStream().stream
      }),
      0
    );
    assert.equal(JSON.parse(pauseOut.read()).active, true);

    const statusOut = makeCaptureStream();
    assert.equal(
      await runCli(['pause', 'status', '--cwd', ws, '--home', ws, '--json'], {
        stdout: statusOut.stream,
        stderr: makeCaptureStream().stream
      }),
      0
    );
    assert.equal(JSON.parse(statusOut.read()).active, true);

    // While paused: soft ask gate & DET-06 clamp are skipped
    const pausedCat = runPreToolUseHook(
      {
        session_id: 's-pause-1',
        cwd: ws,
        tool_name: 'Bash',
        tool_input: { command: `cat ${bigLog}` }
      },
      { cwd: ws, homeDir: ws }
    );
    assert.equal(pausedCat.exitCode, 0);
    assert.equal(pausedCat.verdict.paused, true);

    const pausedRead = runPreToolUseHook(
      {
        session_id: 's-pause-1',
        cwd: ws,
        tool_name: 'Read',
        tool_input: { file_path: bigLog }
      },
      { cwd: ws, homeDir: ws, shieldForceActive: true }
    );
    assert.equal(pausedRead.exitCode, 0);
    assert.equal(pausedRead.verdict.triggered, false);

    // Ring-0 safety MUST remain enforced while paused (when safetyGuards: on)
    const pausedRing0Shell = runPreToolUseHook(
      {
        session_id: 's-pause-1',
        cwd: ws,
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf /' }
      },
      { cwd: ws, homeDir: ws, safetyGuards: 'on' }
    );
    assert.equal(pausedRing0Shell.exitCode, 2);
    assert.equal(pausedRing0Shell.verdict.detectorId, 'DET-01');

    const pausedRing0Env = runPreToolUseHook(
      {
        session_id: 's-pause-1',
        cwd: ws,
        tool_name: 'Read',
        tool_input: { file_path: path.join(ws, '.env') }
      },
      { cwd: ws, homeDir: ws, safetyGuards: 'on' }
    );
    assert.equal(pausedRing0Env.exitCode, 2);
    assert.equal(pausedRing0Env.verdict.detectorId, 'DET-02');

    // Clear pause
    const offOut = makeCaptureStream();
    assert.equal(
      await runCli(['pause', 'off', '--cwd', ws, '--home', ws, '--json'], {
        stdout: offOut.stream,
        stderr: makeCaptureStream().stream
      }),
      0
    );
    assert.equal(JSON.parse(offOut.read()).active, false);

    // burnoff bypass -- <cmd> executes directly and --grant creates 1-use DET-07 override
    const bypassOut = makeCaptureStream();
    const bypassErr = makeCaptureStream();
    assert.equal(
      await runCli(['bypass', '--cwd', ws, '--', process.execPath, '-e', 'process.stdout.write("bypass-ok")'], {
        stdout: bypassOut.stream,
        stderr: bypassErr.stream
      }),
      0
    );
    assert.equal(bypassOut.read(), 'bypass-ok');
    assert.match(bypassErr.read(), /\[Burnoff bypass\]/);

    const grantOut = makeCaptureStream();
    assert.equal(
      await runCli(['bypass', '--grant', 'huge.log', '--cwd', ws, '--home', ws, '--json'], {
        stdout: grantOut.stream,
        stderr: makeCaptureStream().stream
      }),
      0
    );
    assert.equal(JSON.parse(grantOut.read()).grant.detectorId, 'DET-07');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('burnoff init respects --no-statusline and preserves pre-existing custom statusLine', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-statusline-init-'));
  try {
    // --no-statusline skips writing statusLine
    const skipped = initBurnoff({ cwd: ws, homeDir: ws, client: 'claude', noStatusline: true });
    assert.equal(skipped.statusLineWired, false);
    const localAfterSkip = JSON.parse(fs.readFileSync(path.join(ws, '.claude', 'settings.local.json'), 'utf8'));
    assert.equal(localAfterSkip.statusLine, undefined);

    // Pre-existing custom statusLine is never overwritten on init or deleted on uninstall
    const customStatusLine = { type: 'command', command: 'node ./my-custom-statusline.mjs' };
    fs.writeFileSync(
      path.join(ws, '.claude', 'settings.local.json'),
      JSON.stringify({ statusLine: customStatusLine }, null, 2),
      'utf8'
    );
    const withCustom = initBurnoff({ cwd: ws, homeDir: ws, client: 'claude' });
    assert.equal(withCustom.statusLineWired, false);
    const afterCustomInit = JSON.parse(fs.readFileSync(path.join(ws, '.claude', 'settings.local.json'), 'utf8'));
    assert.deepEqual(afterCustomInit.statusLine, customStatusLine);

    const uninstalled = uninstallBurnoff({ cwd: ws, homeDir: ws, client: 'claude' });
    assert.equal(uninstalled.removedSettings, false);
    const afterCustomUninstall = JSON.parse(fs.readFileSync(path.join(ws, '.claude', 'settings.local.json'), 'utf8'));
    assert.deepEqual(afterCustomUninstall.statusLine, customStatusLine);
    assert.equal(afterCustomUninstall.hooks, undefined);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
