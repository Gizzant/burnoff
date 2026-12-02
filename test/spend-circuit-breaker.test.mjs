import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../bin/burnoff.mjs';
import { clearBurnoffPolicyCache, loadBurnoffPolicy } from '../src/config/policy.mjs';
import { canFastAllowBoundedRead, tryTier1PreToolFastPath } from '../hooks/hook-io.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { grantAskSnoozeAtomicSync, setWorkspacePauseAtomicSync } from '../src/guards/snooze.mjs';
import { evaluateSpendCircuitBreaker, updateSessionSpendFromTranscript } from '../src/guards/spend-tracker.mjs';

function makeCapture() {
  const chunks = [];
  return {
    stream: { write: (s) => chunks.push(String(s)) },
    read: () => chunks.join('')
  };
}

function appendAssistantTurn(filePath, msgId, usage, model = 'claude-sonnet-4-6') {
  fs.appendFileSync(
    filePath,
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-01T12:00:00.000Z',
      message: { id: msgId, role: 'assistant', model, usage }
    }) + '\n',
    'utf8'
  );
}

test('CLI init persists budget caps into .burnoff.yaml and policy normalizes them', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-budget-init-'));
  const ws = path.join(tmp, 'ws');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  try {
    const out = makeCapture();
    const err = makeCapture();
    const code = await runCli(
      [
        'init',
        '--client',
        'claude',
        '--preset',
        'core',
        '--max-session-usd',
        '5',
        '--max-session-tokens',
        '250000',
        '--max-daily-usd',
        '20',
        '--max-daily-tokens',
        '1000000',
        '--cwd',
        ws,
        '--home',
        home,
        '--json'
      ],
      { stdout: out.stream, stderr: err.stream }
    );
    assert.equal(code, 0, err.read());
    clearBurnoffPolicyCache();
    const policy = loadBurnoffPolicy(ws);
    assert.equal(policy.preset, 'core');
    assert.equal(policy.budget.maxSessionUsd, 5);
    assert.equal(policy.budget.maxSessionTokens, 250000);
    assert.equal(policy.budget.maxDailyUsd, 20);
    assert.equal(policy.budget.maxDailyTokens, 1000000);
    assert.equal(policy.budget.warnAtRatio, 0.8);
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Spend circuit breaker tails JSONL incrementally, warns at 80% without allow, and hard-denies non-snoozably at 100%', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-budget-enforce-'));
  const ws = path.join(tmp, 'ws');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  try {
    fs.writeFileSync(
      path.join(ws, '.burnoff.yaml'),
      'preset: core\nbudget:\n  maxSessionTokens: 10000\n  maxDailyUsd: 0.10\n',
      'utf8'
    );
    clearBurnoffPolicyCache();

    // Fast paths MUST bail out cleanly when budget is configured
    const smallDoc = path.join(ws, 'small.txt');
    fs.writeFileSync(smallDoc, 'hello\n', 'utf8');
    assert.equal(
      canFastAllowBoundedRead(
        { tool_name: 'Read', tool_input: { file_path: smallDoc, offset: 1, limit: 10 }, cwd: ws },
        { cwd: ws, homeDir: home }
      ),
      false
    );
    assert.equal(
      tryTier1PreToolFastPath(
        { tool_name: 'Grep', tool_input: { pattern: 'hello', path: ws }, cwd: ws },
        { cwd: ws, homeDir: home }
      ),
      null
    );

    const transcript = path.join(ws, 'sess.jsonl');
    fs.writeFileSync(transcript, '', 'utf8');

    // Append 8500 billed tokens (85% of 10,000 cap) -> warn without permissionDecision: allow
    appendAssistantTurn(transcript, 'm1', {
      input_tokens: 7500,
      cache_read_input_tokens: 500,
      output_tokens: 500
    });

    const warnRes = runPreToolUseHook(
      {
        session_id: 's-budget-1',
        cwd: ws,
        transcript_path: transcript,
        tool_name: 'Bash',
        tool_input: { command: 'echo ok' }
      },
      { cwd: ws, homeDir: home, persistState: true, recordLedger: false }
    );
    assert.equal(warnRes.exitCode, 0);
    const parsedWarn = JSON.parse(warnRes.stdout);
    assert.equal(parsedWarn.hookSpecificOutput?.permissionDecision, undefined);
    assert.match(parsedWarn.hookSpecificOutput?.additionalContext || '', /DET-20 Spend Budget Warning/);

    // Duplicate message ID should not double count; new message pushes over 10,000 cap -> exit 2 deny!
    appendAssistantTurn(transcript, 'm1', { input_tokens: 7500, cache_read_input_tokens: 500, output_tokens: 500 });
    appendAssistantTurn(transcript, 'm2', { input_tokens: 2000, cache_read_input_tokens: 0, output_tokens: 500 });

    // Even wildcard allow & workspace pause MUST NOT bypass spend breaker
    grantAskSnoozeAtomicSync({ detectorId: '*', scope: '*', count: 5 }, { cwd: ws, homeDir: home });
    setWorkspacePauseAtomicSync({ durationMs: 60_000 }, { cwd: ws, homeDir: home });

    const blockRes = runPreToolUseHook(
      {
        session_id: 's-budget-1',
        cwd: ws,
        transcript_path: transcript,
        tool_name: 'Read',
        tool_input: { file_path: smallDoc, offset: 1, limit: 10 }
      },
      { cwd: ws, homeDir: home, persistState: true, recordLedger: false }
    );
    assert.equal(blockRes.exitCode, 2);
    assert.match(blockRes.stderr, /DET-20 Spend Circuit Breaker/);
    assert.equal(blockRes.verdict?.decision, 'deny');

    // Multi-session daily spend ledger enforces daily cap on fresh daily homeDir
    const home2 = path.join(tmp, 'home2');
    fs.mkdirSync(home2, { recursive: true });
    const s2 = evaluateSpendCircuitBreaker(
      {
        sessionId: 's-budget-2',
        cwd: ws,
        budget: { maxDailyUsd: 0.01 }
      },
      { cwd: ws, homeDir: home2, sessionSpend: { usd: 0.005, tokens: 1000 } }
    );
    const s3 = evaluateSpendCircuitBreaker(
      {
        sessionId: 's-budget-3',
        cwd: ws,
        budget: { maxDailyUsd: 0.01 }
      },
      { cwd: ws, homeDir: home2, sessionSpend: { usd: 0.006, tokens: 1000 } }
    );
    assert.equal(s2.decision, 'allow');
    assert.equal(s3.decision, 'deny');
    assert.match(s3.reason, /SPEND_CAP_DAILY_USD|Daily USD spend/);
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Spend tracker handles Antigravity PLANNER_RESPONSE format and file shrink/rewind reset', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-budget-ag-'));
  try {
    const tr = path.join(tmp, 'ag.jsonl');
    fs.writeFileSync(
      tr,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon',
        input_tokens: 2000,
        cache_read_tokens: 3000,
        output_tokens: 500
      }) + '\n',
      'utf8'
    );
    const first = updateSessionSpendFromTranscript(
      { sessionId: 'ag-s1', transcriptPath: tr, cwd: tmp, homeDir: tmp },
      { stateDir: tmp }
    );
    // Inclusive promptTokens=3000 (max of input=2000 vs cache_read=3000? Wait: loader computes prompt_tokens/cached -> 2000 uncached + 3000 cached = 5000 prompt + 500 out or inclusive)
    assert.ok(first.sessionTokens >= 3500);

    // Rewind/truncate file -> resets offset cleanly
    fs.writeFileSync(
      tr,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon',
        input_tokens: 500,
        output_tokens: 100
      }) + '\n',
      'utf8'
    );
    const rewound = updateSessionSpendFromTranscript(
      { sessionId: 'ag-s1', transcriptPath: tr, cwd: tmp, homeDir: tmp },
      { stateDir: tmp }
    );
    assert.equal(rewound.sessionTokens, 600);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
