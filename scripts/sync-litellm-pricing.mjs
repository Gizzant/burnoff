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
export const LITELLM_SOURCE_NAME = 'LiteLLM model_prices_and_context_window.json';
export const LITELLM_SOURCE_URL = DEFAULT_LITELLM_URL;

function toPer1M(perTokenVal) {
  const n = Number(perTokenVal);
  if (!Number.isFinite(n) || n < 0) return null;
  return Number((n * 1_000_000).toFixed(4));
}

export function findLiteLlmEntry(litellmData, modelId, spec = {}) {
  if (!litellmData || typeof litellmData !== 'object') return null;
  const candidates = [];
  const pushUnique = (key) => {
    if (typeof key === 'string' && key.trim() && !candidates.includes(key.trim())) {
      candidates.push(key.trim());
    }
  };

  pushUnique(modelId);
  if (spec?.rateCardId) pushUnique(spec.rateCardId);
  const dotted = String(modelId || '').replace(/^([a-z-]+-\d+)-(\d+)(-.+)?$/, '$1.$2$3');
  pushUnique(dotted);
  if (Array.isArray(spec?.aliases)) {
    for (const alias of spec.aliases) pushUnique(alias);
  }

  const baseList = [...candidates];
  for (const base of baseList) {
    if (base.includes('/')) continue;
    for (const prefix of ['anthropic', 'gemini', 'vertex_ai', 'openai']) {
      pushUnique(`${prefix}/${base}`);
    }
  }

  for (const candidate of candidates) {
    if (litellmData[candidate] && typeof litellmData[candidate] === 'object') {
      return litellmData[candidate];
    }
  }
  return null;
}

function applyLiteLlmRatesToBucket(ratesObj, inputPer1M, outputPer1M, readPer1M, write5mPer1M) {
  let changed = false;
  if (!ratesObj || typeof ratesObj !== 'object') return false;
  if (ratesObj.input !== inputPer1M) {
    ratesObj.input = inputPer1M;
    changed = true;
  }
  if (ratesObj.output !== outputPer1M) {
    ratesObj.output = outputPer1M;
    changed = true;
  }
  if (readPer1M !== null && ratesObj.read !== readPer1M) {
    ratesObj.read = readPer1M;
    changed = true;
  }
  if (write5mPer1M !== null && ratesObj.write5m !== write5mPer1M) {
    ratesObj.write5m = write5mPer1M;
    changed = true;
  }
  return changed;
}

export function mergeLiteLlmPricingIntoCatalog(
  catalog,
  litellmData,
  checkedDate = new Date().toISOString().slice(0, 10),
  options = {}
) {
  if (!catalog || typeof catalog !== 'object' || !catalog.models) {
    throw new Error('Invalid catalog.json structure');
  }
  const updatedModels = [];
  for (const [modelId, spec] of Object.entries(catalog.models)) {
    const ext = findLiteLlmEntry(litellmData, modelId, spec);
    if (!ext || typeof ext !== 'object') continue;
    const inputPer1M = toPer1M(ext.input_cost_per_token);
    const outputPer1M = toPer1M(ext.output_cost_per_token);
    if (inputPer1M === null || outputPer1M === null || !spec.ratesPer1M) continue;
    const readPer1M = toPer1M(ext.cache_read_input_token_cost);
    const write5mPer1M = toPer1M(ext.cache_creation_input_token_cost);
    let changed = false;
    if (Array.isArray(spec.rateSchedules) && spec.rateSchedules.length > 0) {
      const targetSched =
        spec.rateSchedules.find((s) => s && (s.effectiveUntil === null || s.effectiveUntil === undefined)) ||
        spec.rateSchedules[spec.rateSchedules.length - 1];
      if (targetSched?.ratesPer1M) {
        changed = applyLiteLlmRatesToBucket(targetSched.ratesPer1M, inputPer1M, outputPer1M, readPer1M, write5mPer1M);
      }
      const checkedMs = Date.parse(`${checkedDate}T00:00:00Z`);
      const activeFromMs = targetSched?.effectiveFrom ? Date.parse(targetSched.effectiveFrom) : 0;
      if (!Number.isFinite(activeFromMs) || !Number.isFinite(checkedMs) || checkedMs >= activeFromMs) {
        if (applyLiteLlmRatesToBucket(spec.ratesPer1M, inputPer1M, outputPer1M, readPer1M, write5mPer1M)) {
          changed = true;
        }
      }
    } else {
      changed = applyLiteLlmRatesToBucket(spec.ratesPer1M, inputPer1M, outputPer1M, readPer1M, write5mPer1M);
    }
    if (changed || options.stampAllMatched === true) {
      spec.source = LITELLM_SOURCE_NAME;
      spec.sourceUrl = LITELLM_SOURCE_URL;
      spec.verifiedAt = checkedDate;
      spec.dateRead = checkedDate;
      if (changed) updatedModels.push(modelId);
    }
  }
  if (updatedModels.length > 0) {
    catalog.source = LITELLM_SOURCE_NAME;
    catalog.dateRead = checkedDate;
    catalog.catalogVersion = checkedDate;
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
