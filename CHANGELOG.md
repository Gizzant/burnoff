# Changelog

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
