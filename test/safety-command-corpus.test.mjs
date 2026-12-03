import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY } from '../src/config/policy.mjs';
import { evaluateDet01GitAndShellSafety, evaluateDet02SecretBoundary } from '../src/guards/shell-guard.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CORPUS_DIR = path.join(__dirname, 'fixtures', 'safety-corpus');

function loadBenignCommands() {
  const raw = fs.readFileSync(path.join(CORPUS_DIR, 'benign-commands.txt'), 'utf8');
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

function loadKnownBadEntries() {
  const raw = fs.readFileSync(path.join(CORPUS_DIR, 'known-bad-commands.jsonl'), 'utf8');
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('DEFAULT_POLICY keeps guards.safety off and corpora meet >=200 benign / >=50 bad unique sizes', () => {
  assert.equal(DEFAULT_POLICY.guards.safety, 'off');

  const benign = loadBenignCommands();
  assert.ok(benign.length >= 200, `Expected >=200 benign commands, got ${benign.length}`);
  assert.equal(new Set(benign).size, benign.length, 'Benign command corpus must not contain duplicates');

  const knownBad = loadKnownBadEntries();
  assert.ok(knownBad.length >= 50, `Expected >=50 known-bad commands, got ${knownBad.length}`);
  assert.equal(
    new Set(knownBad.map((entry) => entry.command)).size,
    knownBad.length,
    'Known-bad command corpus must not contain duplicates'
  );
});

test('safety off (default posture): 0 hard denies on benign corpus and safety checks stay opt-in', () => {
  for (const command of loadBenignCommands()) {
    const hookRes = runPreToolUseHook({ tool_name: 'Bash', tool_input: { command } }, { persistState: false });
    assert.notEqual(hookRes.exitCode, 2, `Default safety:off unexpectedly denied benign command: ${command}`);
  }
  const rmEtc = runPreToolUseHook(
    { tool_name: 'Bash', tool_input: { command: 'rm -rf /etc' } },
    { persistState: false }
  );
  assert.equal(rmEtc.exitCode, 0);
  const catEnv = runPreToolUseHook({ tool_name: 'Bash', tool_input: { command: 'cat .env' } }, { persistState: false });
  assert.equal(catEnv.exitCode, 0);
});

test('safety on (benign corpus): 0 false hard denies across 200+ ordinary developer commands', () => {
  for (const command of loadBenignCommands()) {
    const det01 = evaluateDet01GitAndShellSafety({ toolName: 'Bash', command, mode: 'guard' });
    const det02 = evaluateDet02SecretBoundary({ toolName: 'Bash', command, mode: 'guard' });
    assert.notEqual(det01.decision, 'deny', `DET-01 false deny on benign command: ${command} (${det01.reason})`);
    assert.notEqual(det02.decision, 'deny', `DET-02 false deny on benign command: ${command} (${det02.reason})`);

    const hookRes = runPreToolUseHook(
      { tool_name: 'Bash', tool_input: { command } },
      { safetyGuards: 'on', persistState: false }
    );
    assert.notEqual(hookRes.exitCode, 2, `PreToolUse (safety:on) false deny on benign command: ${command}`);
  }

  for (const cmd of [
    'find . -name __pycache__ -exec rm -rf {} +',
    'find . -name "*.pyc" -delete',
    'rm -rf build/lib',
    'rm -rf /home/alice/app/dist'
  ]) {
    const det01 = evaluateDet01GitAndShellSafety({ toolName: 'Bash', command: cmd, mode: 'guard' });
    assert.equal(det01.decision, 'allow', `Expected allow for scoped cache cleanup "${cmd}", got ${det01.decision}`);
  }
});

test('safety on (known-bad corpus): 0 misses across 50+ destructive and secret-reading commands', () => {
  for (const entry of loadKnownBadEntries()) {
    const det =
      entry.rule === 'DET-02'
        ? evaluateDet02SecretBoundary({ toolName: 'Bash', command: entry.command, mode: 'guard' })
        : evaluateDet01GitAndShellSafety({ toolName: 'Bash', command: entry.command, mode: 'guard' });
    assert.equal(det.decision, entry.expected, `Missed ${entry.rule} on "${entry.command}" (got ${det.decision})`);

    const hookRes = runPreToolUseHook(
      { tool_name: 'Bash', tool_input: { command: entry.command } },
      { safetyGuards: 'on', persistState: false }
    );
    assert.equal(hookRes.exitCode, 2, `PreToolUse (safety:on) missed known-bad command: ${entry.command}`);
  }
});
