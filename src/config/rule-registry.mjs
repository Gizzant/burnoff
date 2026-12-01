/**
 * @file src/config/rule-registry.mjs
 * Centralized registry of all active `DET-*` runtime detectors and `BO-*` policy,
 * prompt-cache, harness-quirk, and startup-audit rules in Burnoff.
 */

function def(id, domain, category, defaultSeverity, defaultAction, summary, owners) {
  return [
    id,
    Object.freeze({
      id,
      domain,
      category,
      defaultSeverity,
      defaultAction,
      summary,
      owners: Object.freeze(owners)
    })
  ];
}

export const RULE_REGISTRY = Object.freeze(
  Object.fromEntries([
    // --- Runtime Tool & Loop Detectors (DET-*) ---
    def(
      'DET-01',
      'safety',
      'shell_git',
      'critical',
      'deny',
      'Destructive shell, recursive root/source delete, and git history/hook-bypass guard',
      ['src/guards/shell-guard.mjs', 'src/guards/pre-tool-engine.mjs']
    ),
    def(
      'DET-02',
      'safety',
      'secret_boundary',
      'critical',
      'deny',
      'Sensitive secret, key, and credential read/shell boundary',
      ['src/guards/shell-guard.mjs', 'src/guards/pre-tool-engine.mjs']
    ),
    def(
      'DET-03',
      'safety',
      'protected_files',
      'medium',
      'ask',
      'Protected migration, lockfile, and CI workflow modification ask gate',
      ['src/guards/shell-guard.mjs', 'src/guards/pre-tool-engine.mjs']
    ),
    def('DET-04', 'loop', 'retry_breaker', 'high', 'ask', 'Consecutive identical tool-failure loop breaker', [
      'src/guards/loop-breaker.mjs',
      'src/guards/pre-tool-engine.mjs'
    ]),
    def(
      'DET-05',
      'subagent',
      'fanout_bloat',
      'medium',
      'advisory',
      'Subagent burst fan-out, prompt-bloat, and unpinned model inheritance guard',
      ['src/guards/loop-breaker.mjs', 'src/guards/pre-tool-engine.mjs']
    ),
    def(
      'DET-06',
      'read_clamp',
      'bounded_read',
      'medium',
      'clamp',
      'Bounded Read firewall, unchanged re-read dedup, and overlap interval trim',
      ['src/guards/read-clamp.mjs', 'src/guards/phase5-detectors.mjs', 'src/guards/pre-tool-engine.mjs']
    ),
    def(
      'DET-07',
      'read_clamp',
      'stdout_bypass',
      'medium',
      'ask',
      'Shell stdout-flood and cat/type read-clamp bypass guard',
      ['src/guards/phase5-detectors.mjs', 'src/guards/pre-tool-engine.mjs']
    ),
    def(
      'DET-08',
      'quality',
      'test_integrity',
      'medium',
      'ask',
      'Edit-time test weakening (.skip/.only), assertion-drop, and empty catch guard',
      ['src/guards/phase5-detectors.mjs', 'src/guards/pre-tool-engine.mjs']
    ),
    def('DET-09', 'loop', 'edit_thrash', 'medium', 'ask', 'Same-file rapid edit-thrash breaker between test runs', [
      'src/guards/phase5-detectors.mjs',
      'src/guards/pre-tool-engine.mjs'
    ]),
    def(
      'DET-10',
      'quality',
      'full_rewrite',
      'medium',
      'ask',
      'Full-file Write regurgitation guard on large existing files',
      ['src/guards/phase5-detectors.mjs', 'src/guards/pre-tool-engine.mjs']
    ),
    def('DET-11', 'read_clamp', 'huge_file', 'high', 'clamp', '8 MB OOM huge-file head-probe clamp guard', [
      'src/guards/read-clamp.mjs'
    ]),
    def(
      'DET-12',
      'read_clamp',
      'cliff_shield',
      'medium',
      'clamp',
      '200k/100k pricing-cliff-aware strict Read clamp shield',
      ['src/guards/read-clamp.mjs']
    ),
    def('DET-13', 'prompt', 'scope_clarify', 'low', 'advisory', 'Vague multi-domain prompt clarifier coach', [
      'src/guards/prompt-guard.mjs'
    ]),
    def('DET-14', 'prompt', 'batch_prompt', 'low', 'advisory', 'Undersized or redundant turn prompt coaching', [
      'src/guards/prompt-guard.mjs'
    ]),
    def(
      'DET-15',
      'loop',
      'sightseeing',
      'low',
      'advisory',
      'Exploration budget and serial single-read O(N^2) triangle coach',
      ['src/guards/pre-tool-engine.mjs']
    ),
    def(
      'DET-17',
      'quality',
      'blind_edit',
      'medium',
      'ask',
      'Plan-first multi-file blind edit gate with zero prior reads/greps',
      ['src/guards/pre-tool-engine.mjs', 'src/guards/prompt-guard.mjs']
    ),
    def(
      'DET-18',
      'context',
      'media_eviction',
      'medium',
      'advisory',
      'Raster image and PDF multimodal token and eviction-cliff guard',
      ['src/guards/pre-tool-engine.mjs']
    ),
    def('DET-19', 'context', 'thread_rot', 'low', 'advisory', 'Post-git-commit cross-module thread-rot handoff coach', [
      'src/guards/pre-tool-engine.mjs'
    ]),
    def(
      'DET-20',
      'concurrency',
      'scope_lock_quota',
      'high',
      'ask',
      'Concurrent multi-agent file-scope lock and 5h/7d quota hard brake',
      ['src/guards/loop-breaker.mjs', 'src/guards/pre-tool-engine.mjs']
    ),

    // --- Startup Configuration & Environment Audits (BO-CFG-*) ---
    def(
      'BO-CFG-01',
      'startup_audit',
      'jsonc_syntax',
      'warn',
      'advisory',
      'Non-strict JSONC comments or trailing commas in Claude/Antigravity config',
      ['src/cli/startup-audit/jsonc.mjs']
    ),
    def(
      'BO-CFG-02',
      'startup_audit',
      'chrome_key',
      'warn',
      'advisory',
      'Misplaced Chrome enablement key inside settings JSON instead of --chrome CLI flag',
      ['src/cli/startup-audit/jsonc.mjs']
    ),
    def(
      'BO-CFG-03',
      'startup_audit',
      'ssh_override',
      'warn',
      'advisory',
      'SSH remote env/tool override breaking local harness assumptions',
      ['src/cli/startup-audit.mjs']
    ),
    def(
      'BO-CFG-04',
      'startup_audit',
      'custom_gateway',
      'warn',
      'advisory',
      'Custom ANTHROPIC_BASE_URL / gateway fallback or header stripping risk',
      ['src/cli/startup-audit.mjs']
    ),
    def(
      'BO-CFG-09',
      'startup_audit',
      'retired_pins',
      'warn',
      'advisory',
      'Retired or deprecated model pin / disableArtifact key in config',
      ['src/cli/startup-audit/telemetry-scan.mjs', 'src/cli/startup-audit.mjs']
    ),
    def(
      'BO-CFG-10',
      'startup_audit',
      'idle_compaction',
      'warn',
      'advisory',
      'Idle auto-compaction ROI risk when clearing warm caches needlessly',
      ['src/cli/startup-audit/telemetry-scan.mjs']
    ),
    def(
      'BO-CFG-11',
      'startup_audit',
      'volatile_prefix',
      'warn',
      'advisory',
      'Subagent definition mutation or volatile SessionStart prompt-prefix injection',
      ['src/cli/startup-audit/rules-hygiene.mjs']
    ),
    def(
      'BO-CFG-12',
      'startup_audit',
      'rule_contradiction',
      'warn',
      'advisory',
      'Conflicting Always/Never directives across loaded rules markdown files',
      ['src/cli/startup-audit/rules-hygiene.mjs', 'src/cli/startup-audit.mjs', 'src/guards/session-hook.mjs']
    ),
    def(
      'BO-CFG-13',
      'startup_audit',
      'model_env',
      'warn',
      'advisory',
      'Unexpected ANTHROPIC_MODEL / default model override mismatch',
      ['src/cli/startup-audit.mjs']
    ),
    def(
      'BO-CFG-14',
      'startup_audit',
      'permissions_bloat',
      'warn',
      'advisory',
      'Overly broad or malformed permission globs in Claude settings',
      ['src/cli/startup-audit.mjs']
    ),
    def(
      'BO-CFG-15',
      'startup_audit',
      'thinking_budget',
      'warn',
      'advisory',
      'Explicit MAX_THINKING_TOKENS / effort cap conflict with caching/cost',
      ['src/cli/startup-audit.mjs']
    ),
    def(
      'BO-CFG-16',
      'startup_audit',
      'skills_frontmatter',
      'warn',
      'advisory',
      'Missing/overlong SKILL.md frontmatter, broad trigger hijacking, or shadowed skills',
      ['src/cli/startup-audit/rules-hygiene.mjs', 'src/cli/startup-audit.mjs']
    ),
    def(
      'BO-CFG-17',
      'startup_audit',
      'beta_headers',
      'warn',
      'advisory',
      'Experimental beta or prompt-caching suppression flags enabled in settings',
      ['src/cli/startup-audit.mjs']
    ),
    def(
      'BO-CFG-18',
      'startup_audit',
      'tool_search',
      'warn',
      'advisory',
      'Suboptimal defer_loading / MCP tool-search threshold configuration',
      ['src/cli/startup-audit.mjs']
    ),
    def(
      'BO-CFG-19',
      'startup_audit',
      'antigravity_acp',
      'warn',
      'advisory',
      'Antigravity ACP --agent 4x quota multiplier risk',
      ['src/cli/startup-audit.mjs']
    ),
    def(
      'BO-CFG-20',
      'startup_audit',
      'third_party_hooks',
      'warn',
      'advisory',
      'Stacked or cache-busting third-party Pre/Post/UserPromptSubmit hooks',
      ['src/cli/startup-audit/hook-audit.mjs']
    ),
    def(
      'BO-CFG-21',
      'startup_audit',
      'lsp_binary',
      'warn',
      'advisory',
      'Enabled code-intelligence LSP plugin missing language server binary on PATH',
      ['src/cli/startup-audit/hook-audit.mjs']
    ),
    def(
      'BO-CFG-22',
      'startup_audit',
      'opusplan_toggle',
      'warn',
      'advisory',
      'opusplan mode or skill model frontmatter triggering mid-session cache rebuilds',
      ['src/cli/startup-audit/rules-hygiene.mjs']
    ),
    def(
      'BO-CFG-23',
      'startup_audit',
      'cache_ttl_env',
      'warn',
      'advisory',
      'Prompt-cache TTL pinned suboptimally or prompt caching disabled via env',
      ['src/cli/startup-audit/hook-audit.mjs']
    ),
    def(
      'BO-CFG-24',
      'startup_audit',
      'subagent_inherit',
      'warn',
      'advisory',
      'Subagent Model Inherit Overhead leaving expensive parent model on worker skills',
      ['src/cli/startup-audit.mjs']
    ),
    def(
      'BO-CFG-25',
      'startup_audit',
      'exclude_defaults',
      'warn',
      'advisory',
      'Antigravity custom agent missing excludeDefaultComponents opportunity',
      ['src/cli/startup-audit.mjs']
    ),
    def(
      'BO-CFG-26',
      'startup_audit',
      'cold_subagent_tax',
      'warn',
      'advisory',
      'Cold Subagent Prompt Tax across uncached child tool schemas/instructions',
      ['src/cli/startup-audit.mjs']
    ),
    def(
      'BO-CFG-27',
      'startup_audit',
      'config_dir_walk',
      'warn',
      'advisory',
      'Custom CLAUDE_CONFIG_DIR still walking parent directory instructions/hooks',
      ['src/cli/startup-audit/hook-audit.mjs']
    ),

    // --- MCP Audit Rules (BO-MCP-*) ---
    def(
      'BO-MCP-05',
      'mcp',
      'schema_bloat',
      'warn',
      'advisory',
      'MCP tool definition (>64-char name / oversized schema) bloat risk',
      ['src/cli/startup-audit/mcp-audit.mjs', 'src/cli/startup-audit.mjs']
    ),
    def(
      'BO-MCP-06',
      'mcp',
      'dynamic_tools',
      'warn',
      'advisory',
      'Dynamic MCP tool/prompt list mutation invalidating cached prefix',
      ['src/cli/startup-audit/mcp-audit.mjs', 'src/cli/startup-audit.mjs']
    ),
    def(
      'BO-MCP-07',
      'mcp',
      'unused_servers',
      'warn',
      'advisory',
      'Excessive configured MCP servers contributing eager context schema tax',
      ['src/cli/startup-audit.mjs']
    ),
    def(
      'BO-MCP-09',
      'mcp',
      'subagent_mcp_delta',
      'warn',
      'advisory',
      'Per-subagent mcp_instructions_delta context replication overhead',
      ['src/cli/startup-audit/mcp-audit.mjs', 'src/cli/startup-audit.mjs']
    ),
    def(
      'BO-MCP-10',
      'mcp',
      'coarse_metatool',
      'warn',
      'advisory',
      'Eager-only coarse MCP meta-tool pattern triggering cache-backfire traps',
      ['src/cli/startup-audit/mcp-audit.mjs']
    ),
    def(
      'BO-MCP-11',
      'mcp',
      'idle_mcp_runtime',
      'low',
      'advisory',
      'Runtime idle MCP schema bloat with zero mcp__* tool invocations',
      ['src/guards/pre-tool-engine.mjs']
    ),

    // --- Prompt Caching, Prefix, Model, Output & Formatting Rules ---
    def(
      'BO-CLF-01',
      'pricing',
      'long_context_cliff',
      'warn',
      'advisory',
      'Approaching model long-context pricing cliff (90% threshold)',
      ['src/guards/prefix-guard.mjs']
    ),
    def(
      'BO-CMD-01',
      'loop',
      'cmd_refilter',
      'low',
      'advisory',
      'Repeated heavy CLI command re-filtering without intermediate edits',
      ['src/guards/round-trip-detectors.mjs']
    ),
    def(
      'BO-EXIT-01',
      'loop',
      'masked_exit_code',
      'low',
      'advisory',
      'Verification command exit code masked by pipe, forced success, or trailing command',
      ['src/guards/round-trip-detectors.mjs']
    ),
    def(
      'BO-CMP-01',
      'compaction',
      'state_baton',
      'low',
      'advisory',
      'Bounded PreCompact -> post-compaction STATE baton continuity injection',
      ['src/guards/compaction-baton.mjs', 'src/guards/loop-breaker.mjs', 'src/guards/prompt-guard.mjs']
    ),
    def(
      'BO-CMP-02',
      'compaction',
      'excessive_compaction',
      'warn',
      'advisory',
      'High compaction cycle count indicating runaway session length',
      ['src/cli/audit.mjs']
    ),
    def(
      'BO-FMT-01',
      'formatting',
      'mixed_indent',
      'low',
      'advisory',
      'Post-edit mixed tab/space formatting inconsistency coach',
      ['src/guards/post-tool-engine.mjs']
    ),
    def(
      'BO-FMT-02',
      'formatting',
      'formatter_modified',
      'low',
      'advisory',
      'Auto-formatter modified edited file on disk notice',
      ['src/guards/post-tool-engine.mjs']
    ),
    def(
      'BO-GW-01',
      'prompt_cache',
      'gateway_zero_cache',
      'warn',
      'advisory',
      'Custom gateway / provider zero-cache read diagnostic across >=4096-tok turns',
      ['src/cli/audit.mjs', 'src/guards/prefix-guard.mjs']
    ),
    def(
      'BO-MOD-01',
      'model_effort',
      'trivial_opus_edit',
      'low',
      'advisory',
      'Repeated trivial edits on Opus at high/max reasoning effort',
      ['src/config/effort.mjs', 'src/guards/pre-tool-engine.mjs']
    ),
    def(
      'BO-MOD-02',
      'model_effort',
      'model_effort_switch',
      'warn',
      'advisory',
      'Mid-session model, effort, or static prefix file switch invalidating KV cache',
      [
        'src/config/effort.mjs',
        'src/guards/model-switch-hook.mjs',
        'src/guards/pre-tool-engine.mjs',
        'src/guards/prefix-guard.mjs',
        'src/guards/prompt-guard.mjs'
      ]
    ),
    def(
      'BO-OUT-01',
      'output',
      'truncation_loop',
      'warn',
      'advisory',
      'Consecutive max_tokens output truncation loops replaying full prompt',
      ['src/cli/audit.mjs', 'src/guards/prefix-guard.mjs']
    ),
    def(
      'BO-PFX-01',
      'prompt_cache',
      'prefix_integrity',
      'warn',
      'advisory',
      'Mid-history mutation, resume rebuild, sliding-window cut, or fast-mode toggle breaking prefix',
      ['src/guards/pre-tool-engine.mjs', 'src/guards/prefix-guard.mjs', 'src/guards/prompt-guard.mjs']
    ),
    def('BO-POL-01', 'loop', 'poll_loop', 'low', 'advisory', 'Repeated sleep-and-check polling loops across turns', [
      'src/guards/round-trip-detectors.mjs'
    ]),
    def(
      'BO-READ-01',
      'efficiency',
      'redundant_reads',
      'warn',
      'advisory',
      'Redundant repeated full-file reads detected in session audit',
      ['src/cli/audit.mjs']
    ),
    def(
      'BO-RULE-01',
      'startup_audit',
      'rules_bloat',
      'warn',
      'advisory',
      'Always-on rules markdown token/count bloat warning',
      ['src/cli/startup-audit/formatter.mjs']
    ),
    def(
      'BO-SEC-08',
      'security',
      'git_unexcluded',
      'warn',
      'advisory',
      'Local Burnoff/Claude config unexcluded from git or containing inline secret tokens',
      ['src/cli/startup-audit/jsonc.mjs']
    ),
    def(
      'BO-SEC-09',
      'security',
      'self_transcript_read',
      'low',
      'advisory',
      'Self-transcript JSONL read warning (prevents cch= billing hash cache bust)',
      ['src/guards/pre-tool-engine.mjs']
    ),
    def(
      'BO-THK-01',
      'model_effort',
      'thinking_spend',
      'low',
      'advisory',
      'High thinking/reasoning token spend telemetry without mid-session effort toggle',
      ['src/config/effort.mjs', 'src/guards/prefix-guard.mjs']
    ),
    def(
      'BO-TPM-01',
      'pricing',
      'openai_tpm_velocity',
      'warn',
      'advisory',
      'OpenAI cached input tokens counted toward TPM rate-limit velocity advisory',
      ['src/guards/prefix-guard.mjs']
    ),
    def(
      'BO-TTL-01',
      'prompt_cache',
      'idle_ttl_expired',
      'warn',
      'advisory',
      'Prompt idle time exceeded 5m/1h cache TTL before user turn',
      ['src/guards/prompt-guard.mjs']
    ),
    def(
      'BO-TTL-02',
      'prompt_cache',
      'cold_precompact',
      'warn',
      'advisory',
      'PreCompact fired after cache TTL expired (full cold rebuild on compact)',
      ['src/guards/session-hook.mjs']
    ),
    def(
      'BO-TTL-03',
      'prompt_cache',
      'silent_ttl_downgrade',
      'warn',
      'advisory',
      'Observed prompt-cache TTL dropped silently from 1h to 5m',
      ['src/guards/pre-tool-engine.mjs', 'src/guards/prompt-guard.mjs']
    ),
    def(
      'BO-TTL-04',
      'prompt_cache',
      'subagent_wait_ttl',
      'warn',
      'advisory',
      'Subagent wait duration outlived parent prompt-cache TTL',
      ['src/guards/post-tool-engine.mjs']
    ),
    def(
      'BO-TTL-05',
      'prompt_cache',
      'foreground_sleep_ttl',
      'warn',
      'advisory',
      'Single foreground sleep command exceeding active prompt-cache TTL',
      ['src/guards/round-trip-detectors.mjs']
    ),

    // --- Upstream Harness Quirk Catalog (BO-HAB-*) ---
    def(
      'BO-HAB-01',
      'harness_quirks',
      'subagent_prompt_tax',
      'info',
      'advisory',
      'Cold child subagent tool-schema/prompt tax quirk telemetry',
      ['src/config/harness-quirks.mjs']
    ),
    def(
      'BO-HAB-02',
      'harness_quirks',
      'resume_cache_rebuild',
      'info',
      'advisory',
      'Cold prompt-cache rebuild on --resume/--continue quirk telemetry',
      ['src/config/harness-quirks.mjs']
    ),
    def(
      'BO-HAB-03',
      'harness_quirks',
      'toolset_hash_drift',
      'info',
      'advisory',
      'Mid-session toolset/MCP schema hash drift quirk telemetry',
      ['src/config/harness-quirks.mjs']
    ),
    def(
      'BO-HAB-04',
      'harness_quirks',
      'lookback_20_blocks',
      'info',
      'advisory',
      'Anthropic 20-block cache breakpoint lookback exhaustion quirk telemetry',
      ['src/config/harness-quirks.mjs']
    ),
    def(
      'BO-HAB-05',
      'harness_quirks',
      'compact_warm_miss',
      'info',
      'advisory',
      'Claude 5.5 /compact warm-cache miss quirk telemetry',
      ['src/config/harness-quirks.mjs']
    ),
    def(
      'BO-HAB-06',
      'harness_quirks',
      'gateway_zero_cache_quirk',
      'info',
      'advisory',
      'Gateway/proxy cache_control stripping quirk telemetry',
      ['src/config/harness-quirks.mjs']
    )
  ])
);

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

export default {
  RULE_REGISTRY,
  getRuleMeta,
  isRegisteredRuleId,
  listRulesByDomain,
  listAllRuleIds
};
