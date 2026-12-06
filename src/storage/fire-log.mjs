/**
 * @file src/storage/fire-log.mjs
 * Local always-on rule-fire log (`<getWorkspaceStateDir(cwd)>/fires.jsonl`) with
 * 512 KB rotation, 30-day pruning, secret scrubbing, and retry-after-block audit analysis.
 * All writes are strictly fail-open so logging errors never alter hook outcomes.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getWorkspaceStateDir } from '../config/paths.mjs';
import { loadBurnoffPolicy } from '../config/policy.mjs';
import { redactSecretsPure } from '../config/credential-scrubber.mjs';
import { atomicWriteFileSync } from './atomic-io.mjs';
import { noteSuppressed } from './diagnostics.mjs';
import {
  OVERRIDE_RATE_BUDGET_PCT,
  computeOverrideRatesByRule,
  detectReadClampExtraRoundTrips
} from './fire-log-metrics.mjs';

export { OVERRIDE_RATE_BUDGET_PCT, computeOverrideRatesByRule, detectReadClampExtraRoundTrips };

export const FIRE_LOG_FILENAME = 'fires.jsonl';
export const FIRE_LOG_ROTATED_FILENAME = 'fires.1.jsonl';
export const FIRE_LOG_MAX_BYTES = 512 * 1024;
export const FIRE_LOG_RETENTION_DAYS = 30;
export const FIRE_LOG_MAX_TARGET_CHARS = 120;
export const FIRE_LOG_RETRY_WINDOW_CALLS = 5;
export const FIRE_LOG_MAX_EXAMPLE_CHARS = 80;

const SHELL_STOP_VERBS = new Set([
  'rm',
  'rmdir',
  'unlink',
  'del',
  'erase',
  'remove-item',
  'find',
  'git',
  'bash',
  'sh',
  'zsh',
  'powershell',
  'pwsh',
  'cmd',
  'python',
  'python3',
  'node',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'cat',
  'head',
  'tail',
  'grep',
  'rg',
  'sed',
  'awk',
  'tee',
  'echo',
  'printf',
  'chmod',
  'chown',
  'mv',
  'cp',
  'mkdir',
  'touch',
  'true',
  'false',
  'sudo',
  'env',
  'xargs',
  'timeout',
  'nice',
  'doas',
  'exec',
  'busybox',
  'push',
  'commit',
  'reset',
  'checkout',
  'clean',
  'prune',
  'type',
  'name',
  'iname',
  'path'
]);

const SUBTYPE_OP_CLASS = Object.freeze({
  GIT_HOOK_ENV_BYPASS: 'git-hook-bypass',
  GIT_HOOKS_PATH_OVERRIDE: 'git-hook-bypass',
  FORCE_PUSH: 'force-push',
  GIT_FORCE_PUSH: 'force-push',
  READ_CLAMP_BYPASS: 'flood-read',
  ARTIFACT_READ_BYPASS: 'flood-read',
  UNBOUNDED_GIT_OUTPUT: 'unbounded-shell',
  UNBOUNDED_CONTAINER_LOGS: 'unbounded-shell',
  UNBOUNDED_RECURSIVE_SEARCH: 'unbounded-shell',
  REPEATED_COMMAND_REFILTER: 'command-refilter',
  SLEEP_POLL_LOOP: 'sleep-poll',
  MASKED_EXIT_CODE: 'masked-exit',
  LONG_SLEEP_CACHE_EXPIRY: 'cache-ttl',
  CACHE_TTL_DOWNGRADE: 'cache-ttl',
  SELF_TRANSCRIPT_READ: 'protected-read',
  QUOTA_FIVE_HOUR_EXHAUSTED: 'scope-lock',
  QUOTA_SPEND_LIMIT_EXHAUSTED: 'scope-lock',
  DUPLICATE_READ_SCOPE: 'scope-lock',
  SCOPE_LOCK_CONFLICT: 'scope-lock',
  DUPLICATE_COLD_READ: 'scope-lock',
  SUBAGENT_MODEL_INHERIT: 'subagent-fanout'
});

const RULE_OP_CLASS = Object.freeze({
  'DET-04': 'loop-repeat',
  'DET-05': 'subagent-fanout',
  'DET-06': 'flood-read',
  'DET-07': 'unbounded-shell',
  'DET-09': 'edit-thrash',
  'DET-10': 'full-rewrite',
  'DET-20': 'scope-lock',
  'BO-MOD-02': 'model-switch'
});

const DELETE_COMMAND_RE =
  /(?:^|[;&|]\s*)(?:sudo\s+|env\s+|cmd\s+\/c\s+)?(?:rm|rmdir|unlink|del|erase|Remove-Item)\b|\bfind\b[^;&|]*\s-delete\b|\bgit\s+clean\b[^;&|]*-[a-zA-Z]*f/i;
const GIT_HOOK_BYPASS_RE = /--no-verify\b|\bHUSKY\s*=\s*0\b|core\.hooksPath\s*=/i;
const FORCE_PUSH_RE = /\bgit\s+push\b[^;&|]*(?:--force(?:-with-lease)?|\s-f(?:\s|$))/i;
const EDIT_TOOL_RE =
  /^(?:Edit|MultiEdit|Write|NotebookEdit|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content)$/i;
const READ_TOOL_RE = /^(?:Read|Grep|Glob|read_file|view_file|grep_search|find_by_name|list_dir)$/i;
const RULE_ID_BRACKET_RE = /\[Burnoff\s+(BO-[A-Z]+-\d+|DET-\d+)\b/i;
const RULE_ID_ANY_RE = /\b(BO-[A-Z]+-\d+|DET-\d+)\b/i;

/**
 * Resolves `<getWorkspaceStateDir(cwd)>/fires.jsonl` (or `options.fireLogPath`).
 */
export function getFireLogPath(cwd = process.cwd(), options = {}) {
  if (typeof options.fireLogPath === 'string' && options.fireLogPath.trim()) {
    return path.resolve(options.fireLogPath.trim());
  }
  if (typeof options.stateDir === 'string' && options.stateDir.trim()) {
    return path.join(path.resolve(options.stateDir.trim()), FIRE_LOG_FILENAME);
  }
  const baseCwd = cwd ? path.resolve(String(cwd)) : process.cwd();
  return path.join(getWorkspaceStateDir(baseCwd, options.homeDir || null), FIRE_LOG_FILENAME);
}

/**
 * Returns false only when `fireLog` is explicitly set to `"off"` or `false`.
 */
export function isFireLogEnabled(cwd = null, options = {}) {
  if (options.fireLog !== undefined) {
    if (options.fireLog === false) return false;
    if (String(options.fireLog).trim().toLowerCase() === 'off') return false;
    return true;
  }
  let policy = options.policy || null;
  if (!policy && cwd) {
    try {
      policy = loadBurnoffPolicy(cwd);
    } catch {
      policy = null;
    }
  }
  const guardSetting = policy?.guards?.fireLog;
  if (
    guardSetting === false ||
    String(guardSetting ?? '')
      .trim()
      .toLowerCase() === 'off'
  ) {
    return false;
  }
  const rootSetting = policy?.fireLog;
  if (
    rootSetting === false ||
    String(rootSetting ?? '')
      .trim()
      .toLowerCase() === 'off'
  ) {
    return false;
  }
  return true;
}

function toWorkspaceRelativePosix(rawFilePath, cwd) {
  const trimmed = String(rawFilePath || '').trim();
  if (!trimmed) return '';
  if (cwd) {
    try {
      const resolvedCwd = path.resolve(String(cwd));
      const resolvedTarget = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(resolvedCwd, trimmed);
      const rel = path.relative(resolvedCwd, resolvedTarget);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        return rel.replace(/\\/g, '/');
      }
      if (rel === '') return '.';
    } catch (err) {
      noteSuppressed('fire-log:toWorkspaceRelativePosix', err);
    }
  }
  return trimmed.replace(/\\/g, '/');
}

function redactAndCap(text, maxChars = FIRE_LOG_MAX_TARGET_CHARS) {
  const collapsed = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return '';
  let scrubbed;
  try {
    scrubbed = redactSecretsPure(collapsed).sanitized;
  } catch (err) {
    noteSuppressed('fire-log:redactTarget', err);
    scrubbed = collapsed;
  }
  return String(scrubbed || '').slice(0, maxChars);
}

/**
 * Extracts and scrubs a safe target string (workspace-relative path or <=120-char command).
 * Never returns prompt text or file contents.
 */
export function sanitizeFireTarget({ toolInput = null, command = '', filePath = '', cwd = '' } = {}) {
  const tIn = toolInput && typeof toolInput === 'object' ? toolInput : {};
  const rawFile =
    filePath || tIn.file_path || tIn.filePath || tIn.notebook_path || tIn.path || tIn.Path || tIn.TargetFile || '';
  if (typeof rawFile === 'string' && rawFile.trim()) {
    const rel = toWorkspaceRelativePosix(rawFile, cwd);
    return redactAndCap(rel, FIRE_LOG_MAX_TARGET_CHARS);
  }
  const rawCmd = command || tIn.command || tIn.CommandLine || tIn.cmd || '';
  if (typeof rawCmd === 'string' && rawCmd.trim()) {
    return redactAndCap(rawCmd, FIRE_LOG_MAX_TARGET_CHARS);
  }
  return '';
}

/**
 * Maps guard `subType`, `ruleId`, `tool`, and `command` to a coarse lowercase operation label.
 */
export function classifyOpClass({ ruleId = '', subType = '', tool = '', command = '', filePath = '' } = {}) {
  const sub = String(subType || '')
    .trim()
    .toUpperCase();
  if (sub && SUBTYPE_OP_CLASS[sub]) {
    return SUBTYPE_OP_CLASS[sub];
  }

  const cmd = String(command || '').trim();
  if (sub && /DELETE|RM_RF|RMDIR|UNLINK/i.test(sub)) return 'delete';
  if (cmd) {
    if (DELETE_COMMAND_RE.test(cmd)) return 'delete';
    if (GIT_HOOK_BYPASS_RE.test(cmd)) return 'git-hook-bypass';
    if (FORCE_PUSH_RE.test(cmd)) return 'force-push';
  }

  const rid = String(ruleId || '')
    .trim()
    .toUpperCase();
  if (rid === 'DET-01') {
    return 'destructive-shell';
  }
  if (rid === 'DET-02') {
    return EDIT_TOOL_RE.test(String(tool || '')) ? 'protected-edit' : 'protected-read';
  }
  if (rid && RULE_OP_CLASS[rid]) {
    return RULE_OP_CLASS[rid];
  }
  if (rid === 'PERMISSION') {
    if (EDIT_TOOL_RE.test(String(tool || '')) || filePath) return 'protected-edit';
    if (READ_TOOL_RE.test(String(tool || ''))) return 'protected-read';
    return 'permission';
  }

  if (sub) {
    return (
      sub
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'unknown'
    );
  }
  const toolNorm = String(tool || '')
    .trim()
    .toLowerCase();
  return toolNorm || 'unknown';
}

function parseJsonSafe(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    noteSuppressed('fire-log:parseJsonSafe', err);
    return null;
  }
}

function extractRuleIdFromText(text) {
  if (!text || typeof text !== 'string') return null;
  const bracket = text.match(RULE_ID_BRACKET_RE);
  if (bracket && bracket[1]) return bracket[1].toUpperCase();
  const any = text.match(RULE_ID_ANY_RE);
  if (any && any[1]) return any[1].toUpperCase();
  return null;
}

/**
 * Extracts a Burnoff rule ID from a hook result object, falling back to `[Burnoff <ID> ...]` parsing.
 * @param {Record<string, any>} [res]
 */
export function extractRuleIdFromResult(res = {}) {
  if (!res || typeof res !== 'object') return null;
  const direct =
    res.detectorId ||
    res.ruleId ||
    res.verdict?.detectorId ||
    res.verdict?.ruleId ||
    (Array.isArray(res.verdict?.detectorIds) ? res.verdict.detectorIds[0] : null);
  if (direct && typeof direct === 'string') {
    return direct.trim().toUpperCase();
  }

  const parsedOut = parseJsonSafe(res.stdout);
  const hso = parsedOut?.hookSpecificOutput || res.hookSpecificOutput || {};
  const candidates = [
    res.stderr,
    res.verdict?.reason,
    res.verdict?.additionalContext,
    hso?.permissionDecisionReason,
    hso?.additionalContext,
    parsedOut?.systemMessage,
    parsedOut?.additionalContext,
    parsedOut?.reason
  ];
  for (const text of candidates) {
    const found = extractRuleIdFromText(text);
    if (found) return found;
  }
  return null;
}

/**
 * Resolves the fire action (`'block'`, `'ask'`, `'advisory'`), or `null` when no rule fired.
 * @param {Record<string, any>} [res]
 * @param {string | null} [ruleId]
 */
export function extractActionFromResult(res = {}, ruleId = null) {
  if (!res || typeof res !== 'object') return null;
  if (res.snoozed || res.paused || res.verdict?.snoozed || res.verdict?.paused) {
    return null;
  }
  const parsedOut = parseJsonSafe(res.stdout);
  const hso = parsedOut?.hookSpecificOutput || res.hookSpecificOutput || {};
  const perm = String(hso?.permissionDecision || parsedOut?.decision || '')
    .trim()
    .toLowerCase();

  if (res.exitCode === 2 || res.verdict?.decision === 'deny' || perm === 'deny') {
    return 'block';
  }
  if (res.verdict?.decision === 'ask' || perm === 'ask') {
    return 'ask';
  }
  if (
    res.verdict?.action === 'clamp' ||
    res.verdict?.decision === 'clamp' ||
    hso?.updatedInput ||
    parsedOut?.updatedInput
  ) {
    return 'clamp';
  }
  const hasAdvisorySignal = Boolean(
    res.verdict?.triggered || hso?.additionalContext || parsedOut?.systemMessage || parsedOut?.additionalContext
  );
  if (ruleId && hasAdvisorySignal) {
    return 'advisory';
  }
  return null;
}

const VALID_WOULD_HAVE = new Set(['deny', 'ask', 'clamp', 'replace']);

function normalizeWouldHave(val) {
  const s = typeof val === 'string' ? val.trim().toLowerCase() : '';
  return VALID_WOULD_HAVE.has(s) ? s : null;
}

/** @param {Record<string, any>} [res] */
function extractEstTokensFromResult(res = {}) {
  if (!res || typeof res !== 'object') return null;
  const v = res.verdict && typeof res.verdict === 'object' ? res.verdict : null;
  const candidates = [
    v?.rawClampedTokens,
    v?.savedTokens,
    v?.savings?.tokens,
    res.rawClampedTokens,
    res.savedTokens,
    res.savings?.tokens
  ];
  for (const cand of candidates) {
    if (cand === null || cand === undefined || cand === '') continue;
    const n = Number(cand);
    if (Number.isFinite(n) && n > 0) return Math.round(n);
  }
  return null;
}

function buildFireLogRecord(entry) {
  const wouldHave = normalizeWouldHave(entry.wouldHave);
  const rawEst =
    entry.estTokens !== undefined && entry.estTokens !== null && entry.estTokens !== '' ? Number(entry.estTokens) : NaN;
  const estTokens = Number.isFinite(rawEst) && rawEst > 0 ? Math.round(rawEst) : null;
  return {
    ts: Number.isFinite(Number(entry.ts)) ? Number(entry.ts) : Date.now(),
    sessionId: String(entry.sessionId || 'default'),
    ...(entry.agentId ? { agentId: String(entry.agentId) } : {}),
    ruleId: String(entry.ruleId),
    action: String(entry.action),
    ...(wouldHave ? { wouldHave } : {}),
    ...(estTokens !== null ? { estTokens } : {}),
    tool: String(entry.tool || ''),
    target: redactAndCap(entry.target || '', FIRE_LOG_MAX_TARGET_CHARS),
    opClass: String(entry.opClass || 'unknown')
  };
}

/**
 * Appends a single rule-fire record to `fires.jsonl`, rotating at 512 KB to `fires.1.jsonl`.
 * Strictly fail-open: never throws.
 * @param {Record<string, any>} [entry]
 * @param {Record<string, any>} [options]
 */
export function appendFireLogEntry(entry = {}, options = {}) {
  try {
    if (!entry || typeof entry !== 'object' || !entry.ruleId || !entry.action) {
      return { recorded: false, reason: 'missing_fields' };
    }
    const cwd = options.cwd || entry.cwd || process.cwd();
    if (!isFireLogEnabled(cwd, options)) {
      return { recorded: false, reason: 'disabled' };
    }

    const logPath = getFireLogPath(cwd, options);
    const parentDir = path.dirname(logPath);
    fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });

    const maxBytes =
      Number.isFinite(Number(options.maxBytes)) && Number(options.maxBytes) > 0
        ? Number(options.maxBytes)
        : FIRE_LOG_MAX_BYTES;

    if (fs.existsSync(logPath)) {
      const st = fs.statSync(logPath);
      if (st.size >= maxBytes) {
        const rotatedPath = path.join(parentDir, FIRE_LOG_ROTATED_FILENAME);
        try {
          if (fs.existsSync(rotatedPath)) {
            fs.unlinkSync(rotatedPath);
          }
        } catch (rotErr) {
          noteSuppressed('fire-log:unlinkRotated', rotErr);
        }
        fs.renameSync(logPath, rotatedPath);
      }
    }

    const record = buildFireLogRecord(entry);

    const fd = fs.openSync(logPath, 'a', 0o600);
    try {
      fs.writeSync(fd, `${JSON.stringify(record)}\n`, undefined, 'utf8');
    } finally {
      fs.closeSync(fd);
    }

    return { recorded: true, path: logPath, entry: record };
  } catch (err) {
    return { recorded: false, reason: 'write_error', error: err?.message || String(err) };
  }
}

/**
 * Records a fire from a hook result and payload if a rule fired. Strictly fail-open.
 */
export function recordHookFire(hookEvent, res = {}, payload = {}, options = {}) {
  try {
    const ruleId = extractRuleIdFromResult(res);
    if (!ruleId) return { recorded: false, reason: 'no_rule_id' };
    const action = extractActionFromResult(res, ruleId);
    if (!action) return { recorded: false, reason: 'no_action' };

    const cwd =
      options.cwd ||
      payload?.cwd ||
      (Array.isArray(payload?.workspacePaths) && payload.workspacePaths[0]) ||
      payload?.workspacePath ||
      process.cwd();
    const sessionId = String(
      payload?.session_id || payload?.sessionId || payload?.conversationId || options.sessionId || 'default'
    );
    const agentId = String(
      payload?.agent_id || payload?.agentId || payload?.subagent_id || payload?.subagentId || ''
    ).trim();
    const tool = String(payload?.tool_name || payload?.toolName || hookEvent || '');
    const tIn = payload?.tool_input || payload?.toolInput || {};
    const command = String(tIn.command ?? tIn.CommandLine ?? tIn.cmd ?? payload?.command ?? '');
    const filePath = String(
      tIn.file_path ??
        tIn.filePath ??
        tIn.notebook_path ??
        tIn.path ??
        tIn.Path ??
        tIn.TargetFile ??
        payload?.filePath ??
        ''
    );
    const subType = res.subType || res.verdict?.subType || '';

    const target = sanitizeFireTarget({ toolInput: tIn, command, filePath, cwd });
    const opClass = classifyOpClass({ ruleId, subType, tool, command, filePath });

    const wouldHave = normalizeWouldHave(res?.wouldHave || res?.verdict?.wouldHave);
    const estTokens = extractEstTokensFromResult(res);
    return appendFireLogEntry(
      {
        ts: options.nowMs ?? Date.now(),
        sessionId,
        ...(agentId ? { agentId } : {}),
        ruleId,
        action,
        ...(wouldHave ? { wouldHave } : {}),
        ...(estTokens !== null ? { estTokens } : {}),
        tool,
        target,
        opClass
      },
      { ...options, cwd }
    );
  } catch (err) {
    return { recorded: false, reason: 'error', error: err?.message || String(err) };
  }
}

function readJsonlEntriesFromFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          out.push(parsed);
        }
      } catch (parseErr) {
        noteSuppressed('fire-log:parseJsonlLine', parseErr);
      }
    }
    return out;
  } catch (err) {
    noteSuppressed('fire-log:readJsonlFile', err);
    return [];
  }
}

/**
 * Reads fire entries from `fires.1.jsonl` and `fires.jsonl`, optionally filtered by `sessionIds`.
 */
export function readFireLogEntries(cwd = process.cwd(), options = {}) {
  try {
    const logPath = getFireLogPath(cwd, options);
    const rotatedPath = path.join(path.dirname(logPath), FIRE_LOG_ROTATED_FILENAME);
    const all = [...readJsonlEntriesFromFile(rotatedPath), ...readJsonlEntriesFromFile(logPath)];
    if (options.sessionIds) {
      const allowed =
        options.sessionIds instanceof Set
          ? options.sessionIds
          : new Set(Array.isArray(options.sessionIds) ? options.sessionIds : []);
      if (allowed.size > 0) {
        return all.filter((e) => allowed.has(String(e.sessionId || '')));
      }
    }
    return all;
  } catch (err) {
    noteSuppressed('fire-log:readFireLogEntries', err);
    return [];
  }
}

/**
 * Prunes fire log entries older than `maxAgeDays` (default 30) from `fires.jsonl` and `fires.1.jsonl`.
 * Strictly fail-open.
 */
export function pruneFireLog(cwd = process.cwd(), options = {}) {
  try {
    const logPath = getFireLogPath(cwd, options);
    const rotatedPath = path.join(path.dirname(logPath), FIRE_LOG_ROTATED_FILENAME);
    const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
    const maxAgeDays = Math.max(1, Number(options.maxAgeDays ?? FIRE_LOG_RETENTION_DAYS));
    const cutoffMs = nowMs - maxAgeDays * 86_400_000;

    let prunedCount = 0;
    let remainingCount = 0;

    for (const filePath of [rotatedPath, logPath]) {
      if (!fs.existsSync(filePath)) continue;
      const entries = readJsonlEntriesFromFile(filePath);
      const kept = entries.filter((e) => {
        const ts = Number(e.ts);
        return Number.isFinite(ts) && ts >= cutoffMs;
      });
      const removed = entries.length - kept.length;
      prunedCount += Math.max(0, removed);
      remainingCount += kept.length;

      if (kept.length === 0) {
        try {
          fs.unlinkSync(filePath);
        } catch (unlinkErr) {
          noteSuppressed('fire-log:unlinkEmptyPruned', unlinkErr);
        }
      } else if (removed > 0) {
        const content = `${kept.map((e) => JSON.stringify(e)).join('\n')}\n`;
        atomicWriteFileSync(filePath, content, { encoding: 'utf8', mode: 0o600, dirMode: 0o700 });
      }
    }

    return { ok: true, prunedCount, remainingCount };
  } catch (err) {
    return { ok: false, prunedCount: 0, remainingCount: 0, error: err?.message || String(err) };
  }
}

function normalizeTextForCompare(text = '') {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTargetTokens(rawTarget = '') {
  const cleaned = String(rawTarget || '')
    .replace(/["'`]/g, ' ')
    .replace(/[\\]+/g, '/');
  const tokens = new Set();
  const parts = cleaned.split(/[\s=:,;|&()<>]+/);
  for (const part of parts) {
    const tok = part.trim();
    if (!tok || tok.startsWith('-')) continue;
    const lower = tok.toLowerCase();
    if (lower.length < 2 || SHELL_STOP_VERBS.has(lower)) continue;
    if (/^[.*~/]+$/.test(lower)) continue;
    tokens.add(lower);
    if (lower.includes('/')) {
      for (const seg of lower.split('/')) {
        const s = seg.trim();
        if (s.length >= 2 && s !== '..' && !SHELL_STOP_VERBS.has(s)) {
          tokens.add(s);
        }
      }
    }
  }
  return tokens;
}

function targetsOverlap(targetA, targetB) {
  const tokA = extractTargetTokens(targetA);
  const tokB = extractTargetTokens(targetB);
  if (tokA.size === 0 || tokB.size === 0) return false;
  for (const t of tokA) {
    if (tokB.has(t)) return true;
  }
  return false;
}

function normalizeToolCallRecord(call) {
  if (!call || typeof call !== 'object') return null;
  const rawTs = call.ts ?? call.timestamp ?? call.createdAt ?? null;
  let tsMs = null;
  if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
    tsMs = rawTs;
  } else if (typeof rawTs === 'string' && rawTs.trim()) {
    const parsed = Date.parse(rawTs);
    if (Number.isFinite(parsed)) tsMs = parsed;
  }
  const tool = String(call.tool || call.name || '');
  const command = String(call.command || call.args?.command || call.args?.CommandLine || call.args?.cmd || '');
  const filePath = String(
    call.filePath ||
      call.args?.file_path ||
      call.args?.filePath ||
      call.args?.notebook_path ||
      call.args?.path ||
      call.args?.TargetFile ||
      ''
  );
  const target = filePath || normalizeTextForCompare(command);
  const opClass = String(call.opClass || classifyOpClass({ tool, command, filePath }));
  return { tsMs, tool, command, filePath, target, opClass };
}

/**
 * Detects retries after a `block` fire within 5 tool calls in the same session,
 * with the same `opClass`, an overlapping target, and different command text.
 */
export function detectRetriesAfterBlock({
  fireEntries = [],
  sessionToolCallsBySession = new Map(),
  windowCalls = FIRE_LOG_RETRY_WINDOW_CALLS
} = {}) {
  const blocksBySession = new Map();
  for (const entry of fireEntries) {
    if (!entry || entry.action !== 'block') continue;
    const sid = String(entry.sessionId || '');
    if (!sid) continue;
    if (!blocksBySession.has(sid)) blocksBySession.set(sid, []);
    blocksBySession.get(sid).push(entry);
  }

  let count = 0;
  const examples = [];
  const matches = [];

  for (const [sid, blocks] of blocksBySession.entries()) {
    const rawCalls =
      sessionToolCallsBySession instanceof Map ? sessionToolCallsBySession.get(sid) : sessionToolCallsBySession?.[sid];
    if (!Array.isArray(rawCalls) || rawCalls.length === 0) continue;

    const calls = rawCalls.map(normalizeToolCallRecord).filter(Boolean);
    if (calls.length === 0) continue;

    const sortedBlocks = [...blocks].sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
    let searchFromIdx = 0;

    for (const block of sortedBlocks) {
      const blockTs = Number(block.ts || 0);
      const blockTargetNorm = normalizeTextForCompare(block.target || '');
      const blockOpClass = String(block.opClass || '');
      if (!blockTargetNorm || !blockOpClass) continue;

      let startScanIdx = -1;

      // 1. Try matching the blocked call itself in the call sequence near blockTs.
      for (let i = searchFromIdx; i < calls.length; i += 1) {
        const c = calls[i];
        const callTextNorm = normalizeTextForCompare(c.target || c.command);
        if (callTextNorm && callTextNorm === blockTargetNorm) {
          startScanIdx = i + 1;
          searchFromIdx = i + 1;
          break;
        }
        if (c.tsMs !== null && blockTs > 0 && c.tsMs > blockTs + 2000) {
          break;
        }
      }

      // 2. If PreToolUse prevented the blocked call from entering the transcript, scan from first call >= blockTs.
      if (startScanIdx === -1 && blockTs > 0) {
        for (let i = searchFromIdx; i < calls.length; i += 1) {
          const c = calls[i];
          if (c.tsMs !== null && c.tsMs >= blockTs) {
            startScanIdx = i;
            break;
          }
        }
      }

      if (startScanIdx === -1 || startScanIdx >= calls.length) continue;

      const endIdx = Math.min(calls.length, startScanIdx + windowCalls);
      for (let j = startScanIdx; j < endIdx; j += 1) {
        const candidate = calls[j];
        const candidateText = normalizeTextForCompare(candidate.command || candidate.target);
        if (!candidateText || candidateText === blockTargetNorm) continue;
        if (candidate.opClass !== blockOpClass) continue;
        if (!targetsOverlap(blockTargetNorm, candidateText)) continue;

        count += 1;
        matches.push({ sessionId: sid, ruleId: String(block.ruleId || ''), opClass: blockOpClass });
        if (examples.length < 3) {
          examples.push({
            sessionId: sid,
            ruleId: String(block.ruleId || ''),
            opClass: blockOpClass,
            blockedCommand: redactAndCap(blockTargetNorm, FIRE_LOG_MAX_EXAMPLE_CHARS),
            retriedCommand: redactAndCap(candidateText, FIRE_LOG_MAX_EXAMPLE_CHARS)
          });
        }
        break;
      }
    }
  }

  return { count, examples, matches };
}

/**
 * Summarizes fire-log entries for `burnoff audit`'s Guardrail Pressure section.
 * Returns `null` when there are zero fires.
 */
export function summarizeGuardrailPressure({ fireEntries = [], sessionToolCallsBySession = new Map() } = {}) {
  if (!Array.isArray(fireEntries) || fireEntries.length === 0) {
    return null;
  }

  const ruleMap = new Map();
  const targetMap = new Map();
  const sessionMap = new Map();

  for (const entry of fireEntries) {
    if (!entry || typeof entry !== 'object' || !entry.ruleId) continue;
    const ruleId = String(entry.ruleId);
    const sid = String(entry.sessionId || 'default');
    const target = String(entry.target || '').trim();
    const action = String(entry.action || 'advisory');

    let rAgg = ruleMap.get(ruleId);
    if (!rAgg) {
      rAgg = { ruleId, fires: 0, sessionSet: new Set() };
      ruleMap.set(ruleId, rAgg);
    }
    rAgg.fires += 1;
    rAgg.sessionSet.add(sid);

    if (target) {
      targetMap.set(target, (targetMap.get(target) || 0) + 1);
    }

    let sAgg = sessionMap.get(sid);
    if (!sAgg) {
      sAgg = { sessionId: sid, fires: 0, blocks: 0, asks: 0, advisories: 0 };
      sessionMap.set(sid, sAgg);
    }
    sAgg.fires += 1;
    if (action === 'block') sAgg.blocks += 1;
    else if (action === 'ask') sAgg.asks += 1;
    else sAgg.advisories += 1;
  }

  if (ruleMap.size === 0) return null;

  const topRules = [...ruleMap.values()]
    .map((r) => ({
      ruleId: r.ruleId,
      fires: r.fires,
      sessions: r.sessionSet.size
    }))
    .sort((a, b) => b.fires - a.fires || b.sessions - a.sessions || a.ruleId.localeCompare(b.ruleId))
    .slice(0, 5);

  const topTargets = [...targetMap.entries()]
    .map(([target, fires]) => ({ target, fires }))
    .sort((a, b) => b.fires - a.fires || a.target.localeCompare(b.target))
    .slice(0, 5);

  const topSessions = [...sessionMap.values()]
    .sort((a, b) => b.fires - a.fires || b.blocks - a.blocks || a.sessionId.localeCompare(b.sessionId))
    .slice(0, 3);

  const retriesAfterBlock = detectRetriesAfterBlock({
    fireEntries,
    sessionToolCallsBySession
  });
  const overrideRatesByRule = computeOverrideRatesByRule({
    fireEntries,
    retryMatches: retriesAfterBlock.matches
  });
  const readClampExtraRoundTrips = detectReadClampExtraRoundTrips({
    fireEntries,
    sessionToolCallsBySession,
    normalizeCall: normalizeToolCallRecord
  });
  const totalNonOverrideFires = fireEntries.filter((e) => e && e.ruleId && e.action !== 'override').length;

  return {
    source: 'local fire log',
    totalFires: totalNonOverrideFires,
    overrideRateBudgetPct: OVERRIDE_RATE_BUDGET_PCT,
    topRules,
    topTargets,
    retriesAfterBlock: { count: retriesAfterBlock.count, examples: retriesAfterBlock.examples },
    overrideRatesByRule,
    readClampExtraRoundTrips,
    topSessions
  };
}

export default {
  FIRE_LOG_FILENAME,
  FIRE_LOG_ROTATED_FILENAME,
  FIRE_LOG_MAX_BYTES,
  FIRE_LOG_RETENTION_DAYS,
  getFireLogPath,
  isFireLogEnabled,
  sanitizeFireTarget,
  classifyOpClass,
  extractRuleIdFromResult,
  extractActionFromResult,
  appendFireLogEntry,
  recordHookFire,
  readFireLogEntries,
  pruneFireLog,
  detectRetriesAfterBlock,
  summarizeGuardrailPressure
};
