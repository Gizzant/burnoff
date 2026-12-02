/**
 * @file src/config/rule-registry.mjs
 * Centralized registry of all active `DET-*` runtime detectors and `BO-*` policy,
 * prompt-cache, and startup-audit rules in Burnoff (20 high-signal rules).
 */

function def(id, domain, category, defaultSeverity, defaultAction, summary) {
  return Object.freeze({ id, domain, category, defaultSeverity, defaultAction, summary });
}

export const RULE_LIST = Object.freeze([
  // --- Runtime Tool, Safety & Loop Detectors (DET-*) ---
  def(
    'DET-01',
    'safety',
    'shell_git',
    'critical',
    'deny',
    'Opt-in destructive shell, recursive root/source delete, and git history/hook-bypass backstop'
  ),
  def(
    'DET-02',
    'safety',
    'secret_boundary',
    'critical',
    'deny',
    'Opt-in sensitive secret, key, and credential read/shell boundary backstop'
  ),
  def('DET-04', 'loop', 'retry_breaker', 'high', 'ask', 'Consecutive identical tool-failure loop breaker'),
  def(
    'DET-05',
    'subagent',
    'fanout_bloat',
    'medium',
    'advisory',
    'Subagent burst fan-out, prompt-bloat, and unpinned model inheritance guard'
  ),
  def(
    'DET-06',
    'read_clamp',
    'bounded_read',
    'medium',
    'clamp',
    'Bounded Read firewall, unchanged re-read dedup, and overlap interval trim'
  ),
  def(
    'DET-07',
    'read_clamp',
    'stdout_bypass',
    'medium',
    'ask',
    'Shell stdout-flood and cat/type read-clamp bypass guard'
  ),
  def('DET-09', 'loop', 'edit_thrash', 'medium', 'ask', 'Same-file rapid edit-thrash breaker between test runs'),
  def(
    'DET-10',
    'quality',
    'full_rewrite',
    'medium',
    'ask',
    'Full-file Write regurgitation guard on large existing files'
  ),
  def(
    'DET-20',
    'concurrency',
    'scope_lock_quota',
    'high',
    'ask',
    'Concurrent multi-agent file-scope lock, 5h/7d quota, and spend circuit breaker'
  ),

  // --- Prompt-Cache, Pricing & Startup-Audit Rules (BO-*) ---
  def(
    'BO-CFG-01',
    'startup_audit',
    'jsonc_syntax',
    'warn',
    'advisory',
    'Non-strict JSONC comments or trailing commas in Claude/Antigravity config'
  ),
  def(
    'BO-CFG-11',
    'startup_audit',
    'volatile_prefix',
    'warn',
    'advisory',
    'Subagent definition mutation or volatile SessionStart prompt-prefix injection'
  ),
  def(
    'BO-CFG-23',
    'startup_audit',
    'cache_ttl_env',
    'warn',
    'advisory',
    'Prompt-cache TTL pinned suboptimally or prompt caching disabled via env'
  ),
  def(
    'BO-MCP-07',
    'mcp',
    'unused_servers',
    'warn',
    'advisory',
    'Excessive configured MCP servers contributing eager context schema tax'
  ),
  def(
    'BO-CLF-01',
    'pricing',
    'long_context_cliff',
    'warn',
    'advisory',
    'Approaching model long-context pricing cliff (90% threshold)'
  ),
  def(
    'BO-MOD-02',
    'model_effort',
    'model_effort_switch',
    'warn',
    'advisory',
    'Mid-session model, effort, or static prefix file switch invalidating KV cache'
  ),
  def(
    'BO-PFX-01',
    'prompt_cache',
    'prefix_integrity',
    'warn',
    'advisory',
    'Mid-history mutation, resume rebuild, sliding-window cut, or fast-mode toggle breaking prefix'
  ),
  def(
    'BO-READ-01',
    'efficiency',
    'redundant_reads',
    'warn',
    'advisory',
    'Redundant repeated full-file reads detected in session audit'
  ),
  def(
    'BO-RULE-01',
    'startup_audit',
    'rules_bloat',
    'warn',
    'advisory',
    'Always-on rules markdown token/count bloat warning'
  ),
  def(
    'BO-SEC-08',
    'security',
    'git_unexcluded',
    'warn',
    'advisory',
    'Local Burnoff/Claude config unexcluded from git or containing inline secret tokens'
  ),
  def(
    'BO-TTL-01',
    'prompt_cache',
    'idle_ttl_expired',
    'warn',
    'advisory',
    'Prompt idle time exceeded 5m/1h cache TTL before user turn'
  )
]);

export const RULE_REGISTRY = Object.freeze(Object.fromEntries(RULE_LIST.map((r) => [r.id, r])));

export const CORE_PRESET_RULE_IDS = Object.freeze(
  new Set([
    'DET-01',
    'DET-02',
    'DET-04',
    'DET-06',
    'DET-09',
    'DET-10',
    'DET-20',
    'BO-PFX-01',
    'BO-SEC-08',
    ...RULE_LIST.filter((r) => r.domain === 'startup_audit' || r.domain === 'mcp').map((r) => r.id)
  ])
);

export const RULE_PRESETS = Object.freeze({
  core: CORE_PRESET_RULE_IDS,
  all: null
});

/**
 * Returns true if `ruleId` is active under the given preset (`'core'` or `'all'`).
 * @param {string} ruleId
 * @param {string} [preset]
 */
export function isRuleEnabledInPreset(ruleId = '', preset = 'all') {
  if (String(preset || 'all').toLowerCase() !== 'core') return true;
  return CORE_PRESET_RULE_IDS.has(
    String(ruleId || '')
      .trim()
      .toUpperCase()
  );
}

/**
 * Returns frozen metadata for a `DET-*` or `BO-*` rule ID, or `null` if unknown.
 */
export function getRuleMeta(ruleId = '') {
  const key = String(ruleId || '')
    .trim()
    .toUpperCase();
  return Object.prototype.hasOwnProperty.call(RULE_REGISTRY, key) ? RULE_REGISTRY[key] : null;
}

/**
 * Returns `true` if `ruleId` is a registered Burnoff rule.
 */
export function isRegisteredRuleId(ruleId = '') {
  return getRuleMeta(ruleId) !== null;
}

/**
 * Returns all registered rule metadata objects matching `domain`.
 */
export function listRulesByDomain(domain = '') {
  const target = String(domain || '')
    .trim()
    .toLowerCase();
  if (!target) return [];
  return Object.values(RULE_REGISTRY).filter((r) => r.domain === target);
}

/**
 * Returns all registered rule IDs sorted alphabetically.
 */
export function listAllRuleIds() {
  return Object.keys(RULE_REGISTRY).sort();
}

/**
 * Formats all registered rules in `RULE_LIST` as a GFM Markdown table.
 */
export function formatRuleRegistryMarkdownTable() {
  const esc = (val) => String(val ?? '').replace(/\|/g, '\\|');
  const header = ['| ID | Domain | Category | Severity | Action | Summary |', '| --- | --- | --- | --- | --- | --- |'];
  const rows = RULE_LIST.map(
    (r) =>
      `| ${esc(r.id)} | ${esc(r.domain)} | ${esc(r.category)} | ${esc(r.defaultSeverity)} | ${esc(r.defaultAction)} | ${esc(r.summary)} |`
  );
  return [...header, ...rows].join('\n');
}

export default {
  RULE_LIST,
  RULE_REGISTRY,
  getRuleMeta,
  isRegisteredRuleId,
  listRulesByDomain,
  listAllRuleIds,
  formatRuleRegistryMarkdownTable
};
