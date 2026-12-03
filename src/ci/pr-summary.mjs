/**
 * @file src/ci/pr-summary.mjs
 * Zero-Secret PR Usage Summary Exporter & Ephemeral CI Runner Reader (`burnoff-pr-summary/v1`).
 *
 * Exports sanitized, SHA-256 checksummed branch/PR token & cost summaries locally so
 * ephemeral CI runners without `~/.claude/projects/` transcripts can hydrate and gate self-reported usage
 * without leaking prompts, credentials, author PII, or local OS paths.
 * Zero runtime dependencies, zero network calls.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecretsPure } from '../guards/credential-scrubber.mjs';
import { atomicWriteFileSync } from '../storage/atomic-io.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';

export const PR_SUMMARY_FORMAT_V1 = 'burnoff-pr-summary/v1';
export const PR_SUMMARY_FORMAT_V2 = 'burnoff-pr-summary/v2';
export const PR_SUMMARY_FORMAT_V3 = 'burnoff-pr-summary/v3';
export const PR_SUMMARY_FORMAT = PR_SUMMARY_FORMAT_V3;
export const SUPPORTED_PR_SUMMARY_FORMATS = new Set([PR_SUMMARY_FORMAT_V1, PR_SUMMARY_FORMAT_V2, PR_SUMMARY_FORMAT_V3]);
export const PR_REPORT_SOURCES = Object.freeze(['self-reported', 'provider-reported', 'ci-generated']);
export const PR_ATTRIBUTION_FORMAT = 'burnoff-pr-attribution/v1';
export const DEFAULT_PR_SUMMARY_REL_PATH = '.burnoff-ci/pr-summary.json';

export function resolvePrReportSource(rawSource) {
  const s = typeof rawSource === 'string' ? rawSource.trim().toLowerCase() : '';
  return PR_REPORT_SOURCES.includes(s) ? s : 'self-reported';
}

const SUMMARY_ALLOWED_KEYS = Object.freeze([
  'sessionCount',
  'matchedSessionCount',
  'totalCommits',
  'totalFilesChanged',
  'totalAdditions',
  'totalDeletions',
  'totalLoc',
  'totalInputTokens',
  'totalCacheWriteTokens',
  'totalCacheReadTokens',
  'totalOutputTokens',
  'totalTokens',
  'cacheHitPct',
  'estimatedCostUsd',
  'reconciledCostUsd',
  'providerPerUserDailyUsd',
  'providerTeamWeeklyUsd',
  'providerSource',
  'attributionVariancePct',
  'estimatedSavedUsd',
  'estimatedQuotaUnits',
  'quotaUnitLabel',
  'quotaWeightsDisclosure',
  'quotaBreakdown',
  'wasteRatioBasis',
  'grossWasteTokens',
  'grossWasteRatioPct',
  'excludedUpstreamTokens',
  'excludedUpstreamSharePct',
  'appendFloorTokens',
  'upstreamEvictionTokens',
  'evictionByPattern',
  'actionableWasteTokens',
  'actionableWasteRatioPct',
  'estimatedWasteTokens',
  'wasteRatioPct',
  'ring0Violations',
  'usdPer100Loc',
  'unpricedModels',
  'unpricedTokens',
  'excludedSessions',
  'excludedTokens',
  'excludedCostUsd'
]);

function isExcludedLocalToolPath(relPath = '') {
  const norm = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .toLowerCase();
  return norm === '.claude/settings.local.json' || norm.endsWith('/.claude/settings.local.json');
}

function sanitizeRepoPath(rawPath = '', cwd = '') {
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

function escapeRegExp(str = '') {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scrubTextField(rawText = '', maxLen = 200) {
  let out = String(rawText ?? '');

  const homeRaw = String(os.homedir() || '').replace(/[\\/]+$/, '');
  if (homeRaw) {
    const homeSlash = homeRaw.replace(/\\/g, '/');
    const homeBack = homeRaw.replace(/\//g, '\\');
    for (const prefix of new Set([homeRaw, homeSlash, homeBack])) {
      if (!prefix) continue;
      const prefixRe = new RegExp(`${escapeRegExp(prefix)}[\\\\/]?`, 'gi');
      out = out.replace(prefixRe, '');
    }
  }

  out = out
    .replace(/file:\/\/\/[A-Za-z]:[\\/][^ \r\n\t'"]+/gi, (m) => sanitizeRepoPath(m))
    .replace(/\b[A-Za-z]:[\\/]Users[\\/][^\\/\s'"]+[\\/]/gi, '')
    .replace(/(^|[\s'"])(?:\/Users\/[^/\s'"]+\/|\/home\/[^/\s'"]+\/)/g, '$1');

  const secretRes = redactSecretsPure(out);
  const collapsed = secretRes.sanitized.replace(/[\r\n]+/g, ' ').trim();
  const capped = maxLen > 0 && collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 3)}...` : collapsed;

  return {
    text: capped,
    redactedCount: secretRes.redactedCount
  };
}

function canonicalizeValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      const v = value[key];
      if (v !== undefined) {
        sorted[key] = canonicalizeValue(v);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Resolves the git commit SHA for `head` (defaults to `HEAD`), returning `null` if unavailable.
 */
export function resolveGitHeadSha(cwd, head = 'HEAD') {
  try {
    const out = execFileSync('git', ['rev-parse', '--verify', '--quiet', `${head}^{commit}`], {
      cwd: path.resolve(cwd || process.cwd()),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const trimmed = String(out || '').trim();
    return trimmed || null;
  } catch (err) {
    noteSuppressed('ci:pr_summary_git_head_sha', err);
    return null;
  }
}

/**
 * Resolves `pull_request.head.sha` when running inside GitHub Actions `pull_request` workflows.
 */
function resolveExpectedHeadShaFromGithubEvent() {
  if (process.env.GITHUB_ACTIONS !== 'true') return null;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath || !fs.existsSync(eventPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
    const sha = parsed?.pull_request?.head?.sha;
    return typeof sha === 'string' && sha.trim() ? sha.trim() : null;
  } catch (err) {
    noteSuppressed('ci:pr_summary_github_event_read', err);
    return null;
  }
}

/**
 * Checks whether `expectedHeadSha` is a direct single commit on top of `docHeadSha`
 * that modified only the committed PR summary file itself.
 */
function isSingleSummaryOnlyCommit(cwd, docHeadSha, expectedHeadSha, absSummaryPath) {
  if (!cwd || !docHeadSha || !expectedHeadSha || !absSummaryPath) return false;
  try {
    const parentSha = String(
      execFileSync('git', ['rev-parse', '--verify', '--quiet', `${expectedHeadSha}^1`], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      }) || ''
    ).trim();
    if (!parentSha || parentSha !== docHeadSha) return false;

    const changedRaw = String(
      execFileSync('git', ['diff', '--name-only', docHeadSha, expectedHeadSha], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      }) || ''
    ).trim();
    if (!changedRaw) return false;

    const relSummary = sanitizeRepoPath(absSummaryPath, cwd).replace(/^\.\//, '');
    if (!relSummary) return false;
    const changedFiles = changedRaw
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/\\/g, '/').replace(/^\.\//, ''))
      .filter(Boolean);
    return changedFiles.length > 0 && changedFiles.every((f) => f === relSummary);
  } catch (err) {
    noteSuppressed('ci:pr_summary_single_commit_check', err);
    return false;
  }
}

/**
 * Computes deterministic SHA-256 checksum digest over an exported PR summary payload
 * for corruption detection on self-reported usage summaries.
 */
export function computePrSummaryDigest(doc = {}) {
  const payload = canonicalizeValue({
    format: doc.format,
    ...(doc.format === PR_SUMMARY_FORMAT_V3 && doc.source ? { source: doc.source } : {}),
    headSha: doc.headSha ?? null,
    base: doc.base ?? 'main',
    head: doc.head ?? 'HEAD',
    summary: doc.summary ?? {},
    notices: Array.isArray(doc.notices) ? doc.notices : [],
    commits: Array.isArray(doc.commits) ? doc.commits : [],
    topCostFiles: Array.isArray(doc.topCostFiles) ? doc.topCostFiles : []
  });
  return crypto.createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

function pickObjectSummaryField(key, val) {
  if (key === 'quotaBreakdown' && val && typeof val === 'object') {
    return {
      unit: typeof val.unit === 'string' ? val.unit : 'Q-units',
      estimated: Boolean(val.estimated),
      totalQuotaUnits: Number(val.totalQuotaUnits || 0),
      effectiveMultiplier: Number(val.effectiveMultiplier || 1),
      elevatedModels: Array.isArray(val.elevatedModels) ? val.elevatedModels.map(String).sort() : [],
      sdkCliCalls: Number(val.sdkCliCalls || 0),
      acpCustomAgentCalls: Number(val.acpCustomAgentCalls || 0)
    };
  }
  if (key === 'evictionByPattern' && val && typeof val === 'object') {
    const cleanPatterns = {};
    for (const [pk, pv] of Object.entries(val)) {
      if (Number.isFinite(Number(pv))) cleanPatterns[String(pk)] = Number(pv);
    }
    return cleanPatterns;
  }
  if (key === 'unpricedModels' && Array.isArray(val)) {
    return val
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        model: scrubTextField(item.model || 'unknown', 120).text,
        tokens: Number(item.tokens || 0),
        calls: Number(item.calls || 0),
        ...(item.assumedModel ? { assumedModel: scrubTextField(item.assumedModel, 120).text } : {})
      }));
  }
  if (key === 'excludedSessions' && Array.isArray(val)) {
    return val
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        reason: scrubTextField(item.reason || 'out-of-window', 40).text,
        tokens: Number(item.tokens || 0),
        costUsd: Number(item.costUsd || 0),
        calls: Number(item.calls || 0)
      }));
  }
  return undefined;
}

function pickSummaryFields(rawSummary = {}) {
  const out = {};
  for (const key of SUMMARY_ALLOWED_KEYS) {
    if (rawSummary[key] === undefined) continue;
    const val = rawSummary[key];
    if (val === null || typeof val === 'number' || typeof val === 'boolean') {
      out[key] = val;
    } else if (typeof val === 'string') {
      out[key] = scrubTextField(val, 240).text;
    } else {
      const picked = pickObjectSummaryField(key, val);
      if (picked !== undefined) out[key] = picked;
    }
  }
  return out;
}

function sanitizeCommitRow(row = {}) {
  const scrubbedSubject = scrubTextField(row.subject || '', 160);
  const sha = String(row.sha || '');
  return {
    row: {
      sha,
      shortSha: String(row.shortSha || sha.slice(0, 7)),
      timestampIso: String(row.timestampIso || ''),
      subject: scrubbedSubject.text,
      filesChanged: Number(row.filesChanged || 0),
      additions: Number(row.additions || 0),
      deletions: Number(row.deletions || 0),
      inputTokens: Number(row.inputTokens || 0),
      cacheWriteTokens: Number(row.cacheWriteTokens || 0),
      cacheReadTokens: Number(row.cacheReadTokens || 0),
      outputTokens: Number(row.outputTokens || 0),
      attributedTokens: Number(row.attributedTokens || 0),
      cacheHitPct: Number(row.cacheHitPct || 0),
      estimatedCostUsd: Number(row.estimatedCostUsd || 0),
      wasteTokens: Number(row.wasteTokens || 0),
      ring0Violations: Number(row.ring0Violations || 0)
    },
    redactedCount: scrubbedSubject.redactedCount
  };
}

function sanitizeTopCostFiles(files = [], cwd = '') {
  return (Array.isArray(files) ? files : [])
    .map((f) => {
      const cleanPath = sanitizeRepoPath(f?.filePath || '', cwd);
      return {
        filePath: cleanPath,
        additions: Number(f?.additions || 0),
        deletions: Number(f?.deletions || 0),
        attributedTokens: Number(f?.attributedTokens || 0),
        estimatedCostUsd: Number(f?.estimatedCostUsd || 0)
      };
    })
    .filter((f) => f.filePath && !isExcludedLocalToolPath(f.filePath));
}

function sanitizeNotices(notices = []) {
  const cleaned = [];
  let redactedCount = 0;
  for (const n of Array.isArray(notices) ? notices : []) {
    if (!n || !n.code) continue;
    const msgRes = scrubTextField(n.message || '', 300);
    redactedCount += msgRes.redactedCount;
    cleaned.push({
      code: String(n.code),
      message: msgRes.text
    });
  }
  return { notices: cleaned, redactedCount };
}

/**
 * Builds a zero-secret, integrity-hashed `burnoff-pr-summary/v1` document from a `pr-cost` report.
 */
export function buildPrSummary(report, options = {}) {
  if (!report || report.ok === false || !report.summary || typeof report.summary !== 'object') {
    throw new Error('Cannot build PR summary: attribution report is missing or invalid.');
  }

  const cwd = path.resolve(options.cwd || process.cwd());
  const base = String(report.base || options.base || 'main');
  const head = String(report.head || options.head || 'HEAD');

  let redactedCount = 0;
  const commits = [];
  for (const rawCommit of Array.isArray(report.commits) ? report.commits : []) {
    const res = sanitizeCommitRow(rawCommit);
    redactedCount += res.redactedCount;
    commits.push(res.row);
  }

  const topCostFiles = sanitizeTopCostFiles(report.topCostFiles, cwd);
  const noticeRes = sanitizeNotices(report.notices);
  redactedCount += noticeRes.redactedCount;

  const summary = pickSummaryFields(report.summary);
  const headSha =
    options.headSha !== undefined
      ? options.headSha
      : report.headSha !== undefined
        ? report.headSha
        : (resolveGitHeadSha(cwd, head) ?? (commits.length ? commits[commits.length - 1].sha || null : null));

  const source = resolvePrReportSource(options.source ?? report.source);
  const doc = {
    format: PR_SUMMARY_FORMAT,
    source,
    generatedAt: report.generatedAt || new Date().toISOString(),
    headSha,
    base,
    head,
    fallbackUsed: Boolean(report.fallbackUsed),
    privacy: {
      zeroSecrets: true,
      promptsIncluded: false,
      localPathsStripped: true,
      redactedCount
    },
    summary,
    notices: noticeRes.notices,
    commits,
    topCostFiles
  };

  doc.checksum = {
    algorithm: 'sha256',
    digest: computePrSummaryDigest(doc)
  };

  return doc;
}

/**
 * Exports and atomically writes a zero-secret PR summary file (defaults to `.burnoff-ci/pr-summary.json`).
 */
export function writePrSummary(report, options = {}) {
  try {
    const cwd = path.resolve(options.cwd || process.cwd());
    const doc = buildPrSummary(report, { ...options, cwd });
    const targetPath = options.outPath
      ? path.resolve(cwd, options.outPath)
      : path.join(cwd, DEFAULT_PR_SUMMARY_REL_PATH);

    atomicWriteFileSync(targetPath, JSON.stringify(doc, null, 2) + '\n', { encoding: 'utf8' });

    return {
      ok: true,
      format: PR_SUMMARY_FORMAT,
      source: doc.source,
      path: targetPath,
      relativePath: sanitizeRepoPath(targetPath, cwd) || DEFAULT_PR_SUMMARY_REL_PATH,
      headSha: doc.headSha,
      digest: doc.checksum.digest,
      redactedCount: doc.privacy.redactedCount,
      summary: doc
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.message || String(err)
    };
  }
}

const UNTRUSTED_SUMMARY_PROVIDER_FIELDS = Object.freeze([
  'reconciledCostUsd',
  'providerPerUserDailyUsd',
  'providerTeamWeeklyUsd',
  'providerSource',
  'attributionVariancePct'
]);

function sanitizeHydratedSummaryProvenance(doc, summary, notices, options = {}) {
  const claimedSource = resolvePrReportSource(doc?.source);
  if (options.trustSummarySource === true) return claimedSource;

  let downgraded = claimedSource !== 'self-reported';
  for (const field of UNTRUSTED_SUMMARY_PROVIDER_FIELDS) {
    if (summary[field] !== undefined && summary[field] !== null) {
      downgraded = true;
      summary[field] = null;
    }
  }
  if (downgraded) {
    notices.push({
      code: 'PR_SUMMARY_SOURCE_DOWNGRADED',
      message:
        'Downgraded unverified PR summary provenance to self-reported; provider billing must be supplied externally via --provider-usage.'
    });
  }
  return 'self-reported';
}

/**
 * Reads, checksum-verifies, and hydrates a `.burnoff-ci/pr-summary.json` into a `pr-cost` report
 * for self-reported PR usage accounting.
 */
export function readPrSummary(summaryPath, options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const absPath = path.resolve(cwd, summaryPath || DEFAULT_PR_SUMMARY_REL_PATH);

  if (!fs.existsSync(absPath)) {
    return {
      ok: false,
      code: 'SUMMARY_NOT_FOUND',
      error: `PR summary file not found: ${absPath}`
    };
  }

  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(absPath, 'utf8'));
  } catch (err) {
    return {
      ok: false,
      code: 'SUMMARY_INVALID_JSON',
      error: `Invalid PR summary JSON (${absPath}): ${err?.message || String(err)}`
    };
  }

  if (
    !doc ||
    typeof doc !== 'object' ||
    !SUPPORTED_PR_SUMMARY_FORMATS.has(doc.format) ||
    !doc.summary ||
    typeof doc.summary !== 'object'
  ) {
    return {
      ok: false,
      code: 'SUMMARY_INVALID_FORMAT',
      error: `Invalid PR summary format in ${absPath} (expected format "${PR_SUMMARY_FORMAT}" or "${PR_SUMMARY_FORMAT_V1}").`
    };
  }

  if (options.verifyIntegrity !== false) {
    const expectedDigest = computePrSummaryDigest(doc);
    const checksumObj = doc.checksum || doc.integrity;
    if (
      !checksumObj ||
      checksumObj.algorithm !== 'sha256' ||
      typeof checksumObj.digest !== 'string' ||
      checksumObj.digest !== expectedDigest
    ) {
      return {
        ok: false,
        code: 'SUMMARY_INTEGRITY_MISMATCH',
        error:
          'PR summary checksum mismatch (file may be corrupted or modified). Re-run `burnoff pr-cost --write-summary`.'
      };
    }
  }

  const expectedHeadSha =
    options.expectedHeadSha !== undefined && options.expectedHeadSha !== null && String(options.expectedHeadSha).trim()
      ? String(options.expectedHeadSha).trim()
      : resolveExpectedHeadShaFromGithubEvent() || resolveGitHeadSha(cwd, options.head || doc.head || 'HEAD');

  const notices = sanitizeNotices(doc.notices).notices;
  let stale = false;
  if (expectedHeadSha && doc.headSha && expectedHeadSha !== doc.headSha) {
    if (!isSingleSummaryOnlyCommit(cwd, doc.headSha, expectedHeadSha, absPath)) {
      stale = true;
      notices.push({
        code: 'STALE_PR_SUMMARY',
        message: `PR summary was exported at ${String(doc.headSha).slice(0, 7)}, current HEAD is ${String(expectedHeadSha).slice(0, 7)}; re-run 'burnoff pr-cost --write-summary' to refresh.`
      });
    }
  }

  const summary = pickSummaryFields(doc.summary);
  if (options.wasteRatioBasis !== undefined && options.wasteRatioBasis !== null) {
    const basis = String(options.wasteRatioBasis).trim().toLowerCase() === 'gross' ? 'gross' : 'actionable';
    summary.wasteRatioBasis = basis;
    if (basis === 'gross') {
      if (summary.grossWasteTokens !== undefined) summary.estimatedWasteTokens = summary.grossWasteTokens;
      if (summary.grossWasteRatioPct !== undefined) summary.wasteRatioPct = summary.grossWasteRatioPct;
    } else {
      if (summary.actionableWasteTokens !== undefined) summary.estimatedWasteTokens = summary.actionableWasteTokens;
      if (summary.actionableWasteRatioPct !== undefined) summary.wasteRatioPct = summary.actionableWasteRatioPct;
    }
  }

  const source = sanitizeHydratedSummaryProvenance(doc, summary, notices, options);
  const commits = (Array.isArray(doc.commits) ? doc.commits : []).map((c) => sanitizeCommitRow(c).row);
  const topCostFiles = sanitizeTopCostFiles(doc.topCostFiles, cwd);
  const relativePath = sanitizeRepoPath(absPath, cwd) || DEFAULT_PR_SUMMARY_REL_PATH;
  const checksumObj = doc.checksum || doc.integrity;

  return {
    ok: true,
    stale,
    summaryPath: absPath,
    relativePath,
    report: {
      ok: true,
      format: PR_ATTRIBUTION_FORMAT,
      source,
      hydratedFrom: 'pr-summary',
      summaryFormat: doc.format,
      summarySourcePath: relativePath,
      summaryDigest: checksumObj?.digest || null,
      headSha: doc.headSha ?? null,
      staleSummary: stale,
      generatedAt: doc.generatedAt || null,
      base: doc.base || 'main',
      head: doc.head || 'HEAD',
      fallbackUsed: Boolean(doc.fallbackUsed),
      summary,
      notices,
      commits,
      topCostFiles
    }
  };
}

export default {
  PR_SUMMARY_FORMAT,
  PR_SUMMARY_FORMAT_V1,
  PR_SUMMARY_FORMAT_V2,
  PR_SUMMARY_FORMAT_V3,
  SUPPORTED_PR_SUMMARY_FORMATS,
  PR_REPORT_SOURCES,
  resolvePrReportSource,
  DEFAULT_PR_SUMMARY_REL_PATH,
  resolveGitHeadSha,
  computePrSummaryDigest,
  buildPrSummary,
  writePrSummary,
  readPrSummary
};
