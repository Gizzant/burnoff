import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initBurnoff, uninstallBurnoff, hasQuotedAntigravityPath, planAntigravityShim } from '../src/cli/init.mjs';
import { runDoctor, formatDoctorReport } from '../src/cli/doctor.mjs';
import { runStartupAudit, formatStartupAuditReport } from '../src/cli/startup-audit.mjs';
import { hasNativeNodeSqlite } from '../src/config/paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('initBurnoff --client antigravity merges .agents/hooks.json safely, preserves .agents/ from git exclude, and executes from .agents cwd', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ag-init-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ag-init-home-'));
  try {
    fs.mkdirSync(path.join(tmpDir, '.git', 'info'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.agents'), { recursive: true });
    const hooksPath = path.join(tmpDir, '.agents', 'hooks.json');
    fs.writeFileSync(
      hooksPath,
      JSON.stringify(
        { 'custom-linter': { PostToolUse: [{ matcher: 'run_command', hooks: [{ command: 'echo ok' }] }] } },
        null,
        2
      ),
      'utf8'
    );

    const res = initBurnoff({
      cwd: tmpDir,
      homeDir: tmpHome,
      client: 'antigravity',
      packageRoot: REPO_ROOT
    });

    assert.equal(res.ok, true);
    assert.equal(res.antigravityHooksPath, hooksPath);

    const written = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    assert.ok(written['custom-linter'], 'Sibling hook entry must be preserved');
    assert.equal(written.burnoff?.enabled, true);
    assert.equal(Array.isArray(written.burnoff?.PreToolUse), true);
    assert.equal(Array.isArray(written.burnoff?.PostToolUse), true);

    const excludeLines = fs
      .readFileSync(path.join(tmpDir, '.git', 'info', 'exclude'), 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    assert.equal(excludeLines.includes('.agents/'), false);
    assert.equal(excludeLines.includes('.agents/hooks.json'), true);
    assert.equal(excludeLines.includes('.burnoff/'), true);

    // Execute the exact PreToolUse hook command from BOTH `<repo>/.agents/` and `<repo>` workspace root (shell:false whitespace split)
    const preCmd = written.burnoff.PreToolUse[0].hooks[0].command;
    const postCmd = written.burnoff.PostToolUse[0].hooks[0].command;
    assert.equal(hasQuotedAntigravityPath(preCmd), false, 'Antigravity PreToolUse command must be unquoted');
    assert.equal(hasQuotedAntigravityPath(postCmd), false, 'Antigravity PostToolUse command must be unquoted');
    assert.equal(preCmd.includes('..\\') || preCmd.includes('../'), false, 'Antigravity hook command must be absolute');
    assert.equal(
      postCmd.includes('..\\') || postCmd.includes('../'),
      false,
      'Antigravity hook command must be absolute'
    );
    assert.equal(preCmd.includes('\\'), false, 'Antigravity hook command must use forward slashes');
    assert.equal(postCmd.includes('\\'), false, 'Antigravity hook command must use forward slashes');

    const preTokens = preCmd.trim().split(/\s+/);
    assert.equal(path.isAbsolute(preTokens[1]), true, `Expected absolute command target, got: ${preCmd}`);
    for (const spawnCwd of [path.join(tmpDir, '.agents'), tmpDir]) {
      const run = spawnSync(preTokens[0], preTokens.slice(1), {
        shell: false,
        cwd: spawnCwd,
        input: JSON.stringify({
          conversationId: 'init-smoke',
          cwd: tmpDir,
          toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'cat .env' } }
        }),
        encoding: 'utf8',
        windowsHide: true
      });
      assert.equal(run.status, 0, `Hook exited non-zero from ${spawnCwd}: stderr=${run.stderr}`);
      const out = JSON.parse(run.stdout.trim());
      assert.equal(out.decision, 'allow');
    }

    // Opt-in safety guards block `cat .env` and AbsolutePath `.env` read_file via exit 0 decision:'deny'
    fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'guards:\n  safety: on\n', 'utf8');
    const safeRun = spawnSync(preTokens[0], preTokens.slice(1), {
      shell: false,
      cwd: tmpDir,
      input: JSON.stringify({
        conversationId: 'init-smoke-safe',
        cwd: tmpDir,
        toolCall: { id: 't1s', name: 'run_command', args: { CommandLine: 'cat .env' } }
      }),
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(safeRun.status, 0);
    assert.equal(JSON.parse(safeRun.stdout.trim()).decision, 'deny');

    // Verify AbsolutePath mapping for Antigravity read_file and live doctor spawn probe (BUG-15)
    const readRun = spawnSync(preTokens[0], preTokens.slice(1), {
      shell: false,
      cwd: path.join(tmpDir, '.agents'),
      input: JSON.stringify({
        conversationId: 'init-smoke-read',
        cwd: tmpDir,
        toolCall: {
          id: 't2',
          name: 'read_file',
          args: { AbsolutePath: path.join(tmpDir, '.env'), StartLine: 1, EndLine: 5 }
        }
      }),
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(readRun.status, 0);
    const readOut = JSON.parse(readRun.stdout.trim());
    assert.equal(readOut.decision, 'deny');
    fs.rmSync(path.join(tmpDir, '.burnoff.yaml'), { force: true });

    const projDoctor = await runDoctor({ cwd: tmpDir, homeDir: tmpHome, skipDaemonCheck: true });
    assert.equal(projDoctor.antigravityHooks?.healthCheck?.checked, true);
    assert.equal(projDoctor.antigravityHooks?.healthCheck?.ok, true);
    assert.equal(projDoctor.antigravityHooks?.healthCheck?.probes?.length, 2);

    // Uninstall removes only burnoff key and keeps sibling hook intact
    const un = uninstallBurnoff({ cwd: tmpDir, homeDir: tmpHome, client: 'antigravity' });
    assert.equal(un.updatedAntigravityHooks, true);
    const afterUninstall = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    assert.equal(afterUninstall.burnoff, undefined);
    assert.ok(afterUninstall['custom-linter']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('initBurnoff project install always uses an absolute, space-free shim when packageRoot, home and workspace contain whitespace and runs cleanly from both .agents/ and workspace root', async () => {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff ag space '));
  const pkgWithSpace = path.join(baseTmp, 'pkg');
  const projDir = path.join(baseTmp, 'workspace');
  const tmpHome = path.join(baseTmp, 'home');
  try {
    fs.mkdirSync(path.join(pkgWithSpace, 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(projDir, '.agents'), { recursive: true });
    fs.mkdirSync(tmpHome, { recursive: true });

    const preUrl = new URL('../hooks/pre-tool-use.mjs', import.meta.url).href;
    const postUrl = new URL('../hooks/post-tool-use.mjs', import.meta.url).href;
    fs.writeFileSync(
      path.join(pkgWithSpace, 'hooks', 'pre-tool-use.mjs'),
      `import { executePreToolUseCli } from '${preUrl}';\nawait executePreToolUseCli();\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(pkgWithSpace, 'hooks', 'post-tool-use.mjs'),
      `import { executePostToolUseCli } from '${postUrl}';\nawait executePostToolUseCli();\n`,
      'utf8'
    );

    const projInit = initBurnoff({
      cwd: projDir,
      homeDir: tmpHome,
      client: 'antigravity',
      packageRoot: pkgWithSpace
    });
    assert.equal(projInit.ok, true);
    const projWritten = JSON.parse(fs.readFileSync(projInit.antigravityHooksPath, 'utf8'));
    const projPreCmd = projWritten.burnoff.PreToolUse[0].hooks[0].command;
    const projPostCmd = projWritten.burnoff.PostToolUse[0].hooks[0].command;
    assert.equal(hasQuotedAntigravityPath(projPreCmd), false);
    assert.equal(hasQuotedAntigravityPath(projPostCmd), false);
    assert.equal(projPreCmd.includes('\\'), false);
    assert.equal(projPostCmd.includes('\\'), false);

    // Must be an absolute space-free command ("node <absShim> pre") so cwd (.agents/ vs repo root) never matters.
    const tokens = projPreCmd.trim().split(/\s+/);
    const postTokens = projPostCmd.trim().split(/\s+/);
    assert.equal(tokens.length, 3, `Expected absolute "node <shim> pre", got: ${projPreCmd}`);
    assert.equal(postTokens.length, 3, `Expected absolute "node <shim> post", got: ${projPostCmd}`);
    assert.equal(path.isAbsolute(tokens[1]), true, `Expected absolute shim path, got: ${tokens[1]}`);
    assert.equal(fs.existsSync(tokens[1]), true, `Expected shim file to exist at ${tokens[1]}`);

    for (const spawnCwd of [projDir, path.join(projDir, '.agents')]) {
      const execRun = spawnSync(tokens[0], tokens.slice(1), {
        shell: false,
        cwd: spawnCwd,
        input: JSON.stringify({
          conversationId: 'ag-space-proj',
          cwd: projDir,
          toolCall: { name: 'run_command', args: { CommandLine: 'git status' } }
        }),
        encoding: 'utf8',
        windowsHide: true
      });
      assert.equal(execRun.status, 0, `${spawnCwd}: ${execRun.stderr}`);
      assert.equal(JSON.parse(execRun.stdout.trim()).decision, 'allow');
    }

    const projDoctor = await runDoctor({ cwd: projDir, homeDir: tmpHome, skipDaemonCheck: true });
    assert.equal(projDoctor.antigravityHooks?.healthCheck?.checked, true);
    assert.equal(projDoctor.antigravityHooks?.healthCheck?.ok, true, projDoctor.antigravityHooks?.healthCheck?.error);
    assert.equal(projDoctor.antigravityHooks?.healthCheck?.probes?.length, 2);

    // Quoted command must fail doctor even when the underlying script path exists
    projWritten.burnoff.PreToolUse[0].hooks[0].command = `node "${path.join(pkgWithSpace, 'hooks', 'pre-tool-use.mjs').replace(/\\/g, '/')}"`;
    fs.writeFileSync(projInit.antigravityHooksPath, JSON.stringify(projWritten, null, 2), 'utf8');
    const quotedDoc = await runDoctor({ cwd: projDir, homeDir: tmpHome, skipDaemonCheck: true });
    assert.equal(quotedDoc.antigravityHooks?.healthCheck?.ok, false);
    assert.match(quotedDoc.antigravityHooks?.healthCheck?.error || '', /Quoted path/);
    // Clean up any temp shim created outside baseTmp
    uninstallBurnoff({ cwd: projDir, homeDir: tmpHome, client: 'antigravity' });
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test('BUG-19: planAntigravityShim accepts /workspaces, /mnt, and /sessions paths directly and never emits a relative shim', () => {
  for (const [cwd, homeDir, pkgRoot] of [
    ['/workspaces/demo-repo', '/home/vscode', '/workspaces/demo-repo/node_modules/burnoff'],
    ['/mnt/c/dev/demo-repo', '/home/wsluser', '/mnt/c/dev/demo-repo/node_modules/burnoff'],
    ['/sessions/abc123/repo', '/home/runner', '/sessions/abc123/node_modules/burnoff']
  ]) {
    const plan = planAntigravityShim({ useShim: false, isGlobal: false, cwd, homeDir, pkgRoot });
    assert.equal(plan.relativeShim, null, `Never emit relative shim for ${cwd}`);
    assert.equal(plan.shimPath, null, `Direct hook targets under ${cwd} should not need a shim`);
  }

  const npxPlan = planAntigravityShim({
    useShim: true,
    isGlobal: false,
    cwd: '/workspaces/demo-repo',
    homeDir: '/home/vscode',
    pkgRoot: '/home/vscode/.npm/_npx/12345/node_modules/burnoff'
  });
  assert.equal(npxPlan.relativeShim, null);
  assert.ok(npxPlan.shimPath && !/\s/.test(npxPlan.shimPath));
  assert.equal(npxPlan.shimPath.replace(/\\/g, '/').endsWith('/workspaces/demo-repo/.burnoff/hook-shim.mjs'), true);
});

test('initBurnoff --client antigravity --global writes ~/.gemini/config/hooks.json and doctor/startup-audit detect it', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ag-global-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ag-global-home-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'GEMINI.md'), '# Project Rules\n- Always run tests.\n', 'utf8');
    fs.mkdirSync(path.join(tmpDir, '.agents', 'rules'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.agents', 'rules', 'ondemand.md'),
      '---\ntrigger: model_decision\n---\n- Optional rule\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, '.agents', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { s1: { command: 'node' }, s2: { command: 'node' }, s3: { command: 'node' } } }),
      'utf8'
    );

    const res = initBurnoff({
      cwd: tmpDir,
      homeDir: tmpHome,
      client: 'antigravity',
      global: true,
      packageRoot: REPO_ROOT
    });
    const expectedGlobal = path.join(tmpHome, '.gemini', 'config', 'hooks.json');
    assert.equal(res.antigravityHooksPath, expectedGlobal);
    assert.equal(fs.existsSync(expectedGlobal), true);

    const doc = await runDoctor({ cwd: tmpDir, homeDir: tmpHome, skipDaemonCheck: true });
    assert.equal(doc.antigravityHooks?.global?.installed, true);
    assert.equal(doc.antigravityHooks?.healthCheck?.checked, true);
    assert.equal(doc.antigravityHooks?.healthCheck?.ok, true);
    assert.equal(doc.antigravityHooks?.healthCheck?.probes?.length, 2);
    assert.equal(doc.status, hasNativeNodeSqlite(process.versions.node) ? 'OK' : 'WARN');
    assert.match(formatDoctorReport(doc), /Antigravity\s*: installed.*\[probe=ok\]/);

    // Quoted or broken Antigravity hook command must fail spawn JSON probe and downgrade doctor status to WARN (BUG-15)
    const brokenConfig = JSON.parse(fs.readFileSync(expectedGlobal, 'utf8'));
    brokenConfig.burnoff.PreToolUse[0].hooks[0].command = 'node "/nonexistent-burnoff-dir/hooks/pre-tool-use.mjs"';
    fs.writeFileSync(expectedGlobal, JSON.stringify(brokenConfig, null, 2), 'utf8');
    const brokenDoc = await runDoctor({ cwd: tmpDir, homeDir: tmpHome, skipDaemonCheck: true });
    assert.equal(brokenDoc.antigravityHooks?.healthCheck?.checked, true);
    assert.equal(brokenDoc.antigravityHooks?.healthCheck?.ok, false);
    assert.match(brokenDoc.antigravityHooks?.healthCheck?.error || '', /Quoted path/);
    assert.equal(brokenDoc.status, 'WARN');
    assert.match(formatDoctorReport(brokenDoc), /Antigravity\s*: installed.*\[probe=failed:/);

    const startup = runStartupAudit({ cwd: tmpDir, homeDir: tmpHome, client: 'antigravity' });
    assert.equal(startup.ok, true);
    assert.deepEqual(startup.harnessesAudited, ['antigravity']);
    assert.equal(startup.rulesAudit.byHarness.antigravity.onDemandCount, 1);
    assert.equal(startup.antigravity.checks.mcpCheck.configuredServerNames.length, 3);
    assert.match(formatStartupAuditReport(startup), /Burnoff Antigravity Turn-0 Startup Audit/);

    const un = uninstallBurnoff({ cwd: tmpDir, homeDir: tmpHome, client: 'antigravity', global: true });
    assert.equal(un.removedAntigravityHooks, true);
    assert.equal(fs.existsSync(expectedGlobal), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('initBurnoff --global installs a space-free absolute shim when packageRoot or homeDir contains whitespace and doctor probes pass', async () => {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff ag global '));
  const pkgWithSpace = path.join(baseTmp, 'pkg');
  const projDir = path.join(baseTmp, 'workspace');
  const tmpHome = path.join(baseTmp, 'home');
  try {
    fs.mkdirSync(path.join(pkgWithSpace, 'hooks'), { recursive: true });
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(tmpHome, { recursive: true });

    const preUrl = new URL('../hooks/pre-tool-use.mjs', import.meta.url).href;
    const postUrl = new URL('../hooks/post-tool-use.mjs', import.meta.url).href;
    fs.writeFileSync(
      path.join(pkgWithSpace, 'hooks', 'pre-tool-use.mjs'),
      `import { executePreToolUseCli } from '${preUrl}';\nawait executePreToolUseCli();\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(pkgWithSpace, 'hooks', 'post-tool-use.mjs'),
      `import { executePostToolUseCli } from '${postUrl}';\nawait executePostToolUseCli();\n`,
      'utf8'
    );

    const globalInit = initBurnoff({
      cwd: projDir,
      homeDir: tmpHome,
      client: 'antigravity',
      global: true,
      packageRoot: pkgWithSpace
    });
    assert.equal(globalInit.ok, true);
    const globalWritten = JSON.parse(fs.readFileSync(globalInit.antigravityHooksPath, 'utf8'));
    const globalPreCmd = globalWritten.burnoff.PreToolUse[0].hooks[0].command;
    const globalPostCmd = globalWritten.burnoff.PostToolUse[0].hooks[0].command;
    assert.equal(hasQuotedAntigravityPath(globalPreCmd), false);
    assert.equal(hasQuotedAntigravityPath(globalPostCmd), false);
    assert.equal(globalPreCmd.includes('../'), false, `Global command must not be relative, got: ${globalPreCmd}`);
    assert.equal(globalPreCmd.split(/\s+/).length, 3, `Expected "node <space-free-shim> pre", got: ${globalPreCmd}`);
    assert.equal(globalPostCmd.split(/\s+/).length, 3, `Expected "node <space-free-shim> post", got: ${globalPostCmd}`);
    assert.equal(globalPreCmd.includes('\\'), false);
    assert.equal(globalPostCmd.includes('\\'), false);

    // Direct execution of PostToolUse from ~/.gemini/config/ with shell:false and {} stdin
    const postTokens = globalPostCmd.trim().split(/\s+/);
    const postRun = spawnSync(postTokens[0], postTokens.slice(1), {
      shell: false,
      cwd: projDir,
      input: '{}',
      env: { ...process.env, BURNOFF_CLIENT: 'antigravity', HOME: tmpHome, USERPROFILE: tmpHome },
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(postRun.status, 0, postRun.stderr);
    assert.deepEqual(JSON.parse(postRun.stdout.trim()), {});

    const globalDoctor = await runDoctor({ cwd: projDir, homeDir: tmpHome, skipDaemonCheck: true });
    assert.equal(globalDoctor.antigravityHooks?.healthCheck?.checked, true);
    assert.equal(
      globalDoctor.antigravityHooks?.healthCheck?.ok,
      true,
      globalDoctor.antigravityHooks?.healthCheck?.error
    );
    assert.equal(globalDoctor.antigravityHooks?.healthCheck?.probes?.length, 2);

    // Quoted PostToolUse command must also fail doctor
    globalWritten.burnoff.PostToolUse[0].hooks[0].command = `node "${path.join(pkgWithSpace, 'hooks', 'post-tool-use.mjs').replace(/\\/g, '/')}"`;
    fs.writeFileSync(globalInit.antigravityHooksPath, JSON.stringify(globalWritten, null, 2), 'utf8');
    const quotedPostDoc = await runDoctor({ cwd: projDir, homeDir: tmpHome, skipDaemonCheck: true });
    assert.equal(quotedPostDoc.antigravityHooks?.healthCheck?.ok, false);
    assert.match(quotedPostDoc.antigravityHooks?.healthCheck?.error || '', /Quoted path/);
    // Clean up any temp shim created outside baseTmp
    uninstallBurnoff({ cwd: projDir, homeDir: tmpHome, client: 'antigravity', global: true });
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test('BUG-19: planAntigravityShim emits workspace-hashed temp shim when packageRoot, homeDir, and cwd all contain spaces', () => {
  const spacedPlan = planAntigravityShim({
    useShim: false,
    isGlobal: false,
    cwd: path.join(os.tmpdir(), 'my project with spaces'),
    homeDir: path.join(os.tmpdir(), 'my home with spaces'),
    pkgRoot: path.join(os.tmpdir(), 'my pkg with spaces')
  });
  assert.equal(spacedPlan.relativeShim, null);
  assert.ok(spacedPlan.shimPath && path.isAbsolute(spacedPlan.shimPath));
  assert.equal(/\s/.test(spacedPlan.shimPath), false, `Expected space-free fallback shim, got: ${spacedPlan.shimPath}`);
  assert.match(path.basename(spacedPlan.shimPath), /^[0-9a-f]{10}-hook-shim\.mjs$/);

  const globalSpacedPlan = planAntigravityShim({
    useShim: false,
    isGlobal: true,
    cwd: path.join(os.tmpdir(), 'my project with spaces'),
    homeDir: path.join(os.tmpdir(), 'my home with spaces'),
    pkgRoot: path.join(os.tmpdir(), 'my pkg with spaces')
  });
  assert.equal(globalSpacedPlan.relativeShim, null);
  assert.ok(globalSpacedPlan.shimPath && path.isAbsolute(globalSpacedPlan.shimPath));
  assert.equal(/\s/.test(globalSpacedPlan.shimPath), false);
  assert.equal(path.basename(globalSpacedPlan.shimPath), 'hook-shim.mjs');
});

test('BUG-35 & BUG-36: initBurnoff refuses git-tracked .agents/hooks.json without --force, warns on --force/doctor, and CHANGELOG headings stay deduplicated', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-bug35-repo-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-bug35-home-'));
  try {
    const git = (args) =>
      spawnSync('git', args, {
        cwd: repoDir,
        encoding: 'utf8',
        windowsHide: true
      });

    assert.equal(git(['init']).status, 0);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);

    fs.mkdirSync(path.join(repoDir, '.agents'), { recursive: true });
    const hooksPath = path.join(repoDir, '.agents', 'hooks.json');
    const originalTeamConfig = JSON.stringify(
      { 'team-linter': { PreToolUse: [{ matcher: 'run_command', hooks: [{ command: 'echo team-ok' }] }] } },
      null,
      2
    );
    fs.writeFileSync(hooksPath, originalTeamConfig, 'utf8');
    assert.equal(git(['add', '.agents/hooks.json']).status, 0);
    assert.equal(git(['commit', '-m', 'track shared hooks']).status, 0);

    // 1. Default init must refuse before rewriting the tracked file
    const refused = initBurnoff({
      cwd: repoDir,
      homeDir: tmpHome,
      client: 'antigravity',
      packageRoot: REPO_ROOT
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.error, 'TRACKED_ANTIGRAVITY_HOOKS');
    assert.match(refused.message, /git rm --cached \.agents\/hooks\.json/);
    assert.equal(fs.readFileSync(hooksPath, 'utf8'), originalTeamConfig, 'Tracked hooks.json must remain untouched');
    assert.equal(git(['status', '--porcelain']).stdout.trim(), '');

    // CLI exit code must also be 1 without --force
    const cliRefused = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'bin', 'burnoff.mjs'),
        'init',
        '--client',
        'antigravity',
        '--cwd',
        repoDir,
        '--home',
        tmpHome
      ],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(cliRefused.status, 1);
    assert.match(cliRefused.stderr, /git-tracked \.agents\/hooks\.json/);

    // 2. --force writes hooks, preserves sibling keys, and warns explicitly; doctor reports WARN
    const forced = initBurnoff({
      cwd: repoDir,
      homeDir: tmpHome,
      client: 'antigravity',
      force: true,
      packageRoot: REPO_ROOT
    });
    assert.equal(forced.ok, true);
    assert.equal(
      forced.warnings.some((w) => w.includes('tracked in git')),
      true
    );
    const docWarn = await runDoctor({ cwd: repoDir, homeDir: tmpHome, skipDaemonCheck: true });
    assert.equal(docWarn.antigravityHooks?.project?.gitTracked, true);
    assert.equal(docWarn.status, 'WARN');
    assert.match(formatDoctorReport(docWarn), /WARN: git-tracked/);
    uninstallBurnoff({ cwd: repoDir, homeDir: tmpHome, client: 'antigravity' });

    // BUG-36: CHANGELOG.md [2.1.1] must not have duplicate ### Fixed headings
    const changelog = fs.readFileSync(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8');
    const v211Section = changelog.split(/^## \[2\.1\.1\]/m)[1]?.split(/^## \[/m)[0] || '';
    const fixedHeadings = v211Section.match(/^### Fixed\b/gm) || [];
    assert.equal(fixedHeadings.length, 1, 'Expected exactly one ### Fixed heading under [2.1.1]');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('resolveSpaceFreeNodeBinary returns a space-free executable token across platforms', async () => {
  const { resolveSpaceFreeNodeBinary } = await import('../src/cli/init.mjs');
  if (process.platform === 'win32') {
    assert.equal(
      resolveSpaceFreeNodeBinary('C:\\hostedtoolcache\\windows\\node\\22.23.5\\x64\\node.exe'),
      'C:/hostedtoolcache/windows/node/22.23.5/x64/node.exe'
    );
  } else {
    assert.equal(
      resolveSpaceFreeNodeBinary('/opt/hostedtoolcache/node/22.23.5/x64/bin/node'),
      '/opt/hostedtoolcache/node/22.23.5/x64/bin/node'
    );
  }
  assert.equal(resolveSpaceFreeNodeBinary(''), 'node');
  const resolved = resolveSpaceFreeNodeBinary(process.execPath);
  assert.equal(/\s/.test(resolved), false, `Expected space-free node binary, got: ${resolved}`);
  assert.match(resolved, /^(?:[^\s]*\/)?node(?:\.exe)?$/i);
});
