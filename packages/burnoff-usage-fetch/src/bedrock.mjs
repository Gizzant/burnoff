/**
 * @file packages/burnoff-usage-fetch/src/bedrock.mjs
 * Zero-dependency AWS Cost Explorer adapter for Amazon Bedrock spend (`GetCostAndUsage`),
 * implementing pure `node:crypto` AWS Signature Version 4 signing.
 */

import crypto from 'node:crypto';

const PROVIDER_USAGE_FORMAT = 'burnoff-provider-usage/v1';

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data, 'utf8').digest('hex');
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function formatAmzDate(date = new Date()) {
  const iso = (date instanceof Date ? date : new Date(date)).toISOString();
  return iso.replace(/[:-]|\.\d{3}/g, '');
}

function encodeRfc3986(str) {
  return encodeURIComponent(String(str)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Signs an AWS HTTP request using AWS Signature Version 4 (zero dependencies).
 */
export function signAwsSigV4Request({
  method = 'POST',
  url,
  region = 'us-east-1',
  service = 'ce',
  body = '',
  accessKeyId,
  secretAccessKey,
  sessionToken = '',
  amzDate = formatAmzDate(),
  extraHeaders = {}
}) {
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('Missing AWS accessKeyId or secretAccessKey for SigV4 signing.');
  }
  const parsedUrl = new URL(url);
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(body);

  const headerMap = {
    host: parsedUrl.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate
  };
  if (sessionToken) {
    headerMap['x-amz-security-token'] = String(sessionToken);
  }
  for (const [k, v] of Object.entries(extraHeaders || {})) {
    if (v !== undefined && v !== null) {
      headerMap[k.toLowerCase()] = String(v).trim();
    }
  }

  const sortedHeaderKeys = Object.keys(headerMap).sort();
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${headerMap[k].replace(/\s+/g, ' ')}\n`).join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const queryParams = [...parsedUrl.searchParams.entries()]
    .sort(([aKey, aVal], [bKey, bVal]) => (aKey === bKey ? aVal.localeCompare(bVal) : aKey.localeCompare(bKey)))
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');

  const canonicalUri =
    (parsedUrl.pathname || '/')
      .split('/')
      .map((seg) => encodeRfc3986(decodeURIComponent(seg)))
      .join('/') || '/';
  const canonicalRequest = [
    String(method || 'POST').toUpperCase(),
    canonicalUri,
    queryParams,
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return {
    ...headerMap,
    authorization
  };
}

/**
 * Normalizes an AWS Cost Explorer `GetCostAndUsage` response into `burnoff-provider-usage/v1`.
 */
export function normalizeBedrockCostExplorerReport(apiPayload = {}, options = {}) {
  const resultsByTime = Array.isArray(apiPayload?.ResultsByTime) ? apiPayload.ResultsByTime : [];
  const byDaily = new Map();
  let totalCostUsd = 0;
  const records = [];

  for (const period of resultsByTime) {
    if (!period || typeof period !== 'object') continue;
    const dateKey = String(period.TimePeriod?.Start || options.startDate || 'unknown').slice(0, 10);
    const groups = Array.isArray(period.Groups) && period.Groups.length > 0 ? period.Groups : null;

    if (groups) {
      for (const grp of groups) {
        const amt = Number(grp?.Metrics?.UnblendedCost?.Amount ?? grp?.Metrics?.BlendedCost?.Amount ?? 0);
        const costUsd = Number.isFinite(amt) ? amt : 0;
        const label = Array.isArray(grp?.Keys) && grp.Keys.length > 0 ? grp.Keys.join('/') : 'bedrock';
        totalCostUsd += costUsd;
        byDaily.set(dateKey, (byDaily.get(dateKey) || 0) + costUsd);
        records.push({
          date: dateKey,
          user: label,
          costUsd: Number(costUsd.toFixed(4))
        });
      }
    } else if (period.Total?.UnblendedCost || period.Total?.BlendedCost) {
      const amt = Number(period.Total?.UnblendedCost?.Amount ?? period.Total?.BlendedCost?.Amount ?? 0);
      const costUsd = Number.isFinite(amt) ? amt : 0;
      totalCostUsd += costUsd;
      byDaily.set(dateKey, (byDaily.get(dateKey) || 0) + costUsd);
      records.push({
        date: dateKey,
        user: 'Amazon Bedrock',
        costUsd: Number(costUsd.toFixed(4))
      });
    }
  }

  const dailyValues = [...byDaily.values()];
  const perUserDailyUsd = dailyValues.length > 0 ? Number(Math.max(...dailyValues).toFixed(4)) : 0;
  const teamWeeklyUsd = Number(totalCostUsd.toFixed(4));

  return {
    format: PROVIDER_USAGE_FORMAT,
    source: 'provider-reported',
    provider: 'aws-bedrock-ce',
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
 * Fetches Amazon Bedrock daily spend from AWS Cost Explorer (`GetCostAndUsage`).
 * @param {{ accessKeyId?: string, secretAccessKey?: string, sessionToken?: string, region?: string, startDate?: string, endDate?: string, serviceName?: string, endpoint?: string, maxPages?: number, fetchImpl?: typeof globalThis.fetch }} [opts]
 */
export async function fetchBedrockUsage({
  accessKeyId = process.env.AWS_ACCESS_KEY_ID || '',
  secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY || '',
  sessionToken = process.env.AWS_SESSION_TOKEN || '',
  region = 'us-east-1',
  startDate = undefined,
  endDate = undefined,
  serviceName = 'Amazon Bedrock',
  endpoint = 'https://ce.us-east-1.amazonaws.com/',
  maxPages = 25,
  fetchImpl = globalThis.fetch
} = {}) {
  const resolvedEndpoint = String(endpoint || 'https://ce.us-east-1.amazonaws.com/');
  const signingRegion = resolvedEndpoint === 'https://ce.us-east-1.amazonaws.com/' ? 'us-east-1' : region;
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('Missing AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY.');
  }
  if (!startDate || !endDate) {
    throw new Error('Missing startDate and endDate (YYYY-MM-DD; AWS Cost Explorer End is exclusive).');
  }

  const allResults = [];
  const seenTokens = new Set();
  let nextPageToken = null;
  let pagesFetched = 0;

  while (pagesFetched < maxPages) {
    const reqBodyObj = {
      TimePeriod: { Start: String(startDate).slice(0, 10), End: String(endDate).slice(0, 10) },
      Granularity: 'DAILY',
      Metrics: ['UnblendedCost'],
      Filter: { Dimensions: { Key: 'SERVICE', Values: [serviceName] } },
      GroupBy: [{ Type: 'DIMENSION', Key: 'USAGE_TYPE' }],
      ...(nextPageToken ? { NextPageToken: nextPageToken } : {})
    };
    const body = JSON.stringify(reqBodyObj);
    const signedHeaders = signAwsSigV4Request({
      method: 'POST',
      url: resolvedEndpoint,
      region: signingRegion,
      service: 'ce',
      body,
      accessKeyId,
      secretAccessKey,
      sessionToken,
      extraHeaders: {
        'content-type': 'application/x-amz-json-1.1',
        'x-amz-target': 'AWSInsightsIndexService.GetCostAndUsage'
      }
    });

    const res = await fetchImpl(resolvedEndpoint, {
      method: 'POST',
      headers: signedHeaders,
      body
    });
    if (!res.ok) {
      throw new Error(`AWS Cost Explorer API failed (${res.status} ${res.statusText || ''})`.trim());
    }
    const payload = await res.json();
    pagesFetched += 1;
    if (Array.isArray(payload?.ResultsByTime)) {
      allResults.push(...payload.ResultsByTime);
    }

    const token =
      typeof payload?.NextPageToken === 'string' && payload.NextPageToken.trim() ? payload.NextPageToken.trim() : '';
    if (!token || seenTokens.has(token)) break;
    seenTokens.add(token);
    nextPageToken = token;
  }

  return normalizeBedrockCostExplorerReport({ ResultsByTime: allResults }, { startDate, endDate, pagesFetched });
}
