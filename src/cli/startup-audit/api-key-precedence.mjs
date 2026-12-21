/**
 * @file src/cli/startup-audit/api-key-precedence.mjs
 * Startup-audit check for API-key billing precedence (BO-CFG-29).
 */

import fs from 'node:fs';
import path from 'node:path';
import { collectEffectivePromptCacheEnv, isTruthyFlag } from './hook-audit.mjs';

/**
 * BO-CFG-29: `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` outrank a subscription login in Claude Code's
 * authentication precedence, and in non-interactive mode (`claude -p`, Agent SDK, scheduled jobs) the key is
 * always used when present, with no prompt (https://code.claude.com/docs/en/authentication#authentication-precedence).
 * Warns when a key and a saved Claude login are both present, since those runs bill the key at API rates.
 * Only checks that `<config dir>/.credentials.json` exists; never reads it and never echoes the key.
 * On macOS the login lives in the Keychain and cannot be seen, so the finding is an info note there.
 */
export function auditApiKeyBillingPrecedence({
  settingsLayers = [],
  env = process.env,
  homeDir = '',
  platform = process.platform,
  repoOnly = false
} = {}) {
  const result = { status: 'pass', keyVar: null, keySource: null, loginFile: null, lints: [] };
  if (repoOnly || !homeDir) return result;
  const { effectiveEnv } = collectEffectivePromptCacheEnv(settingsLayers, env);
  const get = (key) => effectiveEnv.get(key)?.value || '';
  const keyVar = get('ANTHROPIC_AUTH_TOKEN')
    ? 'ANTHROPIC_AUTH_TOKEN'
    : get('ANTHROPIC_API_KEY')
      ? 'ANTHROPIC_API_KEY'
      : '';
  if (!keyVar) return result;
  // A cloud provider outranks both credentials, a custom gateway is a deliberate key setup, and CI has no login.
  if (
    isTruthyFlag(get('CLAUDE_CODE_USE_BEDROCK')) ||
    isTruthyFlag(get('CLAUDE_CODE_USE_VERTEX')) ||
    isTruthyFlag(get('CLAUDE_CODE_USE_FOUNDRY')) ||
    get('ANTHROPIC_BASE_URL') ||
    get('CI')
  ) {
    return result;
  }
  const keySource = effectiveEnv.get(keyVar)?.source || 'env';
  const configDirRaw = get('CLAUDE_CONFIG_DIR');
  const configDir = configDirRaw
    ? path.resolve(configDirRaw.replace(/^~(?=$|[\\/])/, homeDir))
    : path.join(homeDir, '.claude');
  const loginFile = path.join(configDir, '.credentials.json');
  const loginLabel = loginFile.replace(/\\/g, '/');
  const hasLoginFile = fs.existsSync(loginFile);
  const remediation =
    `If you want those runs on your subscription, unset ${keyVar} for them (for example "env -u ${keyVar} claude -p ...") ` +
    'or scope the key to the tool that needs it. Run /status to see which credential is active.';
  if (hasLoginFile) {
    result.status = 'warn';
    result.lints.push({
      ruleId: 'BO-CFG-29',
      severity: 'warn',
      harness: 'claude-code',
      file: keySource,
      message:
        `API Key Outranks Saved Login (BO-CFG-29): ${keyVar} is set (${keySource}) and a saved Claude login exists at ${loginLabel}. ` +
        'Claude Code uses the key ahead of a subscription login, and non-interactive runs (claude -p, Agent SDK, scheduled jobs) ' +
        'always use it without asking, so they bill at API rates instead of your subscription.',
      remediation
    });
  } else if (platform === 'darwin') {
    result.status = 'info';
    result.lints.push({
      ruleId: 'BO-CFG-29',
      severity: 'info',
      harness: 'claude-code',
      file: keySource,
      message:
        `API Key Billing Precedence (BO-CFG-29): ${keyVar} is set (${keySource}). On macOS a Claude login is stored in the Keychain, ` +
        'which Burnoff does not read; if you are also signed in with a subscription, non-interactive runs (claude -p, Agent SDK, ' +
        'scheduled jobs) still use the key and bill at API rates.',
      remediation
    });
  } else {
    return result;
  }
  result.keyVar = keyVar;
  result.keySource = keySource;
  result.loginFile = loginLabel;
  return result;
}
