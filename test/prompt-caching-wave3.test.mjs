/**
 * @file test/prompt-caching-wave3.test.mjs
 * Tests for Wave 3 prompt-caching upgrades:
 * - #2:  BO-CFG-21 code-intelligence / LSP plugin missing language-server binary on PATH
 * - #5:  BO-CFG-22 opusplan toggle rebuild & skill/command model: frontmatter mismatch (skipping context: fork)
 * - #8:  DET-18 MEDIA_EVICTION_CLIFF upgrade (.pdf + cumulative count/byte thresholds)
 * - #12: BO-TTL-04 SUBAGENT_WAIT_PARENT_COLD (PostToolUse duration > parent effectiveTtlMs)
 * - #15: /rewind coaching in DET-19 / BO-CLF-01 / DET-04 + rewindAbandonedTokens in audit.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { auditCodeIntelPluginBinaries, isBinaryAvailableOnPath } from '../src/cli/startup-audit/hook-audit.mjs';
import { parseSkillFrontmatter, auditModelSwitchConfigRisks } from '../src/cli/startup-audit/rules-hygiene.mjs';
import { runClaudeStartupAudit } from '../src/cli/startup-audit.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { runPostToolUseHook } from '../src/guards/post-tool-engine.mjs';
import { evaluatePreCliffAlarm } from '../src/guards/prefix-guard.mjs';
import { evaluateDet04ConsecutiveFailures, readBreakerStateSnapshot } from '../src/guards/loop-breaker.mjs';
import { evaluateUserPromptSubmit } from '../src/guards/prompt-guard.mjs';
import { auditClaudeSessions, formatAuditReport } from '../src/cli/audit.mjs';

function makeTmpDir(prefix = 'burnoff-wave3-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), 'utf8');
}

function writeText(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text, 'utf8');
}

function createFakeBinary(binDir, name) {
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    const filePath = path.join(binDir, `${name}.cmd`);
    fs.writeFileSync(filePath, '@echo off\r\nexit /b 0\r\n', 'utf8');
    return filePath;
  }
  const filePath = path.join(binDir, name);
  fs.writeFileSync(filePath, '#!/bin/sh\nexit 0\n', { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

// ===========================================================================
// #2: BO-CFG-21 Code-Intelligence / LSP Plugin Binary PATH Check
// ===========================================================================

test('#2 BO-CFG-21: flags enabled LSP plugin with missing binary on PATH and passes once present', () => {
  const tmp = makeTmpDir('burnoff-w3-lsp-');
  const homeDir = path.join(tmp, 'home');
  const cwd = path.join(tmp, 'repo');
  const emptyBinDir = path.join(tmp, 'empty-bin');
  const validBinDir = path.join(tmp, 'valid-bin');
  fs.mkdirSync(emptyBinDir, { recursive: true });

  writeJson(path.join(homeDir, '.claude', 'settings.json'), {});
  writeJson(path.join(cwd, '.claude', 'settings.json'), {
    enabledPlugins: {
      'typescript-lsp@claude-plugins-official': true
    }
  });

  const missingReport = runClaudeStartupAudit({
    homeDir,
    cwd,
    env: { PATH: emptyBinDir, Path: emptyBinDir, PATHEXT: '.EXE;.CMD;.BAT;.COM' }
  });

  const lspLints = missingReport.lints.filter((l) => l.ruleId === 'BO-CFG-21');
  assert.equal(lspLints.length, 1);
  assert.equal(lspLints[0].severity, 'warn');
  assert.match(lspLints[0].message, /typescript-lsp@claude-plugins-official/);
  assert.match(lspLints[0].message, /typescript-language-server/);
  assert.equal(missingReport.claudeCode.checks.codeIntelPlugins.status, 'warn');
  assert.equal(missingReport.claudeCode.checks.codeIntelPlugins.missingBinaries.length, 1);

  createFakeBinary(validBinDir, 'typescript-language-server');
  assert.equal(
    isBinaryAvailableOnPath('typescript-language-server', {
      env: { PATH: validBinDir, Path: validBinDir, PATHEXT: '.EXE;.CMD;.BAT;.COM' }
    }),
    true
  );

  const okReport = runClaudeStartupAudit({
    homeDir,
    cwd,
    env: { PATH: validBinDir, Path: validBinDir, PATHEXT: '.EXE;.CMD;.BAT;.COM' }
  });
  assert.equal(okReport.lints.filter((l) => l.ruleId === 'BO-CFG-21').length, 0);
  assert.equal(okReport.claudeCode.checks.codeIntelPlugins.status, 'pass');
});

test('#2 BO-CFG-21: inspects installed_plugins.json .lsp.json commands, honors local disable, and skips in repoOnly', () => {
  const tmp = makeTmpDir('burnoff-w3-lsp-inst-');
  const homeDir = path.join(tmp, 'home');
  const cwd = path.join(tmp, 'repo');
  const pluginRoot = path.join(tmp, 'custom-lsp-plugin');
  const emptyBinDir = path.join(tmp, 'empty-bin');
  fs.mkdirSync(emptyBinDir, { recursive: true });

  writeJson(path.join(pluginRoot, '.lsp.json'), {
    zig: { command: 'zls', extensionToLanguage: { '.zig': 'zig' } }
  });
  writeJson(path.join(homeDir, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'custom-zig@local': [{ installPath: pluginRoot }]
    }
  });

  const settingsLayers = [
    {
      label: '.claude/settings.json',
      doc: { parsed: { enabledPlugins: { 'custom-zig@local': true } } }
    }
  ];
  const resWarn = auditCodeIntelPluginBinaries({
    settingsLayers,
    homeDir,
    env: { PATH: emptyBinDir, Path: emptyBinDir }
  });
  assert.equal(resWarn.status, 'warn');
  assert.equal(resWarn.lints.length, 1);
  assert.match(resWarn.lints[0].message, /zls/);

  // Local override disabling the plugin clears the finding
  const resDisabled = auditCodeIntelPluginBinaries({
    settingsLayers: [
      ...settingsLayers,
      {
        label: '.claude/settings.local.json',
        doc: { parsed: { enabledPlugins: { 'custom-zig@local': false } } }
      }
    ],
    homeDir,
    env: { PATH: emptyBinDir, Path: emptyBinDir }
  });
  assert.equal(resDisabled.status, 'pass');
  assert.equal(resDisabled.lints.length, 0);

  // repoOnly skips host PATH lookup cleanly
  writeJson(path.join(cwd, '.claude', 'settings.json'), {
    enabledPlugins: { 'typescript-lsp@claude-plugins-official': true }
  });
  const repoOnlyReport = runClaudeStartupAudit({
    homeDir,
    cwd,
    repoOnly: true,
    env: { PATH: emptyBinDir, Path: emptyBinDir }
  });
  assert.equal(repoOnlyReport.lints.filter((l) => l.ruleId === 'BO-CFG-21').length, 0);
  assert.equal(repoOnlyReport.claudeCode.checks.codeIntelPlugins.skippedReason, 'repo_only');
});

// ===========================================================================
// #5: BO-CFG-22 opusplan Toggle & Skill/Command model: Frontmatter Mismatch
// ===========================================================================

test('#5 BO-CFG-22: flags opusplan and skill/command model frontmatter without context: fork, skipping context: fork & matching model', () => {
  const tmp = makeTmpDir('burnoff-w3-modelfm-');
  const homeDir = path.join(tmp, 'home');
  const cwd = path.join(tmp, 'repo');

  // Verify parseSkillFrontmatter preserves name/description and parses model/context
  const fmParsed = parseSkillFrontmatter(
    '---\nname: quick-check\ndescription: Fast check\nmodel: haiku\ncontext: fork\n---\nBody\n'
  );
  assert.equal(fmParsed.hasFrontmatter, true);
  assert.equal(fmParsed.name, 'quick-check');
  assert.equal(fmParsed.description, 'Fast check');
  assert.equal(fmParsed.model, 'haiku');
  assert.equal(fmParsed.context, 'fork');

  writeJson(path.join(homeDir, '.claude', 'settings.json'), {
    model: 'claude-sonnet-5-5'
  });

  // Unforked mismatched skill -> BO-CFG-22
  writeText(
    path.join(cwd, '.claude', 'skills', 'bad-skill', 'SKILL.md'),
    '---\nname: bad-skill\ndescription: Runs inline with haiku\nmodel: haiku\n---\nInstructions\n'
  );
  // Unforked mismatched command -> BO-CFG-22
  writeText(
    path.join(cwd, '.claude', 'commands', 'review.md'),
    '---\ndescription: Review with opus\nmodel: opus\n---\nReview\n'
  );
  // Forked skill -> exempt
  writeText(
    path.join(cwd, '.claude', 'skills', 'forked-skill', 'SKILL.md'),
    '---\nname: forked-skill\ndescription: Runs in subagent\nmodel: haiku\ncontext: fork\n---\nInstructions\n'
  );
  // Same model family as session -> exempt
  writeText(
    path.join(cwd, '.claude', 'skills', 'same-family', 'SKILL.md'),
    '---\nname: same-family\ndescription: Same sonnet family\nmodel: sonnet\n---\nInstructions\n'
  );
  // model: inherit -> exempt
  writeText(
    path.join(cwd, '.claude', 'commands', 'inherit-cmd.md'),
    '---\ndescription: Inherits model\nmodel: inherit\n---\nBody\n'
  );

  const report = runClaudeStartupAudit({ homeDir, cwd, env: {} });
  const cfg22 = report.lints.filter((l) => l.ruleId === 'BO-CFG-22');
  assert.equal(cfg22.length, 2);
  assert.ok(cfg22.some((l) => l.file.includes('bad-skill/SKILL.md')));
  assert.ok(cfg22.some((l) => l.file.includes('commands/review.md')));
  assert.equal(
    cfg22.some((l) => l.file.includes('forked-skill')),
    false
  );
  assert.equal(
    cfg22.some((l) => l.file.includes('same-family')),
    false
  );
  assert.equal(
    cfg22.some((l) => l.file.includes('inherit-cmd')),
    false
  );

  // opusplan configured in settings -> BO-CFG-22
  const opusPlanRes = auditModelSwitchConfigRisks({
    settingsLayers: [{ label: '.claude/settings.json', doc: { parsed: { model: 'opusplan' } } }],
    cwd,
    homeDir,
    env: {},
    repoOnly: true
  });
  assert.equal(opusPlanRes.opusplanConfigured, true);
  assert.ok(opusPlanRes.lints.some((l) => l.ruleId === 'BO-CFG-22' && /OpusPlan/i.test(l.message)));
});

// ===========================================================================
// #8: DET-18 MEDIA_EVICTION_CLIFF (.pdf + cumulative count & byte thresholds)
// ===========================================================================

test('#8 DET-18: tracks PDF reads and fires MEDIA_EVICTION_CLIFF on cumulative media count or byte threshold', () => {
  const tmp = makeTmpDir('burnoff-w3-media-');
  const cwd = path.join(tmp, 'repo');
  const sessionId = 'wave3-media-session';

  const img1 = path.join(cwd, 'assets', 'shot1.png');
  const pdf1 = path.join(cwd, 'docs', 'spec1.pdf');
  const pdf2 = path.join(cwd, 'docs', 'spec2.pdf');
  writeText(img1, 'x'.repeat(1024));
  writeText(pdf1, 'p'.repeat(2048));
  writeText(pdf2, 'p'.repeat(2048));

  // 1st media read (small PNG) -> clean
  const r1 = runPreToolUseHook(
    { session_id: sessionId, cwd, tool_name: 'Read', tool_input: { file_path: img1 } },
    { mediaEvictionMaxCount: 3 }
  );
  assert.equal((r1.verdict?.reason || '').includes('DET-18'), false);

  // 2nd media read (1st PDF, small) -> count=2 (<3), pdfReadCount=1 -> clean
  const r2 = runPreToolUseHook(
    { session_id: sessionId, cwd, tool_name: 'Read', tool_input: { file_path: pdf1 } },
    { mediaEvictionMaxCount: 3 }
  );
  assert.equal((r2.verdict?.reason || '').includes('DET-18'), false);

  // 3rd media read (2nd PDF) -> reaches mediaEvictionMaxCount=3 -> MEDIA_EVICTION_CLIFF
  const r3 = runPreToolUseHook(
    { session_id: sessionId, cwd, tool_name: 'Read', tool_input: { file_path: pdf2 } },
    { mediaEvictionMaxCount: 3 }
  );
  assert.ok((r3.verdict?.reason || '').includes('DET-18'));
  assert.ok((r3.verdict?.reason || '').includes('Media Eviction Cliff'));

  const snap = readBreakerStateSnapshot(sessionId, { cwd });
  assert.equal(snap.imageReadCount, 1);
  assert.equal(snap.pdfReadCount, 2);
  assert.equal(snap.mediaReadCount, 3);
  assert.equal(snap.mediaReadTotalBytes, 5120);

  // Verify PDF_READ_GUARD on 2nd PDF below eviction cliff, and byte-threshold cliff on another session
  const sessionBytes = 'wave3-media-bytes';
  const bigPdf = path.join(cwd, 'docs', 'huge.pdf');
  writeText(bigPdf, 'b'.repeat(1_200_000));
  const rByteCliff = runPreToolUseHook(
    { session_id: sessionBytes, cwd, tool_name: 'Read', tool_input: { file_path: bigPdf } },
    { mediaEvictionMaxCount: 10, mediaEvictionMaxBytes: 1_048_576 }
  );
  assert.ok((rByteCliff.verdict?.reason || '').includes('Media Eviction Cliff'));

  const sessionPdfWarn = 'wave3-pdf-guard';
  const rPdf1 = runPreToolUseHook(
    { session_id: sessionPdfWarn, cwd, tool_name: 'Read', tool_input: { file_path: pdf1 } },
    { mediaEvictionMaxCount: 10 }
  );
  assert.equal((rPdf1.verdict?.reason || '').includes('DET-18'), false);
  const rPdf2 = runPreToolUseHook(
    { session_id: sessionPdfWarn, cwd, tool_name: 'Read', tool_input: { file_path: pdf2 } },
    { mediaEvictionMaxCount: 10 }
  );
  assert.ok((rPdf2.verdict?.reason || '').includes('Vision/PDF Guard'));
});

// ===========================================================================
// #12: BO-TTL-04 SUBAGENT_WAIT_PARENT_COLD
// ===========================================================================

test('#12 BO-TTL-04: fires when Task/Agent PostToolUse duration exceeds parent 5m TTL, respects 1h TTL, and supports totalDurationMs', () => {
  const tmp = makeTmpDir('burnoff-w3-ttl04-');
  const cwd = path.join(tmp, 'repo');
  fs.mkdirSync(cwd, { recursive: true });

  // 1. 5m parent TTL: PreToolUse at t=100_000, PostToolUse at t=460_000 (360s > 300s) -> BO-TTL-04
  const sid5m = 'wave3-subagent-5m';
  runPreToolUseHook(
    {
      session_id: sid5m,
      cwd,
      tool_name: 'Agent',
      tool_use_id: 'toolu_sub_1',
      tool_input: { prompt: 'Investigate module A' }
    },
    { nowMs: 100_000 }
  );

  const post5m = runPostToolUseHook(
    {
      session_id: sid5m,
      cwd,
      tool_name: 'Agent',
      tool_use_id: 'toolu_sub_1',
      tool_response: 'Finished investigation'
    },
    { nowMs: 460_000 }
  );
  assert.equal(post5m.subagentParentCacheCold?.detectorId, 'BO-TTL-04');
  assert.equal(post5m.subagentParentCacheCold?.subType, 'SUBAGENT_WAIT_PARENT_COLD');
  assert.equal(post5m.subagentParentCacheCold?.durationMs, 360_000);
  assert.match(post5m.hookSpecificOutput?.additionalContext || '', /BO-TTL-04/);
  assert.match(post5m.hookSpecificOutput?.additionalContext || '', /360s/);

  // Pending entry cleaned up
  const afterSnap = readBreakerStateSnapshot(sid5m, { cwd });
  assert.equal(afterSnap.pendingSubagents?.toolu_sub_1, undefined);

  // 2. 1h parent TTL: 360s wait does NOT fire BO-TTL-04; 3900s wait DOES fire
  const sid1h = 'wave3-subagent-1h';
  runPreToolUseHook(
    {
      session_id: sid1h,
      cwd,
      cacheTtlTier: '1h',
      tool_name: 'Task',
      tool_use_id: 'toolu_sub_1h_ok',
      tool_input: { prompt: 'Run quick check' }
    },
    { nowMs: 1_000_000 }
  );
  const post1hOk = runPostToolUseHook(
    {
      session_id: sid1h,
      cwd,
      tool_name: 'Task',
      tool_use_id: 'toolu_sub_1h_ok',
      tool_response: 'Done'
    },
    { nowMs: 1_360_000 }
  );
  assert.equal(post1hOk.subagentParentCacheCold, undefined);
  assert.equal(post1hOk.stdout, '');

  const post1hCold = runPostToolUseHook(
    {
      session_id: sid1h,
      cwd,
      tool_name: 'Task',
      tool_use_id: 'toolu_sub_1h_long',
      tool_response: { content: 'Done after long run', totalDurationMs: 3_900_000 }
    },
    { nowMs: 5_000_000 }
  );
  assert.equal(post1hCold.subagentParentCacheCold?.detectorId, 'BO-TTL-04');
  assert.equal(post1hCold.subagentParentCacheCold?.ttlTier, '1h');
  assert.match(post1hCold.hookSpecificOutput?.additionalContext || '', /BO-TTL-04/);
});

// ===========================================================================
// #15: /rewind coaching & rewindAbandonedTokens in audit.mjs
// ===========================================================================

test('#15 /rewind coaching appears in DET-19, BO-CLF-01, DET-04, and audit.mjs aggregates rewindAbandonedTokens', () => {
  const tmp = makeTmpDir('burnoff-w3-rewind-');
  const cwd = path.join(tmp, 'repo');
  const homeDir = path.join(tmp, 'home');
  fs.mkdirSync(cwd, { recursive: true });

  // 1. BO-CLF-01 pre-cliff & crossed mention /rewind (gemini-3.1-pro has 200k cliff)
  const preCliff = evaluatePreCliffAlarm({
    model: 'gemini-3.1-pro',
    promptTokens: 185_000
  });
  assert.match(preCliff.finding?.reason || '', /\/rewind/);
  const crossedCliff = evaluatePreCliffAlarm({
    model: 'gemini-3.1-pro',
    promptTokens: 210_000
  });
  assert.match(crossedCliff.finding?.reason || '', /\/rewind/);

  // 2. DET-04 loop-breaker & prompt-guard mention /rewind
  const det04 = evaluateDet04ConsecutiveFailures({
    consecutiveFailures: 3,
    toolName: 'Bash',
    command: 'npm test',
    mode: 'guard',
    flightMode: 'strict'
  });
  assert.match(det04.reason || '', /\/rewind/);

  const pgSid = 'wave3-pg-det04';
  const cwdOpts = { cwd };
  // Seed consecutiveFailures >= 2 via failed PostToolUse
  runPostToolUseHook(
    {
      session_id: pgSid,
      cwd,
      tool_name: 'Bash',
      exit_code: 1,
      tool_input: { command: 'npm test' },
      tool_response: 'FAIL'
    },
    { nowMs: 10_000 }
  );
  runPostToolUseHook(
    {
      session_id: pgSid,
      cwd,
      tool_name: 'Bash',
      exit_code: 1,
      tool_input: { command: 'npm test' },
      tool_response: 'FAIL'
    },
    { nowMs: 11_000 }
  );
  const pgRes = evaluateUserPromptSubmit(
    { session_id: pgSid, cwd, prompt: 'still failing try again' },
    { ...cwdOpts, nowMs: 12_000 }
  );
  assert.ok((pgRes.detectorIds || []).includes('DET-04'));
  assert.match(pgRes.verdict?.reason || '', /\/rewind/);

  // 3. DET-19 mentions /rewind
  const det19Sid = 'wave3-det19-rewind';
  runPostToolUseHook(
    {
      session_id: det19Sid,
      cwd,
      tool_name: 'Bash',
      exit_code: 0,
      tool_input: { command: 'git commit -m "feat"' },
      tool_response: 'ok'
    },
    { nowMs: 20_000 }
  );
  const det19Res = runPreToolUseHook(
    {
      session_id: det19Sid,
      cwd,
      tool_name: 'Edit',
      tool_input: { file_path: path.join(cwd, 'src', 'newmod', 'index.mjs'), old_string: 'a', new_string: 'b' }
    },
    { nowMs: 21_000 }
  );
  assert.match(det19Res.verdict?.reason || '', /\/rewind/);

  // 4. audit.mjs aggregates rewindAbandonedTokens & formats it when > 0
  const projDir = path.join(homeDir, '.claude', 'projects', 'demo-proj');
  const sessionPath = path.join(projDir, 'rewind-sess.jsonl');
  const jsonlLines = [
    JSON.stringify({
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      timestamp: '2026-11-28T10:00:00.000Z',
      message: { role: 'user', content: 'Try approach A' }
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'dead-1',
      parentUuid: 'u1',
      timestamp: '2026-11-28T10:00:05.000Z',
      message: {
        id: 'msg-dead',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'dead branch' }],
        usage: { input_tokens: 1000, cache_read_input_tokens: 5000, output_tokens: 420 }
      }
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'live-1',
      parentUuid: 'u1',
      timestamp: '2026-11-28T10:01:00.000Z',
      message: {
        id: 'msg-live',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'rewound branch' }],
        usage: { input_tokens: 1200, cache_read_input_tokens: 5000, output_tokens: 150 }
      }
    })
  ];
  writeText(sessionPath, jsonlLines.join('\n') + '\n');

  const auditReport = auditClaudeSessions({ homeDir, sessionPath, readOnly: true });
  assert.equal(auditReport.sessions.length, 1);
  assert.equal(auditReport.sessions[0].rewindBranches, 1);
  assert.equal(auditReport.sessions[0].rewindAbandonedTokens, 420);
  assert.equal(auditReport.totals.rewindBranches, 1);
  assert.equal(auditReport.totals.rewindAbandonedTokens, 420);

  const formatted = formatAuditReport(auditReport);
  assert.match(formatted, /rewind branches=1 \(420 abandoned tok pruned via \/rewind\)/);
});
