import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyDeterministicCliFilter } from '../src/guards/cli-output-filters.mjs';
import { runPostToolUseHook } from '../src/guards/post-tool-engine.mjs';

test('cli-output-filters compresses git, pytest, vitest, cargo, and npm while preserving 100% of failures', () => {
  // 1. pytest with 60 passing lines and 1 failure block
  const pytestOut = [
    'collected 61 items',
    ...Array.from(
      { length: 60 },
      (_, i) => `tests/test_mod_${i}.py::test_case_${i} PASSED [ ${Math.round(((i + 1) / 61) * 100)}%]`
    ),
    '=================================== FAILURES ===================================',
    '_______________________________ test_auth_token ________________________________',
    '    assert token == "expected"',
    'E   AssertionError: assert "bad" == "expected"',
    '=========================== short test summary info ============================',
    'FAILED tests/test_auth.py::test_auth_token - AssertionError'
  ].join('\n');
  const pyRes = applyDeterministicCliFilter('pytest -v', pytestOut);
  assert.equal(pyRes.applied, true);
  assert.ok(pyRes.savedTokens > 400);
  assert.match(pyRes.output, /AssertionError: assert "bad" == "expected"/);
  assert.match(pyRes.output, /FAILED tests\/test_auth\.py::test_auth_token/);

  // 2. vitest / node --test
  const jsTestOut = [
    ...Array.from({ length: 45 }, (_, i) => `✔ passes spec #${i + 1} (1.2ms)`),
    '✖ fails critical guard check (2.4ms)',
    '  AssertionError: expected 2 to equal 0',
    'ℹ tests 46',
    'ℹ pass 45',
    'ℹ fail 1'
  ].join('\n');
  const jsRes = applyDeterministicCliFilter('node --test', jsTestOut);
  assert.equal(jsRes.applied, true);
  assert.match(jsRes.output, /AssertionError: expected 2 to equal 0/);
  assert.match(jsRes.output, /ℹ fail 1/);

  // 3. cargo test
  const cargoOut = [
    ...Array.from({ length: 35 }, (_, i) => `   Compiling crate_${i} v0.1.${i}`),
    ...Array.from({ length: 30 }, (_, i) => `test unit::case_${i} ... ok`),
    'error[E0308]: mismatched types',
    '  --> src/main.rs:42:5'
  ].join('\n');
  const cargoRes = applyDeterministicCliFilter('cargo test', cargoOut);
  assert.equal(cargoRes.applied, true);
  assert.match(cargoRes.output, /error\[E0308\]: mismatched types/);

  // 4. git diff collapses long unchanged context lines while keeping +/- hunks
  const gitDiff = [
    'diff --git a/src/app.mjs b/src/app.mjs',
    'index 1111111..2222222 100644',
    '--- a/src/app.mjs',
    '+++ b/src/app.mjs',
    '@@ -1,40 +1,41 @@',
    ...Array.from({ length: 30 }, (_, i) => ` const unchanged_${i} = ${i};`),
    '-const oldVal = 1;',
    '+const newVal = 2;'
  ].join('\n');
  const gitRes = applyDeterministicCliFilter('git diff', gitDiff);
  assert.equal(gitRes.applied, true);
  assert.match(gitRes.output, /\+const newVal = 2;/);
});

test('PostToolUse emits inline filtered output directly without FTS5 second-turn offload when under inline budget', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-inline-filter-'));
  try {
    const dbPath = path.join(tmpDir, 'fts5.db');
    const pytestOut = [
      'collected 80 items',
      ...Array.from({ length: 80 }, (_, i) => `tests/test_suite_${i}.py::test_fn_${i} PASSED`),
      'FAILED tests/test_core.py::test_invariant - AssertionError: boom'
    ].join('\n');
    const hookRes = runPostToolUseHook(
      {
        session_id: 'inline-test',
        cwd: tmpDir,
        tool_name: 'Bash',
        tool_input: { command: 'pytest' },
        tool_response: { stdout: pytestOut, exit_code: 1 }
      },
      { persistState: false, recordLedger: false, dbPath, effectiveMode: 'auto' }
    );
    assert.equal(hookRes.exitCode, 0);
    assert.equal(hookRes.sanitized?.inlineFiltered, true);
    assert.equal(fs.existsSync(dbPath), false, 'Inline-filtered output under budget should not require FTS5 offload');
    const parsed = JSON.parse(hookRes.stdout);
    const outStr =
      typeof parsed.hookSpecificOutput?.updatedToolOutput === 'string'
        ? parsed.hookSpecificOutput.updatedToolOutput
        : parsed.hookSpecificOutput?.updatedToolOutput?.stdout || '';
    assert.match(outStr, /FAILED tests\/test_core\.py::test_invariant/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 1: preserves pre-collection pytest tracebacks, node --test failure blocks, and git diff pre-hunk context', () => {
  // 1. Pre-collection pytest ImportError / ModuleNotFoundError / ValueError must keep full traceback + exception
  const pyCrash = [
    'ImportError while loading conftest while testing',
    'Traceback (most recent call last):',
    '  File "/app/tests/conftest.py", line 4, in <module>',
    '    import missing_pkg',
    "ModuleNotFoundError: No module named 'missing_pkg'",
    ...Array.from({ length: 35 }, (_, i) => `tests/test_ok_${i}.py::test_pass PASSED`)
  ].join('\n');
  const pyCrashRes = applyDeterministicCliFilter('pytest', pyCrash, { minSavedTokens: 1 });
  assert.equal(pyCrashRes.applied, true);
  assert.match(pyCrashRes.output, /ImportError while loading conftest/);
  assert.match(pyCrashRes.output, /File "\/app\/tests\/conftest\.py", line 4/);
  assert.match(pyCrashRes.output, /import missing_pkg/);
  assert.match(pyCrashRes.output, /ModuleNotFoundError: No module named 'missing_pkg'/);

  // 2. node --test failure summary block & stack frames must remain intact
  const nodeTestOut = [
    ...Array.from({ length: 45 }, (_, i) => `✔ passes spec #${i + 1} (1.0ms)`),
    'ℹ tests 46',
    'ℹ pass 45',
    'ℹ fail 1',
    'ℹ failing tests:',
    'test at test/sample.test.mjs:12:1',
    '✖ broken invariant (3.1ms)',
    '  AssertionError [ERR_ASSERTION]: 1 == 2',
    '      at TestContext.<anonymous> (file:///app/test/sample.test.mjs:13:12)'
  ].join('\n');
  const nodeRes = applyDeterministicCliFilter('node --test', nodeTestOut, { minSavedTokens: 1 });
  assert.equal(nodeRes.applied, true);
  assert.match(nodeRes.output, /ℹ failing tests:/);
  assert.match(nodeRes.output, /test at test\/sample\.test\.mjs:12:1/);
  assert.match(nodeRes.output, /at TestContext\.<anonymous>/);

  // 3. git diff must preserve 2 context lines immediately preceding the +/- hunk
  const gitDiff = [
    'diff --git a/src/app.mjs b/src/app.mjs',
    'index 1111111..2222222 100644',
    '--- a/src/app.mjs',
    '+++ b/src/app.mjs',
    '@@ -1,25 +1,26 @@',
    ...Array.from({ length: 20 }, (_, i) => ` const ctx_${i} = ${i};`),
    '-const oldVal = 1;',
    '+const newVal = 2;'
  ].join('\n');
  const gitRes = applyDeterministicCliFilter('git diff', gitDiff, { minSavedTokens: 1 });
  assert.equal(gitRes.applied, true);
  assert.match(gitRes.output, /const ctx_0 = 0;/);
  assert.match(gitRes.output, /const ctx_18 = 18;/);
  assert.match(gitRes.output, /const ctx_19 = 19;/);
  assert.match(gitRes.output, /\+const newVal = 2;/);
});
