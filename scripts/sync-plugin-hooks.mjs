#!/usr/bin/env node
/**
 * @file scripts/sync-plugin-hooks.mjs
 * Generates `hooks/hooks.json` directly from `buildClaudePluginHooksManifest()` in `src/cli/init.mjs`.
 * Pass `--check` to verify parity without modifying disk.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildClaudePluginHooksManifest } from '../src/cli/init.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(REPO_ROOT, 'hooks', 'hooks.json');

const expected = JSON.stringify(buildClaudePluginHooksManifest(), null, 2) + '\n';
const checkOnly = process.argv.includes('--check');

if (checkOnly) {
  const actual = fs.existsSync(MANIFEST_PATH) ? fs.readFileSync(MANIFEST_PATH, 'utf8') : '';
  if (actual !== expected) {
    process.stderr.write(
      'hooks/hooks.json is out of sync with buildClaudePluginHooksManifest(). Run `node scripts/sync-plugin-hooks.mjs`.\n'
    );
    process.exit(1);
  }
  process.stdout.write('hooks/hooks.json matches buildClaudePluginHooksManifest().\n');
  process.exit(0);
}

fs.writeFileSync(MANIFEST_PATH, expected, 'utf8');
process.stdout.write('Synced hooks/hooks.json from buildClaudePluginHooksManifest().\n');
