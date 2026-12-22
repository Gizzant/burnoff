import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectClient, normalizeHookEvent } from '../src/clients/detect.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { runPostToolUseHook } from '../src/guards/post-tool-engine.mjs';
import { grantAskSnoozeAtomicSync } from '../src/guards/snooze.mjs';
import { canFastAllowBoundedRead } from '../hooks/hook-io.mjs';
import { BurnoffDaemon } from '../src/ipc/daemon.mjs';
import { tryFastDaemonRpc } from '../src/ipc/fast-client.mjs';
import { getWorkspaceStateDir } from '../src/config/paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const FIXTURES_DIR = path.join(__dirname, 'fixtures', 'antigravity');

test('client detection distinguishes Antigravity, Claude Code, and BURNOFF_CLIENT override', () => {
  assert.equal(
    detectClient({
      conversationId: 'conv-1',
      toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'npm test' } }
    }),
    'antigravity'
  );
  assert.equal(
    detectClient({
      session_id: 'sess-1',
      tool_name: 'Bash',
      tool_input: { command: 'npm test' }
    }),
    'claude-code'
  );
  assert.equal(detectClient({ session_id: 'sess-1', tool_name: 'Bash' }, { client: 'antigravity' }), 'antigravity');
});

test('Antigravity adapter normalizes both Antigravity 2.0 and IDE v1 tool schemas', () => {
  const v2Read = normalizeHookEvent({
    conversationId: 'c-v2',
    workspacePaths: ['/repo'],
    modelName: 'gemini-4-carbon-medium',
    lastUserInput: 'Inspect readme',
    toolCall: {
      id: 'tc-1',
      name: 'read_file',
      args: { Path: 'README.md', StartLine: 10, EndLine: 29 }
    }
  });
  assert.equal(v2Read.client, 'antigravity');
  assert.equal(v2Read.canonical.toolName, 'Read');
  assert.equal(v2Read.canonical.toolInput.file_path, 'README.md');
  assert.equal(v2Read.canonical.toolInput.offset, 10);
  assert.equal(v2Read.canonical.toolInput.limit, 20);
  assert.equal(v2Read.canonical.model, 'gemini-4-carbon-medium');
  assert.equal(v2Read.canonical.lastUserInput, 'Inspect readme');

  const v1View = normalizeHookEvent({
    conversationId: 'c-v1',
    cwd: '/repo',
    toolCall: {
      id: 'tc-2',
      name: 'view_file',
      args: { AbsolutePath: '/repo/docs/guide.md', StartLine: 1, EndLine: 500 }
    }
  });
  assert.equal(v1View.canonical.toolName, 'Read');
  assert.equal(v1View.canonical.toolInput.file_path, '/repo/docs/guide.md');
  assert.equal(v1View.canonical.toolInput.offset, 1);
  assert.equal(v1View.canonical.toolInput.limit, 500);

  const v1Edit = normalizeHookEvent({
    conversationId: 'c-v1',
    toolCall: {
      id: 'tc-3',
      name: 'replace_file_content',
      args: { TargetFile: 'package-lock.json' }
    }
  });
  assert.equal(v1Edit.canonical.toolName, 'Edit');
  assert.equal(v1Edit.canonical.toolInput.file_path, 'package-lock.json');

  const v2Write = normalizeHookEvent({
    conversationId: 'c-v2',
    toolCall: {
      id: 'tc-4',
      name: 'write_file',
      args: { Path: '.github/workflows/ci.yml' }
    }
  });
  assert.equal(v2Write.canonical.toolName, 'Write');
  assert.equal(v2Write.canonical.toolInput.file_path, '.github/workflows/ci.yml');

  // AbsolutePath must take precedence over Path / TargetFile on both view_file and replace_file_content
  const absWinsView = normalizeHookEvent({
    conversationId: 'c-abs',
    toolCall: {
      id: 'tc-5',
      name: 'view_file',
      args: { Path: 'relative/stale.txt', AbsolutePath: '/repo/actual/target.txt', StartLine: 1, EndLine: 25 }
    }
  });
  assert.equal(absWinsView.canonical.toolInput.file_path, '/repo/actual/target.txt');

  const absWinsEdit = normalizeHookEvent({
    conversationId: 'c-abs',
    toolCall: {
      id: 'tc-6',
      name: 'replace_file_content',
      args: { Path: 'stale.yml', TargetFile: 'target.yml', AbsolutePath: '/repo/.github/workflows/ci.yml' }
    }
  });
  assert.equal(absWinsEdit.canonical.toolInput.file_path, '/repo/.github/workflows/ci.yml');
});

test('Antigravity PreToolUse renders deny, ask, allow, and overwrite read-clamp contracts without hookSpecificOutput', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ag-pre-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ag-home-'));
  try {
    // 1. DET-01 destructive shell command -> exitCode 0 + JSON { decision: "deny", reason }
    const det01Res = runPreToolUseHook(
      {
        conversationId: 'ag-pre-1',
        cwd: tmpDir,
        toolCall: {
          id: 't1',
          name: 'run_command',
          args: { CommandLine: 'git push --force origin main' }
        }
      },
      { homeDir: tmpHome, persistState: false, recordLedger: false, safetyGuards: 'on' }
    );
    assert.equal(det01Res.exitCode, 0);
    assert.equal(det01Res.stderr, '');
    const det01Json = JSON.parse(det01Res.stdout);
    assert.equal(det01Json.decision, 'deny');
    assert.equal(det01Json.hookSpecificOutput, undefined);
    assert.match(det01Json.reason, /DET-01/);

    // 2. DET-02 secret boundary (.env blocked, .env.example allowed)
    const secretBlock = runPreToolUseHook(
      {
        conversationId: 'ag-pre-2',
        cwd: tmpDir,
        toolCall: { id: 't2', name: 'read_file', args: { Path: '.env' } }
      },
      { homeDir: tmpHome, persistState: false, recordLedger: false, safetyGuards: 'on' }
    );
    assert.equal(secretBlock.exitCode, 0);
    assert.equal(JSON.parse(secretBlock.stdout).decision, 'deny');

    const exampleAllow = runPreToolUseHook(
      {
        conversationId: 'ag-pre-2',
        cwd: tmpDir,
        toolCall: { id: 't3', name: 'read_file', args: { Path: '.env.example', StartLine: 1, EndLine: 20 } }
      },
      { homeDir: tmpHome, persistState: false, recordLedger: false, safetyGuards: 'on' }
    );
    assert.equal(exampleAllow.exitCode, 0);
    assert.equal(JSON.parse(exampleAllow.stdout).decision, 'allow');

    // 3. DET-07 oversized stdout cat -> decision: "ask"
    const askLog = path.join(tmpDir, 'server.log');
    fs.writeFileSync(askLog, 'INFO line\n'.repeat(2500), 'utf8');
    const askRes = runPreToolUseHook(
      {
        conversationId: 'ag-pre-3',
        cwd: tmpDir,
        toolCall: { id: 't4', name: 'run_command', args: { CommandLine: `cat ${askLog}` } }
      },
      { homeDir: tmpHome, persistState: false, recordLedger: false, effectiveMode: 'auto' }
    );
    assert.equal(askRes.exitCode, 0);
    const askJson = JSON.parse(askRes.stdout);
    assert.equal(askJson.decision, 'ask');
    assert.equal(askJson.hookSpecificOutput, undefined);

    // 4. DET-06 oversized markdown clamp -> overwrite: { StartLine, EndLine } without offset/limit
    const bigMd = path.join(tmpDir, 'LARGE_GUIDE.md');
    fs.writeFileSync(
      bigMd,
      Array.from({ length: 650 }, (_, i) => `Line ${i + 1}: documentation content padding text here`).join('\n'),
      'utf8'
    );
    const clampRes = runPreToolUseHook(
      {
        conversationId: 'ag-pre-4',
        workspacePaths: [tmpDir],
        modelName: 'gemini-4-carbon-medium',
        toolCall: { id: 't5', name: 'read_file', args: { Path: bigMd } }
      },
      { homeDir: tmpHome, persistState: false, recordLedger: false, effectiveMode: 'auto' }
    );
    assert.equal(clampRes.exitCode, 0);
    const clampJson = JSON.parse(clampRes.stdout);
    assert.equal(clampJson.decision, 'allow');
    assert.equal(clampJson.hookSpecificOutput, undefined);
    assert.equal(clampJson.overwrite?.StartLine, 1);
    assert.ok(clampJson.overwrite?.EndLine >= 15 && clampJson.overwrite?.EndLine <= 250);
    assert.equal(clampJson.overwrite?.limit, undefined);
    assert.equal(clampJson.overwrite?.offset, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Antigravity PostToolUse drives DET-04 breaker via error field, writes state to ~/.burnoff/state/<wshash>, and honors fast-allow + daemon IPC', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ag-post-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ag-state-'));
  const suffix = `${process.pid}-${Date.now()}`;
  const ipcPath =
    process.platform === 'win32' ? `\\\\.\\pipe\\burnoff-ag-test-${suffix}` : path.join(tmpDir, 'ag.sock');
  const daemon = new BurnoffDaemon({ cwd: tmpDir, homeDir: tmpHome, ipcPath });
  await daemon.listen();

  try {
    const smallCode = path.join(tmpDir, 'app.mjs');
    fs.writeFileSync(smallCode, 'export const ok = true;\n', 'utf8');
    const convId = 'ag-det04-conv';

    // Fast-allow bounded read works before breaker trips
    assert.equal(
      canFastAllowBoundedRead(
        {
          conversationId: convId,
          cwd: tmpDir,
          toolCall: { name: 'read_file', args: { Path: smallCode, StartLine: 1, EndLine: 20 } }
        },
        { cwd: tmpDir, homeDir: tmpHome }
      ),
      true
    );

    // 3 consecutive failed run_command PostToolUse calls
    for (let i = 0; i < 3; i += 1) {
      const postRes = runPostToolUseHook(
        {
          conversationId: convId,
          workspacePaths: [tmpDir],
          toolCall: { id: `fail-${i}`, name: 'run_command', args: { CommandLine: 'npm test' } },
          error: 'exit status 1'
        },
        { homeDir: tmpHome, persistState: true }
      );
      assert.equal(postRes.exitCode, 0);
      assert.equal(postRes.stdout, '{}');
    }

    // State must live under ~/.burnoff/state/<wshash>/ and NOT .claude/cache/
    const wsStateDir = getWorkspaceStateDir(tmpDir, tmpHome);
    assert.equal(fs.existsSync(path.join(wsStateDir, `burnoff_breaker_state_${convId}.json`)), true);
    assert.equal(fs.existsSync(path.join(tmpDir, '.claude', 'cache')), false);

    // Fast-allow MUST return false once breaker state exists
    assert.equal(
      canFastAllowBoundedRead(
        {
          conversationId: convId,
          cwd: tmpDir,
          toolCall: { name: 'read_file', args: { Path: smallCode, StartLine: 1, EndLine: 20 } }
        },
        { cwd: tmpDir, homeDir: tmpHome }
      ),
      false
    );

    // 4th PreToolUse on same failing command trips DET-04 via daemon RPC
    const tripped = await tryFastDaemonRpc(
      'hook.preToolUse',
      {
        client: 'antigravity',
        event: {
          conversationId: convId,
          workspacePaths: [tmpDir],
          toolCall: { id: 'fail-4', name: 'run_command', args: { CommandLine: 'npm test' } }
        },
        options: { homeDir: tmpHome, effectiveMode: 'auto' }
      },
      { ipcPath, connectTimeoutMs: 250 }
    );
    assert.equal(tripped?.fullVerdict, true);
    assert.equal(tripped?.exitCode, 0);
    assert.equal(JSON.parse(tripped.stdout).decision, 'ask');

    const trippedStrict = await tryFastDaemonRpc(
      'hook.preToolUse',
      {
        client: 'antigravity',
        event: {
          conversationId: convId,
          workspacePaths: [tmpDir],
          toolCall: { id: 'fail-4-strict', name: 'run_command', args: { CommandLine: 'npm test' } }
        },
        options: { homeDir: tmpHome, mode: 'strict', effectiveMode: 'auto' }
      },
      { ipcPath, connectTimeoutMs: 250 }
    );
    assert.equal(trippedStrict?.fullVerdict, true);
    assert.equal(trippedStrict?.exitCode, 0);
    assert.equal(JSON.parse(trippedStrict.stdout).decision, 'deny');

    // Successful PostToolUse resets breaker
    const resetRes = runPostToolUseHook(
      {
        conversationId: convId,
        workspacePaths: [tmpDir],
        toolCall: { id: 'pass-5', name: 'run_command', args: { CommandLine: 'npm test' } },
        error: ''
      },
      { homeDir: tmpHome, persistState: true }
    );
    assert.equal(resetRes.stdout, '{}');

    const afterReset = runPreToolUseHook(
      {
        conversationId: convId,
        workspacePaths: [tmpDir],
        toolCall: { id: 'pass-6', name: 'run_command', args: { CommandLine: 'npm test' } }
      },
      { homeDir: tmpHome, persistState: true }
    );
    assert.equal(JSON.parse(afterReset.stdout).decision, 'allow');
  } finally {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Phase 4: Antigravity stdin/stdout fixtures satisfy live hook subprocess contract', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ag-fixtures-ws-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ag-fixtures-home-'));
  const preHookPath = path.join(REPO_ROOT, 'hooks', 'pre-tool-use.mjs');
  const postHookPath = path.join(REPO_ROOT, 'hooks', 'post-tool-use.mjs');
  try {
    fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'guards:\n  safety: on\n', 'utf8');
    const largeFile = path.join(tmpDir, 'LARGE_GUIDE.md');
    fs.writeFileSync(
      largeFile,
      Array.from({ length: 650 }, (_, i) => `Line ${i + 1}: Antigravity fixture documentation content`).join('\n'),
      'utf8'
    );
    const smallFile = path.join(tmpDir, 'ok.mjs');
    fs.writeFileSync(smallFile, 'export const ok = true;\n', 'utf8');

    const loadFixture = (name) => {
      const raw = fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
      return raw
        .replaceAll('__CWD__', tmpDir.replace(/\\/g, '/'))
        .replaceAll('__LARGE_FILE__', largeFile.replace(/\\/g, '/'))
        .replaceAll('__SMALL_FILE__', smallFile.replace(/\\/g, '/'));
    };

    const runHookSubprocess = (hookPath, fixtureName) => {
      const res = spawnSync(process.execPath, [hookPath], {
        input: loadFixture(fixtureName),
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: tmpHome,
          USERPROFILE: tmpHome
        }
      });
      assert.equal(res.status, 0, `${fixtureName} exited with ${res.status}: ${res.stderr}`);
      assert.equal(res.stderr, '', `${fixtureName} wrote unexpected stderr`);
      return JSON.parse(res.stdout);
    };

    const preLarge = runHookSubprocess(preHookPath, 'pre-read-file-large.json');
    assert.equal(preLarge.decision, 'allow');
    assert.equal(preLarge.hookSpecificOutput, undefined);
    assert.equal(preLarge.overwrite?.StartLine, 1);
    assert.ok(preLarge.overwrite?.EndLine >= 15 && preLarge.overwrite?.EndLine <= 250);

    const preIdeView = runHookSubprocess(preHookPath, 'pre-view-file-ide-v1.json');
    assert.equal(preIdeView.decision, 'allow');
    assert.equal(preIdeView.overwrite?.StartLine, 1);
    assert.ok(preIdeView.overwrite?.EndLine <= 250);

    const preDet01 = runHookSubprocess(preHookPath, 'pre-run-command-det01-deny.json');
    assert.equal(preDet01.decision, 'deny');
    assert.match(preDet01.reason, /DET-01/);

    const preDet02 = runHookSubprocess(preHookPath, 'pre-read-file-det02-secret-deny.json');
    assert.equal(preDet02.decision, 'deny');
    assert.match(preDet02.reason, /DET-02/);

    // Antigravity ask + allow-once snooze via DET-07 oversized stdout cat
    fs.writeFileSync(largeFile, Array.from({ length: 650 }, (_, i) => `Line ${i + 1}: log text`).join('\n'), 'utf8');
    const det07Payload = JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-fixture-det07',
      cwd: tmpDir,
      toolCall: { id: 'tc-det07', name: 'run_command', args: { CommandLine: `cat ${largeFile}` } }
    });
    const runRaw = (jsonStr) =>
      JSON.parse(
        spawnSync(process.execPath, [preHookPath], {
          input: jsonStr,
          encoding: 'utf8',
          env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome }
        }).stdout
      );
    const preDet07 = runRaw(det07Payload);
    assert.equal(preDet07.decision, 'ask');
    assert.match(preDet07.reason, /DET-07/);

    grantAskSnoozeAtomicSync(
      { sessionId: 'conv-fixture-det07', detectorId: 'DET-07', scope: 'LARGE_GUIDE.md', count: 1 },
      { cwd: tmpDir, homeDir: tmpHome, client: 'antigravity' }
    );
    const preDet07Snoozed = runRaw(det07Payload);
    assert.equal(preDet07Snoozed.decision, 'allow');
    assert.match(preDet07Snoozed.reason || '', /Snoozed DET-07/);

    const preMcpAllow = runHookSubprocess(preHookPath, 'pre-call-mcp-tool-allow.json');
    assert.equal(preMcpAllow.decision, 'allow');

    const postFail = runHookSubprocess(postHookPath, 'post-run-command-failure.json');
    assert.deepEqual(postFail, {});
    const breakerFile = path.join(
      getWorkspaceStateDir(tmpDir, tmpHome),
      'burnoff_breaker_state_conv-fixture-post-fail.json'
    );
    assert.equal(JSON.parse(fs.readFileSync(breakerFile, 'utf8')).consecutiveFailures, 1);

    const postOk = runHookSubprocess(postHookPath, 'post-read-file-ok.json');
    assert.deepEqual(postOk, {});
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Antigravity full toolCall payload with stepIdx/workspacePaths/modelName/lastUserInput blocks git push --force and clamps view_file via overwrite', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ag-full-payload-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-ag-full-home-'));
  const preHookPath = path.join(REPO_ROOT, 'hooks', 'pre-tool-use.mjs');
  try {
    fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'guards:\n  safety: on\n', 'utf8');
    const pushPayload = {
      toolCall: { name: 'run_command', args: { CommandLine: 'git push --force origin main', Cwd: tmpDir } },
      stepIdx: 19,
      conversationId: 'ag-toolcall-full-1',
      workspacePaths: [tmpDir],
      transcriptPath: '',
      artifactDirectoryPath: '',
      modelName: 'gemini-4-carbon',
      lastUserInput: 'push it'
    };
    const pushRes = spawnSync(process.execPath, [preHookPath], {
      input: JSON.stringify(pushPayload),
      encoding: 'utf8',
      env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome },
      windowsHide: true
    });
    assert.equal(pushRes.status, 0, pushRes.stderr);
    const pushOut = JSON.parse(pushRes.stdout.trim());
    assert.equal(pushOut.decision, 'deny');
    assert.match(pushOut.reason, /git push --force/);

    const largeMd = path.join(tmpDir, 'NOTES.md');
    fs.writeFileSync(
      largeMd,
      Array.from({ length: 650 }, (_, i) => `Line ${i + 1}: Antigravity view_file clamping payload text`).join('\n'),
      'utf8'
    );
    const viewPayload = {
      toolCall: {
        name: 'view_file',
        args: { Path: 'ignored-relative.md', AbsolutePath: largeMd }
      },
      stepIdx: 20,
      conversationId: 'ag-toolcall-full-2',
      workspacePaths: [tmpDir],
      transcriptPath: '',
      artifactDirectoryPath: '',
      modelName: 'gemini-4-carbon',
      lastUserInput: 'read notes'
    };
    const viewRes = spawnSync(process.execPath, [preHookPath], {
      input: JSON.stringify(viewPayload),
      encoding: 'utf8',
      env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome },
      windowsHide: true
    });
    assert.equal(viewRes.status, 0, viewRes.stderr);
    const viewOut = JSON.parse(viewRes.stdout.trim());
    assert.equal(viewOut.decision, 'allow');
    assert.equal(viewOut.overwrite?.StartLine, 1);
    assert.ok(viewOut.overwrite?.EndLine >= 15 && viewOut.overwrite?.EndLine <= 250);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
