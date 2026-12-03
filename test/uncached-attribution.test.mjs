import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SCHEMA_REV, ATTRIBUTION_SCHEMA_REV, parseClaudeCodeJsonl } from '../src/storage/jsonl-parser.mjs';
import { attributeUncachedTokens } from '../src/config/uncached-attribution.mjs';
import { auditClaudeSessions } from '../src/cli/audit.mjs';

test('parseClaudeCodeJsonl preserves compaction markers, sidechain, shapeHash, toolsUsed, and entrypoint', () => {
  const lines = [
    JSON.stringify({
      type: 'session-owner',
      uuid: 'u1',
      entrypoint: 'cli',
      timestamp: '2026-11-27T10:00:00Z'
    }),
    JSON.stringify({
      type: 'api-request-shape',
      uuid: 'u2',
      parentUuid: 'u1',
      shapeHash: 'hash-v1',
      timestamp: '2026-11-27T10:00:01Z'
    }),
    JSON.stringify({
      type: 'tools-used',
      uuid: 'u3',
      parentUuid: 'u2',
      tools: ['Bash', 'Read'],
      timestamp: '2026-11-27T10:00:01Z'
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'u4',
      parentUuid: 'u3',
      isSidechain: true,
      timestamp: '2026-11-27T10:00:02Z',
      message: {
        id: 'msg-1',
        role: 'assistant',
        model: 'claude-opus-5-5-high',
        content: [{ type: 'text', text: 'hello' }],
        usage: {
          input_tokens: 10,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 18_000,
          cache_creation: { ephemeral_1h_input_tokens: 18_000 },
          output_tokens: 100
        }
      }
    }),
    JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'u5',
      parentUuid: 'u4',
      timestamp: '2026-11-27T10:05:00Z'
    }),
    JSON.stringify({
      type: 'user',
      uuid: 'u6',
      parentUuid: 'u5',
      isCompactSummary: true,
      compactMetadata: { trigger: 'auto', preTokens: 120_000 },
      message: { role: 'user', content: 'Compacted summary' },
      timestamp: '2026-11-27T10:05:01Z'
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'u7',
      parentUuid: 'u6',
      timestamp: '2026-11-27T10:05:02Z',
      message: {
        id: 'msg-2',
        role: 'assistant',
        model: 'claude-opus-5-5-high',
        content: [{ type: 'text', text: 'post compact' }],
        usage: {
          input_tokens: 15,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 9_000,
          cache_creation: { ephemeral_5m_input_tokens: 9_000 },
          output_tokens: 120
        }
      }
    })
  ].join('\n');

  const parsed = parseClaudeCodeJsonl(lines);
  assert.equal(SCHEMA_REV, 5);
  assert.ok(ATTRIBUTION_SCHEMA_REV >= 1);
  assert.equal(parsed.entrypoint, 'cli');
  assert.deepEqual(parsed.toolsUsed, ['Bash', 'Read']);

  const assistant1 = parsed.steps.find((s) => s.messageId === 'msg-1');
  const compactSys = parsed.steps.find((s) => s.systemSubtype === 'compact_boundary');
  const compactUser = parsed.steps.find((s) => s.isCompactSummary === true);
  const assistant2 = parsed.steps.find((s) => s.messageId === 'msg-2');

  assert.equal(assistant1.isSidechain, true);
  assert.equal(assistant1.shapeHash, 'hash-v1');
  assert.equal(assistant1.cacheTtlTier, '1h');
  assert.equal(assistant1.hadCompactionBefore, false);

  assert.equal(compactSys.isCompactionBoundary, true);
  assert.deepEqual(compactUser.compactMetadata, { trigger: 'auto', preTokens: 120_000 });
  assert.equal(assistant2.hadCompactionBefore, true);
  assert.equal(assistant2.cacheTtlTier, '5m');
});

test('attributeUncachedTokens + auditClaudeSessions reconcile 100% across all 6 buckets', () => {
  const t0 = Date.parse('2026-11-27T12:00:00Z');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-attr-'));
  try {
    const projectDir = path.join(dir, '.claude', 'projects', 'demo');
    fs.mkdirSync(projectDir, { recursive: true });
    const sessionPath = path.join(projectDir, 'sess-1.jsonl');
    const mkAssistant = (id, parentUuid, ts, model, inTok, crTok, cw5m, cw1h, extra = {}) =>
      JSON.stringify({
        type: 'assistant',
        uuid: id,
        parentUuid,
        timestamp: new Date(ts).toISOString(),
        ...extra,
        message: {
          id: `m-${id}`,
          role: 'assistant',
          model,
          content: [{ type: 'text', text: id }],
          usage: {
            input_tokens: inTok,
            cache_read_input_tokens: crTok,
            cache_creation_input_tokens: cw5m + cw1h,
            cache_creation: { ephemeral_5m_input_tokens: cw5m, ephemeral_1h_input_tokens: cw1h },
            output_tokens: 100
          }
        }
      });

    const records = [
      mkAssistant('a1', null, t0, 'claude-sonnet-5-5', 10, 0, 0, 20_000, { isSidechain: true }),
      mkAssistant('a2', 'a1', t0 + 600_000, 'claude-sonnet-5-5', 600, 20_000, 0, 0), // 10m < 1h -> incremental_tail
      mkAssistant('a3', 'a2', t0 + 4_500_000, 'claude-sonnet-5-5', 20, 0, 20_600, 0), // >1h -> idle_ttl_miss
      mkAssistant('a4', 'a3', t0 + 4_530_000, 'claude-opus-5-5', 25, 0, 21_000, 0), // model switch -> model_or_effort_switch
      mkAssistant('a5', 'a4', t0 + 4_560_000, 'claude-opus-5-5', 30, 0, 21_500, 0), // <5m same model drop -> unexplained_prefix_reset
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'c1',
        parentUuid: 'a5',
        timestamp: new Date(t0 + 4_570_000).toISOString()
      }),
      mkAssistant('a6', 'c1', t0 + 4_580_000, 'claude-opus-5-5', 15, 0, 9_500, 0) // compaction_rebuild
    ];
    fs.writeFileSync(sessionPath, records.join('\n') + '\n', 'utf8');

    const report = auditClaudeSessions({ homeDir: dir, limit: 10 });
    assert.equal(report.ok, true);
    assert.equal(report.uncachedAttribution.reconciliationDeltaTokens, 0);
    assert.equal(
      report.uncachedAttribution.totalUncachedTokens,
      report.totals.inputTokens + report.totals.cacheWriteTokens
    );
    assert.equal(report.uncachedAttribution.buckets.cold_start.subagentCalls, 1);
    assert.equal(report.uncachedAttribution.buckets.incremental_tail.tokens, 600);
    assert.equal(report.uncachedAttribution.buckets.idle_ttl_miss.tokens, 20_620);
    assert.equal(report.uncachedAttribution.buckets.model_or_effort_switch.tokens, 21_025);
    assert.equal(report.uncachedAttribution.buckets.unexplained_prefix_reset.tokens, 21_530);
    assert.equal(report.uncachedAttribution.buckets.compaction_rebuild.tokens, 9_515);

    // Direct call check with empty array
    const empty = attributeUncachedTokens([]);
    assert.equal(empty.reconciliationDeltaTokens, 0);
    assert.equal(empty.totalUncachedTokens, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
