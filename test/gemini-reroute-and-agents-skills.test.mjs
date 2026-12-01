/**
 * @file test/gemini-reroute-and-agents-skills.test.mjs
 * - Gemini rate cards: gemini-2.5-flash (own rates, not the generic 3.8 Flash fallback) and gemini-3.5-flash-lite.
 * - 2026-12-01 Gemini 2.5 reroutes (confirmed on Google's deprecations page 2026-11-30) apply by call timestamp.
 * - Antigravity v2.36.0 user-level ~/.agents/skills discovery: BO-CFG-16 frontmatter checks and ~/.gemini shadowing.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  resolveModelRateCard,
  resolveScheduledReroute,
  resolveSubscriptionQuotaWeight,
  MODEL_REROUTES,
  valuateCall
} from '../src/config/pricing.mjs';
import { attributeUncachedTokens } from '../src/config/uncached-attribution.mjs';
import { auditAntigravitySkillDirs } from '../src/cli/startup-audit/rules-hygiene.mjs';
import { runAntigravityStartupAudit } from '../src/cli/startup-audit.mjs';

const ts = (iso) => Date.parse(iso);
const card = (model, iso) => resolveModelRateCard({ model, timestampMs: ts(iso) });

function makeTmpDir(prefix = 'burnoff-reroute-skills-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSkill(dir, folder, frontmatter) {
  const full = path.join(dir, folder);
  fs.mkdirSync(full, { recursive: true });
  fs.writeFileSync(path.join(full, 'SKILL.md'), `${frontmatter}\n# ${folder}\n`, 'utf8');
}

// ============================================================================
// Gemini 2.5 reroute pricing
// ============================================================================

test('confirmed 2.5 reroutes: gemini-2.5-pro bills as itself until 2026-12-01, then as gemini-3.8-flash', () => {
  assert.deepEqual(Object.keys(MODEL_REROUTES).sort(), ['gemini-2.5-flash', 'gemini-2.5-pro']);
  for (const spec of Object.values(MODEL_REROUTES)) assert.equal(spec.status, 'confirmed');

  const before = card('gemini-2.5-pro', '2026-11-30T23:59:59Z');
  assert.equal(before.modelId, 'gemini-2.5-pro');
  assert.equal(before.inputPer1M, 1.25);
  assert.equal(before.outputPer1M, 10);
  assert.equal(before.minCacheableTokens, 2048);
  assert.equal(before.reroutedFrom, null);

  const dec = card('gemini-2.5-pro', '2026-12-01T00:00:00Z');
  assert.equal(dec.modelId, 'gemini-3.8-flash');
  assert.equal(dec.reroutedFrom, 'gemini-2.5-pro');
  assert.equal(dec.inputPer1M, 0.75);
  assert.equal(dec.outputPer1M, 3.75);
  assert.equal(dec.minCacheableTokens, 4096);

  const jan = card('gemini-2-5-pro', '2027-01-15T00:00:00Z');
  assert.equal(jan.modelId, 'gemini-3.8-flash');
  assert.equal(jan.inputPer1M, 1.5);

  const val = valuateCall({
    model: 'gemini-2.5-pro',
    timestampMs: ts('2026-12-15T00:00:00Z'),
    freshInputTokens: 100_000,
    outputTokens: 100_000
  });
  // 0.1M x $0.75 + 0.1M x $3.75 = $0.45 at Gemini 3.8 Flash December rates.
  assert.equal(Number(val.totalEstimatedUsd.toFixed(4)), 0.45);
});

test('gemini-2.5-flash uses its own rates until 2026-12-01 (not the generic 3.8 Flash fallback), then 3.5 Flash-Lite', () => {
  for (const id of ['gemini-2.5-flash', 'gemini-2-5-flash', 'Gemini 2.5 Flash']) {
    const c = card(id, '2026-11-20T12:00:00Z');
    assert.equal(c.modelId, 'gemini-2.5-flash', id);
    assert.equal(c.inputPer1M, 0.3);
    assert.equal(c.outputPer1M, 2.5);
    assert.equal(c.cachedReadPer1M, 0.03);
    assert.equal(c.minCacheableTokens, 2048);
  }
  const after = card('gemini-2.5-flash', '2026-12-15T12:00:00Z');
  assert.equal(after.modelId, 'gemini-3.5-flash-lite');
  assert.equal(after.reroutedFrom, 'gemini-2.5-flash');
  assert.equal(after.inputPer1M, 0.3);
  assert.equal(after.outputPer1M, 2.5);
});

test('gemini-3.5-flash-lite has a rate card; gemini-2.5-flash-lite and gemini-3.8-flash are unchanged', () => {
  const lite = card('gemini-3.5-flash-lite', '2026-12-15T12:00:00Z');
  assert.equal(lite.modelId, 'gemini-3.5-flash-lite');
  assert.equal(lite.unmappedModel, false);
  assert.equal(lite.inputPer1M, 0.3);
  assert.equal(lite.outputPer1M, 2.5);

  const oldLite = card('gemini-2.5-flash-lite', '2026-12-15T12:00:00Z');
  assert.notEqual(oldLite.modelId, 'gemini-3.5-flash-lite');
  assert.notEqual(oldLite.modelId, 'gemini-2.5-flash');

  const flash38 = card('gemini-3.8-flash', '2027-01-15T12:00:00Z');
  assert.equal(flash38.inputPer1M, 1.5);
  assert.equal(flash38.reroutedFrom, null);

  // 3,000-token prompts: cacheable on 2.5 Pro's 2,048 floor before Dec 1; sub-threshold on 3.8 Flash (4,096) after.
  const nov = [0, 1, 2, 3].map((idx) => ({
    conv: 'nov',
    idx,
    model: 'gemini-2.5-pro',
    freshInputTokens: 3_000,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    timestampSec: Math.floor(ts('2026-11-20T12:00:00Z') / 1000) + idx * 10
  }));
  assert.equal(attributeUncachedTokens(nov).subThresholdSummary.calls, 0);
  const series = [0, 1, 2, 3].map((idx) => ({
    conv: 'dec',
    idx,
    model: 'gemini-2.5-pro',
    freshInputTokens: 3_000,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    timestampSec: Math.floor(ts('2026-12-15T12:00:00Z') / 1000) + idx * 10
  }));
  assert.equal(attributeUncachedTokens(series).subThresholdSummary.calls, 4);
});

// ============================================================================
// ~/.agents/skills (Antigravity v2.36.0)
// ============================================================================

test('auditAntigravitySkillDirs lints ~/.agents/skills and flags names shadowed by ~/.gemini skills', () => {
  const tmp = makeTmpDir();
  try {
    const home = path.join(tmp, 'home');
    const cwd = path.join(tmp, 'repo');
    const agentsSkills = path.join(home, '.agents', 'skills');
    const geminiSkills = path.join(home, '.gemini', 'config', 'skills');
    fs.mkdirSync(cwd, { recursive: true });

    writeSkill(agentsSkills, 'deploy-helper', '---\nname: deploy-helper\ndescription: Deploys the staging stack.\n---');
    writeSkill(agentsSkills, 'no-frontmatter', 'just text, no frontmatter');
    writeSkill(agentsSkills, 'unique', '---\nname: unique\ndescription: Only lives in ~/.agents.\n---');
    writeSkill(geminiSkills, 'deploy', '---\nname: deploy-helper\ndescription: Override copy.\n---');
    writeSkill(path.join(cwd, '.agents', 'skills'), 'proj', '---\nname: proj\ndescription: Project skill.\n---');

    const lints = auditAntigravitySkillDirs({ cwd, homeDir: home, geminiSkillsDir: geminiSkills });
    const incomplete = lints.filter((l) => /Skill Frontmatter Incomplete/.test(l.message));
    assert.equal(incomplete.length, 1);
    assert.match(incomplete[0].file, /\.agents\/skills\/no-frontmatter\/SKILL\.md$/);
    assert.equal(incomplete[0].harness, 'antigravity');

    const shadowed = lints.filter((l) => /Shadowed Skill/.test(l.message));
    assert.equal(shadowed.length, 1);
    assert.equal(shadowed[0].ruleId, 'BO-CFG-16');
    assert.equal(shadowed[0].severity, 'info');
    assert.match(shadowed[0].file, /\.agents\/skills\/deploy-helper\/SKILL\.md$/);
    assert.match(shadowed[0].message, /"deploy-helper"/);

    // Repo-only / CI mode never reads the user's home skill folders.
    const repoOnly = auditAntigravitySkillDirs({ cwd, homeDir: home, geminiSkillsDir: geminiSkills, repoOnly: true });
    assert.equal(
      repoOnly.some((l) => /no-frontmatter|Shadowed Skill/.test(`${l.file} ${l.message}`)),
      false
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runAntigravityStartupAudit surfaces the ~/.agents/skills shadowing lint', () => {
  const tmp = makeTmpDir();
  try {
    const home = path.join(tmp, 'home');
    const cwd = path.join(tmp, 'repo');
    fs.mkdirSync(cwd, { recursive: true });
    writeSkill(path.join(home, '.agents', 'skills'), 'review', '---\nname: review\ndescription: Review helper.\n---');
    writeSkill(
      path.join(home, '.gemini', 'config', 'skills'),
      'review',
      '---\nname: review\ndescription: Override.\n---'
    );

    const audit = runAntigravityStartupAudit({ homeDir: home, cwd });
    const shadowed = audit.lints.filter((l) => l.ruleId === 'BO-CFG-16' && /Shadowed Skill/.test(l.message));
    assert.equal(shadowed.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
