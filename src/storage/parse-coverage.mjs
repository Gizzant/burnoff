/**
 * @file src/storage/parse-coverage.mjs
 * Tracks transcript parse coverage (recognized vs unrecognized lines, client versions,
 * unknown entry types, and unknown top-level field shape names — never field values).
 */

export const CLAUDE_KNOWN_TYPES = new Set([
  'user',
  'assistant',
  'system',
  'summary',
  'progress',
  'file-history-snapshot',
  'queue-operation',
  'api-request-shape',
  'tools-used',
  'permission-mode',
  'custom-title',
  'agent-name',
  'pr-link',
  'result'
]);

export const CLAUDE_KNOWN_FIELDS = new Set([
  'type',
  'subtype',
  'uuid',
  'id',
  'parentUuid',
  'leafUuid',
  'timestamp',
  'createdAt',
  'created_at',
  'message',
  'usage',
  'content',
  'role',
  'model',
  'cwd',
  'workspacePath',
  'sessionId',
  'session_id',
  'version',
  'claudeCodeVersion',
  'clientVersion',
  'gitBranch',
  'branch',
  'entrypoint',
  'isSidechain',
  'isCompactSummary',
  'isCompactionBoundary',
  'isMeta',
  'toolUseResult',
  'snapshot',
  'files',
  'tools',
  'shapeHash',
  'compactMetadata',
  'speed',
  'serviceTier',
  'stopReason',
  'stop_reason',
  'requestedModel',
  'fallbackCredit',
  'promptCacheRequested',
  'requestId',
  'messageId',
  'message_id',
  'tool_calls',
  'cache_creation',
  'cache_creation_input_tokens',
  'output_tokens',
  'costUSD',
  'durationMs',
  'slug',
  'userType',
  'thinkingMetadata',
  'todos'
]);

export const ANTIGRAVITY_KNOWN_TYPES = new Set([
  'USER_INPUT',
  'PLANNER_RESPONSE',
  'CHECKPOINT',
  'GENERIC',
  'SYSTEM',
  'TOOL_RESULT',
  'ERROR'
]);

export const ANTIGRAVITY_KNOWN_FIELDS = new Set([
  'step_index',
  'type',
  'content',
  'model',
  'input_tokens',
  'inputTokens',
  'cache_read_tokens',
  'cacheReadTokens',
  'output_tokens',
  'outputTokens',
  'thinking_tokens',
  'thinkingTokens',
  'thoughtsTokenCount',
  'thoughts_token_count',
  'usageMetadata',
  'usage',
  'tool_calls',
  'toolCalls',
  'created_at',
  'createdAt',
  'finished_at',
  'finishedAt',
  'completedAt',
  'duration_ms',
  'durationMs',
  'ttft_ms',
  'ttftMs',
  'cwd',
  'workspacePath',
  'workspacePaths',
  'clientVersion',
  'client_version',
  'version',
  'appVersion',
  'antigravityVersion',
  'plannerResponse',
  'role',
  'status',
  'truncated_fields'
]);

function describeValueShape(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function extractClientVersionFromEntry(entry) {
  for (const key of [
    'claudeCodeVersion',
    'antigravityVersion',
    'clientVersion',
    'client_version',
    'appVersion',
    'version'
  ]) {
    const val = entry?.[key];
    if (typeof val === 'string' && val.trim() && /\d+\.\d+/.test(val)) {
      return val.trim();
    }
  }
  return null;
}

/**
 * Checks whether a parsed Claude Code transcript entry matches a known record shape.
 * @param {Record<string, any>} entry
 */
export function isRecognizedClaudeEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  if (typeof entry.type === 'string' && CLAUDE_KNOWN_TYPES.has(entry.type)) return true;
  if (entry.message && typeof entry.message === 'object') return true;
  if (entry.usage && typeof entry.usage === 'object') return true;
  if (typeof entry.role === 'string' && entry.role.trim()) return true;
  if (typeof entry.leafUuid === 'string' && entry.leafUuid.trim()) return true;
  return false;
}

/**
 * Checks whether a parsed Antigravity transcript entry matches a known record shape.
 * @param {Record<string, any>} entry
 */
export function isRecognizedAntigravityEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  if (typeof entry.type === 'string' && ANTIGRAVITY_KNOWN_TYPES.has(entry.type)) return true;
  if (typeof entry.step_index === 'number' && entry.plannerResponse && typeof entry.plannerResponse === 'object') {
    return true;
  }
  return false;
}

/**
 * Creates a mutable line/field coverage tracker for transcript parsers.
 * @param {{ client: string, knownTypes?: Set<string>, knownFields?: Set<string> }} options
 */
export function createParseCoverageTracker({ client, knownTypes = new Set(), knownFields = new Set() }) {
  return {
    client: String(client || 'unknown'),
    knownTypes,
    knownFields,
    totalLines: 0,
    recognizedLines: 0,
    unrecognizedLines: 0,
    clientVersion: /** @type {string | null} */ (null),
    unknownTypes: /** @type {Map<string, number>} */ (new Map()),
    unknownFields: /** @type {Map<string, Set<string>>} */ (new Map())
  };
}

/**
 * Records an unrecognized raw line (e.g., invalid JSON or non-object JSON).
 * @param {ReturnType<typeof createParseCoverageTracker>} tracker
 * @param {string} [kind]
 */
export function recordUnrecognizedLine(tracker, kind = 'invalid_json') {
  tracker.totalLines += 1;
  tracker.unrecognizedLines += 1;
  tracker.unknownTypes.set(kind, (tracker.unknownTypes.get(kind) || 0) + 1);
}

/**
 * Records a parsed JSON entry against known types and top-level fields (shapes only).
 * @param {ReturnType<typeof createParseCoverageTracker>} tracker
 * @param {Record<string, any>} entry
 * @param {{ recognized: boolean }} options
 */
export function recordParsedEntryCoverage(tracker, entry, { recognized }) {
  tracker.totalLines += 1;
  if (!tracker.clientVersion) {
    const ver = extractClientVersionFromEntry(entry);
    if (ver) tracker.clientVersion = ver;
  }
  if (recognized) {
    tracker.recognizedLines += 1;
  } else {
    tracker.unrecognizedLines += 1;
    const t = typeof entry.type === 'string' && entry.type.trim() ? entry.type.trim() : '(missing_type)';
    if (!tracker.knownTypes.has(t)) {
      tracker.unknownTypes.set(t, (tracker.unknownTypes.get(t) || 0) + 1);
    }
  }
  for (const [key, val] of Object.entries(entry)) {
    if (tracker.knownFields.has(key)) continue;
    let shapes = tracker.unknownFields.get(key);
    if (!shapes) {
      shapes = new Set();
      tracker.unknownFields.set(key, shapes);
    }
    shapes.add(describeValueShape(val));
  }
}

/**
 * Converts a tracker into a plain JSON-serializable parse coverage summary.
 * @param {ReturnType<typeof createParseCoverageTracker>} tracker
 */
export function finalizeParseCoverage(tracker) {
  const unrecognizedPct =
    tracker.totalLines > 0 ? Number(((tracker.unrecognizedLines / tracker.totalLines) * 100).toFixed(2)) : 0;
  /** @type {Record<string, number>} */
  const unknownTypes = {};
  for (const [k, v] of [...tracker.unknownTypes.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
    unknownTypes[k] = v;
  }
  /** @type {Record<string, string[]>} */
  const unknownFields = {};
  for (const [k, set] of [...tracker.unknownFields.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    unknownFields[k] = [...set].sort();
  }
  return {
    client: tracker.client,
    clientVersion: tracker.clientVersion,
    totalLines: tracker.totalLines,
    recognizedLines: tracker.recognizedLines,
    unrecognizedLines: tracker.unrecognizedLines,
    unrecognizedPct,
    unreliableCost: unrecognizedPct > 1,
    unknownTypes,
    unknownFields
  };
}

/**
 * Merges multiple finalized parse coverage reports into an aggregate summary.
 * @param {any[]} list
 */
export function mergeParseCoverage(list = []) {
  let totalLines = 0;
  let recognizedLines = 0;
  let unrecognizedLines = 0;
  /** @type {Record<string, number>} */
  const unknownTypes = {};
  /** @type {Map<string, Set<string>>} */
  const unknownFieldSets = new Map();
  /** @type {Record<string, { totalLines: number, recognizedLines: number, unrecognizedLines: number, unrecognizedPct: number, clientVersion: string | null }>} */
  const byClient = {};

  for (const cov of list) {
    if (!cov || typeof cov !== 'object') continue;
    const tLines = Number(cov.totalLines || 0);
    const rLines = Number(cov.recognizedLines || 0);
    const uLines = Number(cov.unrecognizedLines || 0);
    totalLines += tLines;
    recognizedLines += rLines;
    unrecognizedLines += uLines;

    const cKey = String(cov.client || 'unknown');
    if (!byClient[cKey]) {
      byClient[cKey] = {
        totalLines: 0,
        recognizedLines: 0,
        unrecognizedLines: 0,
        unrecognizedPct: 0,
        clientVersion: cov.clientVersion || null
      };
    }
    byClient[cKey].totalLines += tLines;
    byClient[cKey].recognizedLines += rLines;
    byClient[cKey].unrecognizedLines += uLines;
    if (!byClient[cKey].clientVersion && cov.clientVersion) {
      byClient[cKey].clientVersion = cov.clientVersion;
    }

    for (const [k, cnt] of Object.entries(cov.unknownTypes || {})) {
      unknownTypes[k] = (unknownTypes[k] || 0) + Number(cnt || 0);
    }
    for (const [k, shapes] of Object.entries(cov.unknownFields || {})) {
      let set = unknownFieldSets.get(k);
      if (!set) {
        set = new Set();
        unknownFieldSets.set(k, set);
      }
      if (Array.isArray(shapes)) {
        for (const s of shapes) set.add(String(s));
      }
    }
  }

  for (const c of Object.values(byClient)) {
    c.unrecognizedPct = c.totalLines > 0 ? Number(((c.unrecognizedLines / c.totalLines) * 100).toFixed(2)) : 0;
  }

  const unrecognizedPct = totalLines > 0 ? Number(((unrecognizedLines / totalLines) * 100).toFixed(2)) : 0;
  /** @type {Record<string, string[]>} */
  const unknownFields = {};
  for (const [k, set] of [...unknownFieldSets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    unknownFields[k] = [...set].sort();
  }

  return {
    totalLines,
    recognizedLines,
    unrecognizedLines,
    unrecognizedPct,
    unreliableCost: unrecognizedPct > 1,
    byClient,
    unknownTypes,
    unknownFields
  };
}
