import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROVIDER_USAGE_FORMAT,
  fetchAnthropicAdminUsage,
  normalizeAnthropicAdminReport,
  normalizeOtelUsageExport
} from '../src/fetch-usage.mjs';

test('fetchAnthropicAdminUsage normalizes daily per-user and weekly org spend offline via injectable fetch', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          { date: '2026-12-01', actor: { email_address: 'alice@example.com' }, total_cost_usd: 12.5 },
          { date: '2026-12-01', actor: { email_address: 'bob@example.com' }, total_cost_usd: 4.25 },
          { date: '2026-12-02', actor: { email_address: 'alice@example.com' }, total_cost_usd: 3.0 }
        ]
      })
    };
  };

  const doc = await fetchAnthropicAdminUsage({
    apiKey: 'sk-ant-admin-test',
    startDate: '2026-12-01',
    endDate: '2026-12-02',
    fetchImpl: mockFetch
  });

  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /starting_at=2026-12-01/);
  assert.equal(doc.format, PROVIDER_USAGE_FORMAT);
  assert.equal(doc.source, 'provider-reported');
  assert.equal(doc.provider, 'anthropic-admin-api');
  assert.equal(doc.totalCostUsd, 19.75);
  assert.equal(doc.perUserDailyUsd, 12.5);
  assert.equal(doc.teamWeeklyUsd, 19.75);
});

test('normalizeOtelUsageExport extracts span cost and tokens', () => {
  const doc = normalizeOtelUsageExport({
    resourceSpans: [
      {
        scopeSpans: [
          {
            spans: [
              {
                name: 'gen_ai.chat',
                attributes: [
                  { key: 'gen_ai.response.model', value: { stringValue: 'claude-sonnet-5-5' } },
                  { key: 'gen_ai.usage.input_tokens', value: { intValue: 1000 } },
                  { key: 'gen_ai.usage.output_tokens', value: { intValue: 200 } },
                  { key: 'gen_ai.usage.cost', value: { doubleValue: 0.75 } }
                ]
              }
            ]
          }
        ]
      }
    ]
  });
  assert.equal(doc.format, PROVIDER_USAGE_FORMAT);
  assert.equal(doc.provider, 'otel');
  assert.equal(doc.totalCostUsd, 0.75);
  assert.equal(doc.totalTokens, 1200);
});

test('normalizeAnthropicAdminReport handles empty payloads cleanly', () => {
  const doc = normalizeAnthropicAdminReport({});
  assert.equal(doc.totalCostUsd, 0);
  assert.equal(doc.perUserDailyUsd, 0);
});
