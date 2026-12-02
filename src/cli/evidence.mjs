/**
 * @file src/cli/evidence.mjs
 * Opt-in, offline anonymized evidence export (`burnoff evidence export`).
 * Emits only rule IDs, fire/override counts, clamp metrics, client, and OS — zero paths, commands, or prompts.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHomeDir } from '../config/paths.mjs';
import { loadBurnoffPolicy } from '../config/policy.mjs';
import { atomicWriteFileSync } from '../storage/atomic-io.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';
import { readFireLogEntries, summarizeGuardrailPressure } from '../storage/fire-log.mjs';
import { getSavedQuotaReceiptSummary } from '../storage/ledger.mjs';
import { discoverClaudeCodeSessions, parseTranscriptIncremental } from '../storage/jsonl-parser.mjs';
import { discoverAntigravityTranscripts, parseAntigravityTranscript } from '../storage/antigravity-parser.mjs';

function readPackageVersionSafe() {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg?.version) return String(pkg.version);
    }
  } catch (err) {
    noteSuppressed('cli.evidence.readPackageVersion', err);
  }
  return '3.0.0';
}

function collectToolCallsForSessionIds(sessionIds, { cwd, homeDir, cutoffMs }) {
  const map = new Map();
  if (!sessionIds || sessionIds.size === 0) return map;

  const extractCallsFromSteps = (steps = []) => {
    const out = [];
    for (const st of steps) {
      const ts = st?.createdAt || null;
      for (const tc of st?.toolCalls || []) {
        if (!tc?.name) continue;
        const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
        out.push({
          ts,
          tool: tc.name,
          command: String(args.command || args.CommandLine || args.cmd || ''),
          filePath: String(
            args.file_path || args.filePath || args.notebook_path || args.path || args.Path || args.TargetFile || ''
          )
        });
      }
    }
    return out;
  };

  try {
    for (const s of discoverClaudeCodeSessions(homeDir, { cwd })) {
      if (s.mtimeMs && Number(s.mtimeMs) < cutoffMs) continue;
      const sid = String(s.sessionId || '');
      if (!sid || !sessionIds.has(sid)) continue;
      const parsed = parseTranscriptIncremental(s.filePath, { homeDir, readOnly: true });
      map.set(sid, extractCallsFromSteps(parsed?.steps || []));
    }
  } catch (err) {
    noteSuppressed('cli.evidence.discoverClaudeCalls', err);
  }

  try {
    for (const s of discoverAntigravityTranscripts({ homeDir, cwd })) {
      if (s.mtimeMs && Number(s.mtimeMs) < cutoffMs) continue;
      const sid = String(s.sessionId || '');
      if (!sid || !sessionIds.has(sid)) continue;
      const parsed = parseAntigravityTranscript(s.filePath);
      map.set(sid, extractCallsFromSteps(parsed?.steps || []));
    }
  } catch (err) {
    noteSuppressed('cli.evidence.discoverAntigravityCalls', err);
  }

  return map;
}

function summarizeWindowedReadClampTokens(ledgerSummary, { cwd, cutoffMs, nowMs }) {
  const absCwd = path.resolve(cwd).toLowerCase();
  const clampCats = new Set(['BOUNDED_READ_ENFORCED', 'READ_CLAMPED']);
  let tokensClamped = 0;
  let avoidedWriteTokens = 0;

  for (const e of ledgerSummary?.entries || []) {
    if (!e || typeof e !== 'object') continue;
    const rawTs = e.timestamp ?? e.ts;
    const ts = typeof rawTs === 'number' ? rawTs : Number(rawTs) || Date.parse(String(rawTs || ''));
    if (!Number.isFinite(ts) || ts < cutoffMs || ts > nowMs) continue;
    if (typeof e.cwd === 'string' && e.cwd.trim()) {
      if (path.resolve(e.cwd).toLowerCase() !== absCwd) continue;
    }
    const cat = String(e.category || '').toUpperCase();
    const tok = Math.max(0, Number(e.savedTokens || 0));
    if (e.ledgerBucket === 'avoided_write' || cat === 'BOUNDED_READ_ENFORCED' || cat === 'READ_CLAMPED') {
      avoidedWriteTokens += tok;
      if (clampCats.has(cat)) tokensClamped += tok;
    }
  }
  return { tokensClamped, avoidedWriteTokens };
}

function resolveDetectedClient(rawClient, recentFires = []) {
  if (rawClient && rawClient !== 'auto') return rawClient;
  const tools = new Set(recentFires.map((e) => String(e?.tool || '')).filter(Boolean));
  const hasAg = [...tools].some((t) => /^(?:run_command|read_file|view_file|write_to_file|edit_file)$/i.test(t));
  const hasClaude = [...tools].some((t) => /^(?:Bash|Read|Edit|Write|MultiEdit)$/i.test(t));
  if (hasAg && hasClaude) return 'mixed';
  if (hasAg) return 'antigravity';
  if (hasClaude) return 'claude-code';
  return 'auto';
}

/**
 * Builds an anonymized `burnoff-evidence/v1` summary with zero paths, commands, or prompts.
 * @param {{ cwd?: string, homeDir?: string | null, days?: number, nowMs?: number, client?: string, sessionToolCallsBySession?: Map<string, any[]> }} [options]
 */
export function buildEvidenceExport(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const explicitHomeDir = typeof options.homeDir === 'string' && options.homeDir.trim() ? options.homeDir.trim() : null;
  const homeDir = explicitHomeDir || getHomeDir();
  const rawDays = Number(options.days ?? 30);
  const windowDays = Number.isFinite(rawDays) && rawDays > 0 ? Math.max(1, Math.floor(rawDays)) : 30;
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const cutoffMs = nowMs - windowDays * 86_400_000;

  const policy = loadBurnoffPolicy(cwd);
  const allFires = readFireLogEntries(cwd, { homeDir });
  const recentFires = allFires.filter((e) => {
    const ts = Number(e?.ts);
    return Number.isFinite(ts) && ts >= cutoffMs && ts <= nowMs;
  });

  const fireSessionIds = new Set(recentFires.map((e) => String(e.sessionId || '')).filter(Boolean));
  const sessionToolCallsBySession =
    options.sessionToolCallsBySession instanceof Map
      ? options.sessionToolCallsBySession
      : collectToolCallsForSessionIds(fireSessionIds, { cwd, homeDir, cutoffMs });

  const pressure = summarizeGuardrailPressure({ fireEntries: recentFires, sessionToolCallsBySession }) || {
    totalFires: 0,
    overrideRatesByRule: [],
    readClampExtraRoundTrips: { clampFires: 0, extraRoundTrips: 0, extraRoundTripRatePct: 0 }
  };

  const actionCountsByRule = new Map();
  for (const e of recentFires) {
    if (!e?.ruleId || e.action === 'override') continue;
    const rid = String(e.ruleId);
    const cur = actionCountsByRule.get(rid) || { block: 0, ask: 0, clamp: 0, advisory: 0 };
    const act = String(e.action || 'advisory').toLowerCase();
    if (act in cur) cur[act] += 1;
    actionCountsByRule.set(rid, cur);
  }

  const ledger = getSavedQuotaReceiptSummary({ homeDir: explicitHomeDir, nowMs });
  const windowedLedger = summarizeWindowedReadClampTokens(ledger, { cwd, cutoffMs, nowMs });

  const rules = (pressure.overrideRatesByRule || []).map((r) => {
    const actions = actionCountsByRule.get(r.ruleId) || { block: 0, ask: 0, clamp: 0, advisory: 0 };
    return {
      ruleId: r.ruleId,
      fires: r.fires,
      actions,
      explicitOverrides: r.explicitOverrides ?? 0,
      retryOverrides: r.retryOverrides ?? 0,
      overrides: r.overrides,
      overrideRatePct: r.overrideRatePct,
      overBudget: Boolean(r.overBudget)
    };
  });

  return {
    ok: true,
    format: 'burnoff-evidence/v1',
    burnoffVersion: readPackageVersionSafe(),
    generatedAt: new Date(nowMs).toISOString(),
    os: process.platform,
    nodeMajor: Number(String(process.versions.node || '20').split('.')[0]),
    client: resolveDetectedClient(options.client, recentFires),
    preset: policy.preset || 'all',
    windowDays,
    sessionsEvaluated: fireSessionIds.size,
    totalFires: Number(pressure.totalFires || 0),
    rules,
    readClamp: {
      clamps: Number(pressure.readClampExtraRoundTrips?.clampFires || 0),
      extraRoundTrips: Number(pressure.readClampExtraRoundTrips?.extraRoundTrips || 0),
      extraRoundTripRatePct: Number(pressure.readClampExtraRoundTrips?.extraRoundTripRatePct || 0),
      extraRoundTripsMeasured: sessionToolCallsBySession.size > 0,
      tokensClamped: windowedLedger.tokensClamped,
      avoidedWriteTokens: windowedLedger.avoidedWriteTokens
    },
    privacy: {
      zeroNetwork: true,
      zeroPaths: true,
      zeroCommands: true,
      zeroPrompts: true
    }
  };
}

/**
 * Generates and optionally writes the anonymized evidence file atomically.
 */
export function writeEvidenceExport(options = {}) {
  const payload = buildEvidenceExport(options);
  if (options.outPath) {
    const absOut = path.resolve(options.cwd || process.cwd(), options.outPath);
    atomicWriteFileSync(absOut, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8' });
    return { ...payload, writtenPath: absOut };
  }
  return payload;
}
