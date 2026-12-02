import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROVIDER_USAGE_FORMAT,
  fetchAnthropicAdminUsage,
  normalizeAnthropicAdminReport,
  normalizeOtelUsageExport,
  fetchOpenAiCostsUsage,
  normalizeOpenAiCostsReport,
  signAwsSigV4Request,
  fetchBedrockUsage,
  normalizeBedrockCostExplorerReport,
  fetchVertexBigQueryUsage,
  normalizeVertexBillingExport,
  signProviderUsageDocument,
  verifyProviderUsageSignature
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

test('fetchAnthropicAdminUsage paginates via has_more/next_page and converts { currency, amount } cents to USD dollars', async () => {
  const calls = [];
  const mockFetch = async (url) => {
    calls.push(url);
    if (!url.includes('page=cursor-2')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            {
              date: '2026-12-01',
              actor: { email_address: 'alice@example.com' },
              model_breakdown: [
                {
                  model: 'claude-sonnet-5-5',
                  estimated_cost: { currency: 'USD', amount: 1250 },
                  tokens: { input: 5000, output: 1200, cache_read: 2000 }
                }
              ]
            }
          ],
          has_more: true,
          next_page: 'cursor-2'
        })
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          {
            starting_at: '2026-12-02T00:00:00Z',
            actor: { email_address: 'bob@example.com' },
            estimated_cost: { currency: 'USD', amount: 375 }
          },
          {
            starting_at: '2026-12-02T00:00:00Z',
            actor_id: 'org-ci',
            results: [{ amount: '425', currency: 'USD' }]
          }
        ],
        has_more: false
      })
    };
  };

  const doc = await fetchAnthropicAdminUsage({
    apiKey: 'sk-ant-admin-test',
    startDate: '2026-12-01',
    endDate: '2026-12-02',
    fetchImpl: mockFetch
  });

  assert.equal(calls.length, 2);
  assert.match(calls[1], /page=cursor-2/);
  assert.equal(doc.pagesFetched, 2);
  assert.equal(doc.recordCount, 3);
  assert.equal(doc.totalCostUsd, 20.5);
  assert.equal(doc.perUserDailyUsd, 12.5);
  assert.equal(doc.totalTokens, 8200);
  assert.equal(doc.records[0].costUsd, 12.5);
  assert.equal(doc.records[1].costUsd, 3.75);
  assert.equal(doc.records[2].costUsd, 4.25);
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

test('fetchOpenAiCostsUsage paginates /v1/organization/costs and normalizes USD dollars', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, init });
    if (!url.includes('page=next_oai')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            {
              start_time: 1796083200,
              results: [{ project_id: 'proj_1', line_item: 'gpt-6-1-terra', amount: { value: 9.25, currency: 'usd' } }]
            }
          ],
          has_more: true,
          next_page: 'next_oai'
        })
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          {
            start_time: 1796169600,
            results: [{ project_id: 'proj_1', line_item: 'gpt-6-astra', amount: { value: 3.75, currency: 'usd' } }]
          }
        ],
        has_more: false
      })
    };
  };

  const doc = await fetchOpenAiCostsUsage({
    apiKey: 'sk-admin-openai',
    organizationId: 'org-123',
    startDate: '2026-12-01',
    endDate: '2026-12-02',
    fetchImpl: mockFetch
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-admin-openai');
  assert.equal(calls[0].init.headers['OpenAI-Organization'], 'org-123');
  assert.equal(doc.provider, 'openai-costs-api');
  assert.equal(doc.pagesFetched, 2);
  assert.equal(doc.totalCostUsd, 13.0);
  assert.equal(doc.perUserDailyUsd, 9.25);
  assert.equal(normalizeOpenAiCostsReport({}).totalCostUsd, 0);
});

test('fetchBedrockUsage signs AWS SigV4 requests, paginates NextPageToken, and normalizes UnblendedCost', async () => {
  const calls = [];
  const sampleSig = signAwsSigV4Request({
    method: 'POST',
    url: 'https://ce.us-east-1.amazonaws.com/',
    region: 'us-east-1',
    service: 'ce',
    body: '{}',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    amzDate: '20261201T000000Z'
  });
  assert.match(
    sampleSig.authorization,
    /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261201\/us-east-1\/ce\/aws4_request/
  );
  assert.equal(sampleSig['x-amz-date'], '20261201T000000Z');

  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    if (!body.NextPageToken) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ResultsByTime: [
            {
              TimePeriod: { Start: '2026-12-01', End: '2026-12-02' },
              Groups: [{ Keys: ['Claude-Sonnet'], Metrics: { UnblendedCost: { Amount: '8.40', Unit: 'USD' } } }]
            }
          ],
          NextPageToken: 'tok-2'
        })
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ResultsByTime: [
          {
            TimePeriod: { Start: '2026-12-02', End: '2026-12-03' },
            Total: { UnblendedCost: { Amount: '2.10', Unit: 'USD' } }
          }
        ]
      })
    };
  };

  const doc = await fetchBedrockUsage({
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    startDate: '2026-12-01',
    endDate: '2026-12-03',
    fetchImpl: mockFetch
  });

  assert.equal(calls.length, 2);
  assert.match(calls[0].headers.authorization, /^AWS4-HMAC-SHA256 /);
  assert.equal(calls[0].headers['x-amz-target'], 'AWSInsightsIndexService.GetCostAndUsage');
  assert.equal(doc.provider, 'aws-bedrock-ce');
  assert.equal(doc.pagesFetched, 2);
  assert.equal(doc.totalCostUsd, 10.5);
  assert.equal(doc.perUserDailyUsd, 8.4);
  assert.equal(normalizeBedrockCostExplorerReport({}).totalCostUsd, 0);
});

test('fetchVertexBigQueryUsage uses parameterized query, paginates pageToken, rejects bad table names, and applies credits', async () => {
  await assert.rejects(
    () =>
      fetchVertexBigQueryUsage({
        projectId: 'my-proj',
        billingTable: 'proj.ds.tbl; DROP TABLE x',
        accessToken: 'ya29.test',
        startDate: '2026-12-01',
        endDate: '2026-12-02'
      }),
    /Invalid or missing billingTable/
  );

  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, init });
    if (init.method === 'POST') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          jobReference: { jobId: 'job-99' },
          schema: {
            fields: [{ name: 'usage_date' }, { name: 'project_id' }, { name: 'sku_description' }, { name: 'net_cost' }]
          },
          rows: [{ f: [{ v: '2026-12-01' }, { v: 'my-proj' }, { v: 'Gemini 3.1 Pro' }, { v: '14.50' }] }],
          pageToken: 'bq-p2'
        })
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        rows: [{ f: [{ v: '2026-12-02' }, { v: 'my-proj' }, { v: 'Gemini 3.1 Flash' }, { v: '1.50' }] }]
      })
    };
  };

  const doc = await fetchVertexBigQueryUsage({
    projectId: 'my-proj',
    billingTable: 'my-proj.billing.gcp_billing_export_v1',
    accessToken: 'ya29.test',
    startDate: '2026-12-01',
    endDate: '2026-12-02',
    fetchImpl: mockFetch
  });

  assert.equal(calls.length, 2);
  assert.equal(doc.provider, 'gcp-vertex-billing');
  assert.equal(doc.pagesFetched, 2);
  assert.equal(doc.totalCostUsd, 16.0);

  const rawArrayNorm = normalizeVertexBillingExport([
    { usage_start_time: '2026-12-01T10:00:00Z', cost: 10.0, credits: [{ amount: -2.25 }], project: { id: 'p1' } }
  ]);
  assert.equal(rawArrayNorm.totalCostUsd, 7.75);
});

test('signProviderUsageDocument and verifyProviderUsageSignature detect tampering', () => {
  const base = normalizeAnthropicAdminReport({
    data: [
      {
        date: '2026-12-01',
        actor: { email_address: 'alice@example.com' },
        estimated_cost: { currency: 'USD', amount: 500 }
      }
    ]
  });
  const signed = signProviderUsageDocument(base, 'super-secret-ci-hmac');
  assert.equal(verifyProviderUsageSignature(signed, 'super-secret-ci-hmac'), true);
  assert.equal(verifyProviderUsageSignature(signed, 'wrong-key'), false);
  const tampered = { ...signed, totalCostUsd: 0.01 };
  assert.equal(verifyProviderUsageSignature(tampered, 'super-secret-ci-hmac'), false);
});
