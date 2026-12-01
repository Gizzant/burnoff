import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildClaudePluginHooksManifest } from '../src/cli/init.mjs';
import {
  CLAUDE_CACHE_RESUME_MIN_VERSION,
  CLAUDE_WORKTREE_DEDUP_MIN_VERSION,
  SKILL_DESCRIPTION_MAX_CHARS,
  parseSkillFrontmatter,
  auditSkillFrontmatterLimits,
  runClaudeStartupAudit
} from '../src/cli/startup-audit.mjs';
import { resolveModelRateCard, valuateCall } from '../src/config/pricing.mjs';
import { parseClaudeCodeJsonl } from '../src/storage/jsonl-parser.mjs';
import { parseAntigravityTranscript } from '../src/storage/antigravity-parser.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTmpDir(t, prefix = 'burnoff-p10-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 1. Track A: Strict hook matcher parity
test('Track A: plugin hooks manifest and buildClaudePluginHooksManifest match on event names, matchers, and commands', () => {
  const manifestPath = path.join(REPO_ROOT, 'hooks', 'hooks.json');
  const disk = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const expected = buildClaudePluginHooksManifest();
  assert.deepEqual(disk, expected);

  const generated = expected.hooks;
  assert.deepEqual(Object.keys(disk.hooks || {}).sort(), Object.keys(generated).sort());
  for (const eventName of Object.keys(generated)) {
    const genMatchers = (generated[eventName] || []).map((g) => g.matcher ?? null);
    const diskMatchers = (disk.hooks?.[eventName] || []).map((g) => g.matcher ?? null);
    assert.deepEqual(diskMatchers, genMatchers, `Matcher parity failed for ${eventName}`);
  }
  assert.equal(/\bGrep\b|\bGlob\b/.test(disk.hooks?.PostToolUse?.[0]?.matcher || ''), false);
  assert.equal(/\bGrep\b|\bGlob\b/.test(disk.hooks?.PostToolUseFailure?.[0]?.matcher || ''), false);
});

// 2. Track B.1: Claude Opus 4.5 deprecation + pricing card
test('BO-CFG-09 & pricing: tracks claude-opus-4-5 deprecation -> claude-opus-5-5 and $5/$0.50/$25 rate card', (t) => {
  const dir = makeTmpDir(t);
  const homeDir = path.join(dir, 'home');
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, '.claude', 'settings.json'),
    JSON.stringify({ model: 'claude-opus-4-5-20251101', idleCompaction: false })
  );

  const preRetirement = runClaudeStartupAudit({
    cwd: dir,
    homeDir,
    repoOnly: false,
    claudeCodeVersion: '2.1.332',
    nowMs: Date.parse('2026-11-28T00:00:00Z')
  });
  const warnLint = preRetirement.lints.find((l) => l.ruleId === 'BO-CFG-09');
  assert.ok(warnLint);
  assert.equal(warnLint.severity, 'warn');
  assert.match(warnLint.message, /claude-opus-5-5/);

  const postRetirement = runClaudeStartupAudit({
    cwd: dir,
    homeDir,
    repoOnly: false,
    claudeCodeVersion: '2.1.332',
    nowMs: Date.parse('2027-01-23T00:00:00Z')
  });
  const errLint = postRetirement.lints.find((l) => l.ruleId === 'BO-CFG-09');
  assert.ok(errLint);
  assert.equal(errLint.severity, 'error');

  for (const alias of ['claude-opus-4-5', 'claude-opus-4.5', 'claude-opus-4-5-20251101', 'opus-4-5']) {
    const card = resolveModelRateCard({ model: alias, promptTokens: 50_000 });
    assert.equal(card.unmappedModel, false);
    assert.equal(card.modelId, 'claude-opus-4-5');
    assert.equal(card.minCacheableTokens, 4096);
    assert.equal(card.inputPer1M, 5.0);
    assert.equal(card.cachedReadPer1M, 0.5);
    assert.equal(card.outputPer1M, 25.0);
  }

  const val = valuateCall({
    model: 'claude-opus-4-5-20251101',
    uncachedTokens: 1_000_000,
    cachedTokens: 1_000_000,
    outputTokens: 1_000_000
  });
  assert.ok(Math.abs(val.totalEstimatedUsd - 30.5) < 1e-9);
});

// 3. Track B.2: Gemini thoughtsTokenCount parsing across both parsers
test('Parsers: extract Gemini thoughtsTokenCount and thoughts_token_count into thinkingTokens', () => {
  const jsonl = [
    JSON.stringify({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: null,
      timestamp: '2026-11-28T10:00:00.000Z',
      message: {
        id: 'm1',
        role: 'assistant',
        model: 'gemini-3.8-flash',
        content: [{ type: 'text', text: 'Done.' }],
        usage: { input_tokens: 100, output_tokens: 500, thoughtsTokenCount: 412 }
      }
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a2',
      parentUuid: 'a1',
      timestamp: '2026-11-28T10:01:00.000Z',
      usageMetadata: { thoughts_token_count: 288 },
      message: {
        id: 'm2',
        role: 'assistant',
        model: 'gemini-4-neon',
        content: [{ type: 'text', text: 'Verified.' }],
        usage: { input_tokens: 120, output_tokens: 350 }
      }
    })
  ].join('\n');

  const claudeParsed = parseClaudeCodeJsonl(jsonl);
  assert.equal(claudeParsed.steps.length, 2);
  assert.equal(claudeParsed.steps[0].thinkingTokens, 412);
  assert.equal(claudeParsed.steps[0].thinkingTokensSource, 'reported');
  assert.equal(claudeParsed.steps[1].thinkingTokens, 288);
  assert.equal(claudeParsed.steps[1].thinkingTokensSource, 'reported');

  const agJsonl = [
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-3.8-flash',
      input_tokens: 100,
      output_tokens: 450,
      thoughtsTokenCount: 310
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-hydrogen',
      input_tokens: 100,
      output_tokens: 400,
      thoughts_token_count: 195
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon',
      input_tokens: 100,
      output_tokens: 600,
      usageMetadata: { thoughtsTokenCount: 505 }
    })
  ].join('\n');

  const agParsed = parseAntigravityTranscript(agJsonl, { sessionId: 'ag-thoughts' });
  assert.equal(agParsed.steps.length, 3);
  assert.equal(agParsed.steps[0].thinkingTokens, 310);
  assert.equal(agParsed.steps[1].thinkingTokens, 195);
  assert.equal(agParsed.steps[2].thinkingTokens, 505);
});

// 4. Track B.3: BO-RULE-01 invariant vs playbook remediation wording
test('BO-RULE-01: advises keeping hard safety invariants in CLAUDE.md/hooks and moving playbooks to SKILL.md', (t) => {
  const dir = makeTmpDir(t);
  const rulesLines = Array.from(
    { length: 210 },
    (_, i) => `- Domain guideline rule #${i + 1}: follow procedure ${i + 1}.`
  );
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), `# Project Rules\n${rulesLines.join('\n')}\n`);

  const res = runClaudeStartupAudit({
    cwd: dir,
    homeDir: dir,
    repoOnly: true,
    claudeCodeVersion: '2.1.332'
  });
  const advisories = res.rulesAudit?.byHarness?.claudeCode?.advisories || [];
  const cliffAdvisory = advisories.find((msg) => /IFScale instruction cliff exceeded/.test(msg));
  assert.ok(cliffAdvisory);
  assert.match(cliffAdvisory, /hard safety invariants/i);
  assert.match(cliffAdvisory, /SKILL\.md/);

  const dir2 = makeTmpDir(t);
  const block = 'Keep each module boundary cleanly documented for future maintainers. '.repeat(280);
  fs.writeFileSync(path.join(dir2, 'CLAUDE.md'), `# Notes\n${block}\n`);
  const res2 = runClaudeStartupAudit({
    cwd: dir2,
    homeDir: dir2,
    repoOnly: true,
    claudeCodeVersion: '2.1.332'
  });
  const satAdvisory = (res2.rulesAudit?.byHarness?.claudeCode?.advisories || []).find((msg) =>
    /Static rules approaching saturation/.test(msg)
  );
  assert.ok(satAdvisory);
  assert.match(satAdvisory, /hard safety invariants/i);
  assert.match(satAdvisory, /SKILL\.md/);
});

// 5. Track B.4: BO-CFG-16 lean SKILL.md harness-limit lint
test('BO-CFG-16: validates SKILL.md frontmatter length (<=1024), multi-line YAML, and .agents/skills placement', (t) => {
  assert.equal(SKILL_DESCRIPTION_MAX_CHARS, 1024);

  const multilineParsed = parseSkillFrontmatter(
    '---\nname: good-skill\ndescription: >\n  First line of concise\n  multiline description.\n---\n# Body\n'
  );
  assert.equal(multilineParsed.hasFrontmatter, true);
  assert.equal(multilineParsed.name, 'good-skill');
  assert.equal(multilineParsed.description, 'First line of concise multiline description.');

  const dir = makeTmpDir(t);
  const homeDir = path.join(dir, 'home');
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, '.claude', 'settings.json'),
    JSON.stringify({ model: 'claude-sonnet-5-5', idleCompaction: false })
  );

  // Case A: valid multiline skill in .claude/skills -> 0 BO-CFG-16 lints
  const goodSkillDir = path.join(dir, '.claude', 'skills', 'good-skill');
  fs.mkdirSync(goodSkillDir, { recursive: true });
  fs.writeFileSync(
    path.join(goodSkillDir, 'SKILL.md'),
    '---\nname: good-skill\ndescription: >\n  Concise skill description well within 1024 chars.\n---\n'
  );
  assert.equal(auditSkillFrontmatterLimits({ cwd: dir, harness: 'claude-code' }).length, 0);

  // Case B: overlong description (>1024) + missing description -> warn + issueCount
  const badSkillDir = path.join(dir, '.claude', 'skills', 'too-long');
  fs.mkdirSync(badSkillDir, { recursive: true });
  fs.writeFileSync(
    path.join(badSkillDir, 'SKILL.md'),
    `---\nname: too-long\ndescription: "${'a'.repeat(1025)}"\n---\n`
  );
  const missingSkillDir = path.join(dir, '.claude', 'skills', 'missing-meta');
  fs.mkdirSync(missingSkillDir, { recursive: true });
  fs.writeFileSync(path.join(missingSkillDir, 'SKILL.md'), '---\nname: missing-meta\n---\n');

  const badAudit = runClaudeStartupAudit({ cwd: dir, homeDir, repoOnly: false, claudeCodeVersion: '2.1.332' });
  const bo16Warns = badAudit.lints.filter((l) => l.ruleId === 'BO-CFG-16' && l.severity === 'warn');
  assert.equal(bo16Warns.length, 2);
  assert.ok(badAudit.summary.issueCount >= 2);

  // Case C: valid skill only in .agents/skills -> single info note, issueCount === 0
  fs.rmSync(path.join(dir, '.claude', 'skills'), { recursive: true, force: true });
  const agentsOnlyDir = path.join(dir, '.agents', 'skills', 'agent-only');
  fs.mkdirSync(agentsOnlyDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentsOnlyDir, 'SKILL.md'),
    '---\nname: agent-only\ndescription: "Valid skill living only under .agents/skills."\n---\n'
  );
  const infoAudit = runClaudeStartupAudit({ cwd: dir, homeDir, repoOnly: false, claudeCodeVersion: '2.1.332' });
  const bo16Infos = infoAudit.lints.filter((l) => l.ruleId === 'BO-CFG-16');
  assert.equal(bo16Infos.length, 1);
  assert.equal(bo16Infos[0].severity, 'info');
  assert.equal(infoAudit.summary.issueCount, 0);
});

// 6. Track B.5: BO-CFG-17 < 2.1.331 upgrade note & deduplication with BO-CFG-13
test('BO-CFG-17: emits info upgrade note below v2.1.331 and folds into BO-CFG-13 when .claude/worktrees exists', (t) => {
  assert.equal(CLAUDE_CACHE_RESUME_MIN_VERSION, '2.1.331');
  assert.equal(CLAUDE_WORKTREE_DEDUP_MIN_VERSION, '2.1.332');

  const dir = makeTmpDir(t);
  const homeDir = path.join(dir, 'home');
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, '.claude', 'settings.json'),
    JSON.stringify({ model: 'claude-sonnet-5-5', idleCompaction: false })
  );

  // Without .claude/worktrees on 2.1.330 -> info BO-CFG-17, issueCount === 0
  const oldNoWt = runClaudeStartupAudit({ cwd: dir, homeDir, repoOnly: false, claudeCodeVersion: '2.1.330' });
  const bo17 = oldNoWt.lints.find((l) => l.ruleId === 'BO-CFG-17');
  assert.ok(bo17);
  assert.equal(bo17.severity, 'info');
  assert.equal(
    oldNoWt.lints.some((l) => l.ruleId === 'BO-CFG-13'),
    false
  );
  assert.equal(oldNoWt.summary.issueCount, 0);

  // On 2.1.331 -> neither BO-CFG-17 nor BO-CFG-13
  const v331 = runClaudeStartupAudit({ cwd: dir, homeDir, repoOnly: false, claudeCodeVersion: '2.1.331' });
  assert.equal(
    v331.lints.some((l) => l.ruleId === 'BO-CFG-17'),
    false
  );
  assert.equal(
    v331.lints.some((l) => l.ruleId === 'BO-CFG-13'),
    false
  );

  // With .claude/worktrees on 2.1.330 -> BO-CFG-13 warn folds 2.1.331 context and suppresses duplicate BO-CFG-17
  fs.mkdirSync(path.join(dir, '.claude', 'worktrees', 'wt1'), { recursive: true });
  const oldWithWt = runClaudeStartupAudit({ cwd: dir, homeDir, repoOnly: false, claudeCodeVersion: '2.1.330' });
  const bo13 = oldWithWt.lints.find((l) => l.ruleId === 'BO-CFG-13');
  assert.ok(bo13);
  assert.equal(bo13.severity, 'warn');
  assert.match(bo13.remediation, /2\.1\.331/);
  assert.equal(
    oldWithWt.lints.some((l) => l.ruleId === 'BO-CFG-17'),
    false
  );
});
