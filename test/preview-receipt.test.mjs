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
          usage: { input_tokens: 1200, cache_creation_input_tokens: 4000, cache_read_input_tokens: 36000, output_tokens: 300 }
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
