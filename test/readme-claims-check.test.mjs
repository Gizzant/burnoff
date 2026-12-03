import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkReadmeClaims } from '../scripts/check-readme-claims.mjs';
import { DEFAULT_POLICY } from '../src/config/policy.mjs';
import { RULE_LIST } from '../src/config/rule-registry.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const realReadme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
const realSecurity = fs.readFileSync(path.join(REPO_ROOT, 'SECURITY.md'), 'utf8');
const realManifest = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, 'test/fixtures/transcripts/manifest.json'), 'utf8')
);
const realPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));

test('checkReadmeClaims passes on the repository README.md', () => {
  const res = checkReadmeClaims({
    readme: realReadme,
    packageJson: realPkg,
    policy: DEFAULT_POLICY,
    ruleList: RULE_LIST,
    repoRoot: REPO_ROOT
  });
  assert.equal(res.ok, true, `Expected check:claims pass, got errors:\n${res.errors.join('\n')}`);
});

test('checkReadmeClaims rejects drifted safety defaults, missing Known limitations, bad numbers, and missing repro commands', () => {
  const mutatedProse = realReadme.replace(/opt-in accident backstop/i, 'default-on accident backstop');
  assert.equal(
    checkReadmeClaims({ readme: mutatedProse, packageJson: realPkg, repoRoot: REPO_ROOT }).ok,
    false,
    'must reject default-on accident backstop wording'
  );

  const mutatedYamlSafety = realReadme.replace(
    /(guards:\s*\r?\n\s+mode:\s*guard\r?\n\s+)safety:\s*off/,
    '$1safety: auto'
  );
  assert.notEqual(mutatedYamlSafety, realReadme);
  assert.equal(
    checkReadmeClaims({ readme: mutatedYamlSafety, packageJson: realPkg, repoRoot: REPO_ROOT }).ok,
    false,
    'must reject safety: auto in YAML'
  );

  const withoutLim = realReadme.replace(/^##\s+Known limitations[\s\S]*?(?=^##\s+)/m, '');
  assert.equal(
    checkReadmeClaims({ readme: withoutLim, packageJson: realPkg, repoRoot: REPO_ROOT }).ok,
    false,
    'must reject missing ## Known limitations section'
  );

  const driftedNums = realReadme
    .replace(/maxLines:\s*250/, 'maxLines: 999')
    .replace(/det04Threshold:\s*3/, 'det04Threshold: 9');
  const numRes = checkReadmeClaims({ readme: driftedNums, packageJson: realPkg, repoRoot: REPO_ROOT });
  assert.equal(numRes.ok, false);
  assert.ok(numRes.errors.some((e) => e.includes('maxLines')));
  assert.ok(numRes.errors.some((e) => e.includes('det04Threshold')));

  const badDeps = { ...realPkg, dependencies: { lodash: '^4.17.21' } };
  assert.equal(checkReadmeClaims({ readme: realReadme, packageJson: badDeps, repoRoot: REPO_ROOT }).ok, false);

  const badEngine = { ...realPkg, engines: { node: '>=99.0.0' } };
  assert.equal(checkReadmeClaims({ readme: realReadme, packageJson: badEngine, repoRoot: REPO_ROOT }).ok, false);

  const missingScriptRef = realReadme.replace(/verify-hooks-fire\.mjs/g, 'non-existent-bench-script.mjs');
  assert.equal(checkReadmeClaims({ readme: missingScriptRef, packageJson: realPkg, repoRoot: REPO_ROOT }).ok, false);

  const missingCmdRow = realReadme.replace(
    /`node scripts\/bench-savings\.mjs`/g,
    'Offline fixture run without command'
  );
  assert.equal(checkReadmeClaims({ readme: missingCmdRow, packageJson: realPkg, repoRoot: REPO_ROOT }).ok, false);

  const staleAutoProse = realReadme.replace(/guards\.safety:\s*"on"/, 'guards.safety: "on"|"auto"');
  assert.notEqual(staleAutoProse, realReadme);
  assert.equal(checkReadmeClaims({ readme: staleAutoProse, packageJson: realPkg, repoRoot: REPO_ROOT }).ok, false);

  const staleSecurity = realSecurity.replace(/opt-in accident backstop/i, 'cooperative default-on backstop');
  assert.equal(checkReadmeClaims({ security: staleSecurity, packageJson: realPkg, repoRoot: REPO_ROOT }).ok, false);

  const staleManifest = { ...realManifest, fixtures: [{ ...realManifest.fixtures[0], schemaRev: 4 }] };
  assert.equal(checkReadmeClaims({ manifest: staleManifest, packageJson: realPkg, repoRoot: REPO_ROOT }).ok, false);
});
