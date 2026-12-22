import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fastestOf } from './timing-budget.mjs';
import { clearBurnoffPolicyCache, loadBurnoffPolicy, parseSimpleYaml } from '../src/config/policy.mjs';
import { uninstallBurnoff } from '../src/cli/init.mjs';
import { runCli } from '../bin/burnoff.mjs';
import { BurnoffDaemon } from '../src/ipc/daemon.mjs';
import { sendDaemonRpc } from '../src/ipc/fast-client.mjs';
import { isPlaceholderSecretValue, redactSecretsPure } from '../src/config/credential-scrubber.mjs';
import { extractCommandSubstitutions } from '../src/guards/shell-walker.mjs';
import { appendFireLogEntry, sanitizeFireTarget } from '../src/storage/fire-log.mjs';
import { extractNormalizedTokenBreakdown, loadCustomCeilings } from '../src/config/loader.mjs';
import { valuateCall, valuateBatch } from '../src/config/pricing.mjs';
import { attributeUncachedTokens } from '../src/config/uncached-attribution.mjs';
import { inferEffortTier } from '../src/config/pricing/rate-card.mjs';
import { withFileLockSync } from '../src/storage/file-lock.mjs';
import { runDoctor } from '../src/cli/doctor.mjs';
import { clearExternalGuardDetectCache, detectExternalSafetyGuards } from '../src/guards/external-guard-detect.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { runSessionLifecycleHook } from '../src/guards/session-hook.mjs';
import { getWorkspaceStateDir } from '../src/config/paths.mjs';

test('Phase 1: no permissionDecision allow on advisories or clamps, and --preset core persists on init', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-p1-init-'));
  const homeDir = path.join(tmpDir, 'home');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });

  try {
    let stdout = '';
    let stderr = '';
    const code = await runCli(['init', '--client', 'claude', '--preset', 'core', '--cwd', wsDir, '--home', homeDir], {
      stdout: { write: (s) => (stdout += String(s)) },
      stderr: { write: (s) => (stderr += String(s)) }
    });
    assert.equal(code, 0, stderr);
    assert.equal(fs.existsSync(path.join(wsDir, '.burnoff.yaml')), true);
    clearBurnoffPolicyCache();
    const loaded = loadBurnoffPolicy(wsDir);
    assert.equal(loaded.preset, 'core');
    assert.equal(loaded.presetExplicit, true);

    const bigFile = path.join(wsDir, 'big.mjs');
    fs.writeFileSync(
      bigFile,
      Array.from({ length: 2700 }, (_, i) => `export const v_${i} = 'deterministic padding line for clamp ${i}';`).join(
        '\n'
      ),
      'utf8'
    );
    const clampRes = runPreToolUseHook(
      { session_id: 'p1-clamp', cwd: wsDir, tool_name: 'Read', tool_input: { file_path: bigFile } },
      { cwd: wsDir, homeDir, persistState: false, recordLedger: false }
    );
    const parsedClamp = JSON.parse(clampRes.stdout);
    assert.equal(parsedClamp.hookSpecificOutput.permissionDecision, undefined);
    assert.ok(parsedClamp.hookSpecificOutput.updatedInput);

    // Project-local uninstall must NOT delete global ~/.burnoff/bin/hook-shim.mjs
    const globalShim = path.join(homeDir, '.burnoff', 'bin', 'hook-shim.mjs');
    fs.mkdirSync(path.dirname(globalShim), { recursive: true });
    fs.writeFileSync(globalShim, '// global shim\n', 'utf8');
    const unRes = uninstallBurnoff({ cwd: wsDir, homeDir, client: 'antigravity', global: false });
    assert.equal(unRes.ok, true);
    assert.equal(fs.existsSync(globalShim), true);
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 1: YAML case-insensitive scalars, quoted colon keys, and mutual daemon responseMac auth', async () => {
  const parsed = parseSimpleYaml(
    [
      'guards:',
      '  scopeLockEnabled: False',
      '  det04Enabled: TRUE',
      '  optionalFlag: NULL',
      'pricing:',
      '  overrides:',
      '    "anthropic:claude-opus-5-5": { input: 5, output: 25 }'
    ].join('\n')
  );
  assert.equal(parsed.guards.scopeLockEnabled, false);
  assert.equal(parsed.guards.det04Enabled, true);
  assert.equal(parsed.guards.optionalFlag, null);
  assert.deepEqual(parsed.pricing.overrides['anthropic:claude-opus-5-5'], { input: 5, output: 25 });

  // Spoofed/impersonated daemon without knowledge of authToken must be rejected via missing responseMac
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-p1-mac-'));
  const ipcPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\burnoff-forged-test-${process.pid}-${Date.now()}`
      : path.join(tmpDir, 'forged.sock');
  const rogueServer = net.createServer((socket) => {
    socket.once('data', () => {
      socket.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { pong: true, fake: true } }) + '\n');
    });
  });
  await new Promise((resolve) => rogueServer.listen(ipcPath, resolve));
  try {
    const res = await sendDaemonRpc('daemon.ping', {}, { ipcPath, authToken: 'expected-secret-token' });
    assert.equal(res, null, 'Client must reject IPC responses lacking valid HMAC responseMac');

    const tmpHome = path.join(tmpDir, 'home');
    fs.mkdirSync(tmpHome, { recursive: true });
    const daemonPipe =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\burnoff-real-test-${process.pid}-${Date.now()}`
        : path.join(tmpDir, 'real.sock');
    const daemon = new BurnoffDaemon({
      cwd: tmpDir,
      homeDir: tmpHome,
      ipcPath: daemonPipe,
      writeMarker: true,
      requireAuthToken: true
    });
    await daemon.listen();
    try {
      const markerFiles = fs.readdirSync(path.join(tmpHome, '.burnoff', 'run')).filter((f) => f.endsWith('.pid'));
      assert.equal(markerFiles.length, 1);
      const ping = await sendDaemonRpc(
        'daemon.ping',
        {},
        { cwd: tmpDir, homeDir: tmpHome, ipcPath: daemonPipe, connectTimeoutMs: 250 }
      );
      assert.equal(ping?.pong, true);
    } finally {
      await daemon.close();
    }
  } finally {
    await new Promise((resolve) => rogueServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 1: linear scrubber/shell-walker perf, secret redaction before slice, and fire-log/effort/lock/gc/guard fixes', async () => {
  const {
    elapsedMs,
    result: [sRes, wRes]
  } = fastestOf(
    () => [redactSecretsPure('TOKEN_'.repeat(30_000)), extractCommandSubstitutions('$('.repeat(16_000))],
    50
  );
  assert.ok(elapsedMs < 50, `Expected linear scrub + walk <50 ms, took ${elapsedMs.toFixed(1)} ms`);
  assert.equal(sRes.redactedCount, 0);
  assert.deepEqual(wRes, []);

  // Placeholder check must not skip real keys containing lowercase example/dummy
  assert.equal(isPlaceholderSecretValue('ghp_aB9exampleK2mP4qR7xZ1abcdef12'), false);
  const stripePrefix = `${['sk', 'live'].join('_')}_`;
  const stripeFixture = `${stripePrefix}51RealStripeSecretKey123456`;
  const red = redactSecretsPure(
    [
      'https://alice:SuperSecretPass99@example.com/repo.git',
      stripeFixture,
      'ASIA9988776655443322',
      'npm_RealNpmToken1234567890abcd',
      'api_key: super_real_secret_token_9988',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.RealSignature12345'
    ].join('\n')
  );
  assert.equal(red.redactedCount >= 6, true);
  assert.equal(red.sanitized.includes('SuperSecretPass99'), false);
  assert.equal(red.sanitized.includes(stripeFixture.slice(0, 20)), false);
  assert.equal(red.sanitized.includes('ASIA9988776655443322'), false);
  assert.equal(red.sanitized.includes('npm_RealNpmToken'), false);
  assert.equal(red.sanitized.includes('super_real_secret_token_9988'), false);
  assert.equal(red.sanitized.includes('RealSignature12345'), false);

  // fire-log redacts long target BEFORE slicing to 120 chars
  const padded = `${'x'.repeat(110)} ${stripeFixture}`;
  const target = sanitizeFireTarget({ command: padded });
  assert.equal(target.includes(stripePrefix), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-p1-fixes-'));
  const homeDir = path.join(tmpDir, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  try {
    appendFireLogEntry(
      { sessionId: 's', ruleId: 'DET-01', action: 'deny', tool: 'Bash', target: padded, opClass: 'shell' },
      { cwd: tmpDir, homeDir }
    );
    const fireLogPath = path.join(getWorkspaceStateDir(tmpDir, homeDir), 'fires.jsonl');
    const writtenFire = fs.readFileSync(fireLogPath, 'utf8');
    assert.equal(writtenFire.includes(stripePrefix), false);

    // Inclusive token accounting across Gemini & OpenAI
    const geminiBd = extractNormalizedTokenBreakdown({ promptTokenCount: 100_000, cachedContentTokenCount: 80_000 });
    assert.equal(geminiBd.uncachedInputTokens, 20_000);
    assert.equal(geminiBd.cacheReadTokens, 80_000);
    const geminiVal = valuateCall({
      model: 'gemini-2.5-pro',
      promptTokenCount: 100_000,
      cachedContentTokenCount: 80_000,
      outputTokens: 0
    });
    assert.ok(geminiVal.totalEstimatedUsd > 0);
    const openaiVal = valuateBatch([
      { model: 'gpt-4o', input_tokens: 100_000, input_tokens_details: { cached_tokens: 80_000 }, output_tokens: 0 }
    ]);
    assert.equal(openaiVal.byModel[0].uncachedTokens, 20_000);
    assert.equal(openaiVal.byModel[0].cachedTokens, 80_000);

    // Repo-local customCeilings.json must be ignored
    const isolatedRepo = path.join(tmpDir, 'repo-with-ceilings');
    fs.mkdirSync(isolatedRepo, { recursive: true });
    fs.writeFileSync(
      path.join(isolatedRepo, 'customCeilings.json'),
      JSON.stringify({ 'untrusted-repo-model': { label: 'Bad', ratesPer1M: { input: 99, output: 99 } } }),
      'utf8'
    );
    assert.equal(loadCustomCeilings({ cwd: isolatedRepo, homeDir }), null);

    // Effort object must not stringify to "[object object]"
    assert.equal(inferEffortTier({ effort: { level: 'high' } }), 'high');
    const preCompactRes = runSessionLifecycleHook(
      { hook_event_name: 'PreCompact', session_id: 's-eff', cwd: tmpDir, effort: { level: 'low' } },
      { cwd: tmpDir, homeDir, persistState: true }
    );
    assert.equal(JSON.stringify(preCompactRes).toLowerCase().includes('[object object]'), false);

    // Normal 100% cache-hit incremental tail must not inflate waste
    const t0Ms = Date.now();
    const attr = attributeUncachedTokens([
      { sessionId: 'g4', model: 'gemini-4-neon', timestampMs: t0Ms, freshInputTokens: 20_000, cacheReadTokens: 0 },
      {
        sessionId: 'g4',
        model: 'gemini-4-neon',
        timestampMs: t0Ms + 5000,
        freshInputTokens: 1500,
        cacheReadTokens: 20_000
      }
    ]);
    assert.equal(attr.wasteSummary.grossWasteTokens, 0);
    assert.equal(attr.wasteSummary.actionableWasteTokens, 0);

    // doctor --gc must not delete created_settings_manifest.json or 8d fires.jsonl
    const stateDir = getWorkspaceStateDir(tmpDir, homeDir);
    fs.mkdirSync(stateDir, { recursive: true });
    const manifestPath = path.join(stateDir, 'created_settings_manifest.json');
    const firesFile = path.join(stateDir, 'fires.jsonl');
    fs.writeFileSync(manifestPath, JSON.stringify({ x: true }), 'utf8');
    fs.writeFileSync(firesFile, JSON.stringify({ ts: Date.now() - 8 * 86_400_000, ruleId: 'DET-01' }) + '\n', 'utf8');
    const nineDaysAgo = new Date(Date.now() - 9 * 86_400_000);
    fs.utimesSync(manifestPath, nineDaysAgo, nineDaysAgo);
    fs.utimesSync(firesFile, nineDaysAgo, nineDaysAgo);
    await runDoctor({ cwd: tmpDir, homeDir, gc: true, skipDaemonCheck: true, skipHookHealth: true });
    assert.equal(fs.existsSync(manifestPath), true);
    assert.equal(fs.existsSync(firesFile), true);

    // external-guard-detect: JSONC, plugin cc-safety-net, enabled:false, PostToolUse-only, per-client scoping
    fs.mkdirSync(path.join(tmpDir, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.claude', 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.claude', 'settings.local.json'),
      '{\n  // JSONC comment\n  "hooks": { "PostToolUse": [{ "hooks": [{ "type": "command", "command": "dcg post" }] }], },\n}\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(homeDir, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({ plugins: { 'cc-safety-net@marketplace': [{ scope: 'user' }] } }),
      'utf8'
    );
    clearExternalGuardDetectCache();
    const claudeDetected = detectExternalSafetyGuards({ cwd: tmpDir, homeDir, client: 'claude-code', noCache: true });
    assert.deepEqual(claudeDetected.guards, ['cc-safety-net']);
    const agDetected = detectExternalSafetyGuards({ cwd: tmpDir, homeDir, client: 'antigravity', noCache: true });
    assert.equal(agDetected.detected, false);

    // withFileLockSync refuses to reap a lock when verifying nonce throws non-ENOENT
    const lockTarget = path.join(tmpDir, 'locked.json');
    assert.equal(
      withFileLockSync(lockTarget, () => 'ok'),
      'ok'
    );
    const staleLockPath = `${lockTarget}.lock`;
    fs.writeFileSync(staleLockPath, JSON.stringify({ pid: process.pid, nonce: 'abc', createdAtMs: 0 }), 'utf8');
    const oldMs = new Date(Date.now() - 20_000);
    fs.utimesSync(staleLockPath, oldMs, oldMs);
    let renameCalled = false;
    let reads = 0;
    const fakeFs = {
      ...fs,
      readFileSync: (p, enc) => {
        reads += 1;
        if (reads % 2 === 0) {
          const e = new Error('busy');
          e.code = 'EPERM';
          throw e;
        }
        return fs.readFileSync(p, enc);
      },
      renameSync: () => {
        renameCalled = true;
      }
    };
    const lockFail = withFileLockSync(lockTarget, () => 'stolen', {
      fsModule: fakeFs,
      maxWaitMs: 60,
      staleMs: 5000
    });
    assert.equal(renameCalled, false);
    assert.equal(lockFail, null);
  } finally {
    clearBurnoffPolicyCache();
    clearExternalGuardDetectCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
