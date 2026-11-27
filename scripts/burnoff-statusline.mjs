#!/usr/bin/env node
/**
 * @file scripts/burnoff-statusline.mjs
 * Zero-dependency, fail-silent status-line renderer for Claude Code `settings.json` `"statusLine"`.
 * Summarizes Burnoff ledger savings + guard interventions alongside live stdin context metrics.
 */

import fs from 'node:fs';
import { readLedgerSummary } from '../src/storage/ledger.mjs';
import { isCliEntrypoint } from '../hooks/hook-io.mjs';

function formatCompactTokens(tokens = 0) {
  const n = Math.max(0, Number(tokens || 0));
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function formatUsd(usd = 0) {
  const n = Math.max(0, Number(usd || 0));
  return `$${n.toFixed(2)}`;
}

/**
 * Renders a single compact terminal status line from Claude Code stdin JSON + Burnoff ledger.
 */
export function renderBurnoffStatusLine(inputJson = {}, options = {}) {
  const payload = inputJson && typeof inputJson === 'object' ? inputJson : {};
  const cwd = options.cwd || payload.workspace?.current_dir || payload.cwd || process.cwd();
  const homeDir = options.homeDir;

  let summary = null;
  try {
    summary = readLedgerSummary({
      cwd,
      homeDir,
      windowDays: options.windowDays ?? 7,
      nowMs: options.nowMs
    });
  } catch {
    summary = null; // ignore: unreadable ledger fails silent on statusLine
  }

  const savedTokens = Number(summary?.totalSavedTokens || 0);
  const savedUsd = Number(summary?.totalSavedUSD || 0);
  const guardCount = Number(summary?.categories?.loopAndReadGuarded?.count || 0);

  const parts = [
    `burnoff`,
    `saved: ${formatCompactTokens(savedTokens)} tok (${formatUsd(savedUsd)})`,
    `guards: ${guardCount}`
  ];

  const usedPct = Number(payload.context_window?.used_percentage);
  if (Number.isFinite(usedPct) && usedPct >= 0) {
    parts.push(`ctx: ${Math.round(usedPct)}%`);
  }

  const sessionCost = Number(payload.cost?.total_cost_usd);
  if (Number.isFinite(sessionCost) && sessionCost > 0) {
    parts.push(`sess: ${formatUsd(sessionCost)}`);
  }

  const telemetryOpt = options.telemetry || payload.telemetry || payload.metrics || {};
  const ttftMs = Number(
    telemetryOpt.medianTtftMs ?? telemetryOpt.ttftMs ?? telemetryOpt.ttft_ms ?? payload.ttft_ms ?? payload.ttftMs
  );
  if (Number.isFinite(ttftMs) && ttftMs > 0) {
    const ttftLabel = ttftMs >= 1000 ? `${(ttftMs / 1000).toFixed(1)}s` : `${Math.round(ttftMs)}ms`;
    parts.push(`ttft: ${ttftLabel}`);
  }

  const tokensPerSec = Number(
    telemetryOpt.medianTokensPerSec ??
      telemetryOpt.tokensPerSec ??
      telemetryOpt.tokens_per_sec ??
      payload.tokens_per_sec ??
      payload.tokensPerSec
  );
  if (Number.isFinite(tokensPerSec) && tokensPerSec > 0) {
    parts.push(`${tokensPerSec.toFixed(1)} tok/s`);
  }

  return parts.join(' | ');
}

function readStdinSyncSafe() {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    if (!raw) return {};
    return JSON.parse(raw);
  } catch {
    return {}; // ignore: malformed or empty stdin falls back cleanly
  }
}

if (isCliEntrypoint(import.meta.url)) {
  const stdinPayload = readStdinSyncSafe();
  process.stdout.write(`${renderBurnoffStatusLine(stdinPayload)}\n`);
}

export default {
  renderBurnoffStatusLine
};
