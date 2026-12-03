#!/usr/bin/env node
/**
 * @file scripts/check-readme-claims.mjs
 * Verifies README.md safety defaults, Known limitations, YAML policy defaults,
 * Node/version/dependency claims, and proof reproduction commands match code.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY, parseSimpleYaml } from '../src/config/policy.mjs';
import { RULE_LIST } from '../src/config/rule-registry.mjs';
import { SCHEMA_REV } from '../src/storage/jsonl-parser.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** @param {string} readme @param {RegExp} headingRe */
function extractMarkdownSection(readme, headingRe) {
  const m = readme.match(headingRe);
  if (!m || m.index === undefined) return null;
  const start = m.index + m[0].length;
  const rest = readme.slice(start);
  const nextHeading = rest.search(/\r?\n##\s+/);
  return nextHeading === -1 ? rest : rest.slice(0, nextHeading);
}

/** @param {string} readme @param {any} policy @param {string[]} errors */
function checkYamlDefaults(readme, policy, errors) {
  const yamlMatch = readme.match(/```yaml\r?\n([\s\S]*?)```/);
  if (!yamlMatch) {
    errors.push('README.md missing ```yaml policy example block');
    return;
  }
  /** @type {any} */
  const parsed = parseSimpleYaml(yamlMatch[1]) || {};
  const { guards = {}, readClamp = {}, postTool = {}, ciBudgetGate = {} } = parsed;
  const expected = [
    ['guards.safety', guards.safety, policy.guards.safety],
    ['guards.det04Threshold', guards.det04Threshold, policy.guards.det04Threshold],
    ['readClamp.maxLines', readClamp.maxLines, policy.readClamp.maxLines],
    ['readClamp.maxBytes', readClamp.maxBytes, policy.readClamp.maxBytes],
    ['readClamp.markdownMaxLines', readClamp.markdownMaxLines, policy.readClamp.markdownMaxLines],
    ['readClamp.markdownMaxBytes', readClamp.markdownMaxBytes, policy.readClamp.markdownMaxBytes],
    ['postTool.minBytesToCompress', postTool.minBytesToCompress, policy.postTool.minBytesToCompress],
    ['postTool.webFetchMaxTokens', postTool.webFetchMaxTokens, policy.postTool.webFetchMaxTokens],
    ['ciBudgetGate.maxPrCostUsd', ciBudgetGate.maxPrCostUsd, policy.ciBudgetGate.maxPrCostUsd],
    ['ciBudgetGate.maxPrTokens', ciBudgetGate.maxPrTokens, policy.ciBudgetGate.maxPrTokens],
    [
      'ciBudgetGate.minCacheHitPct',
      ciBudgetGate.minCacheHitPct,
      Math.round((1 - policy.ciBudgetGate.maxCacheMissRatio) * 100)
    ],
    [
      'ciBudgetGate.maxWasteRatioPct',
      ciBudgetGate.maxWasteRatioPct,
      Math.round(policy.ciBudgetGate.maxWasteRatio * 100)
    ]
  ];
  for (const [key, actual, want] of expected) {
    if (actual !== want) errors.push(`README YAML ${key}=${JSON.stringify(actual)} expected ${JSON.stringify(want)}`);
  }
}

/** @param {string} readme @param {string} repoRoot @param {string[]} errors */
function checkLatencyProofTable(readme, repoRoot, errors) {
  const section = extractMarkdownSection(readme, /^##\s+Measured Latency & Reproducible Proof\s*$/m);
  if (!section) {
    errors.push('README.md missing `## Measured Latency & Reproducible Proof` section');
    return;
  }
  const tableRows = section
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('|') && l.endsWith('|'));
  const dataRows = tableRows.slice(2);
  if (dataRows.length === 0) {
    errors.push('README.md Measured Latency table has no data rows');
    return;
  }
  for (const row of dataRows) {
    if (!/`(?:node|npm)\s+[^`]+`/.test(row)) {
      errors.push(`Measured Latency row missing backticked reproduction command: ${row.slice(0, 80)}`);
    }
    for (const ref of row.matchAll(/\b(?:scripts|test)\/[A-Za-z0-9_./-]+\.mjs\b/g)) {
      if (!fs.existsSync(path.join(repoRoot, ref[0]))) {
        errors.push(`Measured Latency row references missing script/test: ${ref[0]}`);
      }
    }
  }
}

/** @param {{ readme: string, security: string, manifest: any, schemaRev: number, errors: string[] }} ctx */
function checkSafetyAndSchemaParity({ readme, security, manifest, schemaRev, errors }) {
  if (/guards\.safety:\s*"?on"?\s*\|\s*"?auto"?/i.test(readme)) {
    errors.push('README.md still presents deprecated `guards.safety: "auto"` as an active option');
  }
  if (/guards\.safety:\s*off[^\n]*\|\s*`?auto`?/i.test(readme)) {
    errors.push('README.md client matrix still lists deprecated `auto` safety mode');
  }
  if (/safety:\s*off\s*#[^\n]*"auto"\s*\(defers/i.test(readme)) {
    errors.push('README.md YAML comment still claims deprecated `"auto"` defers DET-01/02');
  }
  if (/default-on backstop|guards\.safety:\s*`?auto`?\s*\(default\)/i.test(security)) {
    errors.push('SECURITY.md still describes `guards.safety: auto` / default-on safety backstop');
  }
  const claudeFixture = Array.isArray(manifest?.fixtures)
    ? manifest.fixtures.find((/** @type {any} */ f) => f?.clientKey === 'claude-code')
    : null;
  if (claudeFixture?.schemaRev !== schemaRev) {
    errors.push(`manifest.json claude-code schemaRev=${claudeFixture?.schemaRev} expected ${schemaRev}`);
  }
  if (!readme.includes(`\`rev ${schemaRev}\``)) {
    errors.push(`README.md tested-versions table missing Claude Code \`rev ${schemaRev}\``);
  }
}

/** @param {{ readme: string, packageJson: any, policy: any, ruleList: any, errors: string[] }} ctx */
function checkSurfaceClaims({ readme, packageJson, policy, ruleList, errors }) {
  if (/default-on accident backstop/i.test(readme)) {
    errors.push('README.md still describes safety backstop as default-on instead of opt-in `off`');
  }
  const knownLim = extractMarkdownSection(readme, /^##\s+Known limitations\s*$/im);
  const limBullets = knownLim ? knownLim.split(/\r?\n/).filter((l) => /^\s*[-*]\s+\S/.test(l)) : [];
  if (limBullets.length < 3) errors.push('README.md must include `## Known limitations` with >= 3 bullet points');
  if (readme.includes('`0` runtime npm deps') && Object.keys(packageJson.dependencies || {}).length !== 0) {
    errors.push('README.md claims `0` runtime npm deps but package.json has dependencies');
  }
  const engineFloor = String(packageJson?.engines?.node || '');
  if (!engineFloor || !readme.includes(`Node.js \`${engineFloor}\``)) {
    errors.push(`README.md missing matching Node.js engine floor \`${engineFloor}\``);
  }
  if (!readme.includes(`Burnoff (\`v${packageJson.version}\`)`)) {
    errors.push(`README.md missing Burnoff (\`v${packageJson.version}\`) version pin`);
  }
  if (!readme.includes(`${policy.postTool.retentionDays}-day TTL`)) {
    errors.push(`README.md missing ${policy.postTool.retentionDays}-day TTL retention claim`);
  }
  if (!readme.includes(`${policy.readClamp.maxLines}-line cap`)) {
    errors.push(`README.md missing ${policy.readClamp.maxLines}-line cap read-clamp claim`);
  }
  if (!Array.isArray(ruleList) || ruleList.length > 25) {
    errors.push(`RULE_LIST exceeds hard rule budget of 25 (got ${ruleList?.length})`);
  }
}

/**
 * Validates README/SECURITY/manifest claims against code truth (`DEFAULT_POLICY`, `RULE_LIST`, `SCHEMA_REV`, `package.json`).
 * @param {{ readme?: string, security?: string, manifest?: any, schemaRev?: number, packageJson?: any, policy?: any, ruleList?: any, repoRoot?: string }} [options]
 */
export function checkReadmeClaims(options = {}) {
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : REPO_ROOT;
  const readme = options.readme ?? fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  const security = options.security ?? fs.readFileSync(path.join(repoRoot, 'SECURITY.md'), 'utf8');
  const manifest =
    options.manifest ??
    JSON.parse(fs.readFileSync(path.join(repoRoot, 'test/fixtures/transcripts/manifest.json'), 'utf8'));
  const schemaRev = options.schemaRev ?? SCHEMA_REV;
  const packageJson = options.packageJson ?? JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const policy = options.policy ?? DEFAULT_POLICY;
  const ruleList = options.ruleList ?? RULE_LIST;
  /** @type {string[]} */
  const errors = [];

  checkSurfaceClaims({ readme, packageJson, policy, ruleList, errors });
  checkSafetyAndSchemaParity({ readme, security, manifest, schemaRev, errors });
  checkYamlDefaults(readme, policy, errors);
  checkLatencyProofTable(readme, repoRoot, errors);
  return { ok: errors.length === 0, errors, checksRun: 9 };
}

/** @returns {number} */
export function runCli() {
  const res = checkReadmeClaims();
  if (!res.ok) {
    for (const err of res.errors) console.error(`::error::check-readme-claims: ${err}`);
    return 1;
  }
  console.log(`README claims parity OK (${res.checksRun} claim groups verified against code).`);
  return 0;
}

const isEntrypoint = Boolean(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isEntrypoint) process.exitCode = runCli();
