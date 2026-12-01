/**
 * @file src/cli/startup-audit/posture-check.mjs
 * Non-blocking BO-CFG-28 startup posture audit reporting client sandbox state
 * and credential deny-rule posture on Claude Code and Google Antigravity.
 */

const CREDENTIAL_DENY_PATTERNS = [/\.env/i, /secret/i, /credential/i, /\.ssh/i, /\.aws/i, /id_rsa/i, /\.pem/i];

function layerHasSandboxEnabled(layer) {
  if (!layer || typeof layer !== 'object') return false;
  if (layer.sandbox === true) return true;
  if (layer.sandbox && typeof layer.sandbox === 'object' && layer.sandbox.enabled === true) return true;
  return false;
}

function layersHaveCredentialDenyRule(layers) {
  for (const layer of layers) {
    const denyList = layer?.permissions?.deny;
    if (!Array.isArray(denyList)) continue;
    for (const rule of denyList) {
      const s = String(rule || '');
      if (CREDENTIAL_DENY_PATTERNS.some((re) => re.test(s))) return true;
    }
  }
  return false;
}

/**
 * Evaluates Claude Code OS sandbox and credential deny-rule posture (non-blocking BO-CFG-28).
 */
export function auditClaudeSafetyPosture({ hostPlatform, layers = [], paths = {}, isRepoOnly = false }) {
  const validLayers = layers.filter((l) => l && typeof l === 'object');
  const sandboxEnabled = validLayers.some(layerHasSandboxEnabled);
  const hasCredentialDenyRule = layersHaveCredentialDenyRule(validLayers);
  const targetFile = String(
    isRepoOnly
      ? paths.projectSettings || '.claude/settings.json'
      : paths.userSettings || paths.projectSettings || '.claude/settings.json'
  ).replace(/\\/g, '/');

  const lints = [];
  if (hostPlatform === 'win32') {
    lints.push({
      ruleId: 'BO-CFG-28',
      severity: 'info',
      blocking: false,
      harness: 'claude-code',
      file: targetFile,
      message:
        'Claude Code Sandbox Posture (BO-CFG-28): Claude Code has no native Windows OS sandbox (supported on macOS, Linux, and WSL2 only).',
      remediation:
        'Run inside WSL2 for OS-level sandboxing, or configure explicit `permissions.deny` rules in Claude settings.'
    });
  } else if (!sandboxEnabled) {
    lints.push({
      ruleId: 'BO-CFG-28',
      severity: 'info',
      blocking: false,
      harness: 'claude-code',
      file: targetFile,
      message:
        'Claude Code Sandbox Posture (BO-CFG-28): Built-in OS sandbox is currently off (`sandbox.enabled` not true).',
      remediation: 'Enable `sandbox.enabled: true` in Claude Code settings for process/filesystem isolation.'
    });
  }

  if (!hasCredentialDenyRule) {
    lints.push({
      ruleId: 'BO-CFG-28',
      severity: 'info',
      blocking: false,
      harness: 'claude-code',
      file: targetFile,
      message:
        'Credential Deny-Rule Posture (BO-CFG-28): No `permissions.deny` rule covers `.env` or credential paths (Claude Code sandbox still leaves credential files readable unless denied).',
      remediation:
        'Add explicit `permissions.deny` entries (e.g., `Read(.env*)`, `Read(**/.ssh/*)`) in Claude settings; Burnoff DET-02 acts only as an accident backstop.'
    });
  }

  return {
    ruleId: 'BO-CFG-28',
    status: lints.length > 0 ? 'info' : 'pass',
    blocking: false,
    platform: hostPlatform,
    sandboxEnabled,
    hasCredentialDenyRule,
    lints
  };
}

/**
 * Evaluates Google Antigravity terminal sandbox posture (non-blocking BO-CFG-28).
 */
export function auditAntigravitySafetyPosture({ hostPlatform, projectSettings, userSettings, paths = {} }) {
  const layers = [userSettings?.parsed, projectSettings?.parsed].filter((l) => l && typeof l === 'object');
  const terminalSandboxEnabled = layers.some((l) => l.enableTerminalSandbox === true || l.sandbox?.enabled === true);
  const targetFile = String(
    projectSettings?.path || userSettings?.path || paths.projectHooksJson || '.agents/settings.json'
  ).replace(/\\/g, '/');

  const lints = [];
  if (!terminalSandboxEnabled) {
    lints.push({
      ruleId: 'BO-CFG-28',
      severity: 'info',
      blocking: false,
      harness: 'antigravity',
      file: targetFile,
      message: 'Antigravity Sandbox Posture (BO-CFG-28): `enableTerminalSandbox` is at its default of off.',
      remediation:
        'Enable Antigravity terminal sandboxing (`enableTerminalSandbox: true`) on supported macOS, Linux, or Windows 11 builds.'
    });
  }

  return {
    ruleId: 'BO-CFG-28',
    status: lints.length > 0 ? 'info' : 'pass',
    blocking: false,
    platform: hostPlatform,
    terminalSandboxEnabled,
    lints
  };
}
