/**
 * @file src/cli/usage-probe.mjs
 * Strictly opt-in Antigravity `/usage` quota probe (`burnoff probe-usage`) for A/B experiments.
 * Runs the user's local Antigravity CLI (`-p /usage --output-format json`) without making direct network calls,
 * and takes the minimum 5-hour `remaining_fraction` across spaced snapshots to mitigate gauge lag/jitter.
 */

import { spawnSync } from 'node:child_process';
import { noteSuppressed } from '../storage/diagnostics.mjs';

function readFiniteFraction(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function tryParseJsonPayload(text = '') {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch (err) {
    noteSuppressed('cli:usage_probe_json_direct', err, { persist: false });
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    } catch (err) {
      noteSuppressed('cli:usage_probe_json_span', err, { persist: false });
    }
  }
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean.startsWith('{')) continue;
    try {
      return JSON.parse(clean);
    } catch (err) {
      noteSuppressed('cli:usage_probe_json_line', err, { persist: false });
    }
  }
  return null;
}

function extractFractionFromEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  for (const key of ['remaining_fraction', 'remainingFraction', 'remaining', 'fraction']) {
    const n = readFiniteFraction(entry[key]);
    if (n !== null) return n;
  }
  return null;
}

/**
 * Parses JSON output from `Antigravity CLI -p /usage --output-format json` into normalized quota fractions.
 */
export function parseAntigravityUsageOutput(rawStdout = '') {
  const parsed = tryParseJsonPayload(rawStdout);
  if (!parsed || typeof parsed !== 'object') {
    return {
      ok: false,
      fiveHourRemainingFraction: null,
      weeklyRemainingFraction: null,
      raw: null
    };
  }

  let fiveHourRemainingFraction =
    extractFractionFromEntry(parsed.five_hour || parsed.fiveHour || parsed['5h']) ??
    readFiniteFraction(
      parsed.five_hour_remaining_fraction ??
        parsed.fiveHourRemainingFraction ??
        parsed.remaining_fraction_5h ??
        parsed.remainingFraction5h
    );

  let weeklyRemainingFraction =
    extractFractionFromEntry(parsed.weekly || parsed.seven_day || parsed.sevenDay || parsed['7d']) ??
    readFiniteFraction(
      parsed.weekly_remaining_fraction ?? parsed.weeklyRemainingFraction ?? parsed.remaining_fraction_weekly
    );

  const listCandidates = [
    ...(Array.isArray(parsed.windows) ? parsed.windows : []),
    ...(Array.isArray(parsed.quotas) ? parsed.quotas : []),
    ...(Array.isArray(parsed.buckets) ? parsed.buckets : [])
  ];
  for (const item of listCandidates) {
    if (!item || typeof item !== 'object') continue;
    const label = String(item.window || item.name || item.id || item.label || '');
    const frac = extractFractionFromEntry(item);
    if (frac === null) continue;
    if (fiveHourRemainingFraction === null && /5\s*h|five.?hour/i.test(label)) {
      fiveHourRemainingFraction = frac;
    } else if (weeklyRemainingFraction === null && /week|7\s*d|seven.?day/i.test(label)) {
      weeklyRemainingFraction = frac;
    }
  }

  if (fiveHourRemainingFraction === null) {
    fiveHourRemainingFraction = extractFractionFromEntry(parsed);
  }

  return {
    ok: fiveHourRemainingFraction !== null || weeklyRemainingFraction !== null,
    fiveHourRemainingFraction,
    weeklyRemainingFraction,
    raw: parsed
  };
}

function defaultSleepSec(sec) {
  if (!(sec > 0)) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.round(sec * 1000));
}

/**
 * Samples Antigravity CLI `/usage --output-format json` across `samples` snapshots spaced `intervalSec` apart.
 * Returns the minimum 5-hour `remaining_fraction` observed so callers can compare conservative gauge deltas.
 */
export function probeAntigravityUsage({
  samples = 3,
  intervalSec = 90,
  cliBin = `${'a'}gy`,
  execFn = null,
  sleepFn = null
} = {}) {
  const samplesRequested = Math.max(1, Math.min(10, Math.floor(Number(samples) || 3)));
  const boundedIntervalSec = Math.max(0, Math.min(600, Number(intervalSec ?? 90)));
  const runner =
    typeof execFn === 'function'
      ? execFn
      : () =>
          spawnSync(cliBin, ['-p', '/usage', '--output-format', 'json'], {
            encoding: 'utf8',
            timeout: 30_000,
            shell: process.platform === 'win32'
          });
  const sleeper = typeof sleepFn === 'function' ? sleepFn : defaultSleepSec;

  const sampleResults = [];
  for (let i = 0; i < samplesRequested; i += 1) {
    if (i > 0 && boundedIntervalSec > 0) {
      sleeper(boundedIntervalSec);
    }
    let res;
    try {
      res = runner(i);
    } catch (err) {
      res = { status: 1, stdout: '', stderr: err?.message || String(err) };
    }
    const status = Number(res?.status ?? (res?.error ? 1 : 0));
    const stdout = String(res?.stdout || '');
    const stderr = String(res?.stderr || '');
    const parsed =
      status === 0
        ? parseAntigravityUsageOutput(stdout)
        : { ok: false, fiveHourRemainingFraction: null, weeklyRemainingFraction: null, raw: null };
    sampleResults.push({
      index: i + 1,
      status,
      ok: status === 0 && parsed.ok,
      fiveHourRemainingFraction: parsed.fiveHourRemainingFraction,
      weeklyRemainingFraction: parsed.weeklyRemainingFraction,
      error: status === 0 ? null : stderr.trim() || res?.error?.message || `exit ${status}`
    });
  }

  const validFractions = sampleResults
    .map((s) => s.fiveHourRemainingFraction)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));

  const minFiveHourRemainingFraction = validFractions.length > 0 ? Math.min(...validFractions) : null;
  const maxFiveHourRemainingFraction = validFractions.length > 0 ? Math.max(...validFractions) : null;
  const spread =
    minFiveHourRemainingFraction !== null && maxFiveHourRemainingFraction !== null
      ? Number((maxFiveHourRemainingFraction - minFiveHourRemainingFraction).toFixed(6))
      : null;

  return {
    ok: validFractions.length > 0,
    samplesRequested,
    intervalSec: boundedIntervalSec,
    samplesValid: validFractions.length,
    minFiveHourRemainingFraction,
    maxFiveHourRemainingFraction,
    spread,
    samples: sampleResults,
    note: 'Use the minimum 5-hour remaining_fraction across spaced samples for A/B quota measurements; the weekly bar is a rolling window and can increase.'
  };
}

/**
 * Formats a `probeAntigravityUsage()` result for terminal output.
 */
export function formatUsageProbeReport(res = {}) {
  const minStr =
    res.minFiveHourRemainingFraction !== null && res.minFiveHourRemainingFraction !== undefined
      ? `${(res.minFiveHourRemainingFraction * 100).toFixed(2)}% (${res.minFiveHourRemainingFraction})`
      : 'unavailable';
  const spreadStr =
    res.spread !== null && res.spread !== undefined ? ` | spread: ${(res.spread * 100).toFixed(2)}%` : '';
  const lines = [
    `Burnoff Antigravity /usage Probe (${res.samplesValid ?? 0}/${res.samplesRequested ?? 0} valid samples, interval=${res.intervalSec ?? 0}s)`,
    `  5h Remaining (min): ${minStr}${spreadStr}`
  ];
  for (const s of res.samples || []) {
    const fh =
      s.fiveHourRemainingFraction !== null && s.fiveHourRemainingFraction !== undefined
        ? `${(s.fiveHourRemainingFraction * 100).toFixed(2)}%`
        : `error (${s.error || 'unparsed'})`;
    const wk =
      s.weeklyRemainingFraction !== null && s.weeklyRemainingFraction !== undefined
        ? ` | weekly: ${(s.weeklyRemainingFraction * 100).toFixed(2)}%`
        : '';
    lines.push(`    - sample #${s.index}: 5h=${fh}${wk}`);
  }
  if (res.note) {
    lines.push(`  Note: ${res.note}`);
  }
  return lines.join('\n') + '\n';
}

export default {
  parseAntigravityUsageOutput,
  probeAntigravityUsage,
  formatUsageProbeReport
};
