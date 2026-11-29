import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bundlePath = path.resolve(__dirname, '..', 'dist', 'extension.cjs');
const require = createRequire(import.meta.url);

const ext = require(bundlePath);
assert.equal(typeof ext.activate, 'function', 'dist/extension.cjs must export activate()');
assert.equal(typeof ext.deactivate, 'function', 'dist/extension.cjs must export deactivate()');

const statusItem = {
  command: '',
  text: '',
  tooltip: '',
  shown: false,
  show() {
    this.shown = true;
  },
  dispose() {}
};

const mockVscode = {
  StatusBarAlignment: { Right: 2 },
  window: {
    createStatusBarItem: () => statusItem,
    showWarningMessage: () => {}
  },
  commands: {
    registerCommand: (_name, fn) => ({ dispose() {}, fn })
  },
  workspace: {
    workspaceFolders: [],
    getConfiguration: () => ({ get: (_k, d) => d })
  }
};

const ctx = { subscriptions: [] };
const res = await ext.activate(ctx, mockVscode, {
  pollIntervalSec: 0,
  fetchQuota: async () => ({ ok: false, groups: [] })
});
assert.equal(res.activated, true, 'Bundled CommonJS activate() must succeed');
assert.equal(statusItem.shown, true, 'StatusBarItem must be shown');
ext.deactivate();
console.log(`Verified CJS bundle: ${bundlePath}`);
