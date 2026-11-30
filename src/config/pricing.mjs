/**
 * @file src/config/pricing.mjs
 * Versioned, date-aware model rate card and valuation engine for Claude Code,
 * Gemini, and OpenAI telemetry in burnoff.
 */

import fs from 'node:fs';
import { resolveEffectiveRates, loadCustomCeilings } from './loader.mjs';

export const RATE_CARD_VERSION = '2026-11-27';
export const DEFAULT_UNMAPPED_CACHED_WEIGHT = 0.05;
const UPCOMING_NOTICE_WINDOW_MS = 14 * 86_400_000;
const ANTHROPIC_MIN_CACHEABLE_SOURCE_URL =
  'https://platform.claude.com/docs/en/build-with-claude/prompt-caching';
const ANTHROPIC_MIN_CACHEABLE_CHECKED_ON = '2026-11-28';

let CATALOG_MODELS = Object.freeze({});
try {
  const parsed = JSON.parse(fs.readFileSync(new URL('./catalog.json', import.meta.url), 'utf8'));
  if (parsed?.models && typeof parsed.models === 'object') {
    CATALOG_MODELS = Object.freeze(parsed.models);
  }
} catch {
  // ignore: fallback to built-in RATE_CARD_MODELS if catalog.json is unreadable
}

export const SUBSCRIPTION_QUOTA_CONSTANTS = Object.freeze({
  ARGON_CARBON_PER_USD_WEIGHT: 3.0,
  HYDROGEN_BASELINE_PER_USD_WEIGHT: 1.0,
  SDK_CLI_HEADLESS_MULTIPLIER: 1.8,
  SDK_CLI_IS_HEURISTIC: true,
  ACP_CUSTOM_AGENT_MULTIPLIER: 4.0,
  ACP_CUSTOM_AGENT_AFFECTED_VERSION: '1.5.17',
  ACP_CUSTOM_AGENT_AFFECTED_VERSIONS: Object.freeze(['1.5.17', '1.5.18'])
});

export const CATALOG_QUOTA_MULTIPLIERS = Object.freeze({
  'gemini-4-carbon': Object.freeze({ low: 3.2, medium: 6, high: 10 }),
  'gemini-4-argon': Object.freeze({ low: 3, medium: 5.5, high: 9.25 }),
  'gemini-4-neon': Object.freeze({ low: 2.4, medium: 4.5, high: 7.5, xhigh: 11 }),
  'gemini-4-hydrogen': Object.freeze({ low: 1.5, medium: 2.5, high: 4, xhigh: 6 }),
  'gemini-3.8-flash': Object.freeze({ low: 1, medium: 1.5, high: 2.2 }),
  'gemini-3.1-pro': Object.freeze({ low: 2, medium: 3.5, high: 5.5 }),
  'gemini-2.5-pro': Object.freeze({ low: 2, medium: 3.5, high: 5.5 }),
  'claude-haiku-5-5': Object.freeze({ low: 0.5, medium: 0.8, high: 1.2 }),
  'claude-sonnet-5-5': Object.freeze({ low: 3, medium: 4.5, high: 7 }),
  'claude-opus-5-5': Object.freeze({ low: 6, medium: 9, high: 14 }),
  'claude-fable-5-2': Object.freeze({ low: 10, medium: 15, high: 22 }),
  'claude-fable-5-1': Object.freeze({ low: 12, medium: 18, high: 26 }),
  'claude-opus-4-6': Object.freeze({ low: 7.5, medium: 11, high: 16 }),
  'claude-sonnet-4-6': Object.freeze({ low: 3.5, medium: 5, high: 7.5 }),
  'claude-haiku-4-5': Object.freeze({ low: 1.2, medium: 1.8, high: 2.5 })
});

function freezeRates(inputPer1M, cachedReadPer1M, outputPer1M, write5mPer1M = inputPer1M, write1hPer1M = inputPer1M) {
  return Object.freeze({
    inputPer1M,
    cachedReadPer1M,
    write5mPer1M,
    write1hPer1M,
    outputPer1M
  });
}

function freezeSchedule(id, effectiveFromUtc, effectiveUntilUtc, standard, priority = standard, cliff = null) {
  return Object.freeze({
    id,
    effectiveFromUtc,
    effectiveUntilUtc,
    standard,
    priority,
    cliff
  });
}

export const RATE_CARD_MODELS = Object.freeze({
  'gemini-4-neon': Object.freeze({
    modelId: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    cachedReadWeight: 0.05,
    // Reference: https://ai.google.dev/gemini-api/docs/caching (explicit caching minimum input size)
    minCacheableTokens: 4096,
    sharedPoolCeiling: 1048576,
    cliffThresholdTokens: null,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'neon-standard',
        null,
        null,
        freezeRates(3.0, 0.15, 15.0),
        freezeRates(5.4, 0.15, 27.0)
      )
    ])
  }),
  'gemini-4-carbon': Object.freeze({
    modelId: 'gemini-4-carbon',
    label: 'Gemini 4 Carbon',
    cachedReadWeight: 0.05,
    minCacheableTokens: 4096,
    sharedPoolCeiling: 1048576,
    cliffThresholdTokens: null,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'carbon-introductory-pre-2026-12-01',
        null,
        '2026-11-30T23:59:59Z',
        freezeRates(2.0, 0.10, 10.0),
        freezeRates(3.6, 0.10, 18.0)
      ),
      freezeSchedule(
        'carbon-standard-from-2026-12-01',
        '2026-12-01T00:00:00Z',
        null,
        freezeRates(4.0, 0.20, 20.0),
        freezeRates(7.2, 0.20, 36.0)
      )
    ])
  }),
  'gemini-4-argon': Object.freeze({
    modelId: 'gemini-4-argon',
    label: 'Gemini 4 Argon',
    cachedReadWeight: 0.05,
    minCacheableTokens: 4096,
    sharedPoolCeiling: 1048576,
    cliffThresholdTokens: null,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'argon-introductory-pre-2026-12-01',
        null,
        '2026-11-30T23:59:59Z',
        freezeRates(2.0, 0.10, 10.0),
        freezeRates(3.6, 0.10, 18.0)
      ),
      freezeSchedule(
        'argon-standard-from-2026-12-01',
        '2026-12-01T00:00:00Z',
        null,
        freezeRates(4.0, 0.20, 20.0),
        freezeRates(7.2, 0.20, 36.0)
      )
    ])
  }),
  'gemini-4-hydrogen': Object.freeze({
    modelId: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen',
    cachedReadWeight: 0.05,
    minCacheableTokens: 4096,
    sharedPoolCeiling: 1048576,
    cliffThresholdTokens: null,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'hydrogen-standard',
        null,
        null,
        freezeRates(1.5, 0.075, 7.5),
        freezeRates(2.7, 0.075, 13.5)
      )
    ])
  }),
  'gemini-3.8-flash': Object.freeze({
    modelId: 'gemini-3.8-flash',
    label: 'Gemini 3.8 Flash',
    cachedReadWeight: 0.10,
    minCacheableTokens: 4096,
    sharedPoolCeiling: 1000000,
    cliffThresholdTokens: null,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'flash-38-pre-2027-01-01',
        null,
        '2026-12-31T23:59:59Z',
        freezeRates(0.75, 0.075, 3.75),
        freezeRates(1.35, 0.075, 6.75)
      ),
      freezeSchedule(
        'flash-38-from-2027-01-01',
        '2027-01-01T00:00:00Z',
        null,
        freezeRates(1.5, 0.15, 7.5),
        freezeRates(2.7, 0.15, 13.5)
      )
    ])
  }),
  'gemini-3.1-pro': Object.freeze({
    modelId: 'gemini-3.1-pro',
    label: 'Gemini 3.1 Pro',
    cachedReadWeight: 0.10,
    minCacheableTokens: 4096,
    sharedPoolCeiling: 1048576,
    cliffThresholdTokens: 200000,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'gemini-3-1-pro-standard',
        null,
        null,
        freezeRates(2.0, 0.20, 12.0),
        freezeRates(2.0, 0.20, 12.0),
        freezeRates(4.0, 0.40, 18.0)
      )
    ])
  }),
  'gemini-2.5-pro': Object.freeze({
    modelId: 'gemini-2.5-pro',
    label: 'Gemini 2.5 Pro',
    cachedReadWeight: 0.10,
    // Reference: https://ai.google.dev/gemini-api/docs/caching (Gemini 2.5 Flash/Pro minimum is 2,048)
    minCacheableTokens: 2048,
    sharedPoolCeiling: 1048576,
    cliffThresholdTokens: 200000,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'gemini-2-5-pro-standard',
        null,
        null,
        freezeRates(1.25, 0.125, 10.0),
        freezeRates(1.25, 0.125, 10.0),
        freezeRates(2.5, 0.25, 15.0)
      )
    ])
  }),
  // Reference: https://ai.google.dev/gemini-api/docs/pricing (gemini-2.5-flash $0.30 / $2.50, $0.03 cached;
  // priority $0.54 / $4.50, $0.054 cached). See MODEL_REROUTES for the unconfirmed 2026-12-01 reroute claim.
  'gemini-2.5-flash': Object.freeze({
    modelId: 'gemini-2.5-flash',
    label: 'Gemini 2.5 Flash',
    cachedReadWeight: 0.10,
    // Reference: https://ai.google.dev/gemini-api/docs/caching (Gemini 2.5 Flash/Pro minimum is 2,048)
    minCacheableTokens: 2048,
    sharedPoolCeiling: 1048576,
    cliffThresholdTokens: null,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'gemini-2-5-flash-standard',
        null,
        null,
        freezeRates(0.30, 0.03, 2.50),
        freezeRates(0.54, 0.054, 4.50)
      )
    ])
  }),
  // Reference: https://ai.google.dev/gemini-api/docs/pricing#gemini-2.5-flash-lite (text/image/video:
  // $0.10 / $0.40, $0.01 cached; priority $0.18 / $0.72, $0.018 cached). Not deprecated or rerouted.
  'gemini-2.5-flash-lite': Object.freeze({
    modelId: 'gemini-2.5-flash-lite',
    label: 'Gemini 2.5 Flash-Lite',
    cachedReadWeight: 0.10,
    // Not listed on https://ai.google.dev/gemini-api/docs/caching as of 2026-11-30; 2,048 assumed to match 2.5 Flash/Pro.
    minCacheableTokens: 2048,
    sharedPoolCeiling: 1048576,
    cliffThresholdTokens: null,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'gemini-2-5-flash-lite-standard',
        null,
        null,
        freezeRates(0.10, 0.01, 0.40),
        freezeRates(0.18, 0.018, 0.72)
      )
    ])
  }),
  // Reference: https://ai.google.dev/gemini-api/docs/pricing (gemini-3.5-flash-lite $0.30 / $2.50, $0.03 cached;
  // priority $0.54 / $4.50, $0.05 cached).
  'gemini-3.5-flash-lite': Object.freeze({
    modelId: 'gemini-3.5-flash-lite',
    label: 'Gemini 3.5 Flash-Lite',
    cachedReadWeight: 0.10,
    // Not listed on https://ai.google.dev/gemini-api/docs/caching as of 2026-11-30; 4,096 assumed to match 3.x Flash.
    minCacheableTokens: 4096,
    sharedPoolCeiling: 1048576,
    cliffThresholdTokens: null,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'gemini-3-5-flash-lite-standard',
        null,
        null,
        freezeRates(0.30, 0.03, 2.50),
        freezeRates(0.54, 0.05, 4.50)
      )
    ])
  }),
  'claude-opus-5-5': Object.freeze({
    modelId: 'claude-opus-5-5',
    label: 'Claude Opus 5.5',
    cachedReadWeight: 0.05,
    minCacheableTokens: 512,
    minCacheableSourceUrl: ANTHROPIC_MIN_CACHEABLE_SOURCE_URL,
    minCacheableCheckedOn: ANTHROPIC_MIN_CACHEABLE_CHECKED_ON,
    sharedPoolCeiling: 1000000,
    cliffThresholdTokens: null,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'claude-opus-5-5-standard',
        null,
        null,
        freezeRates(4.0, 0.20, 20.0, 5.0, 8.0)
      )
    ])
  }),
  'claude-sonnet-5-5': Object.freeze({
    modelId: 'claude-sonnet-5-5',
    label: 'Claude Sonnet 5.5',
    cachedReadWeight: 0.05,
    minCacheableTokens: 512,
    minCacheableSourceUrl: ANTHROPIC_MIN_CACHEABLE_SOURCE_URL,
    minCacheableCheckedOn: ANTHROPIC_MIN_CACHEABLE_CHECKED_ON,
    sharedPoolCeiling: 1000000,
    cliffThresholdTokens: null,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'claude-sonnet-5-5-standard',
        null,
        null,
        freezeRates(2.0, 0.10, 10.0, 2.5, 4.0)
      )
    ])
  }),
  'claude-fable-5-1': Object.freeze({
    modelId: 'claude-fable-5-1',
    label: 'Claude Fable 5.1',
    cachedReadWeight: 0.025,
    minCacheableTokens: 512,
    minCacheableSourceUrl: ANTHROPIC_MIN_CACHEABLE_SOURCE_URL,
    minCacheableCheckedOn: ANTHROPIC_MIN_CACHEABLE_CHECKED_ON,
    sharedPoolCeiling: 1000000,
    cliffThresholdTokens: null,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'claude-fable-5-1-standard',
        null,
        null,
        freezeRates(10.0, 0.25, 50.0, 12.5, 20.0)
      )
    ])
  }),
  'claude-fable-5-2': Object.freeze({
    modelId: 'claude-fable-5-2',
    label: 'Claude Fable 5.2',
    cachedReadWeight: 0.025,
    minCacheableTokens: 512,
    minCacheableSourceUrl: ANTHROPIC_MIN_CACHEABLE_SOURCE_URL,
    minCacheableCheckedOn: ANTHROPIC_MIN_CACHEABLE_CHECKED_ON,
    sharedPoolCeiling: 1000000,
    cliffThresholdTokens: null,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'claude-fable-5-2-standard',
        null,
        null,
        freezeRates(8.0, 0.20, 40.0, 10.0, 16.0)
      )
    ])
  }),
  'claude-haiku-5-5': Object.freeze({
    modelId: 'claude-haiku-5-5',
    label: 'Claude Haiku 5.5',
    cachedReadWeight: 0.10,
    minCacheableTokens: 512,
    minCacheableSourceUrl: ANTHROPIC_MIN_CACHEABLE_SOURCE_URL,
    minCacheableCheckedOn: ANTHROPIC_MIN_CACHEABLE_CHECKED_ON,
    sharedPoolCeiling: 1000000,
    cliffThresholdTokens: 100000,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'claude-haiku-5-5-standard',
        null,
        null,
        freezeRates(0.10, 0.01, 0.50, 0.125, 0.20),
        freezeRates(0.10, 0.01, 0.50, 0.125, 0.20),
        freezeRates(0.50, 0.05, 2.50, 0.625, 1.00)
      )
    ])
  }),
  'claude-opus-4-6': Object.freeze({
    modelId: 'claude-opus-4-6',
    label: 'Claude Opus 4.6',
    cachedReadWeight: 0.10,
    minCacheableTokens: 4096,
    minCacheableSourceUrl: ANTHROPIC_MIN_CACHEABLE_SOURCE_URL,
    minCacheableCheckedOn: ANTHROPIC_MIN_CACHEABLE_CHECKED_ON,
    sharedPoolCeiling: 200000,
    cliffThresholdTokens: 200000,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'claude-opus-4-6-standard',
        null,
        null,
        freezeRates(5.0, 0.50, 25.0, 6.25, 10.0),
        freezeRates(5.0, 0.50, 25.0, 6.25, 10.0),
        freezeRates(10.0, 1.0, 37.5, 12.5, 20.0)
      )
    ])
  }),
  'claude-opus-4-5': Object.freeze({
    modelId: 'claude-opus-4-5',
    label: 'Claude Opus 4.5',
    cachedReadWeight: 0.10,
    minCacheableTokens: 4096,
    minCacheableSourceUrl: ANTHROPIC_MIN_CACHEABLE_SOURCE_URL,
    minCacheableCheckedOn: ANTHROPIC_MIN_CACHEABLE_CHECKED_ON,
    sharedPoolCeiling: 200000,
    cliffThresholdTokens: null,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'claude-opus-4-5-standard',
        null,
        null,
        freezeRates(5.0, 0.50, 25.0, 6.25, 10.0),
        freezeRates(5.0, 0.50, 25.0, 6.25, 10.0),
        freezeRates(5.0, 0.50, 25.0, 6.25, 10.0)
      )
    ])
  }),
  'claude-sonnet-4-6': Object.freeze({
    modelId: 'claude-sonnet-4-6',
    label: 'Claude Sonnet 4.6',
    cachedReadWeight: 0.10,
    minCacheableTokens: 1024,
    minCacheableSourceUrl: ANTHROPIC_MIN_CACHEABLE_SOURCE_URL,
    minCacheableCheckedOn: ANTHROPIC_MIN_CACHEABLE_CHECKED_ON,
    sharedPoolCeiling: 200000,
    cliffThresholdTokens: 200000,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'claude-sonnet-4-6-standard',
        null,
        null,
        freezeRates(3.0, 0.30, 15.0, 3.75, 6.0),
        freezeRates(3.0, 0.30, 15.0, 3.75, 6.0),
        freezeRates(6.0, 0.60, 22.5, 7.5, 12.0)
      )
    ])
  }),
  'claude-haiku-4-5': Object.freeze({
    modelId: 'claude-haiku-4-5',
    label: 'Claude Haiku 4.5',
    cachedReadWeight: 0.10,
    minCacheableTokens: 4096,
    minCacheableSourceUrl: ANTHROPIC_MIN_CACHEABLE_SOURCE_URL,
    minCacheableCheckedOn: ANTHROPIC_MIN_CACHEABLE_CHECKED_ON,
    sharedPoolCeiling: 200000,
    cliffThresholdTokens: null,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'claude-haiku-4-5-standard',
        null,
        null,
        freezeRates(1.0, 0.10, 5.0, 1.25, 2.0)
      )
    ])
  }),
  'gpt-6.1-sol': Object.freeze({
    modelId: 'gpt-6.1-sol',
    label: 'GPT-6.1 Sol',
    cachedReadWeight: 0.05,
    // Reference: https://platform.openai.com/docs/guides/prompt-caching (caching starts at 1024 prompt tokens, in 128-token steps)
    minCacheableTokens: 1024,
    sharedPoolCeiling: 1048576,
    cliffThresholdTokens: null,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'gpt-6-1-sol-standard',
        null,
        null,
        freezeRates(3.0, 0.15, 15.0, 3.75, 3.75)
      )
    ])
  }),
  'gpt-5.4': Object.freeze({
    modelId: 'gpt-5.4',
    label: 'GPT-5.4',
    cachedReadWeight: 0.10,
    // Reference: https://platform.openai.com/docs/guides/prompt-caching (caching starts at 1024 prompt tokens, in 128-token steps)
    minCacheableTokens: 1024,
    sharedPoolCeiling: 1050000,
    cliffThresholdTokens: 272000,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'gpt-5-4-standard',
        null,
        null,
        freezeRates(2.5, 0.25, 15.0),
        freezeRates(2.5, 0.25, 15.0),
        freezeRates(5.0, 0.50, 22.5)
      )
    ])
  }),
  'gpt-6.2-astra': Object.freeze({
    modelId: 'gpt-6.2-astra',
    label: 'GPT-6.2 Astra',
    cachedReadWeight: 0.05,
    minCacheableTokens: 512,
    sharedPoolCeiling: 1050000,
    cliffThresholdTokens: 272000,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'gpt-6-2-astra-standard',
        null,
        null,
        freezeRates(8.0, 0.40, 40.0, 10.0, 20.0),
        freezeRates(8.0, 0.40, 40.0, 10.0, 20.0),
        freezeRates(16.0, 0.80, 60.0, 20.0, 40.0)
      )
    ])
  }),
  'gpt-6.2-sol': Object.freeze({
    modelId: 'gpt-6.2-sol',
    label: 'GPT-6.2 Sol',
    cachedReadWeight: 0.05,
    minCacheableTokens: 512,
    sharedPoolCeiling: 1050000,
    cliffThresholdTokens: 272000,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'gpt-6-2-sol-standard',
        null,
        null,
        freezeRates(2.0, 0.10, 10.0, 2.5, 5.0),
        freezeRates(2.0, 0.10, 10.0, 2.5, 5.0),
        freezeRates(4.0, 0.20, 15.0, 5.0, 10.0)
      )
    ])
  }),
  'gpt-6.1-terra': Object.freeze({
    modelId: 'gpt-6.1-terra',
    label: 'GPT-6.1 Terra',
    cachedReadWeight: 0.05,
    minCacheableTokens: 512,
    sharedPoolCeiling: 1050000,
    cliffThresholdTokens: 272000,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'gpt-6-1-terra-standard',
        null,
        null,
        freezeRates(1.0, 0.05, 5.0, 1.25, 2.50),
        freezeRates(1.0, 0.05, 5.0, 1.25, 2.50),
        freezeRates(2.0, 0.10, 7.5, 2.50, 5.0)
      )
    ])
  }),
  'gpt-6-astra': Object.freeze({
    modelId: 'gpt-6-astra',
    label: 'GPT-6 Astra',
    cachedReadWeight: 0.10,
    minCacheableTokens: 512,
    sharedPoolCeiling: 1050000,
    cliffThresholdTokens: 272000,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'gpt-6-astra-standard',
        null,
        null,
        freezeRates(10.0, 1.0, 50.0, 12.5, 25.0),
        freezeRates(10.0, 1.0, 50.0, 12.5, 25.0),
        freezeRates(20.0, 2.0, 75.0, 25.0, 50.0)
      )
    ])
  }),
  'gpt-6-luna': Object.freeze({
    modelId: 'gpt-6-luna',
    label: 'GPT-6 Luna',
    cachedReadWeight: 0.10,
    minCacheableTokens: 512,
    sharedPoolCeiling: 1050000,
    cliffThresholdTokens: 272000,
    outputIncludesThinking: true,
    schedules: Object.freeze([
      freezeSchedule(
        'gpt-6-luna-standard',
        null,
        null,
        freezeRates(0.10, 0.01, 0.50, 0.125, 0.25),
        freezeRates(0.10, 0.01, 0.50, 0.125, 0.25),
        freezeRates(0.20, 0.02, 0.75, 0.25, 0.50)
      )
    ])
  })
});

function toEpochMs(rawTs, fallbackMs = Date.now()) {
  if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
    return rawTs > 0 && rawTs < 1e12 ? rawTs * 1000 : rawTs;
  }
  if (rawTs instanceof Date) {
    const ms = rawTs.getTime();
    return Number.isFinite(ms) ? ms : fallbackMs;
  }
  if (typeof rawTs === 'string' && rawTs.trim()) {
    const num = Number(rawTs.trim());
    if (Number.isFinite(num) && /^\d+(?:\.\d+)?$/.test(rawTs.trim())) {
      return num > 0 && num < 1e12 ? num * 1000 : num;
    }
    const ms = Date.parse(rawTs.trim());
    if (Number.isFinite(ms)) return ms;
  }
  return fallbackMs;
}

function isWithinSchedule(tsMs, sched) {
  if (sched.effectiveFromUtc) {
    const fromMs = Date.parse(sched.effectiveFromUtc);
    if (Number.isFinite(fromMs) && tsMs < fromMs) return false;
  }
  if (sched.effectiveUntilUtc) {
    const untilStr = String(sched.effectiveUntilUtc).trim();
    const untilMs = Date.parse(untilStr);
    if (Number.isFinite(untilMs)) {
      if (untilStr.endsWith('00:00:00Z')) {
        if (tsMs >= untilMs) return false;
      } else if (tsMs > untilMs + 999) {
        return false;
      }
    }
  }
  return true;
}

function cleanModelString(raw = '') {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/\[[12]m\]/gi, '')
    .replace(/\s*\((?:low|medium|med|high|xhigh|extra[\s-]*high|max|minimal|auto|fast|thinking|standard|extended[\s-]*thinking)(?:\s*[,/|]\s*(?:low|medium|med|high|xhigh|extra[\s-]*high|max|minimal|auto|fast|thinking|standard|extended[\s-]*thinking))*\)\s*$/i, '')
    .replace(/^(?:google|anthropic|openai|models)\//i, '')
    .replace(/[()]+/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .replace(/@\d{8}$/i, '')
    .replace(/-\d{8}$/i, '')
    .replace(/-\d{4}-\d{2}-\d{2}$/i, '')
    .replace(/-tiered-(?:xhigh|extra-high|high|medium|med|low)$/i, '')
    .replace(/-(?:thinking|fast|latest|xhigh|extra-high|high|medium|med|low)$/i, '');
}

/**
 * Provider-side model reroutes: from `effectiveFromUtc`, requests naming `fromModelId` are served by and billed
 * as `toModelId`. Only entries with `status: 'confirmed'` (verified on a primary provider page) are applied.
 *
 * The 2.5 entries are CONFIRMED (2026-11-30, ~19:38-20:37 UTC) on Google's deprecations page, which states:
 * "Effective December 1, 2026, all API requests to gemini-2.5-pro will automatically route to gemini-3.8-flash
 * and be billed at Gemini 3.8 Flash rates" (and gemini-2.5-flash -> gemini-3.5-flash-lite). An earlier fetch the
 * same day (~17:30 UTC) still listed "No shutdown date announced"; the page was updated that afternoon. Only
 * secondary write-ups existed before then, so entries stay 'unconfirmed' until a primary page states them.
 */
export const MODEL_REROUTES = Object.freeze({
  'gemini-2.5-pro': Object.freeze({
    toModelId: 'gemini-3.8-flash',
    status: 'confirmed',
    effectiveFromUtc: '2026-12-01T00:00:00Z',
    sourceUrl: 'https://ai.google.dev/gemini-api/docs/deprecations'
  }),
  'gemini-2.5-flash': Object.freeze({
    toModelId: 'gemini-3.5-flash-lite',
    status: 'confirmed',
    effectiveFromUtc: '2026-12-01T00:00:00Z',
    sourceUrl: 'https://ai.google.dev/gemini-api/docs/deprecations'
  })
});

/**
 * Returns the active reroute for a canonical model id at `timestampMs`, or null.
 */
export function resolveScheduledReroute(canonicalModelId = '', timestampMs = Date.now()) {
  const spec = canonicalModelId ? MODEL_REROUTES[canonicalModelId] : null;
  if (!spec || spec.status !== 'confirmed') return null;
  const fromMs = Date.parse(spec.effectiveFromUtc);
  const ts = Number(timestampMs);
  if (!Number.isFinite(fromMs) || !Number.isFinite(ts) || ts < fromMs) return null;
  if (!RATE_CARD_MODELS[spec.toModelId]) return null;
  return { fromModelId: canonicalModelId, ...spec };
}

const DIRECT_ALIASES = Object.freeze({
  m427: 'gemini-4-carbon',
  m437: 'gemini-4-carbon',
  m438: 'gemini-4-carbon',
  m670: 'gemini-4-carbon',
  'gemini-pro-orchestrator': 'gemini-4-carbon',
  'gemini-pro-orchestrator-carbon': 'gemini-4-carbon',
  'orchestrator-carbon': 'gemini-4-carbon',
  'gemini-pro-orchestrator-argon': 'gemini-4-argon',
  'orchestrator-argon': 'gemini-4-argon',
  'gemini-pro-orchestrator-neon': 'gemini-4-neon',
  'orchestrator-neon': 'gemini-4-neon',
  'gemini-pro-orchestrator-hydrogen': 'gemini-4-hydrogen',
  'orchestrator-hydrogen': 'gemini-4-hydrogen',
  'gemini-4-carbon-cyber-permissive': 'gemini-4-carbon',
  'gemini-3-8-flash': 'gemini-3.8-flash',
  'gemini-3.8-flash': 'gemini-3.8-flash',
  'gemini-3-1-pro': 'gemini-3.1-pro',
  'gemini-3.1-pro': 'gemini-3.1-pro',
  'gemini-2-5-pro': 'gemini-2.5-pro',
  'gemini-2.5-pro': 'gemini-2.5-pro',
  'gemini-2-5-flash': 'gemini-2.5-flash',
  'gemini-2.5-flash': 'gemini-2.5-flash',
  'gemini-2-5-flash-lite': 'gemini-2.5-flash-lite',
  'gemini-2.5-flash-lite': 'gemini-2.5-flash-lite',
  'gemini-3-5-flash-lite': 'gemini-3.5-flash-lite',
  'gemini-3.5-flash-lite': 'gemini-3.5-flash-lite',
  'claude-opus-5.5': 'claude-opus-5-5',
  'opus-5-5': 'claude-opus-5-5',
  'opus-5.5': 'claude-opus-5-5',
  opus: 'claude-opus-5-5',
  'claude-sonnet-5.5': 'claude-sonnet-5-5',
  'sonnet-5-5': 'claude-sonnet-5-5',
  'sonnet-5.5': 'claude-sonnet-5-5',
  sonnet: 'claude-sonnet-5-5',
  'claude-fable-5.1': 'claude-fable-5-1',
  'fable-5-1': 'claude-fable-5-1',
  'claude-fable-5.2': 'claude-fable-5-2',
  'fable-5-2': 'claude-fable-5-2',
  'claude-haiku-5.5': 'claude-haiku-5-5',
  'haiku-5-5': 'claude-haiku-5-5',
  'haiku-5.5': 'claude-haiku-5-5',
  haiku: 'claude-haiku-5-5',
  'claude-opus-4-5': 'claude-opus-4-5',
  'claude-opus-4.5': 'claude-opus-4-5',
  'claude-opus-4-5-20251101': 'claude-opus-4-5',
  'opus-4-5': 'claude-opus-4-5',
  'opus-4.5': 'claude-opus-4-5',
  'gpt-6-1-sol': 'gpt-6.1-sol',
  'gpt-6.1-sol': 'gpt-6.1-sol',
  'gpt-6-1-terra': 'gpt-6.1-terra',
  'gpt-6.1-terra': 'gpt-6.1-terra',
  'openai/gpt-6-1-terra': 'gpt-6.1-terra',
  'openai/gpt-6.1-terra': 'gpt-6.1-terra',
  'gpt-6-astra': 'gpt-6-astra',
  'gpt-6.astra': 'gpt-6-astra',
  'openai/gpt-6-astra': 'gpt-6-astra',
  'gpt-6-luna': 'gpt-6-luna',
  'gpt-6.luna': 'gpt-6-luna',
  'openai/gpt-6-luna': 'gpt-6-luna',
  'gpt-6-2-astra': 'gpt-6.2-astra',
  'gpt-6.2-astra': 'gpt-6.2-astra',
  'openai/gpt-6-2-astra': 'gpt-6.2-astra',
  'openai/gpt-6.2-astra': 'gpt-6.2-astra',
  'gpt-6-2-sol': 'gpt-6.2-sol',
  'gpt-6.2-sol': 'gpt-6.2-sol',
  'openai/gpt-6-2-sol': 'gpt-6.2-sol',
  'openai/gpt-6.2-sol': 'gpt-6.2-sol',
  'gpt-5-4': 'gpt-5.4',
  'gpt-5.4': 'gpt-5.4'
});

function detectFamilyFromText(cleanedText) {
  if (!cleanedText) return null;
  if (cleanedText.includes('neon')) return 'gemini-4-neon';
  if (cleanedText.includes('carbon')) return 'gemini-4-carbon';
  if (cleanedText.includes('argon')) return 'gemini-4-argon';
  if (cleanedText.includes('hydrogen')) return 'gemini-4-hydrogen';
  if (cleanedText.includes('3-8-flash') || cleanedText.includes('3.8-flash')) return 'gemini-3.8-flash';
  if (cleanedText.includes('3-1-pro') || cleanedText.includes('3.1-pro')) return 'gemini-3.1-pro';
  if (cleanedText.includes('2-5-pro') || cleanedText.includes('2.5-pro')) return 'gemini-2.5-pro';
  if (cleanedText.includes('3-5-flash-lite') || cleanedText.includes('3.5-flash-lite')) return 'gemini-3.5-flash-lite';
  if (cleanedText.includes('2-5-flash-lite') || cleanedText.includes('2.5-flash-lite')) return 'gemini-2.5-flash-lite';
  if (
    (cleanedText.includes('2-5-flash') || cleanedText.includes('2.5-flash')) &&
    !cleanedText.includes('flash-lite')
  ) {
    return 'gemini-2.5-flash';
  }
  if (cleanedText.includes('opus-5-5') || cleanedText.includes('opus-5.5')) return 'claude-opus-5-5';
  if (cleanedText.includes('sonnet-5-5') || cleanedText.includes('sonnet-5.5')) return 'claude-sonnet-5-5';
  if (cleanedText.includes('fable-5-2') || cleanedText.includes('fable-5.2')) return 'claude-fable-5-2';
  if (cleanedText.includes('fable-5-1') || cleanedText.includes('fable-5.1')) return 'claude-fable-5-1';
  if (cleanedText.includes('haiku-5-5') || cleanedText.includes('haiku-5.5')) return 'claude-haiku-5-5';
  if (cleanedText.includes('opus-4-6') || cleanedText.includes('opus-4.6')) return 'claude-opus-4-6';
  if (cleanedText.includes('opus-4-5') || cleanedText.includes('opus-4.5')) return 'claude-opus-4-5';
  if (cleanedText.includes('sonnet-4-6') || cleanedText.includes('sonnet-4.6')) return 'claude-sonnet-4-6';
  if (cleanedText.includes('haiku-4-5') || cleanedText.includes('haiku-4.5')) return 'claude-haiku-4-5';
  if (cleanedText.includes('gpt-6-2-astra') || cleanedText.includes('gpt-6.2-astra')) return 'gpt-6.2-astra';
  if (cleanedText.includes('gpt-6-2-sol') || cleanedText.includes('gpt-6.2-sol')) return 'gpt-6.2-sol';
  if (cleanedText.includes('gpt-6-1-terra') || cleanedText.includes('gpt-6.1-terra')) return 'gpt-6.1-terra';
  if (cleanedText.includes('gpt-6-1-sol') || cleanedText.includes('gpt-6.1-sol')) return 'gpt-6.1-sol';
  if (cleanedText.includes('gpt-6-astra')) return 'gpt-6-astra';
  if (cleanedText.includes('gpt-6-luna')) return 'gpt-6-luna';
  if (cleanedText.includes('gpt-5-4') || cleanedText.includes('gpt-5.4')) return 'gpt-5.4';
  return null;
}

function resolveCanonicalModelId(model, label) {
  const normModel = cleanModelString(model);
  const normLabel = cleanModelString(label);

  if (normModel === 'orchestrator') {
    const labelMatch = detectFamilyFromText(normLabel);
    return labelMatch || null;
  }
  if (normModel.startsWith('gemini-pro-orchestrator')) {
    const labelMatch = detectFamilyFromText(normLabel);
    if (labelMatch) return labelMatch;
    if (DIRECT_ALIASES[normModel]) return DIRECT_ALIASES[normModel];
  }

  for (const candidate of [normModel, normLabel]) {
    if (!candidate) continue;
    if (RATE_CARD_MODELS[candidate]) return candidate;
    if (DIRECT_ALIASES[candidate]) return DIRECT_ALIASES[candidate];
    const dotVersion = candidate.replace(/^([a-z-]+-\d+)-(\d+)(-.+)?$/, (_, p, minor, rest) => `${p}.${minor}${rest || ''}`);
    if (RATE_CARD_MODELS[dotVersion]) return dotVersion;
    const altClaude = candidate.replace(/^claude-(\d+-\d+)-(opus|sonnet|haiku|fable)$/, 'claude-$2-$1');
    if (RATE_CARD_MODELS[altClaude]) return altClaude;
    const matched = detectFamilyFromText(candidate);
    if (matched) return matched;
    if (candidate === 'gemini-flash') return 'gemini-3.8-flash';
  }
  return null;
}

function lookupCatalogEntry(model = '', label = '') {
  for (const rawCandidate of [model, label]) {
    let cleaned = cleanModelString(rawCandidate);
    if (!cleaned) continue;
    const bedrockMatch = cleaned.match(/^(?:[a-z-]+\.)?anthropic\.(claude-.*)$/);
    if (bedrockMatch) cleaned = bedrockMatch[1];
    cleaned = cleaned.replace(/\./g, '-').replace(/-v\d+(?::\d+)?$/i, '');
    const altOrder = cleaned.match(/^claude-([4-9]\d*-\d+)-(opus|sonnet|haiku|fable|mythos)$/);
    if (altOrder) cleaned = `claude-${altOrder[2]}-${altOrder[1]}`;
    const withPrefix = /^(?:opus|sonnet|haiku|fable|mythos)-/.test(cleaned) ? `claude-${cleaned}` : cleaned;
    const expanded = withPrefix === 'claude-opus-4'
      ? 'claude-opus-4-0'
      : (withPrefix === 'claude-sonnet-4' ? 'claude-sonnet-4-0' : withPrefix);
    const aliased = DIRECT_ALIASES[expanded] || expanded;
    if (aliased === 'mythos-preview' || aliased === 'claude-mythos-preview') {
      return {
        minCacheableTokens: 2048,
        minCacheableSourceUrl: ANTHROPIC_MIN_CACHEABLE_SOURCE_URL,
        minCacheableCheckedOn: ANTHROPIC_MIN_CACHEABLE_CHECKED_ON
      };
    }
    if (CATALOG_MODELS[aliased]) return CATALOG_MODELS[aliased];
    if (CATALOG_MODELS[expanded]) return CATALOG_MODELS[expanded];
    if (CATALOG_MODELS[cleaned]) return CATALOG_MODELS[cleaned];
  }
  return null;
}

/**
 * Resolves the date-aware rate card entry for a call given `{ model, label, timestampMs, promptTokens, serviceTier }`.
 */
export function resolveModelRateCard({
  model = '',
  label = '',
  timestampMs = null,
  promptTokens = 0,
  serviceTier = 'standard',
  cwd = null,
  homeDir = null
} = {}) {
  const rawModel = String(model || label || '').trim() || 'unknown';
  const evalTsMs = toEpochMs(timestampMs, Date.now());
  const requestedCanonicalId = resolveCanonicalModelId(model, label);
  const reroute = resolveScheduledReroute(requestedCanonicalId, evalTsMs);
  const canonicalId = reroute ? reroute.toModelId : requestedCanonicalId;
  const entry = canonicalId ? RATE_CARD_MODELS[canonicalId] : null;
  const catalogEntry = reroute
    ? lookupCatalogEntry(canonicalId, '')
    : lookupCatalogEntry(canonicalId || model, label) || lookupCatalogEntry(model, label);
  const prompt = Math.max(0, Number(promptTokens || 0));

  const customCeilings = (cwd || homeDir) ? loadCustomCeilings({ cwd, homeDir }) : loadCustomCeilings({});
  const hasCustomOverride = Boolean(
    customCeilings &&
      typeof customCeilings === 'object' &&
      Object.keys(customCeilings).some((k) => {
        const lk = k.toLowerCase();
        return lk === rawModel.toLowerCase() || (canonicalId && lk === canonicalId.toLowerCase());
      })
  );

  if (!entry || hasCustomOverride) {
    const loaderRates = resolveEffectiveRates(model || label || '', prompt, {
      cwd,
      homeDir,
      timestampMs: evalTsMs
    });
    if (loaderRates && !loaderRates.unknownModel && Number.isFinite(loaderRates.inputPer1M)) {
      const weight =
        loaderRates.inputPer1M > 0 && Number.isFinite(loaderRates.readPer1M)
          ? Number((loaderRates.readPer1M / loaderRates.inputPer1M).toFixed(4))
          : DEFAULT_UNMAPPED_CACHED_WEIGHT;
      return {
        modelId: loaderRates.modelId || rawModel,
        rawModel,
        label: loaderRates.label || (label ? String(label).trim() : null),
        unmappedModel: false,
        unmapped_model: false,
        cachedReadWeight: weight,
        inputPer1M: loaderRates.inputPer1M,
        cachedReadPer1M: loaderRates.readPer1M,
        write5mPer1M: loaderRates.write5mPer1M ?? loaderRates.inputPer1M * 1.25,
        write1hPer1M: loaderRates.write1hPer1M ?? loaderRates.inputPer1M * 2.0,
        outputPer1M: loaderRates.outputPer1M,
        baseInputPer1M: loaderRates.inputPer1M,
        baseCachedReadPer1M: loaderRates.readPer1M,
        baseWrite5mPer1M: loaderRates.write5mPer1M ?? loaderRates.inputPer1M * 1.25,
        baseWrite1hPer1M: loaderRates.write1hPer1M ?? loaderRates.inputPer1M * 2.0,
        baseOutputPer1M: loaderRates.outputPer1M,
        hasLongContextCliff: Boolean(loaderRates.cliffThresholdTokens),
        cliffThresholdTokens: loaderRates.cliffThresholdTokens ?? null,
        inLongContextCliff: Boolean(loaderRates.cliffTriggered),
        cliffTriggered: Boolean(loaderRates.cliffTriggered),
        minCacheableTokens: catalogEntry?.minCacheableTokens ?? entry?.minCacheableTokens ?? 4096,
        minCacheableSourceUrl: catalogEntry?.minCacheableSourceUrl ?? entry?.minCacheableSourceUrl ?? null,
        minCacheableCheckedOn: catalogEntry?.minCacheableCheckedOn ?? entry?.minCacheableCheckedOn ?? null,
        sharedPoolCeiling: entry?.sharedPoolCeiling ?? null,
        outputIncludesThinking: loaderRates.outputIncludesThinking !== false,
        scheduleId: hasCustomOverride ? 'custom-override' : 'catalog-unified',
        upcomingChange: null
      };
    }
  }

  if (!entry) {
    return {
      modelId: rawModel,
      rawModel,
      label: label ? String(label).trim() : null,
      unmappedModel: true,
      unmapped_model: true,
      cachedReadWeight: DEFAULT_UNMAPPED_CACHED_WEIGHT,
      inputPer1M: null,
      cachedReadPer1M: null,
      write5mPer1M: null,
      write1hPer1M: null,
      outputPer1M: null,
      baseInputPer1M: null,
      baseCachedReadPer1M: null,
      baseWrite5mPer1M: null,
      baseWrite1hPer1M: null,
      baseOutputPer1M: null,
      hasLongContextCliff: false,
      cliffThresholdTokens: null,
      inLongContextCliff: false,
      cliffTriggered: false,
      minCacheableTokens: catalogEntry?.minCacheableTokens ?? 4096,
      minCacheableSourceUrl: catalogEntry?.minCacheableSourceUrl ?? null,
      minCacheableCheckedOn: catalogEntry?.minCacheableCheckedOn ?? null,
      sharedPoolCeiling: null,
      outputIncludesThinking: true,
      scheduleId: 'unmapped',
      upcomingChange: null
    };
  }

  const tierKey = String(serviceTier || 'standard').toLowerCase().trim() === 'priority' ? 'priority' : 'standard';
  const sched = entry.schedules.find((s) => isWithinSchedule(evalTsMs, s)) || entry.schedules[entry.schedules.length - 1];
  const baseRates = sched[tierKey] || sched.standard;
  const cliffActive = Boolean(entry.cliffThresholdTokens && prompt > entry.cliffThresholdTokens && sched.cliff);
  const activeRates = cliffActive ? sched.cliff : baseRates;
  const nextSchedIdx = entry.schedules.indexOf(sched) + 1;
  const nextSched = nextSchedIdx > 0 && nextSchedIdx < entry.schedules.length ? entry.schedules[nextSchedIdx] : null;
  const nextBase = nextSched ? (nextSched[tierKey] || nextSched.standard) : null;

  const upcomingChange = nextSched && nextSched.effectiveFromUtc && nextBase
    ? {
        effectiveFromUtc: nextSched.effectiveFromUtc,
        effectiveFromMs: Date.parse(nextSched.effectiveFromUtc),
        multiplier: baseRates.inputPer1M > 0 ? Number((nextBase.inputPer1M / baseRates.inputPer1M).toFixed(4)) : null,
        nextRates: nextBase
      }
    : null;

  return {
    modelId: entry.modelId,
    rawModel,
    label: entry.label,
    unmappedModel: false,
    unmapped_model: false,
    cachedReadWeight: entry.cachedReadWeight,
    inputPer1M: activeRates.inputPer1M,
    cachedReadPer1M: activeRates.cachedReadPer1M,
    write5mPer1M: activeRates.write5mPer1M,
    write1hPer1M: activeRates.write1hPer1M,
    outputPer1M: activeRates.outputPer1M,
    baseInputPer1M: baseRates.inputPer1M,
    baseCachedReadPer1M: baseRates.cachedReadPer1M,
    baseWrite5mPer1M: baseRates.write5mPer1M,
    baseWrite1hPer1M: baseRates.write1hPer1M,
    baseOutputPer1M: baseRates.outputPer1M,
    hasLongContextCliff: Boolean(entry.cliffThresholdTokens),
    cliffThresholdTokens: entry.cliffThresholdTokens,
    inLongContextCliff: cliffActive,
    cliffTriggered: cliffActive,
    minCacheableTokens: catalogEntry?.minCacheableTokens ?? entry.minCacheableTokens ?? 4096,
    minCacheableSourceUrl: catalogEntry?.minCacheableSourceUrl ?? entry.minCacheableSourceUrl ?? null,
    minCacheableCheckedOn: catalogEntry?.minCacheableCheckedOn ?? entry.minCacheableCheckedOn ?? null,
    sharedPoolCeiling: entry.sharedPoolCeiling,
    outputIncludesThinking: entry.outputIncludesThinking,
    scheduleId: sched.id,
    upcomingChange,
    reroutedFrom: reroute ? reroute.fromModelId : null,
    rerouteEffectiveFromUtc: reroute ? reroute.effectiveFromUtc : null
  };
}

function readNum(obj, keys, fallback = 0) {
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) {
      const n = Number(obj[k]);
      if (Number.isFinite(n)) return Math.max(0, n);
    }
  }
  return fallback;
}

/**
 * Infers effort tier (`low`, `medium`, `high`, `xhigh`) from explicit effort fields, label, or model slug.
 */
export function inferEffortTier({ effort = '', thinkingEffort = '', label = '', model = '' } = {}) {
  const explicit = String(effort || thinkingEffort || '').trim().toLowerCase();
  const haystack = explicit || `${String(label || '')} ${String(model || '')}`.toLowerCase();
  if (/(?:^|[^a-z])(xhigh|extra)(?:$|[^a-z])/.test(haystack)) return 'xhigh';
  if (/(?:^|[^a-z])high(?:$|[^a-z])/.test(haystack)) return 'high';
  if (/(?:^|[^a-z])low(?:$|[^a-z])/.test(haystack)) return 'low';
  if (/(?:^|[^a-z])(med|medium)(?:$|[^a-z])/.test(haystack)) return 'medium';
  return 'medium';
}

/**
 * Resolves subscription 5h/weekly quota multiplier weights per API dollar alongside catalog effort multipliers
 * and headless/custom-agent invocation adjustments.
 */
export function resolveSubscriptionQuotaWeight({
  model = '',
  label = '',
  timestampMs = null,
  effort = '',
  thinkingEffort = '',
  entrypoint = null,
  acpCustomAgent = false,
  clientVersion = null
} = {}) {
  const evalTsMs = toEpochMs(timestampMs, Date.now());
  const requestedCanonicalId = resolveCanonicalModelId(model, label);
  const reroute = resolveScheduledReroute(requestedCanonicalId, evalTsMs);
  const canonicalId =
    (reroute ? reroute.toModelId : requestedCanonicalId) ||
    String(model || label || 'unknown').trim() ||
    'unknown';
  const effortTier = inferEffortTier({ effort, thinkingEffort, label, model });
  const subscriptionQuotaWeightPerUsd =
    canonicalId === 'gemini-4-carbon' || canonicalId === 'gemini-4-argon'
      ? SUBSCRIPTION_QUOTA_CONSTANTS.ARGON_CARBON_PER_USD_WEIGHT
      : SUBSCRIPTION_QUOTA_CONSTANTS.HYDROGEN_BASELINE_PER_USD_WEIGHT;

  const catalogRow = CATALOG_QUOTA_MULTIPLIERS[canonicalId];
  const catalogEffortMultiplier = catalogRow
    ? Number(catalogRow[effortTier] ?? catalogRow.medium ?? 1.0)
    : 1.0;

  let invocationMultiplier = 1.0;
  const invocationTags = [];
  let isHeuristic = false;

  const trimmedVer = clientVersion ? String(clientVersion).trim() : '';
  const affectedVersions = SUBSCRIPTION_QUOTA_CONSTANTS.ACP_CUSTOM_AGENT_AFFECTED_VERSIONS || [
    SUBSCRIPTION_QUOTA_CONSTANTS.ACP_CUSTOM_AGENT_AFFECTED_VERSION
  ];
  const acpVersionAffected =
    !trimmedVer || affectedVersions.some((v) => trimmedVer === v || trimmedVer.startsWith(v));
  if (acpCustomAgent === true && acpVersionAffected) {
    invocationMultiplier *= SUBSCRIPTION_QUOTA_CONSTANTS.ACP_CUSTOM_AGENT_MULTIPLIER;
    invocationTags.push('acp_custom_agent_4x');
  }

  if (String(entrypoint || '').trim().toLowerCase() === 'sdk-cli') {
    invocationMultiplier *= SUBSCRIPTION_QUOTA_CONSTANTS.SDK_CLI_HEADLESS_MULTIPLIER;
    invocationTags.push('sdk_cli_1.8x_heuristic');
    isHeuristic = true;
  }

  const combinedQuotaMultiplier = Number((subscriptionQuotaWeightPerUsd * invocationMultiplier).toFixed(4));
  return {
    modelId: canonicalId,
    effort: effortTier,
    subscriptionQuotaWeightPerUsd,
    catalogEffortMultiplier,
    invocationMultiplier: Number(invocationMultiplier.toFixed(4)),
    combinedQuotaMultiplier,
    invocationTags,
    isHeuristic
  };
}

/**
 * Computes uncached-equivalent input units, estimated USD, and normalized quota burn for a single model call.
 */
export function valuateCall(call = {}) {
  const uncachedTokens = readNum(call, ['uncachedTokens', 'uncached', 'uncachedInputTokens', 'freshInputTokens', 'inputTokens', 'input_tokens']);
  const cachedTokens = readNum(call, ['cachedTokens', 'cacheRead', 'cacheReadTokens', 'cacheReadInputTokens', 'cache_read_input_tokens']);
  const write5mTokens = readNum(call, ['cacheWrite5mTokens', 'write5mTokens', 'cache_write_5m_tokens']);
  const write1hTokens = readNum(call, ['cacheWrite1hTokens', 'write1hTokens', 'cache_write_1h_tokens']);
  const genericWrite = readNum(call, ['cacheCreationTokens', 'cacheCreationInputTokens', 'cache_creation_input_tokens']);
  const remainingWrite = Math.max(0, genericWrite - (write5mTokens + write1hTokens));
  const effWrite5m = write5mTokens + (call.cacheTtlTier === '1h' ? 0 : remainingWrite);
  const effWrite1h = write1hTokens + (call.cacheTtlTier === '1h' ? remainingWrite : 0);
  const rawOutputTokens = readNum(call, ['outputTokens', 'output', 'output_tokens']);
  const thinkingTokens = readNum(call, ['thinkingTokens', 'thinking_tokens']);
  const promptTokens = Math.max(
    readNum(call, ['promptTokens', 'totalPromptTokens']),
    uncachedTokens + cachedTokens + effWrite5m + effWrite1h
  );
  const tsRaw = call.timestampMs ?? call.timestampSec ?? call.start ?? call.createdAt ?? call.t ?? null;
  const timestampMs = tsRaw !== null && tsRaw !== undefined ? toEpochMs(tsRaw, Date.now()) : Date.now();

  const card = resolveModelRateCard({
    model: call.model || call.modelId || call.rawModel || '',
    label: call.label || '',
    timestampMs,
    promptTokens,
    serviceTier: call.serviceTier || call.service_tier || 'standard',
    cwd: call.cwd ?? null,
    homeDir: call.homeDir ?? null
  });

  const includesThinking =
    call.outputIncludesThinking !== undefined
      ? Boolean(call.outputIncludesThinking)
      : card.outputIncludesThinking !== false;
  const outputTokens = includesThinking ? rawOutputTokens : rawOutputTokens + thinkingTokens;

  const quotaWeight = resolveSubscriptionQuotaWeight({
    model: call.model || call.modelId || call.rawModel || '',
    label: call.label || '',
    timestampMs,
    effort: call.effort || '',
    thinkingEffort: call.thinkingEffort || '',
    entrypoint: call.entrypoint || null,
    acpCustomAgent: Boolean(call.acpCustomAgent || call.acpAgent),
    clientVersion: call.clientVersion || null
  });

  const baseUncachedUnits = uncachedTokens;
  const cachedEquivalentUnits = cachedTokens * card.cachedReadWeight;
  // Cache writes are billed at a multiple of the base input rate (1.25x / 2x on Anthropic), so they
  // contribute their FULL base-input-equivalent weight, not just the premium above the input rate.
  const writeEquivalentUnits = card.unmappedModel || !card.inputPer1M
    ? effWrite5m * 1.25 + effWrite1h * 2.0
    : effWrite5m * (card.write5mPer1M / card.inputPer1M) +
      effWrite1h * (card.write1hPer1M / card.inputPer1M);
  const uncachedEquivalentInputUnits = baseUncachedUnits + cachedEquivalentUnits + writeEquivalentUnits;
  const catalogWeightedUnits = Number(
    ((uncachedEquivalentInputUnits / 1_000_000) * quotaWeight.catalogEffortMultiplier * quotaWeight.invocationMultiplier).toFixed(6)
  );

  if (card.unmappedModel || card.inputPer1M === null) {
    return {
      card,
      timestampMs,
      uncachedTokens,
      cachedTokens,
      write5mTokens: effWrite5m,
      write1hTokens: effWrite1h,
      outputTokens,
      thinkingTokens,
      outputIncludesThinking: includesThinking,
      promptTokens,
      uncachedEquivalentInputUnits,
      cachedEquivalentUnits,
      inputUncachedUsd: null,
      inputCachedReadUsd: null,
      cacheWriteTotalUsd: null,
      cacheWriteSurchargeUsd: null,
      outputUsd: null,
      totalEstimatedUsd: null,
      cliffSurchargeUsd: 0,
      quotaWeight,
      normalizedQuotaBurnUnits: null,
      catalogWeightedUnits
    };
  }

  const inputUncachedUsd = (uncachedTokens / 1_000_000) * card.inputPer1M;
  const inputCachedReadUsd = (cachedTokens / 1_000_000) * card.cachedReadPer1M;
  // Full cost of cache writes vs. the premium paid above the base input rate.
  const cacheWriteTotalUsd =
    (effWrite5m / 1_000_000) * card.write5mPer1M +
    (effWrite1h / 1_000_000) * card.write1hPer1M;
  const cacheWriteSurchargeUsd =
    (effWrite5m / 1_000_000) * Math.max(0, card.write5mPer1M - card.inputPer1M) +
    (effWrite1h / 1_000_000) * Math.max(0, card.write1hPer1M - card.inputPer1M);
  const outputUsd = (outputTokens / 1_000_000) * card.outputPer1M;
  const totalEstimatedUsd = inputUncachedUsd + inputCachedReadUsd + cacheWriteTotalUsd + outputUsd;
  const normalizedQuotaBurnUnits = Number((totalEstimatedUsd * quotaWeight.combinedQuotaMultiplier).toFixed(6));

  let cliffSurchargeUsd = 0;
  if (card.inLongContextCliff) {
    const baseTotal =
      (uncachedTokens / 1_000_000) * card.baseInputPer1M +
      (cachedTokens / 1_000_000) * card.baseCachedReadPer1M +
      (effWrite5m / 1_000_000) * card.baseWrite5mPer1M +
      (effWrite1h / 1_000_000) * card.baseWrite1hPer1M +
      (outputTokens / 1_000_000) * card.baseOutputPer1M;
    cliffSurchargeUsd = Math.max(0, totalEstimatedUsd - baseTotal);
  }

  return {
    card,
    timestampMs,
    uncachedTokens,
    cachedTokens,
    write5mTokens: effWrite5m,
    write1hTokens: effWrite1h,
    outputTokens,
    thinkingTokens,
    outputIncludesThinking: includesThinking,
    promptTokens,
    uncachedEquivalentInputUnits,
    cachedEquivalentUnits,
    inputUncachedUsd,
    inputCachedReadUsd,
    cacheWriteTotalUsd,
    cacheWriteSurchargeUsd,
    outputUsd,
    totalEstimatedUsd,
    cliffSurchargeUsd,
    quotaWeight,
    normalizedQuotaBurnUnits,
    catalogWeightedUnits
  };
}

/**
 * Aggregates valuation, model breakdown, quota-weighted burn, unmapped counts, and upcoming 14-day rate step-up alerts across a batch of calls.
 */
export function valuateBatch(calls = [], { nowMs = Date.now(), days = 7, entrypoint = null, acpCustomAgent = false, clientVersion = null, cwd = null, homeDir = null } = {}) {
  const byModelMap = new Map();
  const unmappedModels = new Set();
  const futureDeltaMap = new Map();
  const windowDays = Math.max(1, Number(days || 7));

  let inputUncachedUsd = 0;
  let inputCachedReadUsd = 0;
  let cacheWriteTotalUsd = 0;
  let cacheWriteSurchargeUsd = 0;
  let outputUsd = 0;
  let uncachedEquivalentInputUnits = 0;
  let cachedEquivalentInputUnits = 0;
  let unmappedModelCalls = 0;
  let totalNormalizedQuotaBurnUnitsRaw = 0;
  let totalCatalogWeightedUnits = 0;
  let sdkCliCalls = 0;
  let acpCustomAgentCalls = 0;

  for (const rawCall of calls) {
    const hydratedCall = rawCall && typeof rawCall === 'object'
      ? {
          ...rawCall,
          ...(rawCall.entrypoint === undefined && entrypoint !== null ? { entrypoint } : {}),
          ...(rawCall.acpCustomAgent === undefined && rawCall.acpAgent === undefined && acpCustomAgent ? { acpCustomAgent: true } : {}),
          ...(rawCall.clientVersion === undefined && clientVersion !== null ? { clientVersion } : {}),
          ...(rawCall.cwd === undefined && cwd !== null ? { cwd } : {}),
          ...(rawCall.homeDir === undefined && homeDir !== null ? { homeDir } : {})
        }
      : {};
    const val = valuateCall(hydratedCall);
    const { card, quotaWeight } = val;
    uncachedEquivalentInputUnits += val.uncachedEquivalentInputUnits;
    cachedEquivalentInputUnits += val.cachedEquivalentUnits;
    totalCatalogWeightedUnits += val.catalogWeightedUnits || 0;
    if (quotaWeight.invocationTags.includes('sdk_cli_1.8x_heuristic')) sdkCliCalls += 1;
    if (quotaWeight.invocationTags.includes('acp_custom_agent_4x')) acpCustomAgentCalls += 1;

    if (card.unmappedModel) {
      unmappedModelCalls += 1;
      unmappedModels.add(card.rawModel);
    } else {
      inputUncachedUsd += val.inputUncachedUsd;
      inputCachedReadUsd += val.inputCachedReadUsd;
      cacheWriteTotalUsd += val.cacheWriteTotalUsd;
      cacheWriteSurchargeUsd += val.cacheWriteSurchargeUsd;
      outputUsd += val.outputUsd;
      if (val.normalizedQuotaBurnUnits !== null) {
        totalNormalizedQuotaBurnUnitsRaw += val.normalizedQuotaBurnUnits;
      }
    }

    const row = byModelMap.get(card.modelId) || {
      modelId: card.modelId,
      rawModels: new Set(),
      calls: 0,
      cachedReadWeight: card.cachedReadWeight,
      subscriptionQuotaWeightPerUsd: quotaWeight.subscriptionQuotaWeightPerUsd,
      catalogEffortMultiplier: quotaWeight.catalogEffortMultiplier,
      uncachedTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      estimatedUsd: card.unmappedModel ? null : 0,
      normalizedQuotaBurnUnits: card.unmappedModel ? null : 0,
      unmappedModel: card.unmappedModel,
      hasLongContextCliff: card.hasLongContextCliff
    };
    if (card.rawModel) row.rawModels.add(card.rawModel);
    row.calls += 1;
    row.uncachedTokens += val.uncachedTokens;
    row.cachedTokens += val.cachedTokens;
    row.outputTokens += val.outputTokens;
    if (!card.unmappedModel && row.estimatedUsd !== null && val.totalEstimatedUsd !== null) {
      row.estimatedUsd += val.totalEstimatedUsd;
      if (row.normalizedQuotaBurnUnits !== null && val.normalizedQuotaBurnUnits !== null) {
        row.normalizedQuotaBurnUnits += val.normalizedQuotaBurnUnits;
      }
    }
    byModelMap.set(card.modelId, row);

    if (
      !card.unmappedModel &&
      card.upcomingChange &&
      Number.isFinite(card.upcomingChange.effectiveFromMs) &&
      card.upcomingChange.effectiveFromMs > nowMs &&
      card.upcomingChange.effectiveFromMs - nowMs <= UPCOMING_NOTICE_WINDOW_MS
    ) {
      const next = card.upcomingChange.nextRates;
      const postTotal =
        (val.uncachedTokens / 1_000_000) * next.inputPer1M +
        (val.cachedTokens / 1_000_000) * next.cachedReadPer1M +
        (val.write5mTokens / 1_000_000) * (next.write5mPer1M ?? next.inputPer1M) +
        (val.write1hTokens / 1_000_000) * (next.write1hPer1M ?? next.inputPer1M) +
        (val.outputTokens / 1_000_000) * next.outputPer1M;
      const deltaUsd = Math.max(0, postTotal - (val.totalEstimatedUsd || 0));
      const key = `${card.modelId}|${card.upcomingChange.effectiveFromUtc}`;
      const agg = futureDeltaMap.get(key) || {
        modelId: card.modelId,
        effectiveFromUtc: card.upcomingChange.effectiveFromUtc,
        multiplier: card.upcomingChange.multiplier,
        rawDeltaUsd: 0
      };
      agg.rawDeltaUsd += deltaUsd;
      futureDeltaMap.set(key, agg);
    }
  }

  const totalEstimatedUsd = Number((inputUncachedUsd + inputCachedReadUsd + cacheWriteTotalUsd + outputUsd).toFixed(2));
  const cachedShareOfInputSpendPct = uncachedEquivalentInputUnits > 0
    ? Number(((cachedEquivalentInputUnits / uncachedEquivalentInputUnits) * 100).toFixed(1))
    : 0;
  const uncachedShareOfInputSpendPct = uncachedEquivalentInputUnits > 0
    ? Number((100 - cachedShareOfInputSpendPct).toFixed(1))
    : 0;

  const byModel = [...byModelMap.values()]
    .map((m) => ({
      ...m,
      rawModels: [...m.rawModels].sort(),
      estimatedUsd: m.estimatedUsd === null ? null : Number(m.estimatedUsd.toFixed(2)),
      normalizedQuotaBurnUnits: m.normalizedQuotaBurnUnits === null ? null : Number(m.normalizedQuotaBurnUnits.toFixed(2))
    }))
    .sort((a, b) => (b.estimatedUsd ?? -1) - (a.estimatedUsd ?? -1) || b.calls - a.calls);

  const upcomingRateChanges = [...futureDeltaMap.values()]
    .filter((u) => u.rawDeltaUsd > 0)
    .map((u) => ({
      modelId: u.modelId,
      effectiveFromUtc: u.effectiveFromUtc,
      multiplier: u.multiplier,
      projectedWeeklyDeltaUsd: Number(((u.rawDeltaUsd / windowDays) * 7).toFixed(2))
    }))
    .sort((a, b) => b.projectedWeeklyDeltaUsd - a.projectedWeeklyDeltaUsd);

  const totalNormalizedQuotaBurnUnits = Number(totalNormalizedQuotaBurnUnitsRaw.toFixed(2));
  const effectiveQuotaMultiplier = totalEstimatedUsd > 0
    ? Number((totalNormalizedQuotaBurnUnitsRaw / totalEstimatedUsd).toFixed(2))
    : 1;
  const elevatedModels = byModel
    .filter((m) => (m.subscriptionQuotaWeightPerUsd || 1) > 1)
    .map((m) => m.modelId);
  const noteParts = [];
  if (elevatedModels.length > 0) {
    noteParts.push(`${elevatedModels.join(', ')} draw 3.0x shared 5h/weekly quota per API dollar vs Hydrogen 1.0x (#196351)`);
  }
  if (sdkCliCalls > 0) {
    noteParts.push(`headless sdk-cli (${sdkCliCalls} calls) applies ~1.8x 5h quota burn heuristic (#97074)`);
  }
  if (acpCustomAgentCalls > 0) {
    noteParts.push(`custom ACP --agent (${acpCustomAgentCalls} calls) applies 4.0x quota weight (#1890)`);
  }

  return {
    currency: 'USD',
    rateCardVersion: RATE_CARD_VERSION,
    totalEstimatedUsd,
    totalNormalizedQuotaBurnUnits,
    effectiveQuotaMultiplier,
    totalCatalogWeightedUnits: Number(totalCatalogWeightedUnits.toFixed(4)),
    inputUncachedUsd: Number(inputUncachedUsd.toFixed(2)),
    inputCachedReadUsd: Number(inputCachedReadUsd.toFixed(2)),
    cacheWriteTotalUsd: Number(cacheWriteTotalUsd.toFixed(2)),
    cacheWriteSurchargeUsd: Number(cacheWriteSurchargeUsd.toFixed(2)),
    outputUsd: Number(outputUsd.toFixed(2)),
    uncachedEquivalentInputUnits: Math.round(uncachedEquivalentInputUnits),
    cachedEquivalentInputUnits: Math.round(cachedEquivalentInputUnits),
    cachedShareOfInputSpendPct,
    uncachedShareOfInputSpendPct,
    unmappedModelCalls,
    unmappedModels: [...unmappedModels].sort(),
    upcomingRateChanges,
    quotaBurnSummary: {
      unit: 'quota-usd-equiv',
      totalNormalizedQuotaBurnUnits,
      effectiveQuotaMultiplier,
      hasElevatedMultiplier: elevatedModels.length > 0 || sdkCliCalls > 0 || acpCustomAgentCalls > 0,
      elevatedModels,
      sdkCliCalls,
      sdkCliHeuristicApplied: sdkCliCalls > 0,
      acpCustomAgentCalls,
      acpCustomAgentApplied: acpCustomAgentCalls > 0,
      coachingNote: noteParts.length > 0 ? noteParts.join('; ') : null
    },
    byModel
  };
}

export default {
  RATE_CARD_VERSION,
  DEFAULT_UNMAPPED_CACHED_WEIGHT,
  SUBSCRIPTION_QUOTA_CONSTANTS,
  CATALOG_QUOTA_MULTIPLIERS,
  RATE_CARD_MODELS,
  MODEL_REROUTES,
  resolveScheduledReroute,
  inferEffortTier,
  resolveSubscriptionQuotaWeight,
  resolveModelRateCard,
  valuateCall,
  valuateBatch
};
