import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SHELL_TOOL_REGEX,
  evaluateDet01GitAndShellSafety,
  evaluateDet02SecretBoundary,
  isShellToolName
} from '../src/guards/shell-guard.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { tryTier1PreToolFastPath } from '../hooks/hook-io.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CORPUS_DIR = path.join(__dirname, 'fixtures', 'shell-corpus');

function loadJsonlCorpus(filename) {
  const raw = fs.readFileSync(path.join(CORPUS_DIR, filename), 'utf8');
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function evaluateCorpusEntry(entry) {
  const det01 = evaluateDet01GitAndShellSafety({
    toolName: entry.tool || 'Bash',
    command: entry.command,
    mode: 'guard'
  });
  const det02 = evaluateDet02SecretBoundary({
    toolName: entry.tool || 'Bash',
    command: entry.command,
    mode: 'guard'
  });
  return { det01, det02 };
}

test('shell corpus: must-block entries all return deny', () => {
  const entries = loadJsonlCorpus('must-block.jsonl');
  for (const entry of entries) {
    if (entry.expectedFail) continue;
    const { det01, det02 } = evaluateCorpusEntry(entry);
    const actual = entry.rule === 'DET-02' ? det02.decision : det01.decision;
    assert.equal(actual, 'deny', `must-block failed (${entry.rule}): ${entry.note} :: ${entry.command}`);
  }
});

test('shell corpus: must-ask entries all return ask', () => {
  const entries = loadJsonlCorpus('must-ask.jsonl');
  for (const entry of entries) {
    if (entry.expectedFail) continue;
    const { det01, det02 } = evaluateCorpusEntry(entry);
    const actual = entry.rule === 'DET-02' ? det02.decision : det01.decision;
    assert.equal(actual, 'ask', `must-ask failed (${entry.rule}): ${entry.note} :: ${entry.command}`);
  }
});

test('shell corpus: must-allow entries all return allow across both DET-01 and DET-02', () => {
  const entries = loadJsonlCorpus('must-allow.jsonl');
  for (const entry of entries) {
    if (entry.expectedFail) continue;
    const { det01, det02 } = evaluateCorpusEntry(entry);
    assert.equal(det01.decision, 'allow', `must-allow failed DET-01: ${entry.note} :: ${entry.command}`);
    assert.equal(det02.decision, 'allow', `must-allow failed DET-02: ${entry.note} :: ${entry.command}`);
  }
});

test('DET-02 resolves symlinks with realpathSync on Read/Edit and blocks fast-path bypass', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-symlink-'));
  try {
    const secretFile = path.join(tmpDir, '.env');
    const linkFile = path.join(tmpDir, 'safe.txt');
    fs.writeFileSync(secretFile, 'SECRET=123\n', 'utf8');
    try {
      fs.symlinkSync(secretFile, linkFile);
    } catch (err) {
      if (err?.code === 'EPERM' || err?.code === 'EACCES') {
        return; // Skip only if OS forbids unprivileged symlink creation
      }
      throw err;
    }

    const det02 = evaluateDet02SecretBoundary({
      toolName: 'Read',
      filePath: 'safe.txt',
      cwd: tmpDir,
      mode: 'guard'
    });
    assert.equal(det02.decision, 'deny');

    const fastPath = tryTier1PreToolFastPath({
      tool_name: 'Read',
      tool_input: { file_path: linkFile, offset: 1, limit: 10 },
      cwd: tmpDir
    });
    assert.equal(fastPath, null, 'Fast-path must not allow a symlink pointing to .env');

    const pre = runPreToolUseHook({
      tool_name: 'Read',
      tool_input: { file_path: linkFile, offset: 1, limit: 10 },
      cwd: tmpDir
    });
    assert.equal(pre.exitCode, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SHELL_TOOL_REGEX / isShellToolName matches Shell, mcp__*shell*, and command arrays', () => {
  assert.equal(SHELL_TOOL_REGEX.test('Shell'), true);
  assert.equal(SHELL_TOOL_REGEX.test('mcp__custom_shell_exec'), true);
  assert.equal(isShellToolName('custom_term', ['custom_term']), true);

  const det01Arr = evaluateDet01GitAndShellSafety({
    toolName: 'Shell',
    command: ['rm', '-rf', '.git']
  });
  assert.equal(det01Arr.decision, 'deny');

  const det02Mcp = evaluateDet02SecretBoundary({
    toolName: 'mcp__local_shell',
    command: ['cat', '.env']
  });
  assert.equal(det02Mcp.decision, 'deny');
});
