import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fastestOf } from './timing-budget.mjs';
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

    const { elapsedMs, result: res } = fastestOf(
      (attempt) =>
        evaluateShieldReadGuard({
          filePath: hugeLog,
          cwd: tmpDir,
          sessionId: `sparse-oom-${attempt}`,
          hasSliceBounds: false,
          policy: warmupPolicy,
          recordLedger: false
        }),
      50
    );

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
    const longDoc = Array.from({ length: 560 }, (_, i) => `- Documentation bullet ${i + 1}: details here`).join('\n');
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
      { persistState: false, recordLedger: false, effectiveMode: 'auto' }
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
      const content = Array.from({ length: 480 }, (_, i) => `row_${i} = "structured_payload_value_padded_${i}"`).join(
        '\n'
      );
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
    const largePayload = Array.from({ length: 3500 }, (_, i) => `  "pkg_${i}": "1.0.${i}_long_metadata_entry"`).join(
      ',\n'
    );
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
    const sharedLines = Array.from({ length: 560 }, (_, i) => `type Item_${i} { id: ID! name: String! }`).join('\n');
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

test('BUG-16: >=128 KB JSON, YAML, and Markdown snap at structural boundaries (ignoring fences) and >400-line unstructured falls back to 150 lines', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-bug16-struct-'));
  try {
    // 1. >=128 KB JSON with nested top-level objects
    const jsonSections = Array.from({ length: 120 }, (_, s) => {
      const inner = Array.from(
        { length: 22 },
        (__, k) => `    "item_${k}": "payload_value_padding_json_row_${s}_${k}_abcdefghijklmno"`
      ).join(',\n');
      return `  "section_${s}": {\n${inner}\n  }`;
    });
    const jsonText = `{\n${jsonSections.join(',\n')}\n}\n`;
    const jsonFile = path.join(tmpDir, 'large-manifest.json');
    fs.writeFileSync(jsonFile, jsonText, 'utf8');
    assert.ok(fs.statSync(jsonFile).size >= 131_072);

    const jsonLines = jsonText.split('\n');
    const jsonRes = evaluateShieldReadGuard({
      filePath: jsonFile,
      cwd: tmpDir,
      sessionId: 'bug16-struct-json',
      hasSliceBounds: false,
      recordLedger: false
    });
    assert.equal(jsonRes.action, 'clamp');
    assert.equal(jsonRes.structuralBoundarySnapped, true);
    assert.equal(jsonRes.structuralFallback, false);
    assert.match(jsonLines[jsonRes.clampLimit], /^ {2}"section_\d+": \{$/);

    // 2. >=128 KB YAML with top-level section keys
    const yamlSections = Array.from({ length: 120 }, (_, s) => {
      const inner = Array.from(
        { length: 20 },
        (__, k) => `  item_${k}: "yaml_structured_entry_padding_${s}_${k}_abcdefghijklmno"`
      ).join('\n');
      return `section_${s}:\n${inner}`;
    });
    const yamlText = `${yamlSections.join('\n')}\n`;
    const yamlFile = path.join(tmpDir, 'large-config.yaml');
    fs.writeFileSync(yamlFile, yamlText, 'utf8');
    assert.ok(fs.statSync(yamlFile).size >= 131_072);

    const yamlLines = yamlText.split('\n');
    const yamlRes = evaluateShieldReadGuard({
      filePath: yamlFile,
      cwd: tmpDir,
      sessionId: 'bug16-struct-yaml',
      hasSliceBounds: false,
      recordLedger: false
    });
    assert.equal(yamlRes.action, 'clamp');
    assert.equal(yamlRes.structuralBoundarySnapped, true);
    assert.equal(yamlRes.structuralFallback, false);
    assert.match(yamlLines[yamlRes.clampLimit], /^section_\d+:$/);

    // 3. >=128 KB Markdown with headings + fenced code block containing fake # headings
    const mdBlocks = Array.from({ length: 110 }, (_, s) => {
      const body = [
        `## Section ${s}`,
        '```bash',
        '# Fake Heading Inside Fence That Must Be Ignored',
        ...Array.from({ length: 24 }, (__, k) => `echo "fenced markdown payload line ${s}-${k} abcdefghijklmnopqrst"`),
        '```',
        `Summary paragraph for section ${s} with extra padding text.`
      ].join('\n');
      return body;
    });
    const mdText = `${mdBlocks.join('\n')}\n`;
    const mdFile = path.join(tmpDir, 'ARCHITECTURE.md');
    fs.writeFileSync(mdFile, mdText, 'utf8');
    assert.ok(fs.statSync(mdFile).size >= 131_072);

    const mdLines = mdText.split('\n');
    const mdRes = evaluateShieldReadGuard({
      filePath: mdFile,
      cwd: tmpDir,
      sessionId: 'bug16-struct-md',
      hasSliceBounds: false,
      recordLedger: false
    });
    assert.equal(mdRes.action, 'clamp');
    assert.equal(mdRes.structuralBoundarySnapped, true);
    assert.equal(mdRes.structuralFallback, false);
    assert.match(mdLines[mdRes.clampLimit], /^## Section \d+$/);
    assert.notEqual(mdLines[mdRes.clampLimit], '# Fake Heading Inside Fence That Must Be Ignored');

    // 4. >=128 KB unstructured file (>400 lines, <3 boundaries) uses 150-line fallback
    const logLines = Array.from(
      { length: 1800 },
      (_, i) =>
        `2026-11-27T19:00:${String(i % 60).padStart(2, '0')}Z INFO plain unstructured telemetry line payload ${i} padding_abcdefghijklmno`
    );
    const logFile = path.join(tmpDir, 'server-unstructured.log');
    fs.writeFileSync(logFile, logLines.join('\n'), 'utf8');
    assert.ok(fs.statSync(logFile).size >= 131_072);

    const logRes = evaluateShieldReadGuard({
      filePath: logFile,
      cwd: tmpDir,
      sessionId: 'bug16-struct-fallback',
      hasSliceBounds: false,
      recordLedger: false
    });
    assert.equal(logRes.action, 'clamp');
    assert.equal(logRes.structuralFallback, true);
    assert.ok(logRes.clampLimit <= 150, `Expected fallback clampLimit <= 150, got ${logRes.clampLimit}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-02: neverClampCodeOffCliff=true is never overridden by sightseeing discovery calls', async () => {
  const { runPreToolUseHook } = await import('../src/guards/pre-tool-engine.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-bug02-'));
  try {
    const srcFiles = [];
    for (let i = 0; i < 12; i += 1) {
      const f = path.join(tmpDir, 'src', `mod_${i}.mjs`);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(
        f,
        Array.from({ length: 400 }, (_, j) => `export const v_${j} = ${j};`).join('\n') + '\n',
        'utf8'
      );
      srcFiles.push(f);
    }

    for (let i = 0; i < srcFiles.length; i += 1) {
      const res = runPreToolUseHook(
        {
          session_id: 'bug02-audit',
          cwd: tmpDir,
          tool_name: 'Read',
          tool_input: { file_path: srcFiles[i] }
        },
        { cwd: tmpDir, homeDir: tmpDir, persistState: true, recordLedger: false }
      );
      assert.equal(res.exitCode, 0);
      assert.equal(
        res.verdict?.updatedInput?.limit,
        undefined,
        `Active source file #${i + 1} must not be silently clamped during read-only audit`
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
