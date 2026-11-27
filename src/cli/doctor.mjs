/**
 * @file src/cli/doctor.mjs
 * Burnoff local diagnostics & garbage collection (`burnoff doctor [--gc]`).
 * Checks Node/SQLite support, `.burnoff.yaml` policy, `.claude/settings.local.json` hooks,
 * warm daemon status, FTS5 archive health, ledger summary, and `atomic-io` retry metrics.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  MIN_NODE_VERSION,
  NATIVE_SQLITE_NODE_VERSION,
  isSupportedNodeVersion,
  hasNativeNodeSqlite,
  getHomeDir,
  getBurnoffHomeDir,
  getBurnoffCacheDir
} from '../config/paths.mjs';
import { loadBurnoffPolicy } from '../config/policy.mjs';
import { getAtomicIoMetrics } from '../storage/atomic-io.mjs';
import {
  getDefaultToolLogsDbPath,
  getFts5CompressionStats,
  pruneExpiredFts5LogsSync
} from '../storage/fts5-archive.mjs';
import { getSavedQuotaReceiptSummary, rotateMonthlyLedger } from '../storage/ledger.mjs';
import { openBurnoffDb, resolveFallbackDbPath } from '../storage/sqlite-client.mjs';
import { sendDaemonRpc, resolveFastIpcPipePath } from '../ipc/fast-client.mjs';

function inspectAntigravityHookWiring(cwd, homeDir = getHomeDir()) {
  const projectHooksPath = path.join(cwd, '.agents', 'hooks.json');
  const globalHooksPath = path.join(homeDir, '.gemini', 'config', 'hooks.json');
  const inspectFile = (filePath) => {
    if (!filePath || !fs.existsSync(filePath)) {
      return { path: filePath, installed: false, preToolHook: false, postToolHook: false, enabled: false };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const entry = parsed?.burnoff;
      if (!entry || typeof entry !== 'object') {
        return { path: filePath, installed: false, preToolHook: false, postToolHook: false, enabled: false };
      }
      const enabled = entry.enabled !== false;
      const containsHook = (groups, targetName, shimToken) =>
        Array.isArray(groups) &&
        groups.some((g) => {
          const checkCmd = (c) => {
            const s = String(c || '');
            return s.includes(targetName) || (s.includes('hook-shim.mjs') && s.includes(shimToken));
          };
          return Array.isArray(g?.hooks) ? g.hooks.some((h) => checkCmd(h?.command)) : checkCmd(g?.command);
        });
      const preToolHook = containsHook(entry.PreToolUse, 'pre-tool-use.mjs', ' pre');
      const postToolHook = containsHook(entry.PostToolUse, 'post-tool-use.mjs', ' post');
      return {
        path: filePath,
        installed: enabled && preToolHook && postToolHook,
        enabled,
        preToolHook,
        postToolHook
      };
    } catch (err) {
      void err; // ignore: malformed hooks.json reported as unwired
      return { path: filePath, installed: false, preToolHook: false, postToolHook: false, enabled: false };
    }
  };

  const project = inspectFile(projectHooksPath);
  const global = inspectFile(globalHooksPath);
  return {
    installed: project.installed || global.installed,
    project,
    global
  };
}

function inspectHookWiring(cwd) {
  const settingsLocalPath = path.join(cwd, '.claude', 'settings.local.json');
  let preToolHook = false;
  let postToolHook = false;

  if (fs.existsSync(settingsLocalPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsLocalPath, 'utf8'));
      const hooks = parsed?.hooks || {};
      const containsHook = (groups, targetName, shimToken) =>
        Array.isArray(groups) &&
        groups.some((g) => {
          const checkCmd = (c) => {
            const s = String(c || '');
            return s.includes(targetName) || (s.includes('burnoff-hook-shim.mjs') && s.includes(shimToken));
          };
          return Array.isArray(g?.hooks) ? g.hooks.some((h) => checkCmd(h?.command)) : checkCmd(g?.command);
        });
      preToolHook = containsHook(hooks.PreToolUse, 'pre-tool-use.mjs', ' pre');
      postToolHook = containsHook(hooks.PostToolUse, 'post-tool-use.mjs', ' post');
    } catch (err) {
      void err; // ignore: malformed settings.local.json reported as unwired
    }
  }

  let gitExcludeProtected = false;
  const dotGit = path.join(cwd, '.git');
  let excludePath = null;
  if (fs.existsSync(dotGit)) {
    try {
      const st = fs.statSync(dotGit);
      let gitDir = st.isDirectory() ? dotGit : null;
      if (!gitDir && st.isFile()) {
        const m = fs.readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)$/im);
        if (m && m[1]) {
          gitDir = path.isAbsolute(m[1].trim()) ? m[1].trim() : path.resolve(cwd, m[1].trim());
        }
      }
      if (gitDir) {
        excludePath = path.join(gitDir, 'info', 'exclude');
        if (fs.existsSync(excludePath)) {
          const text = fs.readFileSync(excludePath, 'utf8');
          gitExcludeProtected = text.includes('.claude/settings.local.json');
        }
      }
    } catch (err) {
      void err; // ignore: unreadable git metadata leaves exclude status false
    }
  }

  return {
    settingsLocalPath,
    installed: preToolHook && postToolHook,
    preToolHook,
    postToolHook,
    excludePath,
    gitExcludeProtected
  };
}

function reapStaleCacheFiles(dirPath, cutoffMs, skipNames = new Set()) {
  let removedFiles = 0;
  let reclaimedBytes = 0;
  if (!dirPath || !fs.existsSync(dirPath)) {
    return { removedFiles, reclaimedBytes };
  }
  let entries = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (err) {
    void err; // ignore: missing or unreadable cache directory
    return { removedFiles, reclaimedBytes };
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (
      skipNames.has(entry.name) ||
      entry.name.startsWith('tool_logs_fts5.db') ||
      entry.name.startsWith('tool_logs_fallback.json')
    ) {
      continue;
    }
    const full = path.join(dirPath, entry.name);
    try {
      const st = fs.statSync(full);
      if (st.mtimeMs < cutoffMs) {
        fs.unlinkSync(full);
        removedFiles += 1;
        reclaimedBytes += st.size;
      }
    } catch (err) {
      void err; // ignore: file locked or concurrently removed
    }
  }
  return { removedFiles, reclaimedBytes };
}

/**
 * Runs local Burnoff diagnostics and optional `--gc` cache/FTS5/ledger maintenance.
 */
export async function runDoctor(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const homeDir = options.homeDir || getHomeDir();
  const nodeVersion = options.nodeVersion || process.versions.node;
  const nowMs = Number(options.nowMs || Date.now());
  const maxCacheAgeDays = Math.max(1, Number(options.maxCacheAgeDays ?? 14));

  const nodeSupported = isSupportedNodeVersion(nodeVersion);
  const nativeSqlite = hasNativeNodeSqlite(nodeVersion);
  const policy = loadBurnoffPolicy(cwd);
  const hooks = inspectHookWiring(cwd);
  const antigravityHooks = inspectAntigravityHookWiring(cwd, homeDir);
  const fts5DbPath = getDefaultToolLogsDbPath(homeDir);
  const fts5Stats = getFts5CompressionStats(fts5DbPath, { homeDir });
  const ledgerSummary = getSavedQuotaReceiptSummary({ homeDir, nowMs });
  const atomicIo = getAtomicIoMetrics();

  let daemonPing = null;
  const ipcPath = resolveFastIpcPipePath({ cwd, homeDir, ipcPath: options.ipcPath });
  if (!options.skipDaemonCheck) {
    daemonPing = await sendDaemonRpc(
      'daemon.ping',
      {},
      { cwd, homeDir, ipcPath: options.ipcPath, requestTimeoutMs: 80 }
    );
  }

  let gcResult = null;
  if (options.gc) {
    const retentionDays = Number(policy?.postTool?.retentionDays ?? 30);
    let fts5Pruned = { skipped: true, deletedRows: 0, vacuumed: false };
    if (fs.existsSync(fts5DbPath) || fs.existsSync(resolveFallbackDbPath(fts5DbPath))) {
      let db = null;
      try {
        db = openBurnoffDb(fts5DbPath, { readOnly: false });
        fts5Pruned = pruneExpiredFts5LogsSync(db, nowMs, retentionDays, { force: true });
      } finally {
        if (db) {
          try { db.close(); } catch (err) { void err; /* ignore: db close guard */ }
        }
      }
    }
    const cutoffMs = nowMs - maxCacheAgeDays * 24 * 60 * 60 * 1000;
    const homeCacheReaped = reapStaleCacheFiles(getBurnoffCacheDir(homeDir), cutoffMs);
    const wsCacheReaped = reapStaleCacheFiles(path.join(cwd, '.claude', 'cache'), cutoffMs);
    const wsArtifactsReaped = reapStaleCacheFiles(path.join(cwd, '.claude', 'cache', 'artifacts'), cutoffMs);
    const stateRootDir = path.join(getBurnoffHomeDir(homeDir), 'state');
    let agStateRemoved = 0;
    let agStateBytes = 0;
    if (fs.existsSync(stateRootDir)) {
      try {
        for (const ent of fs.readdirSync(stateRootDir, { withFileTypes: true })) {
          if (ent.isDirectory()) {
            const sub = reapStaleCacheFiles(path.join(stateRootDir, ent.name), cutoffMs);
            agStateRemoved += sub.removedFiles;
            agStateBytes += sub.reclaimedBytes;
          }
        }
      } catch (err) {
        void err; // ignore: unreadable state root during gc
      }
    }
    const ledgerRotation = rotateMonthlyLedger({ homeDir, nowMs });
    gcResult = {
      performed: true,
      maxCacheAgeDays,
      fts5Pruned,
      reapedCacheFiles:
        homeCacheReaped.removedFiles + wsCacheReaped.removedFiles + wsArtifactsReaped.removedFiles + agStateRemoved,
      reclaimedBytes:
        homeCacheReaped.reclaimedBytes + wsCacheReaped.reclaimedBytes + wsArtifactsReaped.reclaimedBytes + agStateBytes,
      ledgerRotation
    };
  }

  const anyHooksInstalled = hooks.installed || antigravityHooks.installed;
  const status = !nodeSupported
    ? 'ERROR'
    : (!nativeSqlite || policy.parseError || !anyHooksInstalled ? 'WARN' : 'OK');

  return {
    ok: nodeSupported,
    status,
    cwd,
    burnoffHome: getBurnoffHomeDir(homeDir),
    node: {
      version: nodeVersion,
      supported: nodeSupported,
      minVersion: MIN_NODE_VERSION,
      recommendedSqliteVersion: NATIVE_SQLITE_NODE_VERSION
    },
    sqlite: {
      nativeFts5: nativeSqlite,
      mode: nativeSqlite ? 'node:sqlite' : 'jsonl_fallback'
    },
    policy: {
      sourcePath: policy.sourcePath,
      exists: policy.exists,
      parseError: Boolean(policy.parseError),
      guardMode: policy.guards?.mode || 'guard',
      strictTestIntegrity: Boolean(policy.guards?.strictTestIntegrity),
      neverClampCodeOffCliff: Boolean(policy.readClamp?.neverClampCodeOffCliff)
    },
    hooks,
    antigravityHooks,
    daemon: {
      ipcPath,
      running: Boolean(daemonPing?.pong),
      pid: daemonPing?.pid || null,
      requestCount: daemonPing?.requestCount ?? 0
    },
    fts5: {
      dbPath: fts5DbPath,
      exists: fs.existsSync(fts5DbPath) || fs.existsSync(resolveFallbackDbPath(fts5DbPath)),
      ...fts5Stats
    },
    ledger: {
      avoidedWriteTokens: ledgerSummary.burnoffAvoidedWriteTokens,
      avoidedWriteUSD: ledgerSummary.burnoffAvoidedWriteUSD,
      platformCacheTokens: ledgerSummary.platformCacheDiscountTokens,
      platformCacheUSD: ledgerSummary.platformCacheDiscountUSD,
      realizedPromptBillUSD: ledgerSummary.realizedPromptBillUSD,
      entryCount: ledgerSummary.entryCount
    },
    atomicIo,
    gc: gcResult
  };
}

/**
 * Formats a `runDoctor()` report for terminal output.
 */
export function formatDoctorReport(report = {}) {
  const lines = [
    `Burnoff Doctor: ${report.status || 'UNKNOWN'}`,
    `  Node.js       : v${report.node?.version || 'unknown'} (${report.node?.supported ? 'supported' : `requires >=${report.node?.minVersion}`})`,
    `  SQLite FTS5   : ${report.sqlite?.mode || 'unknown'}`,
    `  Burnoff Home  : ${report.burnoffHome || ''}`,
    `  Policy        : ${report.policy?.exists ? report.policy.sourcePath : 'defaults (no .burnoff.yaml)'} [mode=${report.policy?.guardMode || 'guard'}]`,
    `  Claude Hooks  : ${report.hooks?.installed ? 'installed (.claude/settings.local.json)' : 'not installed'} | git exclude=${report.hooks?.gitExcludeProtected ? 'yes' : 'no'}`,
    `  Antigravity   : ${report.antigravityHooks?.project?.installed ? 'installed (.agents/hooks.json)' : report.antigravityHooks?.global?.installed ? 'installed (~/.gemini/config/hooks.json)' : 'not installed'}`,
    `  Warm Daemon   : ${report.daemon?.running ? `running (pid=${report.daemon.pid})` : 'stopped (cold fallback active)'}`,
    `  FTS5 Archive  : ${report.fts5?.logCount ?? 0} logs (~${report.fts5?.formattedSavedK || '0.0k'} tok compressed)`,
    `  Ledger        : $${Number(report.ledger?.avoidedWriteUSD || 0).toFixed(4)} avoided | $${Number(report.ledger?.platformCacheUSD || 0).toFixed(4)} cache discount (${report.ledger?.entryCount ?? 0} receipts)`,
    `  Atomic I/O    : ${report.atomicIo?.renameRetries ?? 0} rename retries, ${report.atomicIo?.renameExhausted ?? 0} exhausted`
  ];
  if (report.gc?.performed) {
    lines.push(
      `  GC            : pruned=${report.gc.fts5Pruned?.deletedRows ?? 0} FTS5 rows, reaped=${report.gc.reapedCacheFiles} cache files (${report.gc.reclaimedBytes} bytes), rotated=${report.gc.ledgerRotation?.rotatedCount ?? 0} ledger entries`
    );
  }
  return lines.join('\n') + '\n';
}

export default {
  runDoctor,
  formatDoctorReport
};
