/**
 * @file src/cli/audit-format.mjs
 * Terminal report formatter for `auditClaudeSessions()`.
 */

export const GEMINI4_GAP_BANDS = ['<15s', '15-40s', '40-150s', '150-260s', '>=260s'];

const num = (v) => Number(v || 0);
const fmtInt = (v) => num(v).toLocaleString('en-US');
const fmtUsd = (v, digits = 2) => num(v).toFixed(digits);

function formatAuditRoundTripLine(rtSum) {
  if (!rtSum || num(rtSum.apiCalls) <= 0) return null;
  const worstEdited = rtSum.worstEditedSessions?.[0];
  const worstReadOnly = rtSum.worstReadOnlySessions?.[0];
  const worstParts = [];
  if (worstEdited) {
    worstParts.push(
      `worst edited: ${worstEdited.sessionId.slice(0, 12)} (${worstEdited.callsPerEditedFile} calls/file, ${worstEdited.apiCalls} calls/${worstEdited.editedFilesCount} files)`
    );
  }
  if (worstReadOnly) {
    worstParts.push(
      `worst 0-edit: ${worstReadOnly.sessionId.slice(0, 12)} (${worstReadOnly.callsPerEditedFileLabel}, $${fmtUsd(worstReadOnly.estimatedCostUsd, 4)} total, $${fmtUsd(worstReadOnly.estimatedCostPerCallUsd, 4)}/call)`
    );
  }
  const worstTag = worstParts.length > 0 ? ` | ${worstParts.join('; ')}` : '';
  return (
    `  Round Trips    : ${rtSum.apiCalls} API calls, ${rtSum.toolCalls} tool calls, ${rtSum.editedFiles} distinct files edited ` +
    `(${rtSum.callsPerEditedFileLabel} calls/file; Bash edits may be undercounted) | ` +
    `mid-turn no-tool=${rtSum.intermediateNoToolTurns} (${rtSum.intermediateNoToolSharePct}%) | ` +
    `avg ctx=${(num(rtSum.avgPromptTokensPerCall) / 1000).toFixed(1)}k tok/call ($${fmtUsd(rtSum.estimatedCostPerCallUsd, 4)}/call)${worstTag}`
  );
}

function formatAuditPerformanceLine(perf) {
  if (!perf) return null;
  const perfParts = [];
  if (perf.medianTtftMs !== null && perf.medianTtftMs !== undefined) {
    const label =
      perf.medianTtftMs >= 1000 ? `${(perf.medianTtftMs / 1000).toFixed(2)}s` : `${Math.round(perf.medianTtftMs)}ms`;
    perfParts.push(`TTFT p50=${label}`);
  }
  if (perf.medianTokensPerSec !== null && perf.medianTokensPerSec !== undefined) {
    perfParts.push(`${perf.medianTokensPerSec.toFixed(1)} tok/s (p50)`);
  }
  if (num(perf.otel?.spanCount) > 0) {
    perfParts.push(`OTel gen_ai spans=${perf.otel.spanCount}`);
  }
  return perfParts.length > 0 ? `  Performance    : ${perfParts.join(' | ')}` : null;
}

function formatAuditCoreAndCompactionLines(report, lines) {
  const t = report.totals || {};
  if (num(t.cacheReadCostUsd) > 0) {
    const worst = report.cacheReadSummary?.worstSessions?.[0];
    const worstSuffix = worst
      ? ` | worst: ${worst.sessionId.slice(0, 12)} ($${fmtUsd(worst.cacheReadCostUsd, 4)}, ${num(worst.cacheReadShareOfCostPct)}%)`
      : '';
    lines.push(
      `  Cache Re-Reads : $${fmtUsd(t.cacheReadCostUsd, 4)} (${num(t.cacheReadShareOfCostPct)}% of est. cost; ${fmtInt(t.cacheReadTokens)} tok)${worstSuffix}`
    );
  }
  if (num(t.thinkingTokens) > 0) {
    const estSuffix = t.thinkingTokensEstimated ? 'est. upper bound; ' : '';
    const prefixTilde = t.thinkingTokensEstimated ? '~' : '';
    lines.push(
      `  Thinking Spend : ${prefixTilde}${fmtInt(t.thinkingTokens)} tok (${estSuffix}~$${fmtUsd(t.thinkingCostUsd, 4)}, ${num(t.thinkingCostSharePct)}% of est. cost at output rate)`
    );
  }
  const ca = report.compactionAudit;
  if (ca && Array.isArray(ca.flaggedSessions) && ca.flaggedSessions.length > 0) {
    lines.push(
      `  Compaction Warn: [BO-CMP-02] ${ca.flaggedSessions.length} session(s) hit >= ${ca.warnThreshold} compaction cycles (max ${ca.maxCyclesInSession} cycles, peak ${(num(ca.peakPromptTokens) / 1000).toFixed(1)}k tok) -- ${ca.guidance}`
    );
  } else if (num(t.peakPromptTokens) > 0 || num(t.totalCompactionCycles) > 0) {
    lines.push(
      `  Context Peak   : ${(num(t.peakPromptTokens) / 1000).toFixed(1)}k max prompt | ${num(t.totalCompactionCycles)} compaction cycle(s)`
    );
  }
  const sp = report.subagentSpawnCache;
  if (sp && num(sp.spawns) > 0) {
    lines.push(
      `  Subagent Spawns: ${sp.spawns} spawn(s); first requests wrote ${fmtInt(sp.cacheWriteTokens)} tok to cache ` +
        `vs read ${fmtInt(sp.cacheReadTokens)} tok (median write ${fmtInt(sp.medianWriteTokens)}, ` +
        `p90 ${fmtInt(sp.p90WriteTokens)}; ${sp.shareOfAllCacheWritesPct}% of all cache writes). ` +
        'Trim skills and CLAUDE.md for subagents (omitClaudeMd) if this share is high.'
    );
  }
}

function formatPriceDateSuffix(pricingMeta) {
  if (!pricingMeta?.catalogDate) return 'estimate';
  return pricingMeta.stale
    ? `estimate, prices as of ${pricingMeta.catalogDate}, STALE ${pricingMeta.ageDays}d old`
    : `estimate, prices as of ${pricingMeta.catalogDate}`;
}

function formatAuditHeadlineLines(report) {
  const t = report.totals || {};
  const priceTag = formatPriceDateSuffix(report.pricingMeta);
  const quotaTag =
    t.normalizedQuotaBurnUnits !== undefined
      ? ` | Quota Burn: ${fmtUsd(t.normalizedQuotaBurnUnits, 2)} Q-units (${fmtUsd(t.effectiveQuotaMultiplier ?? 1, 2)}x)`
      : '';
  const rewindTokensTag =
    num(t.rewindAbandonedTokens) > 0 ? ` (${fmtInt(t.rewindAbandonedTokens)} abandoned tok pruned via /rewind)` : '';
  const lines = [
    `Burnoff Session Audit (${t.sessions ?? 0} sessions, ${t.turns ?? 0} steps)`,
    `  Total Tokens   : ${(t.totalTokens ?? 0).toLocaleString('en-US')} (cache hit ${t.cacheHitPct ?? 0}%)`,
    `  Estimated Cost : $${fmtUsd(t.estimatedCostUsd, 4)} (${priceTag}) | pricing-cliff turns=${t.cliffTurns ?? 0} | rewind branches=${t.rewindBranches ?? 0}${rewindTokensTag}${quotaTag}`,
    `  Guard Savings  : ${fmtInt(report.ledger?.avoidedWriteTokens)} tok avoided (~$${fmtUsd(report.ledger?.avoidedWriteUSD, 4)} ${priceTag})`
  ];
  if (report.antigravityCostExperimental) {
    lines.push('  Antigravity    : cost attribution is experimental (guards and read clamps are stable).');
  }
  if (t.costSource === 'otel') {
    lines.push(
      `  Cost Source    : OTel gen_ai spans preferred (transcript est. $${fmtUsd(t.transcriptEstimatedCostUsd, 4)})`
    );
  }
  if (report.parseCoverage && report.parseCoverage.totalLines > 0 && report.parseCoverage.unreliableCost) {
    lines.push(
      `  Parse Coverage : WARN ${report.parseCoverage.unrecognizedPct}% of transcript lines not recognised (cost figures unreliable; run \`burnoff doctor --format-report\`)`
    );
  }
  const truncNotices = (report.notices || []).filter((n) => n?.code === 'TRANSCRIPT_TRUNCATED');
  if (truncNotices.length > 0) {
    lines.push(
      `  Truncation Warn: ${truncNotices.length} session(s) truncated via opt-in tailBytes (${truncNotices[0].message})`
    );
  }
  formatAuditCoreAndCompactionLines(report, lines);
  const rtLine = formatAuditRoundTripLine(report.roundTripSummary);
  if (rtLine) lines.push(rtLine);
  const cs = report.counterSources;
  if (cs && (cs.sqlite_db > 0 || cs.transcript_fallback > 0)) {
    lines.push(
      `  Data Sources   : sqlite_db=${cs.sqlite_db || 0}, transcript_jsonl=${cs.transcript_jsonl || 0}, transcript_fallback=${cs.transcript_fallback || 0}`
    );
  }
  const perfLine = formatAuditPerformanceLine(report.telemetry);
  if (perfLine) lines.push(perfLine);
  if (t.sdkCliSessions > 0 || t.sdkCliHeuristicApplied) {
    lines.push(
      `  Quota Heuristic: headless sdk-cli (claude -p) observed in ${t.sdkCliSessions || 1} session(s) (~1.8x 5h quota burn heuristic per #97074; observational estimate, not a guaranteed constant).`
    );
  }
  return lines;
}

function formatAuditQuirkAndDiagnosticLines(report, gemini4GapBands) {
  const lines = [];
  const buckets = report.uncachedAttribution?.buckets || {};
  const claude55Miss = buckets.compaction_rebuild?.claude55CompactCacheMiss;
  if (claude55Miss && claude55Miss.calls > 0) {
    lines.push(
      `  Provider Quirk : Claude 5.5 /compact warm-cache miss (#99624): ${claude55Miss.calls} calls, ${fmtInt(claude55Miss.tokens)} uncached tok`
    );
  }
  const thrash = buckets.model_or_effort_switch?.orchestratorThrash;
  if (thrash && thrash.calls > 0) {
    lines.push(
      `  Provider Quirk : Orchestrator/model ping-pong thrash (${thrash.issueRef || '#1638'}): ${thrash.calls} calls, ${fmtInt(thrash.tokens)} uncached tok -- ${thrash.guidance}`
    );
  }
  for (const f of report.harnessQuirks?.findings || []) lines.push(`  Harness Quirk  : [${f.ruleId}] ${f.message}`);
  for (const g of report.gatewayDiagnostics || []) {
    lines.push(`  Gateway Audit  : [${g.ruleId}] ${g.subType}: ${g.message}`);
  }
  const tl = report.truncationLoops;
  if (tl && num(tl.loops) > 0) {
    lines.push(
      `  Output Audit   : [BO-OUT-01] ${tl.loops} output truncation loop(s) (${tl.calls} calls, max streak ${tl.maxConsecutive}, ${fmtInt(tl.outputTokens)} output tok, ${fmtInt(tl.uncachedTokens)} uncached tok) -- ${tl.guidance}`
    );
  }
  const rt = report.serialReadTriangles;
  if (rt && num(rt.totalStreaks) > 0) {
    lines.push(
      `  Read Triangle  : [BO-READ-01] ${rt.totalStreaks} serial single-read streak(s) across ${rt.affectedSessions} session(s) (max ${rt.maxStreak} turns >= ${(rt.minPromptTokens / 1000).toFixed(0)}k prefix, ${fmtInt(rt.totalCacheReadTokensInStreaks)} cache-read tok) -- ${rt.guidance}`
    );
  }
  const g4 = report.gemini4GapHitRates;
  if (g4 && num(g4.totalPairs) > 0 && g4.bands) {
    const bandSummaries = gemini4GapBands
      .map((band) =>
        g4.bands[band]?.turns > 0
          ? `${band}=${Number(g4.bands[band].hitRatePct ?? 0).toFixed(1)}% (n=${g4.bands[band].turns})`
          : null
      )
      .filter(Boolean);
    if (bandSummaries.length > 0) lines.push(`  Gemini 4 Gaps  : ${bandSummaries.join(' | ')}`);
  }
  return lines;
}

function resolveActionableResetHint(unexplained) {
  const diagHint = unexplained.examples?.[0]?.diagnosis;
  if (diagHint) return ` (${diagHint})`;
  const causes = unexplained.likelyCauses;
  return Array.isArray(causes) && causes.length > 0 ? ` (e.g., ${causes[0]})` : '';
}

function formatUnexplainedPrefixResetLines(unexplained) {
  if (!unexplained || !(unexplained.tokens > 0)) return [];
  const driverLines = [];
  const sub = unexplained.subBuckets || {};
  const shareOf = (s) => s.shareOfBucketPct ?? unexplained.sharePct;
  const act = sub.actionable_prefix_reset;
  if (act && act.tokens > 0) {
    const hint = resolveActionableResetHint(unexplained);
    driverLines.push(
      `    - unexplained_prefix_reset (actionable): ${act.calls} calls, ${fmtInt(act.tokens)} tok (${shareOf(act)}%, ~$${fmtUsd(act.estimatedUsd)})${hint}`
    );
  }
  const lookbackMiss = sub.likely_lookback_miss;
  if (lookbackMiss && lookbackMiss.tokens > 0) {
    const advice = lookbackMiss.advice ? ` -- ${lookbackMiss.advice}` : '';
    driverLines.push(
      `    - unexplained_prefix_reset (likely_lookback_miss, heuristic): ${lookbackMiss.calls} calls, ${fmtInt(lookbackMiss.tokens)} tok (${shareOf(lookbackMiss)}%, ~$${fmtUsd(lookbackMiss.estimatedUsd)})${advice}`
    );
  }
  const resumeSub = sub.resume_rebuild;
  if (resumeSub && resumeSub.tokens > 0) {
    driverLines.push(
      `    - unexplained_prefix_reset (resume_rebuild, ${resumeSub.issueRef || '#42338'}): ${resumeSub.calls} calls, ${fmtInt(resumeSub.tokens)} tok (${shareOf(resumeSub)}%, ~$${fmtUsd(resumeSub.estimatedUsd)}) -- ${resumeSub.advice}`
    );
  }
  const up = sub.upstream_provider_eviction;
  if (up && up.tokens > 0) {
    const advice = up.advice ? ` -- ${up.advice}` : '';
    driverLines.push(
      `    - unexplained_prefix_reset (upstream eviction): ${up.calls} calls, ${fmtInt(up.tokens)} tok (${shareOf(up)}%, ~$${fmtUsd(up.estimatedUsd)}; attributed to upstream)${advice}`
    );
    const lookback = unexplained.truncationSummary?.anthropic_20_block_lookback;
    if (lookback && lookback.calls > 0) {
      driverLines.push(
        `      * anthropic_20_block_lookback: ${lookback.calls} cold rebuild(s), ${fmtInt(lookback.tokens)} tok (>20 blocks/tool uses between cache breakpoints)`
      );
    }
  }
  if (driverLines.length === 0) {
    driverLines.push(
      `    - unexplained_prefix_reset: ${unexplained.calls} calls, ${fmtInt(unexplained.tokens)} tok (${unexplained.sharePct}%, ~$${fmtUsd(unexplained.estimatedUsd)})`
    );
  }
  return driverLines;
}

function formatModelSwitchDriverLines(modelSwitch) {
  if (!modelSwitch || !(modelSwitch.tokens > 0)) return [];
  const lines = [
    `    - model_or_effort_switch: ${modelSwitch.calls} calls, ${fmtInt(modelSwitch.tokens)} tok (${modelSwitch.sharePct}%, ~$${fmtUsd(modelSwitch.estimatedUsd)})`
  ];
  if (modelSwitch.routerPingPong?.events > 0) {
    lines.push(
      `      * router_ping_pong: ${modelSwitch.routerPingPong.events} detour(s), ${fmtInt(modelSwitch.routerPingPong.tokens)} tok -- ${modelSwitch.routerPingPong.guidance}`
    );
  }
  if (modelSwitch.fastModeSwitches?.calls > 0) {
    lines.push(
      `      * fast_mode_switches: ${modelSwitch.fastModeSwitches.calls} call(s), ${fmtInt(modelSwitch.fastModeSwitches.tokens)} tok -- ${modelSwitch.fastModeSwitches.guidance}`
    );
  }
  if (modelSwitch.autoModelFallbacks?.calls > 0) {
    lines.push(
      `      * auto_model_fallbacks: ${modelSwitch.autoModelFallbacks.calls} call(s), ${fmtInt(modelSwitch.autoModelFallbacks.tokens)} tok (provider fallback) -- ${modelSwitch.autoModelFallbacks.guidance}`
    );
  }
  return lines;
}

function formatUncachedDriversLines(report) {
  if (!(num(report.uncachedAttribution?.totalUncachedTokens) > 0)) return [];
  const buckets = report.uncachedAttribution?.buckets || {};
  const driverLines = [];
  const idleMiss = buckets.idle_ttl_miss;
  if (idleMiss && idleMiss.tokens > 0) {
    driverLines.push(
      `    - idle_ttl_miss: ${idleMiss.calls} calls, ${fmtInt(idleMiss.tokens)} tok (${idleMiss.sharePct}%, ~$${fmtUsd(idleMiss.estimatedUsd)}) -- consider 1h cache TTL for >5m review pauses`
    );
  }
  driverLines.push(...formatModelSwitchDriverLines(buckets.model_or_effort_switch));
  const appendFloor = buckets.incremental_tail?.subBuckets?.provider_append_floor;
  if (appendFloor && appendFloor.tokens > 0) {
    driverLines.push(
      `    - provider_append_floor (attributed to upstream): ${appendFloor.calls} calls, ${fmtInt(appendFloor.tokens)} tok (~$${fmtUsd(appendFloor.estimatedUsd)})`
    );
  }
  driverLines.push(...formatUnexplainedPrefixResetLines(buckets.unexplained_prefix_reset));
  const compaction = buckets.compaction_rebuild;
  if (compaction && compaction.tokens > 0) {
    driverLines.push(
      `    - compaction_rebuild: ${compaction.calls} calls, ${fmtInt(compaction.tokens)} tok (${compaction.sharePct}%, ~$${fmtUsd(compaction.estimatedUsd)})`
    );
  }
  const subThresh = report.uncachedAttribution?.subThresholdSummary;
  if (subThresh && subThresh.calls > 0) {
    driverLines.push(
      `    - sub_threshold_prefix: ${subThresh.calls} turns across ${subThresh.sessions} session(s) stayed below model minCacheableTokens -- ${subThresh.guidance}`
    );
  }
  return driverLines.length > 0 ? ['', '  Uncached Drivers:', ...driverLines] : [];
}

function formatGuardrailPressureLines(report) {
  const gp = report.guardrailPressure;
  if (!gp || !(num(gp.totalFires) > 0)) return [];
  const lines = ['', `  Guardrail Pressure (${gp.totalFires} fires, from the local fire log):`];
  if (Array.isArray(gp.topRules) && gp.topRules.length > 0) {
    lines.push(
      `    Top Rules    : ${gp.topRules.map((r) => `${r.ruleId}=${r.fires} (${r.sessions} sess)`).join(', ')}`
    );
  }
  if (Array.isArray(gp.topTargets) && gp.topTargets.length > 0) {
    lines.push(`    Top Targets  : ${gp.topTargets.map((tgt) => `${tgt.target} (${tgt.fires})`).join(', ')}`);
  }
  const retries = gp.retriesAfterBlock;
  if (retries) {
    lines.push(`    Retries/Block: ${retries.count || 0}`);
    for (const ex of (retries.examples || []).slice(0, 3)) {
      lines.push(
        `      - [${ex.ruleId}] "${String(ex.blockedCommand || '').slice(0, 80)}" -> "${String(ex.retriedCommand || '').slice(0, 80)}"`
      );
    }
  }
  if (Array.isArray(gp.overrideRatesByRule) && gp.overrideRatesByRule.length > 0) {
    const budget = gp.overrideRateBudgetPct ?? 10;
    const rateSummary = gp.overrideRatesByRule
      .slice(0, 5)
      .map(
        (r) => `${r.ruleId}=${r.overrideRatePct}% (${r.overrides}/${r.fires})${r.overBudget ? ' [OVER BUDGET]' : ''}`
      )
      .join(', ');
    lines.push(`    Override Rate: ${rateSummary} (budget <${budget}%)`);
  }
  const rtClamp = gp.readClampExtraRoundTrips;
  if (rtClamp && rtClamp.clampFires > 0) {
    lines.push(
      `    Clamp Retries: ${rtClamp.extraRoundTrips}/${rtClamp.clampFires} (${rtClamp.extraRoundTripRatePct}%) extra same-file read(s) within ${rtClamp.windowCalls || 5} calls`
    );
  }
  if (Array.isArray(gp.topSessions) && gp.topSessions.length > 0) {
    lines.push(
      `    Top Sessions : ${gp.topSessions.map((s) => `${String(s.sessionId || '').slice(0, 12)}=${s.fires}`).join(', ')}`
    );
  }
  return lines;
}

function formatRecentSessionsLines(report) {
  if (!Array.isArray(report.sessions) || report.sessions.length === 0) return [];
  const lines = ['', '  Recent Sessions:'];
  for (const s of report.sessions.slice(0, 10)) {
    const title = s.sessionTitle ? ` "${s.sessionTitle.slice(0, 36)}"` : '';
    lines.push(
      `    - ${s.sessionId.slice(0, 16)} | ${s.turns} steps | ${(s.totalTokens / 1000).toFixed(1)}k tok | ${s.cacheHitPct}% hit | $${s.estimatedCostUsd.toFixed(4)}${title}`
    );
  }
  return lines;
}

/**
 * Formats an `auditClaudeSessions()` report for terminal output.
 */
export function formatAuditReport(report = {}) {
  const lines = [
    ...formatAuditHeadlineLines(report),
    ...formatAuditQuirkAndDiagnosticLines(report, GEMINI4_GAP_BANDS),
    ...formatUncachedDriversLines(report),
    ...formatGuardrailPressureLines(report),
    ...formatRecentSessionsLines(report)
  ];
  return lines.join('\n') + '\n';
}
