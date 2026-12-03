#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-test-home-'));
try {
  const args = ['--test', '--test-concurrency=1', ...process.argv.slice(2)];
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
