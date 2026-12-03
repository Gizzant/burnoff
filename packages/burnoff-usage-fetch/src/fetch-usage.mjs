/**
 * @file packages/burnoff-usage-fetch/src/fetch-usage.mjs
 * Standalone provider-reported usage fetcher & normalizer (`burnoff-provider-usage/v1`).
 * Supports Claude Code Analytics / Cost Admin API, OpenAI Costs API, AWS Bedrock Cost Explorer,
 * GCP Vertex AI BigQuery billing exports, OpenTelemetry JSON exports, and HMAC-SHA256 signing.
 * Lives outside core `burnoff` so the core CLI preserves its zero-network pledge.
 */

import crypto from 'node:crypto';
import { normalizeOpenAiCostsReport, fetchOpenAiCostsUsage } from './openai.mjs';
import { signAwsSigV4Request, normalizeBedrockCostExplorerReport, fetchBedrockUsage } from './bedrock.mjs';
import { normalizeVertexBillingExport, fetchVertexBigQueryUsage } from './vertex.mjs';

export const PROVIDER_USAGE_FORMAT = 'burnoff-provider-usage/v1';

export {
  normalizeOpenAiCostsReport,
  fetchOpenAiCostsUsage,
  signAwsSigV4Request,
  normalizeBedrockCostExplorerReport,
  fetchBedrockUsage,
  normalizeVertexBillingExport,
  fetchVertexBigQueryUsage
};

function extractUsdCost(obj) {
  if (!obj || typeof obj !== 'object') return 0;
  for (const k of [
    'totalCostUsd',
    'total_cost_usd',
    'costUsd',
    'cost_usd',
    'estimated_cost_usd',
    'amountUsd',
    'amount_usd'
  ]) {
    if (obj[k] !== undefined && obj[k] !== null && Number.isFinite(Number(obj[k]))) {
      return Number(obj[k]);
    }
  }
  if (obj.cost_cents !== undefined && obj.cost_cents !== null && Number.isFinite(Number(obj.cost_cents))) {
    return Number(obj.cost_cents) / 100;
  }
  return 0;
}

function extractAnthropicAmountObjectUsd(costObj) {
  if (!costObj || typeof costObj !== 'object') return null;
  if (costObj.amount === undefined || costObj.amount === null) return null;
  const numeric = Number(costObj.amount);
  if (!Number.isFinite(numeric)) return null;
  if (costObj.unit === 'usd' || costObj.dollars === true) {
    return numeric;
  }
  // Anthropic Admin API returns `{ currency: "USD", amount: ... }` in cents (minor units).
  return numeric / 100;
}

/**
 * Extracts USD spend from an Anthropic Claude Code Analytics or Cost Report row,
 * handling explicit USD fields, `{ currency, amount }` cents objects, `model_breakdown[]`, and `results[]`.
 */
export function extractAnthropicRowUsd(row) {
  if (!row || typeof row !== 'object') return 0;
  const direct = extractUsdCost(row);
  if (direct > 0) return direct;

  if (row.estimated_cost && typeof row.estimated_cost === 'object') {
    const estUsd = extractAnthropicAmountObjectUsd(row.estimated_cost);
    if (estUsd !== null) return estUsd;
  }

  const topAmountUsd = extractAnthropicAmountObjectUsd(row);
  if (topAmountUsd !== null) return topAmountUsd;

  if (Array.isArray(row.model_breakdown) && row.model_breakdown.length > 0) {
    let sum = 0;
    for (const m of row.model_breakdown) {
      if (!m || typeof m !== 'object') continue;
      const mDirect = extractUsdCost(m);
      if (mDirect > 0) {
        sum += mDirect;
      } else {
        const est = extractAnthropicAmountObjectUsd(m.estimated_cost || m);
        if (est !== null) sum += est;
      }
    }
    if (sum > 0) return sum;
  }

  if (Array.isArray(row.results) && row.results.length > 0) {
    let sum = 0;
    for (const item of row.results) {
      sum += extractAnthropicRowUsd(item);
    }
    return sum;
  }

  return 0;
}

function extractAnthropicRowTokens(row) {
  let total = 0;
  const addTokensObj = (t) => {
    if (!t || typeof t !== 'object') return;
    total +=
      (Number(t.input_tokens ?? t.input ?? 0) || 0) +
      (Number(t.output_tokens ?? t.output ?? 0) || 0) +
      (Number(t.cache_read_input_tokens ?? t.cache_read ?? 0) || 0) +
      (Number(t.cache_creation_input_tokens ?? t.cache_creation ?? 0) || 0);
  };
  addTokensObj(row?.tokens);
  if (Array.isArray(row?.model_breakdown)) {
    for (const m of row.model_breakdown) {
      addTokensObj(m?.tokens);
    }
  }
  return total;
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

function hashActorId(rawActor = 'org-user') {
  const str = String(rawActor || 'org-user').trim();
  if (!str) return 'org-user';
  if (str.includes('@')) {
    return `user_${crypto.createHash('sha256').update(str.toLowerCase()).digest('hex').slice(0, 12)}`;
  }
  return str;
}

/**
 * Normalizes a Claude Code Analytics or Cost Admin API response into `burnoff-provider-usage/v1`.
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
  let totalTokens = 0;
  const normalizedRecords = [];

  for (const row of rows) {
    const userId = hashActorId(row?.actor?.email_address || row?.user_id || row?.actor_id || 'org-user');
    const dateKey = String(row?.date || row?.starting_at || options.date || 'unknown').slice(0, 10);
    const rowUsd = extractAnthropicRowUsd(row);
    const rowTok = extractAnthropicRowTokens(row);
    totalCostUsd += rowUsd;
    totalTokens += rowTok;
    const key = `${userId}::${dateKey}`;
    byUserDaily.set(key, (byUserDaily.get(key) || 0) + rowUsd);
    normalizedRecords.push({
      date: dateKey,
      user: userId,
      ...(rowTok > 0 ? { tokens: rowTok } : {}),
      costUsd: Number(rowUsd.toFixed(4))
    });
  }

  const dailyValues = [...byUserDaily.values()];
  const perUserDailyUsd = dailyValues.length > 0 ? Number(Math.max(...dailyValues).toFixed(4)) : 0;
  const teamWeeklyUsd = Number(totalCostUsd.toFixed(4));

  return {
    format: PROVIDER_USAGE_FORMAT,
    source: 'provider-reported',
    provider: 'anthropic-admin-api',
    scope: 'org',
    generatedAt: new Date().toISOString(),
    ...(options.pagesFetched ? { pagesFetched: options.pagesFetched } : {}),
    ...(options.window ? { window: options.window } : {}),
    totalCostUsd: Number(totalCostUsd.toFixed(4)),
    ...(totalTokens > 0 ? { totalTokens } : {}),
    perUserDailyUsd,
    teamWeeklyUsd,
    recordCount: rows.length,
    records: normalizedRecords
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
    const readTok =
      Number(attrs['gen_ai.usage.cache_read.input_tokens'] ?? attrs['gen_ai.usage.cache_read_input_tokens'] ?? 0) || 0;
    const writeTok =
      Number(
        attrs['gen_ai.usage.cache_creation.input_tokens'] ?? attrs['gen_ai.usage.cache_creation_input_tokens'] ?? 0
      ) || 0;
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
    scope: 'pr',
    recordCount: records.length,
    records
  };
}

function canonicalizeValue(value) {
  if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      if (value[k] !== undefined) out[k] = canonicalizeValue(value[k]);
    }
    return out;
  }
  return value;
}

/**
 * Strips `integrity` and recursively sorts keys for deterministic HMAC-SHA256 signing.
 */
export function canonicalizeProviderUsageForSigning(doc = {}) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return {};
  const clone = { ...doc };
  delete clone.integrity;
  return canonicalizeValue(clone);
}

/**
 * Signs a normalized `burnoff-provider-usage/v1` report using HMAC-SHA256.
 */
export function signProviderUsageDocument(doc, hmacKey) {
  const key = String(hmacKey || '');
  if (!key) throw new Error('Missing HMAC key for provider usage signing.');
  const canonical = canonicalizeProviderUsageForSigning(doc);
  const signature = crypto.createHmac('sha256', key).update(JSON.stringify(canonical)).digest('hex');
  return {
    ...doc,
    integrity: {
      algorithm: 'hmac-sha256',
      signature
    }
  };
}

/**
 * Verifies the HMAC-SHA256 signature on a `burnoff-provider-usage/v1` document using `timingSafeEqual`.
 */
export function verifyProviderUsageSignature(doc, hmacKey) {
  const key = String(hmacKey || '');
  const sig = doc?.integrity?.signature;
  if (!key || doc?.integrity?.algorithm !== 'hmac-sha256' || typeof sig !== 'string' || !sig) {
    return false;
  }
  const canonical = canonicalizeProviderUsageForSigning(doc);
  const expected = crypto.createHmac('sha256', key).update(JSON.stringify(canonical)).digest('hex');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expBuf);
}

/**
 * Fetches paginated daily Claude Code usage from the Anthropic Organization Analytics Admin API.
 * @param {{ apiKey?: string, startDate?: string, endDate?: string, baseUrl?: string, endpointPath?: string, maxPages?: number, fetchImpl?: typeof globalThis.fetch }} [opts]
 */
export async function fetchAnthropicAdminUsage({
  apiKey = process.env.ANTHROPIC_ADMIN_API_KEY || '',
  startDate = undefined,
  endDate = undefined,
  baseUrl = 'https://api.anthropic.com',
  endpointPath = '/v1/organizations/usage_report/claude_code',
  maxPages = 50,
  fetchImpl = globalThis.fetch
} = {}) {
  if (!apiKey || !String(apiKey).trim()) {
    throw new Error('Missing ANTHROPIC_ADMIN_API_KEY.');
  }
  if (!startDate) {
    throw new Error('Missing startDate (YYYY-MM-DD).');
  }

  const allRows = [];
  const seenCursors = new Set();
  let pageCursor = null;
  let pagesFetched = 0;

  while (pagesFetched < maxPages) {
    const url = new URL(endpointPath, baseUrl);
    url.searchParams.set('starting_at', startDate);
    if (endDate) url.searchParams.set('ending_at', endDate);
    if (pageCursor) url.searchParams.set('page', pageCursor);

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
    pagesFetched += 1;

    const rows = Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.records)
        ? payload.records
        : Array.isArray(payload)
          ? payload
          : [];
    allRows.push(...rows);

    const nextPage =
      payload?.has_more === true && typeof payload?.next_page === 'string' ? payload.next_page.trim() : '';
    if (!nextPage || seenCursors.has(nextPage)) break;
    seenCursors.add(nextPage);
    pageCursor = nextPage;
  }

  return normalizeAnthropicAdminReport(
    { data: allRows },
    { date: startDate, pagesFetched, window: { startDate, endDate: endDate || null } }
  );
}
