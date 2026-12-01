/**
 * @file src/cli/evidence.mjs
 * Opt-in, offline anonymized evidence export (`burnoff evidence export`).
 * Emits only rule IDs, fire/override counts, clamp metrics, client, and OS — zero paths, commands, or prompts.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getHomeDir } from '../config/paths.mjs';
import { loadBurnoffPolicy } from '../config/policy.mjs';
import { atomicWriteFileSync } from '../storage/atomic-io.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';
import { readFireLogEntries, summarizeGuardrailPressure } from '../storage/fire-log.mjs';
import { getSavedQuotaReceiptSummary } from '../storage/ledger.mjs';

function readPackageVersionSafe() {
  const pkgPath = path.resolve(
    path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
    '..',
    '..',
    'package.json'
  );
  if (!fs.existsSync(pkgPath)) return '2.3.0';
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (pkg?.version) return String(pkg.version);
  } catch (err) {
    noteSuppressed('cli.evidence.readPackageVersion', err);
  }
  return '2.3.0';
}

/**
 * Builds an anonymized `burnoff-evidence/v1` summary with zero paths, commands, or prompts.
 * @param {{ cwd?: string, homeDir?: string | null, days?: number, nowMs?: number, client?: string }} [options]
 */
export function buildEvidenceExport(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const explicitHomeDir = typeof options.homeDir === 'string' && options.homeDir.trim() ? options.homeDir.trim() : null;
  const homeDir = explicitHomeDir || getHomeDir();
  const windowDays = Math.max(1, Number(options.days ?? 30));
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const cutoffMs = nowMs - windowDays * 86_400_000;

  const policy = loadBurnoffPolicy(cwd);
  const allFires = readFireLogEntries(cwd, { homeDir });
  const recentFires = allFires.filter((e) => !e.ts || Number(e.ts) >= cutoffMs);
  const pressure = summarizeGuardrailPressure({ fireEntries: recentFires }) || {
    totalFires: 0,
    overrideRatesByRule: [],
    readClampExtraRoundTrips: { clampFires: 0, extraRoundTrips: 0, extraRoundTripRatePct: 0 }
  };
  const ledger = getSavedQuotaReceiptSummary({ homeDir: explicitHomeDir, nowMs });

  const rules = (pressure.overrideRatesByRule || []).map((r) => ({
    ruleId: r.ruleId,
    fires: r.fires,
    overrides: r.overrides,
    overrideRatePct: r.overrideRatePct,
    overBudget: Boolean(r.overBudget)
  }));

  return {
    ok: true,
    format: 'burnoff-evidence/v1',
    burnoffVersion: readPackageVersionSafe(),
    generatedAt: new Date(nowMs).toISOString(),
    os: process.platform,
    nodeMajor: Number(String(process.versions.node || '20').split('.')[0]),
    client: options.client || 'auto',
    preset: policy.preset || 'all',
    windowDays,
    totalFires: Number(pressure.totalFires || 0),
    rules,
    readClamp: {
      clamps: Number(pressure.readClampExtraRoundTrips?.clampFires || 0),
      extraRoundTrips: Number(pressure.readClampExtraRoundTrips?.extraRoundTrips || 0),
      extraRoundTripRatePct: Number(pressure.readClampExtraRoundTrips?.extraRoundTripRatePct || 0),
      tokensClamped: Number(ledger.burnoffAvoidedWriteTokens || 0)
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
