import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../bin/burnoff.mjs';
import { runQuickPreview, formatPreviewReceipt } from '../src/cli/preview.mjs';

function makeCapture() {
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

function listTree(rootDir) {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    out.push(path.relative(rootDir, full));
    if (entry.isDirectory()) {
      for (const child of listTree(full)) {
        out.push(path.join(entry.name, child));
      }
    }
  }
  return out.sort();
}

test('Rank 5: bare burnoff & preview run under 2500ms with zero mutations and clean 72-col receipt', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-preview-'));
  const homeDir = path.join(tmpDir, 'home');
  const repoDir = path.join(tmpDir, 'repo');
  try {
    fs.mkdirSync(path.join(homeDir, '.claude', 'projects', 'demo'), { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });

    const transcriptPath = path.join(homeDir, '.claude', 'projects', 'demo', 'sess-1.jsonl');
    const transcriptLines = [
      JSON.stringify({
        type: 'assistant',
        cwd: repoDir,
        timestamp: new Date().toISOString(),
        message: {
          model: 'claude-sonnet-4-6',
          usage: {
            input_tokens: 1200,
            cache_creation_input_tokens: 4000,
            cache_read_input_tokens: 36000,
            output_tokens: 300
          }
        }
      })
    ].join('\n');
    fs.writeFileSync(transcriptPath, `${transcriptLines}\n`, 'utf8');
    fs.writeFileSync(path.join(repoDir, 'CLAUDE.md'), '# Project Rules\nAlways test.\n', 'utf8');

    const beforeTree = listTree(tmpDir);

    const out = makeCapture();
    const err = makeCapture();
    const startMs = Date.now();
    const code = await runCli(['--cwd', repoDir, '--home', homeDir], {
      stdout: out.stream,
      stderr: err.stream
    });
    const elapsedMs = Date.now() - startMs;

    assert.equal(code, 0, err.read());
    assert.ok(elapsedMs < 2500, `Expected bare preview <2500ms, got ${elapsedMs}ms`);
    assert.deepEqual(listTree(tmpDir), beforeTree, 'preview must perform zero file mutations');

    const receipt = out.read();
    assert.match(receipt, /0-Commitment Preview \(0 files written/);
    assert.match(receipt, /npx burnoff init/);
    assert.match(receipt, /burnoff --help/);
    for (const line of receipt.trimEnd().split(/\r?\n/)) {
      assert.ok(line.length <= 72, `Receipt line exceeded 72 chars (${line.length}): ${line}`);
    }

    // --json mode
    const jsonOut = makeCapture();
    const jsonCode = await runCli(['preview', '--json', '--cwd', repoDir, '--home', homeDir], {
      stdout: jsonOut.stream,
      stderr: makeCapture().stream
    });
    assert.equal(jsonCode, 0);
    const parsed = JSON.parse(jsonOut.read());
    assert.equal(parsed.readOnly, true);
    assert.equal(parsed.transcripts.sessions, 1);

    // Direct helper check
    const direct = runQuickPreview({ cwd: repoDir, homeDir, maxFiles: 5, timeBudgetMs: 2500 });
    assert.equal(direct.withinBudget, true);
    assert.ok(formatPreviewReceipt(direct).includes('burnoff --help'));

    // --help still prints usage cleanly
    const helpOut = makeCapture();
    assert.equal(await runCli(['--help'], { stdout: helpOut.stream, stderr: makeCapture().stream }), 0);
    assert.match(helpOut.read(), /Usage:/);
    assert.match(helpOut.read(), /preview/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-03 / BUG-04 / BUG-06: preview detects Antigravity burnoff hooks, computes real Reclaim USD, and enforces days + cwd scoping', async () => {
  const { discoverAntigravityTranscripts } = await import('../src/storage/antigravity-parser.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-prev-bugs-'));
  const homeDir = path.join(tmpDir, 'home');
  const repoA = path.join(tmpDir, 'repo-a');
  const repoB = path.join(tmpDir, 'repo-b');
  try {
    fs.mkdirSync(path.join(repoA, '.agents'), { recursive: true });
    fs.mkdirSync(path.join(repoB, '.agents'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.claude', 'projects', 'demo-a'), { recursive: true });

    // BUG-03: Antigravity hooks under "burnoff" key must be detected as wired
    fs.writeFileSync(
      path.join(repoA, '.agents', 'hooks.json'),
      JSON.stringify({
        burnoff: { PreToolUse: [{ hooks: [{ command: 'node /app/.burnoff/bin/hook-shim.mjs pre' }] }] }
      }),
      'utf8'
    );

    // BUG-04: Recent Claude session with idle TTL / model switch cold rebuild prints non-zero Reclaim
    const nowMs = Date.now();
    const recentTs = new Date(nowMs - 60_000).toISOString();
    const t2Ts = new Date(nowMs - 30_000).toISOString();
    const recentPath = path.join(homeDir, '.claude', 'projects', 'demo-a', 'recent.jsonl');
    fs.writeFileSync(
      recentPath,
      [
        JSON.stringify({
          type: 'assistant',
          cwd: repoA,
          timestamp: recentTs,
          message: {
            id: 'm1',
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: 1000,
              cache_creation_input_tokens: 20000,
              cache_read_input_tokens: 50000,
              output_tokens: 200
            }
          }
        }),
        JSON.stringify({
          type: 'assistant',
          cwd: repoA,
          timestamp: t2Ts,
          message: {
            id: 'm2',
            model: 'claude-opus-4-6',
            usage: {
              input_tokens: 60000,
              cache_creation_input_tokens: 10000,
              cache_read_input_tokens: 0,
              output_tokens: 300
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    );

    // BUG-06: Stale 30-day-old transcript must be excluded from 7d preview
    const stalePath = path.join(homeDir, '.claude', 'projects', 'demo-a', 'stale.jsonl');
    fs.writeFileSync(
      stalePath,
      JSON.stringify({
        type: 'assistant',
        cwd: repoA,
        timestamp: new Date(nowMs - 30 * 86_400_000).toISOString(),
        message: {
          id: 'm_old',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 99999, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 500 }
        }
      }) + '\n',
      'utf8'
    );
    const oldTime = new Date(nowMs - 30 * 86_400_000);
    fs.utimesSync(stalePath, oldTime, oldTime);

    // BUG-06: Antigravity transcripts belonging to repo-b must be excluded when scanning repo-a
    const agConvA = path.join(homeDir, '.gemini', 'antigravity', 'brain', 'conv-a', '.system_generated', 'logs');
    const agConvB = path.join(homeDir, '.gemini', 'antigravity', 'brain', 'conv-b', '.system_generated', 'logs');
    fs.mkdirSync(agConvA, { recursive: true });
    fs.mkdirSync(agConvB, { recursive: true });
    fs.writeFileSync(
      path.join(agConvA, 'transcript.jsonl'),
      JSON.stringify({ type: 'USER_INPUT', workspacePaths: [repoA], userInput: { items: [{ text: 'hi' }] } }) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(agConvB, 'transcript.jsonl'),
      JSON.stringify({ type: 'USER_INPUT', workspacePaths: [repoB], userInput: { items: [{ text: 'hi' }] } }) + '\n',
      'utf8'
    );
    const agForA = discoverAntigravityTranscripts({ homeDir, cwd: repoA });
    assert.equal(agForA.length, 1);
    assert.equal(agForA[0].sessionId, 'conv-a');

    const prev = runQuickPreview({ cwd: repoA, homeDir, days: 7, nowMs });
    assert.equal(prev.detection.antigravity.installed, true);
    assert.equal(prev.detection.hooksInstalled, true);
    assert.equal(
      prev.transcripts.sessions,
      2,
      'Should include recent Claude + repoA Antigravity session, excluding stale 30d & repoB'
    );
    assert.ok(
      prev.transcripts.estimatedMissedUsd > 0,
      `Expected non-zero Reclaim USD, got ${prev.transcripts.estimatedMissedUsd}`
    );
    const receipt = formatPreviewReceipt(prev);
    assert.match(receipt, /Reclaim\s+:\s+~\$/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
