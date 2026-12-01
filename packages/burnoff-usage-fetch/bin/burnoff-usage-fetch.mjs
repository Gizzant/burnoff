#!/usr/bin/env node
/**
 * @file packages/burnoff-usage-fetch/bin/burnoff-usage-fetch.mjs
 * CLI entrypoint for producing `.burnoff-ci/provider-usage.json` in CI.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fetchAnthropicAdminUsage, normalizeOtelUsageExport } from '../src/fetch-usage.mjs';

async function main() {
  const { values } = parseArgs({
    options: {
      source: { type: 'string', default: 'anthropic-admin' },
      input: { type: 'string' },
      'start-date': { type: 'string' },
      'end-date': { type: 'string' },
      out: { type: 'string', default: '.burnoff-ci/provider-usage.json' }
    },
    strict: false
  });

  const src = String(values.source || 'anthropic-admin').trim().toLowerCase();
  let doc;
  if (src === 'otel') {
    if (!values.input) throw new Error('Missing --input <otel.json> for --source otel.');
    const raw = JSON.parse(fs.readFileSync(path.resolve(values.input), 'utf8'));
    doc = normalizeOtelUsageExport(raw);
  } else {
    const startDate = values['start-date'] || new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    doc = await fetchAnthropicAdminUsage({
      startDate,
      endDate: values['end-date']
    });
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
