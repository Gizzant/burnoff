#!/usr/bin/env node
/**
 * @file packages/burnoff-usage-fetch/bin/burnoff-usage-fetch.mjs
 * CLI entrypoint for producing `.burnoff-ci/provider-usage.json` or `$RUNNER_TEMP/burnoff-provider-usage.json` in CI.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  fetchAnthropicAdminUsage,
  normalizeAnthropicAdminReport,
  normalizeOtelUsageExport,
  normalizeOpenAiCostsReport,
  fetchOpenAiCostsUsage,
  normalizeBedrockCostExplorerReport,
  fetchBedrockUsage,
  normalizeVertexBillingExport,
  fetchVertexBigQueryUsage,
  signProviderUsageDocument
} from '../src/fetch-usage.mjs';

async function main() {
  const { values } = parseArgs({
    options: {
      source: { type: 'string', default: 'anthropic-admin' },
      input: { type: 'string' },
      'start-date': { type: 'string' },
      'end-date': { type: 'string' },
      'project-id': { type: 'string' },
      'billing-table': { type: 'string' },
      region: { type: 'string' },
      out: { type: 'string', default: '.burnoff-ci/provider-usage.json' }
    },
    strict: false
  });

  const src = String(values.source || 'anthropic-admin')
    .trim()
    .toLowerCase();
  const startDate =
    typeof values['start-date'] === 'string' && values['start-date']
      ? values['start-date']
      : new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const endDate =
    typeof values['end-date'] === 'string' && values['end-date']
      ? values['end-date']
      : new Date().toISOString().slice(0, 10);
  const readInputJson = () => JSON.parse(fs.readFileSync(path.resolve(String(values.input)), 'utf8'));

  let doc;
  if (src === 'otel') {
    if (!values.input) throw new Error('Missing --input <otel.json> for --source otel.');
    doc = normalizeOtelUsageExport(readInputJson());
  } else if (src === 'openai') {
    doc = values.input
      ? normalizeOpenAiCostsReport(readInputJson(), { startDate, endDate })
      : await fetchOpenAiCostsUsage({
          startDate,
          endDate: typeof values['end-date'] === 'string' ? values['end-date'] : undefined
        });
  } else if (src === 'bedrock') {
    doc = values.input
      ? normalizeBedrockCostExplorerReport(readInputJson(), { startDate, endDate })
      : await fetchBedrockUsage({
          startDate,
          endDate,
          ...(typeof values.region === 'string' && values.region ? { region: values.region } : {})
        });
  } else if (src === 'vertex') {
    doc = values.input
      ? normalizeVertexBillingExport(readInputJson(), { startDate, endDate })
      : await fetchVertexBigQueryUsage({
          startDate,
          endDate,
          ...(typeof values['project-id'] === 'string' ? { projectId: values['project-id'] } : {}),
          ...(typeof values['billing-table'] === 'string' ? { billingTable: values['billing-table'] } : {})
        });
  } else if (src === 'anthropic-admin' || src === 'anthropic') {
    doc = values.input
      ? normalizeAnthropicAdminReport(readInputJson(), { date: startDate })
      : await fetchAnthropicAdminUsage({
          startDate,
          endDate: typeof values['end-date'] === 'string' ? values['end-date'] : undefined
        });
  } else {
    throw new Error(`Unsupported --source "${src}" (expected anthropic-admin, openai, bedrock, vertex, or otel).`);
  }

  const hmacKey = String(process.env.BURNOFF_BILLING_HMAC_KEY || '').trim();
  if (hmacKey) {
    doc = signProviderUsageDocument(doc, hmacKey);
  }

  const outAbs = path.resolve(String(values.out || '.burnoff-ci/provider-usage.json'));
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  fs.writeFileSync(outAbs, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  process.stdout.write(`Wrote ${doc.provider} provider usage ($${doc.totalCostUsd.toFixed(4)}) to ${outAbs}\n`);
}

main().catch((err) => {
  process.stderr.write(`burnoff-usage-fetch error: ${err?.message || String(err)}\n`);
  process.exit(1);
});
