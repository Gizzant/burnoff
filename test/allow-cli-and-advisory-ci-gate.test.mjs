import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli } from '../bin/burnoff.mjs';
import { clearBurnoffPolicyCache, DEFAULT_POLICY } from '../src/config/policy.mjs';
import { DEFAULT_CI_BUDGET_POLICY, evaluateCiBudgetGate } from '../src/ci/ci-gate.mjs';
import {
  DEFAULT_PROSE_DOC_MAX_UNSLICED_BYTES,
  DEFAULT_PROSE_DOC_MAX_UNSLICED_LINES,
  evaluateShieldReadGuard,
  isProseDocPath
} from '../src/guards/read-clamp.mjs';
import { evaluateDet07CommandOutputGuard } from '../src/guards/rules/det-07-stdout-flood.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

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

test('Phase 4 Step 1: unified burnoff allow manages scoped, --ttl, direct exec, --grant, and legacy aliases without bypassing Ring-0', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-p4-allow-'));
  const homeDir = path.join(tmpDir, 'home');
  const ws = path.join(tmpDir, 'ws');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  try {
    // 1. Single-use scoped allow -> list -> clear
    const outGrant = makeCaptureStream();
    const errGrant = makeCaptureStream();
    assert.equal(
      await runCli(['allow', 'DET-09', '--scope', 'deploy.yml', '--cwd', ws, '--home', homeDir, '--json'], {
        stdout: outGrant.stream,
        stderr: errGrant.stream
      }),
      0,
      errGrant.read()
    );
    const grantPayload = JSON.parse(outGrant.read());
    assert.equal(grantPayload.ok, true);
    assert.equal(grantPayload.grant.detectorId, 'DET-09');
    assert.equal(grantPayload.grant.scope, 'deploy.yml');
    assert.equal(grantPayload.grant.remaining, 1);

    const outList = makeCaptureStream();
    assert.equal(
      await runCli(['allow', '--list', '--cwd', ws, '--home', homeDir, '--json'], {
        stdout: outList.stream,
        stderr: makeCaptureStream().stream
      }),
      0
    );
    assert.equal(JSON.parse(outList.read()).count, 1);

    const outClear = makeCaptureStream();
    assert.equal(
      await runCli(['allow', '--clear', '--cwd', ws, '--home', homeDir, '--json'], {
        stdout: outClear.stream,
        stderr: makeCaptureStream().stream
      }),
      0
    );
    assert.equal(JSON.parse(outClear.read()).clearedCount, 1);

    // 2. Timed grant via --ttl 15m -> remaining === null, 15m duration
    const outTtl = makeCaptureStream();
    const errTtl = makeCaptureStream();
    assert.equal(
      await runCli(['allow', 'DET-07', '--ttl', '15m', '--cwd', ws, '--home', homeDir, '--json'], {
        stdout: outTtl.stream,
        stderr: errTtl.stream
      }),
      0,
      errTtl.read()
    );
    const ttlPayload = JSON.parse(outTtl.read());
    assert.equal(ttlPayload.grant.remaining, null);
    assert.equal(ttlPayload.grant.expiresAtMs - ttlPayload.grant.createdAtMs, 15 * 60_000);

    // Invalid --ttl exits 1 cleanly
    const outBadTtl = makeCaptureStream();
    const errBadTtl = makeCaptureStream();
    assert.equal(
      await runCli(['allow', 'DET-07', '--ttl', 'bogus', '--cwd', ws, '--home', homeDir], {
        stdout: outBadTtl.stream,
        stderr: errBadTtl.stream
      }),
      1
    );
    assert.match(errBadTtl.read(), /Invalid --ttl duration/);

    // Ring-0 DET-01 / DET-02 deny blocks are never bypassed by allow
    const outWildcard = makeCaptureStream();
    assert.equal(
      await runCli(['allow', '*', '--ttl', '15m', '--cwd', ws, '--home', homeDir, '--json'], {
        stdout: outWildcard.stream,
        stderr: makeCaptureStream().stream
      }),
      0
    );
    const ring0Shell = runPreToolUseHook(
      {
        session_id: 'p4-ring0-check',
        cwd: ws,
        tool_name: 'Bash',
        tool_input: { command: 'git push --force origin main' }
      },
      { cwd: ws, homeDir, safetyGuards: 'on' }
    );
    assert.equal(ring0Shell.exitCode, 2);
    assert.equal(ring0Shell.verdict.detectorId, 'DET-01');

    const ring0Env = runPreToolUseHook(
      {
        session_id: 'p4-ring0-check',
        cwd: ws,
        tool_name: 'Read',
        tool_input: { file_path: path.join(ws, '.env') }
      },
      { cwd: ws, homeDir, safetyGuards: 'on' }
    );
    assert.equal(ring0Env.exitCode, 2);
    assert.equal(ring0Env.verdict.detectorId, 'DET-02');

    // Clear snoozes for clean grant check
    await runCli(['allow', '--clear', '--cwd', ws, '--home', homeDir, '--json'], {
      stdout: makeCaptureStream().stream,
      stderr: makeCaptureStream().stream
    });

    // 3. Direct execution via burnoff allow -- <cmd> and --grant <substr>
    const outDirect = makeCaptureStream();
    const errDirect = makeCaptureStream();
    assert.equal(
      await runCli(['allow', '--cwd', ws, '--', process.execPath, '-e', 'process.stdout.write("allow-exec-ok")'], {
        stdout: outDirect.stream,
        stderr: errDirect.stream
      }),
      0,
      errDirect.read()
    );
    assert.equal(outDirect.read(), 'allow-exec-ok');
    assert.match(errDirect.read(), /\[Burnoff allow\]/);

    const outDet07Grant = makeCaptureStream();
    assert.equal(
      await runCli(['allow', '--grant', 'huge.log', '--cwd', ws, '--home', homeDir, '--json'], {
        stdout: outDet07Grant.stream,
        stderr: makeCaptureStream().stream
      }),
      0
    );
    const det07Payload = JSON.parse(outDet07Grant.read());
    assert.equal(det07Payload.grant.detectorId, 'DET-07');
    assert.equal(det07Payload.grant.scope, 'huge.log');
    assert.equal(det07Payload.grant.remaining, 1);

    // 4. Legacy aliases (allow-once, snooze --ttl 15m, bypass) remain functional
    const outAliasOnce = makeCaptureStream();
    assert.equal(
      await runCli(['allow-once', 'DET-09', '--cwd', ws, '--home', homeDir, '--json'], {
        stdout: outAliasOnce.stream,
        stderr: makeCaptureStream().stream
      }),
      0
    );
    assert.equal(JSON.parse(outAliasOnce.read()).grant.remaining, 1);

    const outAliasSnooze = makeCaptureStream();
    assert.equal(
      await runCli(['snooze', 'DET-04', '--ttl', '15m', '--cwd', ws, '--home', homeDir, '--json'], {
        stdout: outAliasSnooze.stream,
        stderr: makeCaptureStream().stream
      }),
      0
    );
    assert.equal(JSON.parse(outAliasSnooze.read()).grant.remaining, null);

    const outAliasBypass = makeCaptureStream();
    const errAliasBypass = makeCaptureStream();
    assert.equal(
      await runCli(['bypass', '--cwd', ws, '--', process.execPath, '-e', 'process.stdout.write("bypass-alias-ok")'], {
        stdout: outAliasBypass.stream,
        stderr: errAliasBypass.stream
      }),
      0
    );
    assert.equal(outAliasBypass.read(), 'bypass-alias-ok');
    assert.match(errAliasBypass.read(), /\[Burnoff bypass\]/);

    // 5. burnoff --help surfaces consolidated pause & allow with legacy aliases noted
    const outHelp = makeCaptureStream();
    assert.equal(await runCli(['--help'], { stdout: outHelp.stream, stderr: makeCaptureStream().stream }), 0);
    const helpText = outHelp.read();
    assert.match(helpText, /^\s+pause\s+/m);
    assert.match(helpText, /^\s+allow\s+/m);
    assert.match(helpText, /aliases:\s*allow-once,\s*snooze,\s*bypass/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 4 Step 2: DET-06 & DET-07 allow <=48 KB / <=500-line .md/.txt off-cliff while still clamping oversized docs, near-cliff docs, and .log files', () => {
  assert.equal(DEFAULT_PROSE_DOC_MAX_UNSLICED_LINES, 500);
  assert.equal(DEFAULT_PROSE_DOC_MAX_UNSLICED_BYTES, 49_152);
  assert.equal(DEFAULT_POLICY.readClamp.markdownMaxLines, 500);
  assert.equal(DEFAULT_POLICY.readClamp.markdownMaxBytes, 49_152);
  assert.equal(isProseDocPath('docs/SPEC.md'), true);
  assert.equal(isProseDocPath('notes/plan.txt'), true);
  assert.equal(isProseDocPath('logs/build.log'), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-p4-doccap-'));
  try {
    // 1. 350-line (~28 KB) .md and .txt allowed off-cliff by both DET-06 and DET-07
    const mediumMd = path.join(tmpDir, 'spec.md');
    const mediumTxt = path.join(tmpDir, 'notes.txt');
    const medLines = Array.from(
      { length: 350 },
      (_, i) => `- Line ${i + 1}: specification details padding text here abcdefghijklmnop`
    );
    const medText = medLines.join('\n');
    const medBytes = Buffer.byteLength(medText, 'utf8');
    assert.ok(medBytes > 16_384 && medBytes < 49_152, `Expected 16KB < ${medBytes} < 48KB`);
    fs.writeFileSync(mediumMd, medText, 'utf8');
    fs.writeFileSync(mediumTxt, medText, 'utf8');

    const mdOffCliff = evaluateShieldReadGuard({
      filePath: mediumMd,
      cwd: tmpDir,
      sessionId: 'p4-doc-1',
      currentPromptTokens: 20_000,
      hasSliceBounds: false,
      recordLedger: false
    });
    assert.equal(mdOffCliff.action, 'allow');

    const txtOffCliff = evaluateShieldReadGuard({
      filePath: mediumTxt,
      cwd: tmpDir,
      sessionId: 'p4-doc-1',
      currentPromptTokens: 20_000,
      hasSliceBounds: false,
      recordLedger: false
    });
    assert.equal(txtOffCliff.action, 'allow');

    const det07Md = evaluateDet07CommandOutputGuard({
      toolName: 'Bash',
      command: `cat ${mediumMd}`,
      cwd: tmpDir
    });
    assert.equal(det07Md.triggered, false);

    // 2. Oversized .md (> 500 lines) clamps to <= 250 lines
    const bigMd = path.join(tmpDir, 'LARGE_SPEC.md');
    fs.writeFileSync(
      bigMd,
      Array.from({ length: 620 }, (_, i) => `- Section line ${i + 1}: long architecture specification details`).join(
        '\n'
      ),
      'utf8'
    );
    const bigMdClamp = evaluateShieldReadGuard({
      filePath: bigMd,
      cwd: tmpDir,
      sessionId: 'p4-doc-2',
      currentPromptTokens: 20_000,
      hasSliceBounds: false,
      recordLedger: false
    });
    assert.equal(bigMdClamp.action, 'clamp');
    assert.ok(bigMdClamp.clampLimit <= 250, `Expected clampLimit <= 250, got ${bigMdClamp.clampLimit}`);

    // 3. Short 200-line (~18 KB) .md still clamps near pricing cliff (>= 90% of 200k = 180k)
    const shortMd = path.join(tmpDir, 'CLIFF_SPEC.md');
    fs.writeFileSync(
      shortMd,
      Array.from(
        { length: 200 },
        (_, i) => `- Short cliff line ${i + 1}: padded specification bullet point value xyz123`
      ).join('\n'),
      'utf8'
    );
    const cliffClamp = evaluateShieldReadGuard({
      filePath: shortMd,
      cwd: tmpDir,
      sessionId: 'p4-doc-3',
      currentPromptTokens: 190_000,
      modelId: 'claude-opus-4-8',
      hasSliceBounds: false,
      recordLedger: false
    });
    assert.equal(cliffClamp.action, 'clamp');
    assert.equal(cliffClamp.nearCliff, true);

    // 4. .log file (> 250 lines / > 16 KB) still clamps tightly at 250 lines / 16 KB
    const buildLog = path.join(tmpDir, 'build.log');
    fs.writeFileSync(
      buildLog,
      Array.from({ length: 350 }, (_, i) => `2026-11-30 INFO log row ${i + 1}: compilation output line details`).join(
        '\n'
      ),
      'utf8'
    );
    const logClamp = evaluateShieldReadGuard({
      filePath: buildLog,
      cwd: tmpDir,
      sessionId: 'p4-doc-4',
      currentPromptTokens: 20_000,
      hasSliceBounds: false,
      recordLedger: false
    });
    assert.equal(logClamp.action, 'clamp');
    assert.ok(logClamp.clampLimit <= 250);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 4 Step 3: CI gate defaults to advisory (WARN/exit 0) while --strict and mode: enforce still FAIL/exit 1', () => {
  assert.equal(DEFAULT_CI_BUDGET_POLICY.mode, 'advisory');
  assert.equal(DEFAULT_POLICY.ciBudgetGate.mode, 'advisory');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-p4-ci-'));
  try {
    clearBurnoffPolicyCache();
    const emptyAttr = {
      ok: true,
      base: 'main',
      head: 'HEAD',
      summary: {
        sessionCount: 0,
        totalTokens: 0,
        totalInputTokens: 0,
        totalCacheReadTokens: 0,
        estimatedCostUsd: 0,
        cacheHitPct: 0,
        wasteRatioPct: 0,
        ring0Violations: 0
      },
      notices: []
    };

    // 1. Missing transcripts in CI without --strict -> WARN / exit 0 + ::warning
    const missingWarn = evaluateCiBudgetGate({ cwd: tmpDir, attribution: emptyAttr, isCi: true });
    assert.equal(missingWarn.verdict, 'WARN');
    assert.equal(missingWarn.exitCode, 0);
    assert.equal(missingWarn.violations.length, 0);
    assert.ok(missingWarn.notices.some((n) => n.code === 'MISSING_TRANSCRIPTS'));
    assert.ok(missingWarn.annotations.some((a) => a.startsWith('::warning ') && a.includes('MISSING_TRANSCRIPTS')));
    assert.equal(
      missingWarn.annotations.some((a) => a.startsWith('::error ')),
      false
    );

    // 2. Missing transcripts in CI with --strict -> FAIL / exit 1 + ::error
    const missingStrict = evaluateCiBudgetGate({
      cwd: tmpDir,
      attribution: emptyAttr,
      isCi: true,
      strict: true
    });
    assert.equal(missingStrict.verdict, 'FAIL');
    assert.equal(missingStrict.exitCode, 1);
    assert.ok(missingStrict.violations.some((v) => v.ruleId === 'MISSING_TRANSCRIPTS'));
    assert.ok(missingStrict.annotations.some((a) => a.startsWith('::error ') && a.includes('MISSING_TRANSCRIPTS')));

    // 3. Budget violation with default policy -> WARN / exit 0; with strict: true -> FAIL / exit 1
    const overBudgetAttr = {
      ok: true,
      base: 'main',
      head: 'HEAD',
      summary: {
        sessionCount: 1,
        totalTokens: 100_000,
        totalInputTokens: 50_000,
        totalCacheReadTokens: 50_000,
        estimatedCostUsd: 99.0,
        cacheHitPct: 50,
        wasteRatioPct: 5,
        ring0Violations: 0
      },
      notices: []
    };

    const budgetWarn = evaluateCiBudgetGate({ cwd: tmpDir, attribution: overBudgetAttr, isCi: false });
    assert.equal(budgetWarn.policy.mode, 'advisory');
    assert.equal(budgetWarn.verdict, 'WARN');
    assert.equal(budgetWarn.exitCode, 0);
    assert.ok(budgetWarn.violations.some((v) => v.ruleId === 'MAX_PR_COST_USD'));

    const budgetStrict = evaluateCiBudgetGate({
      cwd: tmpDir,
      attribution: overBudgetAttr,
      isCi: false,
      strict: true
    });
    assert.equal(budgetStrict.policy.mode, 'enforce');
    assert.equal(budgetStrict.verdict, 'FAIL');
    assert.equal(budgetStrict.exitCode, 1);

    // 4. Explicit .burnoff.yaml mode: enforce -> FAIL / exit 1
    fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'ciBudgetGate:\n  mode: enforce\n', 'utf8');
    clearBurnoffPolicyCache();
    const budgetEnforceFile = evaluateCiBudgetGate({ cwd: tmpDir, attribution: overBudgetAttr, isCi: false });
    assert.equal(budgetEnforceFile.policy.mode, 'enforce');
    assert.equal(budgetEnforceFile.verdict, 'FAIL');
    assert.equal(budgetEnforceFile.exitCode, 1);

    // 5. Workflows reflect advisory PR gate & zero-friction startup lint
    const prGateYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'burnoff-pr-gate.yml'), 'utf8');
    assert.equal(/\bci-gate\b[^\n]*--strict/.test(prGateYml), false);
    const startupLintYml = fs.readFileSync(
      path.join(REPO_ROOT, '.github', 'workflows', 'burnoff-startup-lint.yml'),
      'utf8'
    );
    assert.match(startupLintYml, /\.burnoff\.json/);
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
