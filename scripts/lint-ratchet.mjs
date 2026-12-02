#!/usr/bin/env node
/**
 * @file scripts/lint-ratchet.mjs
 * Compares per-rule ESLint finding counts against `lint-baseline.json` and fails if any rule increases.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const BASELINE_PATH = path.join(REPO_ROOT, 'lint-baseline.json');
const TARGETS = [
  'src',
  'bin',
  'hooks',
  'scripts',
  'test',
  'packages/burnoff-usage-fetch/src',
  'packages/burnoff-usage-fetch/bin',
  'packages/burnoff-usage-fetch/test'
];

function summarizeResults(results) {
  const fatalErrors = [];
  const rules = {};
  const samples = {};
  let total = 0;

  for (const fileResult of results) {
    const relPath = path.relative(REPO_ROOT, fileResult.filePath).replace(/\\/g, '/');
    for (const msg of fileResult.messages) {
      if (msg.fatal || !msg.ruleId) {
        fatalErrors.push(`${relPath}:${msg.line || 0}:${msg.column || 0} ${msg.message}`);
        continue;
      }
      total += 1;
      rules[msg.ruleId] = (rules[msg.ruleId] || 0) + 1;
      if (!samples[msg.ruleId]) samples[msg.ruleId] = [];
      if (samples[msg.ruleId].length < 5) {
        samples[msg.ruleId].push(`${relPath}:${msg.line || 0}`);
      }
    }
  }

  const sortedRules = {};
  for (const key of Object.keys(rules).sort()) {
    sortedRules[key] = rules[key];
  }

  return { fatalErrors, total, rules: sortedRules, samples };
}

function writeBaseline(summary) {
  const payload = {
    version: 1,
    total: summary.total,
    rules: summary.rules
  };
  fs.writeFileSync(BASELINE_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  console.log(
    `Updated lint-baseline.json: ${summary.total} findings across ${Object.keys(summary.rules).length} rules.`
  );
}

function compareWithBaseline(summary) {
  if (!fs.existsSync(BASELINE_PATH)) {
    console.error('Missing lint-baseline.json. Run `node scripts/lint-ratchet.mjs --update` to create it.');
    return 1;
  }

  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  const baseRules = baseline.rules || {};
  const allRuleIds = new Set([...Object.keys(baseRules), ...Object.keys(summary.rules)]);
  const regressions = [];
  const improvements = [];

  for (const ruleId of [...allRuleIds].sort()) {
    const allowed = Number(baseRules[ruleId] || 0);
    const current = Number(summary.rules[ruleId] || 0);
    if (current > allowed) {
      regressions.push({ ruleId, allowed, current, locations: summary.samples[ruleId] || [] });
    } else if (current < allowed) {
      improvements.push({ ruleId, allowed, current });
    }
  }

  if (regressions.length > 0) {
    console.error('ESLint ratchet failed — rule count(s) increased:');
    for (const reg of regressions) {
      const locs = reg.locations.length > 0 ? ` (e.g. ${reg.locations.join(', ')})` : '';
      console.error(`  ${reg.ruleId}: ${reg.allowed} -> ${reg.current} (+${reg.current - reg.allowed})${locs}`);
    }
    return 1;
  }

  if (improvements.length > 0) {
    const details = improvements.map((imp) => `${imp.ruleId} (${imp.allowed} -> ${imp.current})`).join(', ');
    console.log(`Note: baseline can be tightened with --update: ${details}`);
  }

  const baseTotal = Number(baseline.total ?? 0);
  console.log(
    `Lint ratchet OK: ${summary.total} total findings across ${Object.keys(summary.rules).length} rules (baseline <= ${baseTotal}).`
  );
  return 0;
}

async function main() {
  const updateMode = process.argv.includes('--update');
  const eslint = new ESLint({ cwd: REPO_ROOT });
  const results = await eslint.lintFiles(TARGETS);
  const summary = summarizeResults(results);

  if (summary.fatalErrors.length > 0) {
    console.error('ESLint encountered fatal/parse errors:');
    for (const err of summary.fatalErrors) {
      console.error(`  ${err}`);
    }
    process.exitCode = 1;
    return;
  }

  if (updateMode) {
    writeBaseline(summary);
    return;
  }

  process.exitCode = compareWithBaseline(summary);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exitCode = 1;
});
