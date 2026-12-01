/**
 * @file packages/burnoff-usage-fetch/src/fetch-usage.mjs
 * Standalone provider-reported usage fetcher & normalizer (`burnoff-provider-usage/v1`).
 * Supports Claude Code Analytics Admin API and team OpenTelemetry JSON exports.
 * Lives outside core `burnoff` so the core CLI preserves its zero-network pledge.
 */

export const PROVIDER_USAGE_FORMAT = 'burnoff-provider-usage/v1';

function extractUsdCost(obj) {
  if (!obj || typeof obj !== 'object') return 0;
  for (const k of ['totalCostUsd', 'total_cost_usd', 'costUsd', 'cost_usd', 'estimated_cost_usd', 'amountUsd', 'amount_usd']) {
    if (obj[k] !== undefined && obj[k] !== null && Number.isFinite(Number(obj[k]))) {
      return Number(obj[k]);
    }
  }
  if (Number.isFinite(Number(obj.cost_cents))) {
    return Number(obj.cost_cents) / 100;
  }
  return 0;
}

function collectOtelSpans(obj, out = []) {
  if (!obj || typeof obj !== 'object') return out;
  if (Array.isArray(obj)) {
    for (const item of obj) collectOtelSpans(item, out);
    return out;
  }
  if (Array.isArray(obj.resourceSpans)) {
    for (const rs of obj.resourceSpans) collectOtelSpans(rs, out);
    return out;
  }
  if (Array.isArray(obj.scopeSpans)) {
    for (const ss of obj.scopeSpans) collectOtelSpans(ss, out);
    return out;
  }
  if (Array.isArray(obj.spans)) {
    for (const sp of obj.spans) out.push(sp);
    return out;
  }
  if (obj.attributes || obj.name) out.push(obj);
  return out;
}

function readOtelAttrMap(rawSpan) {
  const map = {};
  if (Array.isArray(rawSpan?.attributes)) {
    for (const a of rawSpan.attributes) {
      if (!a || !a.key) continue;
      const v = a.value || {};
      map[a.key] = v.doubleValue ?? v.intValue ?? v.stringValue ?? v.boolValue ?? a.value;
    }
  } else if (rawSpan?.attributes && typeof rawSpan.attributes === 'object') {
    Object.assign(map, rawSpan.attributes);
  }
  return map;
}

/**
 * Normalizes a Claude Code Analytics Admin API response into `burnoff-provider-usage/v1`.
 */
export function normalizeAnthropicAdminReport(apiPayload = {}, options = {}) {
  const rows = Array.isArray(apiPayload?.data)
    ? apiPayload.data
    : Array.isArray(apiPayload?.records)
      ? apiPayload.records
      : Array.isArray(apiPayload)
        ? apiPayload
        : [];
  const byUserDaily = new Map();
  let totalCostUsd = 0;

  for (const row of rows) {
    const userId = String(row?.actor?.email_address || row?.user_id || row?.actor_id || 'org-user');
    const dateKey = String(row?.date || row?.starting_at || options.date || 'unknown').slice(0, 10);
    let rowUsd = extractUsdCost(row);
    if (rowUsd === 0 && Array.isArray(row?.model_breakdown)) {
      for (const m of row.model_breakdown) {
        rowUsd += extractUsdCost(m?.estimated_cost || m);
      }
    }
    if (rowUsd === 0 && row?.estimated_cost && typeof row.estimated_cost === 'object') {
      rowUsd = Number(row.estimated_cost.amount || 0) / (row.estimated_cost.currency === 'USD' ? 1 : 100);
    }
    totalCostUsd += rowUsd;
    const key = `${userId}::${dateKey}`;
    byUserDaily.set(key, (byUserDaily.get(key) || 0) + rowUsd);
  }

  const dailyValues = [...byUserDaily.values()];
  const perUserDailyUsd = dailyValues.length > 0 ? Number(Math.max(...dailyValues).toFixed(4)) : 0;
  const teamWeeklyUsd = Number(totalCostUsd.toFixed(4));

  return {
    format: PROVIDER_USAGE_FORMAT,
    source: 'provider-reported',
    provider: 'anthropic-admin-api',
    generatedAt: new Date().toISOString(),
    totalCostUsd: Number(totalCostUsd.toFixed(4)),
    perUserDailyUsd,
    teamWeeklyUsd,
    recordCount: rows.length,
    records: rows.map((r) => ({
      date: String(r?.date || r?.starting_at || '').slice(0, 10),
      user: String(r?.actor?.email_address || r?.user_id || 'org-user'),
      costUsd: Number(extractUsdCost(r).toFixed(4))
    }))
  };
}

/**
 * Normalizes an OTLP / OpenTelemetry JSON export into `burnoff-provider-usage/v1`.
 */
export function normalizeOtelUsageExport(otelPayload = {}) {
  const spans = collectOtelSpans(otelPayload, []);
  let totalCostUsd = 0;
  let totalTokens = 0;
  const records = [];

  for (const sp of spans) {
    const attrs = readOtelAttrMap(sp);
    const cost = Number(attrs['gen_ai.usage.cost'] ?? attrs['gen_ai.usage.cost_usd'] ?? attrs['cost_usd'] ?? 0) || 0;
    const inTok = Number(attrs['gen_ai.usage.input_tokens'] ?? 0) || 0;
    const outTok = Number(attrs['gen_ai.usage.output_tokens'] ?? 0) || 0;
    const readTok = Number(attrs['gen_ai.usage.cache_read.input_tokens'] ?? attrs['gen_ai.usage.cache_read_input_tokens'] ?? 0) || 0;
    const writeTok = Number(attrs['gen_ai.usage.cache_creation.input_tokens'] ?? attrs['gen_ai.usage.cache_creation_input_tokens'] ?? 0) || 0;
    totalCostUsd += cost;
    totalTokens += inTok + outTok + readTok + writeTok;
    records.push({
      model: String(attrs['gen_ai.response.model'] || attrs['gen_ai.request.model'] || 'unknown'),
      tokens: inTok + outTok + readTok + writeTok,
      costUsd: Number(cost.toFixed(4))
    });
  }

  return {
    format: PROVIDER_USAGE_FORMAT,
    source: 'provider-reported',
    provider: 'otel',
    generatedAt: new Date().toISOString(),
    totalCostUsd: Number(totalCostUsd.toFixed(4)),
    totalTokens,
    perUserDailyUsd: null,
    teamWeeklyUsd: Number(totalCostUsd.toFixed(4)),
    recordCount: records.length,
    records
  };
}

/**
 * Fetches daily Claude Code usage from the Anthropic Organization Analytics Admin API.
 */
export async function fetchAnthropicAdminUsage({
  apiKey = process.env.ANTHROPIC_ADMIN_API_KEY || '',
  startDate,
  endDate,
  baseUrl = 'https://api.anthropic.com',
  fetchImpl = globalThis.fetch
} = {}) {
  if (!apiKey || !String(apiKey).trim()) {
    throw new Error('Missing ANTHROPIC_ADMIN_API_KEY.');
  }
  if (!startDate) {
    throw new Error('Missing startDate (YYYY-MM-DD).');
  }
  const url = new URL('/v1/organizations/usage_report/claude_code', baseUrl);
  url.searchParams.set('starting_at', startDate);
  if (endDate) url.searchParams.set('ending_at', endDate);

  const res = await fetchImpl(url.toString(), {
    method: 'GET',
    headers: {
      'x-api-key': String(apiKey).trim(),
      'anthropic-version': '2023-06-01',
      accept: 'application/json'
    }
  });
  if (!res.ok) {
    throw new Error(`Anthropic Admin API failed (${res.status} ${res.statusText || ''})`.trim());
  }
  const payload = await res.json();
  return normalizeAnthropicAdminReport(payload, { date: startDate });
}
