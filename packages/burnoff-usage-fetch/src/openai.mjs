/**
 * @file packages/burnoff-usage-fetch/src/openai.mjs
 * Zero-dependency OpenAI Organization Costs API adapter (`GET /v1/organization/costs`)
 * producing normalized `burnoff-provider-usage/v1` reports.
 */

const PROVIDER_USAGE_FORMAT = 'burnoff-provider-usage/v1';

function toUnixSeconds(dateOrSec, { endOfDay = false } = {}) {
  if (dateOrSec === undefined || dateOrSec === null || dateOrSec === '') return null;
  if (typeof dateOrSec === 'number' && Number.isFinite(dateOrSec)) {
    return Math.floor(dateOrSec);
  }
  const str = String(dateOrSec).trim();
  if (/^\d+$/.test(str)) return parseInt(str, 10);
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(str) ? `${str}T${endOfDay ? '23:59:59' : '00:00:00'}Z` : str;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid OpenAI start/end date: ${dateOrSec}`);
  }
  return Math.floor(ms / 1000);
}

/**
 * Normalizes an OpenAI Organization Costs API response (`/v1/organization/costs`)
 * where each bucket contains `start_time`, `end_time`, and `results[].amount.value` (USD dollars).
 * @param {any} apiPayload
 * @param {{ startDate?: string, endDate?: string, pagesFetched?: number }} [options]
 */
export function normalizeOpenAiCostsReport(apiPayload = {}, options = {}) {
  const buckets = Array.isArray(apiPayload?.data)
    ? apiPayload.data
    : Array.isArray(apiPayload?.records)
      ? apiPayload.records
      : Array.isArray(apiPayload)
        ? apiPayload
        : [];

  const byUserDaily = new Map();
  let totalCostUsd = 0;
  const records = [];

  for (const bucket of buckets) {
    if (!bucket || typeof bucket !== 'object') continue;
    const startSec = Number(bucket.start_time || 0);
    const dateKey =
      Number.isFinite(startSec) && startSec > 0
        ? new Date(startSec * 1000).toISOString().slice(0, 10)
        : String(bucket.date || options.startDate || 'unknown').slice(0, 10);

    const results = Array.isArray(bucket.results) ? bucket.results : [bucket];
    for (const item of results) {
      if (!item || typeof item !== 'object') continue;
      let costUsd = 0;
      if (item.amount && typeof item.amount === 'object') {
        const v = Number(item.amount.value ?? item.amount.amount ?? 0);
        if (Number.isFinite(v)) costUsd = v;
      } else if (Number.isFinite(Number(item.amount_usd ?? item.cost_usd ?? item.totalCostUsd))) {
        costUsd = Number(item.amount_usd ?? item.cost_usd ?? item.totalCostUsd);
      }
      const actor = String(item.project_id || item.line_item || item.organization_id || 'org');
      totalCostUsd += costUsd;
      const dailyKey = `${actor}::${dateKey}`;
      byUserDaily.set(dailyKey, (byUserDaily.get(dailyKey) || 0) + costUsd);
      records.push({
        date: dateKey,
        user: actor,
        ...(item.line_item ? { lineItem: String(item.line_item) } : {}),
        ...(item.project_id ? { projectId: String(item.project_id) } : {}),
        costUsd: Number(costUsd.toFixed(4))
      });
    }
  }

  const dailyValues = [...byUserDaily.values()];
  const perUserDailyUsd = dailyValues.length > 0 ? Number(Math.max(...dailyValues).toFixed(4)) : 0;
  const teamWeeklyUsd = Number(totalCostUsd.toFixed(4));

  return {
    format: PROVIDER_USAGE_FORMAT,
    source: 'provider-reported',
    provider: 'openai-costs-api',
    scope: 'org',
    generatedAt: new Date().toISOString(),
    ...(options.pagesFetched ? { pagesFetched: options.pagesFetched } : {}),
    totalCostUsd: Number(totalCostUsd.toFixed(4)),
    perUserDailyUsd,
    teamWeeklyUsd,
    recordCount: records.length,
    records
  };
}

/**
 * Fetches paginated daily OpenAI Organization Costs from `GET /v1/organization/costs`.
 * @param {{ apiKey?: string, startDate?: string | number, endDate?: string | number, baseUrl?: string, projectIds?: string[], organizationId?: string, maxPages?: number, fetchImpl?: typeof globalThis.fetch }} [opts]
 */
export async function fetchOpenAiCostsUsage({
  apiKey = process.env.OPENAI_ADMIN_KEY || '',
  startDate = undefined,
  endDate = undefined,
  baseUrl = 'https://api.openai.com',
  projectIds = [],
  organizationId = '',
  maxPages = 50,
  fetchImpl = globalThis.fetch
} = {}) {
  if (!apiKey || !String(apiKey).trim()) {
    throw new Error('Missing OPENAI_ADMIN_KEY.');
  }
  if (!startDate) {
    throw new Error('Missing startDate (YYYY-MM-DD or unix seconds).');
  }

  const startSec = toUnixSeconds(startDate, { endOfDay: false });
  const endSec = endDate ? toUnixSeconds(endDate, { endOfDay: true }) : null;
  const headers = {
    authorization: `Bearer ${String(apiKey).trim()}`,
    accept: 'application/json'
  };
  if (organizationId && String(organizationId).trim()) {
    headers['OpenAI-Organization'] = String(organizationId).trim();
  }

  const allBuckets = [];
  const seenCursors = new Set();
  let pageCursor = null;
  let pagesFetched = 0;

  while (pagesFetched < maxPages) {
    const url = new URL('/v1/organization/costs', baseUrl);
    url.searchParams.set('start_time', String(startSec));
    if (endSec !== null) url.searchParams.set('end_time', String(endSec));
    url.searchParams.set('bucket_width', '1d');
    if (Array.isArray(projectIds)) {
      for (const pid of projectIds) {
        if (pid) url.searchParams.append('project_ids', String(pid));
      }
    }
    if (pageCursor) url.searchParams.set('page', pageCursor);

    const res = await fetchImpl(url.toString(), { method: 'GET', headers });
    if (!res.ok) {
      throw new Error(`OpenAI Costs API failed (${res.status} ${res.statusText || ''})`.trim());
    }
    const payload = await res.json();
    pagesFetched += 1;
    if (Array.isArray(payload?.data)) {
      allBuckets.push(...payload.data);
    } else if (Array.isArray(payload?.records)) {
      allBuckets.push(...payload.records);
    }

    const nextPage =
      payload?.has_more === true && typeof payload?.next_page === 'string' ? payload.next_page.trim() : '';
    if (!nextPage || seenCursors.has(nextPage)) break;
    seenCursors.add(nextPage);
    pageCursor = nextPage;
  }

  return normalizeOpenAiCostsReport(
    { data: allBuckets },
    {
      startDate: startDate !== undefined ? String(startDate) : undefined,
      endDate: endDate !== undefined ? String(endDate) : undefined,
      pagesFetched
    }
  );
}
