import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  MEASURED_REREAD_P_CODE,
  evaluateClampExpectedValue,
  evaluateShieldReadGuard,
  trimRequestedRangeAgainstIntervals
} from '../src/guards/read-clamp.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { loadBurnoffPolicy } from '../src/config/policy.mjs';

test('1.5 GB sparse file triggers OOM head-probe fast-clamp in <50 ms', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-sparse-'));
  try {
    const hugeLog = path.join(tmpDir, 'huge-build.log');
    const headText = Array.from({ length: 6000 }, (_, i) => `2026-11-26 log line ${i + 1} ok`).join('\n') + '\n';
    const fd = fs.openSync(hugeLog, 'w');
    try {
      fs.writeSync(fd, headText, 0, 'utf8');
      fs.ftruncateSync(fd, 1536 * 1024 * 1024); // 1.5 GB sparse
    } finally {
      fs.closeSync(fd);
    }

    // Warm up one-time policy/catalog lookup outside the head-probe timer
    const warmupPolicy = loadBurnoffPolicy(tmpDir);
    evaluateShieldReadGuard({
      filePath: hugeLog,
      cwd: tmpDir,
      sessionId: 'sparse-warmup',
      policy: warmupPolicy,
      recordLedger: false
    });

    const t0 = performance.now();
    const res = evaluateShieldReadGuard({
      filePath: hugeLog,
      cwd: tmpDir,
      sessionId: 'sparse-oom',
      hasSliceBounds: false,
      policy: warmupPolicy,
      recordLedger: false
    });
    const elapsedMs = performance.now() - t0;

    assert.equal(res.action, 'clamp');
    assert.equal(res.clampLimit <= 250, true);
    assert.ok(elapsedMs < 50, `Expected 1.5 GB head-probe clamp <50 ms, took ${elapsedMs.toFixed(1)} ms`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('neverClampCodeOffCliff allows active source code while clamping oversized markdown docs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-codecliff-'));
  try {
    const codeFile = path.join(tmpDir, 'engine.mjs');
    const docFile = path.join(tmpDir, 'NOTES.md');
    const longCode = Array.from({ length: 420 }, (_, i) => `export const val_${i} = ${i};`).join('\n');
    const longDoc = Array.from({ length: 420 }, (_, i) => `- Documentation bullet ${i + 1}: details here`).join('\n');
    fs.writeFileSync(codeFile, longCode, 'utf8');
    fs.writeFileSync(docFile, longDoc, 'utf8');

    const codeRes = runPreToolUseHook(
      {
        session_id: 'cliff-test',
        cwd: tmpDir,
        tool_name: 'Read',
        tool_input: { file_path: codeFile },
        usage: { input_tokens: 195_000 }
      },
      { persistState: false, recordLedger: false }
    );
    assert.equal(codeRes.exitCode, 0);
    assert.equal(codeRes.verdict?.decision, 'allow');

    const docRes = runPreToolUseHook(
      {
        session_id: 'cliff-test',
        cwd: tmpDir,
        tool_name: 'Read',
        tool_input: { file_path: docFile },
        usage: { input_tokens: 20_000 }
      },
      { persistState: false, recordLedger: false }
    );
    assert.equal(docRes.exitCode, 0);
    const parsed = JSON.parse(docRes.stdout);
    assert.equal(parsed.hookSpecificOutput.updatedInput.offset, 1);
    assert.ok(parsed.hookSpecificOutput.updatedInput.limit <= 250);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('read-interval overlap trimming avoids re-reading already cached line ranges', () => {
  const partial = trimRequestedRangeAgainstIntervals(50, 149, [[1, 100]]);
  assert.equal(partial.status, 'trimmed');
  assert.equal(partial.offset, 101);
  assert.equal(partial.limit, 49);
  assert.equal(partial.savedLines, 51);

  const full = trimRequestedRangeAgainstIntervals(50, 100, [[1, 100]]);
  assert.equal(full.status, 'none');
  assert.equal(full.anchorOffset, undefined);
  assert.equal(full.anchorLimit, undefined);
  assert.equal(full.savedLines, undefined);
});

test('code realization discount applies 0.27 factor (1 - 0.73)', () => {
  assert.equal(MEASURED_REREAD_P_CODE, 0.73);
  const codeEv = evaluateClampExpectedValue({
    clampSavedTokens: 10_000,
    filePath: 'src/index.mjs',
    promptTokens: 30_000,
    rates: { inputPer1M: 3, write5mPer1M: 3.75, readPer1M: 0.3 }
  });
  assert.equal(codeEv.isCode, true);
  assert.equal(codeEv.realizationFactor, 0.27);
  assert.equal(codeEv.expectedSavedTokens, 2700);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-code-discount-'));
  try {
    const codeFile = path.join(tmpDir, 'large-module.mjs');
    const longCode = Array.from(
      { length: 900 },
      (_, i) => `export const item_${i} = 'payload_value_for_ev_gate_${i}';`
    ).join('\n');
    fs.writeFileSync(codeFile, longCode, 'utf8');

    const res = evaluateShieldReadGuard({
      filePath: codeFile,
      cwd: tmpDir,
      sessionId: 'code-discount',
      hasSliceBounds: false,
      shieldConfig: { neverClampCodeOffCliff: false },
      recordLedger: false
    });
    assert.equal(res.action, 'clamp');
    assert.equal(res.savedTokens, Math.round(res.rawClampedTokens * 0.27));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-16: structured data <128 KB is never clamped while >=128 KB and readClamp.neverClampExt[] work', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-bug16-'));
  try {
    const structuredExts = ['json', 'yaml', 'yml', 'toml', 'xml', 'csv'];
    for (const ext of structuredExts) {
      const file = path.join(tmpDir, `config.${ext}`);
      const content = Array.from({ length: 480 }, (_, i) => `row_${i} = "structured_payload_value_padded_${i}"`).join('\n');
      fs.writeFileSync(file, content, 'utf8');
      assert.ok(Buffer.byteLength(content, 'utf8') > 16_384 && Buffer.byteLength(content, 'utf8') < 131_072);

      const res = evaluateShieldReadGuard({
        filePath: file,
        cwd: tmpDir,
        sessionId: 'bug16-structured',
        hasSliceBounds: false,
        recordLedger: false
      });
      assert.equal(res.action, 'allow', `Expected .${ext} < 128 KB not to clamp`);
      assert.equal(res.structuredDataNeverClampBypassed, true);
    }

    const hugeJson = path.join(tmpDir, 'package-lock.json');
    const largePayload = Array.from({ length: 3500 }, (_, i) => `  "pkg_${i}": "1.0.${i}_long_metadata_entry"`).join(',\n');
    fs.writeFileSync(hugeJson, `{\n${largePayload}\n}\n`, 'utf8');
    assert.ok(fs.statSync(hugeJson).size >= 131_072);
    const largeRes = evaluateShieldReadGuard({
      filePath: hugeJson,
      cwd: tmpDir,
      sessionId: 'bug16-large-json',
      hasSliceBounds: false,
      recordLedger: false
    });
    assert.equal(largeRes.action, 'clamp');

    fs.writeFileSync(
      path.join(tmpDir, '.burnoff.yaml'),
      'readClamp:\n  neverClampExt:\n    - .graphql\n    - proto\n',
      'utf8'
    );
    const gqlFile = path.join(tmpDir, 'schema.graphql');
    const docFile = path.join(tmpDir, 'GUIDE.md');
    const sharedLines = Array.from({ length: 420 }, (_, i) => `type Item_${i} { id: ID! name: String! }`).join('\n');
    fs.writeFileSync(gqlFile, sharedLines, 'utf8');
    fs.writeFileSync(docFile, sharedLines, 'utf8');

    const gqlRes = evaluateShieldReadGuard({
      filePath: gqlFile,
      cwd: tmpDir,
      sessionId: 'bug16-custom-ext',
      hasSliceBounds: false,
      recordLedger: false
    });
    assert.equal(gqlRes.action, 'allow');
    assert.equal(gqlRes.neverClampExtBypassed, true);

    const docRes = evaluateShieldReadGuard({
      filePath: docFile,
      cwd: tmpDir,
      sessionId: 'bug16-doc',
      hasSliceBounds: false,
      recordLedger: false
    });
    assert.equal(docRes.action, 'clamp');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
