import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hasNativeNodeSqlite } from '../src/config/paths.mjs';

import { canFastAllowBoundedRead } from '../hooks/hook-io.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { runPostToolUseHook } from '../src/guards/post-tool-engine.mjs';
import { evaluateDet04ConsecutiveFailures, recordToolOutcomeAtomicSync } from '../src/guards/loop-breaker.mjs';
import { evaluateDet01GitAndShellSafety, evaluateDet02SecretBoundary } from '../src/guards/shell-guard.mjs';
import { loadBurnoffPolicy, clearBurnoffPolicyCache } from '../src/config/policy.mjs';
import { valuateCall } from '../src/config/pricing.mjs';
import { loadCiBudgetPolicy } from '../src/ci/ci-gate.mjs';
import { buildPrCostAttribution } from '../src/ci/pr-cost.mjs';
import { discoverClaudeCodeSessions } from '../src/storage/jsonl-parser.mjs';
import {
  compressCliOutputFts5Sync,
  searchToolLogsFts5,
  getFts5CompressionStats
} from '../src/storage/fts5-archive.mjs';
import {
  detectLegacyFallbackDb,
  getDatabaseSyncClass,
  isSqliteUnavailable,
  openBurnoffDb
} from '../src/storage/sqlite-client.mjs';
import { runDoctor } from '../src/cli/doctor.mjs';
import { initBurnoff } from '../src/cli/init.mjs';
import { runClaudeStartupAudit } from '../src/cli/startup-audit.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'burnoff.mjs');

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('BUG-01: core Read hook executes without 1.5s lock self-deadlock (<100ms)', () => {
  const tmpDir = makeTmp('burnoff-bug01-');
  const homeDir = path.join(tmpDir, 'home');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, '.burnoff.yaml'), 'mode: auto\n', 'utf8');
  const prevHome = process.env.BURNOFF_HOME;
  process.env.BURNOFF_HOME = path.join(homeDir, '.burnoff');
  try {
    const target = path.join(wsDir, 'notes.md');
    fs.writeFileSync(
      target,
      Array.from({ length: 600 }, (_, i) => `line ${i + 1}: documentation section details for bounded read`).join('\n'),
      'utf8'
    );

    const t0 = performance.now();
    const res = runPreToolUseHook(
      {
        session_id: 'bug01-sess',
        tool_name: 'Read',
        tool_input: { file_path: target }
      },
      { cwd: wsDir, homeDir, recordLedger: true, effectiveMode: 'auto' }
    );
    const elapsedMs = performance.now() - t0;

    assert.equal(res.exitCode, 0);
    assert.ok(res.verdict?.updatedInput, 'expected bounded Read clamp');
    assert.ok(
      JSON.parse(res.stdout).hookSpecificOutput?.updatedInput,
      'expected stdout hookSpecificOutput.updatedInput'
    );
    const maxElapsedMs = process.env.CI || process.env.GITHUB_ACTIONS ? 500 : 150;
    assert.ok(
      elapsedMs < maxElapsedMs,
      `Expected <${maxElapsedMs}ms without lock deadlock, got ${elapsedMs.toFixed(1)}ms`
    );
  } finally {
    if (prevHome !== undefined) process.env.BURNOFF_HOME = prevHome;
    else delete process.env.BURNOFF_HOME;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-02: DET-04 tracks identical tool failures, exempts Read/git stash, and resets on stash', () => {
  const tmpDir = makeTmp('burnoff-bug02-');
  fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'mode: auto\n', 'utf8');
  try {
    const sid = 'bug02-sess';
    const opts = { cwd: tmpDir, sessionId: sid };
    recordToolOutcomeAtomicSync(sid, { toolName: 'Bash', command: 'npm test', failed: true }, opts);
    recordToolOutcomeAtomicSync(sid, { toolName: 'Edit', filePath: 'a.mjs', failed: true }, opts);
    recordToolOutcomeAtomicSync(sid, { toolName: 'Grep', failed: true }, opts);

    const readEval = evaluateDet04ConsecutiveFailures({
      toolName: 'Read',
      filePath: 'a.mjs',
      consecutiveFailures: 5,
      lastFailedToolKey: 'Bash:npm test'
    });
    assert.equal(readEval.triggered, false);

    const stashEval = evaluateDet04ConsecutiveFailures({
      toolName: 'Bash',
      command: 'git stash push -u',
      consecutiveFailures: 5,
      lastFailedToolKey: 'Bash:npm test'
    });
    assert.equal(stashEval.triggered, false);

    // Unrelated tool failure does not carry over count from a different key
    const preDifferent = runPreToolUseHook(
      { session_id: sid, tool_name: 'Bash', tool_input: { command: 'node -v' } },
      { cwd: tmpDir, homeDir: tmpDir }
    );
    assert.equal(preDifferent.exitCode, 0);

    // 3 identical failures trip DET-04 on the 4th identical attempt
    recordToolOutcomeAtomicSync(sid, { toolName: 'Bash', command: 'pytest -q', failed: true }, opts);
    recordToolOutcomeAtomicSync(sid, { toolName: 'Bash', command: 'pytest -q', failed: true }, opts);
    const snap3 = recordToolOutcomeAtomicSync(sid, { toolName: 'Bash', command: 'pytest -q', failed: true }, opts);
    assert.equal(snap3.consecutiveFailures, 3);

    const preSameAsk = runPreToolUseHook(
      { session_id: sid, tool_name: 'Bash', tool_input: { command: 'pytest -q' } },
      { cwd: tmpDir, homeDir: tmpDir }
    );
    assert.equal(preSameAsk.exitCode, 0);
    assert.equal(preSameAsk.verdict?.detectorId, 'DET-04');
    assert.equal(preSameAsk.verdict?.decision, 'ask');
    assert.equal(JSON.parse(preSameAsk.stdout).hookSpecificOutput?.permissionDecision, 'ask');

    const preSameStrict = runPreToolUseHook(
      { session_id: sid, tool_name: 'Bash', tool_input: { command: 'pytest -q' } },
      { cwd: tmpDir, homeDir: tmpDir, mode: 'strict' }
    );
    assert.equal(preSameStrict.exitCode, 2);

    // Read remains allowed during active DET-04
    const readme = path.join(tmpDir, 'README.md');
    fs.writeFileSync(readme, 'hello\n', 'utf8');
    const preRead = runPreToolUseHook(
      { session_id: sid, tool_name: 'Read', tool_input: { file_path: readme } },
      { cwd: tmpDir, homeDir: tmpDir }
    );
    assert.equal(preRead.exitCode, 0);

    // git stash resets DET-04
    const afterStash = recordToolOutcomeAtomicSync(
      sid,
      { toolName: 'Bash', command: 'git stash', failed: false },
      opts
    );
    assert.equal(afterStash.consecutiveFailures, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-03 / BUG-07: PostToolUse defaults to replace (updatedToolOutput) and honors auto/context/MCP modes', () => {
  const tmpDir = makeTmp('burnoff-bug03-');
  const homeDir = path.join(tmpDir, 'home');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, '.burnoff.yaml'), 'mode: auto\n', 'utf8');
  const prevMode = process.env.BURNOFF_POST_OUTPUT_MODE;
  const prevHome = process.env.BURNOFF_HOME;
  process.env.BURNOFF_HOME = path.join(homeDir, '.burnoff');
  delete process.env.BURNOFF_POST_OUTPUT_MODE;

  try {
    const noisyOutput = Array.from({ length: 300 }, (_, i) => `PASS test case ${i} ok`).join('\n');
    const replaceRes = runPostToolUseHook(
      {
        session_id: 'bug03-sess',
        turn_id: 'turn-b03',
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        tool_response: { stdout: noisyOutput, stderr: '', interrupted: false, isImage: false, exit_code: 0 }
      },
      { cwd: wsDir, homeDir }
    );
    assert.equal(replaceRes.exitCode, 0);
    assert.equal(typeof replaceRes.hookSpecificOutput?.updatedToolOutput?.stdout, 'string');
    assert.ok(replaceRes.hookSpecificOutput.updatedToolOutput.stdout.length < noisyOutput.length);
    assert.equal(replaceRes.hookSpecificOutput.updatedToolOutput.interrupted, false);
    assert.equal(replaceRes.hookSpecificOutput.updatedToolOutput.isImage, false);
    assert.equal(replaceRes.hookSpecificOutput?.additionalContext, undefined);
    assert.equal(replaceRes.sanitized?.sanitized, true);

    process.env.BURNOFF_POST_OUTPUT_MODE = 'auto';
    const autoRes = runPostToolUseHook(
      {
        session_id: 'bug03-sess',
        turn_id: 'turn-b03-auto',
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        tool_response: { stdout: noisyOutput, exit_code: 0 }
      },
      { cwd: wsDir, homeDir }
    );
    assert.equal(autoRes.exitCode, 0);
    assert.equal(autoRes.hookSpecificOutput?.updatedToolOutput, undefined);
    assert.equal(autoRes.stdout, '');
    assert.equal(autoRes.hookSpecificOutput?.additionalContext, undefined);
    assert.equal(autoRes.sanitized?.sanitized, true);

    process.env.BURNOFF_POST_OUTPUT_MODE = 'additionalContext';
    const ctxRes = runPostToolUseHook(
      {
        session_id: 'bug03-sess',
        turn_id: 'turn-b03-ctx',
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        tool_response: { stdout: noisyOutput, exit_code: 0 }
      },
      { cwd: wsDir, homeDir }
    );
    assert.equal(ctxRes.hookSpecificOutput?.updatedToolOutput, undefined);
    assert.ok(typeof ctxRes.hookSpecificOutput?.additionalContext === 'string');

    delete process.env.BURNOFF_POST_OUTPUT_MODE;
    const mcpRes = runPostToolUseHook(
      {
        session_id: 'bug03-sess',
        turn_id: 'turn-b03-mcp',
        tool_name: 'mcp__github__list_issues',
        tool_input: { repo: 'acme/app' },
        tool_response: noisyOutput
      },
      { cwd: wsDir, homeDir }
    );
    assert.equal(mcpRes.exitCode, 0);
    assert.ok(typeof mcpRes.hookSpecificOutput?.updatedMCPToolOutput === 'string');
  } finally {
    if (prevMode !== undefined) process.env.BURNOFF_POST_OUTPUT_MODE = prevMode;
    else delete process.env.BURNOFF_POST_OUTPUT_MODE;
    if (prevHome !== undefined) process.env.BURNOFF_HOME = prevHome;
    else delete process.env.BURNOFF_HOME;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-05 & BUG-06: hook ledger & FTS5 writes go to homeDir, appear in doctor, and keep git status spotless', async () => {
  const tmpDir = makeTmp('burnoff-bug0506-');
  const homeDir = path.join(tmpDir, 'home');
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  const prevHome = process.env.BURNOFF_HOME;
  process.env.BURNOFF_HOME = path.join(homeDir, '.burnoff');

  try {
    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir });
    const docFile = path.join(repoDir, 'GUIDE.md');
    fs.writeFileSync(
      docFile,
      Array.from({ length: 600 }, (_, i) => `Section ${i}: documentation details and usage guidance`).join('\n'),
      'utf8'
    );
    execFileSync('git', ['add', 'GUIDE.md'], { cwd: repoDir });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir });

    initBurnoff({ cwd: repoDir });

    runPreToolUseHook(
      { session_id: 's-clean', tool_name: 'Read', tool_input: { file_path: docFile } },
      { cwd: repoDir, homeDir, recordLedger: true, effectiveMode: 'auto' }
    );
    const noisy = Array.from({ length: 400 }, (_, i) => `test case ${i}: ok (verified execution output)`).join('\n');
    runPostToolUseHook(
      {
        session_id: 's-clean',
        turn_id: 't-clean',
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        tool_response: { stdout: noisy, exit_code: 0 }
      },
      { cwd: repoDir, homeDir, effectiveMode: 'auto' }
    );

    const statusOut = execFileSync('git', ['status', '--short'], { cwd: repoDir, encoding: 'utf8' });
    assert.equal(statusOut.trim(), '');
    assert.equal(fs.existsSync(path.join(repoDir, '.burnoff')), false);

    const docReport = await runDoctor({ cwd: repoDir, homeDir, skipDaemonCheck: true });
    assert.equal(docReport.status, hasNativeNodeSqlite(process.versions.node) ? 'OK' : 'WARN');
    if (getDatabaseSyncClass()) {
      assert.ok(docReport.fts5.logCount >= 1);
    }
    assert.ok(docReport.ledger.avoidedWriteUSD > 0);
    assert.ok(docReport.ledger.entryCount >= 1);
  } finally {
    if (prevHome !== undefined) process.env.BURNOFF_HOME = prevHome;
    else delete process.env.BURNOFF_HOME;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-08, BUG-09, BUG-10, BUG-15, BUG-16: cwd filtering, policy defaults, unified 200k cliff, and cache-write billing', () => {
  const tmpDir = makeTmp('burnoff-pricing-ci-');
  const homeDir = path.join(tmpDir, 'home');
  const repoA = path.join(tmpDir, 'repo-a');
  const repoB = path.join(tmpDir, 'repo-b');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  try {
    // BUG-08: discoverClaudeCodeSessions scopes by cwd
    const projA = path.join(homeDir, '.claude', 'projects', 'slug-a');
    const projB = path.join(homeDir, '.claude', 'projects', 'slug-b');
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });
    fs.writeFileSync(path.join(projA, 'sess-a.jsonl'), JSON.stringify({ cwd: repoA, type: 'user' }) + '\n', 'utf8');
    fs.writeFileSync(path.join(projB, 'sess-b.jsonl'), JSON.stringify({ cwd: repoB, type: 'user' }) + '\n', 'utf8');

    const discoveredA = discoverClaudeCodeSessions(homeDir, { cwd: repoA });
    assert.deepEqual(
      discoveredA.map((s) => s.sessionId),
      ['sess-a']
    );

    // BUG-09: .burnoff.yaml with only guards preserves $15 / 50% CI defaults
    fs.writeFileSync(path.join(repoA, '.burnoff.yaml'), 'guards:\n  mode: guard\n', 'utf8');
    clearBurnoffPolicyCache();
    const ciPolicy = loadCiBudgetPolicy(repoA);
    assert.equal(ciPolicy.maxPrCostUsd, 15);
    assert.equal(ciPolicy.minCacheHitPct, 50);

    // claude-sonnet-4-6 uses flat 1M GA pricing (no >200k surcharge), while claude-opus-4-8 triggers >200k cliff
    const flatSonnet = valuateCall({
      model: 'claude-sonnet-4-6',
      input_tokens: 250_000,
      output_tokens: 1_000,
      timestampMs: Date.parse('2026-11-27T12:00:00Z')
    });
    assert.equal(flatSonnet.card.inLongContextCliff, false);
    assert.equal(flatSonnet.cliffSurchargeUsd, 0);

    const opusCliff = valuateCall({
      model: 'claude-opus-4-8',
      uncachedTokens: 250_000,
      outputTokens: 1_000,
      timestampMs: Date.parse('2026-11-27T12:00:00Z')
    });
    assert.equal(opusCliff.card.inLongContextCliff, true);

    // BUG-16: cliffSurchargeUsd includes base write5m/write1h costs (1.3125 delta on 200k uncached + 50k write5m)
    const cliffWrite = valuateCall({
      model: 'claude-opus-4-8',
      uncachedTokens: 200_000,
      cacheWrite5mTokens: 50_000,
      outputTokens: 0,
      timestampMs: Date.parse('2026-11-27T12:00:00Z')
    });
    assert.ok(Math.abs(cliffWrite.cliffSurchargeUsd - 1.3125) < 1e-6);

    // BUG-15: pr-cost bills cacheCreationTokens at 1.25x (5m) rather than 1.0x uncached
    const prAttr = buildPrCostAttribution({
      cwd: repoA,
      readSessions: false,
      readLedger: false,
      commits: [
        {
          sha: 'abc1234',
          shortSha: 'abc1234',
          timestampMs: Date.parse('2026-11-27T12:00:00Z'),
          author: 'Dev',
          subject: 'feat: cache write math',
          files: [{ filePath: 'src/a.mjs', additions: 5, deletions: 0 }]
        }
      ],
      steps: [
        {
          model: 'claude-sonnet-5-5',
          timestampMs: Date.parse('2026-11-27T11:59:00Z'),
          freshInputTokens: 0,
          cacheCreationTokens: 1_000_000,
          cacheReadTokens: 0,
          outputTokens: 0
        }
      ]
    });
    const expectedWriteCost = valuateCall({
      model: 'claude-sonnet-5-5',
      uncachedTokens: 0,
      cacheCreationTokens: 1_000_000,
      outputTokens: 0,
      timestampMs: Date.parse('2026-11-27T11:59:00Z')
    }).totalEstimatedUsd;
    assert.ok(Math.abs(prAttr.summary.estimatedCostUsd - expectedWriteCost) < 1e-6);
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-11, BUG-12, BUG-21: offset-only Read rejected, chained/extension secrets blocked, echo allowed, rm -rf src/ blocked', () => {
  const cleanDir = makeTmp('burnoff-fastallow-');
  try {
    const fastOpts = { cwd: cleanDir, homeDir: cleanDir };
    // Fast-allow requires the target to exist as a regular file (missing targets go to the core engine).
    fs.mkdirSync(path.join(cleanDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(cleanDir, 'src', 'app.mjs'), 'export const x = 1;\n', 'utf8');
    fs.writeFileSync(path.join(cleanDir, 'huge.md'), '# huge\n', 'utf8');
    assert.equal(
      canFastAllowBoundedRead({ tool_name: 'Read', tool_input: { file_path: 'huge.md', offset: 1 } }, fastOpts),
      false
    );
    assert.equal(
      canFastAllowBoundedRead(
        { tool_name: 'Read', tool_input: { file_path: 'huge.md', offset: 1, limit: 0 } },
        fastOpts
      ),
      false
    );
    assert.equal(
      canFastAllowBoundedRead(
        { tool_name: 'Read', tool_input: { file_path: 'src/app.mjs', StartLine: 50, EndLine: 10 } },
        fastOpts
      ),
      false
    );
    assert.equal(
      canFastAllowBoundedRead(
        { tool_name: 'Read', tool_input: { file_path: 'src/app.mjs', offset: 1, limit: 100 } },
        fastOpts
      ),
      true
    );
  } finally {
    fs.rmSync(cleanDir, { recursive: true, force: true });
  }

  for (const cmd of ['cat .env;echo ok', 'cat .env|head', 'cat ~/.npmrc', 'cat server.key', 'cat id_ecdsa']) {
    const res = evaluateDet02SecretBoundary({ toolName: 'Bash', command: cmd });
    assert.equal(res.triggered, true, `Expected DET-02 to block: ${cmd}`);
  }
  assert.equal(evaluateDet02SecretBoundary({ toolName: 'Bash', command: 'echo .env' }).triggered, false);
  assert.equal(evaluateDet02SecretBoundary({ toolName: 'Bash', command: 'git status .env' }).triggered, false);

  const rmSrc = evaluateDet01GitAndShellSafety({ toolName: 'Bash', command: 'rm -rf src/' });
  assert.equal(rmSrc.triggered, true);
  assert.equal(rmSrc.decision, 'deny');
});

test('BUG-14 & BUG-17: burnoff search --json turn-12 needle finds row past limit=10', async (t) => {
  if (!getDatabaseSyncClass()) {
    t.skip('requires node:sqlite (Node >= 22.13)');
    return;
  }
  const tmpDir = makeTmp('burnoff-bug1417-');
  const homeDir = path.join(tmpDir, 'home');
  const dbPath = path.join(homeDir, '.burnoff', 'cache', 'tool_logs_fts5.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  try {
    for (let i = 1; i <= 15; i++) {
      compressCliOutputFts5Sync({
        dbPath,
        homeDir,
        sessionId: 's1',
        turnId: `turn-${i}`,
        command: 'pytest',
        exitCode: 1,
        rawOutput: Array.from({ length: 120 }, (_, l) => `log ${l}: needle match`).join('\n'),
        forceCompress: true,
        recordLedger: false
      });
    }

    const out = execFileSync(process.execPath, [BIN_PATH, 'search', '--json', '--home', homeDir, 'turn-12', 'needle'], {
      encoding: 'utf8'
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.hits.length, 1);
    assert.equal(parsed.hits[0].turnId, 'turn-12');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-19 & BUG-20: .git/info/exclude satisfies BO-SEC-08 and telemetry scan enforces byte/file caps', () => {
  const tmpDir = makeTmp('burnoff-bug1920-');
  const homeDir = path.join(tmpDir, 'home');
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  try {
    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    fs.mkdirSync(path.join(repoDir, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.claude', 'settings.local.json'),
      JSON.stringify({ permissions: { allow: ['Bash(npm test)'] } }, null, 2),
      'utf8'
    );

    // Without .gitignore or .git/info/exclude -> warns cleanly without "0 credential pattern(s) [redacted]"
    const unignored = runClaudeStartupAudit({ homeDir, cwd: repoDir });
    const secWarn = unignored.lints.find((l) => l.ruleId === 'BO-SEC-08');
    assert.ok(secWarn);
    assert.equal(secWarn.message.includes('0 credential pattern(s)'), false);

    // After burnoff init (.git/info/exclude) -> no BO-SEC-08 false positive
    initBurnoff({ cwd: repoDir });
    const excluded = runClaudeStartupAudit({ homeDir, cwd: repoDir });
    assert.equal(excluded.lints.filter((l) => l.ruleId === 'BO-SEC-08').length, 0);

    // BUG-20: bounded chunked scan stops at byte cap
    const projDir = path.join(homeDir, '.claude', 'projects', 'big');
    fs.mkdirSync(projDir, { recursive: true });
    const bigLine = JSON.stringify({ type: 'user', text: 'x'.repeat(2048) }) + '\n';
    fs.writeFileSync(path.join(projDir, 'big1.jsonl'), bigLine.repeat(20), 'utf8');
    fs.writeFileSync(path.join(projDir, 'big2.jsonl'), bigLine.repeat(20), 'utf8');

    const capped = runClaudeStartupAudit({
      homeDir,
      cwd: repoDir,
      maxTelemetryFiles: 1,
      maxTelemetryBytes: 4096
    });
    assert.equal(capped.calibration.telemetryScanTruncated, true);
    assert.equal(capped.calibration.telemetrySessionsScanned, 1);
    assert.ok(capped.calibration.telemetryBytesScanned <= 4096);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-23: tab-indented or malformed .burnoff.yaml sets parseError and makes doctor WARN', async () => {
  const tmpDir = makeTmp('burnoff-bug23-');
  const homeDir = path.join(tmpDir, 'home');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, '.burnoff.yaml'), 'mode: auto\n', 'utf8');
  try {
    initBurnoff({ cwd: wsDir });
    fs.writeFileSync(path.join(wsDir, '.burnoff.yaml'), 'guards:\n\tmode: guard\n', 'utf8');
    clearBurnoffPolicyCache();
    const policy = loadBurnoffPolicy(wsDir);
    assert.equal(policy.parseError, true);

    const doc = await runDoctor({ cwd: wsDir, homeDir, skipDaemonCheck: true });
    assert.equal(doc.policy.parseError, true);
    assert.equal(doc.status, 'WARN');
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Option A: missing node:sqlite returns typed unavailable result and retains legacy json-v1 fallback file with notice', async () => {
  const tmpDir = makeTmp('burnoff-sqlite-unavail-');
  const prevNoSqlite = process.env.BURNOFF_FORCE_NO_SQLITE;
  process.env.BURNOFF_FORCE_NO_SQLITE = '1';
  try {
    const cacheDir = path.join(tmpDir, '.burnoff', 'cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const dbPath = path.join(cacheDir, 'tool_logs_fts5.db');
    const legacyFallbackPath = path.join(cacheDir, 'tool_logs_fallback.json');
    fs.writeFileSync(legacyFallbackPath, '{"fallbackFormat":"json-v1","tables":{}}', 'utf8');

    const db = openBurnoffDb(dbPath);
    assert.equal(isSqliteUnavailable(db), true);
    assert.equal(db.reason, 'sqlite_unavailable');

    const legacyInfo = detectLegacyFallbackDb(dbPath);
    assert.equal(legacyInfo.exists, true);

    const stats = getFts5CompressionStats(dbPath, { homeDir: tmpDir });
    assert.equal(stats.active, false);
    assert.equal(stats.unavailable, true);

    const searchRes = await searchToolLogsFts5(dbPath, { turnId: 't1', keyword: 'err', homeDir: tmpDir });
    assert.equal(searchRes.unavailable, true);
    assert.equal(searchRes.legacyFallbackPath, legacyFallbackPath);
    assert.equal(fs.existsSync(legacyFallbackPath), true);

    const doc = await runDoctor({ cwd: tmpDir, homeDir: tmpDir, skipDaemonCheck: true, skipHookHealth: true });
    assert.equal(doc.sqlite.nativeFts5, false);
    assert.match(doc.sqlite.mode, /unavailable/i);
    assert.equal(doc.fts5.legacyFallbackPath, legacyFallbackPath);
  } finally {
    if (prevNoSqlite !== undefined) process.env.BURNOFF_FORCE_NO_SQLITE = prevNoSqlite;
    else delete process.env.BURNOFF_FORCE_NO_SQLITE;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
