import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { buildClaudeHooksConfig, initBurnoff, planAntigravityShim, uninstallBurnoff } from '../src/cli/init.mjs';
import { runDoctor } from '../src/cli/doctor.mjs';
import { maybeSpawnAutoDaemon } from '../src/ipc/fast-client.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { runSessionLifecycleHook } from '../src/guards/session-hook.mjs';
import { acquireScopeLock, readActiveScopeLocks } from '../src/guards/loop-breaker.mjs';
import { grantAskSnoozeAtomicSync, setWorkspacePauseAtomicSync } from '../src/guards/snooze.mjs';
import { formatCompactionBatonContext, writeCompactionBatonAtomicSync } from '../src/guards/compaction-baton.mjs';
import { buildPrSummary, readPrSummary, writePrSummary } from '../src/ci/pr-summary.mjs';
import { evaluateCiBudgetGate } from '../src/ci/ci-gate.mjs';
import { BURNOFF_LOCAL_PATHS_MANIFEST } from '../src/config/local-paths-manifest.mjs';
import { DEFAULT_POLICY } from '../src/config/policy.mjs';
import { runCli } from '../bin/burnoff.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTmpDir(t, prefix = 'burnoff-v211-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeCapture() {
  let buf = '';
  return {
    stream: {
      write(chunk) {
        buf += String(chunk);
      }
    },
    read() {
      return buf;
    }
  };
}

function initTempGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@burnoff.local'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Burnoff Test'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'app.mjs'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', 'app.mjs'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

function makeFakeReport(cwd, headSha) {
  return {
    ok: true,
    base: 'main',
    head: 'HEAD',
    headSha,
    generatedAt: new Date().toISOString(),
    fallbackUsed: false,
    summary: {
      sessionCount: 1,
      totalCommits: 1,
      totalFilesChanged: 1,
      totalAdditions: 5,
      totalDeletions: 0,
      totalLoc: 5,
      totalInputTokens: 1000,
      totalCacheWriteTokens: 0,
      totalCacheReadTokens: 2000,
      totalOutputTokens: 300,
      totalTokens: 3300,
      cacheHitPct: 67,
      estimatedCostUsd: 0.05,
      estimatedSavedUsd: 0.02,
      wasteRatioBasis: 'actionable',
      grossWasteTokens: 100,
      grossWasteRatioPct: 5,
      excludedUpstreamTokens: 0,
      excludedUpstreamSharePct: 0,
      actionableWasteTokens: 100,
      actionableWasteRatioPct: 5,
      estimatedWasteTokens: 100,
      wasteRatioPct: 5,
      ring0Violations: 0
    },
    notices: [],
    commits: [{ sha: headSha, shortSha: headSha.slice(0, 7), subject: 'feat: work', estimatedCostUsd: 0.05 }],
    topCostFiles: [{ filePath: 'app.mjs', additions: 5, deletions: 0, attributedTokens: 3300, estimatedCostUsd: 0.05 }]
  };
}

test('BUG-19: planAntigravityShim & initBurnoff emit absolute space-free commands on /mnt, /workspaces, /sessions, and spaced paths', (t) => {
  for (const wsPath of ['/workspaces/demo-repo', '/mnt/c/dev/demo-repo', '/sessions/abc123/repo']) {
    const plan = planAntigravityShim({
      cwd: wsPath,
      homeDir: '/home/dev',
      pkgRoot: '/opt/burnoff',
      useShim: true
    });
    assert.equal(plan.relativeShim, null);
    assert.ok(path.posix.isAbsolute(plan.shimPath) || path.win32.isAbsolute(plan.shimPath));
    assert.equal(/\s/.test(plan.shimPath), false);
    assert.equal(plan.shimPath.includes('.agents'), false);
  }

  const base = makeTmpDir(t, 'burnoff-b19-');
  const ws = path.join(base, 'ws with spaces');
  const home = path.join(base, 'home with spaces');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const initRes = initBurnoff({ cwd: ws, homeDir: home, client: 'antigravity', useShim: true });
  assert.ok(initRes.antigravityHooksPath);
  const hooksDoc = JSON.parse(fs.readFileSync(initRes.antigravityHooksPath, 'utf8'));
  const preCmd = hooksDoc.burnoff.PreToolUse[0].hooks[0].command;
  const cmdTokens = preCmd.trim().split(/\s+/);
  assert.equal(cmdTokens.length, 3, `Expected 3 space-free tokens, got: ${preCmd}`);
  assert.match(cmdTokens[0], /^(?:[^\s]*\/)?node(?:\.exe)?$/i);
  assert.equal(cmdTokens[2], 'pre');
  const scriptPath = cmdTokens[1];
  t.after(() => fs.rmSync(scriptPath, { force: true }));
  assert.equal(path.isAbsolute(scriptPath), true);

  for (const execCwd of [ws, path.join(ws, '.agents')]) {
    const probe = spawnSync(cmdTokens[0], [scriptPath, 'pre'], {
      cwd: execCwd,
      input: JSON.stringify({
        conversationId: 'b19-probe',
        cwd: ws,
        toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'rm -rf src' } }
      }),
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(probe.status, 0);
    const out = JSON.parse(probe.stdout.trim());
    assert.equal(out.decision, 'deny');
  }
});

test('BUG-20: DET-20 scope-lock conflict asks by default, respects strict-deny, pause, allow-once, and releases on PermissionDenied/Stop/SubagentStop', (t) => {
  const dir = makeTmpDir(t, 'burnoff-b20-');
  const targetFile = path.join(dir, 'src', 'index.mjs');
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.writeFileSync(targetFile, 'export const x = 1;\n', 'utf8');

  const acq = acquireScopeLock({ ownerId: 'sub-worker', scopes: ['src/index.mjs'] }, { cwd: dir });
  assert.equal(acq.acquired, true);
  assert.ok(readActiveScopeLocks({ cwd: dir }).locks.length >= 1);

  const askRes = runPreToolUseHook(
    {
      hook_event_name: 'PreToolUse',
      session_id: 'main-s',
      cwd: dir,
      tool_name: 'Edit',
      tool_input: { file_path: targetFile }
    },
    { cwd: dir, persistState: true, scopeLockOwnerId: 'main-agent' }
  );
  assert.equal(askRes.exitCode, 0);
  assert.equal(askRes.verdict.decision, 'ask');

  const strictRes = runPreToolUseHook(
    {
      hook_event_name: 'PreToolUse',
      session_id: 'main-s',
      cwd: dir,
      tool_name: 'Edit',
      tool_input: { file_path: targetFile }
    },
    { cwd: dir, persistState: false, scopeLockOwnerId: 'main-agent', scopeLockStrictDeny: true }
  );
  assert.equal(strictRes.exitCode, 2);

  // allow-once DET-20 lifts conflict for main agent without pausing other guards
  grantAskSnoozeAtomicSync({ sessionId: 'main-s', detectorId: 'DET-20', count: 1 }, { cwd: dir, homeDir: dir });
  const allowedOnce = runPreToolUseHook(
    {
      hook_event_name: 'PreToolUse',
      session_id: 'main-s',
      cwd: dir,
      tool_name: 'Edit',
      tool_input: { file_path: targetFile }
    },
    { cwd: dir, homeDir: dir, persistState: true, scopeLockOwnerId: 'main-agent' }
  );
  assert.equal(allowedOnce.verdict.decision, 'allow');

  // pause also lifts DET-20 scope lock ask
  setWorkspacePauseAtomicSync({ durationMs: 60_000 }, { cwd: dir, homeDir: dir });
  const pausedRes = runPreToolUseHook(
    {
      hook_event_name: 'PreToolUse',
      session_id: 'main-s',
      cwd: dir,
      tool_name: 'Edit',
      tool_input: { file_path: targetFile }
    },
    { cwd: dir, homeDir: dir, persistState: true, scopeLockOwnerId: 'main-agent' }
  );
  assert.equal(pausedRes.verdict.decision, 'allow');

  // PermissionDenied releases scoped lock
  runSessionLifecycleHook(
    {
      hook_event_name: 'PermissionDenied',
      session_id: 'sub-worker',
      cwd: dir,
      tool_input: { file_path: targetFile }
    },
    { cwd: dir, homeDir: dir }
  );
  assert.equal(readActiveScopeLocks({ cwd: dir }).locks.length, 0);

  // Re-acquire and verify SubagentStop + Stop release
  acquireScopeLock({ ownerId: 'sub-2', scopes: ['src/index.mjs'] }, { cwd: dir });
  runSessionLifecycleHook({ hook_event_name: 'SubagentStop', agent_id: 'sub-2', cwd: dir }, { cwd: dir, homeDir: dir });
  assert.equal(readActiveScopeLocks({ cwd: dir }).locks.length, 0);

  acquireScopeLock({ ownerId: 'sess-3', scopes: ['src/index.mjs'] }, { cwd: dir });
  runSessionLifecycleHook({ hook_event_name: 'Stop', session_id: 'sess-3', cwd: dir }, { cwd: dir, homeDir: dir });
  assert.equal(readActiveScopeLocks({ cwd: dir }).locks.length, 0);
});

test('BUG-21: shim falls back when primary package disappears and doctor FAILs on missing hook targets', async (t) => {
  const dir = makeTmpDir(t, 'burnoff-b21-');
  const fakePkgA = path.join(dir, 'npx-cache', 'burnoff');
  const fakeGlobalNodeModules = path.join(dir, 'global_node_modules');
  const fallbackPkg = path.join(fakeGlobalNodeModules, 'burnoff');
  fs.mkdirSync(path.join(fakePkgA, 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(fallbackPkg, 'hooks'), { recursive: true });
  const markerFile = path.join(dir, 'fallback-ran.txt');
  fs.writeFileSync(path.join(fakePkgA, 'hooks', 'pre-tool-use.mjs'), 'export {};\n', 'utf8');
  fs.writeFileSync(
    path.join(fallbackPkg, 'hooks', 'pre-tool-use.mjs'),
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(markerFile)}, 'ok', 'utf8');\n`,
    'utf8'
  );

  const ws = path.join(dir, 'repo');
  fs.mkdirSync(ws, { recursive: true });
  initBurnoff({ cwd: ws, homeDir: dir, useShim: true, packageRoot: fakePkgA });
  const shimPath = path.join(ws, '.claude', 'burnoff-hook-shim.mjs');
  let shimSrc = fs.readFileSync(shimPath, 'utf8');
  // Delete primary package (simulating npx cache eviction) and point NODE_PATH to deterministic global modules
  fs.rmSync(fakePkgA, { recursive: true, force: true });
  const runFallback = spawnSync(process.execPath, [shimPath, 'pre-tool-use.mjs'], {
    cwd: ws,
    env: { ...process.env, NODE_PATH: fakeGlobalNodeModules },
    encoding: 'utf8',
    windowsHide: true
  });
  assert.equal(runFallback.status, 0);
  assert.equal(fs.readFileSync(markerFile, 'utf8'), 'ok');
  assert.ok(shimSrc.includes('globalNodeModules'));

  // Doctor reports FAIL when wired hook target is removed on disk
  fs.unlinkSync(shimPath);
  const doc = await runDoctor({ cwd: ws, homeDir: dir, skipDaemonCheck: true, skipHookHealth: true });
  assert.equal(doc.ok, false);
  assert.equal(doc.status, 'FAIL');
  assert.equal(doc.hooks.targetHealth.ok, false);
});

test('BUG-22: Claude <2.1.332 omits PreSkillShellCommand cleanly, strips stale Burnoff optional entries, and doctor warns on mismatch', async (t) => {
  const defaultCfg = buildClaudeHooksConfig();
  assert.deepEqual(Object.keys(defaultCfg).sort(), [
    'PermissionDenied',
    'PostToolUse',
    'PostToolUseFailure',
    'PreCompact',
    'PreToolUse',
    'SessionStart',
    'Stop',
    'SubagentStop'
  ]);

  const dir = makeTmpDir(t, 'burnoff-b22-');
  const settingsPath = path.join(dir, '.claude', 'settings.local.json');
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  // Simulate an older v2.1.0 install + a user hook on PreSkillShellCommand
  initBurnoff({ cwd: dir, homeDir: dir, useShim: false, claudeVersion: '2.1.332' });
  const preExisting = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  preExisting.hooks.PreSkillShellCommand.unshift({ hooks: [{ type: 'command', command: 'echo user-kept' }] });
  fs.writeFileSync(settingsPath, JSON.stringify(preExisting, null, 2), 'utf8');

  // Re-init on Claude 2.1.331 strips Burnoff PreSkillShellCommand while preserving user hook
  initBurnoff({ cwd: dir, homeDir: dir, useShim: false, claudeVersion: '2.1.331' });
  const updated = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.equal(updated.hooks.PreSkillShellCommand.length, 1);
  assert.equal(updated.hooks.PreSkillShellCommand[0].hooks[0].command, 'echo user-kept');

  // If Burnoff PreSkillShellCommand IS wired on Claude 2.1.331, doctor warns
  initBurnoff({ cwd: dir, homeDir: dir, useShim: false, claudeVersion: '2.1.332' });
  const doc = await runDoctor({
    cwd: dir,
    homeDir: dir,
    claudeVersion: '2.1.331',
    skipDaemonCheck: true,
    skipHookHealth: true
  });
  assert.equal(doc.hooks.preSkillShellHook, true);
  assert.match(String(doc.hooks.preSkillShellVersionWarning || ''), /2\.1\.332/);
  assert.equal(doc.status, 'WARN');
});

test('BUG-23 & BUG-32: BURNOFF_LOCAL_PATHS_MANIFEST, README.md, and SECURITY.md claims match actual behavior', (t) => {
  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const security = fs.readFileSync(path.join(REPO_ROOT, 'SECURITY.md'), 'utf8');
  assert.ok(BURNOFF_LOCAL_PATHS_MANIFEST.length >= 16);
  for (const entry of BURNOFF_LOCAL_PATHS_MANIFEST) {
    assert.ok(readme.includes(entry.path), `README.md missing manifest path: ${entry.path}`);
    assert.ok(security.includes(entry.path), `SECURITY.md missing manifest path: ${entry.path}`);
  }

  // Claim 1: .agents/hooks.json is git-excluded via .git/info/exclude (both antigravity-only and --client both),
  // while leaving sibling .agents/skills/ team files unignored.
  const dir = makeTmpDir(t, 'burnoff-b32-');
  const repoAg = path.join(dir, 'repo-ag');
  initTempGitRepo(repoAg);
  fs.mkdirSync(path.join(repoAg, '.agents', 'skills'), { recursive: true });
  fs.writeFileSync(path.join(repoAg, '.agents', 'skills', 'demo.md'), '# skill\n', 'utf8');
  initBurnoff({ cwd: repoAg, homeDir: dir, client: 'antigravity', useShim: false, packageRoot: REPO_ROOT });
  const agIgnoreCheck = spawnSync('git', ['check-ignore', '.agents/hooks.json'], { cwd: repoAg, encoding: 'utf8' });
  assert.equal(agIgnoreCheck.status, 0, '.agents/hooks.json must be git-excluded');
  const agSkillCheck = spawnSync('git', ['check-ignore', '.agents/skills/demo.md'], { cwd: repoAg, encoding: 'utf8' });
  assert.notEqual(agSkillCheck.status, 0, '.agents/skills/demo.md must remain committable');

  const repoBoth = path.join(dir, 'repo-both');
  initTempGitRepo(repoBoth);
  initBurnoff({
    cwd: repoBoth,
    homeDir: dir,
    client: 'both',
    useShim: false,
    packageRoot: REPO_ROOT,
    claudeVersion: '2.1.332'
  });
  assert.equal(
    spawnSync('git', ['check-ignore', '.claude/settings.local.json'], { cwd: repoBoth, encoding: 'utf8' }).status,
    0
  );
  assert.equal(spawnSync('git', ['check-ignore', '.agents/hooks.json'], { cwd: repoBoth, encoding: 'utf8' }).status, 0);

  // Claim 2: FTS5 retention matches DEFAULT_POLICY.postTool.retentionDays (30 days, not 14).
  const expectedDays = Number(DEFAULT_POLICY.postTool.retentionDays);
  assert.equal(expectedDays, 30);
  const ftsEntry = BURNOFF_LOCAL_PATHS_MANIFEST.find((e) => e.path.includes('tool_logs_fts5.db'));
  assert.ok(ftsEntry);
  assert.ok(
    ftsEntry.retention.includes(`${expectedDays}-day TTL`),
    `Manifest FTS5 retention mismatch: ${ftsEntry.retention}`
  );
  assert.equal(/14-day TTL/i.test(ftsEntry.retention), false);
  const readmeFtsLine = readme.split(/\r?\n/).find((l) => l.includes('tool_logs_fts5.db')) || '';
  const securityFtsLine = security.split(/\r?\n/).find((l) => l.includes('tool_logs_fts5.db')) || '';
  assert.ok(readmeFtsLine.includes(`${expectedDays}-day TTL`), `README FTS5 line mismatch: ${readmeFtsLine}`);
  assert.ok(securityFtsLine.includes(`${expectedDays}-day TTL`), `SECURITY FTS5 line mismatch: ${securityFtsLine}`);
  assert.equal(/14-day TTL/i.test(readmeFtsLine), false);
  assert.equal(/14-day TTL/i.test(securityFtsLine), false);

  // Claim 3: Scope-lock release docs match wired hook events (PostToolUse / PostToolUseFailure / SubagentStop / PermissionDenied / Stop).
  const defaultEvents = Object.keys(buildClaudeHooksConfig());
  assert.ok(defaultEvents.includes('PostToolUse'));
  assert.ok(defaultEvents.includes('PostToolUseFailure'));
  assert.ok(defaultEvents.includes('SubagentStop'));
  assert.ok(defaultEvents.includes('Stop'));
  assert.ok(defaultEvents.includes('PermissionDenied'));
  const lockEntry = BURNOFF_LOCAL_PATHS_MANIFEST.find((e) => e.path.includes('active_scopes.json'));
  assert.ok(lockEntry);
  assert.match(lockEntry.retention, /PostToolUse.*PermissionDenied.*Stop/);
  const readmeLockLine = readme.split(/\r?\n/).find((l) => l.includes('active_scopes.json')) || '';
  const securityLockLine = security.split(/\r?\n/).find((l) => l.includes('active_scopes.json')) || '';
  assert.match(readmeLockLine, /PostToolUse.*PermissionDenied.*Stop/);
  assert.match(securityLockLine, /PostToolUse.*PermissionDenied.*Stop/);
});

test('BUG-24: auto-daemon defaults on with BURNOFF_AUTO_DAEMON=0 opt-out and README.md does not headline 8 ms end-to-end hook latency', (t) => {
  const prevAuto = process.env.BURNOFF_AUTO_DAEMON;
  const prevNoAuto = process.env.BURNOFF_NO_AUTO_DAEMON;
  const prevCi = process.env.CI;
  const prevGh = process.env.GITHUB_ACTIONS;
  delete process.env.BURNOFF_AUTO_DAEMON;
  delete process.env.BURNOFF_NO_AUTO_DAEMON;
  delete process.env.CI;
  delete process.env.GITHUB_ACTIONS;
  t.after(() => {
    if (prevAuto !== undefined) process.env.BURNOFF_AUTO_DAEMON = prevAuto;
    else delete process.env.BURNOFF_AUTO_DAEMON;
    if (prevNoAuto !== undefined) process.env.BURNOFF_NO_AUTO_DAEMON = prevNoAuto;
    else delete process.env.BURNOFF_NO_AUTO_DAEMON;
    if (prevCi !== undefined) process.env.CI = prevCi;
    else delete process.env.CI;
    if (prevGh !== undefined) process.env.GITHUB_ACTIONS = prevGh;
    else delete process.env.GITHUB_ACTIONS;
  });

  const tmpDir = makeTmpDir(t, 'burnoff-b24-');
  const spawnedDefault = maybeSpawnAutoDaemon({
    cwd: tmpDir,
    homeDir: tmpDir,
    spawnFn: () => ({ pid: 99999, unref() {} })
  });
  assert.equal(spawnedDefault.spawned, true);

  process.env.BURNOFF_AUTO_DAEMON = '0';
  const optOutRes = maybeSpawnAutoDaemon({ cwd: tmpDir, homeDir: tmpDir });
  assert.equal(optOutRes.spawned, false);
  assert.equal(optOutRes.reason, 'env_disabled');

  const readmeFirstLines = fs
    .readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8')
    .split(/\r?\n/)
    .slice(0, 25)
    .join('\n');
  assert.equal(/8\.0\s*ms/i.test(readmeFirstLines), false);
});

test('BUG-25: burnoff hook pre blocks destructive/secret inputs with exit 2 and unknown subcommand exits 1', async () => {
  const proc = spawnSync(process.execPath, [path.join(REPO_ROOT, 'bin', 'burnoff.mjs'), 'hook', 'pre'], {
    cwd: REPO_ROOT,
    input: JSON.stringify({ session_id: 'smoke-test', tool_name: 'Bash', tool_input: { command: 'cat .env;echo ok' } }),
    encoding: 'utf8',
    windowsHide: true
  });
  assert.equal(proc.status, 2);
  assert.match(proc.stderr, /DET-02/i);

  const out = makeCapture();
  const err = makeCapture();
  const badCode = await runCli(['hook', 'unknown-target'], { stdout: out.stream, stderr: err.stream });
  assert.equal(badCode, 1);
  assert.match(err.read(), /Usage: burnoff hook/);
});

test('BUG-26: pr-summary honors --expected-head-sha & GITHUB_EVENT_PATH, excuses single summary-only commit, and uses checksum wording', (t) => {
  const dir = makeTmpDir(t, 'burnoff-b26-');
  const repoDir = path.join(dir, 'repo');
  initTempGitRepo(repoDir);
  const sha1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

  const summaryRel = '.burnoff-ci/pr-summary.json';
  const summaryAbs = path.join(repoDir, summaryRel);
  writePrSummary(makeFakeReport(repoDir, sha1), { cwd: repoDir, outPath: summaryRel, headSha: sha1 });

  // Commit ONLY the summary file on top of sha1
  execFileSync('git', ['add', summaryRel], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: add pr summary'], { cwd: repoDir, stdio: 'ignore' });
  const sha2 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

  const notStale = readPrSummary(summaryAbs, { cwd: repoDir, expectedHeadSha: sha2 });
  assert.equal(notStale.ok, true);
  assert.equal(notStale.stale, false);
  assert.equal(
    notStale.report.notices.some((n) => n.code === 'STALE_PR_SUMMARY'),
    false
  );

  // GITHUB_EVENT_PATH pick-up when expectedHeadSha omitted
  const eventPath = path.join(dir, 'gh-event.json');
  fs.writeFileSync(
    eventPath,
    JSON.stringify({ pull_request: { head: { sha: 'deadbeef00000000000000000000000000000000' } } }),
    'utf8'
  );
  const prevGh = process.env.GITHUB_ACTIONS;
  const prevEvt = process.env.GITHUB_EVENT_PATH;
  process.env.GITHUB_ACTIONS = 'true';
  process.env.GITHUB_EVENT_PATH = eventPath;
  try {
    const staleViaEvent = readPrSummary(summaryAbs, { cwd: repoDir });
    assert.equal(staleViaEvent.ok, true);
    assert.equal(staleViaEvent.stale, true);
    assert.equal(
      staleViaEvent.report.notices.some((n) => n.code === 'STALE_PR_SUMMARY'),
      true
    );
  } finally {
    if (prevGh !== undefined) process.env.GITHUB_ACTIONS = prevGh;
    else delete process.env.GITHUB_ACTIONS;
    if (prevEvt !== undefined) process.env.GITHUB_EVENT_PATH = prevEvt;
    else delete process.env.GITHUB_EVENT_PATH;
  }

  // Corrupt summary check uses checksum wording without claiming tamper-proof security
  const corrupt = JSON.parse(fs.readFileSync(summaryAbs, 'utf8'));
  corrupt.summary.estimatedCostUsd = 99;
  fs.writeFileSync(summaryAbs, JSON.stringify(corrupt, null, 2), 'utf8');
  const corruptRes = readPrSummary(summaryAbs, { cwd: repoDir, expectedHeadSha: sha1 });
  assert.equal(corruptRes.ok, false);
  assert.match(corruptRes.error, /checksum mismatch/i);
  assert.ok(buildPrSummary);
});

test('BUG-27: antigravity skips read-interval overlap trimming while preserving DET-06 first-read line clamping', (t) => {
  const dir = makeTmpDir(t, 'burnoff-b27-');
  const bigDoc = path.join(dir, 'notes.md');
  const lines = Array.from({ length: 650 }, (_, i) => `Line ${i + 1}: ${'x'.repeat(180)}`);
  fs.writeFileSync(bigDoc, lines.join('\n') + '\n', 'utf8');

  const first = runPreToolUseHook(
    {
      toolCall: {
        name: 'view_file',
        args: { AbsolutePath: bigDoc }
      },
      stepIdx: 10,
      conversationId: 'ag-read',
      workspacePaths: [dir]
    },
    { cwd: dir, homeDir: dir, persistState: true }
  );
  assert.equal(first.exitCode, 0);
  const firstJson = JSON.parse(first.stdout.trim());
  assert.equal(firstJson.overwrite?.StartLine, 1);
  assert.ok(firstJson.overwrite?.EndLine >= 15 && firstJson.overwrite?.EndLine < 650);

  // Overlapping second read in same Antigravity session skips overlap trimming (keeps requested 1..80 intact)
  const overlap = runPreToolUseHook(
    {
      toolCall: {
        name: 'view_file',
        args: { AbsolutePath: bigDoc, StartLine: 1, EndLine: 80 }
      },
      stepIdx: 11,
      conversationId: 'ag-read',
      workspacePaths: [dir]
    },
    { cwd: dir, homeDir: dir, persistState: true }
  );
  assert.equal(overlap.exitCode, 0);
  const overlapJson = overlap.stdout ? JSON.parse(overlap.stdout.trim()) : {};
  assert.equal(overlapJson.overwrite, undefined);
});

test('BUG-28: ci-gate omits failOnMissingTranscripts suggestion when already enabled, and workflow updates sticky PR comments', (t) => {
  const dir = makeTmpDir(t, 'burnoff-b28-');
  fs.writeFileSync(path.join(dir, '.burnoff.yaml'), 'ciBudgetGate:\n  failOnMissingTranscripts: true\n', 'utf8');
  const res = evaluateCiBudgetGate({
    cwd: dir,
    attribution: {
      ok: true,
      base: 'main',
      head: 'HEAD',
      summary: {
        sessionCount: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        cacheHitPct: 0,
        wasteRatioPct: 0,
        ring0Violations: 0
      },
      notices: []
    }
  });
  const missingNotice = res.notices.find((n) => n.code === 'MISSING_TRANSCRIPTS');
  assert.ok(missingNotice);
  assert.equal(/set failOnMissingTranscripts:\s*true/i.test(missingNotice.message), false);

  const wf = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'burnoff-pr-gate.yml'), 'utf8');
  assert.match(wf, /--expected-head-sha/);
  assert.match(wf, /<!-- burnoff-pr-cost -->/);
  assert.match(wf, /-X PATCH/);
  assert.match(wf, /-X POST/);
});

test('BUG-29: formatCompactionBatonContext returns empty string when empty and SessionStart omits empty baton', (t) => {
  assert.equal(formatCompactionBatonContext({}), '');
  assert.equal(
    formatCompactionBatonContext({ model: 'claude-sonnet-5-5', recentEditedFiles: [], recentCommands: [] }),
    ''
  );

  const dir = makeTmpDir(t, 'burnoff-b29-');
  const batonPath = path.join(dir, 'empty-baton.json');
  writeCompactionBatonAtomicSync(dir, 'empty-s', { model: 'claude-sonnet-5-5' }, { homeDir: dir, batonPath });
  const hookOut = runSessionLifecycleHook(
    { hook_event_name: 'SessionStart', session_id: 'empty-s', cwd: dir },
    { cwd: dir, homeDir: dir, batonPath }
  );
  assert.equal(hookOut.exitCode, 0);
  assert.equal(hookOut.batonContext, undefined);
});

test('BUG-33 & Wave 1: PreToolUse emits BO-TTL-03 on silent 1h -> 5m TTL downgrade without UserPromptSubmit', (t) => {
  const dir = makeTmpDir(t, 'burnoff-b33-ttl-');
  const sid = 'ttl-pretool-1';
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(
    transcriptPath,
    JSON.stringify({
      type: 'assistant',
      message: {
        id: 'm1',
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 5000,
          cache_creation: { ephemeral_1h_input_tokens: 5000, ephemeral_5m_input_tokens: 0 }
        }
      }
    }) + '\n',
    'utf8'
  );

  const turn1 = runPreToolUseHook(
    {
      hook_event_name: 'PreToolUse',
      session_id: sid,
      cwd: dir,
      transcript_path: transcriptPath,
      tool_name: 'Read',
      tool_input: { file_path: path.join(dir, 'a.txt') }
    },
    { cwd: dir, homeDir: dir, persistState: true, recordLedger: false, nowMs: 1_700_000_000_000 }
  );
  assert.equal(turn1.exitCode, 0);
  assert.equal(/BO-TTL-03/.test(turn1.stdout), false);

  fs.appendFileSync(
    transcriptPath,
    JSON.stringify({
      type: 'assistant',
      message: {
        id: 'm2',
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 2000,
          cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 2000 }
        }
      }
    }) + '\n',
    'utf8'
  );

  const turn2 = runPreToolUseHook(
    {
      hook_event_name: 'PreToolUse',
      session_id: sid,
      cwd: dir,
      transcript_path: transcriptPath,
      tool_name: 'Read',
      tool_input: { file_path: path.join(dir, 'b.txt') }
    },
    { cwd: dir, homeDir: dir, persistState: true, recordLedger: false, nowMs: 1_700_000_010_000 }
  );
  assert.equal(turn2.exitCode, 0);
  assert.match(turn2.stdout, /BO-TTL-03/);
  assert.match(turn2.stdout, /Silent TTL Downgrade/);
});

test('BUG-18: human-slug snooze aliases, Antigravity gitExcludeProtected, doctor --gc idx cap, and FUNDING.yml', async (t) => {
  const { normalizeSnoozeDetectorId } = await import('../src/guards/snooze.mjs');
  assert.equal(normalizeSnoozeDetectorId('edit-lock'), 'DET-20');
  assert.equal(normalizeSnoozeDetectorId('git-output-guard'), 'DET-07');
  assert.equal(normalizeSnoozeDetectorId('loop-breaker'), 'DET-04');
  assert.equal(normalizeSnoozeDetectorId('edit-thrash'), 'DET-09');

  assert.equal(fs.existsSync(path.join(REPO_ROOT, '.github', 'FUNDING.yml')), true);

  const dir = makeTmpDir(t, 'burnoff-b18-');
  const repoAg = path.join(dir, 'repo-ag');
  initTempGitRepo(repoAg);
  initBurnoff({ cwd: repoAg, homeDir: dir, client: 'antigravity', useShim: false, packageRoot: REPO_ROOT });

  const cacheDir = path.join(dir, '.burnoff', 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  for (let i = 0; i < 105; i += 1) {
    const idxFile = path.join(cacheDir, `sess_${String(i).padStart(3, '0')}.abc123.idx.json`);
    fs.writeFileSync(idxFile, '{}', 'utf8');
    const ts = new Date(Date.now() - (200 - i) * 1000);
    fs.utimesSync(idxFile, ts, ts);
  }

  const doc = await runDoctor({ cwd: repoAg, homeDir: dir, gc: true, skipDaemonCheck: true, skipHookHealth: true });
  assert.equal(doc.hooks.gitExcludeProtected, true, 'Antigravity-only repo should report gitExcludeProtected=true');
  const remainingIdx = fs.readdirSync(cacheDir).filter((f) => f.endsWith('.idx.json'));
  assert.ok(remainingIdx.length <= 100, `Expected <=100 .idx.json files after doctor --gc, got ${remainingIdx.length}`);
});

test('Phase 1: initBurnoff persists PermissionDenied & Stop hooks to settings.local.json and uninstallBurnoff removes them', (t) => {
  const dir = makeTmpDir(t, 'burnoff-p1-init-');
  const repo = path.join(dir, 'repo');
  initTempGitRepo(repo);

  initBurnoff({
    cwd: repo,
    homeDir: dir,
    client: 'claude',
    useShim: false,
    packageRoot: REPO_ROOT,
    claudeVersion: '2.1.332'
  });

  const settingsPath = path.join(repo, '.claude', 'settings.local.json');
  const installed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.ok(Array.isArray(installed.hooks?.PermissionDenied) && installed.hooks.PermissionDenied.length > 0);
  assert.ok(Array.isArray(installed.hooks?.Stop) && installed.hooks.Stop.length > 0);

  // Add a custom non-Burnoff setting so settings.local.json stays on disk after uninstallBurnoff
  installed.customFlag = true;
  fs.writeFileSync(settingsPath, JSON.stringify(installed, null, 2), 'utf8');

  uninstallBurnoff({ cwd: repo, homeDir: dir, client: 'claude' });
  const afterUninstall = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.equal(afterUninstall.customFlag, true);
  assert.equal(afterUninstall.hooks?.PermissionDenied, undefined);
  assert.equal(afterUninstall.hooks?.Stop, undefined);
});
