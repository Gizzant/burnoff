# Changelog

## [Unreleased] - Phase 8 post-review hardening

### Added
- **Per-model `minCacheableTokens` coverage** (`src/config/catalog.json`, `src/config/pricing.mjs`): populated documented Anthropic minimum cacheable prompt lengths (512 / 1024 / 2048 / 4096) with `minCacheableSourceUrl` and `minCacheableCheckedOn: '2026-11-28'` metadata across catalog entries and rate cards, and wired `resolveModelRateCard` to read catalog thresholds (keeping 4096 as the unmapped default).
- **`likely_lookback_miss` uncached attribution sub-bucket** (`src/storage/jsonl-parser.mjs`, `src/config/uncached-attribution.mjs`, `src/cli/audit.mjs`): tracks `appendedPositionsSincePrevCall` on main-thread API calls (deduped by `message.id`, collapsing consecutive `tool_use` and `tool_result` runs to 1 position each) and surfaces heuristic `likely_lookback_miss` resets (`>=20` positions on Anthropic models, still inside `actionableWasteTokens`) in `formatAuditReport`.
- **Mid-session subagent definition guards** (`src/guards/pre-tool-engine.mjs`, `src/cli/startup-audit.mjs`): added `BO-MOD-02` `SUBAGENT_DEFINITION_EDIT` advisory when editing `.claude/agents/*.md` or `~/.claude/agents/*.md` after turn 1, and extended `BO-CFG-11` to flag `SessionStart` hook commands that write into `.claude/agents/`.
- **`PreModelSwitch` / `PostModelSwitch` hooks**: routed through `hooks/session-lifecycle.mjs` to `src/guards/model-switch-hook.mjs`. Pre warns on warm-prefix model switches and A->B->A ping-pong; `guards.modelSwitchAction: 'deny'` (default `'allow'`) blocks via exit 2. Post is observational and records `lastModel` / `recentModels`. Read snapshots are not cleared on a model switch. New policy keys: `guards.modelSwitchAction`, `guards.modelSwitchWarmMinTokens` (default `10000`).
- **`resolveEffortLevel` / `effortChangePreservesCache`** (`src/config/effort.mjs`): shared effort normalization (object `{ level }` payloads, `$CLAUDE_EFFORT` fallback on `UserPromptSubmit`, prior-state and transcript fallback) and a model/provider cache-safety check (5.5-generation and Fable 5.1+ on first-party API; Bedrock/Vertex/Foundry excluded).
- **`resolveHostShellOutputCap`**: honors `bashOutputMaxChars` (clamped to 4,000-128,000; precedence local -> project -> user settings) before `BASH_MAX_OUTPUT_LENGTH`.
- **`isFetchLikeTool`**: `WebFetch` budgeting now also covers raw MCP fetch/scrape/get_page/read_url tools.

### Changed
- `BO-MOD-01`, `BO-MOD-02` and `BO-THK-01` guidance is model/provider-aware; effort-only switches on cache-safe models no longer raise `BO-MOD-02`.
- The root `CLAUDE.md` / `.mcp.json` mid-session edit message no longer claims the cache is rebuilt; edits stay inert until `/clear`, `/compact`, or restart.
- `postTool.webFetchMaxTokens` default raised `1800` -> `4000`; the digest keeps heading outlines plus code-fence signatures.
- Read-dedup entries now also expire after a 15-turn gap (`DEFAULT_READ_INTERVAL_MAX_TURN_GAP`) in addition to the existing 30-minute age limit.
- `DET-17` is unchanged: `ask` only fires for vague refactor prompts with no discovery calls; otherwise advisory.

### Fixed
- **Thinking-token fallback estimation** (`src/storage/jsonl-parser.mjs`, `src/guards/prefix-guard.mjs`, `src/config/loader.mjs`, `src/cli/audit.mjs`): read provider-reported `usage.output_tokens_details.thinking_tokens` / `reasoning_tokens` when present, and replaced the `thinkingText.length / 4` fallback (which undercounted or zeroed out summarized/omitted reasoning blocks) with a labeled `output_tokens - visible_output` upper-bound estimate (`thinkingTokensEstimated: true`, `thinkingTokensSource: 'output_minus_visible_upper_bound'`) surfaced in `BO-THK-01` and `formatAuditReport`.
- Claude Code's `{ level: "max" }` effort payload no longer coerces to `"[object Object]"`, which had silently disabled `BO-MOD-01` and `BO-MOD-02`.
- `isHostTruncatedShellOutput` no longer skips compression of complete 30K-128K inline Bash output on modern hosts. The legacy length-based skip applies only when `claudeCodeVersion` is below `2.1.2` (`LEGACY_INLINE_TRUNC_CUTOFF`) or `legacyInlineTruncation: true`.

## [2.0.0] - 2026-11-27

### Breaking Changes
- **CI Budget Gate (`ciBudgetGate.wasteRatioBasis`)**: `ciBudgetGate` and `burnoff pr-cost` now default to `wasteRatioBasis: 'actionable'` instead of gross uncached waste. Heuristic upstream Gemini 4 eviction patterns (`<=60s`, `150-260s`, `701+/-25`, `prefix_shard_cut`) and the `2,050`-token append floor are labeled as `"attributed to upstream"` and excluded from `actionableWasteTokens`, while `grossWasteTokens` and `actionableWasteTokens` are reported side-by-side in PR and CI gate Markdown. Pure Claude Code sessions remain identical (`grossWasteTokens === actionableWasteTokens`). Set `ciBudgetGate.wasteRatioBasis: gross` in `.burnoff.yaml` (or pass `--waste-basis gross`) to restore the legacy gross waste ratio threshold.

### Added
- **Source-Backed Platform-Scoped Lifecycles (`BO-CFG-09`)**: Added per-harness lifecycle specs with `sourceUrl` and `checkedOn` metadata (`antigravity.sunsetUtc: '2026-11-30T00:00:00Z'`; Anthropic API `claude-opus-4-6` and `claude-sonnet-4-6` active `info` advisories with `notSoonerThanUtc: '2027-02-05T00:00:00Z'`).
- **Antigravity Turn-0 Parity**: Added `BO-MCP-07` (`#1530` ACP `--stdio` eager >16KB MCP manifest & skill eviction check), `BO-CFG-12` (`#1890` Antigravity `1.5.17` `acp --agent` 4.0x est. quota alert), and Antigravity `BO-CFG-01`, `BO-MCP-05`, and `BO-MCP-06` checks.
- **Safe `<uuid>.db` + `transcript.jsonl` Merge**: Added `validateAntigravityDbCounters` and `mergeAntigravitySessionSources` with warm-cache sanity guardrails (`SQLITE_SANITY_FALLBACK`) and `counterSource` provenance wired into `audit` and `pr-cost`.
- **Rank 5 Harness Quirks & Statusline (`BO-HAB-01..06`)**: Added `src/config/harness-quirks.mjs` covering `THINKING_LEVEL_XHIGH` HTTP 400, `1.5.18` Orchestrator misroutes, `/btw` (`trajectory_type = 22`) and `#1646` loops, `0x3e800` `256K` clamp vs flat 1M pricing, `#1442` hook `/compact` fallacy, and `#1876` bloated `GEMINI.md` 429s; added normalized `hit: X%` and Antigravity Gemini 4 `clamp: Xk/256k` indicators to `scripts/burnoff-statusline.mjs`.
- **Optional Warn-Only Quota Gate (`maxPrQuotaUnits` / `quotaGateMode`)**: Added `ciBudgetGate.maxPrQuotaUnits` (default `null`) and `quotaGateMode` (`'warn'` default, `'fail'` opt-in) with `"est."` weight disclosure (`Q-units` reported strictly separate from USD) and `MISSING_TRANSCRIPTS` protection so `0` usage never passes silently.

### Fixed
- **Model Retirement False Errors**: Removed incorrect `2026-11-18` sunset dates and Claude Code mis-tagging in `BO-CFG-09`.
- **Antigravity IDE Lazy-MCP False Positives (`BO-MCP-10`)**: Scoped eager schema warnings to explicit `eager: true`, `loading: 'eager'`, or ACP `--stdio` mode.
- **Historical Dec 1 Pricing (`audit.mjs`)**: Passed `eventTimestampUtc: step.createdAt` so pre-Dec-1 Carbon/Argon turns remain valued at `$2/$10` after `2026-12-01`, and synced `src/config/catalog.json`.
- **SQLite `genMetadataIdx` Misjoin & `4x` Duplication (`telemetry-metrics.mjs`)**: Removed the `Number(row.idx)` fallback and deduplicated tool sub-steps (`step_type = 132`) from primary model generations (`step_type = 15`).
- **Claude 5.5 `#99624` Attribution**: Exempted `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1` sessions and aligned `pr-cost` with `attributeUncachedTokens()` (`HIGH_UPSTREAM_EXCLUSION_SHARE` notice when `>50%` of uncached input is excluded).
