import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RULE_LIST } from '../src/config/rule-registry.mjs';
import { MAX_PR_ADDED_LINES, checkPrSize, computePrAddedLines } from '../scripts/check-pr-size.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const MAX_RULE_BUDGET = 25;

function readWorkflow(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function extractJobSection(yaml, jobName, nextJobName) {
  const startPattern = new RegExp(`^  ${jobName}:\\r?\\n`, 'm');
  const startMatch = startPattern.exec(yaml);
  assert.ok(startMatch, `Expected job "${jobName}" in workflow`);
  const startIdx = startMatch.index;
  if (!nextJobName) return yaml.slice(startIdx);
  const endPattern = new RegExp(`^  ${nextJobName}:`, 'm');
  const endMatch = endPattern.exec(yaml.slice(startIdx + 1));
  return endMatch ? yaml.slice(startIdx, startIdx + 1 + endMatch.index) : yaml.slice(startIdx);
}

test('RULE_LIST enforces <= 25 rule budget with unique valid IDs', () => {
  assert.ok(
    RULE_LIST.length <= MAX_RULE_BUDGET,
    `Rule budget exceeded: ${RULE_LIST.length} rules registered (cap: ${MAX_RULE_BUDGET}; see ROADMAP.md). Replace or delete an existing rule before adding one.`
  );
  const ids = RULE_LIST.map((r) => r.id);
  const uniqueIds = new Set(ids);
  assert.equal(uniqueIds.size, RULE_LIST.length, 'RULE_LIST must not contain duplicate rule IDs');
  for (const rule of RULE_LIST) {
    assert.equal(typeof rule.id, 'string');
    assert.match(rule.id, /^(?:DET|BO)-[A-Z0-9-]+$/, `Invalid rule ID format: ${rule.id}`);
  }
});

test('CI test job installs devDependencies with npm ci before running npm test', () => {
  const ciYml = readWorkflow('.github/workflows/ci.yml');
  const testJob = extractJobSection(ciYml, 'test', 'pr-size');
  const ciIdx = testJob.indexOf('npm ci');
  const testIdx = testJob.indexOf('npm test');
  assert.ok(ciIdx !== -1, 'CI test job must run npm ci so fast-check tests execute');
  assert.ok(testIdx !== -1, 'CI test job must run npm test');
  assert.ok(ciIdx < testIdx, 'CI test job must run npm ci before npm test');
});

test('CI pr-size job enforces a hard 600-line cap with no override label', () => {
  const ciYml = readWorkflow('.github/workflows/ci.yml');
  const prSizeJob = extractJobSection(ciYml, 'pr-size', null);
  assert.match(prSizeJob, /node scripts\/check-pr-size\.mjs/);
  assert.doesNotMatch(prSizeJob, /::warning::/);
  assert.doesNotMatch(prSizeJob, /override|large-pr|labels\.includes/i);
  assert.equal(MAX_PR_ADDED_LINES, 600);
});

test('computePrAddedLines counts added lines, ignores deletions/binaries/generated paths', () => {
  const numstat = [
    '10\t500\tsrc/ci/ci-gate.mjs',
    '-\t-\tassets/logo.png',
    '120\t40\ttest/fixtures/sample.jsonl',
    '90\t0\tdocs/RULES.md',
    '50\t20\tlint-baseline.json',
    '300\t10\tpackage-lock.json',
    '45\t5\tCHANGELOG.md',
    '80\t10\ttest/fixtures/{old.json => new.json}',
    '15\t3\tsrc/{old.mjs => new.mjs}'
  ].join('\n');

  assert.equal(computePrAddedLines(numstat), 25);
  assert.deepEqual(checkPrSize({ numstat: '600\t0\tsrc/a.mjs', maxLines: 600 }), {
    ok: true,
    addedLines: 600,
    maxLines: 600
  });
  assert.deepEqual(checkPrSize({ numstat: '601\t0\tsrc/a.mjs', maxLines: 600 }), {
    ok: false,
    addedLines: 601,
    maxLines: 600
  });
});

test('scripts/check-pr-size.mjs CLI fails closed when BASE_SHA or HEAD_SHA is missing', () => {
  const env = { ...process.env };
  delete env.BASE_SHA;
  delete env.HEAD_SHA;
  const res = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'check-pr-size.mjs')], {
    env,
    encoding: 'utf8',
    windowsHide: true
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Missing BASE_SHA or HEAD_SHA/);
});

test('Turn-0 startup lint workflow uses bash with set -euo pipefail before pipeline', () => {
  const wf = readWorkflow('.github/workflows/burnoff-startup-lint.yml');
  const stepIdx = wf.indexOf('Run Repo-Local Turn-0 Startup Audit');
  assert.ok(stepIdx !== -1, 'Expected Run Repo-Local Turn-0 Startup Audit step');
  const stepBlock = wf.slice(stepIdx);
  const shellIdx = stepBlock.search(/shell:\s*bash/);
  const pipefailIdx = stepBlock.indexOf('set -euo pipefail');
  const teeIdx = stepBlock.indexOf('| tee burnoff-startup-lint.txt');
  assert.ok(shellIdx !== -1, 'Startup lint step must specify shell: bash');
  assert.ok(pipefailIdx !== -1, 'Startup lint step must enable set -euo pipefail');
  assert.ok(teeIdx !== -1, 'Startup lint step must pipe to tee burnoff-startup-lint.txt');
  assert.ok(pipefailIdx < teeIdx, 'set -euo pipefail must appear before | tee pipeline');
});

test('burnoff-pr-gate workflow pins valid 40-char SHAs without broken artifact refs', () => {
  const wf = readWorkflow('.github/workflows/burnoff-pr-gate.yml');
  const refs = [...wf.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1]);
  assert.ok(refs.length >= 4, 'Expected action uses: entries in burnoff-pr-gate.yml');
  for (const ref of refs) {
    assert.match(ref, /@[0-9a-f]{40}$/i, `Action must be pinned to 40-char SHA: ${ref}`);
  }
  assert.doesNotMatch(wf, /ea165f8d65b6e75b5fd2b08d0cbd28a89f188154/);
  assert.doesNotMatch(wf, /d3f86a106a0bac45b975a62879b590290c2497ec/);
  const uploadIdx = wf.indexOf('Upload PR attribution artifact');
  assert.ok(uploadIdx !== -1, 'Expected Upload PR attribution artifact step');
  const uploadBlock = wf.slice(uploadIdx, wf.indexOf('pr-comment:', uploadIdx));
  assert.match(uploadBlock, /include-hidden-files:\s*true/);
});

test('scripts/run-tests.mjs isolates outer GitHub Actions event env vars from unit tests', () => {
  const runnerSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'run-tests.mjs'), 'utf8');
  assert.match(runnerSrc, /delete testEnv\.GITHUB_ACTIONS/);
  assert.match(runnerSrc, /delete testEnv\.GITHUB_EVENT_PATH/);
  assert.match(runnerSrc, /delete testEnv\.GITHUB_WORKSPACE/);
});
