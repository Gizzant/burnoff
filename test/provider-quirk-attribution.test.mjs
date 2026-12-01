import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PROVIDER_QUIRK_CONSTANTS,
  normalizeCacheTokenAccounting,
  computeNormalizedCacheHitRate,
  attributeUncachedTokens
} from '../src/config/uncached-attribution.mjs';
import { auditClaudeSessions, formatAuditReport } from '../src/cli/audit.mjs';

test('Rank 3: Gemini 4 2,050-token append floor and upstream eviction cliffs reconcile 100%', () => {
  const T0 = 1_795_500_000;
  const calls = [
    {
      conv: 'g4-1',
      idx: 0,
      model: 'gemini-4-neon',
      label: 'Gemini 4 Neon (High)',
      uncached: 40_000,
      cacheRead: 0,
      output: 100,
      start: T0,
      end: T0 + 2
    },
    // Append floor (1,500 <= 2,050)
    {
      conv: 'g4-1',
      idx: 1,
      model: 'gemini-4-neon',
      label: 'Gemini 4 Neon (High)',
      uncached: 1_500,
      cacheRead: 40_000,
      output: 100,
      start: T0 + 10,
      end: T0 + 12
    },
    // Short gap Neon cliff (28s <= 60s)
    {
      conv: 'g4-1',
      idx: 2,
      model: 'gemini-4-neon',
      label: 'Gemini 4 Neon (High)',
      uncached: 42_000,
      cacheRead: 0,
      output: 100,
      start: T0 + 40,
      end: T0 + 42
    },
    // Shard cut (18,753 cached)
    {
      conv: 'g4-2',
      idx: 0,
      model: 'gemini-4-carbon',
      label: 'Gemini 4 Carbon (High)',
      uncached: 60_000,
      cacheRead: 0,
      output: 100,
      start: T0,
      end: T0 + 2
    },
    {
      conv: 'g4-2',
      idx: 1,
      model: 'gemini-4-carbon',
      label: 'Gemini 4 Carbon (High)',
      uncached: 42_000,
      cacheRead: 18_753,
      output: 100,
      start: T0 + 90,
      end: T0 + 92
    },
    // +701 server injection
    {
      conv: 'g4-3',
      idx: 0,
      model: 'gemini-4-hydrogen',
      label: 'Gemini 4 Hydrogen (High)',
      uncached: 30_000,
      cacheRead: 0,
      output: 100,
      start: T0,
      end: T0 + 2
    },
    {
      conv: 'g4-3',
      idx: 1,
      model: 'gemini-4-hydrogen',
      label: 'Gemini 4 Hydrogen (High)',
      uncached: 30_701,
      cacheRead: 0,
      output: 100,
      start: T0 + 90,
      end: T0 + 92
    },
    // Local mutation guard
    {
      conv: 'g4-4',
      idx: 0,
      model: 'gemini-4-neon',
      label: 'Gemini 4 Neon (High)',
      uncached: 40_000,
      cacheRead: 0,
      output: 100,
      start: T0,
      end: T0 + 2
    },
    {
      conv: 'g4-4',
      idx: 1,
      model: 'gemini-4-neon',
      label: 'Gemini 4 Neon (High)',
      uncached: 40_500,
      cacheRead: 0,
      output: 100,
      start: T0 + 25,
      end: T0 + 27,
      hadMcpReload: true
    }
  ];

  const res = attributeUncachedTokens(calls);
  assert.equal(res.reconciliationDeltaTokens, 0);
  assert.equal(
    res.providerQuirks.provider_append_floor.floorTokens,
    PROVIDER_QUIRK_CONSTANTS.GEMINI4_APPEND_FLOOR_TOKENS
  );
  assert.equal(res.buckets.incremental_tail.subBuckets.provider_append_floor.tokens, 1_500);
  assert.equal(res.buckets.unexplained_prefix_reset.subBuckets.upstream_provider_eviction.calls, 3);
  assert.equal(res.buckets.unexplained_prefix_reset.subBuckets.actionable_prefix_reset.calls, 1);
  assert.deepEqual(res.buckets.unexplained_prefix_reset.subBuckets.upstream_provider_eviction.byPattern, {
    neon_carbon_short_cliff: 1,
    prefix_shard_cut: 1,
    server_701_injection: 1
  });
});

test('Rank 3: Normalized hit-rate separates Gemini inclusive promptTokenCount from Anthropic exclusive input_tokens', () => {
  const gem = normalizeCacheTokenAccounting({
    model: 'gemini-4-carbon',
    promptTokenCount: 80_000,
    cachedContentTokenCount: 60_000
  });
  assert.equal(gem.accounting, 'gemini_inclusive');
  assert.equal(gem.uncached, 20_000);
  assert.equal(gem.hitRate, 0.75);

  const ant = computeNormalizedCacheHitRate({
    model: 'claude-sonnet-5-5',
    input_tokens: 4_000,
    cache_creation_input_tokens: 16_000,
    cache_read_input_tokens: 60_000
  });
  assert.equal(ant.accounting, 'anthropic_exclusive');
  assert.equal(ant.totalPrompt, 80_000);
  assert.equal(ant.hitRate, 0.75);
});

test('Rank 3: auditClaudeSessions + formatAuditReport detect Claude 5.5 /compact warm-cache miss (#99624)', () => {
  const t0 = Date.parse('2026-11-27T12:00:00Z');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-rank3-'));
  try {
    const projectDir = path.join(dir, '.claude', 'projects', 'demo');
    fs.mkdirSync(projectDir, { recursive: true });
    const sessionPath = path.join(projectDir, 'sess-c55.jsonl');
    const records = [
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        parentUuid: null,
        timestamp: new Date(t0).toISOString(),
        message: {
          id: 'm1',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'initial' }],
          usage: {
            input_tokens: 20,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 45_000,
            cache_creation: { ephemeral_1h_input_tokens: 45_000 },
            output_tokens: 100
          }
        }
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'c1',
        parentUuid: 'a1',
        timestamp: new Date(t0 + 60_000).toISOString()
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a2',
        parentUuid: 'c1',
        timestamp: new Date(t0 + 65_000).toISOString(),
        message: {
          id: 'm2',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'post compact miss' }],
          usage: {
            input_tokens: 30,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 20_000,
            cache_creation: { ephemeral_5m_input_tokens: 20_000 },
            output_tokens: 120
          }
        }
      })
    ];
    fs.writeFileSync(sessionPath, records.join('\n') + '\n', 'utf8');

    const report = auditClaudeSessions({ homeDir: dir, claudeCodeVersion: '2.1.305', limit: 10 });
    assert.equal(report.ok, true);
    assert.equal(report.uncachedAttribution.reconciliationDeltaTokens, 0);
    const miss = report.uncachedAttribution.buckets.compaction_rebuild.claude55CompactCacheMiss;
    assert.equal(miss.calls, 1);
    assert.equal(miss.tokens, 20_030);
    assert.equal(miss.issueRef, '#99624');

    const formatted = formatAuditReport(report);
    assert.match(formatted, /Claude 5\.5 \/compact warm-cache miss \(#99624\): 1 calls, 20,030 uncached tok/);
    assert.equal(formatted.includes('\u2014'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
