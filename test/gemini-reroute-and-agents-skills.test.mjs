/**
 * @file test/gemini-reroute-and-agents-skills.test.mjs
 * - Gemini API 2026-12-01 reroute: gemini-2.5-pro -> gemini-3.8-flash, gemini-2.5-flash -> gemini-3.5-flash-lite
 *   (billed at the target's rates; gemini-2.5-flash-lite unaffected), plus gemini-2.5-flash's own pre-cutover rates.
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

test('gemini-2.5-pro bills as itself before 2026-12-01 and as gemini-3.8-flash afterwards', () => {
  const before = card('gemini-2.5-pro', '2026-11-30T23:59:59Z');
  assert.equal(before.modelId, 'gemini-2.5-pro');
  assert.equal(before.inputPer1M, 1.25);
  assert.equal(before.outputPer1M, 10);
  assert.equal(before.minCacheableTokens, 2048);
  assert.equal(before.reroutedFrom, null);

  const dec = card('gemini-2.5-pro', '2026-12-01T00:00:00Z');
  assert.equal(dec.modelId, 'gemini-3.8-flash');
  assert.equal(dec.reroutedFrom, 'gemini-2.5-pro');
  assert.equal(dec.rerouteEffectiveFromUtc, '2026-12-01T00:00:00Z');
  assert.equal(dec.inputPer1M, 0.75);
  assert.equal(dec.outputPer1M, 3.75);
  assert.equal(dec.minCacheableTokens, 4096);

  // The rerouted calls follow the target's own 2027-01-01 price doubling.
  const jan = card('gemini-2-5-pro', '2027-01-15T00:00:00Z');
  assert.equal(jan.modelId, 'gemini-3.8-flash');
  assert.equal(jan.inputPer1M, 1.5);
  assert.equal(jan.outputPer1M, 7.5);
});

test('gemini-2.5-flash uses its own rates (not 3.8 Flash) until the cutover, then 3.5 Flash-Lite', () => {
  for (const id of ['gemini-2.5-flash', 'gemini-2-5-flash', 'Gemini 2.5 Flash']) {
    const before = card(id, '2026-11-20T12:00:00Z');
    assert.equal(before.modelId, 'gemini-2.5-flash', id);
    assert.equal(before.inputPer1M, 0.3, id);
    assert.equal(before.outputPer1M, 2.5, id);
    assert.equal(before.cachedReadPer1M, 0.03, id);
    assert.equal(before.minCacheableTokens, 2048, id);
  }
  const after = card('gemini-2.5-flash', '2026-12-15T12:00:00Z');
  assert.equal(after.modelId, 'gemini-3.5-flash-lite');
  assert.equal(after.reroutedFrom, 'gemini-2.5-flash');
  assert.equal(after.inputPer1M, 0.3);
  assert.equal(after.outputPer1M, 2.5);
  assert.equal(after.cachedReadPer1M, 0.03);
});

test('gemini-3.5-flash-lite has a rate card; gemini-2.5-flash-lite and gemini-3.8-flash are not rerouted', () => {
  const lite = card('gemini-3.5-flash-lite', '2026-12-15T12:00:00Z');
  assert.equal(lite.modelId, 'gemini-3.5-flash-lite');
  assert.equal(lite.unmappedModel, false);
  assert.equal(lite.inputPer1M, 0.3);

  const oldLite = card('gemini-2.5-flash-lite', '2026-12-15T12:00:00Z');
  assert.notEqual(oldLite.modelId, 'gemini-3.5-flash-lite');
  assert.notEqual(oldLite.modelId, 'gemini-2.5-flash');
  assert.equal(resolveScheduledReroute('gemini-2.5-flash-lite', ts('2026-12-15T00:00:00Z')), null);

  const flash38 = card('gemini-3.8-flash', '2026-12-15T12:00:00Z');
  assert.equal(flash38.reroutedFrom, null);
  assert.deepEqual(Object.keys(MODEL_REROUTES).sort(), ['gemini-2.5-flash', 'gemini-2.5-pro']);
});

test('valuateCall and attribution use the rerouted card for post-cutover calls', () => {
  const val = valuateCall({
    model: 'gemini-2.5-pro',
    timestampMs: ts('2026-12-15T00:00:00Z'),
    freshInputTokens: 1_000_000,
    outputTokens: 1_000_000
  });
  assert.equal(Number(val.totalEstimatedUsd.toFixed(4)), 4.5);

  // 3,000-token prompts: cacheable on 2.5 Pro (2,048 floor) before Dec 1, sub-threshold on 3.8 Flash (4,096) after.
  const series = (conv, iso) =>
    [0, 1, 2, 3].map((idx) => ({
      conv,
      idx,
      model: 'gemini-2.5-pro',
      freshInputTokens: 3_000,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      timestampSec: Math.floor(ts(iso) / 1000) + idx * 10
    }));
  assert.equal(attributeUncachedTokens(series('nov', '2026-11-20T12:00:00Z')).subThresholdSummary.calls, 0);
  assert.equal(attributeUncachedTokens(series('dec', '2026-12-15T12:00:00Z')).subThresholdSummary.calls, 4);
});

test('gemini-2.5-flash-lite uses its own published rates and is unaffected by the Dec 1 reroute', () => {
  for (const id of ['gemini-2.5-flash-lite', 'gemini-2-5-flash-lite', 'Gemini 2.5 Flash-Lite']) {
    const pre = card(id, '2026-11-20T12:00:00Z');
    assert.equal(pre.modelId, 'gemini-2.5-flash-lite', id);
    assert.equal(pre.unmappedModel, false, id);
    assert.equal(pre.inputPer1M, 0.1, id);
    assert.equal(pre.cachedReadPer1M, 0.01, id);
    assert.equal(pre.outputPer1M, 0.4, id);
    assert.equal(pre.reroutedFrom, null, id);

    const post = card(id, '2026-12-15T12:00:00Z');
    assert.equal(post.modelId, 'gemini-2.5-flash-lite', id);
    assert.equal(post.reroutedFrom, null, id);
    assert.equal(post.inputPer1M, 0.1, id);
    assert.equal(post.outputPer1M, 0.4, id);
  }

  const priority = resolveModelRateCard({
    model: 'gemini-2.5-flash-lite',
    timestampMs: ts('2026-12-15T12:00:00Z'),
    serviceTier: 'priority'
  });
  assert.equal(priority.inputPer1M, 0.18);
  assert.equal(priority.cachedReadPer1M, 0.018);
  assert.equal(priority.outputPer1M, 0.72);
});

test('gemini-3.5-flash is not mispriced as gemini-3.8-flash while gemini-flash keeps its alias', () => {
  for (const id of ['gemini-3.5-flash', 'gemini-3-5-flash', 'Gemini 3.5 Flash']) {
    const res = card(id, '2026-11-20T12:00:00Z');
    assert.equal(res.unmappedModel, true, id);
    assert.notEqual(res.modelId, 'gemini-3.8-flash', id);
  }

  const genericFlash = card('gemini-flash', '2026-11-20T12:00:00Z');
  assert.equal(genericFlash.unmappedModel, false);
  assert.equal(genericFlash.modelId, 'gemini-3.8-flash');
});

test('resolveSubscriptionQuotaWeight and valuateCall apply scheduled reroutes by timestamp', () => {
  const preQuota = resolveSubscriptionQuotaWeight({
    model: 'gemini-2.5-pro',
    effort: 'high',
    timestampMs: ts('2026-11-30T23:59:59Z')
  });
  assert.equal(preQuota.modelId, 'gemini-2.5-pro');
  assert.equal(preQuota.catalogEffortMultiplier, 5.5);

  const postQuota = resolveSubscriptionQuotaWeight({
    model: 'gemini-2.5-pro',
    effort: 'high',
    timestampMs: ts('2026-12-01T00:00:00Z')
  });
  assert.equal(postQuota.modelId, 'gemini-3.8-flash');
  assert.equal(postQuota.catalogEffortMultiplier, 2.2);

  const flashPostVal = valuateCall({
    model: 'gemini-2.5-flash',
    timestampMs: ts('2026-12-15T12:00:00Z'),
    freshInputTokens: 1_000_000,
    outputTokens: 100_000
  });
  assert.equal(flashPostVal.quotaWeight.modelId, 'gemini-3.5-flash-lite');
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
    assert.equal(repoOnly.some((l) => /no-frontmatter|Shadowed Skill/.test(`${l.file} ${l.message}`)), false);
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
    writeSkill(path.join(home, '.gemini', 'config', 'skills'), 'review', '---\nname: review\ndescription: Override.\n---');

    const audit = runAntigravityStartupAudit({ homeDir: home, cwd });
    const shadowed = audit.lints.filter((l) => l.ruleId === 'BO-CFG-16' && /Shadowed Skill/.test(l.message));
    assert.equal(shadowed.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
