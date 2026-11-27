/**
 * @file src/ci/pr-cost.mjs
 * Git Branch & PR Token/USD Cost Attribution (`burnoff-pr-attribution/v1`).
 *
 * Correlates `git log <base>..HEAD --numstat` commits with Claude Code session steps
 * and Burnoff ledger entries without leaking OS home directories or `.claude/settings.local.json`.
 * Zero runtime dependencies, zero license gates, zero network calls.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getHomeDir } from '../config/paths.mjs';
import { DEFAULT_UNMAPPED_CACHED_WEIGHT, resolveModelRateCard, valuateCall } from '../config/pricing.mjs';
import { attributeUncachedTokens } from '../config/uncached-attribution.mjs';
import { readLedgerEntries } from '../storage/ledger.mjs';
import {
  discoverClaudeCodeSessions,
  parseTranscriptIncremental
} from '../storage/jsonl-parser.mjs';
import {
  discoverAntigravityTranscripts,
  parseAntigravityTranscript
} from '../storage/antigravity-parser.mjs';

export const PR_ATTRIBUTION_FORMAT = 'burnoff-pr-attribution/v1';

const RING0_DETECTORS = new Set(['DET-01', 'DET-02', 'DET-03', 'DET-04', 'DET-05']);

function isExcludedLocalToolPath(relPath = '') {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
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
  const homeNorm = String(os.homedir() || '').replace(/\\/g, '/').replace(/\/+$/, '');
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

function readProviderUsageExportUsd(providerUsagePath) {
  if (!providerUsagePath || typeof providerUsagePath !== 'string') return null;
  const abs = path.resolve(providerUsagePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Provider usage export not found: ${abs}`);
  }
  const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
  const numField = (obj) => {
    if (!obj || typeof obj !== 'object') return null;
    for (const k of ['totalCostUsd', 'total_cost_usd', 'costUsd', 'cost_usd', 'amountUsd', 'amount_usd']) {
      if (obj[k] !== undefined && obj[k] !== null && Number.isFinite(Number(obj[k]))) {
        return Number(obj[k]);
      }
    }
    return null;
  };
  const direct = numField(parsed);
  if (direct !== null) return direct;

  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.records)
      ? parsed.records
      : Array.isArray(parsed?.usage)
        ? parsed.usage
        : Array.isArray(parsed?.data)
          ? parsed.data
          : null;
  if (!list) return null;

  let total = 0;
  let found = false;
  for (const item of list) {
    const v = numField(item);
    if (v !== null) {
      total += v;
      found = true;
    } else if (Array.isArray(item?.results)) {
      for (const r of item.results) {
        const rv = numField(r);
        if (rv !== null) {
          total += rv;
          found = true;
        }
      }
    }
  }
  return found ? Number(total.toFixed(4)) : null;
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
export function collectGitBranchCommits(
  cwd,
  { base = 'main', head = 'HEAD', maxCommits = 100, fallbackToRecent = true } = {}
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
    const raw = runGit([`${base}..${head}`]);
    return {
      ok: true,
      base,
      head,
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

function extractStepFields(step = {}, cwd = '') {
  const usage = step.tokenUsage || {};
  const inTok = Number(
    step.uncachedTokens ??
      step.uncachedInputTokens ??
      step.freshInputTokens ??
      step.inputTokens ??
      step.input_tokens ??
      usage.freshInputTokens ??
      usage.inputTokens ??
      0
  );
  const cacheWrite5mTok = Number(
    step.cacheWrite5mTokens ??
      step.write5mTokens ??
      step.cache_write_5m_tokens ??
      step.cacheCreationEphemeral5mInputTokens ??
      usage.cacheWrite5mTokens ??
      usage.cacheCreationEphemeral5mInputTokens ??
      0
  );
  const cacheWrite1hTok = Number(
    step.cacheWrite1hTokens ??
      step.write1hTokens ??
      step.cache_write_1h_tokens ??
      step.cacheCreationEphemeral1hInputTokens ??
      usage.cacheWrite1hTokens ??
      usage.cacheCreationEphemeral1hInputTokens ??
      0
  );
  const cacheCreationTok = Number(
    step.cacheCreationTokens ?? step.cache_creation_input_tokens ?? usage.cacheCreationTokens ?? 0
  );
  const cacheWriteTok = Math.max(cacheCreationTok, cacheWrite5mTok + cacheWrite1hTok);
  const cacheReadTok = Number(
    step.cacheReadTokens ?? step.cache_read_input_tokens ?? usage.cacheReadTokens ?? 0
  );
  const rawOutTok = Number(step.outputTokens ?? step.output_tokens ?? usage.outputTokens ?? 0);
  const thinkTok = Number(step.thinkingTokens ?? step.thinking_tokens ?? usage.thinkingTokens ?? 0);
  const stepModel = step.model || step.modelId || usage.model || null;
  const rateCard = stepModel ? resolveModelRateCard({ model: stepModel, label: step.label || '' }) : null;
  const includesThinking =
    step.outputIncludesThinking !== undefined
      ? Boolean(step.outputIncludesThinking)
      : (rateCard ? rateCard.outputIncludesThinking !== false : true);
  const outTok = includesThinking ? rawOutTok : rawOutTok + thinkTok;
  const hasExplicitWaste =
    step.wasteTokens !== undefined || step.wastedTokens !== undefined;
  const wasteTok = Number(step.wasteTokens ?? step.wastedTokens ?? 0);
  const rawTs = step.timestampMs ?? step.createdAt ?? step.created_at ?? step.timestamp ?? null;
  const tsMs = typeof rawTs === 'number' ? rawTs : rawTs ? Date.parse(String(rawTs)) : NaN;

  const filesTouched = new Set();
  const explicitFile = step.filePath || step.path || step.targetFile;
  if (explicitFile) {
    const clean = sanitizeRelativeRepoPath(explicitFile, cwd);
    if (clean) filesTouched.add(clean);
  }
  const calls = Array.isArray(step.toolCalls)
    ? step.toolCalls
    : Array.isArray(step.tool_calls)
      ? step.tool_calls
      : [];
  for (const c of calls) {
    const args = c?.args || c?.parameters || c?.Arguments || c?.input || {};
    const fp = args.file_path || args.Path || args.path || args.TargetFile || args.AbsolutePath;
    if (fp) {
      const clean = sanitizeRelativeRepoPath(fp, cwd);
      if (clean) filesTouched.add(clean);
    }
  }

  const detector = String(step.detector || step.detectorId || '').toUpperCase();
  const isRing0 =
    Boolean(step.ring0Violation) ||
    Boolean(step.blocked && RING0_DETECTORS.has(detector)) ||
    (step.decision === 'deny' && RING0_DETECTORS.has(detector));

  return {
    model: step.model || step.modelId || usage.model || null,
    label: step.label || null,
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
    wasteTok,
    hasExplicitWaste,
    totalTok: inTok + cacheWriteTok + cacheReadTok + outTok,
    tsMs: Number.isFinite(tsMs) ? tsMs : null,
    hadCompactionBefore: Boolean(step.hadCompactionBefore),
    isCompactSummary: Boolean(step.isCompactSummary),
    isCompactionBoundary: Boolean(step.isCompactionBoundary),
    isSidechain: Boolean(step.isSidechain),
    entrypoint: step.entrypoint || null,
    shapeHash: step.shapeHash || null,
    cacheTtlTier: step.cacheTtlTier || (cacheWrite1hTok > 0 ? '1h' : '5m'),
    filesTouched: Array.from(filesTouched),
    isRing0
  };
}

function computeStepCostUsd(inTok, cacheReadTok, outTok, pricePerMillionUsd = 3.0, cacheWriteTok = 0) {
  return (
    (inTok * 1.0 + cacheWriteTok * 1.25 + cacheReadTok * DEFAULT_UNMAPPED_CACHED_WEIGHT + outTok * 5.0) /
    1_000_000
  ) * pricePerMillionUsd;
}

function computeStepUsdWithModel(st, pricePerMillionUsd, hasExplicitPriceOverride) {
  if (!hasExplicitPriceOverride && st?.model) {
    const val = valuateCall({
      model: st.model,
      label: st.label,
      timestampMs: st.tsMs,
      uncachedTokens: st.inTok,
      cachedTokens: st.cacheReadTok,
      cacheWrite5mTokens: st.cacheWrite5mTok,
      cacheWrite1hTokens: st.cacheWrite1hTok,
      cacheCreationTokens: st.cacheCreationTok,
      outputTokens: st.outTok
    });
    if (val.totalEstimatedUsd !== null) return val.totalEstimatedUsd;
  }
  return computeStepCostUsd(st.inTok, st.cacheReadTok, st.outTok, pricePerMillionUsd, st.cacheWriteTok);
}

/**
 * Builds Git branch / PR token and USD attribution report.
 */
export function buildPrCostAttribution(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const explicitHomeDir = typeof options.homeDir === 'string' && options.homeDir.trim()
    ? options.homeDir.trim()
    : null;
  const homeDir = explicitHomeDir || getHomeDir();
  const base = String(options.base || 'main');
  const head = String(options.head || 'HEAD');
  const hasExplicitPriceOverride = options.pricePerMillionUsd !== undefined && options.pricePerMillionUsd !== null;
  const pricePerMillionUsd = Number(options.pricePerMillionUsd || 3.0);

  let commits = Array.isArray(options.commits) ? options.commits : null;
  let fallbackUsed = false;
  if (!commits) {
    const gitRes = collectGitBranchCommits(cwd, {
      base,
      head,
      fallbackToRecent: options.fallbackToRecent !== false
    });
    if (!gitRes.ok) {
      return { ok: false, error: gitRes.error, base, head };
    }
    commits = gitRes.commits;
    fallbackUsed = gitRes.fallbackUsed;
  }

  const rawSteps = [];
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
    const maxSessions = Math.max(1, Number(options.maxSessions ?? 20));
    const clientOpt = String(options.client || 'auto').trim().toLowerCase();
    const includeClaude = clientOpt !== 'antigravity' && clientOpt !== 'ag';
    const includeAg = clientOpt === 'antigravity' || clientOpt === 'ag' || clientOpt === 'both' || clientOpt === 'auto';

    const claudeDiscovered = includeClaude ? discoverClaudeCodeSessions(homeDir, { cwd }).slice(0, maxSessions) : [];
    const agDiscovered = includeAg ? discoverAntigravityTranscripts({ homeDir, cwd }).slice(0, maxSessions) : [];
    sessionCount = claudeDiscovered.length + agDiscovered.length;

    for (const meta of claudeDiscovered) {
      const parsed = parseTranscriptIncremental(meta.filePath, { homeDir: explicitHomeDir });
      if (Array.isArray(parsed?.steps)) {
        rawSteps.push(
          ...parsed.steps.map((st) => ({
            ...st,
            sessionId: st.sessionId || meta.sessionId || 'default'
          }))
        );
      }
    }

    for (const meta of agDiscovered) {
      const parsed = parseAntigravityTranscript(meta.filePath, { sessionId: meta.sessionId });
      if (Array.isArray(parsed?.steps)) {
        rawSteps.push(
          ...parsed.steps.map((st) => ({
            ...st,
            sessionId: st.sessionId || meta.sessionId || 'default'
          }))
        );
      }
    }
  }
  const normalizedSteps = rawSteps.map((s) => extractStepFields(s, cwd));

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

  const commitBuckets = new Map(sortedCommits.map((_, idx) => [idx, []]));
  const totalBranchLoc = sortedCommits.reduce((s, c) => s + Math.max(1, c.totalLoc || 0), 0);

  let unmatchedIn = 0;
  let unmatchedWrite = 0;
  let unmatchedCache = 0;
  let unmatchedOut = 0;
  let unmatchedUsd = 0;
  let unmatchedWaste = 0;
  let unmatchedRing0 = 0;
  const matchedAttrSteps = [];

  for (const st of normalizedSteps) {
    let assignedIdx = -1;

    if (st.tsMs !== null && validTimestamps.length > 0) {
      const windowStart = minCommitMs - 30 * 60 * 1000;
      const windowEnd = maxCommitMs + 15 * 60 * 1000;
      if (st.tsMs < windowStart || st.tsMs > windowEnd) {
        continue;
      }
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
      assignedIdx = sortedCommits.findIndex((c) =>
        c.files.some((cf) => st.filesTouched.includes(cf.filePath))
      );
    }

    if (assignedIdx >= 0) {
      commitBuckets.get(assignedIdx).push(st);
      if (!st.hasExplicitWaste) matchedAttrSteps.push(st);
    } else if (sortedCommits.length > 0 && st.tsMs === null) {
      unmatchedIn += st.inTok;
      unmatchedWrite += st.cacheWriteTok;
      unmatchedCache += st.cacheReadTok;
      unmatchedOut += st.outTok;
      unmatchedUsd += computeStepUsdWithModel(st, pricePerMillionUsd, hasExplicitPriceOverride);
      unmatchedWaste += st.wasteTok;
      if (st.isRing0) unmatchedRing0 += 1;
      if (!st.hasExplicitWaste) matchedAttrSteps.push(st);
    }
  }

  let inferredPreventableWaste = 0;
  if (matchedAttrSteps.length >= 2) {
    const attrCalls = matchedAttrSteps.map((st, idx) => ({
      conv: st.sessionId || 'default',
      idx: st.stepIndex ?? idx,
      model: st.model || 'claude-sonnet-5-5',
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
      cacheTtlTier: st.cacheTtlTier
    }));
    const wasteAttr = attributeUncachedTokens(attrCalls);
    inferredPreventableWaste =
      Number(wasteAttr?.buckets?.idle_ttl_miss?.tokens || 0) +
      Number(wasteAttr?.buckets?.model_or_effort_switch?.tokens || 0) +
      Number(wasteAttr?.buckets?.unexplained_prefix_reset?.subBuckets?.actionable_prefix_reset?.tokens || 0) +
      Number(wasteAttr?.buckets?.compaction_rebuild?.claude55CompactCacheMiss?.tokens || 0);
  }

  const fileAggMap = new Map();
  let sumIn = 0;
  let sumWrite = 0;
  let sumCache = 0;
  let sumOut = 0;
  let sumCostUsd = 0;
  let sumWaste = 0;
  let sumRing0 = unmatchedRing0 + ledgerRing0Count;

  const commitRows = sortedCommits.map((c, idx) => {
    const bucket = commitBuckets.get(idx) || [];
    const locShare = totalBranchLoc > 0 ? Math.max(1, c.totalLoc || 0) / totalBranchLoc : 0;

    const cIn = bucket.reduce((s, st) => s + st.inTok, 0) + Math.round(unmatchedIn * locShare);
    const cWrite = bucket.reduce((s, st) => s + st.cacheWriteTok, 0) + Math.round(unmatchedWrite * locShare);
    const cCache = bucket.reduce((s, st) => s + st.cacheReadTok, 0) + Math.round(unmatchedCache * locShare);
    const cOut = bucket.reduce((s, st) => s + st.outTok, 0) + Math.round(unmatchedOut * locShare);
    const cWaste = bucket.reduce((s, st) => s + st.wasteTok, 0) + Math.round(unmatchedWaste * locShare);
    const cRing0 = bucket.filter((st) => st.isRing0).length;
    const cTotal = cIn + cWrite + cCache + cOut;
    const cDenom = cIn + cWrite + cCache;
    const cHitPct = cDenom > 0 ? Math.round((cCache / cDenom) * 100) : 0;
    const rawBucketUsd =
      bucket.reduce((s, st) => s + computeStepUsdWithModel(st, pricePerMillionUsd, hasExplicitPriceOverride), 0) +
      unmatchedUsd * locShare;
    const cCostUsd = Number(rawBucketUsd.toFixed(4));

    sumIn += cIn;
    sumWrite += cWrite;
    sumCache += cCache;
    sumOut += cOut;
    sumCostUsd += rawBucketUsd;
    sumWaste += cWaste;
    sumRing0 += cRing0;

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
      cacheHitPct: cHitPct,
      estimatedCostUsd: cCostUsd,
      ring0Violations: cRing0
    };
  });

  if (inferredPreventableWaste > 0 && commitRows.length > 0) {
    const totalInputForShare = commitRows.reduce((s, r) => s + Math.max(1, r.inputTokens + r.cacheWriteTokens), 0);
    let distributed = 0;
    for (let i = 0; i < commitRows.length; i++) {
      const shareTok =
        i === commitRows.length - 1
          ? Math.max(0, inferredPreventableWaste - distributed)
          : Math.round(
              (inferredPreventableWaste * Math.max(1, commitRows[i].inputTokens + commitRows[i].cacheWriteTokens)) /
                totalInputForShare
            );
      commitRows[i].wasteTokens += shareTok;
      distributed += shareTok;
    }
    sumWaste += inferredPreventableWaste;
  } else if (inferredPreventableWaste > 0) {
    sumWaste += inferredPreventableWaste;
  }

  const totalTokens = sumIn + sumWrite + sumCache + sumOut;
  const cacheDenom = sumIn + sumWrite + sumCache;
  const cacheHitPct = cacheDenom > 0 ? Math.round((sumCache / cacheDenom) * 100) : 0;
  const estimatedCostUsd = Number(sumCostUsd.toFixed(4));
  const wasteRatioPct = totalTokens > 0 ? Math.round((sumWaste / totalTokens) * 100) : 0;
  const uniqueFiles = new Set(commitRows.flatMap((_, idx) => sortedCommits[idx].files.map((f) => f.filePath)));
  const totalAdditions = sortedCommits.reduce((s, c) => s + c.totalAdditions, 0);
  const totalDeletions = sortedCommits.reduce((s, c) => s + c.totalDeletions, 0);
  const totalLoc = totalAdditions + totalDeletions;
  const usdPer100Loc = totalLoc > 0 ? Number(((estimatedCostUsd / totalLoc) * 100).toFixed(4)) : 0;

  const topCostFiles = Array.from(fileAggMap.values())
    .filter((f) => f.filePath && !isExcludedLocalToolPath(f.filePath))
    .sort((a, b) => b.attributedTokens - a.attributedTokens || b.estimatedCostUsd - a.estimatedCostUsd)
    .slice(0, 10);

  let reconciledCostUsd = null;
  let attributionVariancePct = null;
  if (options.providerUsagePath) {
    try {
      const rawProviderUsd = readProviderUsageExportUsd(options.providerUsagePath);
      if (typeof rawProviderUsd === 'number' && Number.isFinite(rawProviderUsd)) {
        reconciledCostUsd = Number(rawProviderUsd.toFixed(4));
        attributionVariancePct =
          reconciledCostUsd > 0
            ? Number((((estimatedCostUsd - reconciledCostUsd) / reconciledCostUsd) * 100).toFixed(2))
            : 0;
      }
    } catch (err) {
      return {
        ok: false,
        error: err?.message || String(err),
        base,
        head
      };
    }
  }

  return {
    ok: true,
    format: PR_ATTRIBUTION_FORMAT,
    generatedAt: new Date().toISOString(),
    base,
    head,
    fallbackUsed,
    summary: {
      sessionCount,
      totalCommits: commitRows.length,
      totalFilesChanged: uniqueFiles.size,
      totalAdditions,
      totalDeletions,
      totalLoc,
      totalInputTokens: sumIn,
      totalCacheWriteTokens: sumWrite,
      totalCacheReadTokens: sumCache,
      totalOutputTokens: sumOut,
      totalTokens,
      cacheHitPct,
      estimatedCostUsd,
      reconciledCostUsd,
      attributionVariancePct,
      estimatedSavedUsd: Number(ledgerSavedUsd.toFixed(4)),
      estimatedWasteTokens: sumWaste,
      wasteRatioPct,
      ring0Violations: sumRing0,
      usdPer100Loc
    },
    commits: commitRows,
    topCostFiles
  };
}

/**
 * Formats PR cost attribution as clean PR comment Markdown with zero local paths.
 */
export function formatPrAttributionMarkdown(report = {}) {
  const s = report.summary || {};
  const lines = [
    `### Burnoff PR Token & Cost Attribution (\`${report.base || 'main'}..${report.head || 'HEAD'}\`)`,
    '',
    '| Metric | Value |',
    '| :--- | :--- |',
    `| **Commits / Files Changed** | \`${s.totalCommits ?? 0}\` commits · \`${s.totalFilesChanged ?? 0}\` files (\`+${s.totalAdditions ?? 0} / -${s.totalDeletions ?? 0}\`) |`,
    `| **Total Attributed Tokens** | \`${((s.totalTokens || 0) / 1000).toFixed(1)}k\` |`,
    `| **Cache Hit Rate** | \`${s.cacheHitPct ?? 0}%\` |`,
    `| **Estimated PR AI Cost** | \`$${Number(s.estimatedCostUsd || 0).toFixed(4)}\` (\`$${Number(s.usdPer100Loc || 0).toFixed(4)} / 100 LOC\`) |`,
    ...(typeof s.reconciledCostUsd === 'number'
      ? [
          `| **Provider Reconciled Cost** | \`$${s.reconciledCostUsd.toFixed(4)}\` (\`${(s.attributionVariancePct || 0) >= 0 ? '+' : ''}${s.attributionVariancePct ?? 0}%\` variance) |`
        ]
      : []),
    `| **Preventable Waste Ratio** | \`${s.wasteRatioPct ?? 0}%\` (\`${((s.estimatedWasteTokens || 0) / 1000).toFixed(1)}k\` tok) |`,
    `| **Estimated Saved USD** | \`$${Number(s.estimatedSavedUsd || 0).toFixed(4)}\` |`,
    `| **Ring-0 Violations** | \`${s.ring0Violations ?? 0}\` |`
  ];

  const cleanFiles = (Array.isArray(report.topCostFiles) ? report.topCostFiles : [])
    .map((f) => ({ ...f, filePath: sanitizeRelativeRepoPath(f.filePath) }))
    .filter((f) => f.filePath && !isExcludedLocalToolPath(f.filePath));
  if (cleanFiles.length > 0) {
    lines.push('', '#### Top Cost-Driver Files', '', '| File | LOC Changed | Attributed Tokens | Est. Cost |', '| :--- | :---: | :---: | :---: |');
    for (const f of cleanFiles) {
      lines.push(
        `| \`${f.filePath}\` | \`+${f.additions}/-${f.deletions}\` | \`${(f.attributedTokens / 1000).toFixed(1)}k\` | \`$${Number(f.estimatedCostUsd || 0).toFixed(4)}\` |`
      );
    }
  }

  if (Array.isArray(report.commits) && report.commits.length > 0) {
    lines.push('', '#### Commit Attribution Breakdown', '', '| Commit | Subject | Tokens | Cache Hit | Est. Cost |', '| :--- | :--- | :---: | :---: | :---: |');
    for (const c of report.commits) {
      lines.push(
        `| \`${c.shortSha}\` | ${String(c.subject || '').replace(/\|/g, '\\|')} | \`${(c.attributedTokens / 1000).toFixed(1)}k\` | \`${c.cacheHitPct}%\` | \`$${Number(c.estimatedCostUsd || 0).toFixed(4)}\` |`
      );
    }
  }

  return lines.join('\n') + '\n';
}

export default {
  PR_ATTRIBUTION_FORMAT,
  sanitizeRelativeRepoPath,
  collectGitBranchCommits,
  buildPrCostAttribution,
  formatPrAttributionMarkdown
};
