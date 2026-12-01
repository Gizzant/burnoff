/**
 * @file src/clients/detect.mjs
 * Client detection and normalization dispatcher for Burnoff hook adapters.
 */

import claudeCodeAdapter from './claude-code.mjs';
import antigravityAdapter from './antigravity.mjs';

function parseClientName(raw) {
  const s = String(raw || '')
    .trim()
    .toLowerCase();
  if (!s) return '';
  if (s === 'antigravity' || s === 'ag') return 'antigravity';
  if (s === 'claude' || s === 'claude-code' || s === 'claudecode') return 'claude-code';
  return '';
}

/**
 * Detects the active host client (`'antigravity'` or `'claude-code'`) from `options.client`,
 * `BURNOFF_CLIENT` environment variable, or payload shape.
 */
export function detectClient(payload = {}, options = {}) {
  const explicit = parseClientName(options?.client);
  if (explicit) return explicit;

  if (payload && payload.__canonical === true && payload.client) {
    const fromCanonical = parseClientName(payload.client);
    if (fromCanonical) return fromCanonical;
  }

  const envClient = parseClientName(globalThis.process?.env?.BURNOFF_CLIENT);
  if (envClient) return envClient;

  if (antigravityAdapter.detect(payload)) {
    return antigravityAdapter.CLIENT_ID;
  }
  return claudeCodeAdapter.CLIENT_ID;
}

/**
 * Returns the adapter module matching a client name or raw hook payload.
 */
export function getClientAdapter(clientOrPayload = {}, options = {}) {
  const client =
    typeof clientOrPayload === 'string'
      ? parseClientName(clientOrPayload) || claudeCodeAdapter.CLIENT_ID
      : detectClient(clientOrPayload, options);
  return client === antigravityAdapter.CLIENT_ID ? antigravityAdapter : claudeCodeAdapter;
}

/**
 * Detects the host client and normalizes a raw `stdin` hook payload into `CanonicalEvent`.
 */
export function normalizeHookEvent(payload = {}, options = {}) {
  const client = detectClient(payload, options);
  const adapter = getClientAdapter(client);
  const canonical = adapter.normalize(payload, options);
  return { client, adapter, canonical };
}

export default {
  detectClient,
  getClientAdapter,
  normalizeHookEvent
};
