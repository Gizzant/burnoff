/**
 * Regression tests for the pre-launch bug remediation plan (BUG-01 .. BUG-18).
 * BUG-11 (hooks.json packaging) and the BUG-09 whitespace-path cases are covered in
 * test/brand-and-surface.test.mjs and test/antigravity-init.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  canFastAllowBoundedRead,
  normalizePlatformPathKey,
  recordFastBoundedReadSnapshot,
  tryTier1PreToolFastPath
} from '../hooks/hook-io.mjs';
import { executePreToolUseCli } from '../hooks/pre-tool-use.mjs';
import { countChangedLinesForEdit } from '../src/guards/pre-tool-engine.mjs';
import { evaluateDet01GitAndShellSafety } from '../src/guards/shell-guard.mjs';
import { initBurnoff, uninstallBurnoff } from '../src/cli/init.mjs';
import { runDoctor, formatDoctorReport } from '../src/cli/doctor.mjs';
import { runCli } from '../bin/burnoff.mjs';
import { resolveSnoozeTargetClients } from '../src/guards/snooze.mjs';
import { parseSinceOption } from '../src/ci/pr-cost.mjs';
import { valuateCall, valuateBatch } from '../src/config/pricing.mjs';
import { normalizeCacheTokenAccounting } from '../src/config/uncached-attribution.mjs';
import { readBoundedTailUtf8 } from '../src/storage/jsonl-parser.mjs';
import { scanAntigravityHookFailures } from '../src/cli/hook-health.mjs';
import { parseSimpleYaml, clearBurnoffPolicyCache } from '../src/config/policy.mjs';
import { runSessionLifecycleHook } from '../src/guards/session-hook.mjs';
import { BurnoffDaemon } from '../src/ipc/daemon.mjs';
import { tryFastDaemonRpc } from '../src/ipc/fast-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTmp(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function captureIo() {
  const buf = { out: '', err: '' };
  return {
    buf,
    io: {
      stdout: {
        write: (s) => {
          buf.out += String(s);
          return true;
        }
      },
      stderr: {
        write: (s) => {
          buf.err += String(s);
          return true;
        }
      }
    }
  };
}

async function withEnv(vars, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// BUG-01: generated hook shims actually execute the hook (argv[1] is the shim, not the hook)
// ---------------------------------------------------------------------------------------------
test('BUG-01: Claude hook shim runs DET-01 end-to-end (git reset --hard => exit 2)', () => {
  const tmp = makeTmp('burnoff-b01c-');
  try {
    const res = initBurnoff({
      cwd: tmp,
      homeDir: path.join(tmp, 'home'),
      client: 'claude',
      useShim: true,
      safety: 'on',
      packageRoot: REPO_ROOT
    });
    assert.ok(res.shimPath && fs.existsSync(res.shimPath));
    const run = spawnSync(process.execPath, [res.shimPath, 'pre'], {
      cwd: tmp,
      input: JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'b01-claude',
        cwd: tmp,
        tool_name: 'Bash',
        tool_input: { command: 'git reset --hard' }
      }),
      env: { ...process.env, BURNOFF_HOME: path.join(tmp, 'bh'), BURNOFF_IPC_PATH: path.join(tmp, 'no-daemon.sock') },
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(run.status, 2, `stderr: ${run.stderr}`);
    assert.match(run.stderr, /DET-01/);
  } finally {
    rmTmp(tmp);
  }
});

test('BUG-01: Antigravity hook shim runs DET-01 end-to-end (decision: deny, exit 0)', () => {
  const tmp = makeTmp('burnoff-b01a-');
  try {
    const res = initBurnoff({
      cwd: tmp,
      homeDir: path.join(tmp, 'home'),
      client: 'antigravity',
      useShim: true,
      safety: 'on',
      packageRoot: REPO_ROOT
    });
    const command = res.antigravityHooks.PreToolUse[0].hooks[0].command;
    const tokens = command.trim().split(/\s+/);
    const run = spawnSync(tokens[0], tokens.slice(1), {
      shell: false,
      cwd: tmp,
      input: JSON.stringify({
        conversationId: 'b01-ag',
        cwd: tmp,
        toolCall: { name: 'run_command', args: { CommandLine: 'git reset --hard' } }
      }),
      env: { ...process.env, BURNOFF_HOME: path.join(tmp, 'bh'), BURNOFF_IPC_PATH: path.join(tmp, 'no-daemon.sock') },
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(run.status, 0, `stderr: ${run.stderr}`);
    assert.equal(JSON.parse(run.stdout.trim()).decision, 'deny');
  } finally {
    rmTmp(tmp);
  }
});

// ---------------------------------------------------------------------------------------------
// BUG-02: Windows / PowerShell destructive delete forms
// ---------------------------------------------------------------------------------------------
test('BUG-02: recursive+force deletes of src are denied across rm / PowerShell / CMD forms', () => {
  for (const command of [
    'rm -Recurse -Force src',
    'rm -r -fo src',
    'rmdir /s /q src',
    'rd /s /q src',
    'del /s /q src',
    'Remove-Item -Recurse -Force src'
  ]) {
    const res = evaluateDet01GitAndShellSafety({ toolName: 'Bash', command });
    assert.equal(res.triggered, true, `Expected DET-01 to trigger: ${command}`);
    assert.equal(res.decision, 'deny', command);
  }
});

test('BUG-02: CMD switches are not mistaken for the filesystem root and temp/build targets stay allowed', () => {
  for (const command of ['rd /s /q dist', 'del /s /q build-output', 'rm -rf /tmp/burnoff-scratch']) {
    const res = evaluateDet01GitAndShellSafety({ toolName: 'Bash', command });
    assert.notEqual(res.decision, 'deny', `Unexpected deny: ${command}`);
  }
});

// ---------------------------------------------------------------------------------------------
// BUG-03: global Claude install / uninstall / doctor
// ---------------------------------------------------------------------------------------------
test('BUG-03: --client claude --global writes ~/.claude/settings.json, spares the project, and doctor detects it', async () => {
  const tmp = makeTmp('burnoff-b03-');
  const homeDir = path.join(tmp, 'home');
  const cwd = path.join(tmp, 'proj');
  try {
    fs.mkdirSync(path.join(cwd, '.git', 'info'), { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    const excludePath = path.join(cwd, '.git', 'info', 'exclude');
    fs.writeFileSync(excludePath, '# untouched\n', 'utf8');

    const res = initBurnoff({ cwd, homeDir, client: 'claude', global: true, packageRoot: REPO_ROOT });
    const globalSettings = path.join(homeDir, '.claude', 'settings.json');
    assert.equal(res.settingsPath, globalSettings);
    assert.equal(fs.existsSync(globalSettings), true);
    assert.equal(fs.existsSync(path.join(cwd, '.claude', 'settings.local.json')), false);
    assert.equal(fs.readFileSync(excludePath, 'utf8'), '# untouched\n');

    const doc = await runDoctor({ cwd, homeDir, skipDaemonCheck: true });
    assert.equal(doc.hooks.installed, true);
    assert.equal(doc.hooks.scope, 'global');

    const un = uninstallBurnoff({ cwd, homeDir, client: 'claude', global: true });
    assert.equal(un.settingsPath, globalSettings);
    assert.equal(fs.existsSync(globalSettings), false);
    assert.equal(fs.existsSync(path.join(homeDir, '.claude')), true, '~/.claude must never be removed');
    assert.equal(fs.readFileSync(excludePath, 'utf8'), '# untouched\n');
  } finally {
    rmTmp(tmp);
  }
});

// ---------------------------------------------------------------------------------------------
// BUG-04: allow-once / snooze target every wired client
// ---------------------------------------------------------------------------------------------
test('BUG-04: resolveSnoozeTargetClients auto-detects Claude, Antigravity, or both', () => {
  const tmp = makeTmp('burnoff-b04a-');
  const homeDir = path.join(tmp, 'home');
  try {
    const none = path.join(tmp, 'none');
    fs.mkdirSync(none, { recursive: true });
    assert.deepEqual(resolveSnoozeTargetClients('auto', { cwd: none, homeDir }), ['claude-code']);

    const agOnly = path.join(tmp, 'ag');
    fs.mkdirSync(agOnly, { recursive: true });
    initBurnoff({ cwd: agOnly, homeDir, client: 'antigravity', packageRoot: REPO_ROOT });
    assert.deepEqual(resolveSnoozeTargetClients('auto', { cwd: agOnly, homeDir }), ['antigravity']);

    const both = path.join(tmp, 'both');
    fs.mkdirSync(both, { recursive: true });
    initBurnoff({ cwd: both, homeDir, client: 'both', packageRoot: REPO_ROOT });
    assert.deepEqual(resolveSnoozeTargetClients(undefined, { cwd: both, homeDir }), ['claude-code', 'antigravity']);

    assert.deepEqual(resolveSnoozeTargetClients('claude', { cwd: both, homeDir }), ['claude-code']);
    assert.deepEqual(resolveSnoozeTargetClients('ag', { cwd: both, homeDir }), ['antigravity']);
    assert.deepEqual(resolveSnoozeTargetClients('both', { cwd: none, homeDir }), ['claude-code', 'antigravity']);
  } finally {
    rmTmp(tmp);
  }
});

test('BUG-04: allow-once DET-10 / DET-09 write to both stores, list merges, clear sums', async () => {
  const tmp = makeTmp('burnoff-b04b-');
  const homeDir = path.join(tmp, 'home');
  const cwd = path.join(tmp, 'proj');
  try {
    fs.mkdirSync(cwd, { recursive: true });
    const base = ['--cwd', cwd, '--home', homeDir, '--client', 'both', '--json'];

    const grant = captureIo();
    assert.equal(await runCli(['allow-once', 'DET-10', ...base], grant.io), 0, grant.buf.err);
    const granted = JSON.parse(grant.buf.out);
    assert.deepEqual(granted.clients, ['claude-code', 'antigravity']);
    assert.equal(granted.paths.length, 2);
    for (const p of granted.paths) assert.equal(fs.existsSync(p), true, p);

    const grant09 = captureIo();
    assert.equal(await runCli(['snooze', 'DET-09', ...base], grant09.io), 0, grant09.buf.err);

    const list = captureIo();
    assert.equal(await runCli(['allow-once', '--list', ...base], list.io), 0);
    const listed = JSON.parse(list.buf.out);
    assert.equal(listed.count, 4);
    assert.deepEqual([...new Set(listed.snoozes.map((s) => s.client))].sort(), ['antigravity', 'claude-code']);

    const clear = captureIo();
    assert.equal(await runCli(['allow-once', '--clear', ...base], clear.io), 0);
    assert.equal(JSON.parse(clear.buf.out).clearedCount, 4);
  } finally {
    rmTmp(tmp);
  }
});

// ---------------------------------------------------------------------------------------------
// BUG-05: cache-write valuation
// ---------------------------------------------------------------------------------------------
test('BUG-05: cache writes carry full base-equivalent weight; surcharge is only the premium', () => {
  const val = valuateCall({
    model: 'claude-sonnet-4-6',
    uncachedTokens: 0,
    cacheCreationTokens: 1_000_000,
    outputTokens: 0,
    timestampMs: Date.parse('2026-11-27T11:59:00Z')
  });
  const { card } = val;
  assert.ok(card.inputPer1M > 0 && card.write5mPer1M >= card.inputPer1M);
  assert.ok(Math.abs(val.write5mTokens - 1_000_000) < 1);
  assert.ok(Math.abs(val.cacheWriteTotalUsd - card.write5mPer1M) < 1e-9);
  assert.ok(Math.abs(val.cacheWriteSurchargeUsd - (card.write5mPer1M - card.inputPer1M)) < 1e-9);
  assert.ok(Math.abs(val.totalEstimatedUsd - val.cacheWriteTotalUsd) < 1e-9);
  assert.ok(
    Math.abs(val.uncachedEquivalentInputUnits - (1_000_000 * card.write5mPer1M) / card.inputPer1M) < 1,
    `got ${val.uncachedEquivalentInputUnits}`
  );

  const batch = valuateBatch([
    {
      model: 'claude-sonnet-4-6',
      uncachedTokens: 0,
      cacheCreationTokens: 1_000_000,
      outputTokens: 0,
      timestampMs: Date.parse('2026-11-27T11:59:00Z')
    }
  ]);
  assert.ok(Math.abs(batch.cacheWriteTotalUsd - card.write5mPer1M) < 0.01);
  assert.ok(batch.cacheWriteSurchargeUsd < batch.cacheWriteTotalUsd);
  assert.ok(Math.abs(batch.totalEstimatedUsd - batch.cacheWriteTotalUsd) < 0.01);
});

// ---------------------------------------------------------------------------------------------
// BUG-06: export --since / --base / --format
// ---------------------------------------------------------------------------------------------
test('BUG-06: parseSinceOption handles durations, ISO dates, and rejects garbage', () => {
  const now = Date.parse('2026-11-28T12:00:00Z');
  const rel = parseSinceOption('7d', now);
  assert.equal(rel.kind, 'time');
  assert.equal(rel.sinceMs, now - 7 * 86_400_000);
  assert.equal(parseSinceOption('12h', now).sinceMs, now - 12 * 3_600_000);
  assert.equal(parseSinceOption('2026-11-20', now).sinceIso, '2026-11-20T00:00:00.000Z');
  assert.equal(parseSinceOption('', now).kind, 'none');
  assert.equal(parseSinceOption('banana', now, { cwd: REPO_ROOT }).kind, 'invalid');
});

test('BUG-06: burnoff export honors --since windows, --format csv, and fails cleanly on bad input', async () => {
  const tmp = makeTmp('burnoff-b06-');
  const homeDir = path.join(tmp, 'home');
  try {
    fs.mkdirSync(homeDir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: tmp });
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t.t', 'commit', '--allow-empty', '-q', '-m', 'init'],
      { cwd: tmp }
    );
    const base = ['export', '--cwd', tmp, '--home', homeDir, '--client', 'claude'];

    for (const since of ['7d', '2020-01-01']) {
      const ok = captureIo();
      assert.equal(await runCli([...base, '--since', since], ok.io), 0, ok.buf.err);
      const report = JSON.parse(ok.buf.out);
      assert.equal(report.format, 'burnoff-pr-attribution/v1');
      assert.ok(typeof report.since === 'string' && report.since.endsWith('Z'));
    }

    const csv = captureIo();
    assert.equal(await runCli([...base, '--since', '7d', '--format', 'csv'], csv.io), 0, csv.buf.err);
    assert.match(csv.buf.out.split('\n')[0], /^row_type,/);
    assert.match(csv.buf.out, /\nsummary,/);

    const badSince = captureIo();
    assert.equal(await runCli([...base, '--since', 'banana'], badSince.io), 1);
    assert.match(badSince.buf.err, /Invalid --since/);

    const badBase = captureIo();
    assert.equal(
      await runCli([...base, '--base', 'no-such-ref-xyz'], badBase.io),
      1,
      'must not silently fall back to recent commits'
    );
    assert.equal(badBase.buf.out, '');

    const badFormat = captureIo();
    assert.equal(await runCli([...base, '--format', 'xml'], badFormat.io), 1);
  } finally {
    rmTmp(tmp);
  }
});

// ---------------------------------------------------------------------------------------------
// BUG-07: lost updates on the Tier-1 discovery counter
// ---------------------------------------------------------------------------------------------
test('BUG-07: parallel Grep/Glob fast-path calls never lose discovery-counter increments', async () => {
  const tmp = makeTmp('burnoff-b07-');
  try {
    const breakerPath = path.join(tmp, 'burnoff_breaker_state_conc.json');
    const script = path.join(tmp, 'fire.mjs');
    fs.writeFileSync(
      script,
      `import { tryTier1PreToolFastPath } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'hooks', 'hook-io.mjs')).href)};
const [cwd, breakerStatePath, tool] = process.argv.slice(2);
tryTier1PreToolFastPath(
  { tool_name: tool, session_id: 'conc', cwd, tool_input: { pattern: 'needle' } },
  { breakerStatePath, explorationBudgetCalls: 1000, homeDir: cwd }
);
`,
      'utf8'
    );
    const runs = 12;
    await Promise.all(
      Array.from(
        { length: runs },
        (_, i) =>
          new Promise((resolve, reject) => {
            const child = spawn(process.execPath, [script, tmp, breakerPath, i % 2 ? 'Glob' : 'Grep'], {
              windowsHide: true,
              stdio: 'ignore'
            });
            child.on('error', reject);
            child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`child exit ${code}`))));
          })
      )
    );
    const snap = JSON.parse(fs.readFileSync(breakerPath, 'utf8'));
    assert.equal(snap.discoveryCallsTotal, runs);
    assert.equal(snap.discoveryCallsSinceLastMutation, runs);
  } finally {
    rmTmp(tmp);
  }
});

test('BUG-07: budget exhaustion falls through to the core engine (returns null)', () => {
  const tmp = makeTmp('burnoff-b07b-');
  try {
    const breakerPath = path.join(tmp, 'b.json');
    fs.writeFileSync(
      breakerPath,
      JSON.stringify({ discoveryCallsSinceLastMutation: 9, discoveryCallsTotal: 9 }),
      'utf8'
    );
    const res = tryTier1PreToolFastPath(
      { tool_name: 'Grep', session_id: 's', cwd: tmp, tool_input: { pattern: 'x' } },
      { breakerStatePath: breakerPath, explorationBudgetCalls: 10, homeDir: tmp }
    );
    assert.equal(res, null);
  } finally {
    rmTmp(tmp);
  }
});

// ---------------------------------------------------------------------------------------------
// BUG-09: doctor probes Antigravity hooks from the workspace root
// ---------------------------------------------------------------------------------------------
test('BUG-09: doctor catches commands that only resolve relative to .agents/', async () => {
  const tmp = makeTmp('burnoff-b09-');
  const homeDir = path.join(tmp, 'home');
  const cwd = path.join(tmp, 'proj');
  try {
    fs.mkdirSync(cwd, { recursive: true });
    const res = initBurnoff({ cwd, homeDir, client: 'antigravity', useShim: true, packageRoot: REPO_ROOT });
    const good = await runDoctor({ cwd, homeDir, skipDaemonCheck: true });
    assert.equal(good.antigravityHooks.healthCheck.ok, true, good.antigravityHooks.healthCheck.error);

    const written = JSON.parse(fs.readFileSync(res.antigravityHooksPath, 'utf8'));
    written.burnoff.PreToolUse[0].hooks[0].command = 'node ../.burnoff/hook-shim.mjs pre';
    written.burnoff.PostToolUse[0].hooks[0].command = 'node ../.burnoff/hook-shim.mjs post';
    fs.writeFileSync(res.antigravityHooksPath, JSON.stringify(written, null, 2), 'utf8');
    const bad = await runDoctor({ cwd, homeDir, skipDaemonCheck: true });
    assert.equal(bad.antigravityHooks.healthCheck.ok, false);
  } finally {
    rmTmp(tmp);
  }
});

// ---------------------------------------------------------------------------------------------
// BUG-10: bounded-read fast path records snapshots and keeps case on POSIX
// ---------------------------------------------------------------------------------------------
test('BUG-10: fast-allowed bounded reads are recorded so overlapping re-reads reach the core engine', () => {
  const tmp = makeTmp('burnoff-b10-');
  try {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'src', 'Mixed.mjs'),
      Array.from({ length: 300 }, (_, i) => `// line ${i + 1}`).join('\n'),
      'utf8'
    );
    const read = (offset, limit) => ({
      tool_name: 'Read',
      session_id: 'b10',
      tool_input: { file_path: 'src/Mixed.mjs', offset, limit }
    });
    const opts = { cwd: tmp, homeDir: tmp };

    assert.equal(canFastAllowBoundedRead(read(1, 50), opts), true);
    assert.equal(recordFastBoundedReadSnapshot(read(1, 50), { ...opts, client: 'claude-code' }), true);

    const snapPath = path.join(tmp, '.claude', 'cache', 'read_snapshots_b10.json');
    const store = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
    const key = normalizePlatformPathKey(path.join(tmp, 'src', 'Mixed.mjs'));
    assert.deepEqual(store.__readIntervals[key].intervals, [[1, 50]]);

    assert.equal(canFastAllowBoundedRead(read(1, 50), opts), false, 'identical re-read must reach DET-06');
    assert.equal(canFastAllowBoundedRead(read(100, 20), opts), true, 'disjoint range may still fast-allow');

    assert.equal(
      canFastAllowBoundedRead(
        { ...read(1, 20), tool_input: { file_path: 'src/missing.mjs', offset: 1, limit: 20 } },
        opts
      ),
      false
    );
  } finally {
    rmTmp(tmp);
  }
});

test('BUG-10: normalizePlatformPathKey only case-folds on Windows', () => {
  const key = normalizePlatformPathKey('C:\\Repo\\Src\\Config.js');
  assert.equal(key, process.platform === 'win32' ? 'c:/repo/src/config.js' : 'C:/Repo/Src/Config.js');
});

// ---------------------------------------------------------------------------------------------
// BUG-12: OpenAI inclusive token accounting
// ---------------------------------------------------------------------------------------------
test('BUG-12: OpenAI prompt_tokens/cached_tokens payloads are treated as inclusive', () => {
  const flat = normalizeCacheTokenAccounting({ prompt_tokens: 10_000, cached_tokens: 8_000 });
  assert.equal(flat.accounting, 'openai_inclusive');
  assert.equal(flat.freshInputTokens, 2_000);
  assert.equal(flat.cacheRead, 8_000);
  assert.equal(flat.hitRate, 0.8);

  const nested = normalizeCacheTokenAccounting({
    prompt_tokens: 10_000,
    prompt_tokens_details: { cached_tokens: 8_000 }
  });
  assert.equal(nested.freshInputTokens, 2_000);
  assert.equal(nested.hitRate, 0.8);

  const responses = normalizeCacheTokenAccounting({
    input_tokens: 5_000,
    input_tokens_details: { cached_tokens: 1_000 }
  });
  assert.equal(responses.freshInputTokens, 4_000);
  assert.equal(responses.totalPrompt, 5_000);

  const anthropic = normalizeCacheTokenAccounting({ input_tokens: 100, cache_read_input_tokens: 900 });
  assert.notEqual(anthropic.accounting, 'openai_inclusive');
});

// ---------------------------------------------------------------------------------------------
// BUG-13: Antigravity 2.0 edit accounting
// ---------------------------------------------------------------------------------------------
test('BUG-13: countChangedLinesForEdit understands Antigravity 2.0 keys and ignores look-alike tool names', () => {
  assert.equal(countChangedLinesForEdit('edit_file', { Target: 'a\nb\nc', Replacement: 'x' }), 3);
  assert.equal(countChangedLinesForEdit('write_file', { Content: 'a\nb\nc\nd' }), 4);
  assert.equal(countChangedLinesForEdit('Edit', { old_string: 'a', new_string: 'a\nb' }), 2);
  assert.equal(
    countChangedLinesForEdit('multi_replace_file_content', {
      ReplacementChunks: [
        { Target: 'a\nb', Replacement: 'c' },
        { TargetContent: 'd', ReplacementContent: 'e\nf\ng' }
      ]
    }),
    5
  );
  assert.equal(countChangedLinesForEdit('CustomEditHelper', { Target: 'a\nb', Replacement: 'c' }), 0);
  assert.equal(countChangedLinesForEdit('EditorLauncher', { old_string: 'a\nb' }), 0);
  assert.equal(countChangedLinesForEdit('overwrite_file_content', { Content: 'a\nb' }), 0);
});

// ---------------------------------------------------------------------------------------------
// BUG-14: warm daemon is reached when the process cwd differs from the Antigravity workspace
// ---------------------------------------------------------------------------------------------
test('BUG-14: daemon RPC derives its pipe from event.workspacePaths[0] rather than process.cwd()', async () => {
  const tmp = makeTmp('burnoff-b14-');
  const homeDir = path.join(tmp, 'home');
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  assert.notEqual(path.resolve(process.cwd()), path.resolve(ws));
  const daemon = new BurnoffDaemon({ cwd: ws, homeDir });
  await daemon.listen();
  try {
    const res = await tryFastDaemonRpc(
      'hook.preToolUse',
      {
        client: 'antigravity',
        event: {
          conversationId: 'b14',
          workspacePaths: [ws],
          toolCall: { name: 'run_command', args: { CommandLine: 'git push --force origin main' } }
        }
      },
      { homeDir }
    );
    assert.ok(res, 'warm daemon must be reachable via workspacePaths[0]');
    assert.equal(res.fullVerdict, true);
  } finally {
    await daemon.close?.();
    rmTmp(tmp);
  }
});

// ---------------------------------------------------------------------------------------------
// BUG-15: bounded tail reads and SQLite busy_timeout
// ---------------------------------------------------------------------------------------------
test('BUG-15: readBoundedTailUtf8 returns only whole lines from the tail window', () => {
  const tmp = makeTmp('burnoff-b15-');
  try {
    const file = path.join(tmp, 'big.jsonl');
    const lines = Array.from({ length: 200 }, (_, i) => `line-${String(i + 1).padStart(3, '0')}`);
    fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');

    const tail = readBoundedTailUtf8(file, 100).split('\n').filter(Boolean);
    assert.ok(tail.length > 0 && tail.length < 20);
    assert.equal(tail[tail.length - 1], 'line-200');
    assert.ok(
      tail.every((l) => /^line-\d{3}$/.test(l)),
      'first partial line must be dropped'
    );
    assert.equal(readBoundedTailUtf8(file, 0).split('\n').filter(Boolean).length, 200);
    assert.equal(readBoundedTailUtf8(file, 10_000_000).split('\n').filter(Boolean).length, 200);
  } finally {
    rmTmp(tmp);
  }
});

test('BUG-15: read-only Antigravity DBs get PRAGMA busy_timeout = 3000', () => {
  const tmp = makeTmp('burnoff-b15db-');
  try {
    fs.writeFileSync(path.join(tmp, 'conv.db'), '', 'utf8');
    const execCalls = [];
    class MockDb {
      constructor(file, opts) {
        this.opts = opts;
      }
      exec(sql) {
        execCalls.push(sql);
      }
      prepare() {
        return { all: () => [] };
      }
      close() {}
    }
    const out = scanAntigravityHookFailures({ dir: tmp, DatabaseSyncClass: MockDb });
    assert.equal(out.databases, 1);
    assert.ok(execCalls.includes('PRAGMA busy_timeout = 3000;'));
  } finally {
    rmTmp(tmp);
  }
});

// ---------------------------------------------------------------------------------------------
// BUG-16: YAML policy parsing and parse-error visibility
// ---------------------------------------------------------------------------------------------
test('BUG-16: zero-indent block lists stay attached and siblings still close them', () => {
  const parsed = parseSimpleYaml(
    'guards:\n  secretAllow:\n  - "foo.txt"\n  - bar.txt\n  mode: guard\nreadClamp:\n  neverClampExt:\n    - md\n'
  );
  assert.deepEqual(parsed.guards.secretAllow, ['foo.txt', 'bar.txt']);
  assert.equal(parsed.guards.mode, 'guard');
  assert.deepEqual(parsed.readClamp.neverClampExt, ['md']);

  const rootLevel = parseSimpleYaml('secretAllow:\n- "a.txt"\nnext: 1\n');
  assert.deepEqual(rootLevel.secretAllow, ['a.txt']);
  assert.equal(rootLevel.next, 1);
});

test('BUG-16: inline lists respect quoted commas', () => {
  const parsed = parseSimpleYaml('guards:\n  secretAllow: ["a,b", \'c,d\', plain, "e"]\n');
  assert.deepEqual(parsed.guards.secretAllow, ['a,b', 'c,d', 'plain', 'e']);
});

test('BUG-16: malformed .burnoff.yaml is surfaced by SessionStart and doctor', async () => {
  const tmp = makeTmp('burnoff-b16-');
  const homeDir = path.join(tmp, 'home');
  const cwd = path.join(tmp, 'proj');
  try {
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(path.join(cwd, '.burnoff.yaml'), 'guards:\n\tmode: strict\n', 'utf8');
    clearBurnoffPolicyCache();

    await withEnv({ BURNOFF_HOME: path.join(homeDir, '.burnoff') }, async () => {
      const res = runSessionLifecycleHook(
        { hook_event_name: 'SessionStart', session_id: 'b16', cwd, source: 'startup' },
        { homeDir }
      );
      assert.match(res.systemMessage || '', /\[Burnoff Policy Warning\]/);
      assert.match(res.stderr || '', /\[Burnoff Policy Warning\]/);
    });

    const doc = await runDoctor({ cwd, homeDir, skipDaemonCheck: true });
    assert.equal(doc.policy.parseError, true);
    assert.match(formatDoctorReport(doc), /Policy parse error: .*tab/i);
  } finally {
    clearBurnoffPolicyCache();
    rmTmp(tmp);
  }
});

// ---------------------------------------------------------------------------------------------
// BUG-17: Antigravity fail-closed mode
// ---------------------------------------------------------------------------------------------
test('BUG-17: BURNOFF_PRETOOL_FAIL_MODE=closed emits an Antigravity JSON deny with exit 0 on internal faults', async () => {
  const tmp = makeTmp('burnoff-b17-');
  try {
    const payload = {
      conversationId: 'b17',
      cwd: tmp,
      toolCall: { name: 'run_command', args: { CommandLine: 'echo hi' } }
    };
    const run = async (failMode) => {
      let stdout = '';
      let stderr = '';
      let exitCode = null;
      await withEnv({ BURNOFF_PRETOOL_FAIL_MODE: failMode }, () =>
        executePreToolUseCli({
          readPayload: async () => payload,
          runHook: () => {
            throw new Error('boom');
          },
          tracePath: path.join(tmp, 'trace.jsonl'),
          ioOverride: {
            stdoutWrite: (s) => {
              stdout += s;
            },
            stderrWrite: (s) => {
              stderr += s;
            },
            exitFn: (code) => {
              exitCode = code;
            }
          }
        })
      );
      return { stdout, stderr, exitCode };
    };

    const closed = await run('closed');
    assert.equal(closed.exitCode, 0);
    const parsed = JSON.parse(closed.stdout.trim());
    assert.equal(parsed.decision, 'deny');
    assert.match(parsed.reason, /Burnoff Fail-Closed/);
    assert.match(closed.stderr, /boom/);

    const open = await run(undefined);
    assert.equal(open.exitCode, 0);
    assert.notEqual(JSON.parse(open.stdout.trim()).decision, 'deny');
  } finally {
    rmTmp(tmp);
  }
});

// ---------------------------------------------------------------------------------------------
// BUG-18 / Rank 2: pricing.mjs has zero unverified TODO(verify) entries
// ---------------------------------------------------------------------------------------------
test('Rank 2: pricing.mjs contains zero TODO(verify) entries', () => {
  const pricingSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'config', 'pricing.mjs'), 'utf8');
  assert.equal(/TODO\s*\(verify\)/i.test(pricingSrc), false);
});
