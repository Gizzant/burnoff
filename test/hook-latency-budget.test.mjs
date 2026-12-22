import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { normalizeHookEvent } from '../src/clients/detect.mjs';
import { buildPreToolContext } from '../src/guards/pre-tool-context.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { runPostToolUseHook } from '../src/guards/post-tool-engine.mjs';
import { BurnoffDaemon } from '../src/ipc/daemon.mjs';
import { tryFastDaemonRpc } from '../src/ipc/fast-client.mjs';
import { TIMING_ATTEMPTS } from './timing-budget.mjs';

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function measureLatency(label, fn, iterations = 40, warmups = 3) {
  for (let i = 0; i < warmups; i += 1) fn();
  // The budget is met when any measurement round meets it (see test/timing-budget.mjs).
  let best = { p95: Infinity, max: Infinity };
  for (let round = 0; round < TIMING_ATTEMPTS; round += 1) {
    const samples = [];
    for (let i = 0; i < iterations; i += 1) {
      const t0 = performance.now();
      fn();
      samples.push(performance.now() - t0);
    }
    const p95 = percentile(samples, 95);
    const max = Math.max(...samples);
    if (p95 < 25 && max < 100) return;
    if (p95 < best.p95) best = { p95, max };
  }
  assert.ok(best.p95 < 25, `${label}: p95=${best.p95.toFixed(2)}ms exceeds 25ms limit`);
  assert.ok(best.max < 100, `${label}: max=${best.max.toFixed(2)}ms exceeds 100ms limit`);
}

test('Gate A1: PreToolUse Bash stays under p95 < 25ms / max < 100ms on 32KB hostile inputs', () => {
  const payloads = [
    ['unclosed_sub_32k', '$('.repeat(16_000)],
    ['nested_sub_32k', '$('.repeat(4_000) + 'echo ok' + ')'.repeat(4_000)],
    ['nested_paren_32k', '('.repeat(8_000) + 'echo ok' + ')'.repeat(8_000)],
    ['var_refs_32k', '$v '.repeat(10_500)],
    ['backslashes_32k', '\\\\'.repeat(16_000)],
    ['chained_echo_32k', 'echo ok ; '.repeat(3_200)]
  ];

  for (const [name, command] of payloads) {
    const ev = { tool_name: 'Bash', tool_input: { command } };
    measureLatency(`PreToolUse(${name}, safety:off)`, () => runPreToolUseHook(ev, { persistState: false }));
    measureLatency(`PreToolUse(${name}, safety:on)`, () =>
      runPreToolUseHook(ev, { safetyGuards: 'on', persistState: false })
    );
  }
});

test('Gate A2: PreToolUse Write and PostToolUse stay under p95 < 25ms / max < 100ms on 32KB payloads', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-lat-write-'));
  try {
    const targetFile = path.join(tmpDir, 'large.mjs');
    const lines = Array.from({ length: 900 }, (_, i) => `export const item_${i} = '${'x'.repeat(8)}';`);
    const existingContent = lines.join('\n');
    fs.writeFileSync(targetFile, existingContent, 'utf8');
    const modifiedContent = [...lines.slice(0, 898), 'export const item_898 = "changed";', lines[899]].join('\n');

    measureLatency('PreToolUse(Write identical 32KB)', () =>
      runPreToolUseHook(
        { tool_name: 'Write', tool_input: { file_path: targetFile, content: existingContent } },
        { cwd: tmpDir, persistState: false, recordLedger: false }
      )
    );
    measureLatency('PreToolUse(Write modified 32KB)', () =>
      runPreToolUseHook(
        { tool_name: 'Write', tool_input: { file_path: targetFile, content: modifiedContent } },
        { cwd: tmpDir, persistState: false, recordLedger: false }
      )
    );

    const ansiOutput =
      Array.from({ length: 900 }, (_, i) => `\x1b[32m✓ test_${i} passed\x1b[0m`).join('\n') +
      '\nError: sample failure one\nAssertionError: expected ok\n';
    measureLatency('PostToolUse(WebFetch unclosed <script> 32KB)', () =>
      runPostToolUseHook(
        { tool_name: 'WebFetch', tool_input: { url: 'https://example.com' }, tool_response: '<script>'.repeat(4_000) },
        { persistState: false, recordLedger: false }
      )
    );
    measureLatency('PostToolUse(Bash 32KB ANSI)', () =>
      runPostToolUseHook(
        { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: ansiOutput },
        { persistState: false, recordLedger: false }
      )
    );
    measureLatency('PostToolUse(Bash 32KB TOKEN_ scrubber)', () =>
      runPostToolUseHook(
        { tool_name: 'Bash', tool_input: { command: 'env' }, tool_response: 'TOKEN_'.repeat(5_300) },
        { persistState: false, recordLedger: false }
      )
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Gate B: PreToolContext memoizes getWalkedCommands() across repeated accesses', () => {
  const ev = { tool_name: 'Bash', tool_input: { command: 'echo hello && git status' } };
  const opts = { persistState: false };
  const { client, adapter, canonical } = normalizeHookEvent(ev, opts);
  const ctx = buildPreToolContext(ev, opts, client, adapter, canonical, (res) => res);
  assert.equal(typeof ctx.getWalkedCommands, 'function');
  const first = ctx.getWalkedCommands();
  const second = ctx.getWalkedCommands();
  assert.equal(Array.isArray(first), true);
  assert.equal(first.length, 2);
  assert.equal(first, second);
});

test('Gate C: warm IPC daemon RPC stays under p95 < 50ms across PreToolUse mixed payloads', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-lat-ipc-'));
  const suffix = `${process.pid}-${Date.now()}`;
  const ipcPath = process.platform === 'win32' ? `\\\\.\\pipe\\burnoff-lat-${suffix}` : path.join(tmpDir, 'lat.sock');
  const readFile = path.join(tmpDir, 'notes.txt');
  const writeFile = path.join(tmpDir, 'out.mjs');
  fs.writeFileSync(readFile, 'hello latency\n', 'utf8');
  fs.writeFileSync(writeFile, 'export const a = 1;\n', 'utf8');

  const daemon = new BurnoffDaemon({ cwd: tmpDir, ipcPath });
  await daemon.listen();
  try {
    const events = [
      { session_id: 'lat-ipc', cwd: tmpDir, tool_name: 'Bash', tool_input: { command: 'git status' } },
      { session_id: 'lat-ipc', cwd: tmpDir, tool_name: 'Bash', tool_input: { command: '$('.repeat(16_000) } },
      {
        session_id: 'lat-ipc',
        cwd: tmpDir,
        tool_name: 'Read',
        tool_input: { file_path: readFile, offset: 1, limit: 10 }
      },
      {
        session_id: 'lat-ipc',
        cwd: tmpDir,
        tool_name: 'Write',
        tool_input: { file_path: writeFile, content: 'export const b = 2;\n' }
      }
    ];
    // Use the client's maximum connect timeout so a slow sample is measured instead of dropped as "no daemon".
    const rpcOpts = { ipcPath, connectTimeoutMs: 250 };
    for (let i = 0; i < 3; i += 1) {
      await tryFastDaemonRpc('hook.claude.preToolUse', { event: events[i % events.length] }, rpcOpts);
    }
    let p95 = Infinity;
    for (let round = 0; round < TIMING_ATTEMPTS && p95 >= 50; round += 1) {
      const samples = [];
      for (let i = 0; i < 40; i += 1) {
        const t0 = performance.now();
        const res = await tryFastDaemonRpc('hook.claude.preToolUse', { event: events[i % events.length] }, rpcOpts);
        samples.push(performance.now() - t0);
        assert.equal(typeof res?.exitCode, 'number');
      }
      p95 = Math.min(p95, percentile(samples, 95));
    }
    assert.ok(p95 < 50, `Warm IPC daemon RPC p95=${p95.toFixed(2)}ms exceeds 50ms limit`);
  } finally {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Gate D: off / coach / auto mode resolution with burnoff_snoozes.json stays under p95 < 25ms / max < 100ms', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-lat-mode-'));
  try {
    fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'preset: all\nmode: auto\n', 'utf8');
    const ev = { session_id: 'lat-mode', cwd: tmpDir, tool_name: 'Bash', tool_input: { command: 'git status' } };
    for (const mode of ['off', 'coach', 'auto']) {
      fs.writeFileSync(
        path.join(tmpDir, 'burnoff_snoozes.json'),
        JSON.stringify({ schemaVersion: '1.0.0', allows: [], modeOverride: { mode, setAt: Date.now() } }),
        'utf8'
      );
      measureLatency(`PreToolUse(mode:${mode}, snooze_file)`, () => runPreToolUseHook(ev, { cwd: tmpDir }));
    }
    const bigFile = path.join(tmpDir, 'large-notes.txt');
    fs.writeFileSync(
      bigFile,
      Array.from({ length: 550 }, (_, i) => `line_${i}: ${'a'.repeat(100)}`).join('\n'),
      'utf8'
    );
    measureLatency('PreToolUse(mode:coach, tip_fired)', () =>
      runPreToolUseHook(
        { session_id: 'lat-coach-tip', cwd: tmpDir, tool_name: 'Read', tool_input: { file_path: bigFile } },
        { cwd: tmpDir, effectiveMode: 'coach', persistState: false }
      )
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
