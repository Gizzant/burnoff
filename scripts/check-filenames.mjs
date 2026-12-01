#!/usr/bin/env node
/**
 * @file scripts/check-filenames.mjs
 * Rejects process-named filenames (`phase*`, `wave*`, `rank*`, `brief*`, version tags) in JS source & tests.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const TARGETS = ['src', 'bin', 'hooks', 'scripts', 'test', 'packages/burnoff-proxy'];
const BANNED_STEM_RE = /(?:^|[-_.])(?:phase\d*|wave\d*|rank\d*|brief|v\d+)(?:[-_.]|$)/i;

function collectMjsFiles(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectMjsFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      out.push(full);
    }
  }
}

const files = [];
for (const target of TARGETS) {
  collectMjsFiles(path.join(REPO_ROOT, target), files);
}

const offenders = [];
for (const file of files) {
  const stem = path.basename(file, '.mjs').replace(/\.test$/, '');
  if (BANNED_STEM_RE.test(stem)) {
    offenders.push(path.relative(REPO_ROOT, file).replace(/\\/g, '/'));
  }
}

if (offenders.length > 0) {
  console.error('Filename hygiene failed — process/version names found in:');
  for (const rel of offenders.sort()) {
    console.error(`  ${rel}`);
  }
  process.exit(1);
}

console.log(`Filename hygiene OK: ${files.length} .mjs files checked.`);
