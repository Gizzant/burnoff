#!/usr/bin/env node
/**
 * @file bin/burnoff.mjs
 * Single CLI entrypoint for Burnoff (`burnoff`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  suppressSqliteExperimentalWarning,
  ensureSupportedNodeVersion
} from '../src/config/paths.mjs';
import { isCliEntrypoint } from '../hooks/hook-io.mjs';
import { atomicWriteFileSync } from '../src/storage/atomic-io.mjs';

suppressSqliteExperimentalWarning();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(__dirname, '..');

function getPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'));
    if (pkg?.version) return String(pkg.version);
  } catch (err) {
    void err; // ignore: package.json read fallback
  }
  return '2.0.0';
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
  'global',
  'help',
  'version'
]);

function parseCliArgs(argv = []) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] ?? '');
    if (!arg.startsWith('-')) {
      positionals.push(arg);
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
      continue;
    }
    if (arg === '-v' || arg === '--version') {
      flags.version = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !String(next).startsWith('-')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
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
    `burnoff v${getPackageVersion()} — Deterministic circuit breakers, bounded file-read guards, and CI spend gates for Claude Code & Google Antigravity`,
    '',
    'Usage:',
    '  burnoff <command> [options]',
    '',
    'Commands:',
    '  init [--client claude|antigravity|both|auto] [--global] [--dry-run] [--cwd <dir>]  Install Burnoff hooks',
    '  uninstall [--client claude|antigravity|both|auto] [--global] [--dry-run] [--cwd <dir>]  Remove Burnoff hooks',
    '  doctor [--gc] [--json]                    Run Node/SQLite/hooks/daemon/FTS5/ledger diagnostics',
    '  audit [--startup [--ci] [--strict] [--github-annotations]] [--client auto|claude|antigravity|both] [--session <file>] [--otel <path>] [--json]  Audit transcripts or Turn-0 config',
    '  allow-once [DET-01..DET-04,DET-07..DET-10,DET-17|*] [--scope <substr>] [--minutes <N>] [--session <id>] [--client claude|antigravity|both|auto] [--list|--clear]  Temporary ask-gate override',
    '  snooze [DET-01..DET-04,DET-07..DET-10,DET-17|*] [--minutes 15] [--scope <substr>] [--session <id>] [--client claude|antigravity|both|auto] [--list|--clear]  Timed ask-gate snooze',
    '  pr-cost [--base main] [--client auto|claude|antigravity|both] [--json|--markdown] Attribute branch commits to AI cost',
    '  export [--since <7d|ISO-date|sha>] [--base <ref>] [--format json|csv] [--out <file>]  Export PR attribution for CI budget gate',
    '  ci-gate [--strict] [--github-annotations] Enforce .burnoff.yaml ciBudgetGate thresholds',
    '  team-digest [--days 7] [--json]           Generate 5-line Engineering Manager spend & savings digest',
    '  search <turnId> [keyword]                 Query archived FTS5 tool outputs',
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
    client: typeof flags.client === 'string' ? flags.client : 'claude',
    global: Boolean(flags.global),
    dryRun: Boolean(flags['dry-run'])
  });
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
  const res = uninstallBurnoff({
    cwd: flags.cwd || process.cwd(),
    homeDir: flags.home || undefined,
    client: typeof flags.client === 'string' ? flags.client : undefined,
    global: Boolean(flags.global),
    dryRun: Boolean(flags['dry-run'])
  });
  if (flags.json) {
    io.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else {
    const targets = [];
    if (res.clients?.includes('claude')) targets.push(res.settingsPath);
    if (res.clients?.includes('antigravity') && res.antigravityHooksPath) {
      targets.push(res.antigravityHooksPath);
    }
    io.stdout.write(
      `Burnoff hooks ${res.dryRun ? '[DRY RUN] ' : ''}removed from ${targets.join(' and ')}\n`
    );
  }
  return 0;
}

async function handleDoctor(flags, io) {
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
    const { runStartupAudit, formatStartupAuditReport, evaluateStartupAuditCi } = await import(
      '../src/cli/startup-audit.mjs'
    );
    const cwd = flags.cwd || process.cwd();
    const isCi = Boolean(flags.ci);
    const report = runStartupAudit({
      cwd,
      homeDir: flags.home || undefined,
      days: flags.days ? Number(flags.days) : 7,
      client: clientOpt,
      ci: isCi,
      repoOnly: isCi
    });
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
        : `${formatStartupAuditReport(report)}CI Verdict: ${ciResult.verdict} (errors=${ciResult.errorCount}, warnings=${ciResult.warnCount}, strict=${ciResult.strict})\n`;
      writeOut(text, flags.out, io.stdout);
      return ciResult.exitCode;
    }
    const text = flags.json ? JSON.stringify(report, null, 2) + '\n' : formatStartupAuditReport(report);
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
    limit: flags.limit ? Number(flags.limit) : undefined
  });
  const text = flags.json ? JSON.stringify(report, null, 2) + '\n' : formatAuditReport(report);
  writeOut(text, flags.out, io.stdout);
  return 0;
}

async function handlePrCost(flags, io) {
  const { buildPrCostAttribution, formatPrAttributionMarkdown } = await import('../src/ci/pr-cost.mjs');
  const report = buildPrCostAttribution({
    cwd: flags.cwd || process.cwd(),
    homeDir: flags.home || undefined,
    client: typeof flags.client === 'string' ? flags.client : 'auto',
    base: typeof flags.base === 'string' ? flags.base : 'main',
    head: typeof flags.head === 'string' ? flags.head : 'HEAD',
    wasteRatioBasis: typeof flags['waste-basis'] === 'string' ? flags['waste-basis'] : undefined,
    providerUsagePath: typeof flags['provider-usage'] === 'string' ? flags['provider-usage'] : undefined
  });
  if (!report.ok) {
    io.stderr.write(`Burnoff pr-cost error: ${report.error || 'failed'}\n`);
    return 1;
  }
  const text = flags.json
    ? JSON.stringify(report, null, 2) + '\n'
    : formatPrAttributionMarkdown(report);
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
  const result = evaluateCiBudgetGate({
    cwd: flags.cwd || process.cwd(),
    homeDir: flags.home || undefined,
    base: typeof flags.base === 'string' ? flags.base : 'main',
    head: typeof flags.head === 'string' ? flags.head : 'HEAD',
    inputPath: typeof flags.input === 'string' ? flags.input : undefined,
    wasteRatioBasis: typeof flags['waste-basis'] === 'string' ? flags['waste-basis'] : undefined,
    providerUsagePath: typeof flags['provider-usage'] === 'string' ? flags['provider-usage'] : undefined,
    maxPrQuotaUnits: flags['max-pr-quota-units'] !== undefined ? Number(flags['max-pr-quota-units']) : undefined,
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
  const text = flags.json
    ? JSON.stringify(result, null, 2) + '\n'
    : formatCiGateMarkdown(result);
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
  } catch {
    // ignore: non-git workspace or unavailable git history falls back to session telemetry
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
  if (flags.json) {
    io.stdout.write(JSON.stringify(res, null, 2) + '\n');
    return 0;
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

async function handleDaemon(positionals, flags, io) {
  const sub = String(positionals[1] || 'status').toLowerCase();
  const cwd = path.resolve(flags.cwd || process.cwd());
  const homeDir = typeof flags.home === 'string' && flags.home.trim() ? flags.home.trim() : undefined;
  const { sendDaemonRpc, resolveFastIpcPipePath } = await import('../src/ipc/fast-client.mjs');
  const ipcPath = resolveFastIpcPipePath({ cwd, homeDir, ipcPath: flags.ipc });

  if (sub === 'status') {
    const ping = await sendDaemonRpc('daemon.ping', {}, { cwd, homeDir, ipcPath, requestTimeoutMs: 250 });
    const statusObj = ping?.pong
      ? { running: true, ...ping }
      : { running: false, ipcPath };
    if (flags.json) {
      io.stdout.write(JSON.stringify(statusObj, null, 2) + '\n');
    } else {
      io.stdout.write(
        statusObj.running
          ? `Burnoff daemon running (pid=${statusObj.pid}, ipc=${statusObj.ipcPath}, requests=${statusObj.requestCount})\n`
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
      io.stdout.write(stopRes?.stopping ? `Burnoff daemon stopping (pid=${stopRes.pid})\n` : 'Burnoff daemon not running.\n');
    }
    return 0;
  }

  if (sub === 'start') {
    const existing = await sendDaemonRpc('daemon.ping', {}, { cwd, homeDir, ipcPath, requestTimeoutMs: 150 });
    if (existing?.pong) {
      io.stdout.write(`Burnoff daemon already running (pid=${existing.pid}, ipc=${existing.ipcPath})\n`);
      return 0;
    }

    if (flags.foreground) {
      const { BurnoffDaemon } = await import('../src/ipc/daemon.mjs');
      const daemon = new BurnoffDaemon({ cwd, homeDir, ipcPath });
      await daemon.listen();
      io.stdout.write(`Burnoff daemon listening on ${daemon.ipcPath} (pid=${process.pid})\n`);
      await new Promise((resolve) => {
        const stop = () => daemon.close().finally(resolve);
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      return 0;
    }

    const cliEntry = path.join(PACKAGE_ROOT, 'bin', 'burnoff.mjs');
    const spawnArgs = [cliEntry, 'daemon', 'start', '--foreground', '--cwd', cwd, '--ipc', ipcPath];
    if (homeDir) spawnArgs.push('--home', homeDir);
    const child = spawn(
      process.execPath,
      spawnArgs,
      {
        cwd,
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      }
    );
    child.unref();
    let readyPing = null;
    for (let attempt = 0; attempt < 16; attempt += 1) {
      readyPing = await sendDaemonRpc('daemon.ping', {}, { cwd, homeDir, ipcPath, requestTimeoutMs: 100 });
      if (readyPing?.pong) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    io.stdout.write(
      `Burnoff daemon started (pid=${readyPing?.pid || child.pid}, ipc=${ipcPath}, ready=${Boolean(readyPing?.pong)})\n`
    );
    return 0;
  }

  io.stderr.write(`Unknown daemon subcommand: ${sub}\n`);
  return 1;
}

async function handleAllowOnce(cmd, positionals, flags, io) {
  const {
    normalizeSnoozeDetectorId,
    grantAskSnoozeAtomicSync,
    listActiveSnoozes,
    clearAskSnoozesAtomicSync,
    resolveSnoozeTargetClients,
    DEFAULT_ALLOW_ONCE_TTL_MS,
    DEFAULT_SNOOZE_TTL_MS
  } = await import('../src/guards/snooze.mjs');

  const cwd = path.resolve(flags.cwd || process.cwd());
  const homeDir = flags.home || undefined;
  const sessionId = typeof flags.session === 'string' && flags.session.trim() ? flags.session.trim() : null;
  // Default (auto) writes to every Burnoff-wired client so the active harness always sees the override.
  const targetClients = resolveSnoozeTargetClients(
    typeof flags.client === 'string' ? flags.client : 'auto',
    { cwd, homeDir }
  );
  const storeOptsFor = (client) => ({ cwd, homeDir, client });

  const rawDetArg = positionals[1];
  const detectorId = normalizeSnoozeDetectorId(rawDetArg === undefined ? '*' : rawDetArg);
  if (!detectorId) {
    io.stderr.write(`Invalid detector ID "${rawDetArg}". Expected DET-01..DET-04, DET-07..DET-10, DET-17, all, or *.\n`);
    return 1;
  }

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

  if (flags.clear) {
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

  const defaultTtlMin = cmd === 'snooze' ? DEFAULT_SNOOZE_TTL_MS / 60000 : DEFAULT_ALLOW_ONCE_TTL_MS / 60000;
  const parsedMinutes = flags.minutes !== undefined ? Number(flags.minutes) : defaultTtlMin;
  const ttlMs =
    Number.isFinite(parsedMinutes) && parsedMinutes > 0
      ? Math.round(parsedMinutes * 60 * 1000)
      : cmd === 'snooze'
        ? DEFAULT_SNOOZE_TTL_MS
        : DEFAULT_ALLOW_ONCE_TTL_MS;
  const count =
    flags.count !== undefined
      ? Math.max(1, Math.floor(Number(flags.count) || 1))
      : cmd === 'snooze'
        ? null
        : 1;
  const scope = typeof flags.scope === 'string' && flags.scope.trim() ? flags.scope.trim() : '*';
  const reason = typeof flags.reason === 'string' ? flags.reason : '';

  const grants = targetClients.map((client) =>
    grantAskSnoozeAtomicSync({ sessionId, detectorId, scope, count, ttlMs, reason }, storeOptsFor(client))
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
  if (!cmd || flags.help || cmd === 'help') {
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

  switch (cmd) {
    case 'init':
      return handleInit(flags, io);
    case 'uninstall':
      return handleUninstall(flags, io);
    case 'doctor':
      return handleDoctor(flags, io);
    case 'audit':
      return handleAudit(flags, io);
    case 'allow-once':
    case 'snooze':
      return handleAllowOnce(cmd, positionals, flags, io);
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
