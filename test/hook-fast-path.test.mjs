import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tryTier1PreToolFastPath } from '../hooks/hook-io.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { DEFAULT_POLICY } from '../src/config/policy.mjs';

test('Task 10: PreToolUse Tier-1 fast-allows benign Grep, Glob, and WebFetch while enforcing DET-02 and inspectReadOnlyTools opt-in', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-fast-path-'));
  try {
    assert.equal(DEFAULT_POLICY.guards.inspectReadOnlyTools, false);

    // 1. Default fast allow on benign Grep, Glob, WebFetch
    for (const [toolName, toolInput] of [
      ['Grep', { pattern: 'export const', path: 'src' }],
      ['Glob', { pattern: 'src/**/*.mjs', path: tmpDir }],
      ['WebFetch', { url: 'https://example.com/docs' }]
    ]) {
      const fast = tryTier1PreToolFastPath({ tool_name: toolName, tool_input: toolInput, cwd: tmpDir });
      assert.ok(fast, `Expected fast-allow result for benign ${toolName}`);
      assert.equal(fast.exitCode, 0);
      assert.equal(fast.verdict.decision, 'allow');

      const engineRes = runPreToolUseHook(
        { tool_name: toolName, tool_input: toolInput, cwd: tmpDir },
        { persistState: false, recordLedger: false }
      );
      assert.equal(engineRes.exitCode, 0);
      assert.equal(engineRes.fastPath, 'readonly_fast_allow');
    }

    // 2. Security invariant: sensitive paths must NEVER bypass DET-02
    for (const [toolName, toolInput] of [
      ['Grep', { pattern: 'API_KEY', path: '.env' }],
      ['Glob', { pattern: '*.pem', path: path.join(tmpDir, '.ssh', 'id_rsa') }],
      ['Grep', { pattern: 'BEGIN', file_path: 'keys/id_rsa' }]
    ]) {
      const skipped = tryTier1PreToolFastPath({ tool_name: toolName, tool_input: toolInput, cwd: tmpDir });
      assert.equal(skipped, null, `Sensitive ${toolName} must not take Tier-1 fast path`);

      const engineBlocked = runPreToolUseHook(
        { tool_name: toolName, tool_input: toolInput, cwd: tmpDir },
        { persistState: false, recordLedger: false }
      );
      assert.equal(engineBlocked.exitCode, 2, `DET-02 must block sensitive ${toolName}`);
      assert.equal(engineBlocked.verdict?.detectorId, 'DET-02');
    }

    // 3. Opt-in bypasses: options, env var, and .burnoff.yaml guards.inspectReadOnlyTools: true
    assert.equal(
      tryTier1PreToolFastPath(
        { tool_name: 'Grep', tool_input: { pattern: 'foo', path: 'src' }, cwd: tmpDir },
        { inspectReadOnlyTools: true }
      ),
      null
    );

    const prevEnv = process.env.BURNOFF_INSPECT_READONLY_TOOLS;
    try {
      process.env.BURNOFF_INSPECT_READONLY_TOOLS = '1';
      assert.equal(
        tryTier1PreToolFastPath({ tool_name: 'WebFetch', tool_input: { url: 'https://example.com' }, cwd: tmpDir }),
        null
      );
    } finally {
      if (prevEnv !== undefined) process.env.BURNOFF_INSPECT_READONLY_TOOLS = prevEnv;
      else delete process.env.BURNOFF_INSPECT_READONLY_TOOLS;
    }

    fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'guards:\n  inspectReadOnlyTools: true\n', 'utf8');
    assert.equal(
      tryTier1PreToolFastPath({ tool_name: 'Glob', tool_input: { pattern: '*.mjs', path: 'src' }, cwd: tmpDir }),
      null
    );
    const inspected = runPreToolUseHook(
      { tool_name: 'Glob', tool_input: { pattern: '*.mjs', path: 'src' }, cwd: tmpDir },
      { persistState: false, recordLedger: false }
    );
    assert.equal(inspected.fastPath, undefined);
    assert.equal(inspected.exitCode, 0);

    // 4. Antigravity grep_search via live hooks/pre-tool-use.mjs emits valid allow JSON (exit 0)
    const hookScript = path.resolve('hooks/pre-tool-use.mjs');
    const cleanDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-fast-ag-'));
    try {
      const child = spawnSync(process.execPath, [hookScript], {
        cwd: cleanDir,
        env: { ...process.env, HOME: cleanDir, USERPROFILE: cleanDir, BURNOFF_CLIENT: 'antigravity' },
        input: JSON.stringify({
          conversationId: 'fast-ag-conv',
          workspacePaths: [cleanDir],
          toolCall: {
            name: 'grep_search',
            args: { Query: 'export', SearchPath: 'src' }
          }
        }),
        encoding: 'utf8'
      });
      assert.equal(child.status, 0);
      const parsed = JSON.parse(String(child.stdout || '').trim());
      assert.equal(parsed.decision, 'allow');
    } finally {
      fs.rmSync(cleanDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
