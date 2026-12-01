#!/usr/bin/env node
/**
 * @file scripts/generate-rules-doc.mjs
 * Generates `docs/RULES.md` from `RULE_LIST` / `formatRuleRegistryMarkdownTable()`.
 * Usage:
 *   node scripts/generate-rules-doc.mjs [--check]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatRuleRegistryMarkdownTable, RULE_LIST } from '../src/config/rule-registry.mjs';
import { isCliEntrypoint } from '../hooks/hook-io.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const OUTPUT_PATH = path.join(REPO_ROOT, 'docs', 'RULES.md');

export function renderRulesMarkdown() {
  return [
    '# Burnoff Rule Registry',
    '',
    '> Auto-generated from `src/config/rule-registry.mjs` (`node scripts/generate-rules-doc.mjs`). Do not edit manually.',
    '',
    `Registered rules: **${RULE_LIST.length}**`,
    '',
    formatRuleRegistryMarkdownTable(),
    ''
  ].join('\n');
}

if (isCliEntrypoint(import.meta.url)) {
  const expected = renderRulesMarkdown();
  if (process.argv.includes('--check')) {
    const actual = fs.existsSync(OUTPUT_PATH) ? fs.readFileSync(OUTPUT_PATH, 'utf8') : '';
    if (actual !== expected) {
      console.error('docs/RULES.md is out of date. Run `node scripts/generate-rules-doc.mjs`.');
      process.exit(1);
    }
    console.log(`docs/RULES.md is up to date (${RULE_LIST.length} rules).`);
  } else {
    fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
    fs.writeFileSync(OUTPUT_PATH, expected, 'utf8');
    console.log(`Wrote docs/RULES.md (${RULE_LIST.length} rules).`);
  }
}
