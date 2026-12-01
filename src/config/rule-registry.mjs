/**
 * @file src/config/rule-registry.mjs
 * Centralized registry of all active `DET-*` runtime detectors and `BO-*` policy,
 * prompt-cache, harness-quirk, and startup-audit rules in Burnoff.
 */

function def(id, domain, category, defaultSeverity, defaultAction, summary) {
  return Object.freeze({ id, domain, category, defaultSeverity, defaultAction, summary });
}

export const RULE_LIST = Object.freeze([
  // --- Runtime Tool & Loop Detectors (DET-*) ---
  def(
    'DET-01',
    'safety',
    'shell_git',
    'critical',
    'deny',
    'Destructive shell, recursive root/source delete, and git history/hook-bypass guard'
  ),
  def(
    'DET-02',
    'safety',
    'secret_boundary',
    'critical',
    'deny',
    'Sensitive secret, key, and credential read/shell boundary'
  ),
  def(
    'DET-03',
    'safety',
    'protected_files',
    'medium',
    'ask',
    'Protected migration, lockfile, and CI workflow modification ask gate'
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
  def(
    'DET-08',
    'quality',
    'test_integrity',
    'medium',
    'ask',
    'Edit-time test weakening (.skip/.only), assertion-drop, and empty catch guard'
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
  def('DET-11', 'read_clamp', 'huge_file', 'high', 'clamp', '8 MB OOM huge-file head-probe clamp guard'),
  def(
    'DET-12',
    'read_clamp',
    'cliff_shield',
    'medium',
    'clamp',
    '200k/100k pricing-cliff-aware strict Read clamp shield'
  ),
  def('DET-13', 'prompt', 'scope_clarify', 'low', 'advisory', 'Vague multi-domain prompt clarifier coach'),
  def('DET-14', 'prompt', 'batch_prompt', 'low', 'advisory', 'Undersized or redundant turn prompt coaching'),
  def(
    'DET-15',
    'loop',
    'sightseeing',
    'low',
    'advisory',
    'Exploration budget and serial single-read O(N^2) triangle coach'
  ),
  def(
    'DET-17',
    'quality',
    'blind_edit',
    'medium',
    'ask',
    'Plan-first multi-file blind edit gate with zero prior reads/greps'
  ),
  def(
    'DET-18',
    'context',
    'media_eviction',
    'medium',
    'advisory',
    'Raster image and PDF multimodal token and eviction-cliff guard'
  ),
  def('DET-19', 'context', 'thread_rot', 'low', 'advisory', 'Post-git-commit cross-module thread-rot handoff coach'),
  def(
    'DET-20',
    'concurrency',
    'scope_lock_quota',
    'high',
    'ask',
    'Concurrent multi-agent file-scope lock and 5h/7d quota hard brake'
  ),

  // --- Startup Configuration & Environment Audits (BO-CFG-*) ---
  def(
    'BO-CFG-01',
    'startup_audit',
    'jsonc_syntax',
    'warn',
    'advisory',
    'Non-strict JSONC comments or trailing commas in Claude/Antigravity config'
  ),
  def(
    'BO-CFG-02',
    'startup_audit',
    'chrome_key',
    'warn',
    'advisory',
    'Misplaced Chrome enablement key inside settings JSON instead of --chrome CLI flag'
  ),
  def(
    'BO-CFG-03',
    'startup_audit',
    'ssh_override',
    'warn',
    'advisory',
    'SSH remote env/tool override breaking local harness assumptions'
  ),
  def(
    'BO-CFG-04',
    'startup_audit',
    'custom_gateway',
    'warn',
    'advisory',
    'Custom ANTHROPIC_BASE_URL / gateway fallback or header stripping risk'
  ),
  def(
    'BO-CFG-09',
    'startup_audit',
    'retired_pins',
    'warn',
    'advisory',
    'Retired or deprecated model pin / disableArtifact key in config'
  ),
  def(
    'BO-CFG-10',
    'startup_audit',
    'idle_compaction',
    'warn',
    'advisory',
    'Idle auto-compaction ROI risk when clearing warm caches needlessly'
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
    'BO-CFG-12',
    'startup_audit',
    'rule_contradiction',
    'warn',
    'advisory',
    'Conflicting Always/Never directives across loaded rules markdown files'
  ),
  def(
    'BO-CFG-13',
    'startup_audit',
    'model_env',
    'warn',
    'advisory',
    'Unexpected ANTHROPIC_MODEL / default model override mismatch'
  ),
  def(
    'BO-CFG-14',
    'startup_audit',
    'permissions_bloat',
    'warn',
    'advisory',
    'Overly broad or malformed permission globs in Claude settings'
  ),
  def(
    'BO-CFG-15',
    'startup_audit',
    'thinking_budget',
    'warn',
    'advisory',
    'Explicit MAX_THINKING_TOKENS / effort cap conflict with caching/cost'
  ),
  def(
    'BO-CFG-16',
    'startup_audit',
    'skills_frontmatter',
    'warn',
    'advisory',
    'Missing/overlong SKILL.md frontmatter, broad trigger hijacking, or shadowed skills'
  ),
  def(
    'BO-CFG-17',
    'startup_audit',
    'beta_headers',
    'warn',
    'advisory',
    'Experimental beta or prompt-caching suppression flags enabled in settings'
  ),
  def(
    'BO-CFG-18',
    'startup_audit',
    'tool_search',
    'warn',
    'advisory',
    'Suboptimal defer_loading / MCP tool-search threshold configuration'
  ),
  def(
    'BO-CFG-19',
    'startup_audit',
    'antigravity_acp',
    'warn',
    'advisory',
    'Antigravity ACP --agent 4x quota multiplier risk'
  ),
  def(
    'BO-CFG-20',
    'startup_audit',
    'third_party_hooks',
    'warn',
    'advisory',
    'Stacked or cache-busting third-party Pre/Post/UserPromptSubmit hooks'
  ),
  def(
    'BO-CFG-21',
    'startup_audit',
    'lsp_binary',
    'warn',
    'advisory',
    'Enabled code-intelligence LSP plugin missing language server binary on PATH'
  ),
  def(
    'BO-CFG-22',
    'startup_audit',
    'opusplan_toggle',
    'warn',
    'advisory',
    'opusplan mode or skill model frontmatter triggering mid-session cache rebuilds'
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
    'BO-CFG-24',
    'startup_audit',
    'subagent_inherit',
    'warn',
    'advisory',
    'Subagent Model Inherit Overhead leaving expensive parent model on worker skills'
  ),
  def(
    'BO-CFG-25',
    'startup_audit',
    'exclude_defaults',
    'warn',
    'advisory',
    'Antigravity custom agent missing excludeDefaultComponents opportunity'
  ),
  def(
    'BO-CFG-26',
    'startup_audit',
    'cold_subagent_tax',
    'warn',
    'advisory',
    'Cold Subagent Prompt Tax across uncached child tool schemas/instructions'
  ),
  def(
    'BO-CFG-27',
    'startup_audit',
    'config_dir_walk',
    'warn',
    'advisory',
    'Custom CLAUDE_CONFIG_DIR still walking parent directory instructions/hooks'
  ),
  def(
    'BO-CFG-28',
    'startup_audit',
    'safety_posture',
    'info',
    'advisory',
    'Client sandbox & credential deny-rule posture check (non-blocking)'
  ),

  // --- MCP Audit Rules (BO-MCP-*) ---
  def(
    'BO-MCP-05',
    'mcp',
    'schema_bloat',
    'warn',
    'advisory',
    'MCP tool definition (>64-char name / oversized schema) bloat risk'
  ),
  def(
    'BO-MCP-06',
    'mcp',
    'dynamic_tools',
    'warn',
    'advisory',
    'Dynamic MCP tool/prompt list mutation invalidating cached prefix'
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
    'BO-MCP-09',
    'mcp',
    'subagent_mcp_delta',
    'warn',
    'advisory',
    'Per-subagent mcp_instructions_delta context replication overhead'
  ),
  def(
    'BO-MCP-10',
    'mcp',
    'coarse_metatool',
    'warn',
    'advisory',
    'Eager-only coarse MCP meta-tool pattern triggering cache-backfire traps'
  ),
  def(
    'BO-MCP-11',
    'mcp',
    'idle_mcp_runtime',
    'low',
    'advisory',
    'Runtime idle MCP schema bloat with zero mcp__* tool invocations'
  ),

  // --- Prompt Caching, Prefix, Model, Output & Formatting Rules ---
  def(
    'BO-CLF-01',
    'pricing',
    'long_context_cliff',
    'warn',
    'advisory',
    'Approaching model long-context pricing cliff (90% threshold)'
  ),
  def(
    'BO-CMD-01',
    'loop',
    'cmd_refilter',
    'low',
    'advisory',
    'Repeated heavy CLI command re-filtering without intermediate edits'
  ),
  def(
    'BO-EXIT-01',
    'loop',
    'masked_exit_code',
    'low',
    'advisory',
    'Verification command exit code masked by pipe, forced success, or trailing command'
  ),
  def(
    'BO-CMP-01',
    'compaction',
    'state_baton',
    'low',
    'advisory',
    'Bounded PreCompact -> post-compaction STATE baton continuity injection'
  ),
  def(
    'BO-CMP-02',
    'compaction',
    'excessive_compaction',
    'warn',
    'advisory',
    'High compaction cycle count indicating runaway session length'
  ),
  def(
    'BO-FMT-01',
    'formatting',
    'mixed_indent',
    'low',
    'advisory',
    'Post-edit mixed tab/space formatting inconsistency coach'
  ),
  def(
    'BO-FMT-02',
    'formatting',
    'formatter_modified',
    'low',
    'advisory',
    'Auto-formatter modified edited file on disk notice'
  ),
  def(
    'BO-GW-01',
    'prompt_cache',
    'gateway_zero_cache',
    'warn',
    'advisory',
    'Custom gateway / provider zero-cache read diagnostic across >=4096-tok turns'
  ),
  def(
    'BO-MOD-01',
    'model_effort',
    'trivial_opus_edit',
    'low',
    'advisory',
    'Repeated trivial edits on Opus at high/max reasoning effort'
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
    'BO-OUT-01',
    'output',
    'truncation_loop',
    'warn',
    'advisory',
    'Consecutive max_tokens output truncation loops replaying full prompt'
  ),
  def(
    'BO-PFX-01',
    'prompt_cache',
    'prefix_integrity',
    'warn',
    'advisory',
    'Mid-history mutation, resume rebuild, sliding-window cut, or fast-mode toggle breaking prefix'
  ),
  def('BO-POL-01', 'loop', 'poll_loop', 'low', 'advisory', 'Repeated sleep-and-check polling loops across turns'),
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
    'BO-SEC-09',
    'security',
    'self_transcript_read',
    'low',
    'advisory',
    'Self-transcript JSONL read warning (prevents cch= billing hash cache bust)'
  ),
  def(
    'BO-THK-01',
    'model_effort',
    'thinking_spend',
    'low',
    'advisory',
    'High thinking/reasoning token spend telemetry without mid-session effort toggle'
  ),
  def(
    'BO-TPM-01',
    'pricing',
    'openai_tpm_velocity',
    'warn',
    'advisory',
    'OpenAI cached input tokens counted toward TPM rate-limit velocity advisory'
  ),
  def(
    'BO-TTL-01',
    'prompt_cache',
    'idle_ttl_expired',
    'warn',
    'advisory',
    'Prompt idle time exceeded 5m/1h cache TTL before user turn'
  ),
  def(
    'BO-TTL-02',
    'prompt_cache',
    'cold_precompact',
    'warn',
    'advisory',
    'PreCompact fired after cache TTL expired (full cold rebuild on compact)'
  ),
  def(
    'BO-TTL-03',
    'prompt_cache',
    'silent_ttl_downgrade',
    'warn',
    'advisory',
    'Observed prompt-cache TTL dropped silently from 1h to 5m'
  ),
  def(
    'BO-TTL-04',
    'prompt_cache',
    'subagent_wait_ttl',
    'warn',
    'advisory',
    'Subagent wait duration outlived parent prompt-cache TTL'
  ),
  def(
    'BO-TTL-05',
    'prompt_cache',
    'foreground_sleep_ttl',
    'warn',
    'advisory',
    'Single foreground sleep command exceeding active prompt-cache TTL'
  ),

  // --- Upstream Harness Quirk Catalog (BO-HAB-*) ---
  def(
    'BO-HAB-01',
    'harness_quirks',
    'subagent_prompt_tax',
    'info',
    'advisory',
    'Cold child subagent tool-schema/prompt tax quirk telemetry'
  ),
  def(
    'BO-HAB-02',
    'harness_quirks',
    'resume_cache_rebuild',
    'info',
    'advisory',
    'Cold prompt-cache rebuild on --resume/--continue quirk telemetry'
  ),
  def(
    'BO-HAB-03',
    'harness_quirks',
    'toolset_hash_drift',
    'info',
    'advisory',
    'Mid-session toolset/MCP schema hash drift quirk telemetry'
  ),
  def(
    'BO-HAB-04',
    'harness_quirks',
    'lookback_20_blocks',
    'info',
    'advisory',
    'Anthropic 20-block cache breakpoint lookback exhaustion quirk telemetry'
  ),
  def(
    'BO-HAB-05',
    'harness_quirks',
    'compact_warm_miss',
    'info',
    'advisory',
    'Claude 5.5 /compact warm-cache miss quirk telemetry'
  ),
  def(
    'BO-HAB-06',
    'harness_quirks',
    'gateway_zero_cache_quirk',
    'info',
    'advisory',
    'Gateway/proxy cache_control stripping quirk telemetry'
  )
]);

export const RULE_REGISTRY = Object.freeze(Object.fromEntries(RULE_LIST.map((r) => [r.id, r])));

export const CORE_PRESET_RULE_IDS = Object.freeze(
  new Set([
    'DET-01',
    'DET-02',
    'DET-03',
    'DET-04',
    'DET-06',
    'DET-09',
    'DET-10',
    'DET-11',
    'DET-12',
    'BO-PFX-01',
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
