#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// A policy file at the repo root changes hook behaviour for tests that use the repo as their workspace.
// CI checks out none, so results can differ from a local run that has one.
for (const name of ['.burnoff.yaml', '.burnoff.yml', '.burnoff.json']) {
  if (fs.existsSync(path.join(process.cwd(), name))) {
    console.warn(`[run-tests] ${name} found at the repo root: CI runs without it, so local results may differ.`);
  }
}

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-test-home-'));
try {
  const fsRetries = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fs-retries-preload.mjs');
  const args = ['--import', pathToFileURL(fsRetries).href, '--test', '--test-concurrency=1', ...process.argv.slice(2)];
  /** @type {NodeJS.ProcessEnv} */
  const testEnv = {
    ...process.env,
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    APPDATA: tmpHome,
    NPM_CONFIG_PREFIX: tmpHome,
    BURNOFF_NO_AUTO_DAEMON: '1'
  };
  delete testEnv.BURNOFF_HOME;
  delete testEnv.GITHUB_ACTIONS;
  delete testEnv.GITHUB_EVENT_PATH;
  delete testEnv.GITHUB_WORKSPACE;
  const res = spawnSync(process.execPath, args, {
    stdio: 'inherit',
    env: testEnv,
    windowsHide: true
  });
  if (res.error) {
    console.error(res.error);
    process.exitCode = 1;
  } else {
    process.exitCode = typeof res.status === 'number' ? res.status : 1;
  }
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
