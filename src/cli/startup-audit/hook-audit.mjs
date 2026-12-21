/**
 * @file src/cli/startup-audit/hook-audit.mjs
 * Strictly read-only static audit for third-party Claude Code hooks (`BO-CFG-20`)
 * and prompt-caching env/TTL configuration (`BO-CFG-23`).
 * Never executes third-party hook commands or spawns child processes.
 */

import fs from 'node:fs';
import path from 'node:path';
import { noteSuppressed } from '../../storage/diagnostics.mjs';
import { compareSemver } from '../../config/semver.mjs';
import { parseJsoncReadOnly } from './jsonc.mjs';

const BURNOFF_HOOK_CMD_RE =
  /\bburnoff\b|pre-tool-guard\.mjs|post-tool-sanitizer\.mjs|prompt-guard|session-hook|model-switch-hook|hook-shim\.mjs|fast-client\.mjs/i;
const HIGH_OUTPUT_UPS_CMD_RE = /\b(?:git\s+(?:status|diff|log)|find|tree|cat|env|printenv|ps)\b|\bls\s+-/i;
const BROAD_OR_SHELL_POST_MATCHER_RE = /^$|^\*$|^\.\*$|Bash|PowerShell/i;
const EXIT2_BLOCK_RE = /(?:\bexit\s+2\b|process\.exit\s*\(\s*2\s*\)|sys\.exit\s*\(\s*2\s*\)|"decision"\s*:\s*"block")/;
const UPDATED_OUTPUT_RE = /updatedToolOutput|updatedMCPToolOutput/;
const LOCAL_SCRIPT_TOKEN_RE =
  /(?:"([^"\r\n]+\.(?:sh|mjs|js|cjs|py|ps1))"|'([^'\r\n]+\.(?:sh|mjs|js|cjs|py|ps1))'|([^\s"'`]+\.(?:sh|mjs|js|cjs|py|ps1)))/gi;
const MAX_HOOK_SCRIPT_BYTES = 32 * 1024;

/**
 * Returns true when a hook command belongs to Burnoff itself.
 */
export function isBurnoffHookCommand(cmd = '') {
  return BURNOFF_HOOK_CMD_RE.test(String(cmd || ''));
}

function readLocalHookScriptText(command = '', { cwd = '', homeDir = '', repoOnly = false } = {}) {
  const chunks = [];
  const rawCmd = String(command || '');
  const re = new RegExp(LOCAL_SCRIPT_TOKEN_RE.source, LOCAL_SCRIPT_TOKEN_RE.flags);
  for (const m of rawCmd.matchAll(re)) {
    const token = String(m[1] || m[2] || m[3] || '').trim();
    if (!token) continue;
    let resolved = '';
    if (token.startsWith('~/') || token.startsWith('~\\')) {
      if (repoOnly || !homeDir) continue;
      resolved = path.resolve(homeDir, token.slice(2));
    } else if (path.isAbsolute(token)) {
      if (repoOnly && cwd) {
        const rel = path.relative(path.resolve(cwd), path.resolve(token));
        if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
      }
      resolved = path.resolve(token);
    } else if (cwd) {
      resolved = path.resolve(cwd, token);
    }
    if (!resolved) continue;
    try {
      const st = fs.statSync(resolved);
      if (!st.isFile() || st.size === 0 || st.size > MAX_HOOK_SCRIPT_BYTES) continue;
      chunks.push(fs.readFileSync(resolved, 'utf8'));
    } catch (err) {
      noteSuppressed('cli:hook_audit_read_local_script', err);
    }
  }
  return chunks.join('\n');
}

function extractCommandHooksFromGroup(group) {
  if (!group || typeof group !== 'object') return [];
  const out = [];
  const matcher = String(group.matcher || '').trim();
  if (Array.isArray(group.hooks)) {
    for (const h of group.hooks) {
      if (h && typeof h.command === 'string' && h.command.trim()) {
        out.push({ matcher, command: h.command.trim() });
      }
    }
  } else if (typeof group.command === 'string' && group.command.trim()) {
    out.push({ matcher, command: group.command.trim() });
  }
  return out;
}

/**
 * Statically audits configured third-party hooks across settings layers (`BO-CFG-20`).
 */
export function auditConfiguredHooks({ settingsLayers = [], cwd = '', homeDir = '', repoOnly = false } = {}) {
  const userPromptSubmitHooks = [];
  const contextAddingHooks = [];
  const postToolUseHooks = [];
  let thirdPartyHookCount = 0;

  for (const layer of settingsLayers) {
    const hooksObj = layer?.doc?.parsed?.hooks;
    const fileLabel = String(layer?.label || layer?.doc?.path || 'settings.json').replace(/\\/g, '/');
    if (!hooksObj || typeof hooksObj !== 'object' || Array.isArray(hooksObj)) continue;

    for (const [eventName, groups] of Object.entries(hooksObj)) {
      if (!Array.isArray(groups)) continue;
      for (const group of groups) {
        for (const item of extractCommandHooksFromGroup(group)) {
          if (isBurnoffHookCommand(item.command)) continue;
          thirdPartyHookCount += 1;
          const entry = {
            eventName,
            matcher: item.matcher,
            command: item.command,
            file: fileLabel
          };
          if (eventName === 'UserPromptSubmit') {
            userPromptSubmitHooks.push(entry);
            contextAddingHooks.push(entry);
          } else if (eventName === 'SessionStart' || eventName === 'PostModelSwitch') {
            contextAddingHooks.push(entry);
          } else if (eventName === 'PostToolUse') {
            postToolUseHooks.push(entry);
          }
        }
      }
    }
  }

  const lints = [];
  for (const h of userPromptSubmitHooks) {
    if (HIGH_OUTPUT_UPS_CMD_RE.test(h.command)) {
      lints.push({
        ruleId: 'BO-CFG-20',
        severity: 'warn',
        harness: 'claude-code',
        file: h.file,
        message:
          `Volatile UserPromptSubmit Hook Injection (BO-CFG-20): Third-party hook "${h.command.slice(0, 80)}" ` +
          'runs a high-output/volatile command on every prompt, adding uncached per-turn context bloat.',
        remediation: 'Remove volatile git/directory dumps from UserPromptSubmit hooks or move checks on-demand.'
      });
    }
  }

  if (userPromptSubmitHooks.length >= 2) {
    lints.push({
      ruleId: 'BO-CFG-20',
      severity: 'warn',
      harness: 'claude-code',
      file: userPromptSubmitHooks[0].file,
      message:
        `Stacked UserPromptSubmit Hooks (BO-CFG-20): ${userPromptSubmitHooks.length} third-party UserPromptSubmit hooks ` +
        'inject extra context on every prompt turn, inflating uncached suffix tokens.',
      remediation: 'Consolidate or disable redundant UserPromptSubmit hooks.'
    });
  }

  if (contextAddingHooks.length >= 3) {
    lints.push({
      ruleId: 'BO-CFG-20',
      severity: 'info',
      harness: 'claude-code',
      file: contextAddingHooks[0].file,
      message:
        `Stacked Context-Adding Hooks (BO-CFG-20): ${contextAddingHooks.length} third-party hooks across ` +
        'UserPromptSubmit/SessionStart/PostModelSwitch inject context into the session.',
      remediation: 'Keep context-injecting hooks concise and non-volatile.'
    });
  }

  const exit2PostToolHooks = [];
  for (const h of postToolUseHooks) {
    if (!BROAD_OR_SHELL_POST_MATCHER_RE.test(h.matcher)) continue;
    const scriptText = readLocalHookScriptText(h.command, { cwd, homeDir, repoOnly });
    const inspectionText = scriptText ? `${h.command}\n${scriptText}` : h.command;
    if (EXIT2_BLOCK_RE.test(inspectionText) && !UPDATED_OUTPUT_RE.test(inspectionText)) {
      exit2PostToolHooks.push(h);
      lints.push({
        ruleId: 'BO-CFG-20',
        severity: 'warn',
        harness: 'claude-code',
        file: h.file,
        message:
          `Exit-2 PostToolUse Hook Appends Without Replacing (BO-CFG-20): Hook "${h.command.slice(0, 80)}" ` +
          '(matcher "' +
          (h.matcher || '*') +
          '") uses exit 2 / decision:"block" without updatedToolOutput, appending feedback onto raw tool output.',
        remediation:
          'Return hookSpecificOutput.updatedToolOutput (exit 0) instead of exit 2 when trimming or replacing tool output.'
      });
    }
  }

  const status = lints.some((l) => l.severity === 'warn') ? 'warn' : lints.length > 0 ? 'info' : 'pass';

  return {
    status,
    thirdPartyHookCount,
    userPromptSubmitHookCount: userPromptSubmitHooks.length,
    contextAddingHookCount: contextAddingHooks.length,
    exit2PostToolHooks,
    lints
  };
}

export function isTruthyFlag(val) {
  return /^(?:1|true|yes)$/i.test(String(val ?? '').trim());
}

function collectLayerPromptCacheEnv(layer, effectiveEnv, ttlState) {
  const parsed = layer?.doc?.parsed;
  const label = String(layer?.label || layer?.doc?.path || 'settings.json').replace(/\\/g, '/');
  if (!parsed || typeof parsed !== 'object') return;
  if (parsed.env && typeof parsed.env === 'object' && !Array.isArray(parsed.env)) {
    for (const [k, v] of Object.entries(parsed.env)) {
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        effectiveEnv.set(k, { value: String(v).trim(), source: label });
      }
    }
  }
  if (parsed.promptCacheTtl !== undefined && String(parsed.promptCacheTtl).trim() !== '') {
    ttlState.promptCacheTtl = String(parsed.promptCacheTtl).trim();
    ttlState.ttlSource = label;
  }
  if (parsed.subagentPromptCacheTtl !== undefined && String(parsed.subagentPromptCacheTtl).trim() !== '') {
    ttlState.subagentPromptCacheTtl = String(parsed.subagentPromptCacheTtl).trim();
    ttlState.ttlSource = label;
  }
}

export function collectEffectivePromptCacheEnv(settingsLayers, env) {
  const effectiveEnv = new Map();
  const ttlState = { promptCacheTtl: null, subagentPromptCacheTtl: null, ttlSource: '~/.claude/settings.json' };
  for (const layer of settingsLayers) {
    collectLayerPromptCacheEnv(layer, effectiveEnv, ttlState);
  }
  if (env && typeof env === 'object') {
    for (const [k, v] of Object.entries(env)) {
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        effectiveEnv.set(k, { value: String(v).trim(), source: 'env' });
      }
    }
  }
  return { effectiveEnv, ...ttlState };
}

function lintPromptCacheDisableAndForce5m(effectiveEnv, lints) {
  const disableVars = [];
  for (const [key, entry] of effectiveEnv.entries()) {
    if (/^DISABLE_PROMPT_CACHING(?:_.*)?$/i.test(key) && isTruthyFlag(entry.value)) {
      disableVars.push({ name: key, value: entry.value, source: entry.source });
      lints.push({
        ruleId: 'BO-CFG-23',
        severity: 'warn',
        harness: 'claude-code',
        file: entry.source,
        message:
          `Prompt Caching Disabled via Env (BO-CFG-23): ${key}=${entry.value} disables prompt caching ` +
          'and bills full uncached input rates on every turn.',
        remediation: `Unset ${key} or set it to 0 unless debugging a caching outage.`
      });
    }
  }

  const force5mEntry = effectiveEnv.get('FORCE_PROMPT_CACHING_5M');
  const force5m = Boolean(force5mEntry && isTruthyFlag(force5mEntry.value));
  if (force5m) {
    lints.push({
      ruleId: 'BO-CFG-23',
      severity: 'warn',
      harness: 'claude-code',
      file: force5mEntry.source,
      message:
        'Prompt Cache Pinned to 5m TTL (BO-CFG-23): FORCE_PROMPT_CACHING_5M=1 overrides 1h TTL settings ' +
        'and forces cold rebuilds after 5-minute idle gaps.',
      remediation: 'Unset FORCE_PROMPT_CACHING_5M if you want 1h prompt-cache retention.'
    });
  }
  return { disableVars, force5m };
}

function evaluatePromptCacheTtlControls(
  effectiveEnv,
  promptCacheTtl,
  subagentPromptCacheTtl,
  ttlSource,
  force5m,
  lints
) {
  const getEnvVal = (key) => effectiveEnv.get(key)?.value || '';
  const isValidTtl = (v) => v === '5m' || v === '1h';
  const controls = [
    {
      name: 'CLAUDE_CODE_PROMPT_CACHE_TTL',
      value: getEnvVal('CLAUDE_CODE_PROMPT_CACHE_TTL'),
      file: effectiveEnv.get('CLAUDE_CODE_PROMPT_CACHE_TTL')?.source
    },
    {
      name: 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL',
      value: getEnvVal('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL'),
      file: effectiveEnv.get('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL')?.source
    },
    { name: 'promptCacheTtl', value: String(promptCacheTtl || ''), file: ttlSource },
    { name: 'subagentPromptCacheTtl', value: String(subagentPromptCacheTtl || ''), file: ttlSource }
  ];
  for (const c of controls) {
    if (c.value && !isValidTtl(c.value)) {
      lints.push({
        ruleId: 'BO-CFG-23',
        severity: 'warn',
        harness: 'claude-code',
        file: c.file || ttlSource,
        message:
          `Invalid Prompt-Cache TTL Value (BO-CFG-23): ${c.name}=${JSON.stringify(c.value)} is ignored by Claude Code; ` +
          'each TTL control takes exactly "5m" or "1h".',
        remediation: `Set ${c.name} to "5m" or "1h".`
      });
    }
  }

  const mainEnvTtl = isValidTtl(controls[0].value) ? controls[0].value : '';
  const subEnvTtl = isValidTtl(controls[1].value) ? controls[1].value : '';
  const mainSettingTtl = isValidTtl(controls[2].value) ? controls[2].value : '';
  const subSettingTtl = isValidTtl(controls[3].value) ? controls[3].value : '';
  const enable1hEnv = isTruthyFlag(getEnvVal('ENABLE_PROMPT_CACHING_1H'));
  const resolveBucket = (envTtl, settingTtl) => (force5m ? '5m' : envTtl || settingTtl || (enable1hEnv ? '1h' : ''));
  const effectiveMainTtl = resolveBucket(mainEnvTtl, mainSettingTtl);
  const effectiveSubagentTtl = resolveBucket(subEnvTtl, subSettingTtl);

  if (!force5m) {
    for (const [envCtl, envTtl, settingCtl, settingTtl] of [
      [controls[0], mainEnvTtl, controls[2], mainSettingTtl],
      [controls[1], subEnvTtl, controls[3], subSettingTtl]
    ]) {
      if (envTtl === '5m' && settingTtl === '1h') {
        lints.push({
          ruleId: 'BO-CFG-23',
          severity: 'warn',
          harness: 'claude-code',
          file: envCtl.file || ttlSource,
          message:
            `Prompt-Cache TTL Env Override (BO-CFG-23): ${envCtl.name}=5m overrides ${settingCtl.name}="1h" ` +
            '(bucket env vars outrank settings), so this bucket stays on 5m.',
          remediation: `Unset ${envCtl.name} or set it to 1h if you want the 1h setting to apply.`
        });
      }
    }
  }
  return { effectiveMainTtl, effectiveSubagentTtl, mainEnvTtl, subEnvTtl };
}

function appendPromptCache1hOpportunities(isApiOrCloudAuth, ttlInfo, telemetry, ttlSource, lints) {
  const idleGapsOver5m = Number(telemetry?.idleGapsOver5m7d || 0);
  const maxPrefix = Number(telemetry?.maxCachedPrefixTokens || 0);
  if (
    isApiOrCloudAuth &&
    ttlInfo.effectiveMainTtl !== '1h' &&
    !ttlInfo.mainEnvTtl &&
    (idleGapsOver5m > 0 || maxPrefix >= 20_000)
  ) {
    lints.push({
      ruleId: 'BO-CFG-23',
      severity: 'info',
      harness: 'claude-code',
      file: ttlSource,
      message:
        `1h Prompt-Cache TTL Opportunity (BO-CFG-23): API/cloud auth detected with ` +
        `${idleGapsOver5m} idle gap(s) >5m and ~${maxPrefix.toLocaleString('en-US')} max cached prefix tokens, ` +
        'while promptCacheTtl is not set to "1h".',
      remediation:
        'Set "promptCacheTtl": "1h" in settings.json (or ENABLE_PROMPT_CACHING_1H=1) only if sessions regularly pause 5m-60m (1h cache writes are billed at a higher rate than 5m writes).'
    });
  }
  // Subagents sit in the "everything else" bucket: main-conversation controls do not reach them.
  // Only recommend 1h when >5m idle gaps were actually observed, because 1h cache writes cost more than 5m writes.
  if (
    idleGapsOver5m > 0 &&
    Number(telemetry?.subagentSpawns7d || 0) >= 3 &&
    ttlInfo.effectiveSubagentTtl !== '1h' &&
    !ttlInfo.subEnvTtl
  ) {
    lints.push({
      ruleId: 'BO-CFG-23',
      severity: 'info',
      harness: 'claude-code',
      file: ttlSource,
      message:
        `Subagent 1h Cache TTL Opportunity (BO-CFG-23): ${telemetry.subagentSpawns7d} subagent spawns and ` +
        `${idleGapsOver5m} idle gap(s) >5m in 7d without "subagentPromptCacheTtl": "1h".`,
      remediation:
        'Set "subagentPromptCacheTtl": "1h" in settings.json only if long-lived subagents actually experience >5m idle pauses (1h cache writes cost more than 5m writes).'
    });
  }
}

/**
 * Audits `DISABLE_PROMPT_CACHING*`, `FORCE_PROMPT_CACHING_5M`, `ENABLE_PROMPT_CACHING_1H`,
 * and `promptCacheTtl` / `subagentPromptCacheTtl` settings (`BO-CFG-23`).
 */
export function auditPromptCachingEnvAndTtl({
  settingsLayers = [],
  env = process.env,
  telemetry = null,
  repoOnly = false
} = {}) {
  const { effectiveEnv, promptCacheTtl, subagentPromptCacheTtl, ttlSource } = collectEffectivePromptCacheEnv(
    settingsLayers,
    env
  );
  const getEnvVal = (key) => effectiveEnv.get(key)?.value || '';
  const lints = [];
  const { disableVars, force5m } = lintPromptCacheDisableAndForce5m(effectiveEnv, lints);

  const isApiOrCloudAuth = Boolean(
    getEnvVal('ANTHROPIC_API_KEY') ||
    getEnvVal('ANTHROPIC_AUTH_TOKEN') ||
    isTruthyFlag(getEnvVal('CLAUDE_CODE_USE_BEDROCK')) ||
    isTruthyFlag(getEnvVal('CLAUDE_CODE_USE_VERTEX')) ||
    isTruthyFlag(getEnvVal('CLAUDE_CODE_USE_FOUNDRY'))
  );

  // Documented precedence per bucket (Claude Code v2.1.242+): FORCE_PROMPT_CACHING_5M, then the bucket's
  // env var, then the bucket's setting, then ENABLE_PROMPT_CACHING_1H (both buckets), then the default.
  const ttlInfo = evaluatePromptCacheTtlControls(
    effectiveEnv,
    promptCacheTtl,
    subagentPromptCacheTtl,
    ttlSource,
    force5m,
    lints
  );

  if (!repoOnly && !force5m && disableVars.length === 0) {
    appendPromptCache1hOpportunities(isApiOrCloudAuth, ttlInfo, telemetry, ttlSource, lints);
  }

  const status = lints.some((l) => l.severity === 'warn') ? 'warn' : lints.length > 0 ? 'info' : 'pass';
  return {
    status,
    disableVars,
    force5m,
    promptCacheTtl,
    subagentPromptCacheTtl,
    isApiOrCloudAuth,
    lints
  };
}

/**
 * BO-CFG-27: With a custom `CLAUDE_CONFIG_DIR`, Claude Code still walks parent directories for
 * `<ancestor>/.claude/CLAUDE.md`, so a project under the home directory picks up `~/.claude/CLAUDE.md`
 * as an ancestor project file (anthropics/claude-code#80580, acknowledged and kept open). Flags that leak
 * unless the file is listed in `claudeMdExcludes`. Read-only; never modifies settings.
 *
 * Claude Code >= 2.1.347 (breaking change) stops loading `~/.claude` instructions when `CLAUDE_CONFIG_DIR`
 * is set, so on a detected version at or above that the leak warning is replaced by an info note that the
 * file no longer loads (silent when the profile `CLAUDE.md` already imports it). Unknown versions keep the warning.
 */
export const CLAUDE_CONFIG_DIR_ISOLATION_MIN_VERSION = '2.1.347';

function profileClaudeMdImportsHomeRules(resolvedConfigDir) {
  try {
    const text = fs.readFileSync(path.join(resolvedConfigDir, 'CLAUDE.md'), 'utf8');
    return /^\s*@~[\\/]\.claude[\\/]CLAUDE\.md\s*$/m.test(text);
  } catch (err) {
    noteSuppressed('cli:config_dir_profile_claude_md_read', err);
    return false;
  }
}

export function auditClaudeConfigDirAncestorLeak({
  settingsLayers = [],
  env = process.env,
  cwd = '',
  homeDir = '',
  repoOnly = false,
  claudeCodeVersion = null
} = {}) {
  const result = { status: 'pass', configDir: null, leakedFile: null, estTokens: 0, lints: [] };
  if (repoOnly || !homeDir || !cwd) return result;

  let configDir = '';
  let configSource = 'env';
  const excludes = [];
  for (const layer of settingsLayers) {
    const parsed = layer?.doc?.parsed;
    if (!parsed || typeof parsed !== 'object') continue;
    const label = String(layer?.label || layer?.doc?.path || 'settings.json').replace(/\\/g, '/');
    const v = parsed.env && typeof parsed.env === 'object' ? parsed.env.CLAUDE_CONFIG_DIR : undefined;
    if (typeof v === 'string' && v.trim()) {
      configDir = v.trim();
      configSource = label;
    }
    if (Array.isArray(parsed.claudeMdExcludes)) {
      for (const e of parsed.claudeMdExcludes) if (typeof e === 'string' && e.trim()) excludes.push(e.trim());
    }
  }
  if (env && typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim()) {
    configDir = env.CLAUDE_CONFIG_DIR.trim();
    configSource = 'env';
  }
  if (!configDir) return result;

  const norm = (p) => path.resolve(String(p)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const expandHome = (p) => String(p).replace(/^~(?=$|[\\/])/, homeDir);
  const resolvedConfigDir = path.resolve(expandHome(configDir));
  const defaultDir = path.join(homeDir, '.claude');
  // Using the default profile location is not a separate profile, so there is nothing to leak.
  if (norm(resolvedConfigDir) === norm(defaultDir)) return result;

  const homeNorm = norm(homeDir);
  const cwdNorm = norm(cwd);
  if (cwdNorm === homeNorm || !cwdNorm.startsWith(`${homeNorm}/`)) return result;

  const leaked = path.join(defaultDir, 'CLAUDE.md');
  if (!fs.existsSync(leaked)) return result;
  const isolated =
    Boolean(claudeCodeVersion) &&
    Number(compareSemver(String(claudeCodeVersion), CLAUDE_CONFIG_DIR_ISOLATION_MIN_VERSION) ?? -1) >= 0;
  if (isolated) {
    if (profileClaudeMdImportsHomeRules(resolvedConfigDir)) return result;
    const homeRulesLabel = leaked.replace(/\\/g, '/');
    result.status = 'info';
    result.configDir = resolvedConfigDir.replace(/\\/g, '/');
    result.lints.push({
      ruleId: 'BO-CFG-27',
      severity: 'info',
      harness: 'claude-code',
      file: configSource,
      message:
        `CLAUDE_CONFIG_DIR Isolation (BO-CFG-27): CLAUDE_CONFIG_DIR=${result.configDir} is set and Claude Code v${claudeCodeVersion} ` +
        `(>= ${CLAUDE_CONFIG_DIR_ISOLATION_MIN_VERSION}) is in use, so ${homeRulesLabel} and ~/.claude/rules no longer load in this profile.`,
      remediation:
        `Nothing to do if that is intended. To keep those instructions, add "@~/.claude/CLAUDE.md" to ${result.configDir}/CLAUDE.md ` +
        `and link ${result.configDir}/rules to ~/.claude/rules.`
    });
    return result;
  }
  const configDirSettingsRes = parseJsoncReadOnly(path.join(resolvedConfigDir, 'settings.json'));
  const configDirSettings = configDirSettingsRes.parseOk ? configDirSettingsRes.parsed : null;
  if (configDirSettings && Array.isArray(configDirSettings.claudeMdExcludes)) {
    for (const e of configDirSettings.claudeMdExcludes) if (typeof e === 'string' && e.trim()) excludes.push(e.trim());
  }
  const leakedNorm = norm(leaked);
  if (excludes.some((e) => norm(expandHome(e)) === leakedNorm)) return result;

  let estTokens;
  try {
    estTokens = Math.ceil(fs.statSync(leaked).size / 4);
  } catch {
    estTokens = 0; // ignore: unreadable size
  }
  const leakedLabel = leaked.replace(/\\/g, '/');
  result.status = 'warn';
  result.configDir = resolvedConfigDir.replace(/\\/g, '/');
  result.leakedFile = leakedLabel;
  result.estTokens = estTokens;
  result.lints.push({
    ruleId: 'BO-CFG-27',
    severity: 'warn',
    harness: 'claude-code',
    file: configSource,
    message:
      `CLAUDE_CONFIG_DIR Ancestor CLAUDE.md Leak (BO-CFG-27): CLAUDE_CONFIG_DIR=${result.configDir} is set, but this project is under your home directory, ` +
      `so Claude Code also loads ${leakedLabel} (~${estTokens.toLocaleString('en-US')} est. tok) as an ancestor project file every session (anthropics/claude-code#80580).`,
    remediation:
      `Add "${leakedLabel}" to "claudeMdExcludes" in ${result.configDir}/settings.json, or keep isolated projects outside your home directory. ` +
      'One report on #80580 says the exclude did not take effect in the VS Code extension; verify with a fresh session.'
  });
  return result;
}

export const KNOWN_LSP_PLUGIN_BINARIES = Object.freeze({
  'typescript-lsp': Object.freeze(['typescript-language-server', 'vtsls']),
  'vtsls-lsp': Object.freeze(['vtsls', 'typescript-language-server']),
  'pyright-lsp': Object.freeze(['pyright-langserver', 'basedpyright-langserver']),
  'gopls-lsp': Object.freeze(['gopls']),
  'rust-analyzer-lsp': Object.freeze(['rust-analyzer']),
  'clangd-lsp': Object.freeze(['clangd']),
  'jdtls-lsp': Object.freeze(['jdtls']),
  'csharp-lsp': Object.freeze(['csharp-ls', 'OmniSharp']),
  'php-lsp': Object.freeze(['intelephense', 'phpactor']),
  'intelephense-lsp': Object.freeze(['intelephense']),
  'ruby-lsp': Object.freeze(['ruby-lsp', 'solargraph']),
  'lua-lsp': Object.freeze(['lua-language-server']),
  'swift-lsp': Object.freeze(['sourcekit-lsp']),
  'kotlin-lsp': Object.freeze(['kotlin-language-server']),
  'elixir-lsp': Object.freeze(['elixir-ls', 'language_server.sh'])
});

function readJsonFileReadOnly(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    noteSuppressed('cli:hook_audit_read_plugin_json', err);
    return null;
  }
}

function isExecutableFileAtPath(candidatePath, platform = process.platform) {
  try {
    const st = fs.statSync(candidatePath);
    if (!st.isFile()) return false;
    if (platform === 'win32') return true;
    return (st.mode & 0o111) !== 0;
  } catch (err) {
    noteSuppressed('cli:hook_audit_stat_binary', err);
    return false;
  }
}

/**
 * Strictly read-only PATH lookup for an executable binary (never spawns `which`/`where`).
 */
export function isBinaryAvailableOnPath(
  binName = '',
  { env = process.env, platform = process.platform, binaryResolver = null } = {}
) {
  const raw = String(binName || '').trim();
  if (!raw) return false;
  if (typeof binaryResolver === 'function') {
    return Boolean(binaryResolver(raw));
  }
  if (path.isAbsolute(raw) || raw.includes('/') || raw.includes('\\')) {
    return isExecutableFileAtPath(raw, platform);
  }
  const pathVal = String(env?.PATH ?? env?.Path ?? '').trim();
  if (!pathVal) return false;
  const sep = platform === 'win32' ? ';' : ':';
  const dirs = pathVal
    .split(sep)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  if (dirs.length === 0) return false;

  if (platform === 'win32') {
    const pathextRaw = String(env?.PATHEXT ?? '.EXE;.CMD;.BAT;.COM');
    const exts = pathextRaw
      .split(';')
      .map((e) => e.trim())
      .filter(Boolean)
      .map((e) => (e.startsWith('.') ? e : `.${e}`));
    const hasExt = path.extname(raw) !== '';
    for (const dir of dirs) {
      if (hasExt && isExecutableFileAtPath(path.join(dir, raw), platform)) {
        return true;
      }
      for (const ext of exts) {
        if (isExecutableFileAtPath(path.join(dir, `${raw}${ext}`), platform)) {
          return true;
        }
        if (isExecutableFileAtPath(path.join(dir, `${raw}${ext.toLowerCase()}`), platform)) {
          return true;
        }
      }
    }
    return false;
  }

  for (const dir of dirs) {
    if (isExecutableFileAtPath(path.join(dir, raw), platform)) {
      return true;
    }
  }
  return false;
}

function loadInstalledPluginPaths(homeDir = '') {
  const map = new Map();
  if (!homeDir) return map;
  const registry = readJsonFileReadOnly(path.join(homeDir, '.claude', 'plugins', 'installed_plugins.json'));
  if (!registry) return map;
  const entriesSource =
    registry.plugins && typeof registry.plugins === 'object' && !Array.isArray(registry.plugins)
      ? registry.plugins
      : registry;
  for (const [pluginId, rawVal] of Object.entries(entriesSource)) {
    if (!pluginId || pluginId === 'version') continue;
    let installPath = '';
    if (typeof rawVal === 'string') {
      installPath = rawVal.trim();
    } else if (Array.isArray(rawVal)) {
      for (const item of rawVal) {
        if (item && typeof item === 'object' && typeof item.installPath === 'string' && item.installPath.trim()) {
          installPath = item.installPath.trim();
          break;
        }
      }
    } else if (rawVal && typeof rawVal === 'object' && typeof rawVal.installPath === 'string') {
      installPath = rawVal.installPath.trim();
    }
    if (installPath) map.set(pluginId, installPath);
  }
  return map;
}

function extractPluginLspCommands(installPath = '') {
  const root = String(installPath || '').trim();
  if (!root || !fs.existsSync(root)) return [];
  const commands = new Set();
  const collectServers = (serversObj) => {
    if (!serversObj || typeof serversObj !== 'object' || Array.isArray(serversObj)) return;
    for (const cfg of Object.values(serversObj)) {
      if (!cfg || typeof cfg !== 'object') continue;
      const rawCmd = typeof cfg.command === 'string' ? cfg.command.trim() : '';
      if (!rawCmd) continue;
      const unquoted = rawCmd.replace(/^"([^"]+)"[\s\S]*$/, '$1').replace(/^'([^']+)'[\s\S]*$/, '$1');
      const token = unquoted === rawCmd ? rawCmd.split(/\s+/)[0] : unquoted;
      if (token) commands.add(token);
    }
  };
  collectServers(readJsonFileReadOnly(path.join(root, '.lsp.json')));
  const manifest = readJsonFileReadOnly(path.join(root, '.claude-plugin', 'plugin.json'));
  if (manifest?.lspServers) {
    collectServers(manifest.lspServers);
  }
  return [...commands];
}

/**
 * Audits enabled code-intelligence / LSP plugins whose language-server binary is missing on PATH (`BO-CFG-21`).
 */
export function auditCodeIntelPluginBinaries({
  settingsLayers = [],
  homeDir = '',
  env = process.env,
  platform = process.platform,
  repoOnly = false,
  binaryResolver = null
} = {}) {
  if (repoOnly && typeof binaryResolver !== 'function') {
    return {
      status: 'pass',
      checkedPlugins: [],
      missingBinaries: [],
      lints: [],
      skippedReason: 'repo_only'
    };
  }

  const pluginState = new Map();
  for (const layer of settingsLayers) {
    const parsed = layer?.doc?.parsed;
    const fileLabel = String(layer?.label || layer?.doc?.path || 'settings.json').replace(/\\/g, '/');
    if (!parsed || typeof parsed !== 'object') continue;
    if (parsed.enabledPlugins && typeof parsed.enabledPlugins === 'object' && !Array.isArray(parsed.enabledPlugins)) {
      for (const [id, enabled] of Object.entries(parsed.enabledPlugins)) {
        const key = String(id || '').trim();
        if (key) pluginState.set(key, { enabled: Boolean(enabled), file: fileLabel });
      }
    }
    if (Array.isArray(parsed.plugins)) {
      for (const entry of parsed.plugins) {
        if (typeof entry === 'string' && entry.trim()) {
          pluginState.set(entry.trim(), { enabled: true, file: fileLabel });
        } else if (entry && typeof entry === 'object') {
          const key = String(entry.id || entry.name || entry.plugin || '').trim();
          if (key) pluginState.set(key, { enabled: entry.enabled !== false, file: fileLabel });
        }
      }
    }
  }

  const installPaths = !repoOnly && homeDir ? loadInstalledPluginPaths(homeDir) : new Map();
  const checkedPlugins = [];
  const missingBinaries = [];
  const lints = [];

  for (const [pluginId, state] of pluginState.entries()) {
    if (!state.enabled) continue;
    const installPath = installPaths.get(pluginId);
    const customCmds = installPath ? extractPluginLspCommands(installPath) : [];
    const baseName = pluginId.replace(/@.*$/, '').toLowerCase();

    if (customCmds.length > 0) {
      const missingCmds = customCmds.filter((cmd) => !isBinaryAvailableOnPath(cmd, { env, platform, binaryResolver }));
      checkedPlugins.push({
        pluginId,
        expected: customCmds,
        found: missingCmds.length === 0,
        file: state.file
      });
      if (missingCmds.length > 0) {
        missingBinaries.push({ pluginId, expected: missingCmds, file: state.file });
        lints.push({
          ruleId: 'BO-CFG-21',
          severity: 'warn',
          harness: 'claude-code',
          file: state.file,
          message:
            `Code-Intelligence Plugin Missing Language Server Binary (BO-CFG-21): Enabled LSP plugin "${pluginId}" ` +
            `requires "${missingCmds.join('" or "')}" on PATH, which was not found. ` +
            'Missing LSP binaries cause mid-session LSP tool withdrawal/flapping and KV prompt-cache invalidation (#81967).',
          remediation: `Install ${missingCmds[0]} on PATH or disable "${pluginId}" in ${state.file} before starting sessions.`
        });
      }
      continue;
    }

    const expected = KNOWN_LSP_PLUGIN_BINARIES[baseName];
    if (!expected) continue;
    const found = expected.some((bin) => isBinaryAvailableOnPath(bin, { env, platform, binaryResolver }));
    checkedPlugins.push({
      pluginId,
      expected: [...expected],
      found,
      file: state.file
    });
    if (!found) {
      missingBinaries.push({ pluginId, expected: [...expected], file: state.file });
      lints.push({
        ruleId: 'BO-CFG-21',
        severity: 'warn',
        harness: 'claude-code',
        file: state.file,
        message:
          `Code-Intelligence Plugin Missing Language Server Binary (BO-CFG-21): Enabled LSP plugin "${pluginId}" ` +
          `requires "${expected.join('" or "')}" on PATH, which was not found. ` +
          'Missing LSP binaries cause mid-session LSP tool withdrawal/flapping and KV prompt-cache invalidation (#81967).',
        remediation: `Install ${expected[0]} on PATH or disable "${pluginId}" in ${state.file} before starting sessions.`
      });
    }
  }

  return {
    status: lints.length > 0 ? 'warn' : 'pass',
    checkedPlugins,
    missingBinaries,
    lints
  };
}

export default {
  isBurnoffHookCommand,
  auditConfiguredHooks,
  auditPromptCachingEnvAndTtl,
  KNOWN_LSP_PLUGIN_BINARIES,
  isBinaryAvailableOnPath,
  auditCodeIntelPluginBinaries
};
