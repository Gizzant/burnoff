#!/usr/bin/env node
/**
 * @file scripts/aggregate-corpus.mjs
 * Fail-closed offline aggregator for anonymized `burnoff replay --corpus-export`
 * and `burnoff evidence export` bundles (`Milestone 2`).
 * Usage: node scripts/aggregate-corpus.mjs <path...> [--json | --markdown]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// prettier-ignore
const FORBIDDEN_KEYS = new Set([
  'filepath', 'workspacepath', 'transcriptpath', 'homedir', 'cwd', 'command',
  'commandline', 'prompt', 'messages', 'content', 'stdout', 'stderr', 'tool_input', 'tool_response'
]);

const WIN_DRIVE_PATH_RE = /[A-Za-z]:\\/;
const UNC_PATH_RE = /\\\\[^\\]+\\/;
const POSIX_PATH_RE = /(?:^|[\s"'`])(?:\/Users\/|\/home\/|\/var\/|\/tmp\/|\/etc\/|~\/)/;
const SECRET_TOKEN_RE =
  /\b(?:sk-ant-|sk-proj-|ghp_|gho_|github_pat_|AKIA[0-9A-Z]{16})\b|-----BEGIN [A-Z ]+PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{16,}/;
const LOOP_RULE_IDS = ['DET-04', 'DET-09', 'DET-10'];
const CLAMP_RULE_IDS = ['DET-06', 'DET-11', 'DET-12'];

/** @param {string} str @param {string} keyPath @param {string[]} errors */
function validateStringValue(str, keyPath, errors) {
  if (WIN_DRIVE_PATH_RE.test(str) || UNC_PATH_RE.test(str) || POSIX_PATH_RE.test(str)) {
    errors.push(`${keyPath}: path-like string is not allowed in anonymized corpus bundles`);
  }
  if (SECRET_TOKEN_RE.test(str)) {
    errors.push(`${keyPath}: secret-like token pattern detected`);
  }
}

/** @param {unknown} val @param {string} keyPath @param {string[]} errors */
function walkSanitizedValue(val, keyPath, errors) {
  if (val === null || val === undefined) return;
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) errors.push(`${keyPath}: non-finite number (${String(val)})`);
    return;
  }
  if (typeof val === 'string') {
    validateStringValue(val, keyPath, errors);
    return;
  }
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i += 1) walkSanitizedValue(val[i], `${keyPath}[${i}]`, errors);
    return;
  }
  if (typeof val === 'object') {
    for (const [k, v] of Object.entries(val)) {
      const nextPath = `${keyPath}.${k}`;
      if (FORBIDDEN_KEYS.has(k.toLowerCase())) {
        errors.push(`${nextPath}: forbidden raw key "${k}"`);
        continue;
      }
      walkSanitizedValue(v, nextPath, errors);
    }
  }
}

/** Validates an exported corpus/evidence object fails closed on leaks or NaN. @param {unknown} payload @param {string} [sourceLabel] */
export function validateSanitizedPayload(payload, sourceLabel = 'input') {
  /** @type {string[]} */
  const errors = [];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, errors: [`${sourceLabel}: expected a JSON object`] };
  }
  walkSanitizedValue(payload, sourceLabel, errors);
  return { ok: errors.length === 0, errors };
}

/** Recursively collects sorted `.json` files from file or directory paths. @param {string[]} inputPaths */
export function collectJsonFiles(inputPaths) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} target */
  const visit = (target) => {
    const resolved = path.resolve(target);
    if (!fs.existsSync(resolved)) throw new Error(`Input path not found: ${target}`);
    const st = fs.statSync(resolved);
    if (st.isDirectory()) {
      for (const entry of fs.readdirSync(resolved, { withFileTypes: true })) visit(path.join(resolved, entry.name));
    } else if (st.isFile() && resolved.toLowerCase().endsWith('.json')) {
      out.push(resolved);
    }
  };
  for (const p of inputPaths) visit(p);
  return [...new Set(out)].sort();
}

/** @param {number[]} values */
function computeNumericStats(values) {
  if (!Array.isArray(values) || values.length === 0) return { count: 0, sum: 0, median: null, min: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, n) => acc + n, 0);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return {
    count: sorted.length,
    sum: Number(sum.toFixed(4)),
    median: Number(median.toFixed(4)),
    min: sorted[0],
    max: sorted[sorted.length - 1]
  };
}

/** @param {any} data @returns {any[] | null} */
function extractReplaySessions(data) {
  if (
    (data.format === 'burnoff-corpus-metrics/v2' || data.format === 'burnoff-real-sessions-metrics/v2') &&
    Array.isArray(data.sessions)
  ) {
    return data.sessions;
  }
  if (
    (typeof data.sessionHash === 'string' || typeof data.sourceFileSha256 === 'string') &&
    data.billedUsage &&
    data.savings
  ) {
    return [data];
  }
  return null;
}

/** @param {any} session @returns {string | null} */
function resolveReplaySessionHash(session) {
  if (typeof session?.sessionHash === 'string' && session.sessionHash) return session.sessionHash;
  if (typeof session?.sourceFileSha256 === 'string' && session.sourceFileSha256) return session.sourceFileSha256;
  return null;
}

/** @param {any} data @param {any} acc */
function ingestEvidenceBundle(data, acc) {
  acc.bundleCount += 1;
  acc.sessionsEvaluated += Math.max(0, Number(data.sessionsEvaluated || 0));
  acc.totalFires += Math.max(0, Number(data.totalFires || 0));
  const rc = data.readClamp || {};
  acc.readClamp.clamps += Math.max(0, Number(rc.clamps || 0));
  acc.readClamp.extraRoundTrips += Math.max(0, Number(rc.extraRoundTrips || 0));
  acc.readClamp.tokensClamped += Math.max(0, Number(rc.tokensClamped || 0));
  acc.readClamp.avoidedWriteTokens += Math.max(0, Number(rc.avoidedWriteTokens || 0));
  for (const r of Array.isArray(data.rules) ? data.rules : []) {
    if (!r?.ruleId) continue;
    const prev = acc.rules.get(r.ruleId) || { ruleId: r.ruleId, fires: 0, overrides: 0 };
    prev.fires += Math.max(0, Number(r.fires || 0));
    prev.overrides += Math.max(0, Number(r.overrides || 0));
    acc.rules.set(r.ruleId, prev);
  }
}

/** @param {Record<string, any>} firesByRule @param {string[]} ruleIds */
function sumRuleSubset(firesByRule, ruleIds) {
  let fires = 0;
  let tokensAffected = 0;
  for (const id of ruleIds) {
    const entry = firesByRule?.[id];
    if (!entry) continue;
    fires += Math.max(0, Number(entry.fires || 0));
    tokensAffected += Math.max(0, Number(entry.tokensAffected || 0));
  }
  return { fires, tokensAffected };
}

/** @param {Record<string, any>} firesByRule @param {Record<string, any>} savings @param {any} acc */
function accumulateReplayRuleMetrics(firesByRule, savings, acc) {
  const loop = sumRuleSubset(firesByRule, LOOP_RULE_IDS);
  if (loop.fires > 0) {
    acc.loopFires += loop.fires;
    acc.loopTokensList.push(loop.tokensAffected);
  }
  const clamp = sumRuleSubset(firesByRule, CLAMP_RULE_IDS);
  const rc = Number(savings.readClampCount || clamp.fires || 0);
  if (rc > 0 || clamp.tokensAffected > 0) {
    acc.clampCount += rc;
    acc.extraRoundTrips += Number(savings.inducedExtraRoundTrips || 0);
    acc.clampTokensList.push(Number(savings.readClampTokens ?? clamp.tokensAffected));
  }
}

/** @param {any} s @param {any} acc */
function accumulateReplaySession(s, acc) {
  const client = String(s.client || 'unknown');
  acc.clients[client] = (acc.clients[client] || 0) + 1;
  const billed = Number(s.billedUsage?.totalBilledTokens || 0);
  const savings = s.savings || {};
  const gross = Number(savings.grossAvoidedTokens || 0);
  const penalty = Number(savings.penaltyTokens || 0);
  const net = Number(savings.netTokensSaved ?? gross - penalty);
  acc.totalBilledTokens += billed;
  acc.totalEstimatedBilledUsd += Number(s.billedUsage?.estimatedBilledUsd || 0);
  acc.totalGrossAvoidedTokens += gross;
  acc.totalPenaltyTokens += penalty;
  acc.totalNetTokensSaved += net;
  if (net > 0) acc.positiveNetSessions += 1;
  acc.netList.push(net);
  acc.roiList.push(billed > 0 ? Number(((net / billed) * 100).toFixed(2)) : 0);
  accumulateReplayRuleMetrics(s.firesByRule || {}, savings, acc);
  acc.maxReconErr = Math.max(acc.maxReconErr, Number(s.cacheForensicsReconciliation?.reconciliationErrorPct || 0));
}

/** @param {any[]} sessions @param {number} duplicateSessionsSkipped @param {Set<string>} contributors */
function buildReplaySummary(sessions, duplicateSessionsSkipped, contributors) {
  const acc = {
    clients: /** @type {Record<string, number>} */ ({}),
    netList: /** @type {number[]} */ ([]),
    roiList: /** @type {number[]} */ ([]),
    loopTokensList: /** @type {number[]} */ ([]),
    clampTokensList: /** @type {number[]} */ ([]),
    totalBilledTokens: 0,
    totalEstimatedBilledUsd: 0,
    totalGrossAvoidedTokens: 0,
    totalPenaltyTokens: 0,
    totalNetTokensSaved: 0,
    positiveNetSessions: 0,
    loopFires: 0,
    clampCount: 0,
    extraRoundTrips: 0,
    maxReconErr: 0
  };
  for (const s of sessions) accumulateReplaySession(s, acc);
  const { clampCount, extraRoundTrips } = acc;
  return {
    sessionCount: sessions.length,
    duplicateSessionsSkipped,
    contributorCount: contributors.size,
    clients: acc.clients,
    totalBilledTokens: acc.totalBilledTokens,
    totalEstimatedBilledUsd: Number(acc.totalEstimatedBilledUsd.toFixed(4)),
    totalGrossAvoidedTokens: acc.totalGrossAvoidedTokens,
    totalPenaltyTokens: acc.totalPenaltyTokens,
    totalNetTokensSaved: acc.totalNetTokensSaved,
    aggregateNetRoiPct:
      acc.totalBilledTokens > 0 ? Number(((acc.totalNetTokensSaved / acc.totalBilledTokens) * 100).toFixed(2)) : 0,
    positiveNetSessions: acc.positiveNetSessions,
    netTokensStats: computeNumericStats(acc.netList),
    netRoiPctStats: computeNumericStats(acc.roiList),
    loopBreakerStats: { fires: acc.loopFires, tokensAffected: computeNumericStats(acc.loopTokensList) },
    readClampStats: {
      clamps: clampCount,
      extraRoundTrips,
      extraRoundTripRatePct: clampCount > 0 ? Number(((extraRoundTrips / clampCount) * 100).toFixed(2)) : 0,
      tokensSaved: computeNumericStats(acc.clampTokensList)
    },
    maxCacheReconciliationErrorPct: Number(acc.maxReconErr.toFixed(4))
  };
}

/** @param {any} acc */
function buildEvidenceSummary(acc) {
  const rules = [...acc.rules.values()]
    .sort((a, b) => a.ruleId.localeCompare(b.ruleId))
    .map((r) => {
      const overrideRatePct = r.fires > 0 ? Number(((r.overrides / r.fires) * 100).toFixed(2)) : 0;
      return { ...r, overrideRatePct, overBudget: overrideRatePct > 10 };
    });
  const clampTotal = acc.readClamp.clamps;
  const rtRate = clampTotal > 0 ? Number(((acc.readClamp.extraRoundTrips / clampTotal) * 100).toFixed(2)) : 0;
  return {
    bundleCount: acc.bundleCount,
    sessionsEvaluated: acc.sessionsEvaluated,
    totalFires: acc.totalFires,
    rules,
    readClamp: { ...acc.readClamp, extraRoundTripRatePct: rtRate }
  };
}

/** Validates and aggregates anonymized replay and evidence bundles offline. @param {Array<{ source: string, contributorId?: string, data: any }>} bundles */
export function aggregateCorpusBundles(bundles = []) {
  if (!Array.isArray(bundles) || bundles.length === 0)
    return { ok: false, errors: ['No corpus or evidence JSON bundles provided'] };
  const seenHashes = new Set();
  const contributors = new Set();
  const replaySessions = [];
  let duplicateSessionsSkipped = 0;
  const evidenceAcc = {
    bundleCount: 0,
    sessionsEvaluated: 0,
    totalFires: 0,
    rules: new Map(),
    readClamp: { clamps: 0, extraRoundTrips: 0, tokensClamped: 0, avoidedWriteTokens: 0 }
  };

  for (const bundle of bundles) {
    const label = bundle?.source || 'bundle';
    const check = validateSanitizedPayload(bundle?.data, label);
    if (!check.ok) return { ok: false, errors: check.errors };
    const replayList = extractReplaySessions(bundle.data);
    if (replayList) {
      contributors.add(String(bundle.contributorId || label));
      for (const session of replayList) {
        const sHash = resolveReplaySessionHash(session);
        if (!sHash) return { ok: false, errors: [`${label}: replay session missing string sessionHash`] };
        if (seenHashes.has(sHash)) {
          duplicateSessionsSkipped += 1;
          continue;
        }
        seenHashes.add(sHash);
        replaySessions.push(session);
      }
      continue;
    }
    if (bundle.data.format === 'burnoff-evidence/v1') ingestEvidenceBundle(bundle.data, evidenceAcc);
    else
      return {
        ok: false,
        errors: [`${label}: unrecognized bundle format "${String(bundle.data.format || 'unknown')}"`]
      };
  }
  return {
    ok: true,
    format: 'burnoff-corpus-aggregate/v1',
    replay: buildReplaySummary(replaySessions, duplicateSessionsSkipped, contributors),
    evidence: buildEvidenceSummary(evidenceAcc)
  };
}

/** Formats an aggregated corpus report as a concise Markdown summary & benchmark table. @param {any} agg */
export function formatCorpusAggregateMarkdown(agg) {
  if (!agg?.ok) return `Corpus aggregation failed: ${(agg?.errors || []).join('; ')}\n`;
  const { replay: r, evidence: e } = agg;
  const fmtStat = (st, unit = 'tok') =>
    st && st.count > 0 ? `${st.median} ${unit} (${st.min}..${st.max} ${unit})` : 'Pending';
  const loopMed =
    r.loopBreakerStats.tokensAffected.count > 0 ? `\`${r.loopBreakerStats.tokensAffected.median} tok\`` : 'Pending';
  const clampMed =
    r.readClampStats.tokensSaved.count > 0 ? `\`${r.readClampStats.tokensSaved.median} tok\`` : 'Pending';
  return [
    '## Milestone 2 Corpus Aggregate Summary',
    '',
    `- **Replay sessions:** \`n = ${r.sessionCount}\` across \`${r.contributorCount}\` bundle source(s) (\`${r.duplicateSessionsSkipped}\` duplicate skipped)`,
    `- **Net billed-token savings:** \`${r.totalNetTokensSaved}\` tok (\`${r.aggregateNetRoiPct}%\` of \`${r.totalBilledTokens}\` billed tok; gross=\`${r.totalGrossAvoidedTokens}\`, penalty=\`${r.totalPenaltyTokens}\`)`,
    `- **Positive-net sessions:** \`${r.positiveNetSessions}/${r.sessionCount}\` | Max cache reconciliation error: \`${r.maxCacheReconciliationErrorPct}%\``,
    `- **Evidence bundles (\`burnoff-evidence/v1\`):** \`${e.bundleCount}\` bundle(s), \`${e.sessionsEvaluated}\` sessions, \`${e.totalFires}\` fires`,
    '',
    '| Core Feature | Corpus Sample Size (`n`) | Median Effect | Range | Override / Round-Trip Rate |',
    '| :--- | :---: | :---: | :---: | :--- |',
    `| Loop & thrash breakers (\`DET-04/09/10\`) | \`n = ${r.loopBreakerStats.tokensAffected.count}\` | ${loopMed} | ${fmtStat(r.loopBreakerStats.tokensAffected)} | ${r.loopBreakerStats.fires} fires |`,
    `| Read clamp (\`DET-06/11/12\`) | \`n = ${r.readClampStats.tokensSaved.count}\` | ${clampMed} | ${fmtStat(r.readClampStats.tokensSaved)} | \`${r.readClampStats.extraRoundTripRatePct}%\` (\`${r.readClampStats.extraRoundTrips}/${r.readClampStats.clamps}\`) |`,
    ''
  ].join('\n');
}

function runCli() {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const paths = args.filter((a) => a !== '--json' && a !== '--markdown');
  if (paths.length === 0)
    throw new Error('Usage: node scripts/aggregate-corpus.mjs <file-or-dir...> [--json | --markdown]');
  const files = collectJsonFiles(paths);
  if (files.length === 0) throw new Error('No .json bundle files found in provided paths.');
  const bundles = files.map((fp) => ({
    source: path.basename(fp),
    contributorId: path.dirname(fp),
    data: JSON.parse(fs.readFileSync(fp, 'utf8'))
  }));
  const agg = aggregateCorpusBundles(bundles);
  if (!agg.ok) throw new Error(`Sanitization / schema validation failed:\n- ${agg.errors.join('\n- ')}`);
  console.log(asJson ? JSON.stringify(agg, null, 2) : formatCorpusAggregateMarkdown(agg));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    runCli();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
