/**
 * @file src/config/mode.mjs
 * Pure mode-dial normalization and precedence resolution (`off` | `coach` | `auto`).
 * Zero I/O and zero imports outside Node/config so hooks and CLI share one source of truth.
 */

/** @type {readonly ('off' | 'coach' | 'auto')[]} */
export const VALID_MODES = Object.freeze(['off', 'coach', 'auto']);

/**
 * Normalizes a raw mode input into `{ valid, empty, value, raw? }`.
 * @param {unknown} raw
 * @returns {{ valid: boolean, empty: boolean, value: 'off' | 'coach' | 'auto' | null, raw?: string }}
 */
export function normalizeModeValue(raw) {
  if (raw === undefined || raw === null) {
    return { valid: false, empty: true, value: null };
  }
  const trimmed = String(raw).trim();
  if (!trimmed) {
    return { valid: false, empty: true, value: null };
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'off' || lower === 'coach' || lower === 'auto') {
    return { valid: true, empty: false, value: lower };
  }
  return { valid: false, empty: false, value: null, raw: trimmed };
}

function extractOverrideRaw(snoozeDoc) {
  if (!snoozeDoc || typeof snoozeDoc !== 'object') return null;
  const ov = snoozeDoc.modeOverride;
  if (ov && typeof ov === 'object' && !Array.isArray(ov)) {
    return /** @type {Record<string, unknown>} */ (ov).mode;
  }
  return ov;
}

/**
 * Resolves the effective Burnoff mode (`off` | `coach` | `auto`) without performing any disk I/O.
 * Precedence: `BURNOFF_MODE` env > workspace `snoozeDoc.modeOverride` > `.burnoff.yaml` `mode` > default
 * (`coach` when no policy file exists; `auto` for legacy policy files lacking `mode` per D1).
 *
 * @param {{
 *   policy?: { exists?: boolean, mode?: unknown, invalidModeValue?: string | null } | null,
 *   snoozeDoc?: { modeOverride?: unknown } | null,
 *   env?: Record<string, string | undefined>
 * }} [params]
 * @returns {{
 *   mode: 'off' | 'coach' | 'auto',
 *   source: 'env' | 'workspace_override' | 'policy' | 'default_legacy_policy' | 'default',
 *   invalid: Array<{ source: string, value: string }>
 * }}
 */
export function resolveEffectiveMode({ policy = null, snoozeDoc = null, env = undefined } = {}) {
  const activeEnv = env !== undefined ? env : globalThis.process?.env || {};
  /** @type {Array<{ source: string, value: string }>} */
  const invalid = [];
  /** @type {Array<['env' | 'workspace_override' | 'policy', unknown]>} */
  const candidates = [
    ['env', activeEnv?.BURNOFF_MODE],
    ['workspace_override', extractOverrideRaw(snoozeDoc)],
    ['policy', policy?.invalidModeValue ?? policy?.mode]
  ];

  /** @type {{ mode: 'off' | 'coach' | 'auto', source: 'env' | 'workspace_override' | 'policy' } | null} */
  let winner = null;
  for (const [source, rawVal] of candidates) {
    const norm = normalizeModeValue(rawVal);
    if (!norm.empty && !norm.valid) {
      invalid.push({ source, value: norm.raw || '' });
    } else if (!winner && norm.valid && norm.value) {
      winner = { mode: norm.value, source };
    }
  }

  if (winner) return { ...winner, invalid };
  if (policy?.exists === true) {
    return { mode: 'auto', source: 'default_legacy_policy', invalid };
  }
  return { mode: 'coach', source: 'default', invalid };
}

export default {
  VALID_MODES,
  normalizeModeValue,
  resolveEffectiveMode
};
