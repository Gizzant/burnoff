#!/usr/bin/env node
/**
 * @file bin/burnoff.mjs
 * Single CLI entrypoint for Burnoff (`burnoff`).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { suppressSqliteExperimentalWarning, ensureSupportedNodeVersion } from '../src/config/paths.mjs';
import { isCliEntrypoint } from '../hooks/hook-io.mjs';
import { atomicWriteFileSync } from '../src/storage/atomic-io.mjs';
import { noteSuppressed } from '../src/storage/diagnostics.mjs';

suppressSqliteExperimentalWarning();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(__dirname, '..');

function getPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'));
    if (pkg?.version) return String(pkg.version);
  } catch (err) {
    noteSuppressed('cli:bin_read_package_version', err);
  }
  return '2.5.0';
}

const BOOLEAN_FLAGS = new Set([
  'json',
  'dry-run',
  'gc',
  'strict',
  'github-annotations',
  'markdown',
  'startup',
  'ci',
  'list',
  'clear',
  'foreground',
  'skip-daemon',
  'no-statusline',
  'global',
  'force',
  'once',
  'no-block',
  'exclude-upstream-bugs',
  'format-report',
  'latest',
  'open',
  'anonymize',
  'http',
  'introspect-mcp',
  'fix',
  'diff',
  'no-cache',
  'help',
  'version'
]);

const STRING_FLAGS = new Set(['scope', 'grant', 'target', 'nonce', 'daily-tokens']);

const PARSE_ARGS_OPTIONS = /** @type {import('node:util').ParseArgsOptionsConfig} */ (
  Object.fromEntries([
    ...Array.from(BOOLEAN_FLAGS, (name) => {
      if (name === 'help') return [name, { type: 'boolean', short: 'h' }];
      if (name === 'version') return [name, { type: 'boolean', short: 'v' }];
      return [name, { type: 'boolean' }];
    }),
    ...Array.from(STRING_FLAGS, (name) => [name, { type: 'string' }])
  ])
);

function coerceInlineBooleanFlag(value) {
  const s = String(value ?? '')
    .trim()
    .toLowerCase();
  return !(s === 'false' || s === '0' || s === 'no');
}

function parseCliArgs(argv = []) {
  const normalized = argv.map((a) => String(a ?? ''));
  const { tokens } = parseArgs({
    args: normalized,
    options: PARSE_ARGS_OPTIONS,
    strict: false,
    allowPositionals: true,
    tokens: true
  });
  const positionals = [];
  const flags = {};
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === 'option-terminator') {
      const trailing = /** @type {any[]} */ (tokens.slice(i + 1)).map((t) => String(t.value ?? t.rawName ?? ''));
      positionals.push(...trailing);
      flags.__rest = trailing;
      break;
    }
    if (tok.kind === 'positional') {
      positionals.push(tok.value);
      continue;
    }
    if (tok.kind === 'option') {
      if (BOOLEAN_FLAGS.has(tok.name)) {
        flags[tok.name] = tok.inlineValue ? coerceInlineBooleanFlag(tok.value) : true;
      } else if (tok.inlineValue || tok.value !== undefined) {
        flags[tok.name] = tok.value ?? true;
      } else {
        const next = tokens[i + 1];
        if (!STRING_FLAGS.has(tok.name) && next && next.kind === 'positional') {
          flags[tok.name] = next.value;
          i += 1;
        } else {
          flags[tok.name] = true;
        }
      }
    }
  }
  return { positionals, flags };
}

function writeOut(text, outPath, stream = process.stdout) {
  const str = String(text ?? '');
  if (outPath && typeof outPath === 'string') {
    atomicWriteFileSync(path.resolve(outPath), str, { encoding: 'utf8' });
    return;
  }
  stream.write(str);
}

function formatHelp() {
  return [
    `burnoff v${getPackageVersion()} — Loop & thrash breakers, bounded file-read clamps, prompt-cache forensics, and startup-config lint for Claude Code & Google Antigravity`,
    '',
    'Usage:',
    '  burnoff <command> [options]',
    '',
    'Commands:',
    '  preview [--days 7] [--client auto|claude|antigravity|both] [--json]  3s read-only preview receipt (default)',
    '  init [--client claude|antigravity|both|auto] [--preset core|all] [--safety] [--daily-tokens <N>] [--max-session-usd <N>] [--max-session-tokens <N>] [--max-daily-usd <N>] [--max-daily-tokens <N>] [--global] [--force] [--no-statusline] [--dry-run] [--cwd <dir>]  Install Burnoff hooks & statusline',
    '  uninstall [--client claude|antigravity|both|auto] [--global] [--dry-run] [--cwd <dir>]  Remove Burnoff hooks',
    '  doctor [--gc] [--format-report] [--json]   Run diagnostics or emit value-stripped format-drift report',
    '  audit [--startup [--ci] [--strict] [--github-annotations] [--introspect-mcp] [--fix] [--diff] [--dry-run] [--claude-version <semver>]] [--client auto|claude|antigravity|both] [--session <file>] [--otel <path>] [--json]  Audit transcripts or Turn-0 config',
    '  replay <transcript> [--preset core|all] [--corpus-export <dir>] [--limit 20] [--json]  Replay a recorded session offline and verify cache forensics',
    '  evidence export [--days 30] [--out <file>] [--json]  Export anonymized fire/override/clamp evidence locally',
    '  probe-usage [--samples 3] [--interval-sec 90] [--json]  Opt-in Antigravity /usage 5h quota sampler for A/B checks',
    '  pause [15m|1h|status|off] [--client claude|antigravity|both|auto] [--json]  Soft-pause ask gates & read clamps (safety backstop stays active)',
    '  mode [off|coach|auto|status] [--clear] [--client claude|antigravity|both|auto] [--json]  Get or set workspace mode dial',
    '  tips [--session <id>] [--json] [--cwd <dir>]  List Coach tips in plain words',
    '  report [<transcript>|--session <id>|--latest] [--out <file>] [--open] [--json] [--anonymize] [--target file|panel] [--nonce <32hex>]  Write local HTML session report',
    '  allow [DET-ID|slug|*] [--scope <substr>] [--ttl <dur>|--minutes <N>] [--list|--clear] | -- <cmd...>  Scoped ask override or direct command run (aliases: allow-once, snooze, bypass)',
    '  hook <pre|post|session|prompt>            Run a hook handler on stdin JSON (for smoke tests & shims)',
    '  pr-cost [--base main] [--source self-reported|provider-reported|ci-generated] [--provider-usage <file>] [--write-summary [file]] [--summary <file>] [--json|--markdown]  Build PR spend report',
    '  export [--since <7d|ISO-date|sha>] [--base <ref>] [--format json|csv] [--out <file>]  Export PR attribution JSON/CSV',
    '  ci-gate [--strict] [--source ...] [--summary <file>] [--github-annotations]  Evaluate .burnoff.yaml PR spend policy (advisory by default)',
    '  team-digest [--days 7] [--json]           Generate 5-line Engineering Manager spend & savings digest',
    '  search <turnId> [keyword]                 Query archived FTS5 tool outputs (requires Node >= 22.13)',
    '  daemon <start|stop|status> [--foreground] Manage warm workspace-scoped IPC daemon',
    '',
    'Options:',
    '  -h, --help                                Show this help message',
    '  -v, --version                             Print Burnoff version',
    ''
  ].join('\n');
}

async function handleInit(flags, io) {
  const { initBurnoff } = await import('../src/cli/init.mjs');
  const res = initBurnoff({
    cwd: flags.cwd || process.cwd(),
    homeDir: flags.home || undefined,
    client: typeof flags.client === 'string' ? flags.client : 'auto',
    global: Boolean(flags.global),
    force: Boolean(flags.force),
    noStatusline: Boolean(flags['no-statusline']),
    dryRun: Boolean(flags['dry-run']),
    ...(typeof flags.mode === 'string' ? { mode: flags.mode } : {}),
    ...(typeof flags.preset === 'string' ? { preset: flags.preset } : {}),
    ...(typeof flags.transport === 'string' ? { transport: flags.transport } : {}),
    ...(flags['http-port'] !== undefined ? { httpPort: Number(flags['http-port']) } : {}),
    ...(flags.safety !== undefined ? { safety: flags.safety === true ? 'on' : String(flags.safety) } : {}),
    ...(flags['max-session-usd'] !== undefined ? { maxSessionUsd: Number(flags['max-session-usd']) } : {}),
    ...(flags['max-session-tokens'] !== undefined ? { maxSessionTokens: Number(flags['max-session-tokens']) } : {}),
    ...(flags['max-daily-usd'] !== undefined ? { maxDailyUsd: Number(flags['max-daily-usd']) } : {}),
    ...(flags['max-daily-tokens'] !== undefined ? { maxDailyTokens: Number(flags['max-daily-tokens']) } : {}),
    ...(flags['daily-tokens'] !== undefined ? { dailyTokens: Number(flags['daily-tokens']) } : {})
  });
  if (!res.ok) {
    if (flags.json) {
      io.stdout.write(JSON.stringify(res, null, 2) + '\n');
    } else {
      io.stderr.write(`Burnoff init error: ${res.message || res.error || 'failed'}\n`);
    }
    return 1;
  }
  if (flags.json) {
    io.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else {
    const targets = [];
    if (res.clients?.includes('claude')) targets.push(res.settingsPath);
    if (res.clients?.includes('antigravity') && res.antigravityHooksPath) {
      targets.push(res.antigravityHooksPath);
    }
    io.stdout.write(
      `Burnoff hooks ${res.dryRun ? '[DRY RUN] ' : ''}installed in ${targets.join(' and ')}\n` +
        (res.transport === 'http' && res.httpPort
          ? `  transport: http (http://127.0.0.1:${res.httpPort}, PreToolUse onFailure=block)\n`
          : '') +
        (Array.isArray(res.backups) && res.backups.length > 0
          ? res.backups.map((b) => `  backup: ${b}\n`).join('')
          : '') +
        (res.statusLineWired ? '  statusLine: wired (burnoff-statusline.mjs)\n' : '') +
        `  mode: ${res.mode || 'coach'}${res.policyPath ? '' : ' (default; switch with "burnoff mode off|coach|auto")'}\n` +
        (res.budgetSnippet
          ? `  Existing policy file left unchanged. Add these lines to set a daily token budget:\n    ${res.budgetSnippet.replace('\n', '\n    ')}\n`
          : '') +
        (res.excludePath ? `  git exclude: ${res.excludePath}\n` : '') +
        (Array.isArray(res.warnings) && res.warnings.length > 0
          ? res.warnings.map((w) => `  warning: ${w}\n`).join('')
          : '')
    );
  }
  return 0;
}

async function handleUninstall(flags, io) {
  const { uninstallBurnoff } = await import('../src/cli/init.mjs');
  /** @type {any} */
  const res = uninstallBurnoff({
    cwd: flags.cwd || process.cwd(),
    homeDir: flags.home || undefined,
    client: typeof flags.client === 'string' ? flags.client : undefined,
    global: Boolean(flags.global),
    dryRun: Boolean(flags['dry-run'])
  });
  if (!res.ok) {
    if (flags.json) {
      io.stdout.write(JSON.stringify(res, null, 2) + '\n');
    } else {
      io.stderr.write(`Burnoff uninstall error: ${res.message || res.error || 'failed'}\n`);
    }
    return 1;
  }
  if (flags.json) {
    io.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else {
    const targets = [];
    if (res.clients?.includes('claude')) targets.push(res.settingsPath);
    if (res.clients?.includes('antigravity') && res.antigravityHooksPath) {
      targets.push(res.antigravityHooksPath);
    }
    io.stdout.write(
      `Burnoff hooks ${res.dryRun ? '[DRY RUN] ' : ''}removed from ${targets.join(' and ')}\n` +
        (Array.isArray(res.backups) && res.backups.length > 0
          ? res.backups.map((b) => `  backup: ${b}\n`).join('')
          : '')
    );
  }
  return 0;
}

async function handleDoctor(flags, io) {
  if (flags['format-report']) {
    const { buildDoctorFormatReport, formatDoctorFormatReportText } = await import('../src/cli/format-report.mjs');
    const driftReport = buildDoctorFormatReport({
      cwd: flags.cwd || process.cwd(),
      homeDir: flags.home || undefined,
      limit: flags.limit ? Number(flags.limit) : undefined
    });
    const text = flags.json ? JSON.stringify(driftReport, null, 2) + '\n' : formatDoctorFormatReportText(driftReport);
    writeOut(text, flags.out, io.stdout);
    return 0;
  }
  const { runDoctor, formatDoctorReport } = await import('../src/cli/doctor.mjs');
  const report = await runDoctor({
    cwd: flags.cwd || process.cwd(),
    homeDir: flags.home || undefined,
    gc: Boolean(flags.gc),
    skipDaemonCheck: Boolean(flags['skip-daemon'])
  });
  const text = flags.json ? JSON.stringify(report, null, 2) + '\n' : formatDoctorReport(report);
  writeOut(text, flags.out, io.stdout);
  return report.ok ? 0 : 1;
}

async function handleAudit(flags, io) {
  const clientOpt = typeof flags.client === 'string' ? flags.client : 'auto';
  if (flags.startup) {
    const {
      runStartupAuditAsync,
      formatStartupAuditReport,
      evaluateStartupAuditCi,
      planStartupAuditFixes,
      applyStartupAuditFixes,
      formatStartupAuditFixReport
    } = await import('../src/cli/startup-audit.mjs');
    const cwd = flags.cwd || process.cwd();
    const isCi = Boolean(flags.ci);
    const report = await runStartupAuditAsync({
      cwd,
      homeDir: flags.home || undefined,
      days: flags.days ? Number(flags.days) : 7,
      client: clientOpt,
      ci: isCi,
      repoOnly: isCi,
      introspectMcp: Boolean(flags['introspect-mcp']),
      noIntrospectCache: Boolean(flags['no-cache']),
      claudeCodeVersion: typeof flags['claude-version'] === 'string' ? flags['claude-version'] : null,
      stderrStream: io.stderr
    });
    if (!report?.ok) {
      if (flags.json) {
        writeOut(JSON.stringify(report, null, 2) + '\n', flags.out, io.stdout);
      } else {
        io.stderr.write(`Burnoff startup audit error: ${report?.error || 'failed'}\n`);
      }
      return 1;
    }

    let autoFixSection = '';
    if (flags.fix || flags.diff) {
      const fixPlan = planStartupAuditFixes(report, { cwd });
      const applyChanges = Boolean(flags.fix) && !flags['dry-run'] && !flags.diff;
      const applyResult = applyStartupAuditFixes(fixPlan, { dryRun: !applyChanges });
      report.autoFix = { plan: fixPlan, applyResult };
      autoFixSection = '\n' + formatStartupAuditFixReport(fixPlan, applyResult);
    }

    if (isCi) {
      const ciResult = evaluateStartupAuditCi(report, {
        strict: Boolean(flags.strict),
        cwd
      });
      report.ci = ciResult;
      if (flags['github-annotations'] && Array.isArray(ciResult.annotations)) {
        for (const line of ciResult.annotations) {
          io.stdout.write(`${line}\n`);
        }
      }
      const text = flags.json
        ? JSON.stringify(report, null, 2) + '\n'
        : `${formatStartupAuditReport(report)}${autoFixSection}CI Verdict: ${ciResult.verdict} (errors=${ciResult.errorCount}, warnings=${ciResult.warnCount}, strict=${ciResult.strict})\n`;
      writeOut(text, flags.out, io.stdout);
      return ciResult.exitCode;
    }
    const text = flags.json
      ? JSON.stringify(report, null, 2) + '\n'
      : `${formatStartupAuditReport(report)}${autoFixSection}`;
    writeOut(text, flags.out, io.stdout);
    return 0;
  }
  const { auditClaudeSessions, formatAuditReport } = await import('../src/cli/audit.mjs');
  const report = auditClaudeSessions({
    cwd: flags.cwd || process.cwd(),
    homeDir: flags.home || undefined,
    client: clientOpt,
    sessionPath: typeof flags.session === 'string' ? flags.session : undefined,
    otelPath: typeof flags.otel === 'string' ? flags.otel : undefined,
    tailBytes: flags['tail-bytes'] !== undefined ? Number(flags['tail-bytes']) : undefined,
    limit: flags.limit ? Number(flags.limit) : undefined
  });
  const text = flags.json ? JSON.stringify(report, null, 2) + '\n' : formatAuditReport(report);
  writeOut(text, flags.out, io.stdout);
  return 0;
}

async function handlePrCost(flags, io) {
  const { buildPrCostAttribution, formatPrAttributionMarkdown, writePrSummary } = await import('../src/ci/pr-cost.mjs');
  const cwd = flags.cwd || process.cwd();
  const report = buildPrCostAttribution({
    cwd,
    homeDir: flags.home || undefined,
    client: typeof flags.client === 'string' ? flags.client : 'auto',
    base: typeof flags.base === 'string' ? flags.base : 'main',
    head: typeof flags.head === 'string' ? flags.head : 'HEAD',
    wasteRatioBasis: typeof flags['waste-basis'] === 'string' ? flags['waste-basis'] : undefined,
    excludeUpstreamBugHeuristics: flags['exclude-upstream-bugs'] ? true : undefined,
    providerUsagePath: typeof flags['provider-usage'] === 'string' ? flags['provider-usage'] : undefined,
    summaryPath: typeof flags.summary === 'string' ? flags.summary : undefined,
    source: typeof flags.source === 'string' ? flags.source : undefined,
    tailBytes: flags['tail-bytes'] !== undefined ? Number(flags['tail-bytes']) : undefined,
    expectedHeadSha:
      typeof flags['expected-head-sha'] === 'string' && flags['expected-head-sha'].trim()
        ? flags['expected-head-sha'].trim()
        : undefined
  });
  if (!report.ok) {
    io.stderr.write(`Burnoff pr-cost error: ${report.error || 'failed'}\n`);
    return 1;
  }

  let outputReport = report;
  let writtenNote = '';
  if (flags['write-summary']) {
    const written = writePrSummary(report, {
      cwd,
      outPath: typeof flags['write-summary'] === 'string' ? flags['write-summary'] : undefined
    });
    if (!written.ok) {
      io.stderr.write(`Burnoff pr-cost summary error: ${written.error || 'failed'}\n`);
      return 1;
    }
    if (flags.json) {
      outputReport = {
        ...report,
        summaryWritten: {
          format: written.format,
          path: written.relativePath,
          headSha: written.headSha,
          digest: written.digest,
          redactedCount: written.redactedCount
        }
      };
    } else {
      writtenNote = `\n> Exported zero-secret PR summary: \`${written.relativePath}\` (\`sha256:${written.digest.slice(0, 12)}\`)\n`;
    }
  }

  const text = flags.json
    ? JSON.stringify(outputReport, null, 2) + '\n'
    : formatPrAttributionMarkdown(report) + writtenNote;
  writeOut(text, flags.out, io.stdout);
  return 0;
}

async function handleExport(flags, io) {
  const { buildPrCostAttribution, formatPrAttributionCsv } = await import('../src/ci/pr-cost.mjs');
  const format = typeof flags.format === 'string' ? flags.format.trim().toLowerCase() : 'json';
  if (format !== 'json' && format !== 'csv') {
    io.stderr.write(`Burnoff export error: unsupported --format "${format}" (expected json or csv)\n`);
    return 1;
  }
  for (const name of ['since', 'base']) {
    if (flags[name] !== undefined && typeof flags[name] !== 'string') {
      io.stderr.write(`Burnoff export error: --${name} requires a value\n`);
      return 1;
    }
  }
  const since = typeof flags.since === 'string' ? flags.since : undefined;
  const base = typeof flags.base === 'string' ? flags.base : undefined;
  const report = buildPrCostAttribution({
    cwd: flags.cwd || process.cwd(),
    homeDir: flags.home || undefined,
    client: typeof flags.client === 'string' ? flags.client : 'auto',
    base: base || 'main',
    since,
    head: typeof flags.head === 'string' ? flags.head : 'HEAD',
    // An explicit window or base must never silently fall back to the most recent 100 commits.
    fallbackToRecent: !since && !base,
    providerUsagePath: typeof flags['provider-usage'] === 'string' ? flags['provider-usage'] : undefined
  });
  if (!report.ok) {
    io.stderr.write(`Burnoff export error: ${report.error || 'failed'}\n`);
    return 1;
  }
  const text = format === 'csv' ? formatPrAttributionCsv(report) : JSON.stringify(report, null, 2) + '\n';
  writeOut(text, flags.out, io.stdout);
  return 0;
}

async function handleCiGate(flags, io) {
  const { evaluateCiBudgetGate, formatCiGateMarkdown } = await import('../src/ci/ci-gate.mjs');
  for (const strFlag of [
    'base',
    'head',
    'input',
    'summary',
    'waste-basis',
    'provider-usage',
    'quota-gate-mode',
    'source'
  ]) {
    if (flags[strFlag] !== undefined && typeof flags[strFlag] !== 'string') {
      io.stderr.write(`Burnoff ci-gate error: --${strFlag} requires a value\n`);
      return 1;
    }
  }
  let maxPrQuotaUnits;
  if (flags['max-pr-quota-units'] !== undefined) {
    const parsedQuota = Number(flags['max-pr-quota-units']);
    if (!Number.isFinite(parsedQuota) || parsedQuota < 0) {
      io.stderr.write(`Burnoff ci-gate error: --max-pr-quota-units must be a finite non-negative number\n`);
      return 1;
    }
    maxPrQuotaUnits = parsedQuota;
  }
  const result = evaluateCiBudgetGate({
    cwd: flags.cwd || process.cwd(),
    homeDir: flags.home || undefined,
    base: typeof flags.base === 'string' ? flags.base : 'main',
    head: typeof flags.head === 'string' ? flags.head : 'HEAD',
    inputPath: typeof flags.input === 'string' ? flags.input : undefined,
    summaryPath: typeof flags.summary === 'string' ? flags.summary : undefined,
    wasteRatioBasis: typeof flags['waste-basis'] === 'string' ? flags['waste-basis'] : undefined,
    excludeUpstreamBugHeuristics: flags['exclude-upstream-bugs'] ? true : undefined,
    providerUsagePath: typeof flags['provider-usage'] === 'string' ? flags['provider-usage'] : undefined,
    source: typeof flags.source === 'string' ? flags.source : undefined,
    maxPrQuotaUnits,
    quotaGateMode: typeof flags['quota-gate-mode'] === 'string' ? flags['quota-gate-mode'] : undefined,
    strict: Boolean(flags.strict)
  });
  if (result.verdict === 'ERROR') {
    io.stderr.write(`Burnoff ci-gate error: ${result.error || 'failed'}\n`);
    return 1;
  }
  if (flags['github-annotations'] && Array.isArray(result.annotations)) {
    for (const line of result.annotations) {
      io.stdout.write(`${line}\n`);
    }
  }
  const text = flags.json ? JSON.stringify(result, null, 2) + '\n' : formatCiGateMarkdown(result);
  writeOut(text, flags.out, io.stdout);
  return result.exitCode;
}

async function handleTeamDigest(flags, io) {
  const { buildTeamDigest, formatTeamDigest } = await import('../src/ci/team-digest.mjs');
  const { buildPrCostAttribution } = await import('../src/ci/pr-cost.mjs');
  const cwd = flags.cwd || process.cwd();
  const homeDir = flags.home || undefined;
  const prReports = [];
  try {
    const prReport = buildPrCostAttribution({
      cwd,
      homeDir,
      base: typeof flags.base === 'string' ? flags.base : 'main',
      head: typeof flags.head === 'string' ? flags.head : 'HEAD',
      fallbackToRecent: true
    });
    if (prReport?.ok) {
      prReports.push(prReport);
    }
  } catch (err) {
    noteSuppressed('cli:bin_team_digest_pr_report', err);
  }
  const digest = buildTeamDigest({
    cwd,
    homeDir,
    days: flags.days ? Number(flags.days) : 7,
    prReports
  });
  const text = flags.json ? JSON.stringify(digest, null, 2) + '\n' : formatTeamDigest(digest);
  writeOut(text, flags.out, io.stdout);
  return 0;
}

async function handleSearch(positionals, flags, io) {
  const { searchToolLogsFts5 } = await import('../src/storage/fts5-archive.mjs');
  const args = positionals.slice(1);
  let turnId = typeof flags.turn === 'string' ? flags.turn : '';
  let keyword = typeof flags.query === 'string' ? flags.query : '';
  if (!turnId && !keyword && args.length >= 2) {
    turnId = args[0];
    keyword = args.slice(1).join(' ');
  } else if (!turnId && !keyword && args.length === 1) {
    if (/^turn[-_]/i.test(args[0])) turnId = args[0];
    else keyword = args[0];
  }
  const searchOpts = {
    turnId,
    keyword,
    limit: flags.limit ? Number(flags.limit) : 10,
    homeDir: flags.home || undefined
  };
  let res;
  if (typeof flags.db === 'string' && flags.db) {
    res = await searchToolLogsFts5(path.resolve(flags.db), searchOpts);
  } else {
    res = await searchToolLogsFts5(null, searchOpts);
    if (!res || !res.matchedLines || res.matchedLines.length === 0) {
      const wsDbPath = path.join(path.resolve(flags.cwd || process.cwd()), '.claude', 'cache', 'tool_logs_fts5.db');
      if (fs.existsSync(wsDbPath)) {
        const wsRes = await searchToolLogsFts5(wsDbPath, searchOpts);
        if (wsRes.matchedLines && wsRes.matchedLines.length > 0) {
          res = wsRes;
        }
      }
    }
  }
  if (res?.unavailable) {
    if (flags.json) {
      io.stdout.write(JSON.stringify(res, null, 2) + '\n');
    } else {
      io.stderr.write('burnoff search requires Node >= 22.13 (built-in node:sqlite unavailable).\n');
      if (res.legacyFallbackPath) {
        io.stderr.write(`Note: legacy json-v1 fallback file retained on disk at ${res.legacyFallbackPath}.\n`);
      }
    }
    return 1;
  }
  if (flags.json) {
    io.stdout.write(JSON.stringify(res, null, 2) + '\n');
    return 0;
  }
  if (res?.legacyFallbackPath) {
    io.stderr.write(`Note: legacy json-v1 fallback file retained on disk at ${res.legacyFallbackPath}.\n`);
  }
  if (!res.matchedLines || res.matchedLines.length === 0) {
    io.stdout.write('No matching archived FTS5 tool log lines found.\n');
    return 0;
  }
  for (const line of res.matchedLines) {
    io.stdout.write(`[${line.turnId}:L${line.lineNumber}] ${line.text}\n`);
  }
  return 0;
}

async function waitForSpawnedDaemonReady({ cwd, homeDir, ipcPath, wantHttp, sendDaemonRpc }) {
  let readyPing = null;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    readyPing = await sendDaemonRpc('daemon.ping', {}, { cwd, homeDir, ipcPath, requestTimeoutMs: 150 });
    if (readyPing?.pong && (!wantHttp || Boolean(readyPing.httpPort))) break;
    await new Promise((r) => setTimeout(r, 80));
  }
  return readyPing;
}

async function handleDaemon(positionals, flags, io) {
  const sub = String(positionals[1] || 'status').toLowerCase();
  const cwd = path.resolve(flags.cwd || process.cwd());
  const homeDir = typeof flags.home === 'string' && flags.home.trim() ? flags.home.trim() : undefined;
  const { sendDaemonRpc, resolveFastIpcPipePath } = await import('../src/ipc/fast-client.mjs');
  const { deriveDefaultHttpPort, probeHttpDaemonHealth, readInstallHttpToken } =
    await import('../src/ipc/http-server.mjs');
  const ipcPath = resolveFastIpcPipePath({ cwd, homeDir, ipcPath: flags.ipc });
  const wantHttp = Boolean(flags.http);
  const rawPort = flags['http-port'] !== undefined ? Number(flags['http-port']) : undefined;
  const httpPort = wantHttp
    ? Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535
      ? rawPort
      : deriveDefaultHttpPort(cwd)
    : undefined;

  if (sub === 'status') {
    const ping = await sendDaemonRpc('daemon.ping', {}, { cwd, homeDir, ipcPath, requestTimeoutMs: 250 });
    const statusObj = ping?.pong ? { running: true, ...ping } : { running: false, ipcPath };
    if (flags.json) {
      io.stdout.write(JSON.stringify(statusObj, null, 2) + '\n');
    } else {
      const idleLabel =
        Number(statusObj.idleTimeoutMs) > 0 ? `, idleTtl=${Math.round(Number(statusObj.idleTimeoutMs) / 60000)}m` : '';
      const httpLabel = statusObj.httpPort ? `, http=127.0.0.1:${statusObj.httpPort}` : '';
      io.stdout.write(
        statusObj.running
          ? `Burnoff daemon running (pid=${statusObj.pid}, ipc=${statusObj.ipcPath}, requests=${statusObj.requestCount}${idleLabel}${httpLabel})\n`
          : `Burnoff daemon stopped (ipc=${ipcPath})\n`
      );
    }
    return 0;
  }

  if (sub === 'stop') {
    const stopRes = await sendDaemonRpc('daemon.stop', {}, { cwd, homeDir, ipcPath, requestTimeoutMs: 500 });
    if (flags.json) {
      io.stdout.write(JSON.stringify({ stopped: Boolean(stopRes?.stopping), ipcPath }, null, 2) + '\n');
    } else {
      io.stdout.write(
        stopRes?.stopping ? `Burnoff daemon stopping (pid=${stopRes.pid})\n` : 'Burnoff daemon not running.\n'
      );
    }
    return 0;
  }

  if (sub === 'start' || sub === 'ensure') {
    const existing = await sendDaemonRpc('daemon.ping', {}, { cwd, homeDir, ipcPath, requestTimeoutMs: 150 });
    if (existing?.pong) {
      const httpMatches =
        !wantHttp || (existing.httpPort && (rawPort === undefined || Number(existing.httpPort) === Number(httpPort)));
      if (httpMatches || sub === 'start') {
        if (flags.json) {
          io.stdout.write(JSON.stringify({ ok: true, alreadyRunning: true, ...existing }, null, 2) + '\n');
        } else {
          const httpSuffix = existing.httpPort ? `, http=127.0.0.1:${existing.httpPort}` : '';
          io.stdout.write(
            `Burnoff daemon already running (pid=${existing.pid}, ipc=${existing.ipcPath}${httpSuffix})\n`
          );
        }
        return 0;
      }
      await sendDaemonRpc('daemon.stop', {}, { cwd, homeDir, ipcPath, requestTimeoutMs: 500 });
      await new Promise((r) => setTimeout(r, 120));
    }

    const idleTimeoutMs =
      flags['idle-ms'] !== undefined && Number.isFinite(Number(flags['idle-ms']))
        ? Math.max(0, Number(flags['idle-ms']))
        : undefined;

    if (flags.foreground) {
      const { BurnoffDaemon } = await import('../src/ipc/daemon.mjs');
      const daemon = new BurnoffDaemon({
        cwd,
        homeDir,
        ipcPath,
        writeMarker: true,
        requireAuthToken: true,
        http: wantHttp,
        ...(httpPort !== undefined ? { httpPort } : {}),
        ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {})
      });
      await daemon.listen();
      const httpSuffix = daemon.httpServer?.boundPort ? `, http=127.0.0.1:${daemon.httpServer.boundPort}` : '';
      io.stdout.write(`Burnoff daemon listening on ${daemon.ipcPath}${httpSuffix} (pid=${process.pid})\n`);
      const onSig = () => {
        daemon.close().catch(() => {});
      };
      process.once('SIGINT', onSig);
      process.once('SIGTERM', onSig);
      try {
        await daemon.waitForClose();
      } finally {
        process.off('SIGINT', onSig);
        process.off('SIGTERM', onSig);
      }
      return 0;
    }

    const cliEntry = path.join(PACKAGE_ROOT, 'bin', 'burnoff.mjs');
    const spawnArgs = [cliEntry, 'daemon', 'start', '--foreground', '--cwd', cwd, '--ipc', ipcPath];
    if (homeDir) spawnArgs.push('--home', homeDir);
    if (idleTimeoutMs !== undefined) spawnArgs.push('--idle-ms', String(idleTimeoutMs));
    if (wantHttp) spawnArgs.push('--http', '--http-port', String(httpPort));
    const child = spawn(process.execPath, spawnArgs, {
      cwd: os.tmpdir(),
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    child.unref();
    const readyPing = await waitForSpawnedDaemonReady({ cwd, homeDir, ipcPath, wantHttp, sendDaemonRpc });
    let httpHealthy = !wantHttp;
    if (wantHttp && readyPing?.httpPort) {
      const token = readInstallHttpToken({ cwd, homeDir });
      const h = await probeHttpDaemonHealth({ port: readyPing.httpPort, authToken: token, timeoutMs: 250 });
      httpHealthy = Boolean(h?.ok);
    }
    const payload = {
      ok: Boolean(readyPing?.pong) && httpHealthy,
      pid: readyPing?.pid || child.pid,
      ipcPath,
      ready: Boolean(readyPing?.pong),
      httpPort: readyPing?.httpPort || null,
      httpHealthy
    };
    if (flags.json) {
      io.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    } else {
      const httpSuffix = payload.httpPort ? `, http=127.0.0.1:${payload.httpPort}` : '';
      io.stdout.write(
        `Burnoff daemon started (pid=${payload.pid}, ipc=${ipcPath}${httpSuffix}, ready=${payload.ready})\n`
      );
    }
    return payload.ok || sub === 'start' ? 0 : 1;
  }

  io.stderr.write(`Unknown daemon subcommand: ${sub}\n`);
  return 1;
}

function runDirectBypassCommand(cmd, cmdArgs, cwd, io) {
  const noticePrefix = cmd === 'bypass' ? '[Burnoff bypass]' : '[Burnoff allow]';
  io.stderr.write(`${noticePrefix} Running directly outside hook read clamps: ${cmdArgs.join(' ')}\n`);
  /** @type {import('node:child_process').SpawnSyncOptionsWithStringEncoding} */
  const spawnOpts = { cwd, encoding: 'utf8', windowsHide: true };
  let run = spawnSync(cmdArgs[0], cmdArgs.slice(1), spawnOpts);
  const errCode = /** @type {any} */ (run.error)?.code;
  if (run.error && process.platform === 'win32' && (errCode === 'ENOENT' || errCode === 'EINVAL')) {
    const comSpec = process.env.ComSpec || 'cmd.exe';
    run = spawnSync(comSpec, ['/d', '/s', '/c', ...cmdArgs], spawnOpts);
  }
  if (run.stdout) io.stdout.write(run.stdout);
  if (run.stderr) io.stderr.write(run.stderr);
  if (run.error) {
    io.stderr.write(`Burnoff ${cmd} execution failed: ${run.error.message}\n`);
    return 1;
  }
  return Number.isInteger(run.status) ? run.status : 1;
}

async function handleDirectBypassOrAllowGrant(cmd, positionals, flags, io, { cwd, homeDir, sessionId }) {
  if (typeof flags.grant === 'string' && flags.grant.trim()) {
    const { grantAskSnoozeAtomicSync, resolveSnoozeTargetClients, DEFAULT_ALLOW_ONCE_TTL_MS } =
      await import('../src/guards/snooze.mjs');
    const scope = flags.grant.trim();
    const targetClients = resolveSnoozeTargetClients(typeof flags.client === 'string' ? flags.client : 'auto', {
      cwd,
      homeDir
    });
    const grants = targetClients.map((client) =>
      grantAskSnoozeAtomicSync(
        {
          sessionId,
          detectorId: 'DET-07',
          scope,
          count: 1,
          ttlMs: DEFAULT_ALLOW_ONCE_TTL_MS,
          reason: typeof flags.reason === 'string' && flags.reason ? flags.reason : `CLI ${cmd} --grant`
        },
        { cwd, homeDir, client }
      )
    );
    const res =
      grants.length === 1 ? grants[0] : { ...grants[0], clients: targetClients, grants: grants.map((g) => g.grant) };
    if (flags.json) {
      io.stdout.write(JSON.stringify(res, null, 2) + '\n');
    } else {
      const label = cmd === 'bypass' ? 'DET-07 bypass' : 'DET-07 allow-once';
      io.stdout.write(
        `Granted 1-use ${label} (scope="${res.grant.scope}", expires=${new Date(res.grant.expiresAtMs).toISOString()}).\n`
      );
    }
    return 0;
  }
  const cmdArgs = Array.isArray(flags.__rest) && flags.__rest.length > 0 ? flags.__rest : positionals.slice(1);
  if (cmdArgs.length === 0) {
    io.stderr.write(`Usage: burnoff ${cmd} [--grant <substr> | -- <cmd...>]\n`);
    return 1;
  }
  return runDirectBypassCommand(cmd, cmdArgs, cwd, io);
}

function handleSnoozeListOrClear(
  flags,
  io,
  { targetClients, sessionId, rawDetArg, detectorId, storeOptsFor, listActiveSnoozes, clearAskSnoozesAtomicSync }
) {
  if (flags.list) {
    const entries = targetClients.flatMap((client) =>
      listActiveSnoozes({ sessionId }, storeOptsFor(client)).map((e) => ({ ...e, client }))
    );
    if (flags.json) {
      io.stdout.write(
        JSON.stringify({ ok: true, count: entries.length, clients: targetClients, snoozes: entries }, null, 2) + '\n'
      );
    } else if (entries.length === 0) {
      io.stdout.write('No active Burnoff ask-gate snoozes.\n');
    } else {
      for (const e of entries) {
        const remLabel = e.remaining === null ? 'timed' : `uses=${e.remaining}`;
        io.stdout.write(
          `[${e.source}] id=${e.id} detector=${e.detectorId} scope=${e.scope} ${remLabel} expires=${new Date(e.expiresAtMs).toISOString()}\n`
        );
      }
    }
    return 0;
  }
  let clearedCount = 0;
  for (const client of targetClients) {
    clearedCount += clearAskSnoozesAtomicSync(
      { sessionId, detectorId: rawDetArg !== undefined ? detectorId : null },
      storeOptsFor(client)
    ).clearedCount;
  }
  const res = { ok: true, clearedCount, ...(targetClients.length > 1 ? { clients: targetClients } : {}) };
  if (flags.json) {
    io.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else {
    io.stdout.write(`Cleared ${res.clearedCount} active Burnoff ask-gate snooze(s).\n`);
  }
  return 0;
}

function resolveSnoozeTtlAndCount(
  cmd,
  flags,
  io,
  { parseDurationMs, DEFAULT_ALLOW_ONCE_TTL_MS, DEFAULT_SNOOZE_TTL_MS }
) {
  if (flags.ttl !== undefined) {
    const parsedTtlMs = flags.ttl === true ? null : parseDurationMs(flags.ttl);
    if (!parsedTtlMs) {
      io.stderr.write(`Invalid --ttl duration "${flags.ttl}". Expected e.g. 15m, 1h, 30s.\n`);
      return { errorExitCode: 1 };
    }
    return { ttlMs: parsedTtlMs, defaultCount: cmd === 'allow-once' ? 1 : null };
  }
  if (flags.minutes !== undefined) {
    const defaultTtlMin = cmd === 'snooze' ? DEFAULT_SNOOZE_TTL_MS / 60000 : DEFAULT_ALLOW_ONCE_TTL_MS / 60000;
    const parsedMinutes = Number(flags.minutes);
    const ttlMs =
      Number.isFinite(parsedMinutes) && parsedMinutes > 0
        ? Math.round(parsedMinutes * 60 * 1000)
        : Math.round(defaultTtlMin * 60 * 1000);
    return { ttlMs, defaultCount: cmd === 'snooze' ? null : 1 };
  }
  return {
    ttlMs: cmd === 'snooze' ? DEFAULT_SNOOZE_TTL_MS : DEFAULT_ALLOW_ONCE_TTL_MS,
    defaultCount: cmd === 'snooze' ? null : 1
  };
}

function resolveAllowScopeFlag(flags, io) {
  const missingScopeFlag =
    flags.scope === true ||
    (typeof flags.scope === 'string' &&
      /^--(?:cwd|home|client|ttl|minutes|count|reason|session|json|list|clear)$/.test(flags.scope.trim()));
  if (missingScopeFlag) {
    io.stderr.write('Error: --scope requires a non-empty value (e.g. --scope src/app.mjs or --scope "*").\n');
    return { errorExitCode: 1 };
  }
  return { scope: typeof flags.scope === 'string' && flags.scope.trim() ? flags.scope.trim() : '*' };
}

async function handleAllow(cmd, positionals, flags, io) {
  const cwd = path.resolve(flags.cwd || process.cwd());
  const homeDir = flags.home || undefined;
  const sessionId = typeof flags.session === 'string' && flags.session.trim() ? flags.session.trim() : null;

  const isDirectCmdPath =
    cmd === 'bypass' ||
    (cmd === 'allow' && (typeof flags.grant === 'string' || (Array.isArray(flags.__rest) && flags.__rest.length > 0)));
  if (isDirectCmdPath) {
    return handleDirectBypassOrAllowGrant(cmd, positionals, flags, io, { cwd, homeDir, sessionId });
  }

  const snoozeMod = await import('../src/guards/snooze.mjs');
  const { normalizeSnoozeDetectorId, grantAskSnoozeAtomicSync, resolveSnoozeTargetClients } = snoozeMod;

  // Default (auto) writes to every Burnoff-wired client so the active harness always sees the override.
  const targetClients = resolveSnoozeTargetClients(typeof flags.client === 'string' ? flags.client : 'auto', {
    cwd,
    homeDir
  });
  const storeOptsFor = (client) => ({ cwd, homeDir, client });

  const rawDetArg = positionals[1];
  const detectorId = normalizeSnoozeDetectorId(rawDetArg === undefined ? '*' : rawDetArg);
  if (!detectorId) {
    io.stderr.write(
      `Invalid detector ID "${rawDetArg}". Expected DET-01, DET-02, DET-04, DET-07, DET-09, DET-10, DET-20, all, or *.\n`
    );
    return 1;
  }

  if (flags.list || flags.clear) {
    return handleSnoozeListOrClear(flags, io, {
      targetClients,
      sessionId,
      rawDetArg,
      detectorId,
      storeOptsFor,
      listActiveSnoozes: snoozeMod.listActiveSnoozes,
      clearAskSnoozesAtomicSync: snoozeMod.clearAskSnoozesAtomicSync
    });
  }

  const resolved = resolveSnoozeTtlAndCount(cmd, flags, io, snoozeMod);
  if (resolved.errorExitCode) return resolved.errorExitCode;

  const scopeRes = resolveAllowScopeFlag(flags, io);
  if (scopeRes.errorExitCode) return scopeRes.errorExitCode;
  const count = flags.count !== undefined ? Math.max(1, Math.floor(Number(flags.count) || 1)) : resolved.defaultCount;
  const scope = scopeRes.scope;
  const reason = typeof flags.reason === 'string' ? flags.reason : '';

  const grants = targetClients.map((client) =>
    grantAskSnoozeAtomicSync(
      { sessionId, detectorId, scope, count, ttlMs: resolved.ttlMs, reason },
      storeOptsFor(client)
    )
  );
  const res =
    grants.length === 1
      ? grants[0]
      : { ...grants[0], clients: targetClients, paths: grants.map((g) => g.path), grants: grants.map((g) => g.grant) };
  if (flags.json) {
    io.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else {
    const modeLabel = res.grant.remaining === null ? 'timed snooze' : `allow-once (uses=${res.grant.remaining})`;
    io.stdout.write(
      `Granted ${modeLabel} for ${res.grant.detectorId} (scope=${res.grant.scope}, target=${res.target}, expires=${new Date(res.grant.expiresAtMs).toISOString()})\n`
    );
  }
  return 0;
}

async function handlePause(positionals, flags, io) {
  const {
    parseDurationMs,
    setWorkspacePauseAtomicSync,
    getWorkspacePauseStatus,
    clearWorkspacePauseAtomicSync,
    resolveSnoozeTargetClients
  } = await import('../src/guards/snooze.mjs');

  const cwd = path.resolve(flags.cwd || process.cwd());
  const homeDir = flags.home || undefined;
  const targetClients = resolveSnoozeTargetClients(typeof flags.client === 'string' ? flags.client : 'auto', {
    cwd,
    homeDir
  });
  const storeOptsFor = (client) => ({ cwd, homeDir, client });
  const rawArg = String(positionals[1] ?? '')
    .trim()
    .toLowerCase();

  if (flags.clear || rawArg === 'off' || rawArg === 'resume' || rawArg === 'clear') {
    const results = targetClients.map((client) => ({
      client,
      ...clearWorkspacePauseAtomicSync(storeOptsFor(client))
    }));
    const clearedAny = results.some((r) => r.cleared);
    const payload = { ok: true, active: false, cleared: clearedAny, clients: targetClients, results };
    if (flags.json) {
      io.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    } else {
      io.stdout.write(
        clearedAny ? `Burnoff soft pause cleared (${targetClients.join(', ')}).\n` : 'No active Burnoff soft pause.\n'
      );
    }
    return 0;
  }

  if (rawArg === 'status') {
    const statuses = targetClients.map((client) => ({
      client,
      ...getWorkspacePauseStatus({}, storeOptsFor(client))
    }));
    const activeEntry = statuses.find((s) => s.active) || statuses[0];
    if (flags.json) {
      io.stdout.write(JSON.stringify({ ok: true, active: Boolean(activeEntry?.active), statuses }, null, 2) + '\n');
    } else if (activeEntry?.active) {
      const remMins = Math.max(1, Math.ceil((activeEntry.remainingMs || 0) / 60_000));
      io.stdout.write(
        `Burnoff soft-paused (${remMins}m remaining, expires=${new Date(activeEntry.expiresAtMs).toISOString()}; safety backstop stays active).\n`
      );
    } else {
      io.stdout.write('Burnoff pause status: active protection (not paused).\n');
    }
    return 0;
  }

  const durationInput = rawArg || (flags.minutes !== undefined ? Number(flags.minutes) : '15m');
  const durationMs = parseDurationMs(String(durationInput));
  if (!durationMs) {
    io.stderr.write(
      `Invalid pause argument "${positionals[1]}". Expected duration (e.g. 15m, 1h), "status", or "off".\n`
    );
    return 1;
  }

  const reason = typeof flags.reason === 'string' ? flags.reason : '';
  const grants = targetClients.map((client) => ({
    client,
    ...setWorkspacePauseAtomicSync({ durationMs, reason }, storeOptsFor(client))
  }));
  const first = grants[0];
  const payload = {
    ok: true,
    active: true,
    durationMs,
    expiresAtMs: first.pause.expiresAtMs,
    clients: targetClients,
    grants
  };
  if (flags.json) {
    io.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  } else {
    const mins = Math.max(1, Math.round(durationMs / 60_000));
    io.stdout.write(
      `Burnoff soft-paused for ${mins}m (expires=${new Date(first.pause.expiresAtMs).toISOString()}; DET-01/DET-02/DET-20 safety backstop remains active).\n`
    );
  }
  return 0;
}

async function handlePreview(flags, io) {
  const { runQuickPreview, formatPreviewReceipt } = await import('../src/cli/preview.mjs');
  const report = runQuickPreview({
    cwd: flags.cwd || process.cwd(),
    homeDir: flags.home || undefined,
    days: Number(flags.days || 7),
    maxFiles: Number(flags.limit || 10),
    client: flags.client || 'auto'
  });
  if (flags.json) {
    io.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    io.stdout.write(formatPreviewReceipt(report));
  }
  return 0;
}

async function handleHook(positionals, _flags, io) {
  const target = String(positionals[1] || '')
    .trim()
    .toLowerCase();
  const HOOK_HANDLERS = {
    pre: { modPath: '../hooks/pre-tool-use.mjs', fn: 'executePreToolUseCli' },
    post: { modPath: '../hooks/post-tool-use.mjs', fn: 'executePostToolUseCli' },
    session: { modPath: '../hooks/session-lifecycle.mjs', fn: 'executeSessionLifecycleCli' },
    prompt: { modPath: '../hooks/user-prompt-submit.mjs', fn: 'executeUserPromptSubmitCli' }
  };
  const spec = HOOK_HANDLERS[target];
  if (!spec) {
    io.stderr.write('Usage: burnoff hook <pre|post|session|prompt>\n');
    return 1;
  }
  const mod = await import(spec.modPath);
  const { readStdinJsonAsync } = await import('../hooks/hook-io.mjs');
  let exitCode = 0;
  const cliOpts = {
    ioOverride: {
      stdoutWrite: (s) => io.stdout.write(s),
      stderrWrite: (s) => io.stderr.write(s),
      exitFn: (code) => {
        exitCode = Number.isInteger(code) ? code : 0;
      }
    }
  };
  if (io.stdin) {
    cliOpts.readPayload = (timeoutMs) => readStdinJsonAsync(timeoutMs, io.stdin);
  }
  await mod[spec.fn](cliOpts);
  return exitCode;
}

async function handleProbeUsage(flags, io) {
  const { probeAntigravityUsage, formatUsageProbeReport } = await import('../src/cli/usage-probe.mjs');
  const res = probeAntigravityUsage({
    samples: flags.samples !== undefined ? Number(flags.samples) : 3,
    intervalSec: flags['interval-sec'] !== undefined ? Number(flags['interval-sec']) : 90,
    ...(typeof flags.bin === 'string' && flags.bin ? { cliBin: flags.bin } : {})
  });
  if (flags.json) {
    io.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else {
    io.stdout.write(formatUsageProbeReport(res));
  }
  return res.ok ? 0 : 1;
}

async function handleReplay(positionals, flags, io) {
  const { replayTranscriptSession, exportReplayCorpusMetrics, formatReplayReport } =
    await import('../src/cli/replay.mjs');
  const preset = typeof flags.preset === 'string' ? flags.preset : 'core';

  if (flags['corpus-export']) {
    const res = exportReplayCorpusMetrics({
      outDir: typeof flags['corpus-export'] === 'string' ? flags['corpus-export'] : '',
      transcriptPaths: positionals.slice(1),
      client: typeof flags.client === 'string' ? flags.client : 'auto',
      limit: flags.limit !== undefined ? Number(flags.limit) : 20,
      preset,
      homeDir: typeof flags.home === 'string' ? flags.home : undefined
    });
    if (!res.ok) {
      io.stderr.write(`Burnoff replay error: ${res.error || 'corpus export failed'}\n`);
      return 1;
    }
    const text = flags.json
      ? JSON.stringify(res.summary, null, 2) + '\n'
      : `Exported ${res.sessionCount} anonymized session metrics to ${res.outDir}\n`;
    writeOut(text, flags.out, io.stdout);
    return 0;
  }

  const transcriptPath = positionals[1];
  const report = replayTranscriptSession(transcriptPath, {
    cwd: flags.cwd || undefined,
    tailBytes: flags['tail-bytes'] !== undefined ? Number(flags['tail-bytes']) : undefined,
    preset
  });
  if (!report.ok) {
    io.stderr.write(`Burnoff replay error: ${report.error || 'failed'}\n`);
    return 1;
  }
  const text = flags.json ? JSON.stringify(report, null, 2) + '\n' : formatReplayReport(report);
  writeOut(text, flags.out, io.stdout);
  return 0;
}

async function handleEvidence(positionals, flags, io) {
  const sub = String(positionals[1] || 'export')
    .trim()
    .toLowerCase();
  if (sub !== 'export') {
    io.stderr.write('Usage: burnoff evidence export [--days 30] [--out <file>] [--json]\n');
    return 1;
  }
  const { writeEvidenceExport } = await import('../src/cli/evidence.mjs');
  const outPath = typeof flags.out === 'string' ? flags.out : undefined;
  const payload = writeEvidenceExport({
    cwd: flags.cwd || process.cwd(),
    homeDir: flags.home || undefined,
    days: flags.days ? Number(flags.days) : 30,
    client: typeof flags.client === 'string' ? flags.client : 'auto',
    outPath: flags.json && !outPath ? undefined : outPath
  });
  if (flags.json || !outPath) {
    io.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  } else {
    io.stdout.write(`Wrote anonymized evidence export (${payload.totalFires} fires) to ${payload.writtenPath}\n`);
  }
  return 0;
}

async function handleMode(positionals, flags, io) {
  const { runModeCommand } = await import('../src/cli/mode.mjs');
  return runModeCommand(positionals, flags, io);
}

async function handleReport(positionals, flags, io) {
  const { runReportCommand } = await import('../src/cli/report.mjs');
  return runReportCommand(positionals, flags, io);
}

async function handleTips(flags, io) {
  const { runTipsCommand } = await import('../src/cli/tips.mjs');
  return runTipsCommand(flags, io);
}

/**
 * Dispatches Burnoff CLI commands and returns an exit code.
 */
export async function runCli(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  const { positionals, flags } = parseCliArgs(argv);
  const cmd = String(positionals[0] || '').toLowerCase();

  if (flags.version) {
    io.stdout.write(`${getPackageVersion()}\n`);
    return 0;
  }
  if (flags.help || cmd === 'help') {
    io.stdout.write(formatHelp());
    return 0;
  }

  const nodeStatus = ensureSupportedNodeVersion({
    exitOnUnsupported: false,
    stream: io.stderr,
    quietFallback: Boolean(flags.json)
  });
  if (!nodeStatus.supported) {
    return 1;
  }

  if (!cmd || cmd === 'preview') {
    return handlePreview(flags, io);
  }

  switch (cmd) {
    case 'init':
      return handleInit(flags, io);
    case 'uninstall':
      return handleUninstall(flags, io);
    case 'doctor':
      return handleDoctor(flags, io);
    case 'audit':
      return handleAudit(flags, io);
    case 'probe-usage':
      return handleProbeUsage(flags, io);
    case 'pause':
      return handlePause(positionals, flags, io);
    case 'mode':
      return handleMode(positionals, flags, io);
    case 'tips':
      return handleTips(flags, io);
    case 'report':
      return handleReport(positionals, flags, io);
    case 'allow':
    case 'allow-once':
    case 'snooze':
    case 'bypass':
      return handleAllow(cmd, positionals, flags, io);
    case 'hook':
      return handleHook(positionals, flags, io);
    case 'pr-cost':
      return handlePrCost(flags, io);
    case 'export':
      return handleExport(flags, io);
    case 'ci-gate':
      return handleCiGate(flags, io);
    case 'team-digest':
      return handleTeamDigest(flags, io);
    case 'search':
      return handleSearch(positionals, flags, io);
    case 'daemon':
      return handleDaemon(positionals, flags, io);
    case 'replay':
      return handleReplay(positionals, flags, io);
    case 'evidence':
      return handleEvidence(positionals, flags, io);
    default:
      io.stderr.write(`Unknown command "${cmd}". Run "burnoff --help" for usage.\n`);
      return 1;
  }
}

if (isCliEntrypoint(import.meta.url)) {
  runCli()
    .then((code) => {
      process.exitCode = Number.isInteger(code) ? code : 0;
    })
    .catch((err) => {
      process.stderr.write(`Burnoff error: ${err?.message || String(err)}\n`);
      process.exitCode = 1;
    });
}

export default {
  runCli
};
