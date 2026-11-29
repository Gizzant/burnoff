/**
 * @file scripts/sync-litellm-pricing.mjs
 * Build/CI-time helper to refresh `src/config/catalog.json` rate cards from a pinned
 * LiteLLM `model_prices_and_context_window.json` snapshot. Never executed at runtime.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CATALOG_PATH = path.join(REPO_ROOT, 'src', 'config', 'catalog.json');
const DEFAULT_LITELLM_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

function toPer1M(perTokenVal) {
  const n = Number(perTokenVal);
  if (!Number.isFinite(n) || n < 0) return null;
  return Number((n * 1_000_000).toFixed(4));
}

export function mergeLiteLlmPricingIntoCatalog(catalog, litellmData, checkedDate = new Date().toISOString().slice(0, 10)) {
  if (!catalog || typeof catalog !== 'object' || !catalog.models) {
    throw new Error('Invalid catalog.json structure');
  }
  const updatedModels = [];
  for (const [modelId, spec] of Object.entries(catalog.models)) {
    const ext = litellmData?.[modelId];
    if (!ext || typeof ext !== 'object') continue;
    const inputPer1M = toPer1M(ext.input_cost_per_token);
    const outputPer1M = toPer1M(ext.output_cost_per_token);
    if (inputPer1M === null || outputPer1M === null || !spec.ratesPer1M) continue;
    const readPer1M = toPer1M(ext.cache_read_input_token_cost);
    const write5mPer1M = toPer1M(ext.cache_creation_input_token_cost);
    let changed = false;
    if (spec.ratesPer1M.input !== inputPer1M) { spec.ratesPer1M.input = inputPer1M; changed = true; }
    if (spec.ratesPer1M.output !== outputPer1M) { spec.ratesPer1M.output = outputPer1M; changed = true; }
    if (readPer1M !== null && spec.ratesPer1M.read !== readPer1M) { spec.ratesPer1M.read = readPer1M; changed = true; }
    if (write5mPer1M !== null && spec.ratesPer1M.write5m !== write5mPer1M) { spec.ratesPer1M.write5m = write5mPer1M; changed = true; }
    if (changed) {
      spec.dateRead = checkedDate;
      updatedModels.push(modelId);
    }
  }
  return { catalog, updatedModels };
}

async function main() {
  const url = process.env.LITELLM_PRICING_URL || DEFAULT_LITELLM_URL;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch LiteLLM pricing (${res.status} ${res.statusText})`);
  }
  const litellmData = await res.json();
  const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
  const { updatedModels } = mergeLiteLlmPricingIntoCatalog(catalog, litellmData);
  if (updatedModels.length > 0) {
    fs.writeFileSync(CATALOG_PATH, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify({ updatedCount: updatedModels.length, updatedModels }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err?.message || String(err));
    process.exit(1);
  });
}
