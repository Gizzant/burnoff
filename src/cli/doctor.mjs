/**
 * @file src/cli/doctor.mjs
 * Burnoff local diagnostics & garbage collection (`burnoff doctor [--gc]`).
 * Checks Node/SQLite support, `.burnoff.yaml` policy, `.claude/settings.local.json` hooks,
 * warm daemon status, FTS5 archive health, ledger summary, and `atomic-io` retry metrics.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import {
  MIN_NODE_VERSION,
  NATIVE_SQLITE_NODE_VERSION,
  isSupportedNodeVersion,
  hasNativeNodeSqlite,
  getHomeDir,
  getBurnoffHomeDir,
  getBurnoffCacheDir,
  getBurnoffRunDir,
  isBurnoffCommand,
  containsBurnoffHookCommand,
  resolveGitDir
} from '../config/paths.mjs';
import { loadBurnoffPolicy } from '../config/policy.mjs';
import { resolveEffectiveMode } from '../config/mode.mjs';
import { readWorkspaceControlState } from '../guards/snooze.mjs';
import { getAtomicIoMetrics } from '../storage/atomic-io.mjs';
import {
  getDefaultToolLogsDbPath,
  getFts5CompressionStats,
  pruneExpiredFts5LogsSync
} from '../storage/fts5-archive.mjs';
import { getSavedQuotaReceiptSummary, rotateMonthlyLedger } from '../storage/ledger.mjs';
import { FIRE_LOG_FILENAME, FIRE_LOG_ROTATED_FILENAME, pruneFireLog } from '../storage/fire-log.mjs';
import {
  getSuppressedDiagnosticsSnapshot,
  noteSuppressed,
  readPersistedDiagnosticsSummary
} from '../storage/diagnostics.mjs';
import { detectLegacyFallbackDb, isSqliteUnavailable, openBurnoffDb } from '../storage/sqlite-client.mjs';
import { sendDaemonRpc, resolveFastIpcPipePath } from '../ipc/fast-client.mjs';
import {
  CLAUDE_HTTP_ON_FAILURE_MIN_VERSION,
  probeHttpDaemonHealth,
  readInstallHttpToken
} from '../ipc/http-server.mjs';
import { resolvePostOutputMode } from '../guards/post-tool-engine.mjs';
import { compareSemver } from '../config/semver.mjs';
import {
  CLAUDE_PRE_SKILL_SHELL_MIN_VERSION,
  detectInstalledClaudeCodeVersion,
  hasQuotedAntigravityPath,
  isGitTrackedFile
} from './init.mjs';
import { checkHookHealth, formatHookHealthLines } from './hook-health.mjs';
import { buildDoctorFormatReport } from './format-report.mjs';
import { detectExternalSafetyGuards } from '../guards/external-guard-detect.mjs';

function extractAllCommands(groups) {
  const cmds = [];
  if (!Array.isArray(groups)) return cmds;
  for (const g of groups) {
    if (Array.isArray(g?.hooks)) {
      for (const h of g.hooks) {
        if (typeof h?.command === 'string' && h.command.trim()) {
          cmds.push(h.command.trim());
        }
      }
    } else if (typeof g?.command === 'string' && g.command.trim()) {
      cmds.push(g.command.trim());
    }
  }
  return cmds;
}

function probeAntigravityHookCommand(command, probeCwd, hookEventName = 'PreToolUse') {
  if (!command) {
    return {
      checked: false,
      ok: false,
      hookEventName,
      command: null,
      decision: null,
      exitCode: null,
      error: 'missing command'
    };
  }
  if (hasQuotedAntigravityPath(command)) {
    return {
      checked: true,
      ok: false,
      hookEventName,
      command,
      decision: null,
      exitCode: null,
      error: 'Quoted path in Antigravity hook command (Antigravity splits on whitespace without a shell)'
    };
  }
  const tokens = String(command).trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return {
      checked: true,
      ok: false,
      hookEventName,
      command,
      decision: null,
      exitCode: null,
      error: 'empty hook command'
    };
  }
  const run = spawnSync(tokens[0], tokens.slice(1), {
    shell: false,
    cwd: probeCwd,
    input: '{}',
    env: { ...process.env, BURNOFF_CLIENT: 'antigravity' },
    encoding: 'utf8',
    timeout: 4000,
    windowsHide: true
  });
  if (run.error) {
    return {
      checked: true,
      ok: false,
      hookEventName,
      command,
      decision: null,
      exitCode: run.status ?? null,
      error: run.error.message || String(run.error)
    };
  }
  const stdout = String(run.stdout || '').trim();
  if (run.status !== 0) {
    return {
      checked: true,
      ok: false,
      hookEventName,
      command,
      decision: null,
      exitCode: run.status,
      error: String(run.stderr || stdout || `Exited with status ${run.status}`).trim()
    };
  }
  try {
    const parsed = JSON.parse(stdout);
    if (hookEventName === 'PostToolUse') {
      const ok = Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
      return {
        checked: true,
        ok,
        hookEventName,
        command,
        decision: null,
        exitCode: run.status,
        error: ok ? null : 'Expected JSON object stdout for PostToolUse'
      };
    }
    const ok = Boolean(parsed && typeof parsed === 'object' && typeof parsed.decision === 'string');
    return {
      checked: true,
      ok,
      hookEventName,
      command,
      decision: parsed?.decision || null,
      exitCode: run.status,
      error: ok ? null : 'Missing JSON decision field in stdout'
    };
  } catch (parseErr) {
    return {
      checked: true,
      ok: false,
      hookEventName,
      command,
      decision: null,
      exitCode: run.status,
      error: `Invalid JSON stdout: ${parseErr?.message || String(parseErr)}`
    };
  }
}

function inspectAntigravityHookWiring(cwd, homeDir = getHomeDir(), options = {}) {
  const projectHooksPath = path.join(cwd, '.agents', 'hooks.json');
  const globalHooksPath = path.join(homeDir, '.gemini', 'config', 'hooks.json');
  const inspectFile = (filePath) => {
    if (!filePath || !fs.existsSync(filePath)) {
      return {
        path: filePath,
        installed: false,
        preToolHook: false,
        postToolHook: false,
        enabled: false,
        preCommand: null,
        preCommands: [],
        postCommands: []
      };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const entry = parsed?.burnoff;
      if (!entry || typeof entry !== 'object') {
        return {
          path: filePath,
          installed: false,
          preToolHook: false,
          postToolHook: false,
          enabled: false,
          preCommand: null,
          preCommands: [],
          postCommands: []
        };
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
      const preCommands = extractAllCommands(entry.PreToolUse);
      const postCommands = extractAllCommands(entry.PostToolUse);
      return {
        path: filePath,
        installed: enabled && preToolHook && postToolHook,
        enabled,
        preToolHook,
        postToolHook,
        preCommand: preCommands[0] || null,
        preCommands,
        postCommands
      };
    } catch (err) {
      void err; // ignore: malformed hooks.json reported as unwired
      return {
        path: filePath,
        installed: false,
        preToolHook: false,
        postToolHook: false,
        enabled: false,
        preCommand: null,
        preCommands: [],
        postCommands: []
      };
    }
  };

  const project = inspectFile(projectHooksPath);
  project.gitTracked = Boolean(project.installed && isGitTrackedFile(cwd, '.agents/hooks.json'));
  const global = inspectFile(globalHooksPath);
  const installed = project.installed || global.installed;

  let healthCheck = {
    checked: false,
    ok: false,
    command: null,
    decision: null,
    exitCode: null,
    error: null,
    probes: []
  };
  if (installed && !options.skipAntigravityProbe) {
    const active = project.installed ? project : global;
    // Antigravity spawns hook commands from the workspace root, so probe from there (not from .agents/).
    const probeCwd = cwd;
    const probes = [
      ...active.preCommands.map((cmd) => probeAntigravityHookCommand(cmd, probeCwd, 'PreToolUse')),
      ...active.postCommands.map((cmd) => probeAntigravityHookCommand(cmd, probeCwd, 'PostToolUse'))
    ];
    if (probes.length === 0) {
      healthCheck = {
        checked: true,
        ok: false,
        command: null,
        decision: null,
        exitCode: null,
        error: 'missing command',
        probes: []
      };
    } else {
      const firstFailed = probes.find((p) => !p.ok);
      const firstPre = probes.find((p) => p.hookEventName === 'PreToolUse') || probes[0];
      healthCheck = {
        checked: true,
        ok: !firstFailed,
        command: (firstFailed || firstPre).command,
        decision: firstPre?.decision || null,
        exitCode: (firstFailed || firstPre).exitCode,
        error: firstFailed ? firstFailed.error : null,
        probes
      };
    }
  }

  return {
    installed,
    project,
    global,
    healthCheck
  };
}

function claudeSettingsWireBurnoff(settingsPath) {
  try {
    if (!fs.existsSync(settingsPath)) return false;
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    return containsBurnoffHookCommand(parsed?.hooks || {});
  } catch (err) {
    noteSuppressed('cli:doctor_check_claude_settings', err);
    return false;
  }
}

const CLAUDE_SHIM_ARG_MAP = {
  post: ['hooks', 'post-tool-use.mjs'],
  session: ['hooks', 'session-lifecycle.mjs'],
  prompt: ['hooks', 'user-prompt-submit.mjs'],
  statusline: ['scripts', 'burnoff-statusline.mjs'],
  pre: ['hooks', 'pre-tool-use.mjs']
};

function parseNodeHookCommand(command = '') {
  const trimmed = String(command || '').trim();
  const m = trimmed.match(
    /^(?:node|"[^"]*node(?:\.exe)?"|\S*node(?:\.exe)?)\s+(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+([^\s"']+))?/i
  );
  if (!m) return null;
  const entry = m[1] || m[2] || m[3] || '';
  const arg = m[4] || '';
  return { entry, arg };
}

function collectBurnoffHookCommands(hooksObj = {}) {
  const cmds = [];
  for (const groups of Object.values(hooksObj || {})) {
    for (const cmd of extractAllCommands(groups)) {
      if (isBurnoffCommand(cmd)) {
        cmds.push(cmd);
      }
    }
  }
  return [...new Set(cmds)];
}

/**
 * Returns true when `createRequire().resolve` fails simply because a candidate directory has no installed package.
 * @param {unknown} err
 * @returns {boolean}
 */
function isExpectedModuleProbeMiss(err) {
  const code = err && typeof err === 'object' ? /** @type {any} */ (err).code : null;
  return code === 'MODULE_NOT_FOUND' || code === 'ERR_PACKAGE_PATH_NOT_EXPORTED';
}

function resolveShimCandidates(shimPath, arg, cwd, homeDir = null) {
  const targetParts = CLAUDE_SHIM_ARG_MAP[arg] || CLAUDE_SHIM_ARG_MAP.pre;
  const parentDir = path.dirname(cwd);
  const shimDir = path.dirname(shimPath);
  const candidates = [
    path.join(cwd, 'node_modules', 'burnoff', ...targetParts),
    path.join(parentDir, 'node_modules', 'burnoff', ...targetParts),
    path.join(shimDir, '..', 'node_modules', 'burnoff', ...targetParts)
  ];

  const baseDirs = [...new Set([cwd, parentDir, path.join(shimDir, '..')].map((d) => path.resolve(d)))];
  for (const baseDir of baseDirs) {
    try {
      const req = createRequire(path.join(baseDir, 'package.json'));
      const pkgPath = req.resolve('burnoff/package.json');
      candidates.push(path.join(path.dirname(pkgPath), ...targetParts));
    } catch (err) {
      if (!isExpectedModuleProbeMiss(err)) {
        noteSuppressed('cli:doctor_resolve_pkg_shim_target', err, homeDir ? { homeDir } : undefined);
      }
    }
  }

  try {
    const src = fs.readFileSync(shimPath, 'utf8');
    const pushMatch = src.match(/candidates\.push\(path\.join\(("[^"]+"),\s*\.\.\.targetParts\)\)/);
    if (pushMatch && pushMatch[1]) {
      const fallbackRoot = JSON.parse(pushMatch[1]);
      if (fallbackRoot) {
        candidates.push(path.join(fallbackRoot, ...targetParts));
      }
    }
    const extraMatch = src.match(/const globalNodeModules = \[\.\.\.(\[[^\]]*\])\]/);
    if (extraMatch && extraMatch[1]) {
      const extraDirs = JSON.parse(extraMatch[1]);
      if (Array.isArray(extraDirs)) {
        for (const gm of extraDirs) {
          if (gm) candidates.push(path.join(String(gm), 'burnoff', ...targetParts));
        }
      }
    }
  } catch (err) {
    noteSuppressed('cli:doctor_read_shim_source', err, homeDir ? { homeDir } : undefined);
  }

  const globalDirs = [];
  if (process.env.APPDATA) {
    globalDirs.push(path.join(process.env.APPDATA, 'npm', 'node_modules'));
  }
  if (process.env.NPM_CONFIG_PREFIX) {
    globalDirs.push(
      path.join(process.env.NPM_CONFIG_PREFIX, 'lib', 'node_modules'),
      path.join(process.env.NPM_CONFIG_PREFIX, 'node_modules')
    );
  }
  if (process.execPath) {
    const execDir = path.dirname(process.execPath);
    globalDirs.push(path.resolve(execDir, '..', 'lib', 'node_modules'), path.join(execDir, 'node_modules'));
  }
  if (process.env.NODE_PATH) {
    for (const seg of process.env.NODE_PATH.split(path.delimiter)) {
      if (seg && seg.trim()) globalDirs.push(seg.trim());
    }
  }
  for (const gm of globalDirs) {
    candidates.push(path.join(gm, 'burnoff', ...targetParts));
  }

  return candidates;
}

function verifyClaudeHookTargets(commands, cwd, homeDir = null) {
  if (!Array.isArray(commands) || commands.length === 0) {
    return { checked: false, ok: true, missingTargets: [], error: null };
  }
  const missingTargets = [];
  for (const command of commands) {
    const parsed = parseNodeHookCommand(command);
    if (!parsed || !parsed.entry) continue;
    const absEntry = path.isAbsolute(parsed.entry) ? parsed.entry : path.resolve(cwd, parsed.entry);
    if (!fs.existsSync(absEntry)) {
      missingTargets.push({ command, target: absEntry, reason: `Missing hook entrypoint: ${absEntry}` });
      continue;
    }
    if (/(?:burnoff-)?hook-shim\.mjs$/i.test(absEntry)) {
      const candidates = resolveShimCandidates(absEntry, parsed.arg || 'pre', cwd, homeDir);
      const found = candidates.some((c) => {
        try {
          return fs.existsSync(c);
        } catch (err) {
          noteSuppressed('cli:doctor_probe_shim_candidate', err, homeDir ? { homeDir } : undefined);
          return false;
        }
      });
      if (!found) {
        missingTargets.push({
          command,
          target: absEntry,
          reason:
            'Shim target missing (ephemeral npx cache cleared). Install with "npm i -g burnoff" and re-run "burnoff init".'
        });
      }
    }
  }
  return {
    checked: true,
    ok: missingTargets.length === 0,
    missingTargets,
    error: missingTargets[0]?.reason || null
  };
}

function extractBurnoffHttpEntries(groups = []) {
  const entries = [];
  if (!Array.isArray(groups)) return entries;
  for (const g of groups) {
    const list = Array.isArray(g?.hooks) ? g.hooks : [g];
    for (const h of list) {
      if (h?.type === 'http' && typeof h?.url === 'string' && isBurnoffCommand(h.url)) {
        entries.push(h);
      }
    }
  }
  return entries;
}

function inspectHookWiring(cwd, homeDir = getHomeDir(), options = {}) {
  const settingsLocalPath = path.join(cwd, '.claude', 'settings.local.json');
  const globalSettingsPath = path.join(homeDir, '.claude', 'settings.json');
  // Project settings win; fall back to a global Claude install (~/.claude/settings.json).
  const useGlobal = !claudeSettingsWireBurnoff(settingsLocalPath) && claudeSettingsWireBurnoff(globalSettingsPath);
  const activeSettingsPath = useGlobal ? globalSettingsPath : settingsLocalPath;
  const scope = useGlobal ? 'global' : 'project';
  let preToolHook = false;
  let postToolHook = false;
  let postToolFailureHook = false;
  let sessionStartHook = false;
  let preCompactHook = false;
  let preSkillShellHook = false;
  let targetHealth = { checked: false, ok: true, missingTargets: [], error: null };
  let httpTransport = {
    configured: false,
    port: null,
    onFailureBlockConfigured: false,
    daemonHealthy: null,
    claudeVersionWarning: null
  };

  if (fs.existsSync(activeSettingsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(activeSettingsPath, 'utf8'));
      const hooks = parsed?.hooks || {};
      const containsHook = (groups, targetName, shimToken, httpSuffix = '') =>
        Array.isArray(groups) &&
        groups.some((g) => {
          const checkEntry = (h) => {
            const s = String(h?.command || '');
            if (s.includes(targetName) || (s.includes('burnoff-hook-shim.mjs') && s.includes(shimToken))) {
              return true;
            }
            if (httpSuffix && h?.type === 'http' && typeof h?.url === 'string' && h.url.includes(httpSuffix)) {
              return true;
            }
            return false;
          };
          return Array.isArray(g?.hooks) ? g.hooks.some(checkEntry) : checkEntry(g);
        });
      preToolHook = containsHook(hooks.PreToolUse, 'pre-tool-use.mjs', ' pre', '/hooks/pre-tool-use');
      postToolHook = containsHook(hooks.PostToolUse, 'post-tool-use.mjs', ' post', '/hooks/post-tool-use');
      postToolFailureHook = containsHook(
        hooks.PostToolUseFailure,
        'post-tool-use.mjs',
        ' post',
        '/hooks/post-tool-use-failure'
      );
      sessionStartHook = containsHook(hooks.SessionStart, 'session-lifecycle.mjs', ' session');
      preCompactHook = containsHook(hooks.PreCompact, 'session-lifecycle.mjs', ' session');
      preSkillShellHook = containsHook(hooks.PreSkillShellCommand, 'pre-tool-use.mjs', ' pre');
      targetHealth = verifyClaudeHookTargets(collectBurnoffHookCommands(hooks), cwd, homeDir);

      const preHttp = extractBurnoffHttpEntries(hooks.PreToolUse);
      const allHttp = [
        ...preHttp,
        ...extractBurnoffHttpEntries(hooks.PostToolUse),
        ...extractBurnoffHttpEntries(hooks.PostToolUseFailure),
        ...extractBurnoffHttpEntries(hooks.UserPromptSubmit)
      ];
      if (allHttp.length > 0) {
        const portMatch = String(allHttp[0].url || '').match(/:(\d+)\//);
        httpTransport = {
          configured: true,
          port: portMatch ? Number(portMatch[1]) : null,
          onFailureBlockConfigured: preHttp.some((h) => h.onFailure === 'block'),
          daemonHealthy: null,
          claudeVersionWarning: null
        };
      }
    } catch (err) {
      noteSuppressed('cli:doctor_parse_claude_settings', err, { homeDir });
    }
  }

  let preSkillShellVersionWarning = null;
  let detectedClaudeVersion = null;
  if (preSkillShellHook || httpTransport.configured) {
    detectedClaudeVersion = detectInstalledClaudeCodeVersion({
      claudeVersion: options.claudeVersion,
      claudeCodeVersion: options.claudeCodeVersion,
      detectClaudeVersion: options.detectClaudeVersion,
      execFileSyncFn: options.execFileSyncFn
    });
    if (
      preSkillShellHook &&
      detectedClaudeVersion &&
      compareSemver(detectedClaudeVersion, CLAUDE_PRE_SKILL_SHELL_MIN_VERSION) === -1
    ) {
      preSkillShellVersionWarning = `PreSkillShellCommand is wired, which opens a startup dialog on Claude Code v${detectedClaudeVersion} (< v${CLAUDE_PRE_SKILL_SHELL_MIN_VERSION}). Re-run "burnoff init" to remove it.`;
    }
    if (
      httpTransport.configured &&
      (!detectedClaudeVersion || compareSemver(detectedClaudeVersion, CLAUDE_HTTP_ON_FAILURE_MIN_VERSION) < 0)
    ) {
      httpTransport.claudeVersionWarning =
        `HTTP PreToolUse onFailure: "block" requires Claude Code >= ${CLAUDE_HTTP_ON_FAILURE_MIN_VERSION} ` +
        `(detected: ${detectedClaudeVersion || 'unknown'}).`;
    }
  }

  let gitExcludeProtected = false;
  let excludePath = null;
  const gitDir = resolveGitDir(cwd);
  if (gitDir) {
    try {
      excludePath = path.join(gitDir, 'info', 'exclude');
      if (fs.existsSync(excludePath)) {
        const text = fs.readFileSync(excludePath, 'utf8');
        gitExcludeProtected = text.includes('.claude/settings.local.json') || text.includes('.agents/hooks.json');
      }
    } catch (err) {
      noteSuppressed('cli:doctor_read_git_exclude', err);
    }
  }

  return {
    settingsLocalPath,
    settingsPath: activeSettingsPath,
    scope,
    installed: preToolHook && postToolHook,
    preToolHook,
    postToolHook,
    postToolFailureHook,
    sessionStartHook,
    preCompactHook,
    preSkillShellHook,
    detectedClaudeVersion,
    preSkillShellVersionWarning,
    httpTransport,
    targetHealth,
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
  let entries;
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
      entry.name === 'created_settings_manifest.json' ||
      entry.name === FIRE_LOG_FILENAME ||
      entry.name === FIRE_LOG_ROTATED_FILENAME ||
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
      noteSuppressed('cli:doctor_reap_stale_cache', err);
    }
  }
  return { removedFiles, reclaimedBytes };
}

function isPidAliveForGc(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function reapStaleRunFiles(runDir, nowMs, staleLockAgeMs = 5 * 60 * 1000) {
  let removedFiles = 0;
  let reclaimedBytes = 0;
  if (!runDir || !fs.existsSync(runDir)) {
    return { removedFiles, reclaimedBytes };
  }
  let entries;
  try {
    entries = fs.readdirSync(runDir, { withFileTypes: true });
  } catch {
    return { removedFiles, reclaimedBytes };
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = path.join(runDir, entry.name);
    if (entry.name.startsWith('daemon-spawn-') && entry.name.endsWith('.lock')) {
      try {
        const st = fs.statSync(full);
        if (nowMs - st.mtimeMs >= staleLockAgeMs) {
          fs.unlinkSync(full);
          removedFiles += 1;
          reclaimedBytes += st.size;
        }
      } catch (err) {
        noteSuppressed('cli:doctor_reap_spawn_lock', err);
      }
      continue;
    }
    if (entry.name.startsWith('daemon-') && entry.name.endsWith('.pid')) {
      try {
        const st = fs.statSync(full);
        let alive = false;
        try {
          const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
          alive = isPidAliveForGc(parsed?.pid);
        } catch {
          alive = false;
        }
        if (!alive) {
          fs.unlinkSync(full);
          removedFiles += 1;
          reclaimedBytes += st.size;
        }
      } catch (err) {
        noteSuppressed('cli:doctor_reap_daemon_pid', err);
      }
    }
  }
  return { removedFiles, reclaimedBytes };
}

function enforceIdxCacheCap(cacheDir, maxIdxFiles = 100) {
  let removedFiles = 0;
  let reclaimedBytes = 0;
  if (!cacheDir || !fs.existsSync(cacheDir)) {
    return { removedFiles, reclaimedBytes };
  }
  try {
    const idxFiles = fs
      .readdirSync(cacheDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.idx.json'))
      .map((e) => {
        const full = path.join(cacheDir, e.name);
        const st = fs.statSync(full);
        return { full, mtimeMs: st.mtimeMs, size: st.size };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of idxFiles.slice(maxIdxFiles)) {
      try {
        fs.unlinkSync(stale.full);
        removedFiles += 1;
        reclaimedBytes += stale.size;
      } catch (err) {
        noteSuppressed('cli:doctor_unlink_stale_idx', err);
      }
    }
  } catch (err) {
    noteSuppressed('cli:doctor_enforce_idx_cap', err);
  }
  return { removedFiles, reclaimedBytes };
}

function pruneDoctorFts5Db(fts5DbPath, nowMs, retentionDays) {
  if (!fs.existsSync(fts5DbPath)) return { skipped: true, deletedRows: 0, vacuumed: false };
  let db = null;
  try {
    db = openBurnoffDb(fts5DbPath, { readOnly: false });
    if (isSqliteUnavailable(db)) {
      db = null;
      return { skipped: true, reason: 'sqlite_unavailable', deletedRows: 0, vacuumed: false };
    }
    return pruneExpiredFts5LogsSync(db, nowMs, retentionDays, { force: true, allowVacuum: true });
  } finally {
    if (db) {
      try {
        db.close();
      } catch (err) {
        noteSuppressed('cli:doctor_close_fts5_db', err);
      }
    }
  }
}

function reapDoctorStateSubdirs(explicitHomeDir, cutoffMs) {
  const stateRootDir = path.join(getBurnoffHomeDir(explicitHomeDir), 'state');
  let removedFiles = 0;
  let reclaimedBytes = 0;
  if (!fs.existsSync(stateRootDir)) return { removedFiles, reclaimedBytes };
  try {
    for (const ent of fs.readdirSync(stateRootDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const sub = reapStaleCacheFiles(path.join(stateRootDir, ent.name), cutoffMs);
      removedFiles += sub.removedFiles;
      reclaimedBytes += sub.reclaimedBytes;
    }
  } catch (err) {
    noteSuppressed('cli:doctor_reap_state_root', err);
  }
  return { removedFiles, reclaimedBytes };
}

function runDoctorGarbageCollection({ cwd, explicitHomeDir, fts5DbPath, policy, nowMs, maxCacheAgeDays }) {
  const retentionDays = Number(policy?.postTool?.retentionDays ?? 30);
  const fts5Pruned = pruneDoctorFts5Db(fts5DbPath, nowMs, retentionDays);
  const cutoffMs = nowMs - maxCacheAgeDays * 24 * 60 * 60 * 1000;
  const homeCacheDir = getBurnoffCacheDir(explicitHomeDir);
  const homeCacheReaped = reapStaleCacheFiles(homeCacheDir, cutoffMs);
  const idxCapReaped = enforceIdxCacheCap(homeCacheDir, 100);
  const wsCacheReaped = reapStaleCacheFiles(path.join(cwd, '.claude', 'cache'), cutoffMs);
  const wsArtifactsReaped = reapStaleCacheFiles(path.join(cwd, '.claude', 'cache', 'artifacts'), cutoffMs);
  const stateReaped = reapDoctorStateSubdirs(explicitHomeDir, cutoffMs);
  pruneFireLog(cwd, { homeDir: explicitHomeDir, maxAgeDays: retentionDays, nowMs });
  const ledgerRotation = rotateMonthlyLedger({ homeDir: explicitHomeDir, nowMs });
  const runFilesReaped = reapStaleRunFiles(getBurnoffRunDir(explicitHomeDir), nowMs);
  return {
    performed: true,
    maxCacheAgeDays,
    fts5Pruned,
    reapedCacheFiles:
      homeCacheReaped.removedFiles +
      idxCapReaped.removedFiles +
      wsCacheReaped.removedFiles +
      wsArtifactsReaped.removedFiles +
      stateReaped.removedFiles +
      runFilesReaped.removedFiles,
    reclaimedBytes:
      homeCacheReaped.reclaimedBytes +
      idxCapReaped.reclaimedBytes +
      wsCacheReaped.reclaimedBytes +
      wsArtifactsReaped.reclaimedBytes +
      stateReaped.reclaimedBytes +
      runFilesReaped.reclaimedBytes,
    ledgerRotation
  };
}

function areDoctorHooksDegraded(hooks, antigravityHooks, hookHealth) {
  const hookHealthFailed = Boolean(
    hookHealth && ((hookHealth.claudeCode?.errors || 0) > 0 || (hookHealth.antigravity?.failures || 0) > 0)
  );
  const agHealthy =
    !antigravityHooks.installed || !antigravityHooks.healthCheck?.checked || antigravityHooks.healthCheck.ok;
  return (
    (hooks.installed && !hooks.postToolFailureHook) ||
    Boolean(hooks.preSkillShellVersionWarning) ||
    Boolean(antigravityHooks.project?.gitTracked) ||
    !agHealthy ||
    hookHealthFailed
  );
}

function evaluateDoctorHealthStatus({ nodeSupported, nativeSqlite, policy, hooks, antigravityHooks, hookHealth }) {
  const anyHooksInstalled = hooks.installed || antigravityHooks.installed;
  const claudeTargetMissing = Boolean(hooks.installed && hooks.targetHealth?.checked && !hooks.targetHealth.ok);
  const agErrorText = String(antigravityHooks.healthCheck?.error || '');
  const agTargetMissing = Boolean(
    antigravityHooks.installed &&
    antigravityHooks.healthCheck?.checked &&
    !antigravityHooks.healthCheck.ok &&
    /(?:Hook target missing|MODULE_NOT_FOUND|Cannot find module|ENOENT|missing hook|missing target)/i.test(agErrorText)
  );
  const hasMissingTargets = claudeTargetMissing || agTargetMissing;
  const hooksDegraded = areDoctorHooksDegraded(hooks, antigravityHooks, hookHealth);
  const status = !nodeSupported
    ? 'ERROR'
    : hasMissingTargets
      ? 'FAIL'
      : !nativeSqlite || policy.parseError || !anyHooksInstalled || hooksDegraded
        ? 'WARN'
        : 'OK';
  return { status, hasMissingTargets };
}

function buildDoctorReportPayload({
  nodeSupported,
  hasMissingTargets,
  status,
  cwd,
  explicitHomeDir,
  nodeVersion,
  nativeSqlite,
  policy,
  hooks,
  antigravityHooks,
  hookHealth,
  ipcPath,
  daemonPing,
  fts5DbPath,
  fts5Stats,
  ledgerSummary,
  atomicIo,
  gcResult,
  safetyBackstop,
  parseCoverage,
  effectiveMode
}) {
  const legacyFallback = detectLegacyFallbackDb(fts5DbPath);
  return {
    ok: nodeSupported && !hasMissingTargets,
    status,
    cwd,
    burnoffHome: getBurnoffHomeDir(explicitHomeDir),
    node: {
      version: nodeVersion,
      supported: nodeSupported,
      minVersion: MIN_NODE_VERSION,
      recommendedSqliteVersion: NATIVE_SQLITE_NODE_VERSION
    },
    sqlite: {
      nativeFts5: nativeSqlite,
      mode: nativeSqlite ? 'node:sqlite' : 'unavailable (requires Node >= 22.13)'
    },
    policy: {
      sourcePath: policy.sourcePath,
      exists: policy.exists,
      mode: effectiveMode?.mode || 'coach',
      modeSource: effectiveMode?.source || 'default',
      modeInvalid: Array.isArray(effectiveMode?.invalid) ? effectiveMode.invalid : [],
      modeMigrationNote: policy.modeMigrationNote || null,
      guardsModeDeprecated: Boolean(policy.guardsModeDeprecated),
      preset: policy.preset || 'all',
      presetExplicit: Boolean(policy.presetExplicit),
      safetyAutoDeprecated: Boolean(policy.safetyAutoDeprecated),
      presetMigrationNote: policy.presetMigrationNote || null,
      unknownPolicyKeys: Array.isArray(policy.unknownPolicyKeys) ? policy.unknownPolicyKeys : [],
      parseError: Boolean(policy.parseError),
      parseErrorMessage: policy.parseErrorMessage || null,
      guardMode: policy.guards?.mode || 'guard',
      postOutputMode: resolvePostOutputMode(policy.postTool),
      strictTestIntegrity: Boolean(policy.guards?.strictTestIntegrity),
      neverClampCodeOffCliff: Boolean(policy.readClamp?.neverClampCodeOffCliff)
    },
    hooks,
    antigravityHooks,
    hookHealth,
    daemon: {
      ipcPath,
      running: Boolean(daemonPing?.pong),
      pid: daemonPing?.pid || null,
      requestCount: daemonPing?.requestCount ?? 0
    },
    fts5: {
      dbPath: fts5DbPath,
      exists: fs.existsSync(fts5DbPath),
      legacyFallbackPath: legacyFallback.exists ? legacyFallback.path : null,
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
    diagnostics: {
      inMemory: getSuppressedDiagnosticsSnapshot(),
      persisted: readPersistedDiagnosticsSummary({ homeDir: explicitHomeDir })
    },
    safetyBackstop,
    parseCoverage,
    gc: gcResult
  };
}

function resolveDoctorEffectiveMode({ cwd, homeDir, nowMs, policy, hooks, antigravityHooks, env }) {
  const primaryClient =
    !hooks.installed && (antigravityHooks.project?.installed || antigravityHooks.global?.installed)
      ? 'antigravity'
      : 'claude-code';
  const ctrl = readWorkspaceControlState({ nowMs }, { cwd, homeDir, client: primaryClient });
  return resolveEffectiveMode({ policy, snoozeDoc: ctrl.doc, env });
}

/**
 * Runs local Burnoff diagnostics and optional `--gc` cache/FTS5/ledger maintenance.
 */
export async function runDoctor(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const explicitHomeDir = typeof options.homeDir === 'string' && options.homeDir.trim() ? options.homeDir.trim() : null;
  const homeDir = explicitHomeDir || getHomeDir();
  const nodeVersion = options.nodeVersion || process.versions.node;
  const nowMs = Number(options.nowMs || Date.now());
  const maxCacheAgeDays = Math.max(1, Number(options.maxCacheAgeDays ?? 14));

  const nodeSupported = isSupportedNodeVersion(nodeVersion);
  const nativeSqlite = hasNativeNodeSqlite(nodeVersion);
  const policy = loadBurnoffPolicy(cwd);
  const hooks = inspectHookWiring(cwd, homeDir, options);
  const antigravityHooks = inspectAntigravityHookWiring(cwd, homeDir, options);
  const fts5DbPath = getDefaultToolLogsDbPath(explicitHomeDir);
  const fts5Stats = getFts5CompressionStats(fts5DbPath, { homeDir: explicitHomeDir });
  const ledgerSummary = getSavedQuotaReceiptSummary({ homeDir: explicitHomeDir, nowMs });
  const atomicIo = getAtomicIoMetrics();
  const hookHealth =
    options.skipHookHealth === true
      ? null
      : checkHookHealth({
          homeDir,
          days: options.hookHealthDays ?? 7,
          claudeProjectsDir: options.claudeProjectsDir ?? null,
          conversationsDir: options.conversationsDir ?? null,
          DatabaseSyncClass: options.DatabaseSyncClass
        });

  const ipcPath = resolveFastIpcPipePath({ cwd, homeDir: explicitHomeDir, ipcPath: options.ipcPath });
  const daemonPing = options.skipDaemonCheck
    ? null
    : await sendDaemonRpc(
        'daemon.ping',
        {},
        { cwd, homeDir: explicitHomeDir, ipcPath: options.ipcPath, requestTimeoutMs: 80 }
      );
  if (hooks.httpTransport?.configured && !options.skipDaemonCheck && hooks.httpTransport.port) {
    const httpTok = readInstallHttpToken({ cwd, homeDir: explicitHomeDir || homeDir });
    const probe = await probeHttpDaemonHealth({ port: hooks.httpTransport.port, authToken: httpTok, timeoutMs: 200 });
    hooks.httpTransport.daemonHealthy = Boolean(probe?.ok);
  }
  const gcResult = options.gc
    ? runDoctorGarbageCollection({ cwd, explicitHomeDir, fts5DbPath, policy, nowMs, maxCacheAgeDays })
    : null;
  const { status, hasMissingTargets } = evaluateDoctorHealthStatus({
    nodeSupported,
    nativeSqlite,
    policy,
    hooks,
    antigravityHooks,
    hookHealth
  });

  const externalGuards = detectExternalSafetyGuards({ cwd, homeDir, noCache: true });
  const safetyMode = policy.guards?.safety || 'off';
  const advisoryNudge =
    safetyMode !== 'on' && !externalGuards.detected
      ? 'No destructive-command guard found; consider installing dcg or cc-safety-net, or run `burnoff init --safety`.'
      : null;
  const safetyBackstop = {
    mode: safetyMode,
    externalGuards: externalGuards.guards,
    advisoryNudge,
    safetyAutoDeprecated: Boolean(policy.safetyAutoDeprecated),
    summary: 'Opt-in backstop (DET-01/DET-02), is not a sandbox -- pair it with one.',
    windowsNote:
      process.platform === 'win32'
        ? 'Core features are tested on native Windows in CI; run `burnoff audit --startup` to inspect client sandbox posture.'
        : 'Run `burnoff audit --startup` to inspect client sandbox posture.'
  };

  const parseCoverageReport = options.skipFormatCoverage
    ? null
    : buildDoctorFormatReport({ cwd, homeDir: explicitHomeDir || homeDir, limit: 5 });
  const effectiveMode = resolveDoctorEffectiveMode({
    cwd,
    homeDir: explicitHomeDir || homeDir,
    nowMs,
    policy,
    hooks,
    antigravityHooks,
    env: options.env
  });

  return buildDoctorReportPayload({
    nodeSupported,
    hasMissingTargets,
    status,
    cwd,
    explicitHomeDir,
    nodeVersion,
    nativeSqlite,
    policy,
    hooks,
    antigravityHooks,
    hookHealth,
    ipcPath,
    daemonPing,
    fts5DbPath,
    fts5Stats,
    ledgerSummary,
    atomicIo,
    gcResult,
    safetyBackstop,
    parseCoverage: parseCoverageReport,
    effectiveMode
  });
}

function formatDiagnosticsLine(diagnostics = {}) {
  const merged = new Map();
  for (const [site, info] of Object.entries(diagnostics?.inMemory?.bySite || {})) {
    merged.set(site, (merged.get(site) || 0) + Number(info?.count || 0));
  }
  for (const [site, count] of Object.entries(diagnostics?.persisted?.bySite || {})) {
    merged.set(site, (merged.get(site) || 0) + Number(count || 0));
  }
  const entries = [...merged.entries()].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  const total = entries.reduce((sum, [, n]) => sum + n, 0);
  if (total === 0) return '  Diagnostics   : 0 suppressed errors';
  const top = entries
    .slice(0, 5)
    .map(([site, n]) => `${site}=${n}`)
    .join(', ');
  return `  Diagnostics   : ${total} suppressed error(s) (${top})`;
}

function formatDoctorClientStatus(report = {}) {
  const h = report.hooks || {};
  const claudeLine = h.installed
    ? `installed (${h.scope === 'global' ? '~/.claude/settings.json' : '.claude/settings.local.json'}) [PostToolUseFailure=${h.postToolFailureHook ? 'ok' : 'missing'}]`
    : 'not installed';
  const ag = report.antigravityHooks || {};
  const agBase = ag.project?.installed
    ? 'installed (.agents/hooks.json)'
    : ag.global?.installed
      ? 'installed (~/.gemini/config/hooks.json)'
      : 'not installed';
  const agHealth = ag.healthCheck || {};
  const agProbe = agHealth.checked
    ? agHealth.ok
      ? ' [probe=ok]'
      : ` [probe=failed: ${agHealth.error || 'error'}]`
    : '';
  const agTrackedWarn = ag.project?.gitTracked
    ? ' [WARN: git-tracked — .git/info/exclude cannot hide machine-local paths]'
    : '';
  return { claudeLine, agLine: `${agBase}${agProbe}${agTrackedWarn}` };
}

function formatDoctorRuntimeLines(report, claudeLine, agLine) {
  const node = report.node || {};
  const pol = report.policy || {};
  const fts = report.fts5 || {};
  const led = report.ledger || {};
  const aio = report.atomicIo || {};
  const sq = report.sqlite || {};
  const dm = report.daemon || {};
  const hk = report.hooks || {};
  const nodeLabel = node.supported ? 'supported' : `requires >=${node.minVersion}`;
  const polLabel = pol.exists ? pol.sourcePath : 'defaults (no .burnoff.yaml)';
  const daemonLine = dm.running ? `running (pid=${dm.pid})` : 'stopped (cold fallback active)';
  const excludeLabel = hk.gitExcludeProtected ? 'yes' : 'no';
  return [
    `Burnoff Doctor: ${report.status || 'UNKNOWN'}`,
    `  Node.js       : v${node.version || 'unknown'} (${nodeLabel})`,
    `  SQLite FTS5   : ${sq.mode || 'unknown'}`,
    `  Burnoff Home  : ${report.burnoffHome || ''}`,
    `  Policy        : ${polLabel} [preset=${pol.preset || 'all'}, mode=${pol.mode || 'coach'} (${pol.modeSource || 'default'}), postOutputMode=${pol.postOutputMode || 'replace'}]`,
    `  Claude Hooks  : ${claudeLine} | git exclude=${excludeLabel}`,
    `  Antigravity   : ${agLine}`,
    `  Warm Daemon   : ${daemonLine}`,
    `  FTS5 Archive  : ${fts.logCount ?? 0} logs (~${fts.formattedSavedK || '0.0k'} tok compressed)`,
    `  Ledger        : $${Number(led.avoidedWriteUSD || 0).toFixed(4)} avoided | $${Number(led.platformCacheUSD || 0).toFixed(4)} cache discount (${led.entryCount ?? 0} receipts)`,
    `  Atomic I/O    : ${aio.renameRetries ?? 0} rename retries, ${aio.renameExhausted ?? 0} exhausted, ${aio.lockTimeoutSkips ?? 0} writes skipped on lock timeout`
  ];
}

function formatDoctorPolicyAndSafetyLines(report) {
  const pol = report.policy || {};
  const safety = report.safetyBackstop || {};
  const ext = Array.isArray(safety.externalGuards) ? safety.externalGuards : [];
  const extGuards = ext.length > 0 ? ` (external: ${ext.join(', ')})` : '';
  const safetySummary = safety.summary || 'Opt-in backstop, is not a sandbox -- pair it with one.';
  const lines = [`  Safety Backstop: mode=${safety.mode || 'off'}${extGuards} -- ${safetySummary}`];
  if (safety.advisoryNudge) lines.push(`  Safety Advice : ${safety.advisoryNudge}`);
  if (Array.isArray(pol.unknownPolicyKeys) && pol.unknownPolicyKeys.length > 0) {
    lines.push(`  Policy WARN   : Unknown .burnoff.yaml key(s): ${pol.unknownPolicyKeys.join(', ')}`);
  }
  if (pol.guardsModeDeprecated) {
    lines.push('  Policy WARN   : `guards.mode` is deprecated; use top-level `mode: off|coach|auto` instead.');
  }
  if (Array.isArray(pol.modeInvalid) && pol.modeInvalid.length > 0) {
    const desc = pol.modeInvalid.map((e) => `${e.source}=${JSON.stringify(e.value)}`).join(', ');
    lines.push(`  Policy WARN   : Invalid mode value(s) (${desc}); expected off, coach, or auto.`);
  }
  if (pol.safetyAutoDeprecated) {
    lines.push(
      '  Safety WARN   : `guards.safety: auto` is deprecated and treated as `off`. Set `guards.safety: on` (or run `burnoff init --safety`) to enable.'
    );
  }
  lines.push(formatDiagnosticsLine(report.diagnostics));
  return lines;
}

function formatDoctorHookWarnings(report = {}) {
  const lines = [];
  const hooks = report.hooks || {};
  const targetHealth = hooks.targetHealth;
  if (targetHealth?.checked && !targetHealth.ok) {
    lines.push(`  Claude Target : FAIL (${targetHealth.error || 'missing hook target'})`);
  }
  if (hooks.preSkillShellVersionWarning) {
    lines.push(`  Claude Compat : WARN (${hooks.preSkillShellVersionWarning})`);
  }
  const ht = hooks.httpTransport;
  if (ht?.configured) {
    const healthLabel =
      ht.daemonHealthy === true ? 'healthy' : ht.daemonHealthy === false ? 'unreachable' : 'unchecked';
    const failSafeLabel = ht.onFailureBlockConfigured ? 'onFailure=block' : 'WARN: missing onFailure=block';
    const compatSuffix = ht.claudeVersionWarning ? `; WARN: ${ht.claudeVersionWarning}` : '';
    lines.push(
      `  HTTP Transport: port=${ht.port || 'unknown'}, ${failSafeLabel}, daemon=${healthLabel}${compatSuffix}`
    );
  }
  return lines;
}

function formatDoctorFooterWarnings(report = {}) {
  const lines = [];
  const fts = report.fts5 || {};
  const pol = report.policy || {};
  if (fts.legacyFallbackPath) {
    lines.push(
      `  Legacy DB     : ${fts.legacyFallbackPath} (legacy json-v1 file retained on disk; FTS5 now requires Node >=22.13)`
    );
  }
  if (pol.parseError) {
    lines.push(
      `  Policy parse error: ${pol.parseErrorMessage || 'malformed .burnoff.yaml'} (policy defaults are in effect)`
    );
  }
  const gc = report.gc;
  if (gc?.performed) {
    const pruned = gc.fts5Pruned?.deletedRows ?? 0;
    const rotated = gc.ledgerRotation?.rotatedCount ?? 0;
    lines.push(
      `  GC            : pruned=${pruned} FTS5 rows, reaped=${gc.reapedCacheFiles} cache files (${gc.reclaimedBytes} bytes), rotated=${rotated} ledger entries`
    );
  }
  if (pol.presetMigrationNote) lines.push(`  Preset Note   : ${pol.presetMigrationNote}`);
  if (pol.modeMigrationNote) lines.push(`  Mode Note     : ${pol.modeMigrationNote}`);
  const pc = report.parseCoverage;
  if (pc && pc.totalLines > 0) {
    const warnSuffix = pc.unreliableCost ? ' [WARN: >1% unrecognized — run `burnoff doctor --format-report`]' : '';
    lines.push(
      `  Parse Coverage: ${pc.unrecognizedPct}% unrecognized (${pc.unrecognizedLines}/${pc.totalLines} lines)${warnSuffix}`
    );
  }
  if (report.hookHealth) lines.push(...formatHookHealthLines(report.hookHealth));
  return lines;
}

/**
 * Formats a `runDoctor()` report for terminal output.
 */
export function formatDoctorReport(report = {}) {
  const { claudeLine, agLine } = formatDoctorClientStatus(report);
  const lines = [
    ...formatDoctorRuntimeLines(report, claudeLine, agLine),
    ...formatDoctorPolicyAndSafetyLines(report),
    ...formatDoctorHookWarnings(report),
    ...formatDoctorFooterWarnings(report)
  ];
  return lines.join('\n') + '\n';
}

export default {
  runDoctor,
  formatDoctorReport
};
