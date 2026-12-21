# Burnoff Rule Registry

> Auto-generated from `src/config/rule-registry.mjs` (`node scripts/generate-rules-doc.mjs`). Do not edit manually.

Registered rules: **20**

| ID | Domain | Category | Severity | Action | Summary |
| --- | --- | --- | --- | --- | --- |
| DET-01 | safety | shell_git | critical | deny | Opt-in destructive shell, recursive root/source delete, and git history/hook-bypass backstop |
| DET-02 | safety | secret_boundary | critical | deny | Opt-in sensitive secret, key, and credential read/shell boundary backstop |
| DET-04 | loop | retry_breaker | high | ask | Consecutive identical tool-failure loop breaker |
| DET-05 | subagent | fanout_bloat | medium | advisory | Subagent burst fan-out, prompt-bloat, and unpinned model inheritance guard |
| DET-06 | read_clamp | bounded_read | medium | clamp | Bounded Read firewall, unchanged re-read dedup, and overlap interval trim |
| DET-07 | read_clamp | stdout_bypass | medium | ask | Shell stdout-flood and cat/type read-clamp bypass guard |
| DET-09 | loop | edit_thrash | medium | ask | Same-file rapid edit-thrash breaker between test runs |
| DET-10 | quality | full_rewrite | medium | ask | Full-file Write regurgitation guard on large existing files |
| DET-20 | concurrency | scope_lock_quota | high | ask | Concurrent multi-agent file-scope lock, 5h/7d quota, and spend circuit breaker |
| BO-CFG-01 | startup_audit | jsonc_syntax | warn | advisory | Non-strict JSONC comments or trailing commas in Claude/Antigravity config |
| BO-CFG-11 | startup_audit | volatile_prefix | warn | advisory | Subagent definition mutation or volatile SessionStart prompt-prefix injection |
| BO-CFG-23 | startup_audit | cache_ttl_env | warn | advisory | Prompt-cache TTL pinned suboptimally or prompt caching disabled via env |
| BO-MCP-07 | mcp | unused_servers | warn | advisory | Excessive configured MCP servers contributing eager context schema tax |
| BO-CLF-01 | pricing | long_context_cliff | warn | advisory | Approaching model long-context pricing cliff (90% threshold) |
| BO-MOD-02 | model_effort | model_effort_switch | warn | advisory | Mid-session model, effort, or static prefix file switch invalidating KV cache |
| BO-READ-01 | efficiency | redundant_reads | warn | advisory | Redundant repeated full-file reads detected in session audit |
| BO-READ-02 | read_clamp | unsupported_image_header | high | deny | Antigravity read of an ICO/CUR/TGA-style image header that permanently breaks the conversation |
| BO-RULE-01 | startup_audit | rules_bloat | warn | advisory | Always-on rules markdown token/count bloat warning |
| BO-SEC-08 | security | git_unexcluded | warn | advisory | Local Burnoff/Claude config unexcluded from git or containing inline secret tokens |
| BO-TTL-01 | prompt_cache | idle_ttl_expired | warn | advisory | Prompt idle time exceeded 5m/1h cache TTL before user turn |
