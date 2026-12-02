#!/usr/bin/env node
/**
 * @file scripts/bench-hooks.mjs
 * Reproducible cold-spawn latency benchmark for Burnoff CLI hooks (`PreToolUse`, `PostToolUse`, `SessionStart`).
 * Usage:
 *   node scripts/bench-hooks.mjs [--runs 7] [--json]
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { BurnoffDaemon } from '../src/ipc/daemon.mjs';
import { tryFastDaemonRpc } from '../src/ipc/fast-client.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, '..');
const PRE_TOOL_HOOK = path.join(PROJECT_ROOT, 'hooks', 'pre-tool-use.mjs');
const POST_TOOL_HOOK = path.join(PROJECT_ROOT, 'hooks', 'post-tool-use.mjs');
const SESSION_HOOK = path.join(PROJECT_ROOT, 'hooks', 'session-lifecycle.mjs');

/**
 * Computes summary percentile timings from sample durations in milliseconds.
 *
 * @param {number[]} [samples=[]]
 */
export function summarizeDurationsMs(samples = []) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return { count: 0, minMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, meanMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (pct) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
    return Number(sorted[idx].toFixed(2));
  };
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    minMs: Number(sorted[0].toFixed(2)),
    p50Ms: pick(50),
    p95Ms: pick(95),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
    meanMs: Number((sum / sorted.length).toFixed(2))
  };
}

function runColdHookSpawn(hookScript, payloadJson, env, cwd) {
  const t0 = performance.now();
  const res = spawnSync(process.execPath, [hookScript], {
    cwd,
    env,
    input: payloadJson,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000
  });
  const elapsedMs = performance.now() - t0;
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(
      `Hook ${path.basename(hookScript)} exited with code ${res.status}: ${String(res.stderr || res.stdout || '').trim()}`
    );
  }
  return elapsedMs;
}

function buildColdHookScenarios(wsDir, baseEnv, agEnv) {
  return [
    {
      id: 'pre_claude_bash',
      label: '`PreToolUse` (Claude `Bash`)',
      hook: PRE_TOOL_HOOK,
      env: baseEnv,
      payload: JSON.stringify({
        session_id: 'bench-claude-bash',
        cwd: wsDir,
        tool_name: 'Bash',
        tool_input: { command: 'git status --short' }
      })
    },
    {
      id: 'pre_claude_read_bounded',
      label: '`PreToolUse` (Claude `Read` bounded)',
      hook: PRE_TOOL_HOOK,
      env: baseEnv,
      payload: JSON.stringify({
        session_id: 'bench-claude-read',
        cwd: wsDir,
        tool_name: 'Read',
        tool_input: { file_path: 'src/sample.mjs', offset: 1, limit: 80 }
      })
    },
    {
      id: 'pre_claude_grep_fast',
      label: '`PreToolUse` (Claude `Grep` Tier-1 fast allow)',
      hook: PRE_TOOL_HOOK,
      env: baseEnv,
      payload: JSON.stringify({
        session_id: 'bench-claude-grep',
        cwd: wsDir,
        tool_name: 'Grep',
        tool_input: { pattern: 'line_', path: 'src' }
      })
    },
    {
      id: 'pre_ag_run_command',
      label: '`PreToolUse` (Antigravity `run_command`)',
      hook: PRE_TOOL_HOOK,
      env: agEnv,
      payload: JSON.stringify({
        conversationId: 'bench-ag-cmd',
        workspacePaths: [wsDir],
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'git status --short', Cwd: wsDir }
        }
      })
    },
    {
      id: 'post_claude_bash',
      label: '`PostToolUse` (Claude `Bash`)',
      hook: POST_TOOL_HOOK,
      env: baseEnv,
      payload: JSON.stringify({
        session_id: 'bench-post-bash',
        cwd: wsDir,
        tool_name: 'Bash',
        tool_input: { command: 'git status --short' },
        tool_response: { stdout: 'M src/sample.mjs\n', stderr: '' }
      })
    },
    {
      id: 'session_start_claude',
      label: '`SessionStart` (Claude)',
      hook: SESSION_HOOK,
      env: baseEnv,
      payload: JSON.stringify({
        hook_event_name: 'SessionStart',
        session_id: 'bench-session-start',
        cwd: wsDir
      })
    }
  ];
}

async function runWarmDaemonRpcBenchmark(wsDir, warmIpcPath, runs) {
  const warmRpcSamples = [];
  const warmPayload = {
    session_id: 'bench-warm-rpc',
    cwd: wsDir,
    tool_name: 'Bash',
    tool_input: { command: 'git status --short' }
  };
  await tryFastDaemonRpc('hook.claude.preToolUse', { event: warmPayload }, { ipcPath: warmIpcPath, cwd: wsDir });
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now();
    await tryFastDaemonRpc('hook.claude.preToolUse', { event: warmPayload }, { ipcPath: warmIpcPath, cwd: wsDir });
    warmRpcSamples.push(performance.now() - t0);
  }
  return {
    id: 'warm_daemon_rpc_pre_bash',
    label: 'Warm Auto-Daemon IPC (`PreToolUse` `Bash`)',
    stats: summarizeDurationsMs(warmRpcSamples)
  };
}

/**
 * Runs cold-spawn hook latency benchmarks in an isolated temporary workspace + home directory.
 *
 * @param {{ runs?: number }} [options={}]
 */
export async function runHookBenchmarks(options = {}) {
  const runs = Math.max(1, Math.floor(Number(options.runs) || 7));
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-bench-'));
  const homeDir = path.join(tmpRoot, 'home');
  const wsDir = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  const warmIpcPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\burnoff-bench-${process.pid}-${Date.now()}`
      : path.join(tmpRoot, 'bench-daemon.sock');
  const daemon = new BurnoffDaemon({ cwd: wsDir, homeDir, ipcPath: warmIpcPath, idleTimeoutMs: 0 });
  await daemon.listen();

  try {
    const sampleLines = Array.from({ length: 100 }, (_, i) => `export const line_${i} = ${i};`).join('\n');
    fs.writeFileSync(path.join(wsDir, 'src', 'sample.mjs'), `${sampleLines}\n`, 'utf8');

    /** @type {NodeJS.ProcessEnv} */
    const baseEnv = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      BURNOFF_NO_AUTO_DAEMON: '1'
    };
    delete baseEnv.BURNOFF_HOME;
    delete baseEnv.BURNOFF_CLIENT;
    delete baseEnv.BURNOFF_INSPECT_READONLY_TOOLS;

    const agEnv = { ...baseEnv, BURNOFF_CLIENT: 'antigravity' };
    const scenarios = buildColdHookScenarios(wsDir, baseEnv, agEnv);

    const results = scenarios.map((scenario) => {
      // 1 untimed warmup spawn per hook scenario to settle filesystem cache
      runColdHookSpawn(scenario.hook, scenario.payload, scenario.env, wsDir);
      const samples = [];
      for (let i = 0; i < runs; i += 1) {
        samples.push(runColdHookSpawn(scenario.hook, scenario.payload, scenario.env, wsDir));
      }
      return {
        id: scenario.id,
        label: scenario.label,
        stats: summarizeDurationsMs(samples)
      };
    });

    results.push(await runWarmDaemonRpcBenchmark(wsDir, warmIpcPath, runs));

    const cpus = os.cpus();
    return {
      runs,
      environment: {
        platform: os.platform(),
        release: os.release(),
        arch: os.arch(),
        nodeVersion: process.version,
        cpuModel: cpus[0]?.model ? String(cpus[0].model).trim() : 'unknown'
      },
      results
    };
  } finally {
    await daemon.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export function formatBenchmarkMarkdown(report) {
  const { environment: env, runs, results } = report;
  const lines = [
    `OS: ${env.platform} ${env.release} (${env.arch}) | CPU: ${env.cpuModel} | Node: ${env.nodeVersion} | Runs: ${runs}`,
    '',
    '| Scenario | p50 (ms) | p95 (ms) | min (ms) | max (ms) |',
    '| :--- | :---: | :---: | :---: | :---: |'
  ];
  for (const row of results) {
    lines.push(
      `| ${row.label} | ${row.stats.p50Ms.toFixed(1)} | ${row.stats.p95Ms.toFixed(1)} | ${row.stats.minMs.toFixed(1)} | ${row.stats.maxMs.toFixed(1)} |`
    );
  }
  return lines.join('\n');
}

function parseArgs(argv = process.argv.slice(2)) {
  let runs = 7;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--runs' && argv[i + 1]) {
      runs = Math.max(1, Number(argv[++i]) || 7);
    } else if (arg.startsWith('--runs=')) {
      runs = Math.max(1, Number(arg.slice('--runs='.length)) || 7);
    }
  }
  return { runs, json };
}

const isEntry = process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isEntry) {
  const args = parseArgs();
  const report = await runHookBenchmarks({ runs: args.runs });
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatBenchmarkMarkdown(report));
  }
}
