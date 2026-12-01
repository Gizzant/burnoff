import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveGitDir } from '../src/config/paths.mjs';
import { compileGlobRegExp } from '../src/config/glob.mjs';
import { RATE_CARD_MODELS, resolveModelRateCard, valuateBatch } from '../src/config/pricing.mjs';
import { resolveEffectiveRates } from '../src/config/loader.mjs';
import { getRuleMeta, isRegisteredRuleId, listRulesByDomain } from '../src/config/rule-registry.mjs';
import { attributeUncachedTokens } from '../src/config/uncached-attribution.mjs';
import { inspectJsoncSyntax, parseJsoncString } from '../src/cli/startup-audit/jsonc.mjs';
import { detectRuleContradictions } from '../src/cli/startup-audit/rules-hygiene.mjs';
import { auditClaudeSessions, formatAuditReport } from '../src/cli/audit.mjs';
import { runDoctor } from '../src/cli/doctor.mjs';
import {
  MAX_READ_SNAPSHOT_ENTRIES,
  getReadSnapFilePath,
  updateReadSnapStoreAtomicSync
} from '../src/guards/read-clamp.mjs';
import {
  compressCliOutputFts5Sync,
  getDefaultToolLogsDbPath,
  pruneExpiredFts5LogsSync
} from '../src/storage/fts5-archive.mjs';
import { JsonlFallbackDatabaseSync, openBurnoffDb } from '../src/storage/sqlite-client.mjs';
import { findLiteLlmEntry, mergeLiteLlmPricingIntoCatalog } from '../scripts/sync-litellm-pricing.mjs';

test('Phase 3.1: RATE_CARD_MODELS derives from catalog.json, supports priority tier in loader, and reconciles audit.mjs', () => {
  const preRerouteMs = Date.parse('2026-11-15T00:00:00Z');
  for (const id of ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3.5-flash-lite']) {
    assert.ok(RATE_CARD_MODELS[id], `Missing ${id} in catalog-derived RATE_CARD_MODELS`);
    const stdCard = resolveModelRateCard({ model: id, serviceTier: 'standard', timestampMs: preRerouteMs });
    const priCard = resolveModelRateCard({ model: id, serviceTier: 'priority', timestampMs: preRerouteMs });
    const stdLoader = resolveEffectiveRates(id, 10_000, { serviceTier: 'standard', timestampMs: preRerouteMs });
    const priLoader = resolveEffectiveRates(id, 10_000, { serviceTier: 'priority', timestampMs: preRerouteMs });

    assert.equal(stdCard.inputPer1M, stdLoader.inputPer1M);
    assert.equal(stdCard.outputPer1M, stdLoader.outputPer1M);
    assert.equal(priCard.inputPer1M, priLoader.inputPer1M);
    assert.equal(priCard.outputPer1M, priLoader.outputPer1M);
    assert.ok(priCard.inputPer1M > stdCard.inputPer1M);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-p3-audit-'));
  try {
    const sessPath = path.join(tmpDir, 'sess-cliff.jsonl');
    const row = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-11-27T12:00:00Z',
      message: {
        id: 'msg_cliff',
        model: 'gpt-5.4',
        usage: {
          input_tokens: 300_000,
          output_tokens: 1_000,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0
        },
        content: [{ type: 'text', text: 'Done.' }]
      }
    });
    fs.writeFileSync(sessPath, `${row}\n`, 'utf8');
    const audit = auditClaudeSessions({ sessionPath: sessPath, homeDir: tmpDir });
    assert.equal(audit.totals.cliffTurns, 1);
    const batch = valuateBatch([{
      model: 'gpt-5.4',
      timestampMs: '2026-11-27T12:00:00Z',
      uncachedTokens: 300_000,
      outputTokens: 1_000
    }]);
    assert.equal(audit.totals.estimatedCostUsd, 1.5225);
    assert.equal(Number(audit.totals.estimatedCostUsd.toFixed(2)), batch.totalEstimatedUsd);
    const formatted = formatAuditReport(audit);
    assert.match(formatted, /pricing-cliff turns=1/);
    assert.doesNotMatch(formatted, /200k-cliff turns=/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 3.1b: sync-litellm-pricing resolves dotted & provider-prefixed keys and preserves historical schedules', () => {
  const sampleCatalog = {
    models: {
      'gemini-3-1-pro': {
        id: 'gemini-3-1-pro',
        rateCardId: 'gemini-3.1-pro',
        ratesPer1M: { input: 1, output: 2, write5m: 1, write1h: 1, read: 0.1 }
      },
      'gemini-4-carbon': {
        id: 'gemini-4-carbon',
        ratesPer1M: { input: 2, output: 10, write5m: 2, write1h: 2, read: 0.1 },
        rateSchedules: [
          {
            id: 'carbon-introductory-pre-2026-12-01',
            effectiveFrom: '1970-01-01T00:00:00Z',
            effectiveUntil: '2026-11-30T23:59:59Z',
            ratesPer1M: { input: 2, output: 10, write5m: 2, write1h: 2, read: 0.1 }
          },
          {
            id: 'carbon-standard-from-2026-12-01',
            effectiveFrom: '2026-12-01T00:00:00Z',
            effectiveUntil: null,
            ratesPer1M: { input: 4, output: 20, write5m: 4, write1h: 4, read: 0.2 }
          }
        ]
      }
    }
  };
  const litellmData = {
    'vertex_ai/gemini-3.1-pro': {
      input_cost_per_token: 2.25e-6,
      output_cost_per_token: 12.5e-6,
      cache_read_input_token_cost: 0.225e-6
    },
    'gemini/gemini-4-carbon': {
      input_cost_per_token: 4.5e-6,
      output_cost_per_token: 22e-6,
      cache_read_input_token_cost: 0.22e-6
    }
  };

  assert.ok(findLiteLlmEntry(litellmData, 'gemini-3-1-pro', sampleCatalog.models['gemini-3-1-pro']));
  const { updatedModels } = mergeLiteLlmPricingIntoCatalog(sampleCatalog, litellmData, '2026-12-02');
  assert.deepEqual(updatedModels.sort(), ['gemini-3-1-pro', 'gemini-4-carbon']);
  assert.equal(sampleCatalog.models['gemini-3-1-pro'].ratesPer1M.input, 2.25);
  assert.equal(sampleCatalog.models['gemini-4-carbon'].rateSchedules[0].ratesPer1M.input, 2);
  assert.equal(sampleCatalog.models['gemini-4-carbon'].rateSchedules[1].ratesPer1M.input, 4.5);
  assert.equal(sampleCatalog.models['gemini-4-carbon'].ratesPer1M.input, 4.5);
});

test('Phase 3.2: shared resolveGitDir, compileGlobRegExp, JSONC parser, and read_snapshots cap', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-p3-utils-'));
  try {
    const repoWithDir = path.join(tmpDir, 'repo-dir');
    fs.mkdirSync(path.join(repoWithDir, '.git'), { recursive: true });
    assert.equal(resolveGitDir(repoWithDir), path.join(repoWithDir, '.git'));

    const worktreeRepo = path.join(tmpDir, 'repo-wt');
    const actualGitDir = path.join(tmpDir, 'actual-git-dir');
    fs.mkdirSync(worktreeRepo, { recursive: true });
    fs.mkdirSync(actualGitDir, { recursive: true });
    fs.writeFileSync(path.join(worktreeRepo, '.git'), `gitdir: ${actualGitDir}\n`, 'utf8');
    assert.equal(resolveGitDir(worktreeRepo), actualGitDir);

    const basicGlob = compileGlobRegExp('*.env', { allowBracketClass: false });
    assert.equal(basicGlob.test('app.env'), true);
    assert.equal(basicGlob.test('dir/app.env'), false);
    const bracketGlob = compileGlobRegExp('.env.[!a]*', { allowBracketClass: true });
    assert.equal(bracketGlob.test('.env.prod'), true);
    assert.equal(bracketGlob.test('.env.alpha'), false);

    const jsonc = '{\n  // comment\n  "ok": true, /* block */\n}\n';
    const syn = inspectJsoncSyntax(jsonc);
    assert.equal(syn.hasLineComment, true);
    assert.equal(syn.hasBlockComment, true);
    assert.equal(syn.hasTrailingComma, true);
    assert.equal(syn.hasNonStrictSyntax, true);
    assert.deepEqual(parseJsoncString(jsonc), { ok: true });

    updateReadSnapStoreAtomicSync(
      repoWithDir,
      'p3-cap',
      (store) => {
        for (let i = 0; i < MAX_READ_SNAPSHOT_ENTRIES + 12; i += 1) {
          store[`/tmp/file-${i}.js`] = { ts: i };
        }
        return store;
      },
      {}
    );
    const snapPath = getReadSnapFilePath(repoWithDir, 'p3-cap', {});
    const saved = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
    const topKeys = Object.keys(saved).filter((k) => k !== '__readIntervals');
    assert.equal(topKeys.length, MAX_READ_SNAPSHOT_ENTRIES);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 3.3: live PostToolUse FTS5 prune defers VACUUM to burnoff doctor --gc', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-p3-vacuum-'));
  try {
    const dbPath = getDefaultToolLogsDbPath(tmpDir);
    const db = openBurnoffDb(dbPath, { readOnly: false });
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS tool_logs USING fts5(
          session_id, turn_id, command, exit_code, raw_output, created_at
        );
        CREATE TABLE IF NOT EXISTS tool_logs_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
      const oldIso = new Date(Date.now() - 45 * 86_400_000).toISOString();
      const stmt = db.prepare(
        'INSERT INTO tool_logs (session_id, turn_id, command, exit_code, raw_output, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      );
      for (let i = 0; i < 505; i += 1) {
        stmt.run('s1', `old-${i}`, 'npm test', '0', `old row ${i}`, oldIso);
      }
    } finally {
      db.close();
    }

    const compRes = compressCliOutputFts5Sync({
      homeDir: tmpDir,
      dbPath,
      turnId: 'fresh-turn',
      command: 'npm test',
      exitCode: 0,
      rawOutput: Array.from({ length: 60 }, (_, i) => `ok ${i} - test case passing with details`).join('\n'),
      forceCompress: true,
      recordLedger: false,
      retentionDays: 30
    });
    assert.equal(compRes.compressed, true);

    const dbCheck = openBurnoffDb(dbPath, { readOnly: true });
    try {
      const flag = dbCheck.prepare("SELECT value FROM tool_logs_meta WHERE key = 'vacuum_needed'").get();
      assert.equal(flag?.value, '1');
      const countRow = dbCheck.prepare('SELECT count(*) AS cnt FROM tool_logs').get();
      assert.equal(Number(countRow.cnt), 1);
    } finally {
      dbCheck.close();
    }

    const docRes = await runDoctor({
      cwd: tmpDir,
      homeDir: tmpDir,
      gc: true,
      skipDaemonCheck: true,
      skipAntigravityProbe: true,
      skipHookHealth: true
    });
    assert.equal(docRes.gc?.performed, true);
    assert.equal(docRes.gc?.fts5Pruned?.vacuumed, true);

    const dbAfterGc = openBurnoffDb(dbPath, { readOnly: true });
    try {
      const flag = dbAfterGc.prepare("SELECT value FROM tool_logs_meta WHERE key = 'vacuum_needed'").get();
      assert.equal(flag?.value, '0');
    } finally {
      dbAfterGc.close();
    }

    // Node 20 fallback adapter parity: SQL literals in tool_logs_meta INSERT & WHERE queries
    const fbDbPath = path.join(tmpDir, 'fallback-check.db');
    const fbDb = new JsonlFallbackDatabaseSync(fbDbPath, { readOnly: false });
    try {
      fbDb.exec('CREATE VIRTUAL TABLE IF NOT EXISTS tool_logs USING fts5(session_id, turn_id, command, exit_code, raw_output, created_at);');
      const oldIso = new Date(Date.now() - 45 * 86_400_000).toISOString();
      const stmt = fbDb.prepare(
        'INSERT INTO tool_logs (session_id, turn_id, command, exit_code, raw_output, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      );
      for (let i = 0; i < 505; i += 1) {
        stmt.run('s-fb', `old-fb-${i}`, 'npm test', '0', `old row ${i}`, oldIso);
      }
      const deferredRes = pruneExpiredFts5LogsSync(fbDb, Date.now(), 30, { allowVacuum: false });
      assert.equal(deferredRes.deletedRows, 505);
      assert.equal(deferredRes.vacuumed, false);
      assert.equal(deferredRes.vacuumPending, true);
      assert.equal(
        fbDb.prepare("SELECT value FROM tool_logs_meta WHERE key = 'vacuum_needed'").get()?.value,
        '1'
      );

      const gcRes = pruneExpiredFts5LogsSync(fbDb, Date.now(), 30, { force: true, allowVacuum: true });
      assert.equal(gcRes.vacuumed, true);
      assert.equal(
        fbDb.prepare("SELECT value FROM tool_logs_meta WHERE key = 'vacuum_needed'").get()?.value,
        '0'
      );
    } finally {
      fbDb.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 3.4: rule-registry helpers, BO-CFG-12 action-verb filter, and opt-in upstream exclusion', () => {
  assert.equal(isRegisteredRuleId('DET-01'), true);
  assert.equal(isRegisteredRuleId('BO-CFG-12'), true);
  assert.equal(isRegisteredRuleId('BO-NONE-99'), false);
  assert.equal(getRuleMeta('det-06')?.domain, 'read_clamp');
  assert.ok(listRulesByDomain('safety').some((r) => r.id === 'DET-01'));

  const complementary = [
    '# Security & Hygiene Rules',
    '- Always validate user input before SQL queries.',
    '- Never trust user input before SQL queries.',
    '- Always encrypt API secrets before persistence.',
    '- Never log API secrets before persistence.'
  ].join('\n');
  assert.deepEqual(detectRuleContradictions(complementary, 'CLAUDE.md'), []);

  const realContradiction = [
    '- Always use tabs for indentation.',
    '- NEVER use tabs for indentation.',
    '- Always use eval for dynamic config.',
    '- Avoid eval for dynamic config.'
  ].join('\n');
  const hits = detectRuleContradictions(realContradiction, 'CLAUDE.md');
  assert.equal(hits.length, 2);

  const T0 = 1_795_500_000;
  const calls = [
    { conv: 'g4', idx: 0, model: 'gemini-4-neon', uncached: 40_000, cacheRead: 0, start: T0, end: T0 + 2 },
    { conv: 'g4', idx: 1, model: 'gemini-4-neon', uncached: 1_500, cacheRead: 40_000, start: T0 + 10, end: T0 + 12 },
    { conv: 'g4', idx: 2, model: 'gemini-4-neon', uncached: 42_000, cacheRead: 0, start: T0 + 30, end: T0 + 32 }
  ];
  const defAttr = attributeUncachedTokens(calls);
  assert.equal(defAttr.wasteSummary.upstreamExclusionApplied, false);
  assert.equal(defAttr.wasteSummary.detectedUpstreamTokens, 43_500);
  assert.equal(defAttr.wasteSummary.excludedUpstreamTokens, 0);
  assert.equal(defAttr.wasteSummary.actionableWasteTokens, defAttr.wasteSummary.grossWasteTokens);

  const optAttr = attributeUncachedTokens(calls, { excludeUpstreamBugHeuristics: true });
  assert.equal(optAttr.wasteSummary.upstreamExclusionApplied, true);
  assert.equal(optAttr.wasteSummary.excludedUpstreamTokens, 43_500);
  assert.equal(optAttr.wasteSummary.actionableWasteTokens, 0);
});
