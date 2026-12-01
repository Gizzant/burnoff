import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LITELLM_SOURCE_NAME,
  LITELLM_SOURCE_URL,
  mergeLiteLlmPricingIntoCatalog
} from '../scripts/sync-litellm-pricing.mjs';
import { CATALOG_STALE_DAYS, getCatalogMetadata, resolveModelRateCard, valuateCall } from '../src/config/pricing.mjs';
import { clearBurnoffPolicyCache } from '../src/config/policy.mjs';
import { auditClaudeSessions, formatAuditReport } from '../src/cli/audit.mjs';
import { evaluateCiBudgetGate, formatCiGateMarkdown } from '../src/ci/ci-gate.mjs';

test('W5.2: sync-litellm-pricing stamps LiteLLM source, sourceUrl, verifiedAt, and catalog metadata', () => {
  const catalog = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'src', 'config', 'catalog.json'), 'utf8'));
  assert.match(catalog.source, /LiteLLM/i);

  const mockLitellm = {
    'claude-sonnet-4-6': {
      input_cost_per_token: 0.000004,
      output_cost_per_token: 0.00002,
      cache_read_input_token_cost: 0.0000004,
      cache_creation_input_token_cost: 0.000005
    }
  };
  const { catalog: updated, updatedModels } = mergeLiteLlmPricingIntoCatalog(catalog, mockLitellm, '2026-12-01');
  assert.ok(updatedModels.includes('claude-sonnet-4-6'));
  const entry = updated.models['claude-sonnet-4-6'];
  assert.equal(entry.source, LITELLM_SOURCE_NAME);
  assert.equal(entry.sourceUrl, LITELLM_SOURCE_URL);
  assert.equal(entry.verifiedAt, '2026-12-01');
  assert.equal(entry.dateRead, '2026-12-01');
  assert.equal(updated.source, LITELLM_SOURCE_NAME);
  assert.equal(updated.dateRead, '2026-12-01');
});

test('W5.2: .burnoff.yaml pricing.overrides overrides per-model rates and catalog staleness (>45d) emits warning', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-w5-override-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, '.burnoff.yaml'),
      'pricing:\n  overrides:\n    claude-sonnet-5-5:\n      input: 1.0\n      output: 5.0\n      read: 0.1\n',
      'utf8'
    );
    clearBurnoffPolicyCache();

    const card = resolveModelRateCard({ model: 'claude-sonnet-5-5', cwd: tmpDir });
    assert.equal(card.scheduleId, 'policy-override');
    assert.equal(card.inputPer1M, 1.0);
    assert.equal(card.outputPer1M, 5.0);
    assert.equal(card.cachedReadPer1M, 0.1);

    const val = valuateCall({
      model: 'claude-sonnet-5-5',
      uncachedTokens: 1_000_000,
      cachedTokens: 0,
      outputTokens: 0,
      cwd: tmpDir
    });
    assert.equal(val.totalEstimatedUsd, 1.0);

    // Staleness check: 60 days after 2026-11-15 -> stale: true
    const staleNow = Date.parse('2027-01-15T00:00:00Z');
    const meta = getCatalogMetadata({ nowMs: staleNow });
    assert.equal(meta.staleThresholdDays, CATALOG_STALE_DAYS);
    assert.equal(meta.stale, true);
    assert.ok(meta.ageDays > 45);

    const gate = evaluateCiBudgetGate({
      cwd: tmpDir,
      nowMs: staleNow,
      attribution: {
        summary: {
          sessionCount: 1,
          totalTokens: 1000,
          totalInputTokens: 500,
          totalCacheReadTokens: 500,
          estimatedCostUsd: 0.01,
          cacheHitPct: 50,
          wasteRatioPct: 0,
          ring0Violations: 0
        }
      }
    });
    assert.ok(gate.notices.some((n) => n.code === 'STALE_PRICE_CATALOG'));
    const md = formatCiGateMarkdown(gate);
    assert.match(md, /STALE/);
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('W5.1 & W5.4: audit output is token-first with price date and marks Antigravity cost experimental', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-w5-ag-exp-'));
  const homeDir = path.join(tmpDir, 'home');
  try {
    const agDir = path.join(homeDir, '.gemini', 'antigravity', 'brain', 'ag-sess-1', '.system_generated', 'logs');
    fs.mkdirSync(agDir, { recursive: true });
    fs.writeFileSync(
      path.join(agDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>hello</USER_REQUEST>' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon',
          input_tokens: 1000,
          cache_read_tokens: 2000,
          output_tokens: 200,
          created_at: '2026-12-01T10:00:00.000Z'
        })
      ].join('\n') + '\n',
      'utf8'
    );
    const report = auditClaudeSessions({
      cwd: tmpDir,
      homeDir,
      client: 'antigravity',
      sessionPath: path.join(agDir, 'transcript.jsonl')
    });
    assert.equal(report.antigravityCostExperimental, true);
    assert.ok(report.pricingMeta?.catalogDate);
    const formatted = formatAuditReport(report);
    assert.match(formatted, /prices as of/);
    assert.match(formatted, /tok avoided/);
    assert.match(formatted, /Antigravity\s+:\s+cost attribution is experimental/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
