import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initBurnoff, uninstallBurnoff } from '../src/cli/init.mjs';
import { runCli } from '../bin/burnoff.mjs';

function makeCaptureStream() {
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

test('init and uninstall refuse JSONC (comment + trailing comma) global settings without modifying file', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-safety-jsonc-'));
  const homeDir = path.join(tmpDir, 'home');
  const cwd = path.join(tmpDir, 'repo');
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });

  try {
    const globalSettings = path.join(homeDir, '.claude', 'settings.json');
    const original = '{\n  // user comment\n  "theme": "dark",\n}\n';
    fs.writeFileSync(globalSettings, original, 'utf8');

    const initRes = initBurnoff({ cwd, homeDir, client: 'claude', global: true });
    assert.equal(initRes.ok, false);
    assert.equal(fs.readFileSync(globalSettings, 'utf8'), original);
    assert.equal(fs.existsSync(`${globalSettings}.burnoff-bak`), false);

    const out1 = makeCaptureStream();
    const err1 = makeCaptureStream();
    const exitInit = await runCli(
      ['init', '--global', '--client', 'claude', '--cwd', cwd, '--home', homeDir],
      { stdout: out1.stream, stderr: err1.stream }
    );
    assert.notEqual(exitInit, 0);
    assert.match(err1.read(), /settings\.json/);
    assert.match(err1.read(), /local|settings\.local\.json/i);
    assert.equal(fs.readFileSync(globalSettings, 'utf8'), original);

    const unRes = uninstallBurnoff({ cwd, homeDir, client: 'claude', global: true });
    assert.equal(unRes.ok, false);
    assert.equal(fs.existsSync(globalSettings), true);
    assert.equal(fs.readFileSync(globalSettings, 'utf8'), original);

    const out2 = makeCaptureStream();
    const err2 = makeCaptureStream();
    const exitUn = await runCli(
      ['uninstall', '--global', '--client', 'claude', '--cwd', cwd, '--home', homeDir],
      { stdout: out2.stream, stderr: err2.stream }
    );
    assert.notEqual(exitUn, 0);
    assert.equal(fs.readFileSync(globalSettings, 'utf8'), original);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('init and uninstall refuse truncated JSON and top-level array settings', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-safety-malformed-'));
  const homeDir = path.join(tmpDir, 'home');
  const cwd = path.join(tmpDir, 'repo');
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  try {
    const localSettings = path.join(cwd, '.claude', 'settings.local.json');

    for (const badContent of ['{"hooks": {', '[]', 'null', '"just-a-string"']) {
      fs.writeFileSync(localSettings, badContent, 'utf8');

      const initRes = initBurnoff({ cwd, homeDir, client: 'claude' });
      assert.equal(initRes.ok, false, `Expected init refusal for ${badContent}`);
      assert.equal(fs.readFileSync(localSettings, 'utf8'), badContent);

      const unRes = uninstallBurnoff({ cwd, homeDir, client: 'claude' });
      assert.equal(unRes.ok, false, `Expected uninstall refusal for ${badContent}`);
      assert.equal(fs.existsSync(localSettings), true);
      assert.equal(fs.readFileSync(localSettings, 'utf8'), badContent);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('init and uninstall refuse non-array hooks.PreToolUse instead of dropping it', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-safety-pretool-'));
  const homeDir = path.join(tmpDir, 'home');
  const cwd = path.join(tmpDir, 'repo');
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  try {
    const localSettings = path.join(cwd, '.claude', 'settings.local.json');
    const badHooks = JSON.stringify({ hooks: { PreToolUse: { command: 'custom' } } }, null, 2);
    fs.writeFileSync(localSettings, badHooks, 'utf8');

    const initRes = initBurnoff({ cwd, homeDir, client: 'claude' });
    assert.equal(initRes.ok, false);
    assert.equal(fs.readFileSync(localSettings, 'utf8'), badHooks);

    const unRes = uninstallBurnoff({ cwd, homeDir, client: 'claude' });
    assert.equal(unRes.ok, false);
    assert.equal(fs.readFileSync(localSettings, 'utf8'), badHooks);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('init creates rolling .burnoff-bak before modifying an existing valid settings file and prints backup path', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-safety-bak-'));
  const homeDir = path.join(tmpDir, 'home');
  const cwd = path.join(tmpDir, 'repo');
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });

  try {
    const globalSettings = path.join(homeDir, '.claude', 'settings.json');
    const original = JSON.stringify({ theme: 'light', custom: { a: 1 } }, null, 2) + '\n';
    fs.writeFileSync(globalSettings, original, 'utf8');

    const out = makeCaptureStream();
    const err = makeCaptureStream();
    const exitCode = await runCli(
      ['init', '--global', '--client', 'claude', '--cwd', cwd, '--home', homeDir],
      { stdout: out.stream, stderr: err.stream }
    );
    assert.equal(exitCode, 0);

    const bakPath = `${globalSettings}.burnoff-bak`;
    assert.equal(fs.existsSync(bakPath), true);
    assert.equal(fs.readFileSync(bakPath, 'utf8'), original);
    assert.match(out.read(), /\.burnoff-bak/);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(bakPath).mode & 0o777, 0o600);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('uninstall does not delete a pre-existing empty {} file, but deletes files created by burnoff', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-safety-unlink-'));
  const homeDir = path.join(tmpDir, 'home');
  const cwdPre = path.join(tmpDir, 'repo-pre');
  const cwdNew = path.join(tmpDir, 'repo-new');
  fs.mkdirSync(path.join(cwdPre, '.claude'), { recursive: true });
  fs.mkdirSync(cwdNew, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  try {
    // 1. Pre-existing '{}' file must NOT be unlinked by uninstall
    const preSettings = path.join(cwdPre, '.claude', 'settings.local.json');
    fs.writeFileSync(preSettings, '{}\n', 'utf8');
    const initPre = initBurnoff({ cwd: cwdPre, homeDir, client: 'claude' });
    assert.equal(initPre.ok, true);
    const unPre = uninstallBurnoff({ cwd: cwdPre, homeDir, client: 'claude' });
    assert.equal(unPre.ok, true);
    assert.equal(unPre.removedSettings, false);
    assert.equal(fs.existsSync(preSettings), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(preSettings, 'utf8')), {});

    // 2. File created from scratch by initBurnoff IS unlinked when empty on uninstall
    const initNew = initBurnoff({ cwd: cwdNew, homeDir, client: 'claude' });
    assert.equal(initNew.ok, true);
    const newSettings = path.join(cwdNew, '.claude', 'settings.local.json');
    assert.equal(fs.existsSync(newSettings), true);
    const unNew = uninstallBurnoff({ cwd: cwdNew, homeDir, client: 'claude' });
    assert.equal(unNew.ok, true);
    assert.equal(unNew.removedSettings, true);
    assert.equal(fs.existsSync(newSettings), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
