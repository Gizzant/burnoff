/**
 * @file packages/burnoff-usage-fetch/src/vertex.mjs
 * Zero-dependency Google Cloud Vertex AI BigQuery Billing export adapter
 * producing normalized `burnoff-provider-usage/v1` reports.
 */

const PROVIDER_USAGE_FORMAT = 'burnoff-provider-usage/v1';
const SAFE_BQ_TABLE_RE = /^[A-Za-z0-9_.-]+$/;

function parseBigQueryRows(payload) {
  const fields = Array.isArray(payload?.schema?.fields) ? payload.schema.fields : [];
  const rawRows = Array.isArray(payload?.rows) ? payload.rows : [];
  if (fields.length === 0) return [];
  return rawRows.map((row) => {
    const out = {};
    const cells = Array.isArray(row?.f) ? row.f : [];
    for (let i = 0; i < fields.length; i += 1) {
      const name = fields[i]?.name;
      if (!name) continue;
      out[name] = cells[i]?.v ?? null;
    }
    return out;
  });
}

function sumCreditsAmount(credits) {
  if (!Array.isArray(credits)) {
    const n = Number(credits);
    return Number.isFinite(n) ? n : 0;
  }
  let sum = 0;
  for (const c of credits) {
    const amt = Number(typeof c === 'object' && c !== null ? (c.amount ?? c.v?.f?.[0]?.v ?? 0) : c);
    if (Number.isFinite(amt)) sum += amt;
  }
  return sum;
}

function resolveRowCredits(row) {
  const ct = row?.credits_total;
  if (ct !== undefined && ct !== null && ct !== '' && Number.isFinite(Number(ct))) {
    return Number(ct);
  }
  return sumCreditsAmount(row?.credits);
}

/**
 * Normalizes Google Cloud Vertex AI billing export rows (BigQuery REST response or plain JSON array)
 * into `burnoff-provider-usage/v1`.
 */
export function normalizeVertexBillingExport(payload = {}, options = {}) {
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.schema?.fields) && Array.isArray(payload?.rows)
      ? parseBigQueryRows(payload)
      : Array.isArray(payload?.records)
        ? payload.records
        : Array.isArray(payload?.rows)
          ? payload.rows
          : Array.isArray(payload?.data)
            ? payload.data
            : [];

  const byDaily = new Map();
  let totalCostUsd = 0;
  const records = [];

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const netField = row.net_cost ?? row.netCost;
    let costUsd;
    if (netField !== undefined && netField !== null && Number.isFinite(Number(netField))) {
      costUsd = Number(netField);
    } else {
      const gross = Number(row.cost ?? row.totalCostUsd ?? row.costUsd ?? 0) || 0;
      const credits = resolveRowCredits(row);
      costUsd = gross + credits;
    }

    const rawDate = row.usage_date || row.usage_start_time || row.date || options.startDate || 'unknown';
    const dateKey = String(rawDate).slice(0, 10);
    const label = String(
      row.project_id || row.project?.id || row.sku_description || row.sku?.description || 'vertex-ai'
    );
    totalCostUsd += costUsd;
    const dailyKey = `${label}::${dateKey}`;
    byDaily.set(dailyKey, (byDaily.get(dailyKey) || 0) + costUsd);
    records.push({
      date: dateKey,
      user: label,
      costUsd: Number(costUsd.toFixed(4))
    });
  }

  const dailyValues = [...byDaily.values()];
  const perUserDailyUsd = dailyValues.length > 0 ? Number(Math.max(...dailyValues).toFixed(4)) : 0;
  const teamWeeklyUsd = Number(totalCostUsd.toFixed(4));

  return {
    format: PROVIDER_USAGE_FORMAT,
    source: 'provider-reported',
    provider: 'gcp-vertex-billing',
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

function buildBigQueryResultsUrl(projectId, jobId, baseUrl, { location = '', pageToken = '', timeoutMs = null } = {}) {
  const u = new URL(
    `/bigquery/v2/projects/${encodeURIComponent(String(projectId).trim())}/queries/${encodeURIComponent(jobId)}`,
    baseUrl
  );
  if (location) u.searchParams.set('location', location);
  if (pageToken) u.searchParams.set('pageToken', pageToken);
  if (timeoutMs !== null) u.searchParams.set('timeoutMs', String(timeoutMs));
  return u;
}

async function pollIncompleteBigQueryJob({
  payload,
  projectId,
  jobId,
  location,
  baseUrl,
  headers,
  fetchImpl,
  maxPollAttempts = 10
}) {
  let current = payload;
  let extraPages = 0;
  let attempts = 0;
  while (current?.jobComplete === false && jobId && attempts < maxPollAttempts) {
    attempts += 1;
    const pollUrl = buildBigQueryResultsUrl(projectId, jobId, baseUrl, { location, timeoutMs: 10000 });
    const pollRes = await fetchImpl(pollUrl.toString(), { method: 'GET', headers });
    if (!pollRes.ok) {
      throw new Error(`BigQuery job poll failed (${pollRes.status} ${pollRes.statusText || ''})`.trim());
    }
    current = await pollRes.json();
    extraPages += 1;
  }
  if (current?.jobComplete === false) {
    throw new Error('BigQuery billing query did not complete within polling limit.');
  }
  return { payload: current, extraPages };
}

/**
 * Queries a Google Cloud BigQuery billing export table for Vertex AI spend using
 * parameterized `@startDate` / `@endDate` bindings and strict table-identifier validation.
 * @param {{ projectId?: string, billingTable?: string, accessToken?: string, startDate?: string, endDate?: string, baseUrl?: string, maxPages?: number, fetchImpl?: typeof globalThis.fetch }} [opts]
 */
export async function fetchVertexBigQueryUsage({
  projectId = process.env.GCP_PROJECT_ID || '',
  billingTable = process.env.VERTEX_BILLING_TABLE || '',
  accessToken = process.env.GCP_ACCESS_TOKEN || process.env.GOOGLE_OAUTH_ACCESS_TOKEN || '',
  startDate = undefined,
  endDate = undefined,
  baseUrl = 'https://bigquery.googleapis.com',
  maxPages = 25,
  fetchImpl = globalThis.fetch
} = {}) {
  if (!projectId || !String(projectId).trim()) {
    throw new Error('Missing GCP projectId (GCP_PROJECT_ID).');
  }
  if (!billingTable || !SAFE_BQ_TABLE_RE.test(String(billingTable).trim())) {
    throw new Error('Invalid or missing billingTable identifier (expected alphanumeric, dot, underscore, or hyphen).');
  }
  if (!accessToken || !String(accessToken).trim()) {
    throw new Error('Missing GCP_ACCESS_TOKEN / GOOGLE_OAUTH_ACCESS_TOKEN.');
  }
  if (!startDate || !endDate) {
    throw new Error('Missing startDate and endDate (YYYY-MM-DD).');
  }

  const safeTable = String(billingTable).trim();
  const sql = [
    'SELECT',
    '  FORMAT_TIMESTAMP("%Y-%m-%d", usage_start_time, "UTC") AS usage_date,',
    '  project.id AS project_id,',
    '  sku.description AS sku_description,',
    '  SUM(cost) + SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) AS c), 0)) AS net_cost',
    `FROM \`${safeTable}\``,
    'WHERE service.description = "Vertex AI"',
    '  AND DATE(usage_start_time) >= @startDate',
    '  AND DATE(usage_start_time) <= @endDate',
    'GROUP BY usage_date, project_id, sku_description'
  ].join('\n');

  const headers = {
    authorization: `Bearer ${String(accessToken).trim()}`,
    'content-type': 'application/json',
    accept: 'application/json'
  };

  const queryUrl = new URL(`/bigquery/v2/projects/${encodeURIComponent(String(projectId).trim())}/queries`, baseUrl);
  const initRes = await fetchImpl(queryUrl.toString(), {
    method: 'POST',
    headers,
    body: JSON.stringify({
      query: sql,
      useLegacySql: false,
      parameterMode: 'NAMED',
      queryParameters: [
        {
          name: 'startDate',
          parameterType: { type: 'DATE' },
          parameterValue: { value: String(startDate).slice(0, 10) }
        },
        { name: 'endDate', parameterType: { type: 'DATE' }, parameterValue: { value: String(endDate).slice(0, 10) } }
      ]
    })
  });
  if (!initRes.ok) {
    throw new Error(`BigQuery billing query failed (${initRes.status} ${initRes.statusText || ''})`.trim());
  }

  let payload = await initRes.json();
  let pagesFetched = 1;
  const jobId = payload?.jobReference?.jobId;
  const location = payload?.jobReference?.location || '';
  if (payload?.jobComplete === false) {
    const polled = await pollIncompleteBigQueryJob({
      payload,
      projectId,
      jobId,
      location,
      baseUrl,
      headers,
      fetchImpl
    });
    payload = polled.payload;
    pagesFetched += polled.extraPages;
  }
  const schema = payload?.schema || { fields: [] };
  const allRows = Array.isArray(payload?.rows) ? [...payload.rows] : [];
  const seenTokens = new Set();

  while (
    pagesFetched < maxPages &&
    jobId &&
    typeof payload?.pageToken === 'string' &&
    payload.pageToken.trim() &&
    !seenTokens.has(payload.pageToken.trim())
  ) {
    const token = payload.pageToken.trim();
    seenTokens.add(token);
    const pageUrl = buildBigQueryResultsUrl(projectId, jobId, baseUrl, { location, pageToken: token });
    const pageRes = await fetchImpl(pageUrl.toString(), { method: 'GET', headers });
    if (!pageRes.ok) {
      throw new Error(`BigQuery pagination failed (${pageRes.status} ${pageRes.statusText || ''})`.trim());
    }
    payload = await pageRes.json();
    pagesFetched += 1;
    if (Array.isArray(payload?.rows)) {
      allRows.push(...payload.rows);
    }
  }

  return normalizeVertexBillingExport({ schema, rows: allRows }, { startDate, endDate, pagesFetched });
}
