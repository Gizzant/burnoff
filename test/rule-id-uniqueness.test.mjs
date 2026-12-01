/**
 * @file test/rule-id-uniqueness.test.mjs
 * CI guard ensuring every Burnoff rule ID (`BO-XXX-NN`) maps to a single owner
 * and unique lint title across `src/` `.mjs` files.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RULE_REGISTRY, isRegisteredRuleId } from '../src/config/rule-registry.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

// Pre-existing umbrella rules that emit a fixed set of sub-titles under one check.
// Any new title reusing one of these IDs (or any other ID) will fail CI.
const LEGACY_MULTI_SUBTITLE_ALLOWLIST = Object.freeze({
  'BO-CFG-11': Object.freeze(['Subagent Definition Mutation Risk', 'Volatile Prompt Prefix Risk']),
  'BO-CFG-12': Object.freeze(['Burnoff Startup Notice', 'Conflicting directives detected', 'Rule contradiction']),
  'BO-CFG-16': Object.freeze([
    'Shadowed Skill',
    'Skill Description Exceeds Harness Limit',
    'Skill Frontmatter Incomplete',
    'Skill Frontmatter Trigger Hijack Pattern',
    'Skills Path Placement Note'
  ]),
  'BO-CFG-20': Object.freeze([
    'Exit-2 PostToolUse Hook Appends Without Replacing',
    'Stacked Context-Adding Hooks',
    'Stacked UserPromptSubmit Hooks',
    'Volatile UserPromptSubmit Hook Injection'
  ]),
  'BO-CFG-22': Object.freeze(['OpusPlan Mode Toggle Cache Rebuild Risk', 'Skill/Command Model Frontmatter Cache Bust']),
  'BO-CFG-23': Object.freeze([
    '1h Prompt-Cache TTL Opportunity',
    'Invalid Prompt-Cache TTL Value',
    'Prompt Cache Pinned to 5m TTL',
    'Prompt Caching Disabled via Env',
    'Prompt-Cache TTL Env Override',
    'Subagent 1h Cache TTL Opportunity'
  ]),
  'BO-MCP-10': Object.freeze(['CACHE-BACKFIRE TRAP', 'Eager MCP Coarse Meta-Tool Coaching'])
});

// Pre-existing IDs shared intentionally across runtime/audit/startup modules.
const EXPECTED_MULTI_FILE_OWNERS = Object.freeze({
  'BO-CFG-12': Object.freeze([
    'src/cli/startup-audit.mjs',
    'src/cli/startup-audit/rules-hygiene.mjs',
    'src/guards/session-hook.mjs'
  ]),
  'BO-GW-01': Object.freeze(['src/cli/audit.mjs', 'src/guards/prefix-guard.mjs']),
  'BO-MOD-02': Object.freeze(['src/guards/pre-tool-engine.mjs', 'src/guards/prefix-guard.mjs']),
  'BO-TTL-03': Object.freeze(['src/guards/pre-tool-engine.mjs', 'src/guards/prompt-guard.mjs'])
});

function walkMjsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMjsFiles(full, out);
    } else if (entry.name.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out;
}

function scanSourceFilesForRuleIds(fileEntries) {
  const titlesById = new Map();
  const filesById = new Map();

  const parenTitleRe = /(['"`])([^'"`\r\n]+?)\s*\((BO-[A-Z]+-\d+)\)\s*:/g;
  const bracketTitleRe = /\[Burnoff\s+(BO-[A-Z]+-\d+)\s+([^\]]+)\]/g;
  const idPropRe = /\b(?:ruleId|detectorId)\s*:\s*['"](BO-[A-Z]+-\d+)['"]/g;

  const recordFile = (id, relPath) => {
    if (!filesById.has(id)) filesById.set(id, new Set());
    filesById.get(id).add(relPath);
  };

  for (const { relPath, content } of fileEntries) {
    if (relPath === 'src/config/rule-registry.mjs') continue;
    for (const line of content.split(/\r?\n/)) {
      if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) continue;

      let m;
      parenTitleRe.lastIndex = 0;
      while ((m = parenTitleRe.exec(line)) !== null) {
        const title = m[2].trim();
        const id = m[3];
        if (!titlesById.has(id)) titlesById.set(id, new Set());
        titlesById.get(id).add(title);
        recordFile(id, relPath);
      }

      bracketTitleRe.lastIndex = 0;
      while ((m = bracketTitleRe.exec(line)) !== null) {
        recordFile(m[1], relPath);
      }

      idPropRe.lastIndex = 0;
      while ((m = idPropRe.exec(line)) !== null) {
        recordFile(m[1], relPath);
      }
    }
  }

  return { titlesById, filesById };
}

function findRuleIdCollisions(fileEntries) {
  const { titlesById, filesById } = scanSourceFilesForRuleIds(fileEntries);
  const titleCollisions = [];
  const fileCollisions = [];

  for (const [id, titlesSet] of [...titlesById.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const actualTitles = [...titlesSet].sort();
    const allowlisted = LEGACY_MULTI_SUBTITLE_ALLOWLIST[id];
    if (allowlisted) {
      const expected = [...allowlisted].sort();
      if (actualTitles.length !== expected.length || actualTitles.some((t, i) => t !== expected[i])) {
        titleCollisions.push({ id, actualTitles, expectedTitles: expected });
      }
    } else if (actualTitles.length !== 1) {
      titleCollisions.push({ id, actualTitles, expectedTitles: null });
    }
  }

  for (const [id, filesSet] of [...filesById.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const actualFiles = [...filesSet].sort();
    const allowlisted = EXPECTED_MULTI_FILE_OWNERS[id];
    if (allowlisted) {
      const expected = [...allowlisted].sort();
      if (actualFiles.length !== expected.length || actualFiles.some((f, i) => f !== expected[i])) {
        fileCollisions.push({ id, actualFiles, expectedFiles: expected });
      }
    } else if (actualFiles.length > 1) {
      fileCollisions.push({ id, actualFiles, expectedFiles: null });
    }
  }

  return { titlesById, filesById, titleCollisions, fileCollisions };
}

test('CI guard: every BO-XXX-NN lint title and ruleId owner in src/**/*.mjs is unique', () => {
  const srcDir = path.join(REPO_ROOT, 'src');
  const fileEntries = walkMjsFiles(srcDir).map((fullPath) => ({
    relPath: path.relative(REPO_ROOT, fullPath).replace(/\\/g, '/'),
    content: fs.readFileSync(fullPath, 'utf8')
  }));

  const { titlesById, filesById, titleCollisions, fileCollisions } = findRuleIdCollisions(fileEntries);

  assert.deepEqual(
    titleCollisions,
    [],
    `Duplicate or drifted <Title> (BO-XXX-NN) mappings: ${JSON.stringify(titleCollisions)}`
  );
  assert.deepEqual(fileCollisions, [], `Cross-file BO-XXX-NN owner collisions: ${JSON.stringify(fileCollisions)}`);

  for (const id of ['BO-CFG-20', 'BO-CFG-21', 'BO-CFG-22', 'BO-CFG-24', 'BO-CFG-25', 'BO-CFG-26']) {
    assert.ok(titlesById.has(id), `Expected ${id} to be matched in src/**/*.mjs`);
  }

  assert.deepEqual([...(titlesById.get('BO-CFG-24') || [])], ['Subagent Model Inherit Overhead']);
  assert.deepEqual(
    [...(titlesById.get('BO-CFG-25') || [])],
    ['Antigravity Custom Agent excludeDefaultComponents Opportunity']
  );
  assert.deepEqual([...(titlesById.get('BO-CFG-26') || [])], ['Cold Subagent Prompt Tax']);

  assert.deepEqual([...(filesById.get('BO-CFG-24') || [])], ['src/cli/startup-audit.mjs']);
  assert.deepEqual([...(filesById.get('BO-CFG-25') || [])], ['src/cli/startup-audit.mjs']);
  assert.deepEqual([...(filesById.get('BO-CFG-26') || [])], ['src/cli/startup-audit.mjs']);
  assert.deepEqual([...(filesById.get('BO-READ-01') || [])], ['src/cli/audit.mjs']);
  assert.deepEqual([...(filesById.get('BO-CMP-02') || [])], ['src/cli/audit.mjs']);
});

test('CI guard self-test: catches duplicate <Title> (BO-XXX-NN), allowlist drift, and cross-file BO-SEC-08 reuse', () => {
  const duplicateTitle = findRuleIdCollisions([
    {
      relPath: 'src/a.mjs',
      content: [
        "const a = { ruleId: 'BO-CFG-21', message: 'Code-Intelligence Plugin Missing Language Server Binary (BO-CFG-21): missing.' };",
        "const b = { ruleId: 'BO-CFG-21', message: 'Duplicate Title (BO-CFG-21): collision.' };"
      ].join('\n')
    }
  ]);
  assert.equal(duplicateTitle.titleCollisions.length, 1);
  assert.equal(duplicateTitle.titleCollisions[0].id, 'BO-CFG-21');

  const driftedAllowlist = findRuleIdCollisions([
    {
      relPath: 'src/cli/startup-audit/hook-audit.mjs',
      content: [
        "const a = 'Volatile UserPromptSubmit Hook Injection (BO-CFG-20): x';",
        "const b = 'Stacked UserPromptSubmit Hooks (BO-CFG-20): x';",
        "const c = 'Stacked Context-Adding Hooks (BO-CFG-20): x';",
        "const d = 'Exit-2 PostToolUse Hook Appends Without Replacing (BO-CFG-20): x';",
        "const e = 'Subagent Model Inherit Overhead (BO-CFG-20): x';"
      ].join('\n')
    }
  ]);
  assert.equal(driftedAllowlist.titleCollisions.length, 1);
  assert.equal(driftedAllowlist.titleCollisions[0].id, 'BO-CFG-20');

  const crossFile = findRuleIdCollisions([
    { relPath: 'src/cli/startup-audit/jsonc.mjs', content: "lints.push({ ruleId: 'BO-SEC-08', message: 'x' });" },
    { relPath: 'src/guards/pre-tool-engine.mjs', content: "advisory({ detectorId: 'BO-SEC-08', reason: 'y' });" }
  ]);
  assert.equal(crossFile.fileCollisions.length, 1);
  assert.equal(crossFile.fileCollisions[0].id, 'BO-SEC-08');
});

test('CI guard: every DET-* and BO-* rule ID emitted in src/ is registered in rule-registry.mjs', () => {
  const srcDir = path.join(REPO_ROOT, 'src');
  const ruleRe = /\b(DET-\d+|BO-[A-Z]+-\d+)\b/g;
  const unregistered = [];
  for (const fullPath of walkMjsFiles(srcDir)) {
    const relPath = path.relative(REPO_ROOT, fullPath).replace(/\\/g, '/');
    if (relPath === 'src/config/rule-registry.mjs') continue;
    const text = fs.readFileSync(fullPath, 'utf8');
    for (const m of text.matchAll(ruleRe)) {
      if (!isRegisteredRuleId(m[1])) {
        unregistered.push(`${m[1]} (${relPath})`);
      }
    }
  }
  assert.deepEqual([...new Set(unregistered)], []);

  for (const [id, meta] of Object.entries(RULE_REGISTRY)) {
    assert.equal(meta.id, id);
    assert.ok(meta.domain && typeof meta.domain === 'string', `${id} missing domain`);
    assert.ok(meta.summary && typeof meta.summary === 'string', `${id} missing summary`);
    assert.ok(Array.isArray(meta.owners) && meta.owners.length > 0, `${id} missing owners`);
  }
});
