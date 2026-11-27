import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildClaudeHooksConfig } from '../src/cli/init.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('zero legacy brand strings across shipped files', () => {
  const legacyRegex = new RegExp(
    [
      'ctx' + 'top',
      'high' + 'beam',
      'attention[-_]' + 'horizon',
      'ga-visual' + 'izer-v2',
      'pro_' + 'license',
      'ah-status' + 'line',
      '\\bHB' + '-(?:CFG|MCP|SEC)-',
      '\\ba' + 'gy',
      'default' + '_api:',
      'phase0' + '_'
    ].join('|'),
    'i'
  );

  const hits = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(mjs|json|ya?ml|md)$/i.test(entry.name)) {
        const text = fs.readFileSync(full, 'utf8');
        if (legacyRegex.test(text)) hits.push(path.relative(REPO_ROOT, full));
      }
    }
  };

  for (const sub of ['bin', 'hooks', 'src', '.github', 'test']) {
    walk(path.join(REPO_ROOT, sub));
  }
  for (const rootFile of ['package.json', 'README.md']) {
    const p = path.join(REPO_ROOT, rootFile);
    if (fs.existsSync(p) && legacyRegex.test(fs.readFileSync(p, 'utf8'))) {
      hits.push(rootFile);
    }
  }

  assert.deepEqual(hits, [], `Unexpected legacy brand leaks: ${hits.join(', ')}`);
});

test('package.json has 0 runtime dependencies and clean ESM surface', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'burnoff');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.license, 'MIT');
  assert.deepEqual(pkg.dependencies || {}, {});
  assert.equal(pkg.bin?.burnoff, './bin/burnoff.mjs');
});

test('hook wiring is limited to PreToolUse, PostToolUse, and PostToolUseFailure', () => {
  const generated = buildClaudeHooksConfig();
  assert.deepEqual(Object.keys(generated).sort(), ['PostToolUse', 'PostToolUseFailure', 'PreToolUse']);

  const hooksJsonPath = path.join(REPO_ROOT, 'hooks', 'hooks.json');
  if (fs.existsSync(hooksJsonPath)) {
    const disk = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
    assert.deepEqual(Object.keys(disk.hooks || {}).sort(), ['PostToolUse', 'PreToolUse']);
  }
});

test('GitHub workflow uses SHA-pinned actions and least-privilege permissions', () => {
  const wfPath = path.join(REPO_ROOT, '.github', 'workflows', 'burnoff-pr-gate.yml');
  const yml = fs.readFileSync(wfPath, 'utf8');
  assert.match(yml, /^permissions:\s*\r?\n\s+contents:\s+read/m);
  assert.match(yml, /\.burnoff-ci\//);
  assert.match(yml, /npx -y burnoff@1\.2\.0 pr-cost/);
  assert.match(yml, /npx -y burnoff@1\.2\.0 ci-gate --input \.burnoff-ci\/pr-cost\.json/);

  const usesMatches = [...yml.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1]);
  assert.ok(usesMatches.length >= 4, 'Expected SHA-pinned workflow actions');
  for (const ref of usesMatches) {
    assert.match(ref, /@[0-9a-f]{40}$/i, `Action must be pinned to 40-char SHA: ${ref}`);
  }
});

test('README leads with guardrails and CI spend gates rather than token-compressor framing', () => {
  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const first300 = readme.slice(0, 300);
  assert.match(first300, /Deterministic circuit breakers/i);
  assert.equal(/token compressor/i.test(first300), false);
});
