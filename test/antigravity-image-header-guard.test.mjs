/**
 * @file test/antigravity-image-header-guard.test.mjs
 * BO-READ-02: Antigravity `read_file` on a file whose first bytes look like an ICO/CUR image (also the
 * header of an uncompressed true-color TGA, `00 00 02 00`) is sent as `image/x-icon`, rejected with HTTP 400,
 * and stays in the conversation history so every later turn fails. The guard denies that read up front.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { RULE_REGISTRY } from '../src/config/rule-registry.mjs';

const HEADERS = {
  tgaTrueColor: [0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00],
  ico: [0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10],
  tgaRle: [0x00, 0x00, 0x0a, 0x00, 0x00, 0x00, 0x00, 0x00],
  png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  jpeg: [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46],
  gif: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00],
  webp: [0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50],
  bmp: [0x42, 0x4d, 0x46, 0x00, 0x00, 0x00, 0x00, 0x00]
};

function withWorkspace(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-img-header-'));
  const prevHome = process.env.BURNOFF_HOME;
  const homeDir = path.join(dir, 'home');
  process.env.BURNOFF_HOME = path.join(homeDir, '.burnoff');
  try {
    fn(dir, homeDir);
  } finally {
    if (prevHome !== undefined) process.env.BURNOFF_HOME = prevHome;
    else delete process.env.BURNOFF_HOME;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeBytes(dir, name, bytes) {
  const fp = path.join(dir, name);
  fs.writeFileSync(fp, Buffer.concat([Buffer.from(bytes), Buffer.alloc(64)]));
  return fp;
}

function agRead(dir, homeDir, filePath, { tool = 'read_file', mode = 'auto', id = 'r1' } = {}) {
  const res = runPreToolUseHook(
    { conversationId: `conv-${id}`, workspacePaths: [dir], toolCall: { id, name: tool, args: { Path: filePath } } },
    { cwd: dir, homeDir, client: 'antigravity', effectiveMode: mode }
  );
  return { res, out: res.stdout ? JSON.parse(res.stdout) : {} };
}

test('BO-READ-02 is registered as a deny rule', () => {
  assert.equal(RULE_REGISTRY['BO-READ-02']?.defaultAction, 'deny');
});

test('BO-READ-02 denies Antigravity reads of files with an ICO/CUR-style header, whatever the extension', () => {
  withWorkspace((dir, homeDir) => {
    const cases = [
      ['shot.png', HEADERS.tgaTrueColor],
      ['texture.tga', HEADERS.tgaTrueColor],
      ['favicon.ico', HEADERS.ico]
    ];
    for (const [i, [name, bytes]] of cases.entries()) {
      const { out } = agRead(dir, homeDir, writeBytes(dir, name, bytes), { id: `deny-${i}` });
      assert.equal(out.decision, 'deny', name);
      assert.match(out.reason, /BO-READ-02/, name);
      assert.match(out.reason, /PNG or JPEG/, name);
      assert.ok(out.reason.includes(name), `${name} named in the reason`);
    }
    const viaViewFile = agRead(dir, homeDir, path.join(dir, 'shot.png'), { tool: 'view_file', id: 'deny-view' });
    assert.equal(viaViewFile.out.decision, 'deny');
  });
});

test('BO-READ-02 allows supported image signatures, RLE TGA, text, and missing or tiny files', () => {
  withWorkspace((dir, homeDir) => {
    const ok = [
      ['a.png', HEADERS.png],
      ['a.jpg', HEADERS.jpeg],
      ['a.gif', HEADERS.gif],
      ['a.webp', HEADERS.webp],
      ['a.bmp', HEADERS.bmp],
      ['rle.tga', HEADERS.tgaRle],
      ['notes.txt', Array.from(Buffer.from('hello world\n'))]
    ];
    for (const [i, [name, bytes]] of ok.entries()) {
      const { out } = agRead(dir, homeDir, writeBytes(dir, name, bytes), { id: `ok-${i}` });
      assert.notEqual(out.decision, 'deny', name);
    }
    assert.notEqual(agRead(dir, homeDir, path.join(dir, 'missing.png'), { id: 'ok-missing' }).out.decision, 'deny');
    const tiny = path.join(dir, 'tiny.ico');
    fs.writeFileSync(tiny, Buffer.from([0x00, 0x00]));
    assert.notEqual(agRead(dir, homeDir, tiny, { id: 'ok-tiny' }).out.decision, 'deny');
  });
});

test('BO-READ-02 does not apply to Claude Code, and never blocks in coach or off mode', () => {
  withWorkspace((dir, homeDir) => {
    const bad = writeBytes(dir, 'shot.png', HEADERS.tgaTrueColor);
    const claude = runPreToolUseHook(
      { session_id: 'cc-1', cwd: dir, tool_name: 'Read', tool_input: { file_path: bad } },
      { cwd: dir, homeDir, effectiveMode: 'auto' }
    );
    assert.notEqual(claude.exitCode, 2);
    assert.equal(/BO-READ-02/.test(`${claude.stdout}${claude.stderr}`), false);

    const coach = agRead(dir, homeDir, bad, { mode: 'coach', id: 'coach' });
    assert.notEqual(coach.out.decision, 'deny');
    // Coach mode never blocks: the read goes ahead and the fire is only logged as "would have denied".
    assert.equal(coach.res.wouldHave, 'deny');
    assert.equal(coach.res.verdict?.detectorId, 'BO-READ-02');

    const off = agRead(dir, homeDir, bad, { mode: 'off', id: 'off' });
    assert.notEqual(off.out.decision, 'deny');
  });
});
