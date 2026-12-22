/**
 * @file scripts/fs-retries-preload.mjs
 * Preloaded by scripts/run-tests.mjs. Gives recursive `fs.rmSync` cleanup in tests the retry options
 * Node offers for busy files (EBUSY, EPERM, ENOTEMPTY), which Windows reports while a handle is still closing.
 */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const realRmSync = fs.rmSync;

/**
 * @param {fs.PathLike} target
 * @param {fs.RmOptions} [options]
 */
function rmSyncWithRetries(target, options) {
  if (options && options.recursive && options.maxRetries === undefined) {
    return realRmSync.call(fs, target, { ...options, maxRetries: 10, retryDelay: 50 });
  }
  return realRmSync.call(fs, target, options);
}

fs.rmSync = rmSyncWithRetries;
syncBuiltinESMExports();
