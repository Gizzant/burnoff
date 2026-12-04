/**
 * @file src/guards/tier1-fast-path.mjs
 * Ultra-lightweight Tier-1 read-only fast-path evaluators shared by `hooks/hook-io.mjs`
 * and `src/guards/pre-tool-engine.mjs`. Imports only Node built-ins and `storage/diagnostics.mjs`
 * so hook cold-start overhead remains minimal.
 */

import fs from 'node:fs';
import path from 'node:path';
import { noteSuppressed } from '../storage/diagnostics.mjs';

const READ_ONLY_FAST_ALLOW_TOOL_RE = /^(?:Grep|Glob|WebFetch)$/i;
const READ_ONLY_TOOL_ALIASES = Object.freeze({
  grep_search: 'Grep',
  find_by_name: 'Glob',
  list_dir: 'Glob',
  read_url_content: 'WebFetch'
});
const READ_ONLY_SENSITIVE_TARGET_RE =
  /(?:\.env(?:\b|\.(?!example\b|sample\b|template\b|dist\b))|\.en(?:[?*[\]]|[a-z]*[?*])|id_rsa|id_ed25519|id_ecdsa|id_dsa|\.pem\b|\.key\b|credentials|\.aws|\.ssh|\.npmrc|\.pypirc|\.netrc|secret|private|\.claude[\\/]projects)/i;
const READ_ONLY_TARGET_FIELDS = [
  'file_path',
  'path',
  'glob',
  'pattern',
  'SearchPath',
  'SearchDirectory',
  'DirectoryPath',
  'Query',
  'Pattern',
  'target_directory',
  'directory'
];

function resolveFastToolName(event = {}) {
  const raw = String(event?.tool_name || event?.toolName || event?.toolCall?.name || '').trim();
  if (!raw) return '';
  return READ_ONLY_TOOL_ALIASES[raw.toLowerCase()] || raw;
}

export function resolveFastToolInput(event = {}) {
  const candidates = [event?.tool_input, event?.toolInput, event?.toolCall?.args, event?.args];
  return candidates.find((c) => c && typeof c === 'object') || {};
}

/** @param {Record<string, any>} [budget] */
export function hasInlineBudgetOpt(budget = {}) {
  if (!budget || typeof budget !== 'object') return false;
  return [
    budget.maxSessionUsd,
    budget.maxSessionTokens,
    budget.maxDailyUsd ?? budget.perUserDailyUsd,
    budget.maxDailyTokens ?? budget.perUserDailyTokens
  ].some((v) => Number.isFinite(Number(v)) && Number(v) > 0);
}

function resolveFastEventCwd(event = {}, options = {}) {
  const wsPaths = event?.workspacePaths;
  const firstWs = Array.isArray(wsPaths) && wsPaths[0] ? String(wsPaths[0]) : '';
  const candidates = [event?.cwd, options?.cwd, event?.toolCall?.args?.Cwd, firstWs];
  const hit = candidates.find((c) => typeof c === 'string' && c.trim());
  return hit ? hit.trim() : '';
}

function policyFileRequiresReadOnlyInspect(rawCwd) {
  for (const name of ['.burnoff.yaml', '.burnoff.yml', '.burnoff.json']) {
    const candidate = path.join(rawCwd, name);
    try {
      if (!fs.existsSync(candidate)) continue;
      const content = fs.readFileSync(candidate, 'utf8');
      if (/^\s*(?:inspectReadOnlyTools\s*:\s*true\b|budget\s*:)/m.test(content) || /"budget"\s*:/i.test(content)) {
        return true;
      }
      return false;
    } catch (err) {
      noteSuppressed('hook-io:shouldInspectReadOnlyPolicy', err);
    }
  }
  return false;
}

export function shouldInspectReadOnlyTools(event = {}, options = {}) {
  if (options?.inspectReadOnlyTools === true || options?.policy?.guards?.inspectReadOnlyTools === true) {
    return true;
  }
  if (hasInlineBudgetOpt(options?.budget) || hasInlineBudgetOpt(options?.policy?.budget)) {
    return true;
  }
  if (globalThis.process?.env?.BURNOFF_INSPECT_READONLY_TOOLS === '1') {
    return true;
  }
  const rawCwd = resolveFastEventCwd(event, options);
  return rawCwd ? policyFileRequiresReadOnlyInspect(rawCwd) : false;
}

export function hasSensitiveReadOnlyTarget(toolName = '', toolInput = {}) {
  if (!/^(?:Grep|Glob)$/i.test(String(toolName || ''))) return false;
  if (!toolInput || typeof toolInput !== 'object') return false;
  for (const field of READ_ONLY_TARGET_FIELDS) {
    const val = toolInput[field];
    if (typeof val === 'string' && val.trim() && READ_ONLY_SENSITIVE_TARGET_RE.test(val)) {
      return true;
    }
  }
  return false;
}

export function tryTier1PreToolFastPath(event = {}, options = {}) {
  if (options?.noFastPath === true || options?.disableFastPath === true || options?.stateDir) {
    return null;
  }
  const toolName = resolveFastToolName(event);
  if (!READ_ONLY_FAST_ALLOW_TOOL_RE.test(toolName)) {
    return null;
  }
  if (shouldInspectReadOnlyTools(event, options)) {
    return null;
  }
  const toolInput = resolveFastToolInput(event);
  if (hasSensitiveReadOnlyTarget(toolName, toolInput)) {
    return null;
  }

  const tier1Active = Boolean(
    options?.tier1Active || event?.tier1Active || globalThis.process?.env?.BURNOFF_TIER1_ACTIVE === '1'
  );
  return {
    exitCode: 0,
    stdout: '',
    stderr: '',
    fastPath: tier1Active ? 'tier1_active' : 'readonly_fast_allow',
    verdict: {
      triggered: false,
      decision: 'allow',
      reason: tier1Active
        ? 'Handled via Tier-1 fast path'
        : 'Read-only tool fast-allowed by PreToolUse Tier-1 fast path'
    }
  };
}

function extractFastPostToolText(event = {}) {
  const resp = event.tool_response ?? event.tool_output ?? event.toolOutput ?? event.output;
  if (typeof resp === 'string') return resp;
  if (resp && typeof resp === 'object') {
    const parts = [resp.stdout, resp.stderr, resp.output, resp.content, resp.error].filter(
      (x) => typeof x === 'string' && x.length > 0
    );
    return parts.length > 0 ? parts.join('\n') : '';
  }
  return resp !== undefined && resp !== null ? String(resp) : '';
}

function hasObjectFailureFields(obj) {
  if (!obj || typeof obj !== 'object') return false;
  const code = obj.exit_code ?? obj.exitCode ?? obj.returncode;
  return Boolean(
    obj.is_error === true ||
    obj.isError === true ||
    obj.succeeded === false ||
    obj.status === 'error' ||
    obj.status === 'failed' ||
    obj.error ||
    (typeof code === 'number' && code !== 0)
  );
}

function didFastToolExecutionFail(event = {}) {
  if (
    event.is_error === true ||
    event.isError === true ||
    event.succeeded === false ||
    Boolean(event.tool_error || event.error) ||
    (typeof event.exit_code === 'number' && event.exit_code !== 0) ||
    (typeof event.exitCode === 'number' && event.exitCode !== 0)
  ) {
    return true;
  }
  return hasObjectFailureFields(event.tool_response);
}

export function tryTier1PostToolFastPath(event = {}, options = {}) {
  const toolName = String(event?.tool_name || event?.toolName || 'Bash');
  const tier1Active = Boolean(
    options?.tier1Active || event?.tier1Active || globalThis.process?.env?.BURNOFF_TIER1_ACTIVE === '1'
  );
  const fastText = tier1Active && /^(?:Grep|Glob)$/i.test(toolName) ? extractFastPostToolText(event) : '';
  if (
    tier1Active &&
    /^(?:Grep|Glob)$/i.test(toolName) &&
    fastText.length < 16_000 &&
    !didFastToolExecutionFail(event) &&
    !/\bcch=(?!0+\b)[0-9a-f]{5,16}\b/i.test(fastText)
  ) {
    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
      fastPath: 'tier1_active',
      sanitized: { modified: false, offloaded: false, savedTokens: 0 }
    };
  }
  return null;
}

export default {
  resolveFastToolInput,
  hasInlineBudgetOpt,
  shouldInspectReadOnlyTools,
  hasSensitiveReadOnlyTarget,
  tryTier1PreToolFastPath,
  tryTier1PostToolFastPath
};
