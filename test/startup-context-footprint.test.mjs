/**
 * @file test/startup-context-footprint.test.mjs
 * The startup audit must count what Claude Code really loads at Turn 0: files pulled in by `@path`
 * imports (up to four hops) and the auto-memory `MEMORY.md` index (first 200 lines or 25 KB).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  AUTO_MEMORY_MAX_BYTES,
  AUTO_MEMORY_MAX_LINES,
  collectClaudeMdImports,
  extractClaudeMdImportPaths,
  resolveAutoMemoryIndex
} from '../src/cli/startup-audit/context-footprint.mjs';
import { runClaudeStartupAudit } from '../src/cli/startup-audit.mjs';

function footprintFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-brief-1221-'));
  const home = path.join(tmp, 'home');
  const proj = path.join(home, 'work', 'proj');
  fs.mkdirSync(path.join(proj, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  return { tmp, home, proj };
}

const filler = (bytes) => 'lorem ipsum dolor sit amet consectetur\n'.repeat(Math.ceil(bytes / 39)).slice(0, bytes);

test('extractClaudeMdImportPaths finds @imports and skips code spans, fences, and email-like text', () => {
  const md = [
    'See @README.md and @docs/git\\ flow.md for details, plus @~/notes/me.md.',
    'Literal `@package.json` stays literal; mail me at dev@example.com.',
    '```',
    '@inside/fence.md',
    '```',
    '- workflow (@docs/workflow.md)'
  ].join('\n');
  assert.deepEqual(extractClaudeMdImportPaths(md), [
    'README.md',
    'docs/git flow.md',
    '~/notes/me.md',
    'docs/workflow.md'
  ]);
});

test('collectClaudeMdImports follows nested imports up to four hops, once each, relative to the importing file', () => {
  const fx = footprintFixture();
  try {
    const root = path.join(fx.proj, 'CLAUDE.md');
    fs.writeFileSync(root, '# proj\n@docs/a.md\n@docs/a.md\n@missing.md\n', 'utf8');
    // a -> b -> c -> d -> e: e is a fifth hop and must not load. Nested paths resolve next to their importer.
    for (const [name, next] of [
      ['a', 'b'],
      ['b', 'c'],
      ['c', 'd'],
      ['d', 'e'],
      ['e', null]
    ]) {
      fs.writeFileSync(path.join(fx.proj, 'docs', `${name}.md`), `${name}\n${next ? `@${next}.md\n` : ''}`, 'utf8');
    }
    const res = collectClaudeMdImports([root], { homeDir: fx.home, cwd: fx.proj });
    assert.deepEqual(
      res.files.map((f) => [path.basename(f.path), f.hops]),
      [
        ['a.md', 1],
        ['b.md', 2],
        ['c.md', 3],
        ['d.md', 4]
      ]
    );
    assert.ok(res.totalTokensEst > 0);
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test('collectClaudeMdImports in repo-only mode ignores imports that resolve outside the workspace', () => {
  const fx = footprintFixture();
  try {
    fs.writeFileSync(path.join(fx.home, 'personal.md'), filler(4000), 'utf8');
    fs.writeFileSync(path.join(fx.proj, 'docs', 'in.md'), filler(4000), 'utf8');
    const root = path.join(fx.proj, 'CLAUDE.md');
    fs.writeFileSync(root, '@~/personal.md\n@docs/in.md\n', 'utf8');
    const all = collectClaudeMdImports([root], { homeDir: fx.home, cwd: fx.proj });
    const repoOnly = collectClaudeMdImports([root], { homeDir: fx.home, cwd: fx.proj, repoOnly: true });
    assert.equal(all.files.length, 2);
    assert.deepEqual(
      repoOnly.files.map((f) => path.basename(f.path)),
      ['in.md']
    );
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test('resolveAutoMemoryIndex finds the project MEMORY.md, caps it at 200 lines / 25 KB, and honors the off switches', () => {
  const fx = footprintFixture();
  try {
    const slug = fx.proj.replace(/[^a-zA-Z0-9]/g, '-');
    const memDir = path.join(fx.home, '.claude', 'projects', slug, 'memory');
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(path.join(memDir, 'MEMORY.md'), filler(60_000), 'utf8');
    const base = { homeDir: fx.home, cwd: path.join(fx.proj, 'docs'), env: {} };

    const mem = resolveAutoMemoryIndex(base);
    assert.ok(mem, 'memory index found from a subdirectory of the repo');
    assert.equal(mem.truncated, true);
    assert.ok(mem.chars <= AUTO_MEMORY_MAX_BYTES);
    assert.ok(mem.chars <= AUTO_MEMORY_MAX_LINES * 39);
    assert.equal(mem.tokensEst, Math.ceil(mem.chars / 4));

    assert.equal(resolveAutoMemoryIndex({ ...base, env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } }), null);
    const off = [{ label: '.claude/settings.json', doc: { parsed: { autoMemoryEnabled: false } } }];
    assert.equal(resolveAutoMemoryIndex({ ...base, settingsLayers: off }), null);
    assert.equal(resolveAutoMemoryIndex({ ...base, repoOnly: true }), null);

    const custom = path.join(fx.home, 'my-memory');
    fs.mkdirSync(custom, { recursive: true });
    fs.writeFileSync(path.join(custom, 'MEMORY.md'), 'one line\n', 'utf8');
    const viaSetting = resolveAutoMemoryIndex({
      ...base,
      settingsLayers: [{ label: '~/.claude/settings.json', doc: { parsed: { autoMemoryDirectory: '~/my-memory' } } }]
    });
    assert.equal(viaSetting.truncated, false);
    assert.equal(viaSetting.chars, 9);
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test('startup audit counts imported files in the rules-bloat check and reports the auto-memory index', () => {
  const fx = footprintFixture();
  try {
    // A 60-byte CLAUDE.md that imports 89 KB: invisible to the audit before this change.
    fs.writeFileSync(path.join(fx.proj, 'CLAUDE.md'), '# proj\n@docs/big.md\n', 'utf8');
    fs.writeFileSync(path.join(fx.proj, 'docs', 'big.md'), filler(89_000), 'utf8');
    const slug = fx.proj.replace(/[^a-zA-Z0-9]/g, '-');
    const memDir = path.join(fx.home, '.claude', 'projects', slug, 'memory');
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(path.join(memDir, 'MEMORY.md'), filler(23_000), 'utf8');

    const res = runClaudeStartupAudit({ homeDir: fx.home, cwd: fx.proj, env: {} });
    const bucket = res.rulesAudit.byHarness.claudeCode;
    assert.equal(bucket.status, 'warn');
    assert.equal(bucket.importedFiles.length, 1);
    assert.ok(bucket.importedTokensEst >= 22_000);
    assert.ok(bucket.totalTokensEst >= 22_000);
    assert.ok(bucket.autoMemory.tokensEst > 0);
    const advisory = bucket.advisories.find((a) => a.includes('@import'));
    assert.ok(advisory, 'advisory names the imported files');
    assert.match(advisory, /docs\/big\.md/);
    assert.match(advisory, /auto-memory index/);
    assert.ok(res.summary.issueCount >= 1);
    assert.ok(res.summary.estimatedTurn0ReclaimableTokens >= 14_000);

    // Repo-only (CI) runs never read the user's memory directory.
    const ci = runClaudeStartupAudit({ homeDir: fx.home, cwd: fx.proj, env: {}, repoOnly: true });
    assert.equal(ci.rulesAudit.byHarness.claudeCode.autoMemory, null);
    assert.equal(ci.rulesAudit.byHarness.claudeCode.importedFiles.length, 1);
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test('a lean CLAUDE.md with a small import stays quiet', () => {
  const fx = footprintFixture();
  try {
    fs.writeFileSync(path.join(fx.proj, 'CLAUDE.md'), '# proj\n@docs/small.md\n', 'utf8');
    fs.writeFileSync(path.join(fx.proj, 'docs', 'small.md'), filler(2_000), 'utf8');
    const res = runClaudeStartupAudit({ homeDir: fx.home, cwd: fx.proj, env: {} });
    const bucket = res.rulesAudit.byHarness.claudeCode;
    assert.equal(bucket.status, 'pass');
    assert.deepEqual(bucket.advisories, []);
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});
