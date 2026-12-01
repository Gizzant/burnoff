#!/usr/bin/env node
/**
 * @file scripts/generate-tested-versions.mjs
 * Generates the Tested Client Versions markdown table from `test/fixtures/transcripts/manifest.json`
 * and optionally updates the `<!-- BEGIN:TESTED_VERSIONS -->` block in `README.md`.
 *
 * Usage:
 *   node scripts/generate-tested-versions.mjs [--check]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCliEntrypoint } from '../hooks/hook-io.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(REPO_ROOT, 'test', 'fixtures', 'transcripts', 'manifest.json');
const README_PATH = path.join(REPO_ROOT, 'README.md');
export const BEGIN_MARKER = '<!-- BEGIN:TESTED_VERSIONS -->';
export const END_MARKER = '<!-- END:TESTED_VERSIONS -->';

export function loadTestedVersionsManifest(manifestPath = MANIFEST_PATH) {
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
}

export function renderTestedVersionsMarkdown(manifestPath = MANIFEST_PATH) {
  const manifest = loadTestedVersionsManifest(manifestPath);
  const rows = Array.isArray(manifest.fixtures) ? manifest.fixtures : [];
  const lines = [
    BEGIN_MARKER,
    '| Client | Tested Version | Parser Schema | Cost Support | Fixture |',
    '| :--- | :---: | :---: | :--- | :--- |'
  ];
  for (const row of rows) {
    lines.push(
      `| ${row.client} | \`${row.clientVersion}\` | \`rev ${row.schemaRev}\` | ${row.costSupport} | [\`${path.basename(row.fixture)}\`](${row.fixture}) |`
    );
  }
  lines.push(END_MARKER);
  return lines.join('\n');
}

export function applyTestedVersionsToReadme(readmeText, renderedBlock) {
  const startIdx = readmeText.indexOf(BEGIN_MARKER);
  const endIdx = readmeText.indexOf(END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return readmeText;
  }
  return `${readmeText.slice(0, startIdx)}${renderedBlock}${readmeText.slice(endIdx + END_MARKER.length)}`;
}

if (isCliEntrypoint(import.meta.url)) {
  const block = renderTestedVersionsMarkdown();
  if (!fs.existsSync(README_PATH)) {
    console.log(block);
    process.exit(0);
  }
  const readme = fs.readFileSync(README_PATH, 'utf8');
  if (process.argv.includes('--check')) {
    if (!readme.includes(BEGIN_MARKER) || !readme.includes(block)) {
      console.error(
        'README.md tested-versions matrix is out of date. Run `node scripts/generate-tested-versions.mjs`.'
      );
      process.exit(1);
    }
    console.log('README.md tested-versions matrix is up to date.');
  } else if (readme.includes(BEGIN_MARKER)) {
    const updated = applyTestedVersionsToReadme(readme, block);
    fs.writeFileSync(README_PATH, updated, 'utf8');
    console.log('Updated README.md tested-versions matrix.');
  } else {
    console.log(block);
  }
}
