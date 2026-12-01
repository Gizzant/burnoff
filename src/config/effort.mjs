/**
 * @file src/config/effort.mjs
 * Shared reasoning-effort normalization and cache-safety helpers (zero imports besides `node:fs`
 * so every guard and client adapter can depend on it without cycles).
 *
 * Claude Code sends `effort` as an object (`{ level: "max" }`), while older/other clients send
 * plain strings; `String(obj)` would coerce the former to `"[object object]"` and silently blind
 * `BO-MOD-01`, `BO-MOD-02`, and `BO-THK-01`.
 */

import fs from 'node:fs';
import { debugConfigSuppressed } from './paths.mjs';

const BAD_EFFORT_LITERAL = '[object object]';
const TRANSCRIPT_TAIL_BYTES = 65_536;
const TRUTHY_ENV_RE = /^(?:1|true|yes|on)$/i;
const THIRD_PARTY_PROVIDER_ENV_KEYS = Object.freeze([
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY'
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Normalizes one effort candidate: non-empty strings and `{ level: string }` objects resolve to a
 * trimmed lowercase level; any other type is treated as missing (`''`), never stringified.
 */
export function normalizeEffortCandidate(candidate) {
  let raw = candidate;
  if (isPlainObject(raw)) raw = raw.level;
  if (typeof raw !== 'string') return '';
  const level = raw.trim().toLowerCase();
  if (!level || level === BAD_EFFORT_LITERAL) return '';
  return level;
}

/**
 * Best-effort bounded tail scan of a Claude Code JSONL transcript for the last recorded effort.
 */
export function readLastEffortFromTranscript(transcriptPath = '') {
  const filePath = String(transcriptPath || '').trim();
  if (!filePath) return '';
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const { size } = fs.fstatSync(fd);
    if (!(size > 0)) return '';
    const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const tail = buf.toString('utf8');
    const re =
      /"(?:effort|reasoning_effort|reasoningEffort|effortLevel)"\s*:\s*(?:"([A-Za-z]+)"|\{\s*"level"\s*:\s*"([A-Za-z]+)")/g;
    let last = '';
    for (const m of tail.matchAll(re)) {
      const level = normalizeEffortCandidate(m[1] || m[2]);
      if (level) last = level;
    }
    return last;
  } catch (err) {
    debugConfigSuppressed('effort:readLastEffortFromTranscript', err);
    return '';
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        debugConfigSuppressed('effort:closeTranscriptFd', closeErr);
      }
    }
  }
}

/**
 * Resolves the active reasoning-effort level from a hook payload.
 *
 * Order: `options.explicitEffort`, `payload.effort`, `payload.reasoning_effort`,
 * `payload.reasoningEffort`, `payload.thinking_level`, `payload.thinkingLevel`,
 * `payload.model.effort`, `options.effort`; then `$CLAUDE_EFFORT` (needed on `UserPromptSubmit`,
 * where Claude Code omits the effort object); then `options.priorEffort` and the transcript tail.
 * @param {Record<string, any>} [payload]
 * @param {Record<string, any>} [options]
 */
export function resolveEffortLevel(payload = {}, options = {}) {
  /** @type {Record<string, any>} */
  const src = payload && typeof payload === 'object' ? payload : {};
  /** @type {Record<string, any>} */
  const opts = options && typeof options === 'object' ? options : {};
  const candidates = [
    opts.explicitEffort,
    src.effort,
    src.reasoning_effort,
    src.reasoningEffort,
    src.thinking_level,
    src.thinkingLevel,
    isPlainObject(src.model) ? src.model.effort : undefined,
    opts.effort
  ];
  for (const candidate of candidates) {
    const level = normalizeEffortCandidate(candidate);
    if (level) return level;
  }

  const env = isPlainObject(opts.env) ? opts.env : globalThis.process?.env || {};
  const envLevel = normalizeEffortCandidate(env.CLAUDE_EFFORT);
  if (envLevel) return envLevel;

  const priorLevel = normalizeEffortCandidate(opts.priorEffort);
  if (priorLevel) return priorLevel;

  const transcriptPath = opts.transcriptPath || src.transcript_path || src.transcriptPath;
  return transcriptPath ? readLastEffortFromTranscript(transcriptPath) : '';
}

function isThirdPartyProviderActive(env, provider, rawModel) {
  if (/^(?:bedrock|vertex|foundry)$/i.test(String(provider || '').trim())) return true;
  if (/^(?:bedrock|vertex|foundry)[:/]/i.test(rawModel)) return true;
  // Native Bedrock ids (`anthropic.claude-*`, `us.anthropic.claude-*`) never run on first-party API.
  if (/^(?:[a-z]{2}\.)?anthropic\.claude/i.test(rawModel)) return true;
  return THIRD_PARTY_PROVIDER_ENV_KEYS.some((key) => TRUTHY_ENV_RE.test(String(env?.[key] ?? '').trim()));
}

/**
 * Returns `true` only when a mid-session effort change keeps the prompt cache warm: 5.5-generation
 * Anthropic models and `fable-5.1+` on first-party API/subscription. Bedrock/Vertex/Foundry, 4.x,
 * OpenAI, Gemini, and unknown models return `false`.
 * @param {{ model?: string, env?: Record<string, any>, provider?: string }} [options]
 */
export function effortChangePreservesCache({ model = '', env, provider = '' } = {}) {
  const activeEnv = isPlainObject(env) ? env : globalThis.process?.env || {};
  const rawModel = String(model || '')
    .trim()
    .toLowerCase();
  if (!rawModel) return false;
  if (TRUTHY_ENV_RE.test(String(activeEnv?.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS ?? '').trim())) {
    return false;
  }
  if (isThirdPartyProviderActive(activeEnv, provider, rawModel)) return false;
  if (/(?:^|[^a-z])(?:opus|sonnet|haiku)-5[-.]5(?!\d)/.test(rawModel)) return true;
  if (/(?:^|[^a-z])fable-(?:5[-.](?:[1-9]\d*)|(?:[6-9]|[1-9]\d+)(?:[-.]\d+)*)(?!\d)/.test(rawModel)) {
    return true;
  }
  return false;
}

export default {
  normalizeEffortCandidate,
  readLastEffortFromTranscript,
  resolveEffortLevel,
  effortChangePreservesCache
};
