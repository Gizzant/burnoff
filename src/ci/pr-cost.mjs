/**
 * @file src/ci/pr-cost.mjs
 * Git Branch & PR Token/USD Cost Attribution (`burnoff-pr-attribution/v1`).
 *
 * Correlates `git log <base>..HEAD --numstat` commits with Claude Code session steps
 * and Burnoff ledger entries without leaking OS home directories or `.claude/settings.local.json`.
 * Zero runtime dependencies, zero license gates, zero network calls.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getHomeDir } from '../config/paths.mjs';
import { loadBurnoffPolicy } from '../config/policy.mjs';
import {
  DEFAULT_UNMAPPED_CACHED_WEIGHT,
  detectAssumedModelAlias,
  getCatalogMetadata,
  resolveModelRateCard,
  resolveSubscriptionQuotaWeight,
  valuateCall
} from '../config/pricing.mjs';
import { attributeUncachedTokens } from '../config/uncached-attribution.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';
import { readLedgerEntries } from '../storage/ledger.mjs';
import {
  buildTranscriptTruncatedNotice,
  discoverClaudeCodeSessions,
  parseTranscriptIncremental
} from '../storage/jsonl-parser.mjs';
import { discoverAntigravityTranscripts, parseAntigravityTranscript } from '../storage/antigravity-parser.mjs';
import {
  discoverAntigravityConversationDbs,
  readAntigravityConversationDbMetrics,
  mergeAntigravitySessionSources
} from '../storage/telemetry-metrics.mjs';
import {
  PR_SUMMARY_FORMAT,
  PR_REPORT_SOURCES,
  resolvePrReportSource,
  DEFAULT_PR_SUMMARY_REL_PATH,
  buildPrSummary,
  writePrSummary,
  readPrSummary
} from './pr-summary.mjs';

export { PR_SUMMARY_FORMAT, DEFAULT_PR_SUMMARY_REL_PATH, buildPrSummary, writePrSummary, readPrSummary };

export const PR_ATTRIBUTION_FORMAT = 'burnoff-pr-attribution/v1';

const RING0_DETECTORS = new Set(['DET-01', 'DET-02', 'DET-03', 'DET-04', 'DET-05']);

function isExcludedLocalToolPath(relPath = '') {
  const norm = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .toLowerCase();
  return norm === '.claude/settings.local.json' || norm.endsWith('/.claude/settings.local.json');
}

export function sanitizeRelativeRepoPath(rawPath = '', cwd = '') {
  const input = String(rawPath || '').trim();
  if (!input) return '';
  let normalized = input.replace(/\\/g, '/');
  if (cwd) {
    const abs = path.isAbsolute(input) ? input : path.resolve(cwd, input);
    const rel = path.relative(cwd, abs).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      normalized = rel;
    }
  }
  const homeNorm = String(os.homedir() || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  if (homeNorm && normalized.toLowerCase().startsWith(`${homeNorm.toLowerCase()}/`)) {
    normalized = normalized.slice(homeNorm.length + 1);
  }
  normalized = normalized
    .replace(/^[A-Za-z]:\/Users\/[^/]+\//i, '')
    .replace(/^\/Users\/[^/]+\//i, '')
    .replace(/^\/home\/[^/]+\//i, '')
    .replace(/^file:\/\/\//i, '')
    .replace(/^\.\//, '');
  return normalized;
}

function pickUsdField(
  obj,
  keys = ['totalCostUsd', 'total_cost_usd', 'costUsd', 'cost_usd', 'amountUsd', 'amount_usd']
) {
  if (!obj || typeof obj !== 'object') return null;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null && Number.isFinite(Number(obj[k]))) {
      return Number(obj[k]);
    }
  }
  return null;
}

function sumProviderUsageList(list) {
  let total = 0;
  let found = false;
  for (const item of list) {
    const v = pickUsdField(item);
    if (v !== null) {
      total += v;
      found = true;
    } else if (Array.isArray(item?.results)) {
      for (const r of item.results) {
        const rv = pickUsdField(r);
        if (rv !== null) {
          total += rv;
          found = true;
        }
      }
    }
  }
  return found ? Number(total.toFixed(4)) : null;
}

/**
 * Returns true if `absFilePath` is inside `cwd` and currently tracked in git.
 * Used to reject PR-committed provider-usage exports that could otherwise spoof CI gates.
 */
export function isGitTrackedPath(cwd, absFilePath) {
  if (!cwd || !absFilePath) return false;
  const resolvedCwd = path.resolve(cwd);
  const resolvedTarget = path.resolve(absFilePath);
  const rel = path.relative(resolvedCwd, resolvedTarget);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  const probe = spawnSync('git', ['ls-files', '--error-unmatch', '--', rel.replace(/\\/g, '/')], {
    cwd: resolvedCwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore']
  });
  return probe.status === 0;
}

function canonicalizeHmacValue(value) {
  if (Array.isArray(value)) return value.map((item) => canonicalizeHmacValue(item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      if (value[k] !== undefined) out[k] = canonicalizeHmacValue(value[k]);
    }
    return out;
  }
  return value;
}

/**
 * Verifies an optional `integrity.signature` (HMAC-SHA256) on a parsed provider usage export.
 */
export function verifyProviderUsageHmac(parsed, hmacKey) {
  const key = String(hmacKey || '').trim();
  const sig = parsed?.integrity?.signature;
  if (!key || parsed?.integrity?.algorithm !== 'hmac-sha256' || typeof sig !== 'string' || !sig) {
    return false;
  }
  const clone = { ...parsed };
  delete clone.integrity;
  const canonical = canonicalizeHmacValue(clone);
  const expected = crypto.createHmac('sha256', key).update(JSON.stringify(canonical)).digest('hex');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expBuf);
}

function readProviderUsageExport(providerUsagePath, options = {}) {
  if (!providerUsagePath || typeof providerUsagePath !== 'string') return null;
  const abs = path.resolve(providerUsagePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Provider usage export not found: ${abs}`);
  }
  const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
  const hmacKey = String(options.billingHmacKey ?? process.env.BURNOFF_BILLING_HMAC_KEY ?? '').trim();
  if (hmacKey && !verifyProviderUsageHmac(parsed, hmacKey)) {
    throw new Error('Provider usage HMAC signature missing or invalid (BURNOFF_BILLING_HMAC_KEY verification failed).');
  }
  const direct = pickUsdField(parsed);
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.records)
      ? parsed.records
      : Array.isArray(parsed?.usage)
        ? parsed.usage
        : Array.isArray(parsed?.data)
          ? parsed.data
          : null;
  const totalCostUsd = direct !== null ? direct : list ? sumProviderUsageList(list) : null;
  if (totalCostUsd === null) return null;
  return {
    totalCostUsd: Number(totalCostUsd.toFixed(4)),
    perUserDailyUsd: pickUsdField(parsed, ['perUserDailyUsd', 'per_user_daily_usd']),
    teamWeeklyUsd: pickUsdField(parsed, ['teamWeeklyUsd', 'team_weekly_usd']),
    provider: typeof parsed?.provider === 'string' ? parsed.provider : null,
    scope: typeof parsed?.scope === 'string' ? parsed.scope.trim().toLowerCase() : null
  };
}

function resolveAttributionReportSource(options = {}, hasProviderUsage = false) {
  if (typeof options.source === 'string' && PR_REPORT_SOURCES.includes(options.source.trim().toLowerCase())) {
    return resolvePrReportSource(options.source);
  }
  if (process.env.BURNOFF_CI_GENERATED === '1') return 'ci-generated';
  if (hasProviderUsage) return 'provider-reported';
  return 'self-reported';
}

function makeCommittedProviderNotice() {
  return {
    code: 'PROVIDER_USAGE_COMMITTED_IN_REPO',
    message:
      'Refused git-tracked provider-usage file committed inside the PR branch. Provider billing must be fetched server-side outside the repo (e.g. $RUNNER_TEMP).'
  };
}

function buildOrgProviderUsageReport(report, usage) {
  const nextSource = report.source === 'ci-generated' ? 'ci-generated' : 'provider-reported';
  return {
    ok: true,
    report: {
      ...report,
      source: nextSource,
      providerUsageApplied: true,
      summary: {
        ...(report.summary || {}),
        reconciledCostUsd: report?.summary?.reconciledCostUsd ?? null,
        providerOrgTotalCostUsd: usage.totalCostUsd,
        providerPerUserDailyUsd: usage.perUserDailyUsd,
        providerTeamWeeklyUsd: usage.teamWeeklyUsd,
        providerSource: usage.provider,
        providerScope: 'org',
        attributionVariancePct: report?.summary?.attributionVariancePct ?? null
      }
    }
  };
}

function applyProviderUsageToReport(report, providerUsagePath, options = {}) {
  if (!providerUsagePath) return { ok: true, report };
  const cwd = options.cwd || process.cwd();
  if (!options.allowCommittedProviderUsage && isGitTrackedPath(cwd, path.resolve(providerUsagePath))) {
    return {
      ok: true,
      report: {
        ...report,
        providerUsageApplied: false,
        providerUsageUntrustedReason: 'committed_in_repo',
        notices: [...(Array.isArray(report?.notices) ? report.notices : []), makeCommittedProviderNotice()]
      }
    };
  }
  try {
    const usage = readProviderUsageExport(providerUsagePath, options);
    if (usage && Number.isFinite(usage.totalCostUsd)) {
      if (usage.scope === 'org') return buildOrgProviderUsageReport(report, usage);
      const estimatedCostUsd = Number(report?.summary?.estimatedCostUsd || 0);
      if (usage.scope === 'org') {
        return {
          ok: true,
          reconciledCostUsd: null,
          attributionVariancePct: null,
          providerOrgTotalCostUsd: usage.totalCostUsd,
          providerPerUserDailyUsd: usage.perUserDailyUsd,
          providerTeamWeeklyUsd: usage.teamWeeklyUsd,
          providerSource: usage.provider,
          providerScope: 'org',
          providerUsageApplied: true
        };
      }
      const reconciledCostUsd = usage.totalCostUsd;
      const attributionVariancePct =
        reconciledCostUsd > 0
          ? Number((((estimatedCostUsd - reconciledCostUsd) / reconciledCostUsd) * 100).toFixed(2))
          : 0;
      const nextSource = report.source === 'ci-generated' ? 'ci-generated' : 'provider-reported';
      return {
        ok: true,
        report: {
          ...report,
          source: nextSource,
          providerUsageApplied: true,
          summary: {
            ...(report.summary || {}),
            reconciledCostUsd,
            providerPerUserDailyUsd: usage.perUserDailyUsd,
            providerTeamWeeklyUsd: usage.teamWeeklyUsd,
            providerSource: usage.provider,
            attributionVariancePct
          }
        }
      };
    }
    return { ok: true, report };
  } catch (err) {
    return {
      ok: false,
      error: err?.message || String(err)
    };
  }
}

function parseGitLogNumstat(rawText = '', cwd = '') {
  const commits = [];
  let current = null;

  for (const line of String(rawText || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (line.startsWith('COMMIT|')) {
      const parts = line.split('|');
      const sha = parts[1] || '';
      const timestampIso = parts[2] || '';
      const author = parts[3] || '';
      const subject = parts.slice(4).join('|').trim();
      const parsedMs = Date.parse(timestampIso);
      current = {
        sha,
        shortSha: sha.slice(0, 7),
        timestampIso,
        timestampMs: Number.isFinite(parsedMs) ? parsedMs : 0,
        author,
        subject,
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
        totalLoc: 0
      };
      commits.push(current);
      continue;
    }
    if (!current) continue;
    const numMatch = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
    if (numMatch) {
      const additions = numMatch[1] === '-' ? 0 : Number(numMatch[1]);
      const deletions = numMatch[2] === '-' ? 0 : Number(numMatch[2]);
      const filePath = sanitizeRelativeRepoPath(numMatch[3], cwd);
      current.files.push({ filePath, additions, deletions });
      current.totalAdditions += additions;
      current.totalDeletions += deletions;
      current.totalLoc += additions + deletions;
    }
  }

  return commits;
}

/**
 * Runs local read-only `git log <base>..<head> --numstat` cleanly without shell expansion.
 */
/**
 * Parses an export `--since` value: a relative duration (`90m`, `12h`, `7d`, `2w`), an ISO date/datetime,
 * or (legacy) a git revision that resolves to a commit. Anything else is `invalid`.
 */
/**
 * @param {string} rawSince
 * @param {number} [nowMs]
 * @param {{ cwd?: string }} [opts]
 */
export function parseSinceOption(rawSince, nowMs = Date.now(), opts = {}) {
  const { cwd = undefined } = opts || {};
  const raw = String(rawSince ?? '').trim();
  if (!raw) return { kind: 'none' };
  const rel = raw.match(/^(\d+)\s*(m|h|d|w)$/i);
  if (rel) {
    const unitMs = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[rel[2].toLowerCase()];
    const sinceMs = nowMs - Number(rel[1]) * unitMs;
    return { kind: 'time', sinceMs, sinceIso: new Date(sinceMs).toISOString() };
  }
  if (/^\d{4}-\d{2}-\d{2}(?:[T ].*)?$/.test(raw)) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return { kind: 'time', sinceMs: ms, sinceIso: new Date(ms).toISOString() };
    return { kind: 'invalid', error: `Invalid --since date "${raw}"` };
  }
  if (/^[\w./@^~-]+$/.test(raw) && !raw.startsWith('-')) {
    try {
      execFileSync('git', ['rev-parse', '--verify', '--quiet', `${raw}^{commit}`], {
        cwd: path.resolve(cwd || process.cwd()),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      });
      return { kind: 'rev', rev: raw };
    } catch (err) {
      noteSuppressed('ci:pr_cost_verify_since_rev', err);
    }
  }
  return {
    kind: 'invalid',
    error: `Invalid --since value "${raw}" (expected a duration like 7d or 12h, an ISO date like 2026-11-20, or a git revision)`
  };
}

function resolveGitMergeBaseInfo(cwd, base = 'main', head = 'HEAD') {
  const repoDir = path.resolve(cwd || process.cwd());
  let mergeBaseMs = null;
  let headBranch = null;
  try {
    const mergeSha = String(
      execFileSync('git', ['merge-base', base, head], {
        cwd: repoDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      }) || ''
    ).trim();
    if (mergeSha) {
      const iso = String(
        execFileSync('git', ['show', '-s', '--format=%aI', mergeSha], {
          cwd: repoDir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore']
        }) || ''
      ).trim();
      const parsed = iso ? Date.parse(iso) : NaN;
      if (Number.isFinite(parsed) && parsed > 0) {
        mergeBaseMs = parsed;
      }
    }
  } catch (err) {
    noteSuppressed('ci:pr_cost_git_merge_base', err);
  }
  try {
    const branch = String(
      execFileSync('git', ['rev-parse', '--abbrev-ref', head], {
        cwd: repoDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      }) || ''
    ).trim();
    if (branch && branch !== 'HEAD') {
      headBranch = branch;
    }
  } catch (err) {
    noteSuppressed('ci:pr_cost_git_head_branch', err);
  }
  return { mergeBaseMs, headBranch };
}

export function collectGitBranchCommits(
  cwd,
  { base = 'main', head = 'HEAD', maxCommits = 100, since = null, fallbackToRecent = !since } = {}
) {
  const repoDir = path.resolve(cwd || process.cwd());
  const formatArg = '--format=COMMIT|%H|%aI|%an|%s';

  const runGit = (revRangeArgs) =>
    execFileSync('git', ['log', ...revRangeArgs, formatArg, '--numstat', '-n', String(maxCommits)], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });

  try {
    const raw = since ? runGit([head, `--since=${since}`]) : runGit([`${base}..${head}`]);
    return {
      ok: true,
      base,
      head,
      ...(since ? { since } : {}),
      fallbackUsed: false,
      commits: parseGitLogNumstat(raw, repoDir)
    };
  } catch (rangeErr) {
    if (!fallbackToRecent) {
      return { ok: false, base, head, commits: [], error: rangeErr?.message || String(rangeErr) };
    }
    try {
      const rawFallback = runGit([head]);
      return {
        ok: true,
        base,
        head,
        fallbackUsed: true,
        commits: parseGitLogNumstat(rawFallback, repoDir)
      };
    } catch (headErr) {
      return {
        ok: false,
        base,
        head,
        fallbackUsed: false,
        commits: [],
        error: headErr?.message || String(headErr)
      };
    }
  }
}

function firstDefinedNumber(objs, keys) {
  for (const obj of objs) {
    if (!obj || typeof obj !== 'object') continue;
    for (const key of keys) {
      if (obj[key] !== undefined && obj[key] !== null) return Number(obj[key]);
    }
  }
  return 0;
}

function collectStepTouchedFiles(step, cwd) {
  const filesTouched = new Set();
  const explicitFile = step.filePath || step.path || step.targetFile;
  if (explicitFile) {
    const clean = sanitizeRelativeRepoPath(explicitFile, cwd);
    if (clean) filesTouched.add(clean);
  }
  const calls = Array.isArray(step.toolCalls) ? step.toolCalls : Array.isArray(step.tool_calls) ? step.tool_calls : [];
  for (const c of calls) {
    const args = c?.args || c?.parameters || c?.Arguments || c?.input || {};
    const fp = args.file_path || args.Path || args.path || args.TargetFile || args.AbsolutePath;
    if (fp) {
      const clean = sanitizeRelativeRepoPath(fp, cwd);
      if (clean) filesTouched.add(clean);
    }
  }
  return Array.from(filesTouched);
}

function resolveStepOutputTokens(step, usage, rawOutTok, thinkTok, stepModel) {
  if (step.outputIncludesThinking !== undefined) {
    return step.outputIncludesThinking ? rawOutTok : rawOutTok + thinkTok;
  }
  const rateCard = stepModel ? resolveModelRateCard({ model: stepModel, label: step.label || '' }) : null;
  const includesThinking = rateCard ? rateCard.outputIncludesThinking !== false : true;
  return includesThinking ? rawOutTok : rawOutTok + thinkTok;
}

function isStepRing0(step) {
  if (step.ring0Violation) return true;
  const detector = String(step.detector || step.detectorId || '').toUpperCase();
  if (!RING0_DETECTORS.has(detector)) return false;
  return Boolean(step.blocked || step.decision === 'deny');
}

function extractStepMetadataFlags(step, cacheWrite1hTok) {
  return {
    tsMs: (() => {
      const rawTs = step.timestampMs ?? step.createdAt ?? step.created_at ?? step.timestamp ?? null;
      const parsed = typeof rawTs === 'number' ? rawTs : rawTs ? Date.parse(String(rawTs)) : NaN;
      return Number.isFinite(parsed) ? parsed : null;
    })(),
    hadCompactionBefore: Boolean(step.hadCompactionBefore),
    isCompactSummary: Boolean(step.isCompactSummary),
    isCompactionBoundary: Boolean(step.isCompactionBoundary),
    isSidechain: Boolean(step.isSidechain),
    entrypoint: step.entrypoint || null,
    effort: step.effort || '',
    thinkingEffort: step.thinkingEffort || '',
    acpCustomAgent: Boolean(step.acpCustomAgent || step.acpAgent),
    clientVersion: step.clientVersion || null,
    shapeHash: step.shapeHash || null,
    toolsetHash: step.toolsetHash || null,
    hadToolsetChange: Boolean(step.hadToolsetChange),
    hadMcpReload: Boolean(step.hadMcpReload),
    hadHookEdit: Boolean(step.hadHookEdit),
    disableExperimentalBetas: Boolean(
      step.disableExperimentalBetas ||
      step.claudeCodeDisableExperimentalBetas ||
      step.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS === '1' ||
      step.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS === 'true'
    ),
    cacheTtlTier: step.cacheTtlTier || (cacheWrite1hTok > 0 ? '1h' : '5m')
  };
}

function extractStepFields(step = {}, cwd = '') {
  const usage = step.tokenUsage || {};
  const srcs = [step, usage];
  const inTok = firstDefinedNumber(srcs, [
    'uncachedTokens',
    'uncachedInputTokens',
    'freshInputTokens',
    'inputTokens',
    'input_tokens'
  ]);
  const cacheWrite5mTok = firstDefinedNumber(srcs, [
    'cacheWrite5mTokens',
    'write5mTokens',
    'cache_write_5m_tokens',
    'cacheCreationEphemeral5mInputTokens'
  ]);
  const cacheWrite1hTok = firstDefinedNumber(srcs, [
    'cacheWrite1hTokens',
    'write1hTokens',
    'cache_write_1h_tokens',
    'cacheCreationEphemeral1hInputTokens'
  ]);
  const cacheCreationTok = firstDefinedNumber(srcs, ['cacheCreationTokens', 'cache_creation_input_tokens']);
  const cacheWriteTok = Math.max(cacheCreationTok, cacheWrite5mTok + cacheWrite1hTok);
  const cacheReadTok = firstDefinedNumber(srcs, ['cacheReadTokens', 'cache_read_input_tokens']);
  const rawOutTok = firstDefinedNumber(srcs, ['outputTokens', 'output_tokens']);
  const thinkTok = firstDefinedNumber(srcs, ['thinkingTokens', 'thinking_tokens']);
  const stepModel = step.model || step.modelId || usage.model || null;
  const outTok = resolveStepOutputTokens(step, usage, rawOutTok, thinkTok, stepModel);

  return {
    model: stepModel,
    label: step.label || null,
    gitBranch: step.gitBranch || step.branch || null,
    sessionId: step.sessionId || step.conv || 'default',
    stepIndex: step.stepIndex ?? null,
    inTok,
    cacheWrite5mTok,
    cacheWrite1hTok,
    cacheCreationTok,
    cacheWriteTok,
    cacheReadTok,
    outTok,
    thinkingTok: thinkTok,
    wasteTok: Number(step.wasteTokens ?? step.wastedTokens ?? 0),
    hasExplicitWaste: step.wasteTokens !== undefined || step.wastedTokens !== undefined,
    totalTok: inTok + cacheWriteTok + cacheReadTok + outTok,
    ...extractStepMetadataFlags(step, cacheWrite1hTok),
    filesTouched: collectStepTouchedFiles(step, cwd),
    isRing0: isStepRing0(step)
  };
}

function computeStepCostUsd(inTok, cacheReadTok, outTok, pricePerMillionUsd = 3.0, cacheWriteTok = 0) {
  return (
    ((inTok * 1.0 + cacheWriteTok * 1.25 + cacheReadTok * DEFAULT_UNMAPPED_CACHED_WEIGHT + outTok * 5.0) / 1_000_000) *
    pricePerMillionUsd
  );
}

function resolveUnknownRate(pathOpts) {
  const raw = pathOpts.unknownModelRateUsdPer1M;
  if (raw === null || raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function valuateUnknownStep(st, val, unknownRate) {
  if (unknownRate !== null) {
    const rateUsd = ((st.totalTok || 0) / 1_000_000) * unknownRate;
    return {
      usd: rateUsd,
      unknownModel: true,
      pricedViaUnknownRate: true,
      unknownModelId: String(st.model),
      quotaUnits: Number((rateUsd * (val.quotaWeight?.combinedQuotaMultiplier || 1)).toFixed(6)),
      quotaWeight: val.quotaWeight
    };
  }
  return {
    usd: 0,
    unknownModel: true,
    pricedViaUnknownRate: false,
    unknownModelId: String(st.model),
    quotaUnits: 0,
    quotaWeight: val.quotaWeight
  };
}

function buildValuateCallInput(step, pathOpts) {
  return {
    model: step.model || null,
    label: step.label || null,
    timestampMs: step.tsMs ?? null,
    uncachedTokens: step.inTok || 0,
    cachedTokens: step.cacheReadTok || 0,
    cacheWrite5mTokens: step.cacheWrite5mTok || 0,
    cacheWrite1hTokens: step.cacheWrite1hTok || 0,
    cacheCreationTokens: step.cacheCreationTok || 0,
    outputTokens: step.outTok || 0,
    entrypoint: step.entrypoint || null,
    effort: step.effort || '',
    thinkingEffort: step.thinkingEffort || '',
    acpCustomAgent: Boolean(step.acpCustomAgent),
    clientVersion: step.clientVersion || null,
    cwd: pathOpts.cwd ?? null,
    homeDir: pathOpts.homeDir ?? null
  };
}

function computeOverrideStepValuation(step, pricePerMillionUsd, hasExplicitPriceOverride) {
  const usd = computeStepCostUsd(
    step.inTok || 0,
    step.cacheReadTok || 0,
    step.outTok || 0,
    pricePerMillionUsd,
    step.cacheWriteTok || 0
  );
  const quotaWeight = resolveSubscriptionQuotaWeight({
    model: step.model || '',
    label: step.label || '',
    timestampMs: step.tsMs ?? null,
    effort: step.effort || '',
    thinkingEffort: step.thinkingEffort || '',
    entrypoint: step.entrypoint || null,
    acpCustomAgent: Boolean(step.acpCustomAgent),
    clientVersion: step.clientVersion || null
  });
  const missingInfo =
    !hasExplicitPriceOverride && !step.model ? { assumedModel: 'fallback-3usd-per-1m', modelLabel: '(missing)' } : {};
  return {
    usd,
    unknownModel: false,
    ...missingInfo,
    quotaUnits: Number((usd * (quotaWeight?.combinedQuotaMultiplier || 1)).toFixed(6)),
    quotaWeight
  };
}

function computeStepValuation(st, pricePerMillionUsd, hasExplicitPriceOverride, pathOpts = {}) {
  const step = st || {};
  const val = valuateCall(buildValuateCallInput(step, pathOpts));
  if (!hasExplicitPriceOverride && step.model) {
    if (val.totalEstimatedUsd !== null) {
      const aliasInfo = detectAssumedModelAlias(step.model, val.card?.modelId);
      const mult = val.quotaWeight?.combinedQuotaMultiplier || 1;
      return {
        usd: val.totalEstimatedUsd,
        unknownModel: false,
        assumedModel: aliasInfo.isAssumed ? aliasInfo.assumedModel : null,
        modelLabel: String(step.model),
        quotaUnits: val.normalizedQuotaBurnUnits ?? Number((val.totalEstimatedUsd * mult).toFixed(6)),
        quotaWeight: val.quotaWeight
      };
    }
    return valuateUnknownStep(step, val, resolveUnknownRate(pathOpts));
  }
  return computeOverrideStepValuation(step, pricePerMillionUsd, hasExplicitPriceOverride);
}

function loadPrSummaryWithProviderUsage(summaryPath, options, cwd, base, head) {
  const sumRes = readPrSummary(summaryPath, {
    cwd,
    head,
    expectedHeadSha: options.expectedHeadSha,
    wasteRatioBasis: options.wasteRatioBasis
  });
  if (!sumRes.ok) return { ok: false, errorResult: { ok: false, error: sumRes.error, code: sumRes.code, base, head } };
  const applied = applyProviderUsageToReport(sumRes.report, options.providerUsagePath, {
    cwd,
    billingHmacKey: options.billingHmacKey,
    allowCommittedProviderUsage: Boolean(options.allowCommittedProviderUsage)
  });
  if (!applied.ok) return { ok: false, errorResult: { ok: false, error: applied.error, base, head } };
  return { ok: true, report: applied.report };
}

function resolvePrCommitsAndSince(options, cwd, base, head) {
  const sinceInfo =
    typeof options.since === 'string' && options.since.trim()
      ? parseSinceOption(options.since, Date.now(), { cwd })
      : { kind: 'none' };
  if (sinceInfo.kind === 'invalid') {
    return { ok: false, errorResult: { ok: false, error: sinceInfo.error, base, head } };
  }
  const sinceMs = sinceInfo.kind === 'time' ? sinceInfo.sinceMs : null;
  const effectiveBase = sinceInfo.kind === 'rev' ? sinceInfo.rev : base;
  let commits = Array.isArray(options.commits) ? options.commits : null;
  let fallbackUsed = false;
  if (!commits) {
    const gitRes = collectGitBranchCommits(cwd, {
      base: effectiveBase,
      head,
      since: sinceInfo.kind === 'time' ? sinceInfo.sinceIso : null,
      fallbackToRecent: options.fallbackToRecent !== false && sinceInfo.kind === 'none'
    });
    if (!gitRes.ok) return { ok: false, errorResult: { ok: false, error: gitRes.error, base, head } };
    commits = gitRes.commits;
    fallbackUsed = gitRes.fallbackUsed;
  }
  return { ok: true, sinceInfo, sinceMs, effectiveBase, commits, fallbackUsed };
}

function loadDiskSessionSteps({ options, cwd, homeDir, explicitHomeDir }) {
  const rawSteps = [];
  const sessionMergeNotices = [];
  const maxSessions = Math.max(1, Number(options.maxSessions ?? 20));
  const clientOpt = String(options.client || 'auto')
    .trim()
    .toLowerCase();
  const includeClaude = clientOpt !== 'antigravity' && clientOpt !== 'ag';
  const includeAg = clientOpt === 'antigravity' || clientOpt === 'ag' || clientOpt === 'both' || clientOpt === 'auto';

  const claudeDiscovered = includeClaude ? discoverClaudeCodeSessions(homeDir, { cwd }).slice(0, maxSessions) : [];
  const agDiscovered = includeAg ? discoverAntigravityTranscripts({ homeDir, cwd }).slice(0, maxSessions) : [];
  const sessionCount = claudeDiscovered.length + agDiscovered.length;

  const agDbMap = new Map();
  if (agDiscovered.length > 0) {
    const dbPaths = discoverAntigravityConversationDbs({
      homeDir,
      conversationDirs: options.antigravityDbDir ? [options.antigravityDbDir] : null,
      maxDbs: 1000
    });
    for (const dp of dbPaths) agDbMap.set(path.basename(dp, '.db'), dp);
  }

  for (const meta of claudeDiscovered) {
    const parsed = parseTranscriptIncremental(meta.filePath, {
      homeDir: explicitHomeDir,
      tailBytes: options.tailBytes
    });
    if (parsed?.truncated) {
      sessionMergeNotices.push(buildTranscriptTruncatedNotice(meta.sessionId, parsed, options.tailBytes));
    }
    if (Array.isArray(parsed?.steps)) {
      rawSteps.push(...parsed.steps.map((st) => ({ ...st, sessionId: st.sessionId || meta.sessionId || 'default' })));
    }
  }
  for (const meta of agDiscovered) {
    const parsed = parseAntigravityTranscript(meta.filePath, { sessionId: meta.sessionId });
    const dbPath = agDbMap.get(meta.sessionId) || null;
    const merged = mergeAntigravitySessionSources({
      sessionId: meta.sessionId,
      dbResult: dbPath ? readAntigravityConversationDbMetrics(dbPath) : null,
      transcriptParsed: parsed
    });
    if (Array.isArray(merged.notices) && merged.notices.length > 0) sessionMergeNotices.push(...merged.notices);
    if (Array.isArray(merged.steps)) {
      rawSteps.push(...merged.steps.map((st) => ({ ...st, sessionId: st.sessionId || meta.sessionId || 'default' })));
    }
  }
  return { rawSteps, sessionCount, sessionMergeNotices };
}

function collectPrSessionSteps({ options, cwd, homeDir, explicitHomeDir, sinceMs }) {
  const rawSteps = [];
  const sessionMergeNotices = [];
  let sessionCount = 0;
  if (Array.isArray(options.steps)) {
    rawSteps.push(...options.steps);
    sessionCount = Math.max(sessionCount, options.steps.length > 0 ? 1 : 0);
  }
  if (Array.isArray(options.sessions)) {
    sessionCount = Math.max(sessionCount, options.sessions.length);
    for (const sess of options.sessions) {
      if (Array.isArray(sess?.steps)) rawSteps.push(...sess.steps);
    }
  }
  if (!Array.isArray(options.steps) && !Array.isArray(options.sessions) && options.readSessions !== false) {
    const disk = loadDiskSessionSteps({ options, cwd, homeDir, explicitHomeDir });
    rawSteps.push(...disk.rawSteps);
    sessionCount = disk.sessionCount;
    sessionMergeNotices.push(...disk.sessionMergeNotices);
  }
  const normalizedSteps = rawSteps
    .map((s) => extractStepFields(s, cwd))
    .filter((s) => sinceMs === null || !Number.isFinite(s.tsMs) || s.tsMs >= sinceMs);
  return { normalizedSteps, sessionCount, sessionMergeNotices };
}

function prepareSortedCommitsAndLedger({ commits, options, explicitHomeDir, cwd }) {
  const rawLedger = Array.isArray(options.ledgerEntries)
    ? options.ledgerEntries
    : options.readLedger !== false
      ? readLedgerEntries({ homeDir: explicitHomeDir, cwd })
      : [];

  const validTimestamps = commits.map((c) => c.timestampMs).filter((t) => Number.isFinite(t) && t > 0);
  const minCommitMs = validTimestamps.length ? Math.min(...validTimestamps) : -Infinity;
  const maxCommitMs = validTimestamps.length ? Math.max(...validTimestamps) : Infinity;

  const sortedCommits = [...commits]
    .map((c, origIdx) => ({
      ...c,
      origIdx,
      files: (Array.isArray(c.files) ? c.files : [])
        .map((f) => ({
          filePath: sanitizeRelativeRepoPath(f.filePath, cwd),
          additions: Number(f.additions || 0),
          deletions: Number(f.deletions || 0)
        }))
        .filter((f) => f.filePath && !isExcludedLocalToolPath(f.filePath))
    }))
    .sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0));

  for (const c of sortedCommits) {
    if (!c.totalLoc) {
      c.totalAdditions = c.files.reduce((s, f) => s + f.additions, 0);
      c.totalDeletions = c.files.reduce((s, f) => s + f.deletions, 0);
      c.totalLoc = c.totalAdditions + c.totalDeletions;
    }
  }

  const matchingLedger = rawLedger.filter((entry) => {
    if (entry?.cwd && path.resolve(String(entry.cwd)) !== cwd) return false;
    const rawTs = entry.timestamp ?? entry.ts ?? null;
    const tsMs = typeof rawTs === 'number' ? rawTs : rawTs ? Date.parse(String(rawTs)) : NaN;
    if (!Number.isFinite(tsMs) || !validTimestamps.length) return true;
    return tsMs >= minCommitMs - 30 * 60 * 1000 && tsMs <= maxCommitMs + 15 * 60 * 1000;
  });

  const ledgerSavedUsd = matchingLedger.reduce((s, e) => s + Number(e.savedUSD ?? e.savedUsd ?? 0), 0);
  const ledgerRing0Count = matchingLedger.filter(
    (e) =>
      Boolean(e?.ring0Violation) ||
      RING0_DETECTORS.has(String(e?.detectorId || e?.detector || '').toUpperCase()) ||
      String(e?.category || '').toUpperCase() === 'RING0_VIOLATION_BLOCKED'
  ).length;

  return { validTimestamps, minCommitMs, maxCommitMs, sortedCommits, ledgerSavedUsd, ledgerRing0Count };
}

function createStepMetricsTracker(pricePerMillionUsd, hasExplicitPriceOverride, valOpts) {
  const unpricedModelMap = new Map();
  const excludedMap = new Map();
  const elevatedModels = new Set();
  const tracker = {
    unpricedTokens: 0,
    excludedTokens: 0,
    excludedCostUsd: 0,
    sdkCliCalls: 0,
    acpCustomAgentCalls: 0,
    unpricedModelMap,
    excludedMap,
    elevatedModels
  };

  const valuate = (st) => computeStepValuation(st, pricePerMillionUsd, hasExplicitPriceOverride, valOpts);
  const recordQuotaWeight = (qw) => {
    if (!qw) return;
    if ((qw.subscriptionQuotaWeightPerUsd || 1) > 1 && qw.modelId) elevatedModels.add(qw.modelId);
    if (Array.isArray(qw.invocationTags) && qw.invocationTags.includes('sdk_cli_1.8x_heuristic'))
      tracker.sdkCliCalls += 1;
    if (Array.isArray(qw.invocationTags) && qw.invocationTags.includes('acp_custom_agent_4x'))
      tracker.acpCustomAgentCalls += 1;
  };
  const recordExcludedStep = (st, reason) => {
    const val = valuate(st);
    const sid = st.sessionId || 'default';
    const key = `${sid}::${reason}`;
    const cur = excludedMap.get(key) || { sessionId: sid, reason, tokens: 0, costUsd: 0, calls: 0 };
    cur.tokens += st.totalTok;
    cur.costUsd = Number((cur.costUsd + val.usd).toFixed(4));
    cur.calls += 1;
    excludedMap.set(key, cur);
    tracker.excludedTokens += st.totalTok;
    tracker.excludedCostUsd += val.usd;
  };
  const recordStepModelAccounting = (st, val) => {
    if (!val.unknownModel && !val.assumedModel) return;
    if (val.unknownModel && !val.pricedViaUnknownRate) tracker.unpricedTokens += st.totalTok;
    const modelKey = val.unknownModel
      ? val.unknownModelId || String(st.model || 'unknown')
      : val.modelLabel || String(st.model || '(missing)');
    const cur = unpricedModelMap.get(modelKey) || {
      model: modelKey,
      tokens: 0,
      calls: 0,
      ...(!val.unknownModel && val.assumedModel ? { assumedModel: val.assumedModel } : {})
    };
    cur.tokens += st.totalTok;
    cur.calls += 1;
    unpricedModelMap.set(modelKey, cur);
  };

  return { tracker, valuate, recordQuotaWeight, recordExcludedStep, recordStepModelAccounting };
}

function findCommitIndexForStep(st, sortedCommits, validTimestamps, windowStart, windowEnd) {
  let assignedIdx = -1;
  if (st.tsMs !== null && validTimestamps.length > 0) {
    if (st.tsMs < windowStart) return { status: 'excluded', reason: 'before-window' };
    if (st.tsMs > windowEnd) return { status: 'excluded', reason: 'after-window' };
    for (let i = 0; i < sortedCommits.length; i++) {
      const prevMs = i > 0 ? sortedCommits[i - 1].timestampMs : windowStart;
      const curMs =
        i === sortedCommits.length - 1
          ? Math.max(sortedCommits[i].timestampMs, windowEnd)
          : sortedCommits[i].timestampMs;
      if (st.tsMs >= prevMs && st.tsMs <= curMs) {
        assignedIdx = i;
        break;
      }
    }
  }
  if (assignedIdx === -1 && st.filesTouched.length > 0 && sortedCommits.length > 0) {
    assignedIdx = sortedCommits.findIndex((c) => c.files.some((cf) => st.filesTouched.includes(cf.filePath)));
  }
  return { status: 'ok', assignedIdx };
}

function assignStepsToCommitBuckets({
  normalizedSteps,
  sortedCommits,
  validTimestamps,
  headBranch,
  windowStart,
  windowEnd,
  helpers
}) {
  const commitBuckets = new Map(sortedCommits.map((_, idx) => [idx, []]));
  const attributedSessionIds = new Set();
  const matchedAttrSteps = [];
  const unmatched = { in: 0, write: 0, cache: 0, out: 0, usd: 0, quotaUnits: 0, waste: 0, ring0: 0 };

  for (const st of normalizedSteps) {
    if (headBranch && st.gitBranch && st.gitBranch !== headBranch) {
      helpers.recordExcludedStep(st, 'other-branch');
      continue;
    }
    const placement = findCommitIndexForStep(st, sortedCommits, validTimestamps, windowStart, windowEnd);
    if (placement.status === 'excluded') {
      helpers.recordExcludedStep(st, placement.reason);
      continue;
    }
    if (placement.assignedIdx >= 0) {
      if (st.totalTok > 0) attributedSessionIds.add(st.sessionId || 'default');
      commitBuckets.get(placement.assignedIdx).push(st);
      if (!st.hasExplicitWaste) matchedAttrSteps.push(st);
    } else if (sortedCommits.length > 0 && st.tsMs === null) {
      if (st.totalTok > 0) attributedSessionIds.add(st.sessionId || 'default');
      const val = helpers.valuate(st);
      helpers.recordStepModelAccounting(st, val);
      unmatched.in += st.inTok;
      unmatched.write += st.cacheWriteTok;
      unmatched.cache += st.cacheReadTok;
      unmatched.out += st.outTok;
      unmatched.usd += val.usd;
      unmatched.quotaUnits += val.quotaUnits;
      helpers.recordQuotaWeight(val.quotaWeight);
      unmatched.waste += st.wasteTok;
      if (st.isRing0) unmatched.ring0 += 1;
      if (!st.hasExplicitWaste) matchedAttrSteps.push(st);
    }
  }
  return { commitBuckets, attributedSessionIds, matchedAttrSteps, unmatched };
}

function computeInferredWasteAttribution(matchedAttrSteps, options, excludeUpstreamBugHeuristics) {
  if (matchedAttrSteps.length < 1) return null;
  const attrCalls = matchedAttrSteps.map((st, idx) => ({
    conv: st.sessionId || 'default',
    idx: st.stepIndex ?? idx,
    model: st.model || 'claude-sonnet-5-5',
    label: st.label || null,
    freshInputTokens: st.inTok,
    cacheCreationTokens: st.cacheWriteTok,
    cacheCreationEphemeral5mInputTokens: st.cacheWrite5mTok,
    cacheCreationEphemeral1hInputTokens: st.cacheWrite1hTok,
    cacheReadTokens: st.cacheReadTok,
    outputTokens: st.outTok,
    createdAt: st.tsMs,
    hadCompactionBefore: st.hadCompactionBefore,
    isCompactSummary: st.isCompactSummary,
    isCompactionBoundary: st.isCompactionBoundary,
    isSidechain: st.isSidechain,
    entrypoint: st.entrypoint,
    shapeHash: st.shapeHash,
    toolsetHash: st.toolsetHash,
    hadToolsetChange: st.hadToolsetChange,
    hadMcpReload: st.hadMcpReload,
    hadHookEdit: st.hadHookEdit,
    appendedPositionsSincePrevCall: Number(st.appendedPositionsSincePrevCall ?? 0),
    disableExperimentalBetas: st.disableExperimentalBetas,
    cacheTtlTier: st.cacheTtlTier
  }));
  return attributeUncachedTokens(attrCalls, {
    claudeCodeVersion: options.claudeCodeVersion || null,
    disableExperimentalBetas: Boolean(options.disableExperimentalBetas),
    excludeUpstreamBugHeuristics,
    env: options.env || null
  });
}

function buildCommitRowsAndFileAgg({ sortedCommits, commitBuckets, unmatched, ledgerRing0Count, helpers }) {
  const totalBranchLoc = sortedCommits.reduce((s, c) => s + Math.max(1, c.totalLoc || 0), 0);
  const fileAggMap = new Map();
  const sums = {
    in: 0,
    write: 0,
    cache: 0,
    out: 0,
    costUsd: 0,
    quotaUnits: 0,
    waste: 0,
    ring0: unmatched.ring0 + ledgerRing0Count
  };

  const commitRows = sortedCommits.map((c, idx) => {
    const bucket = commitBuckets.get(idx) || [];
    const locShare = totalBranchLoc > 0 ? Math.max(1, c.totalLoc || 0) / totalBranchLoc : 0;
    const cIn = bucket.reduce((s, st) => s + st.inTok, 0) + Math.round(unmatched.in * locShare);
    const cWrite = bucket.reduce((s, st) => s + st.cacheWriteTok, 0) + Math.round(unmatched.write * locShare);
    const cCache = bucket.reduce((s, st) => s + st.cacheReadTok, 0) + Math.round(unmatched.cache * locShare);
    const cOut = bucket.reduce((s, st) => s + st.outTok, 0) + Math.round(unmatched.out * locShare);
    const cWaste = bucket.reduce((s, st) => s + st.wasteTok, 0) + Math.round(unmatched.waste * locShare);
    const cRing0 = bucket.filter((st) => st.isRing0).length;
    const cTotal = cIn + cWrite + cCache + cOut;
    const cDenom = cIn + cWrite + cCache;
    let bucketUsdSum = 0;
    let bucketQuotaSum = 0;
    for (const st of bucket) {
      const val = helpers.valuate(st);
      helpers.recordStepModelAccounting(st, val);
      bucketUsdSum += val.usd;
      bucketQuotaSum += val.quotaUnits;
      helpers.recordQuotaWeight(val.quotaWeight);
    }
    const rawBucketUsd = bucketUsdSum + unmatched.usd * locShare;
    const rawBucketQuotaUnits = bucketQuotaSum + unmatched.quotaUnits * locShare;
    const cCostUsd = Number(rawBucketUsd.toFixed(4));
    sums.in += cIn;
    sums.write += cWrite;
    sums.cache += cCache;
    sums.out += cOut;
    sums.costUsd += rawBucketUsd;
    sums.quotaUnits += rawBucketQuotaUnits;
    sums.waste += cWaste;
    sums.ring0 += cRing0;

    const fileLocSum = c.files.reduce((s, f) => s + Math.max(1, f.additions + f.deletions), 0);
    for (const f of c.files) {
      const share = fileLocSum > 0 ? Math.max(1, f.additions + f.deletions) / fileLocSum : 0;
      const cur = fileAggMap.get(f.filePath) || {
        filePath: f.filePath,
        commits: 0,
        additions: 0,
        deletions: 0,
        attributedTokens: 0,
        estimatedCostUsd: 0
      };
      cur.commits += 1;
      cur.additions += f.additions;
      cur.deletions += f.deletions;
      cur.attributedTokens += Math.round(cTotal * share);
      cur.estimatedCostUsd = Number((cur.estimatedCostUsd + cCostUsd * share).toFixed(4));
      fileAggMap.set(f.filePath, cur);
    }

    return {
      sha: c.sha,
      shortSha: c.shortSha,
      timestampIso: c.timestampIso,
      author: c.author,
      subject: c.subject,
      filesChanged: c.files.length,
      additions: c.totalAdditions,
      deletions: c.totalDeletions,
      attributedTokens: cTotal,
      inputTokens: cIn,
      cacheWriteTokens: cWrite,
      cacheReadTokens: cCache,
      outputTokens: cOut,
      wasteTokens: cWaste,
      cacheHitPct: cDenom > 0 ? Math.round((cCache / cDenom) * 100) : 0,
      estimatedCostUsd: cCostUsd,
      estimatedQuotaUnits: Number(rawBucketQuotaUnits.toFixed(4)),
      ring0Violations: cRing0
    };
  });

  return { commitRows, fileAggMap, sums };
}

function distributeInferredWasteAcrossCommits(commitRows, explicitWasteTokens, selectedInferredWaste) {
  if (selectedInferredWaste <= 0) return explicitWasteTokens;
  if (commitRows.length > 0) {
    const totalInputForShare = commitRows.reduce((s, r) => s + Math.max(1, r.inputTokens + r.cacheWriteTokens), 0);
    let distributed = 0;
    for (let i = 0; i < commitRows.length; i++) {
      const shareTok =
        i === commitRows.length - 1
          ? Math.max(0, selectedInferredWaste - distributed)
          : Math.round(
              (selectedInferredWaste * Math.max(1, commitRows[i].inputTokens + commitRows[i].cacheWriteTokens)) /
                totalInputForShare
            );
      commitRows[i].wasteTokens += shareTok;
      distributed += shareTok;
    }
  }
  return explicitWasteTokens + selectedInferredWaste;
}

function resolveProviderReconciliation(providerUsagePath, estimatedCostUsd, base, head, options = {}) {
  if (!providerUsagePath) {
    return {
      ok: true,
      reconciledCostUsd: null,
      attributionVariancePct: null,
      providerPerUserDailyUsd: null,
      providerTeamWeeklyUsd: null,
      providerSource: null
    };
  }
  const cwd = options.cwd || process.cwd();
  if (!options.allowCommittedProviderUsage && isGitTrackedPath(cwd, path.resolve(providerUsagePath))) {
    return {
      ok: true,
      reconciledCostUsd: null,
      attributionVariancePct: null,
      providerPerUserDailyUsd: null,
      providerTeamWeeklyUsd: null,
      providerSource: null,
      providerUsageApplied: false,
      untrustedReason: 'committed_in_repo',
      notice: makeCommittedProviderNotice()
    };
  }
  try {
    const usage = readProviderUsageExport(providerUsagePath, options);
    if (!usage || !Number.isFinite(usage.totalCostUsd)) {
      return {
        ok: true,
        reconciledCostUsd: null,
        attributionVariancePct: null,
        providerPerUserDailyUsd: null,
        providerTeamWeeklyUsd: null,
        providerSource: null
      };
    }
    if (usage.scope === 'org') {
      return {
        ok: true,
        reconciledCostUsd: null,
        attributionVariancePct: null,
        providerOrgTotalCostUsd: usage.totalCostUsd,
        providerPerUserDailyUsd: usage.perUserDailyUsd,
        providerTeamWeeklyUsd: usage.teamWeeklyUsd,
        providerSource: usage.provider,
        providerScope: 'org',
        providerUsageApplied: true
      };
    }
    const reconciledCostUsd = usage.totalCostUsd;
    const attributionVariancePct =
      reconciledCostUsd > 0
        ? Number((((estimatedCostUsd - reconciledCostUsd) / reconciledCostUsd) * 100).toFixed(2))
        : 0;
    return {
      ok: true,
      reconciledCostUsd,
      attributionVariancePct,
      providerPerUserDailyUsd: usage.perUserDailyUsd,
      providerTeamWeeklyUsd: usage.teamWeeklyUsd,
      providerSource: usage.provider,
      providerUsageApplied: true
    };
  } catch (err) {
    return { ok: false, errorResult: { ok: false, error: err?.message || String(err), base, head } };
  }
}

function buildCombinedPrNotices({
  wasteAttr,
  sessionMergeNotices,
  unpricedModels,
  unpricedTokens,
  excludedTokens,
  excludedCostUsd,
  excludedSessions
}) {
  const combinedNotices = [];
  const seenNoticeKeys = new Set();
  for (const n of [...(Array.isArray(wasteAttr?.notices) ? wasteAttr.notices : []), ...sessionMergeNotices]) {
    if (!n || !n.code) continue;
    const key = `${n.code}:${n.sessionId || ''}`;
    if (seenNoticeKeys.has(key)) continue;
    seenNoticeKeys.add(key);
    combinedNotices.push(n);
  }
  if (unpricedModels.length > 0) {
    const modelDesc = unpricedModels
      .map((m) => (m.assumedModel ? `${m.model} (assumed: ${m.assumedModel})` : m.model))
      .join(', ');
    combinedNotices.push({
      code: 'UNPRICED_USAGE',
      message: `Unpriced or assumed model usage detected (${modelDesc}; ${unpricedTokens.toLocaleString('en-US')} unpriced tokens).`
    });
  }
  if (excludedTokens > 0) {
    const reasons = [...new Set(excludedSessions.map((s) => s.reason))].join(', ');
    combinedNotices.push({
      code: 'UNATTRIBUTED_USAGE',
      message: `${excludedTokens.toLocaleString('en-US')} tokens ($${excludedCostUsd.toFixed(4)}) from ${excludedSessions.length} session slice(s) were outside the attribution window (${reasons}).`
    });
  }
  return combinedNotices;
}

function resolveAttributionWindowAndPolicy(
  cwd,
  options,
  sinceInfo,
  effectiveBase,
  head,
  validTimestamps,
  minCommitMs,
  maxCommitMs
) {
  const loadedPolicy = loadBurnoffPolicy(cwd);
  const unknownModelRateUsdPer1M =
    options.unknownModelRateUsdPer1M !== undefined
      ? options.unknownModelRateUsdPer1M
      : (loadedPolicy?.ciBudgetGate?.unknownModelRateUsdPer1M ?? null);
  const excludeUpstreamBugHeuristics = Boolean(
    options.excludeUpstreamBugHeuristics ?? loadedPolicy?.ciBudgetGate?.excludeUpstreamBugHeuristics
  );
  const gitMergeInfo =
    sinceInfo.kind === 'none'
      ? resolveGitMergeBaseInfo(cwd, effectiveBase, head)
      : { mergeBaseMs: null, headBranch: null };
  const windowStart =
    validTimestamps.length > 0
      ? Math.min(
          Number.isFinite(gitMergeInfo.mergeBaseMs) ? gitMergeInfo.mergeBaseMs : Infinity,
          minCommitMs - 30 * 60 * 1000
        )
      : -Infinity;
  const windowEnd = validTimestamps.length > 0 ? maxCommitMs + 15 * 60 * 1000 : Infinity;
  return {
    unknownModelRateUsdPer1M,
    excludeUpstreamBugHeuristics,
    headBranch: options.headBranch || gitMergeInfo.headBranch,
    windowStart,
    windowEnd
  };
}

function buildPrSummaryBlock({
  sessionCount,
  matchedSessionCount,
  sortedCommits,
  commitRows,
  sums,
  ledgerSavedUsd,
  wasteAttr,
  helpers,
  recon,
  excludeUpstreamBugHeuristics,
  wasteRatioBasis,
  grossWasteTokens,
  actionableWasteTokens,
  unpricedModels,
  excludedSessions,
  excludedCostUsd
}) {
  const totalTokens = sums.in + sums.write + sums.cache + sums.out;
  const cacheDenom = sums.in + sums.write + sums.cache;
  const estimatedCostUsd = Number(sums.costUsd.toFixed(4));
  const totalAdditions = sortedCommits.reduce((s, c) => s + c.totalAdditions, 0);
  const totalDeletions = sortedCommits.reduce((s, c) => s + c.totalDeletions, 0);
  const totalLoc = totalAdditions + totalDeletions;
  const grossWasteRatioPct = totalTokens > 0 ? Math.round((grossWasteTokens / totalTokens) * 100) : 0;
  const actionableWasteRatioPct = totalTokens > 0 ? Math.round((actionableWasteTokens / totalTokens) * 100) : 0;
  const wasteSummary = wasteAttr?.wasteSummary || {};
  const quotaWeightsDisclosure =
    helpers.tracker.acpCustomAgentCalls > 0
      ? 'est.; weights: Carbon/Argon 3.0x, sdk-cli 1.8x heuristic, ACP --agent 4.0x, baseline 1.0x'
      : 'est.; weights: Carbon/Argon 3.0x, sdk-cli 1.8x heuristic, baseline 1.0x';

  return {
    sessionCount,
    matchedSessionCount,
    totalCommits: commitRows.length,
    totalFilesChanged: new Set(commitRows.flatMap((_, idx) => sortedCommits[idx].files.map((f) => f.filePath))).size,
    totalAdditions,
    totalDeletions,
    totalLoc,
    totalInputTokens: sums.in,
    totalCacheWriteTokens: sums.write,
    totalCacheReadTokens: sums.cache,
    totalOutputTokens: sums.out,
    totalTokens,
    cacheHitPct: cacheDenom > 0 ? Math.round((sums.cache / cacheDenom) * 100) : 0,
    estimatedCostUsd,
    reconciledCostUsd: recon.reconciledCostUsd,
    ...(recon.providerOrgTotalCostUsd !== undefined ? { providerOrgTotalCostUsd: recon.providerOrgTotalCostUsd } : {}),
    providerPerUserDailyUsd: recon.providerPerUserDailyUsd ?? null,
    providerTeamWeeklyUsd: recon.providerTeamWeeklyUsd ?? null,
    providerSource: recon.providerSource ?? null,
    ...(recon.providerScope ? { providerScope: recon.providerScope } : {}),
    attributionVariancePct: recon.attributionVariancePct,
    estimatedSavedUsd: Number(ledgerSavedUsd.toFixed(4)),
    estimatedQuotaUnits: Number(sums.quotaUnits.toFixed(4)),
    quotaUnitLabel: 'Q-units',
    quotaWeightsDisclosure,
    quotaBreakdown: {
      unit: 'Q-units',
      estimated: true,
      totalQuotaUnits: Number(sums.quotaUnits.toFixed(4)),
      effectiveMultiplier: estimatedCostUsd > 0 ? Number((sums.quotaUnits / estimatedCostUsd).toFixed(2)) : 1,
      elevatedModels: [...helpers.tracker.elevatedModels].sort(),
      sdkCliCalls: helpers.tracker.sdkCliCalls,
      acpCustomAgentCalls: helpers.tracker.acpCustomAgentCalls
    },
    wasteRatioBasis,
    excludeUpstreamBugHeuristics,
    grossWasteTokens,
    grossWasteRatioPct,
    detectedUpstreamTokens: Number(wasteSummary.detectedUpstreamTokens || 0),
    excludedUpstreamTokens: Number(wasteSummary.excludedUpstreamTokens || 0),
    excludedUpstreamSharePct: Number(wasteSummary.excludedUpstreamSharePct || 0),
    appendFloorTokens: Number(wasteSummary.appendFloorTokens || 0),
    upstreamEvictionTokens: Number(wasteSummary.upstreamEvictionTokens || 0),
    evictionByPattern: wasteSummary.evictionByPattern || {},
    actionableWasteTokens,
    actionableWasteRatioPct,
    estimatedWasteTokens: sums.waste,
    wasteRatioPct: wasteRatioBasis === 'gross' ? grossWasteRatioPct : actionableWasteRatioPct,
    ring0Violations: sums.ring0,
    usdPer100Loc: totalLoc > 0 ? Number(((estimatedCostUsd / totalLoc) * 100).toFixed(4)) : 0,
    unpricedModels,
    unpricedTokens: helpers.tracker.unpricedTokens,
    excludedSessions,
    excludedTokens: helpers.tracker.excludedTokens,
    excludedCostUsd
  };
}

function formatPrAttributionResult(args) {
  const { effectiveBase, head, sinceInfo, fallbackUsed, fileAggMap, wasteAttr, sessionMergeNotices, helpers, source } =
    args;
  const unpricedModels = Array.from(helpers.tracker.unpricedModelMap.values());
  const excludedSessions = Array.from(helpers.tracker.excludedMap.values());
  const excludedCostUsd = Number(helpers.tracker.excludedCostUsd.toFixed(4));
  const topCostFiles = Array.from(fileAggMap.values())
    .filter((f) => f.filePath && !isExcludedLocalToolPath(f.filePath))
    .sort((a, b) => b.attributedTokens - a.attributedTokens || b.estimatedCostUsd - a.estimatedCostUsd)
    .slice(0, 10);

  const notices = buildCombinedPrNotices({
    wasteAttr,
    sessionMergeNotices,
    unpricedModels,
    unpricedTokens: helpers.tracker.unpricedTokens,
    excludedTokens: helpers.tracker.excludedTokens,
    excludedCostUsd,
    excludedSessions
  });
  if (args.recon?.notice) {
    notices.push(args.recon.notice);
  }

  return {
    ok: true,
    format: PR_ATTRIBUTION_FORMAT,
    source: resolvePrReportSource(source),
    ...(args.recon?.providerUsageApplied !== undefined
      ? { providerUsageApplied: args.recon.providerUsageApplied }
      : {}),
    ...(args.recon?.untrustedReason ? { providerUsageUntrustedReason: args.recon.untrustedReason } : {}),
    pricingMeta: getCatalogMetadata({ nowMs: args.nowMs }),
    generatedAt: new Date().toISOString(),
    base: effectiveBase,
    head,
    ...(sinceInfo.kind === 'time' ? { since: sinceInfo.sinceIso } : {}),
    fallbackUsed,
    summary: buildPrSummaryBlock({ ...args, unpricedModels, excludedSessions, excludedCostUsd }),
    notices,
    uncachedAttribution: wasteAttr,
    commits: args.commitRows,
    topCostFiles
  };
}

function tryAutoLoadDefaultSummary({ options, cwd, base, head, matchedSessionCount, sessionCount, sums, helpers }) {
  const totalTokens = sums.in + sums.write + sums.cache + sums.out;
  const emptyRun =
    matchedSessionCount === 0 && sessionCount === 0 && totalTokens === 0 && helpers.tracker.excludedTokens === 0;
  if (
    !emptyRun ||
    Array.isArray(options.steps) ||
    Array.isArray(options.sessions) ||
    options.autoLoadSummary === false
  ) {
    return null;
  }
  const defaultSummaryAbs = path.join(cwd, DEFAULT_PR_SUMMARY_REL_PATH);
  return fs.existsSync(defaultSummaryAbs)
    ? loadPrSummaryWithProviderUsage(defaultSummaryAbs, options, cwd, base, head)
    : null;
}

function applyInferredWasteDistribution(wasteAttr, sums, commitRows, options) {
  const wasteSummary = wasteAttr?.wasteSummary || {};
  const attrActionableWaste = Number(wasteSummary.actionableWasteTokens || 0);
  const attrGrossWaste = Number(wasteSummary.grossWasteTokens || 0);
  const wasteRatioBasis =
    String(options.wasteRatioBasis || 'actionable')
      .trim()
      .toLowerCase() === 'gross'
      ? 'gross'
      : 'actionable';
  const grossWasteTokens = sums.waste + attrGrossWaste;
  const actionableWasteTokens = sums.waste + attrActionableWaste;
  sums.waste = distributeInferredWasteAcrossCommits(
    commitRows,
    sums.waste,
    wasteRatioBasis === 'gross' ? attrGrossWaste : attrActionableWaste
  );
  return { wasteRatioBasis, grossWasteTokens, actionableWasteTokens };
}

/**
 * Builds Git branch / PR token and USD attribution report.
 */
export function buildPrCostAttribution(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const explicitHomeDir = typeof options.homeDir === 'string' && options.homeDir.trim() ? options.homeDir.trim() : null;
  const homeDir = explicitHomeDir || getHomeDir();
  const base = String(options.base || 'main');
  const head = String(options.head || 'HEAD');

  if (typeof options.summaryPath === 'string' && options.summaryPath.trim()) {
    const loaded = loadPrSummaryWithProviderUsage(options.summaryPath.trim(), options, cwd, base, head);
    return loaded.ok ? loaded.report : loaded.errorResult;
  }

  const resolvedCommits = resolvePrCommitsAndSince(options, cwd, base, head);
  if (!resolvedCommits.ok) return resolvedCommits.errorResult;
  const { sinceInfo, sinceMs, effectiveBase, commits, fallbackUsed } = resolvedCommits;

  const {
    normalizedSteps,
    sessionCount: matchedSessionCount,
    sessionMergeNotices
  } = collectPrSessionSteps({
    options,
    cwd,
    homeDir,
    explicitHomeDir,
    sinceMs
  });
  const { validTimestamps, minCommitMs, maxCommitMs, sortedCommits, ledgerSavedUsd, ledgerRing0Count } =
    prepareSortedCommitsAndLedger({ commits, options, explicitHomeDir, cwd });

  const cfg = resolveAttributionWindowAndPolicy(
    cwd,
    options,
    sinceInfo,
    effectiveBase,
    head,
    validTimestamps,
    minCommitMs,
    maxCommitMs
  );
  const helpers = createStepMetricsTracker(
    Number(options.pricePerMillionUsd || 3.0),
    options.pricePerMillionUsd !== undefined && options.pricePerMillionUsd !== null,
    { cwd, homeDir: explicitHomeDir, unknownModelRateUsdPer1M: cfg.unknownModelRateUsdPer1M }
  );
  const { commitBuckets, attributedSessionIds, matchedAttrSteps, unmatched } = assignStepsToCommitBuckets({
    normalizedSteps,
    sortedCommits,
    validTimestamps,
    headBranch: cfg.headBranch,
    windowStart: cfg.windowStart,
    windowEnd: cfg.windowEnd,
    helpers
  });

  const sessionCount = attributedSessionIds.size;
  const wasteAttr = computeInferredWasteAttribution(matchedAttrSteps, options, cfg.excludeUpstreamBugHeuristics);
  const { commitRows, fileAggMap, sums } = buildCommitRowsAndFileAgg({
    sortedCommits,
    commitBuckets,
    unmatched,
    ledgerRing0Count,
    helpers
  });

  const { wasteRatioBasis, grossWasteTokens, actionableWasteTokens } = applyInferredWasteDistribution(
    wasteAttr,
    sums,
    commitRows,
    options
  );

  const autoLoaded = tryAutoLoadDefaultSummary({
    options,
    cwd,
    base,
    head,
    matchedSessionCount,
    sessionCount,
    sums,
    helpers
  });
  if (autoLoaded) return autoLoaded.ok ? autoLoaded.report : autoLoaded.errorResult;

  const recon = resolveProviderReconciliation(options.providerUsagePath, Number(sums.costUsd.toFixed(4)), base, head, {
    cwd,
    billingHmacKey: options.billingHmacKey,
    allowCommittedProviderUsage: Boolean(options.allowCommittedProviderUsage)
  });
  if (!recon.ok) return recon.errorResult;
  const source = resolveAttributionReportSource(
    options,
    recon.reconciledCostUsd !== null || recon.providerUsageApplied === true
  );

  return formatPrAttributionResult({
    effectiveBase,
    head,
    sinceInfo,
    fallbackUsed,
    sessionCount,
    matchedSessionCount,
    sortedCommits,
    commitRows,
    fileAggMap,
    sums,
    ledgerSavedUsd,
    wasteAttr,
    sessionMergeNotices,
    helpers,
    recon,
    source,
    nowMs: options.nowMs,
    excludeUpstreamBugHeuristics: cfg.excludeUpstreamBugHeuristics,
    wasteRatioBasis,
    grossWasteTokens,
    actionableWasteTokens
  });
}

function csvCell(value) {
  const s = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Flattens a PR attribution report into CSV: one `commit` row per commit plus a trailing `summary` row.
 */
export function formatPrAttributionCsv(report = {}) {
  const isPrimitive = (v) => v === null || ['string', 'number', 'boolean'].includes(typeof v);
  const commitRows = (Array.isArray(report.commits) ? report.commits : []).map((c) => ({ row_type: 'commit', ...c }));
  const summaryRow = { row_type: 'summary', ...(report.summary || {}) };
  const rows = [...commitRows, summaryRow];
  const columns = ['row_type'];
  for (const row of rows) {
    for (const [key, value] of Object.entries(row)) {
      if (isPrimitive(value) && !columns.includes(key)) columns.push(key);
    }
  }
  const lines = [columns.map(csvCell).join(',')];
  for (const row of rows) {
    lines.push(columns.map((col) => csvCell(isPrimitive(row[col]) ? row[col] : '')).join(','));
  }
  return lines.join('\n') + '\n';
}

function formatUpstreamBreakdownTag(s = {}) {
  const parts = [];
  if (Number(s.appendFloorTokens || 0) > 0) {
    parts.push(`append_floor: ${(s.appendFloorTokens / 1000).toFixed(1)}k`);
  }
  const patterns =
    s.evictionByPattern && typeof s.evictionByPattern === 'object' ? Object.entries(s.evictionByPattern) : [];
  if (patterns.length > 0) {
    parts.push(patterns.map(([k, v]) => `${k}: ${v}`).join(', '));
  }
  return parts.length > 0 ? ` [${parts.join('; ')}]` : '';
}

function formatPrSourceDetail(report) {
  const sourceLabel = resolvePrReportSource(report.source);
  if (report.hydratedFrom === 'pr-summary') {
    const p = report.summarySourcePath || DEFAULT_PR_SUMMARY_REL_PATH;
    return `\`${sourceLabel}\` (\`${p}\`, \`sha256:${String(report.summaryDigest || '').slice(0, 12)}\`)`;
  }
  return sourceLabel === 'self-reported'
    ? `\`${sourceLabel}\` (developer-generated; informational only)`
    : `\`${sourceLabel}\``;
}

function formatPrCostRow(s, priceTag) {
  if (typeof s.reconciledCostUsd === 'number') {
    const v = s.attributionVariancePct || 0;
    return `| **Provider-Reported Cost** | \`$${s.reconciledCostUsd.toFixed(4)}\` (est. was \`$${Number(s.estimatedCostUsd || 0).toFixed(4)}\`, \`${v >= 0 ? '+' : ''}${v}%\` variance) |`;
  }
  return `| **Estimated PR AI Cost** | \`$${Number(s.estimatedCostUsd || 0).toFixed(4)}\` (${priceTag}; \`$${Number(s.usdPer100Loc || 0).toFixed(4)} / 100 LOC\`) |`;
}

function appendPrDetailTables(lines, report) {
  if (Array.isArray(report.notices) && report.notices.length > 0) {
    lines.push('', '#### Notices', '');
    for (const n of report.notices) lines.push(`- **${n.code}**: ${n.message}`);
  }
  const cleanFiles = (Array.isArray(report.topCostFiles) ? report.topCostFiles : [])
    .map((f) => ({ ...f, filePath: sanitizeRelativeRepoPath(f.filePath) }))
    .filter((f) => f.filePath && !isExcludedLocalToolPath(f.filePath));
  if (cleanFiles.length > 0) {
    lines.push(
      '',
      '#### Top Cost-Driver Files',
      '',
      '| File | LOC Changed | Attributed Tokens | Est. Cost |',
      '| :--- | :---: | :---: | :---: |'
    );
    for (const f of cleanFiles) {
      lines.push(
        `| \`${f.filePath}\` | \`+${f.additions}/-${f.deletions}\` | \`${(f.attributedTokens / 1000).toFixed(1)}k\` | \`$${Number(f.estimatedCostUsd || 0).toFixed(4)}\` |`
      );
    }
  }
  if (Array.isArray(report.commits) && report.commits.length > 0) {
    lines.push(
      '',
      '#### Commit Attribution Breakdown',
      '',
      '| Commit | Subject | Tokens | Cache Hit | Est. Cost |',
      '| :--- | :--- | :---: | :---: | :---: |'
    );
    for (const c of report.commits) {
      lines.push(
        `| \`${c.shortSha}\` | ${String(c.subject || '').replace(/\|/g, '\\|')} | \`${(c.attributedTokens / 1000).toFixed(1)}k\` | \`${c.cacheHitPct}%\` | \`$${Number(c.estimatedCostUsd || 0).toFixed(4)}\` |`
      );
    }
  }
}

function formatWasteBreakdownRow(s) {
  if (typeof s.grossWasteTokens !== 'number' && typeof s.actionableWasteTokens !== 'number') return null;
  const fallbackTok = s.estimatedWasteTokens ?? 0;
  const fallbackPct = s.wasteRatioPct ?? 0;
  const grossTok = ((s.grossWasteTokens ?? fallbackTok) / 1000).toFixed(1);
  const grossPct = s.grossWasteRatioPct ?? fallbackPct;
  const exclTok = ((s.excludedUpstreamTokens ?? 0) / 1000).toFixed(1);
  const actTok = ((s.actionableWasteTokens ?? fallbackTok) / 1000).toFixed(1);
  const actPct = s.actionableWasteRatioPct ?? fallbackPct;
  return `| **Waste Breakdown (Gross / Upstream / Actionable)** | Gross \`${grossPct}%\` (\`${grossTok}k\`) · Attributed to Upstream \`${exclTok}k\`${formatUpstreamBreakdownTag(s)} · Actionable \`${actPct}%\` (\`${actTok}k\`) |`;
}

/**
 * Formats PR cost attribution as clean PR comment Markdown with zero local paths.
 */
export function formatPrAttributionMarkdown(report = {}) {
  const s = report.summary || {};
  const priceMeta = report.pricingMeta || getCatalogMetadata();
  const priceTag = `estimate, prices as of ${priceMeta.catalogDate}${priceMeta.stale ? `, STALE ${priceMeta.ageDays}d old` : ''}`;
  const quotaDisclosure =
    s.quotaWeightsDisclosure || 'est.; weights: Carbon/Argon 3.0x, sdk-cli 1.8x heuristic, baseline 1.0x';
  const wasteBreakdownRow = formatWasteBreakdownRow(s);
  const lines = [
    `### Burnoff PR Spend Report (\`${report.base || 'main'}..${report.head || 'HEAD'}\`)`,
    '',
    '| Metric | Value |',
    '| :--- | :--- |',
    `| **Source** | ${formatPrSourceDetail(report)} |`,
    `| **Commits / Files Changed** | \`${s.totalCommits ?? 0}\` commits · \`${s.totalFilesChanged ?? 0}\` files (\`+${s.totalAdditions ?? 0} / -${s.totalDeletions ?? 0}\`) |`,
    `| **Total Attributed Tokens** | \`${((s.totalTokens || 0) / 1000).toFixed(1)}k\` |`,
    `| **Cache Hit Rate** | \`${s.cacheHitPct ?? 0}%\` |`,
    formatPrCostRow(s, priceTag),
    `| **Estimated Quota Burn** | \`${Number(s.estimatedQuotaUnits || 0).toFixed(2)} Q-units\` (${quotaDisclosure}) |`,
    `| **Preventable Waste Ratio** | \`${s.wasteRatioPct ?? 0}%\` (\`${((s.estimatedWasteTokens || 0) / 1000).toFixed(1)}k\` tok, basis: \`${s.wasteRatioBasis || 'actionable'}\`) |`,
    ...(wasteBreakdownRow ? [wasteBreakdownRow] : []),
    `| **Estimated Saved USD** | \`$${Number(s.estimatedSavedUsd || 0).toFixed(4)}\` (${priceTag}) |`,
    `| **Safety Backstop Violations** | \`${s.ring0Violations ?? 0}\` |`
  ];
  appendPrDetailTables(lines, report);
  return lines.join('\n') + '\n';
}

export default {
  PR_ATTRIBUTION_FORMAT,
  PR_SUMMARY_FORMAT,
  DEFAULT_PR_SUMMARY_REL_PATH,
  sanitizeRelativeRepoPath,
  collectGitBranchCommits,
  buildPrCostAttribution,
  formatPrAttributionMarkdown,
  buildPrSummary,
  writePrSummary,
  readPrSummary
};
