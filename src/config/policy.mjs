import fs from 'node:fs';
import path from 'node:path';
import { debugConfigSuppressed } from './paths.mjs';
import { normalizeModeValue } from './mode.mjs';

export const DEFAULT_POLICY = Object.freeze({
  mode: /** @type {'off' | 'coach' | 'auto' | null} */ (null),
  preset: /** @type {'core' | 'all'} */ ('all'),
  guards: Object.freeze({
    mode: 'guard',
    safety: /** @type {'off' | 'on'} */ ('off'),
    det01Enabled: true,
    det02Enabled: true,
    det04Enabled: true,
    det04Threshold: 3,
    secretAllow: Object.freeze([]),
    strictTestIntegrity: false,
    scopeLockEnabled: true,
    subagentFanoutEnabled: true,
    subagentFanoutAction: 'advisory',
    subagentMaxBurstCount: 4,
    subagentBurstWindowSec: 60,
    subagentMaxPromptChars: 8000,
    det07Enabled: true,
    det07Action: 'ask',
    det07ReadBypassMaxBytes: 16384,
    det07ReadBypassMaxLines: 250,
    det08Enabled: true,
    det08Action: 'ask',
    det08CheckTestSkip: true,
    det08CheckEmptyCatch: true,
    det09Enabled: true,
    det09Action: 'advisory',
    det09MaxEditsPerFile: 5,
    det09WindowSec: 300,
    det10Enabled: true,
    fullFileRewriteAction: 'ask',
    promptCoachEnabled: false,
    blindMultiFileEditAction: 'ask',
    modelSwitchAction: 'allow',
    modelSwitchWarmMinTokens: 10000,
    cacheTtlTier: '5m',
    inspectReadOnlyTools: false,
    det08CheckAssertionDrop: true,
    det08AssertionDropAction: 'advisory',
    preCliffEnabled: true,
    preCliffWarnRatio: 0.9,
    subagentPrefixCheckEnabled: true,
    subagentPrefixMinSharedChars: 64,
    openaiTpmWarnThreshold: 150000,
    openaiMaxBurstCount: 2,
    thinkingSpendWarnShare: 0.45,
    thinkingTokensTurnWarn: 4000,
    fireLog: 'on'
  }),
  readClamp: Object.freeze({
    enabled: true,
    maxLines: 250,
    maxBytes: 16384,
    markdownMaxLines: 500,
    markdownMaxBytes: 49152,
    neverClampCodeOffCliff: true,
    neverClampExt: Object.freeze([]),
    headProbeMaxBytes: 8388608,
    codeRealizationDiscount: 0.27
  }),
  postTool: Object.freeze({
    fts5Enabled: true,
    minBytesToCompress: 6144,
    retentionDays: 30,
    outputMode: 'replace',
    webFetchMaxTokens: 4000,
    autoFormatOnSave: 'advisory'
  }),
  ciBudgetGate: Object.freeze({
    maxPrCostUsd: 15,
    maxPrTokens: 1_500_000,
    maxCacheMissRatio: 0.5,
    maxWasteRatio: 0.35,
    wasteRatioBasis: 'actionable',
    excludeUpstreamBugHeuristics: false,
    maxRing0Violations: 0,
    maxPrQuotaUnits: null,
    quotaGateMode: 'warn',
    mode: 'advisory',
    failOnMissingTranscripts: false,
    unknownModelRateUsdPer1M: null,
    maxUnattributedPct: 20,
    perUserDailyUsd: /** @type {number | null} */ (null),
    teamWeeklyUsd: /** @type {number | null} */ (null),
    perUserDailyTokens: /** @type {number | null} */ (null),
    teamWeeklyTokens: /** @type {number | null} */ (null),
    maxReconciliationGapPct: 25
  }),
  pricing: Object.freeze({
    overrides: /** @type {Record<string, any>} */ (Object.freeze({}))
  }),
  budget: Object.freeze({
    maxSessionUsd: /** @type {number | null} */ (null),
    maxSessionTokens: /** @type {number | null} */ (null),
    maxDailyUsd: /** @type {number | null} */ (null),
    maxDailyTokens: /** @type {number | null} */ (null),
    perUserDailyTokens: /** @type {number | null} */ (null),
    teamWeeklyTokens: /** @type {number | null} */ (null),
    perUserDailyUsd: /** @type {number | null} */ (null),
    teamWeeklyUsd: /** @type {number | null} */ (null),
    warnAtRatio: 0.8
  })
});

export const KNOWN_CI_BUDGET_GATE_KEYS = Object.freeze(
  new Set([...Object.keys(DEFAULT_POLICY.ciBudgetGate), 'minCacheHitPct', 'maxWasteRatioPct', 'strict'])
);

export const KNOWN_POLICY_TOP_KEYS = Object.freeze(
  new Set(['mode', 'preset', 'guards', 'readClamp', 'postTool', 'ciBudgetGate', 'pricing', 'budget'])
);

const KNOWN_SECTION_KEYS = Object.freeze({
  guards: new Set([
    ...Object.keys(DEFAULT_POLICY.guards),
    'preset',
    'scopeLockStrictDeny',
    'scopeLockTtlMs',
    'promptGuardPersist',
    'truncationLoopMinStreak',
    'sightseeingClampEnabled'
  ]),
  readClamp: new Set(Object.keys(DEFAULT_POLICY.readClamp)),
  postTool: new Set(Object.keys(DEFAULT_POLICY.postTool)),
  ciBudgetGate: KNOWN_CI_BUDGET_GATE_KEYS,
  pricing: new Set(Object.keys(DEFAULT_POLICY.pricing)),
  budget: new Set(Object.keys(DEFAULT_POLICY.budget))
});

/**
 * Collects unknown top-level and section keys from a parsed policy object for non-CI diagnostics.
 * @param {any} parsed
 * @returns {string[]}
 */
export function collectUnknownPolicyKeys(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const unknown = [];
  for (const [topKey, topVal] of Object.entries(parsed)) {
    if (!KNOWN_POLICY_TOP_KEYS.has(topKey)) {
      unknown.push(topKey);
      continue;
    }
    const allowedSubKeys = KNOWN_SECTION_KEYS[topKey];
    if (allowedSubKeys && topVal && typeof topVal === 'object' && !Array.isArray(topVal)) {
      for (const subKey of Object.keys(topVal)) {
        if (!allowedSubKeys.has(subKey)) {
          unknown.push(`${topKey}.${subKey}`);
        }
      }
    }
  }
  return unknown;
}

function cloneDefaultPolicy() {
  return {
    mode: DEFAULT_POLICY.mode,
    preset: DEFAULT_POLICY.preset,
    guards: {
      ...DEFAULT_POLICY.guards,
      secretAllow: [...DEFAULT_POLICY.guards.secretAllow]
    },
    readClamp: {
      ...DEFAULT_POLICY.readClamp,
      neverClampExt: [...DEFAULT_POLICY.readClamp.neverClampExt]
    },
    postTool: { ...DEFAULT_POLICY.postTool },
    ciBudgetGate: { ...DEFAULT_POLICY.ciBudgetGate },
    pricing: { overrides: {} },
    budget: { ...DEFAULT_POLICY.budget }
  };
}

function stripInlineComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (ch === '\\' && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i += 1;
          continue;
        }
        inSingle = false;
      }
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

/** Splits an inline YAML flow list or map body on top-level commas outside quotes and brackets. */
function splitInlineYamlFlow(inner) {
  const parts = [];
  let cur = '';
  let quote = null;
  let braceDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        cur += inner[++i];
      } else if (ch === quote) {
        if (quote === "'" && inner[i + 1] === "'") {
          cur += inner[++i];
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '{') {
      braceDepth += 1;
      cur += ch;
    } else if (ch === '}') {
      if (braceDepth === 0) {
        throw new SyntaxError('Invalid YAML flow value: unmatched "}"');
      }
      braceDepth -= 1;
      cur += ch;
    } else if (ch === '[') {
      bracketDepth += 1;
      cur += ch;
    } else if (ch === ']') {
      if (bracketDepth === 0) {
        throw new SyntaxError('Invalid YAML flow value: unmatched "]"');
      }
      bracketDepth -= 1;
      cur += ch;
    } else if (ch === ',' && braceDepth === 0 && bracketDepth === 0) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (quote || braceDepth !== 0 || bracketDepth !== 0) {
    throw new SyntaxError('Invalid YAML flow value: unterminated quote or delimiter');
  }
  parts.push(cur);
  return parts;
}

function findTopLevelColon(entry) {
  let quote = null;
  let braceDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < entry.length; i++) {
    const ch = entry[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < entry.length) {
        i += 1;
      } else if (ch === quote) {
        if (quote === "'" && entry[i + 1] === "'") {
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === ':' && braceDepth === 0 && bracketDepth === 0) {
      return i;
    }
  }
  return -1;
}

function parseScalar(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return JSON.parse(s);
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (/^[|>](?:[+-]?\d*)?$/.test(s)) {
    throw new SyntaxError(`Unsupported YAML block scalar indicator "${s}" (use inline strings or JSON)`);
  }
  if (/^[&*!]\S*/.test(s)) {
    throw new SyntaxError(`Unsupported YAML anchor, alias, or tag "${s}"`);
  }
  const lower = s.toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  if (lower === 'null' || s === '~') return null;
  if (/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(s)) return Number(s);
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    const parts = splitInlineYamlFlow(inner);
    if (parts.length > 1 && !parts[parts.length - 1].trim()) parts.pop();
    return parts.map((part) => parseScalar(part));
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return {};
    const entries = splitInlineYamlFlow(inner);
    if (entries.length > 1 && !entries[entries.length - 1].trim()) entries.pop();
    const out = {};
    for (const rawEntry of entries) {
      const entry = rawEntry.trim();
      const colonIdx = findTopLevelColon(entry);
      if (colonIdx === -1) {
        throw new SyntaxError(`Invalid YAML flow mapping entry "${entry}" (missing ':')`);
      }
      const rawKey = entry.slice(0, colonIdx).trim();
      const rawVal = entry.slice(colonIdx + 1).trim();
      const key =
        (rawKey.startsWith('"') && rawKey.endsWith('"') && rawKey.length >= 2) ||
        (rawKey.startsWith("'") && rawKey.endsWith("'") && rawKey.length >= 2)
          ? String(parseScalar(rawKey))
          : rawKey;
      if (!key) {
        throw new SyntaxError('Invalid YAML flow mapping empty key');
      }
      out[key] = rawVal === '' ? null : parseScalar(rawVal);
    }
    return out;
  }
  return s;
}

/**
 * Zero-dependency YAML subset parser with automatic JSON fallback.
 * Supports nested maps via indentation, inline flow maps `{ k: v }`, scalars (bool/number/string/null),
 * inline lists `[a, b]`, document markers (`---`, `...`), and block lists (`- item`).
 */
export function parseSimpleYaml(text = '') {
  const trimmed = String(text || '').trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return JSON.parse(trimmed);
  }

  const lines = trimmed.split(/\r?\n/);
  const root = {};
  // Stack entries track { indent, container, pendingKey, parentObj }
  const stack = [{ indent: -1, container: root }];

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = stripInlineComment(lines[idx]);
    if (!rawLine.trim()) continue;
    if (/^\t|^ *\t/.test(rawLine)) {
      throw new SyntaxError(`Invalid YAML tab indentation at line ${idx + 1}`);
    }
    const indent = rawLine.match(/^ */)[0].length;
    const content = rawLine.trim();
    if (content === '---' || content === '...') continue;

    const isListItem = content === '-' || content.startsWith('- ');
    while (stack.length > 1) {
      const candidate = stack[stack.length - 1];
      if (indent < candidate.indent) {
        stack.pop();
      } else if (indent === candidate.indent && !(isListItem && candidate.isArray)) {
        // A same-indent sibling closes the container, except zero-indent list items of an open list.
        stack.pop();
      } else {
        break;
      }
    }
    const top = stack[stack.length - 1];

    if (isListItem) {
      const itemText = content.slice(2).trim();
      if (!Array.isArray(top.container)) {
        throw new SyntaxError(`Unexpected YAML list item at line ${idx + 1}`);
      }
      top.container.push(parseScalar(itemText));
      continue;
    }

    const colonIdx = findTopLevelColon(content);
    if (colonIdx === -1) {
      throw new SyntaxError(`Invalid YAML syntax (missing ':') at line ${idx + 1}`);
    }

    const rawKey = content.slice(0, colonIdx).trim();
    const key =
      (rawKey.startsWith('"') && rawKey.endsWith('"') && rawKey.length >= 2) ||
      (rawKey.startsWith("'") && rawKey.endsWith("'") && rawKey.length >= 2)
        ? String(parseScalar(rawKey))
        : rawKey;
    const rest = content.slice(colonIdx + 1).trim();
    if (!key) {
      throw new SyntaxError(`Invalid YAML empty key at line ${idx + 1}`);
    }

    if (rest === '') {
      // Peek next non-empty, non-document-marker line to determine null scalar vs array vs nested map
      let nextFound = false;
      let peekIndent = -1;
      let peekIsListItem = false;
      for (let j = idx + 1; j < lines.length; j++) {
        const peek = stripInlineComment(lines[j]);
        const peekTrim = peek.trim();
        if (!peekTrim || peekTrim === '---' || peekTrim === '...') continue;
        nextFound = true;
        peekIndent = peek.match(/^ */)[0].length;
        peekIsListItem = peekTrim === '-' || peekTrim.startsWith('- ');
        break;
      }
      if (top.container && typeof top.container === 'object' && !Array.isArray(top.container)) {
        if (!nextFound || peekIndent < indent || (peekIndent === indent && !peekIsListItem)) {
          top.container[key] = null;
        } else {
          const child = peekIsListItem ? [] : {};
          top.container[key] = child;
          stack.push({ indent, container: child, isArray: peekIsListItem });
        }
      }
    } else if (top.container && typeof top.container === 'object' && !Array.isArray(top.container)) {
      top.container[key] = parseScalar(rest);
    }
  }

  return root;
}

function mergePolicy(base, override) {
  const result = cloneDefaultPolicy();
  if (!override || typeof override !== 'object') return result;

  for (const section of ['guards', 'readClamp', 'postTool', 'ciBudgetGate', 'budget']) {
    if (override[section] && typeof override[section] === 'object' && !Array.isArray(override[section])) {
      result[section] = { ...result[section], ...override[section] };
    }
  }
  if (override.pricing && typeof override.pricing === 'object' && !Array.isArray(override.pricing)) {
    const rawOverrides = override.pricing.overrides;
    result.pricing = {
      ...result.pricing,
      ...override.pricing,
      overrides:
        rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides) ? { ...rawOverrides } : {}
    };
  }
  if (Array.isArray(result.guards.secretAllow)) {
    result.guards.secretAllow = result.guards.secretAllow.map((item) => String(item || '').trim()).filter(Boolean);
  } else {
    result.guards.secretAllow = [];
  }
  if (Array.isArray(result.readClamp.neverClampExt)) {
    result.readClamp.neverClampExt = result.readClamp.neverClampExt
      .map((item) =>
        String(item || '')
          .trim()
          .toLowerCase()
      )
      .filter(Boolean)
      .map((ext) => (ext.startsWith('.') ? ext : `.${ext}`));
  } else {
    result.readClamp.neverClampExt = [];
  }
  for (const [k, v] of Object.entries(override)) {
    if (!(k in result)) {
      result[k] = v;
    }
  }
  const rawSafety = String(result.guards?.safety ?? 'off')
    .trim()
    .toLowerCase();
  result.guards.safety = rawSafety === 'on' ? 'on' : 'off';
  if (result.budget && typeof result.budget === 'object') {
    const numCap = (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    result.budget.maxSessionUsd = numCap(result.budget.maxSessionUsd);
    result.budget.maxSessionTokens = numCap(result.budget.maxSessionTokens);
    result.budget.maxDailyUsd = numCap(result.budget.maxDailyUsd ?? result.budget.perUserDailyUsd);
    result.budget.maxDailyTokens = numCap(result.budget.maxDailyTokens ?? result.budget.perUserDailyTokens);
    const wr = Number(result.budget.warnAtRatio);
    /** @type {any} */ (result.budget).warnAtRatio = Number.isFinite(wr) && wr > 0 && wr < 1 ? wr : 0.8;
  }
  const rawPreset = String(override.preset ?? override.guards?.preset ?? process.env.BURNOFF_PRESET ?? 'all')
    .trim()
    .toLowerCase();
  result.preset = rawPreset === 'core' ? 'core' : 'all';
  const modeNorm = normalizeModeValue(override.mode);
  result.mode = modeNorm.valid ? modeNorm.value : null;
  return result;
}

function resolvePolicyModeMeta(parsed, exists) {
  const modeNorm = normalizeModeValue(parsed?.mode);
  const modeExplicit = modeNorm.valid;
  const invalidModeValue = !modeNorm.empty && !modeNorm.valid ? String(parsed.mode) : null;
  const modeMigrationNote =
    exists && !modeExplicit && !invalidModeValue
      ? 'No top-level `mode` set in .burnoff.yaml; keeping `auto` enforcement for existing install compatibility. Set `mode: coach`, `mode: auto`, or `mode: off`.'
      : null;
  const guardsObj = parsed?.guards;
  const hasGuardsObj = Boolean(guardsObj && typeof guardsObj === 'object' && !Array.isArray(guardsObj));
  const guardsModeDeprecated = Boolean(hasGuardsObj && String(guardsObj.mode ?? '').trim() !== '');
  return { modeExplicit, invalidModeValue, modeMigrationNote, guardsModeDeprecated };
}

function resolvePolicyPresetMeta(parsed, exists) {
  const explicitRaw = parsed?.preset ?? parsed?.guards?.preset ?? process.env.BURNOFF_PRESET;
  const presetExplicit = explicitRaw !== undefined && explicitRaw !== null && String(explicitRaw).trim() !== '';
  const rawSafetyParsed = String(parsed?.guards?.safety ?? '')
    .trim()
    .toLowerCase();
  const safetyAutoDeprecated = rawSafetyParsed === 'auto';
  const explicitGuardKeys =
    parsed?.guards && typeof parsed.guards === 'object' && !Array.isArray(parsed.guards)
      ? Object.keys(parsed.guards)
      : [];
  const presetMigrationNote =
    exists && !presetExplicit
      ? 'No preset set in .burnoff.yaml; keeping `all` rules for existing install compatibility. Set `preset: core` to run the leaner 4-feature core.'
      : null;
  return {
    presetExplicit,
    safetyAutoDeprecated,
    explicitGuardKeys,
    presetMigrationNote,
    ...resolvePolicyModeMeta(parsed, exists)
  };
}

const POLICY_CACHE = new Map();
const POLICY_CACHE_TTL_MS = 500;

export function clearBurnoffPolicyCache() {
  POLICY_CACHE.clear();
}

const POLICY_FILENAMES = ['.burnoff.yaml', '.burnoff.yml', '.burnoff.json'];

/**
 * Loads `.burnoff.yaml`, `.burnoff.yml`, or `.burnoff.json` from `cwd` and merges with `DEFAULT_POLICY`.
 */
export function loadBurnoffPolicy(cwd = process.cwd()) {
  const baseDir = path.resolve(cwd || process.cwd());
  const nowMs = Date.now();
  const cached = POLICY_CACHE.get(baseDir);
  if (cached && nowMs - cached.ts < POLICY_CACHE_TTL_MS) {
    try {
      if (cached.value.sourcePath) {
        const st = fs.statSync(cached.value.sourcePath);
        if (st.mtimeMs === cached.mtimeMs) {
          return cached.value;
        }
      } else if (!POLICY_FILENAMES.some((name) => fs.existsSync(path.join(baseDir, name)))) {
        return cached.value;
      }
    } catch (err) {
      debugConfigSuppressed('policy:checkCache', err);
    }
  }

  for (const name of POLICY_FILENAMES) {
    const candidate = path.join(baseDir, name);
    if (!fs.existsSync(candidate)) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(candidate).mtimeMs;
    } catch (err) {
      debugConfigSuppressed('policy:stat', err);
    }
    try {
      const raw = fs.readFileSync(candidate, 'utf8');
      const parsed = parseSimpleYaml(raw);
      const rawCiBudgetGate =
        parsed?.ciBudgetGate && typeof parsed.ciBudgetGate === 'object' && !Array.isArray(parsed.ciBudgetGate)
          ? { ...parsed.ciBudgetGate }
          : {};
      const unknownGateKeys = Object.keys(rawCiBudgetGate).filter((k) => !KNOWN_CI_BUDGET_GATE_KEYS.has(k));
      const unknownPolicyKeys = collectUnknownPolicyKeys(parsed);
      const presetMeta = resolvePolicyPresetMeta(parsed, true);
      const value = {
        ...mergePolicy(DEFAULT_POLICY, parsed),
        ...presetMeta,
        rawCiBudgetGate,
        unknownGateKeys,
        unknownPolicyKeys,
        sourcePath: candidate,
        exists: true
      };
      if (POLICY_CACHE.size > 64) POLICY_CACHE.clear();
      POLICY_CACHE.set(baseDir, { ts: nowMs, mtimeMs, value });
      return value;
    } catch (err) {
      const value = {
        ...cloneDefaultPolicy(),
        modeExplicit: false,
        invalidModeValue: /** @type {string | null} */ (null),
        modeMigrationNote: /** @type {string | null} */ (null),
        guardsModeDeprecated: false,
        rawCiBudgetGate: {},
        unknownPolicyKeys: /** @type {string[]} */ ([]),
        sourcePath: candidate,
        exists: true,
        parseError: true,
        parseErrorMessage: err?.message || 'Invalid YAML syntax'
      };
      if (POLICY_CACHE.size > 64) POLICY_CACHE.clear();
      POLICY_CACHE.set(baseDir, { ts: nowMs, mtimeMs, value });
      return value;
    }
  }

  const envPreset = String(process.env.BURNOFF_PRESET || '')
    .trim()
    .toLowerCase();
  const value = {
    ...cloneDefaultPolicy(),
    preset: /** @type {'core' | 'all'} */ (envPreset === 'core' ? 'core' : 'all'),
    presetExplicit: envPreset === 'core' || envPreset === 'all',
    explicitGuardKeys: /** @type {string[]} */ ([]),
    presetMigrationNote: /** @type {string | null} */ (null),
    modeExplicit: false,
    invalidModeValue: /** @type {string | null} */ (null),
    modeMigrationNote: /** @type {string | null} */ (null),
    guardsModeDeprecated: false,
    unknownPolicyKeys: /** @type {string[]} */ ([]),
    sourcePath: null,
    exists: false
  };
  if (POLICY_CACHE.size > 64) POLICY_CACHE.clear();
  POLICY_CACHE.set(baseDir, { ts: nowMs, mtimeMs: 0, value });
  return value;
}

export default {
  DEFAULT_POLICY,
  KNOWN_POLICY_TOP_KEYS,
  collectUnknownPolicyKeys,
  parseSimpleYaml,
  loadBurnoffPolicy,
  clearBurnoffPolicyCache
};
