# Highbeam Implementation Plan: Rate-Accurate Uncached Attribution, Turn-0 Auditing & MCP/Skill Spike Detection

**Target Repositories:**
- Primary Highbeam plugin & `ctxtop` CLI: `c:\Projects\ga-visualizer-v2` (mirrored to `.agents/plugins/agy-horizon-flightcheck` and `~/.gemini/config/plugins/agy-horizon*` via `scripts/sync_mirrors.mjs`)
- Standalone Claude Code CLI & CI gate counterpart: `c:\Projects\burnoff`

**Status:** Execution-ready design specification (planning phase only; zero production code, hook, or mirror files modified).
**Economic Baseline (7-Day Antigravity Replay):** `1,043.4M` prompt tokens (`913.6M` cached, `129.8M` uncached), `7.6M` output tokens, `93` compactions across `61` conversations / `5,891` model calls. At the true `0.05x` cached read weight (Gemini 4 & Claude Opus/Sonnet 5.5), cached reads equal `45.7M` uncached-equivalent units (`26%` of input spend), while `129.8M` uncached tokens represent `74%` of input spend. Existing `audit --habits` attributes only `51.7M` (`44.6M` idle misses + `7.1M` model/effort switches), leaving `78.1M` (`60%` of uncached input) unattributed.

---

## 1. Repo & Log Schema Audit

### 1.1 Existing Modules & Line-Level Inventory

#### Google Antigravity + Highbeam (`c:\Projects\ga-visualizer-v2`)

| File | Relevant Lines | Current Responsibility | Gaps Identified for This Upgrade |
| :--- | :--- | :--- | :--- |
| `bin/ctxtop.mjs` | L132-L165, L1952, L2517-L2586, L2951 | CLI entrypoint; `audit` dispatches `--habits`, `--cache-survival`, and default `runSessionAudit`. | No `audit --startup` sub-flag; `audit --habits` does not display a 1-line startup health pointer or USD valuation. |
| `src/core/habits_audit.mjs` | L39-L50, L348-L389, L407-L475, L528-L601, L606-L693 | Reads `~/.gemini/antigravity/conversations/<uuid>.db` read-only; computes 8 ranked waste findings (`redundant_read`, `oversized_read`, `failed_call`, `repeated_command`, `switch_cache_miss`, `idle_cache_miss`, `bloated_context`, `pricing_cliff`). | Hardcodes `CACHED_TOKEN_WEIGHT: 0.25` (L46) instead of date-aware `0.05x` model pricing; emits zero USD estimates; labels all `>200k` prompts generically without separating flat-1M context rot from stepped pricing cliffs; ignores `compaction`, `cold_start`, `incremental_tail`, and `unexplained_prefix_reset` uncached buckets. |
| `src/core/cache_survival.mjs` | L10-L44, L179-L220, L363-L408 | Protobuf decoder for `gen_metadata.data` and `steps.metadata`; builds `same` / `switch` / `compaction` cache events (`COMPACTION_SHRINK_RATIO: 0.8`, `MIN_CACHEABLE_PROMPT_TOKENS: 4096`). | Drops calls missing `start`/`end` timestamps; discards first call per conversation (`cold_start`); flags compactions by prompt-shrink heuristic only rather than joining `steps.step_type = 23`; does not read `parent_references` for subagent identification. |
| `src/core/constants.mjs` | L152-L377, L1303-L1385, L1600-L1710 | Houses `resolveModelRates(modelId, eventTimestampUtc, serviceTier, contextOptions)` and `calculateModelCost()` backed by `config/modelCatalog.json` (already includes Carbon/Argon Dec 1, 2026 and Flash Jan 1, 2027 schedules). | Fallback path (L1664-L1677) uses `0.10x` cached read weight instead of `0.05x` and does not emit `unmapped_model: true`; `normalizeModelId()` misses live Antigravity strings like `gemini-4-hydrogen-tiered-high` and effort-suffixed Claude IDs (`claude-opus-5-5-high`, `claude-opus-5-5-medium`, `claude-sonnet-5-5-high`). |
| `config/modelCatalog.json` | L1-L250+ | Versioned catalog with `rate_schedules` for Gemini 4 Carbon/Argon/Neon/Hydrogen, Gemini 3.8 Flash, Claude 5.5/Fable, Gemini 3.1/2.5 Pro, GPT-5.4. | Missing `gpt-6.1-sol`; missing `gemini-4-hydrogen-tiered-high` alias; aliases `gemini-flash-worker-agy` exclusively to `gemini-3.8-flash` even though live logs pair it with label `Gemini 4 Hydrogen (Orchestrator)` (`1,284` of `1,303` calls). |
| `src/core-isomorphic/economics/cliffBreaker.mjs` | L19-L143 | Pure-ESM cliff table: `haiku` (`100k`, `5x`), `gemini-pro` (`200k`, `2x` in/cached, `1.5x` out), `openai-272k` (`272k`). Returns `null` for Gemini 4 and Opus/Sonnet 5.5. | Already accurate for tiered vs flat-1M distinction; reuse inside `pricing.mjs` and `habits_audit.mjs`. |
| `src/core/session_auditor.mjs` | L82-L247, L255-L520 | Cross-host transcript scanner for Claude Code `~/.claude/projects/**/*.jsonl` and Antigravity `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript*.jsonl`. | Line 241 clamps `writeDiff` with hardcoded floor `0.25`; does not reconcile 100% of uncached tokens or detect Turn-0 config / mid-session schema spikes. |
| `src/core/mcp_auditor.mjs` | L64-L209, L231-L350 | Read-only auditor for `~/.gemini/config/mcp_config.json`, `~/.gemini/antigravity/mcp_config.json`, `.agents/mcp_config.json`, `.mcp.json`, plus `auditClaudeToolSearchEnv()`. | Checks `cfg.eager === true || cfg.lazy === false || cfg.loadingMode === 'eager'` (L99) but misses live Antigravity key `cfg.loading === 'eager'`; ignores `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1` and Claude Code `< 2.1.304` proxy gating; does not size cached manifests in `~/.gemini/antigravity/mcp/<server>/*.json` or cross-check 7-day MCP tool calls. |
| `src/core/paths.mjs` | L136-L220 | Cross-platform `getHomeDir()`, `canonicalizePath()`, `getAntigravitySurfaces()`, `getHighbeamHomeDir()`. | Missing Claude Code config path helpers (`~/.claude.json`, `~/.claude/settings.json`, `.claude/settings.json`, `.claude/settings.local.json`, `~/.claude/projects/`). |
| `scripts/sync_mirrors.mjs` | L32-L77 | Syncs `['bin', 'src', 'hooks', 'sidecars', 'agents', 'config', 'rules', 'commands']` with SHA-256 parity across canonical root, `.agents/plugins/agy-horizon-flightcheck`, `~/.gemini/config/plugins/agy-horizon-flightcheck`, `~/.gemini/config/plugins/agy-horizon`, and `evaluation_bundles/`. | Only syncs subdirectories listed in `baseDirNames` (L40). Any new core module MUST live under `src/core/` (not a top-level `core/` directory) to inherit automatic 3-way mirror parity. |
| `src/core-isomorphic/guards/det04_12_thrash_rot.mjs` & `src/core/detectors_det01_to_16.mjs` | `det04_12`: L95-L260; `detectors`: L515, L1497-L1576 | `DET-05` enforces test integrity (no test truncation or net deleted assertions), no lazy placeholders, and no `[x]` task claims before passing tests. | All new tests must be additive (new test files or appended `test(...)` blocks); never edit existing test files in a way that reduces assertion count. |

#### Burnoff Standalone Claude Code Counterpart (`c:\Projects\burnoff`)

| File | Relevant Lines | Current Responsibility | Gaps Identified for This Upgrade |
| :--- | :--- | :--- | :--- |
| `bin/burnoff.mjs` | L80-L102, L150-L161 | CLI dispatcher for `audit`, `pr-cost`, `ci-gate`, `team-digest`, `doctor`, `init`, `uninstall`. | `audit` lacks `--habits` and `--startup` flags. |
| `src/cli/audit.mjs` | L17-L196 | Audits `~/.claude/projects/**/*.jsonl` using `parseTranscriptIncremental()` and `calculateTurnCostUSD()`. | Reports session totals only; lacks 100% uncached attribution, mid-session spike detection, and Turn-0 startup config auditing. |
| `src/config/catalog.json` & `src/config/loader.mjs` | `catalog.json` L1-L250+; `loader.mjs` L447-L608 | Static model pricing table (`claude-fable-5-2`, `opus-5-5`, `sonnet-5-5`, `haiku-5-5`, `gemini-3-1-pro`, `2-5-pro`, etc.). | No date-aware `rate_schedules` (no Dec 1 Carbon/Argon or Jan 1 Flash cutover); missing `gpt-6.1-sol`; `src/ci/pr-cost.mjs` L253-L254 still hardcodes `cacheReadTok * 0.1` and `$3.0/1M` default instead of calling the shared rate engine. |
| `src/storage/jsonl-parser.mjs` | L15-L67, L295-L420 | Incremental Claude Code JSONL DAG parser (`SCHEMA_REV = 4`) capturing `input_tokens`, `cache_read_input_tokens`, `cache_creation.ephemeral_5m_input_tokens`, `ephemeral_1h_input_tokens`, `tool_use`, `summary`. | Does not preserve `isCompactSummary`, `compactMetadata`, `system` records (`subtype: 'compact_boundary'`), `isSidechain`, `api-request-shape` (`shapeHash`), or `tools-used`. |

---

### 1.2 Live Local Log Schema Verification (Confirmed vs Missing Fields)

Verified strictly read-only on `2026-11-27` against local stores (`109` Antigravity SQLite DBs in `~/.gemini/antigravity/conversations/` modified within 7 days; `19` Claude Code JSONL files in `~/.claude/projects/`; `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl`; `~/.gemini/antigravity/mcp/`):

#### Harness A: Google Antigravity

- **Primary Telemetry Store:** `~/.gemini/antigravity/conversations/<uuid>.db` (SQLite, read-only via `node:sqlite`).
  - **Tables Confirmed:** `trajectory_meta` (`trajectory_id`, `cascade_id`, `trajectory_type`, `source`), `steps` (`idx`, `step_type`, `status`, `has_subtrajectory`, `metadata`, `error_details`, `permissions`, `task_details`, `render_info`, `step_payload`, `step_format`), `gen_metadata` (`idx`, `data`, `size`), `executor_metadata`, `parent_references`, `trajectory_metadata_blob`, `battle_mode_infos`.
  - **Confirmed Fields:**
    - Model & effort: `gen_metadata.data` protobuf `1.19` (model ID, e.g. `gemini-4-hydrogen-tiered-high`, `gemini-4-neon`, `gemini-pro-orchestrator-neon`, `gemini-flash-worker-agy`, `claude-opus-5-5-high`) and `1.21` (display label, e.g. `Gemini 4 Hydrogen (High)`, `Orchestrator (Neon)`, `Gemini 4 Hydrogen (Orchestrator)`).
    - Tokens (exact): `gen_metadata.data` `1.4.2` = uncached input, `1.4.5` = cache-read input, `1.4.3` = output (includes thinking tokens).
    - Timestamps & Call-to-Step Join: `steps.metadata` `1.{1,2}` = created unix sec/ns, `6.{1,2}` = finished unix sec/ns, `20.3` = `gen_metadata.idx`.
    - Compaction Markers: `steps.step_type = 23` (`78` done + `10` cleared = `88` observed in 7d sample) and `steps.status = 5` (cleared by compaction).
    - Tool Calls & Errors: `steps.step_type = 132`, `step_payload` `5.4.2` = tool name (`read_file`, `run_command`, `webview_browser`, `edit_file`, `invoke_subagent`, `call_mcp_tool`, etc.), `5.4.3` = JSON args, `steps.status = 7` = error, `error_details.2` = error message.
    - Subagent Linkage: `parent_references` row count `> 0` (`1` subagent DB observed in 7d sample) and `steps.has_subtrajectory`.
    - Skill & MCP Schema Reads: `read_file` calls whose `Path` matches `SKILL.md` (`58` observed in 7d) or `[\\/]mcp[\\/].*\.json$` (`7` observed in 7d).
  - **Secondary Brain Transcript:** `~/.gemini/antigravity/brain/<uuid>/.system_generated/logs/transcript.jsonl` (keys confirmed: `step_index`, `source`, `type`, `status`, `created_at`, `content`, `model`, `input_tokens`, `cache_read_tokens`, `output_tokens`, `tool_calls`, `truncated_fields`, `thinking`, `error`).
  - **Cached MCP Manifests:** `~/.gemini/antigravity/mcp/<server>/*.json` (`12` server folders on disk totaling `227,114` bytes / `~56,779` est. tokens; `~/.gemini/antigravity/mcp_config.json` uses `"loading": "lazy"` on `powerbi-modeling-mcp` and omits eager flags on others).
  - **Missing Fields in Antigravity Logs (Explicit Caveats):**
    1. **No `cache_creation_input_tokens` field:** Gemini 4 uses implicit caching (`1.0x` input write, zero surcharge). Uncached input (`1.4.2`) already equals fresh + cache-write tokens.
    2. **No separate `thinking_tokens` column in `gen_metadata`:** Thinking tokens are folded into `1.4.3` (`output`), which is billed at `output_per_1m` anyway.
    3. **No dedicated `Skill` or `ToolSearch` tool type:** Antigravity loads skills via `read_file(.../SKILL.md)` and lazy MCP schemas via `read_file(.../mcp/<server>/<tool>.json)` (plus `call_mcp_tool` / MCP-prefixed calls). Spike detection for Antigravity must correlate `read_file` of `SKILL.md` / `mcp/*.json` rather than Claude's `ToolSearch` / `Skill` tool names.
    4. **No explicit `effort` enum field separate from display label `1.21`:** Effort switches must be parsed from `(model 1.19, label 1.21)` pairs (already done by `cache_survival.mjs`).
    5. **No server-side `cache_miss_reason` field:** Mid-session warm resets (`unexplained_prefix_reset`) are inferred from `< 5m` idle + no `step_type = 23` compaction + same `(model, label)` + `cacheRead / prevPrompt < 0.50`.

#### Harness B: Claude Code

- **Primary Telemetry Store:** `~/.claude/projects/<project-slug>/<session-id>.jsonl` (JSONL transcripts).
  - **Confirmed Record Types (`row.type`):** `session-owner`, `queue-operation`, `user`, `assistant`, `attachment`, `system`, `api-request`, `api-request-shape`, `api-request-blob`, `tools-used`, `cost-state`, `mode`, `last-prompt`, `atis-latch`.
  - **Confirmed Usage Keys (`message.usage`):** `input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, `output_tokens`, `output_tokens_details`, `cache_creation` (`ephemeral_5m_input_tokens`, `ephemeral_1h_input_tokens`), `server_tool_use`, `service_tier`, `inference_geo`, `iterations`, `speed`, `fallback_credit`.
  - **Confirmed Structural Fields:** `message.model`, `message.content[].type === 'tool_use'` (`name`, `id`, `input`), `tool_result` (`tool_use_id`, `is_error`, `content`), `isSidechain` (subagent / sidechain turns), `api-request-shape` (`shapeHash`, `shape`), `tools-used` (`tools`), `cost-state` (`totalCostUSD`, `modelUsage`, `hasUnknownModelCost`), `system` (`subtype`, `hookCount`, `hookErrors`, `stopReason`), `entrypoint` (`cli` vs `sdk-ts`).
  - **Config Files Confirmed on Disk:** `~/.claude.json` (exists; stores `claudeInChromeDefaultEnabled`, `claudeAiMcpEverConnected`, `projects`), `~/.claude/settings.json` (absent on this host; must handle missing file gracefully), `.claude/settings.json`, `.claude/settings.local.json`, `.mcp.json`.
  - **Missing or Conditional Fields in Claude Code Logs (Explicit Caveats):**
    1. **Compaction markers vary across Claude Code versions:** Newer versions emit `system` with `subtype: 'compact_boundary'` and/or `user` with `isCompactSummary: true` + `compactMetadata`; older transcripts emit `type: 'summary'` or show only a sharp prompt drop (`prompt < 0.80 * prevPrompt`). Attribution must check explicit markers first and fall back to the `0.80` prompt-shrink signal.
    2. **Thinking/effort level is not always logged per turn on `assistant`:** May appear on `api-request-shape.shape` or `mode` records; when absent, infer `model_or_effort_switch` from `message.model` change or `api-request-shape.shapeHash` change when system/reasoning config mutates.
    3. **No raw MCP schema token count inside standard `assistant` usage:** Must come from Phase 2's empirical `/context` calibration or `api-request-shape` inspection, never by spawning untrusted stdio MCP servers.
    4. **Skill vs slash-command invocation distinction:** Explicit user invocation appears as a `user` turn starting with `/<skill-name>` or `<command-name>/<skill-name></command-name>`, whereas model auto-triggered skills appear as an assistant `tool_use` (`name === 'Skill'`) without a preceding explicit user slash command.

---

## 2. Pre-Code Empirical Checklist (15 Minutes)

Run these read-only measurements locally **before** coding Phases 2 and 4 so schema token constants and `auto` tool-search thresholds are empirically grounded rather than guessed. Any constant that cannot be measured on the local Claude Code version must be explicitly suffixed with `(est.)` in code and output.

### Step 2.1: Claude Code CLI vs IDE/SDK Turn-0 Calibration (~8 minutes)

Run in a clean empty temp directory (e.g., `$env:TEMP\hb-cal` on Windows or `/tmp/hb-cal` on POSIX) with no project `CLAUDE.md` or `.mcp.json`:

1. **Baseline CLI entrypoint (`cli`):**
   ```powershell
   # Windows PowerShell (use --setting-sources user,local or default isolated temp cwd)
   mkdir $env:TEMP\hb-cal -Force; Push-Location $env:TEMP\hb-cal
   claude --version
   ```
   Launch `claude`, run `/context`, record exact token breakdown for:
   - System prompt
   - System tools (built-ins)
   - MCP tools (verify whether `0` deferred or non-zero eager under `auto`)
   - Custom agents / skills
   - Memory files (`CLAUDE.md` / `AGENTS.md`)

2. **Toggle `Artifact` built-in delta (`cli` vs `sdk-ts`):**
   - Run `claude --disallowedTools Artifact`, execute `/context`, subtract System tools tokens from Step 1 -> records `EMPIRICAL_ARTIFACT_TOOL_TOKENS`.
   - Confirm in IDE / SDK (`entrypoint: "sdk-ts"`) that `Artifact` is already omitted unless `CLAUDE_CODE_ARTIFACT=1` is set (verify via latest `sdk-ts` JSONL `tools-used` or `api-request-shape`).
   - Verify one-way lock behavior (do NOT persist to global settings): test `claude --settings '{"enableArtifact": false}'` vs `claude --settings '{"enableArtifact": true}'` to confirm CLI flag syntax and quoting on `win32` PowerShell (`--settings '{\"enableArtifact\": true}'` vs POSIX `'{"enableArtifact": true}'`).

3. **Toggle `Workflows` and `BundledSkills` deltas:**
   - Run with `claude --settings '{"disableWorkflows": true}'` (and test `"enableWorkflows": false` to confirm which key the installed Claude Code version honors), execute `/context` -> records `EMPIRICAL_WORKFLOWS_TOKENS`.
   - Run with `claude --settings '{"disableBundledSkills": true}'`, execute `/context` -> records `EMPIRICAL_BUNDLED_SKILLS_TOKENS`.

4. **Toggle Chrome browser tools delta:**
   - Compare `/context` with `claude --no-chrome` (or `"claudeInChromeDefaultEnabled": false` in `~/.claude.json`) vs `claude --chrome` -> records `EMPIRICAL_CHROME_TOOLS_TOKENS`.

5. **Verify `ENABLE_TOOL_SEARCH` `auto` threshold behavior:**
   - In `$env:TEMP\hb-cal`, test a tiny dummy read-only MCP config (`1` server, `2` tools) under default `ENABLE_TOOL_SEARCH` (unset) and run `/context` to verify whether sub-10% MCP catalogs load eagerly upfront or stay deferred on the installed Claude Code version (`>= 2.1.304`).
   - Record Claude Code version, `auto` behavior (`deferred_always` vs `eager_below_10pct`), and clean up `$env:TEMP\hb-cal`.

### Step 2.2: Google Antigravity Turn-1 Baseline Calibration (~4 minutes)

Run read-only against local Antigravity DBs to inspect Turn-1 prompt size (cold start with zero prior history):
```powershell
node -e "const { runHabitsAudit } = await import('file:///C:/Projects/ga-visualizer-v2/src/core/habits_audit.mjs'); console.log(JSON.stringify(runHabitsAudit({ days: 7 }).totals, null, 2));"
```
And inspect minimum/median Turn-1 (`idx === 0`) `uncached + cacheRead` across clean single-prompt conversations in `~/.gemini/antigravity/conversations/*.db` alongside the byte size of active `AGENTS.md` / `GEMINI.md` rules files to confirm Turn-0 static overhead on Antigravity.

### Step 2.3: Lock Constants into Calibration Manifest (~3 minutes)

Record all measured values in a small frozen constant block inside `src/core/startup_audit.mjs` with `{ tokens, measuredOnVersion, measuredDate, source: 'empirical' | 'est.' }` so every printed token savings number transparently declares whether it is measured or estimated.

---

## 3. Module Architecture & Data Contracts

### 3.1 File Map (New Modules vs Edits)

> **Mirror Parity Note:** In `c:\Projects\ga-visualizer-v2`, `scripts/sync_mirrors.mjs` (L40) mirrors `bin/`, `src/`, `hooks/`, `sidecars/`, `agents/`, `config/`, `rules/`, `commands/`. All new Highbeam core modules therefore live in `src/core/` (not top-level `core/`). Below maps both `ga-visualizer-v2` (primary Highbeam target) and `burnoff` (Claude Code standalone counterpart).

#### `c:\Projects\ga-visualizer-v2` (Highbeam)

| Action | File Path | Purpose |
| :--- | :--- | :--- |
| **NEW** | `src/core/pricing.mjs` | Versioned, date-aware model rate card & valuation engine. Computes both **uncached-equivalent units** and **estimated USD** using event timestamps, tiered cliff rules, cache write multipliers, and `0.05x` + `unmapped_model: true` fallback. |
| **NEW** | `src/core/uncached_attribution.mjs` | Mutually exclusive 6-bucket uncached-token partitioner (`cold_start`, `idle_ttl_miss`, `compaction_rebuild`, `model_or_effort_switch`, `incremental_tail`, `unexplained_prefix_reset`) for both Antigravity SQLite streams and Claude Code JSONL streams, with strict 100% reconciliation invariant. |
| **NEW** | `src/core/startup_audit.mjs` | Empirically calibrated Turn-0 config auditor (`audit --startup`): `~/.claude.json` Chrome check, one-way `enableArtifact` check, bundled skills/workflows check (with `@anthropic-ai/sdk` repo boost), rules token + discrete bullet count across `AGENTS.md`/`CLAUDE.md`/`GEMINI.md`, and Phase 4 eager-only MCP gate. |
| **NEW** | `src/core/spike_detector.mjs` | Compaction-bounded mid-session schema & skill spike detector (`>= 8,000` tok prompt deltas; separate classifiers for Deferred Tool / `ToolSearch` vs Skill Load `suspect_auto_trigger`; cost bounded to `[spikeStep .. min(nextCompactionStep, lastConversationStep)]`). |
| **NEW** | `src/core/fix_templates.mjs` | Cross-platform (`win32` PowerShell vs POSIX `sh`/`zsh`) CLI fix command builder + verified Claude Code / Antigravity flag registry (blocks unsafe `--tools` allowlist recommendations and enforces proper JSON quoting). |
| **EDIT** | `config/modelCatalog.json` | Add `gpt-6.1-sol` (`0.05x` read, `1.25x` write), add `gemini-4-hydrogen-tiered-high` alias, add effort-suffixed Claude aliases (`claude-opus-5-5-medium`, `claude-opus-5-5-high`, `claude-sonnet-5-5-high`), and document `gemini-flash-worker-agy` label disambiguation. |
| **EDIT** | `src/core/constants.mjs` | Align `resolveModelRates()` fallback with `pricing.mjs` (`0.05x` read, `unmapped_model: true`), delegate rate lookups cleanly so `session_auditor.mjs` and `habits_audit.mjs` share one source of truth. |
| **EDIT** | `src/core/cache_survival.mjs` | Extend `extractCallsFromOpenDb()` to attach `stepIdx`, `hadCompactionBefore` (from `steps.step_type = 23`), and `isSubagent` (from `parent_references`) without breaking existing callers (`summarizeLatestGenMetadata`, `runCacheSurvivalAudit`). |
| **EDIT** | `src/core/habits_audit.mjs` | Replace hardcoded `CACHED_TOKEN_WEIGHT: 0.25` with `pricing.mjs` valuation; split `>200k` into `context_rot_compounding` (flat 1M) vs `pricing_cliff` (tiered models); integrate `uncached_attribution.mjs`, `spike_detector.mjs`, and 1-line `startup_audit.mjs` summary pointer. |
| **EDIT** | `src/core/mcp_auditor.mjs` | Add `cfg.loading === 'eager'` check, `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1` & Claude Code `< 2.1.304` proxy gate, `~/.gemini/antigravity/mcp/<server>/*.json` read-only manifest sizing, and 7-day MCP tool-call cross-referencing. |
| **EDIT** | `src/core/paths.mjs` | Add unified cross-platform config path resolver `resolveHarnessConfigPaths({ homeDir, cwd, platform })` covering both Antigravity and Claude Code. |
| **EDIT** | `bin/ctxtop.mjs` | Wire `audit --startup [--platform all|claude|antigravity] [--days 7] [--cwd <dir>] [--json]`, update `audit --habits` help text and flags, ensure zero em dashes in CLI strings. |
| **EDIT** | `rules/AGENTS.md` | Document cache-safe tool-scoping rule (do not mutate MCP configs or run `/mcp` / `/reload-plugins --force` mid-session; do not add a `.mcp.json` `PreToolUse` runtime edit hook). |
| **NEW TESTS** | `test/pricing_rate_card.test.mjs`, `test/uncached_attribution.test.mjs`, `test/startup_audit.test.mjs`, `test/spike_detector.test.mjs`, `test/fix_templates_flags.test.mjs` | Additive `node:test` suites (`DET-05` compliant). |

#### `c:\Projects\burnoff` (Claude Code Standalone Counterpart)

| Action | File Path | Purpose |
| :--- | :--- | :--- |
| **NEW** | `src/config/pricing.mjs` | Sync date-aware pricing engine (mirroring `ga-visualizer-v2/src/core/pricing.mjs`) for Claude Code + Gemini/OpenAI proxy logs. |
| **NEW** | `src/cli/startup-audit.mjs` | Claude Code-scoped wrapper for Turn-0 startup auditing (`burnoff audit --startup`), reusing the same JSON schema as `ctxtop audit --startup --platform claude`. |
| **EDIT** | `src/config/catalog.json` & `src/config/loader.mjs` | Add `rate_schedules` support (Dec 1 Carbon/Argon, Jan 1 Flash), add `gpt-6.1-sol`, return `unmapped_model: true` with `0.05x` read fallback. |
| **EDIT** | `src/storage/jsonl-parser.mjs` | Bump `SCHEMA_REV` to `5`; preserve `isCompactSummary`, `compactMetadata`, `system.subtype` (`compact_boundary`), `isSidechain`, `api-request-shape` (`shapeHash`), `tools-used`, and `entrypoint`. |
| **EDIT** | `src/cli/audit.mjs` & `bin/burnoff.mjs` | Add `--startup` and `--habits` modes to `burnoff audit`; replace `src/ci/pr-cost.mjs` L253-L254 hardcoded `0.1x` / `$3.0` helper with `src/config/pricing.mjs`. |
| **NEW TESTS** | `test/pricing-and-startup-audit.test.mjs` | Additive `node:test` suite for Burnoff Claude Code pricing, uncached attribution, and Turn-0 checks. |

---

### 3.2 Exact JSON Contracts

#### A. `audit --habits --json` (v2 Additive Schema)

All existing top-level fields (`ok`, `dir`, `databases`, `days`, `windowStartSec`, `windowEndSec`, `totals`, `findings`) remain backwards-compatible, with new `valuation`, `uncachedAttribution`, `spikes`, and `startupSummary` blocks:

```json
{
  "ok": true,
  "schemaVersion": "2.0.0",
  "harness": "antigravity",
  "dir": "C:/Users/frank/.gemini/antigravity/conversations",
  "databases": 61,
  "days": 7,
  "windowStartSec": 1795200000,
  "windowEndSec": 1795804800,
  "totals": {
    "conversations": 61,
    "userTurns": 327,
    "toolCalls": 8898,
    "modelCalls": 5891,
    "promptTokens": 1043400000,
    "cachedTokens": 913600000,
    "uncachedTokens": 129800000,
    "outputTokens": 7600000,
    "compactions": 93,
    "clearedSteps": 469,
    "uncachedEquivalentInputUnits": 175480000,
    "cachedShareOfInputSpendPct": 26.0,
    "uncachedShareOfInputSpendPct": 74.0
  },
  "valuation": {
    "currency": "USD",
    "rateCardVersion": "2026-11-27",
    "totalEstimatedUsd": 412.85,
    "inputUncachedUsd": 259.60,
    "inputCachedReadUsd": 91.36,
    "cacheWriteSurchargeUsd": 0.0,
    "outputUsd": 61.89,
    "unmappedModelCalls": 6,
    "unmappedModels": ["unknown"],
    "upcomingRateChanges": [
      {
        "modelId": "gemini-4-carbon",
        "effectiveFromUtc": "2026-12-01T00:00:00Z",
        "multiplier": 2.0,
        "projectedWeeklyDeltaUsd": 84.20
      }
    ],
    "byModel": [
      {
        "modelId": "gemini-4-hydrogen",
        "rawModels": ["gemini-4-hydrogen", "gemini-4-hydrogen-tiered-high"],
        "calls": 4006,
        "cachedReadWeight": 0.05,
        "uncachedTokens": 62000000,
        "cachedTokens": 480000000,
        "outputTokens": 4100000,
        "estimatedUsd": 159.75,
        "unmappedModel": false,
        "hasLongContextCliff": false
      }
    ]
  },
  "uncachedAttribution": {
    "totalUncachedTokens": 129800000,
    "reconciledSumTokens": 129800000,
    "reconciliationDeltaTokens": 0,
    "buckets": {
      "cold_start": { "calls": 182, "tokens": 9400000, "sharePct": 7.2, "estimatedUsd": 18.80, "subagentCalls": 44 },
      "idle_ttl_miss": { "calls": 118, "tokens": 44600000, "sharePct": 34.4, "estimatedUsd": 89.20 },
      "compaction_rebuild": { "calls": 93, "tokens": 21500000, "sharePct": 16.6, "estimatedUsd": 43.00 },
      "model_or_effort_switch": { "calls": 41, "tokens": 7100000, "sharePct": 5.5, "estimatedUsd": 14.20 },
      "incremental_tail": { "calls": 5392, "tokens": 38400000, "sharePct": 29.6, "estimatedUsd": 76.80 },
      "unexplained_prefix_reset": {
        "calls": 65,
        "tokens": 8800000,
        "sharePct": 6.8,
        "estimatedUsd": 17.60,
        "likelyCauses": [
          "dynamic tool-list mutation or /mcp reload",
          "/reload-plugins --force mid-session",
          "gateway cache_control stripping or volatile system-prompt header",
          "Gemini 4 implicit-cache eviction under server load"
        ],
        "examples": []
      }
    }
  },
  "spikes": {
    "thresholdTokens": 8000,
    "deferredToolSpikes": { "total": 4, "wasted": 2, "wastedUncachedTokens": 31000, "wastedCachedReadUnits": 14000, "estimatedUsd": 0.09, "examples": [] },
    "skillLoadSpikes": { "total": 6, "suspectAutoTrigger": 1, "wastedUncachedTokens": 12000, "wastedCachedReadUnits": 600, "estimatedUsd": 0.03, "examples": [] }
  },
  "findings": [
    {
      "id": "context_rot_compounding",
      "title": "Context Rot & Compounding Tax (>200k flat-rate 1M prompts)",
      "count": 310,
      "tokens": 42000000,
      "tokenKind": "prompt above 200k on flat-1M model (0.05x cached read; high miss/compaction blast radius)",
      "weight": 0.05,
      "weightedTokens": 2100000,
      "estimatedUsd": 4.20,
      "fix": "Start a new conversation once a task finishes; recall degrades above 200k and any idle or compaction miss reloads the full prompt at 1x."
    }
  ],
  "startupSummary": {
    "issueCount": 2,
    "estimatedTurn0ReclaimableTokens": 14500,
    "mcpStartupTaxTokens": 0,
    "mcpMode": "deferred",
    "pointer": "Run `highbeam audit --startup` for Turn-0 config & rules breakdown (2 findings, ~14.5k tok/turn reclaimable)."
  }
}
```

#### B. `audit --startup --json`

```json
{
  "ok": true,
  "schemaVersion": "1.0.0",
  "platform": "win32",
  "harnessesAudited": ["claude-code", "antigravity"],
  "calibration": {
    "claudeCodeVersion": "2.1.325",
    "entrypointObserved": "cli",
    "valuesAreEstimated": true
  },
  "claudeCode": {
    "configFiles": {
      "claudeJson": { "path": "C:/Users/frank/.claude.json", "exists": true, "parseOk": true },
      "userSettings": { "path": "C:/Users/frank/.claude/settings.json", "exists": false, "parseOk": false },
      "projectSettings": { "path": "C:/Projects/burnoff/.claude/settings.json", "exists": false, "parseOk": false },
      "projectLocalSettings": { "path": "C:/Projects/burnoff/.claude/settings.local.json", "exists": false, "parseOk": false }
    },
    "checks": {
      "chromeDefaultEnabled": {
        "status": "pass",
        "keyLocation": "~/.claude.json",
        "value": false,
        "browserToolCalls7d": 0,
        "reclaimableTokensPerTurn": 0,
        "isEstimated": true,
        "fix": null
      },
      "artifactTool": {
        "status": "warn",
        "enableArtifactValue": null,
        "deprecatedDisableArtifactPresent": false,
        "entrypoint": "cli",
        "oneWayLockWarning": "Setting enableArtifact: false in settings.json is a one-way global lock and cannot be re-enabled per session with --settings.",
        "reclaimableTokensPerTurn": 8500,
        "isEstimated": true,
        "fixes": {
          "neverUseArtifacts": "Set \"enableArtifact\": false in ~/.claude/settings.json.",
          "occasionalArtifacts": "Leave \"enableArtifact\" unset and run terminal coding with: claude --disallowedTools Artifact"
        }
      },
      "bundledSkillsAndWorkflows": {
        "status": "warn",
        "disableBundledSkills": false,
        "workflowsDisabled": false,
        "repoMentionsAnthropicSdk": true,
        "priority": "high",
        "reclaimableTokensPerTurn": 6000,
        "isEstimated": true,
        "fix": "Set \"disableBundledSkills\": true and \"disableWorkflows\": true in ~/.claude/settings.json (or pass per-session --settings override)."
      },
      "mcpStartupTax": {
        "eagerGateActive": false,
        "gateReasons": [],
        "enableToolSearch": null,
        "disableExperimentalBetas": false,
        "isCustomGateway": false,
        "claudeCodeVersion": "2.1.325",
        "startupTaxTokensPerTurn": 0,
        "summaryLine": "MCP startup tax: 0 tok/turn (deferred loading active)",
        "unusedEagerServers": []
      }
    }
  },
  "antigravity": {
    "configFiles": {
      "globalMcpConfig": { "path": "C:/Users/frank/.gemini/config/mcp_config.json", "exists": true },
      "appMcpConfig": { "path": "C:/Users/frank/.gemini/antigravity/mcp_config.json", "exists": true },
      "workspaceMcpConfig": { "path": "C:/Projects/burnoff/.agents/mcp_config.json", "exists": false },
      "cachedManifestsDir": { "path": "C:/Users/frank/.gemini/antigravity/mcp", "exists": true, "serverCount": 12, "totalCachedManifestTokensEst": 56779 }
    },
    "checks": {
      "mcpStartupTax": {
        "eagerGateActive": false,
        "eagerServers": [],
        "startupTaxTokensPerTurn": 0,
        "summaryLine": "MCP startup tax: 0 tok/turn (deferred loading active)",
        "unusedEagerServers": []
      }
    }
  },
  "rulesAudit": {
    "thresholds": { "cautionRuleCount": 100, "ifScaleCliffRuleCount": 200, "tokenWarning": 8000 },
    "byHarness": {
      "claudeCode": { "files": [], "totalTokensEst": 0, "totalRuleCount": 0, "status": "pass" },
      "antigravity": { "files": [], "totalTokensEst": 0, "totalRuleCount": 0, "status": "pass" }
    }
  },
  "summary": {
    "issueCount": 2,
    "estimatedTurn0ReclaimableTokens": 14500,
    "estimatedWeeklySavingsUsd": 12.40
  }
}
```

---

### 3.3 Cross-Platform Path Resolver (`src/core/paths.mjs` & `src/config/paths.mjs`)

Add `resolveHarnessConfigPaths({ homeDir = getHomeDir(), cwd = process.cwd(), platform = process.platform } = {})`:

- **Home resolution:** `homeDir || process.env.USERPROFILE || process.env.HOME || os.homedir()` (never rely on literal `~` expansion in `fs` calls). Display labels use `~/` on POSIX and `%USERPROFILE%\` (or forward-slash normalized display) on `win32`.
- **Claude Code paths (strictly separated from Antigravity):**
  - User root JSON (Chrome key lives ONLY here): `path.join(homeDir, '.claude.json')`
  - User settings: `path.join(homeDir, '.claude', 'settings.json')`
  - Project settings: `path.join(cwd, '.claude', 'settings.json')` and `path.join(cwd, '.claude', 'settings.local.json')`
  - Project MCP: `path.join(cwd, '.mcp.json')`
  - Transcripts root: `path.join(homeDir, '.claude', 'projects')`
  - Rules files: `path.join(homeDir, '.claude', 'CLAUDE.md')`, `path.join(cwd, 'CLAUDE.md')`, `path.join(cwd, '.claude', 'CLAUDE.md')`, `path.join(cwd, 'AGENTS.md')`
- **Google Antigravity paths:**
  - Global MCP configs: `path.join(homeDir, '.gemini', 'config', 'mcp_config.json')` and `path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json')`
  - Workspace MCP config: `path.join(cwd, '.agents', 'mcp_config.json')`
  - Cached MCP manifests (read-only schema sizing): `path.join(homeDir, '.gemini', 'antigravity', 'mcp')`
  - Conversations SQLite dir: `path.join(homeDir, '.gemini', 'antigravity', 'conversations')` (plus `-ide` and `-cli` via existing `getAntigravitySurfaces()`)
  - Rules files: `path.join(homeDir, '.gemini', 'GEMINI.md')`, `path.join(homeDir, '.gemini', 'config', 'plugins', '*', 'rules', 'AGENTS.md')` (enabled plugins only), `path.join(cwd, 'GEMINI.md')`, `path.join(cwd, 'AGENTS.md')`, `path.join(cwd, '.agents', 'rules', '*.md')`
- **Safety invariant:** Never read or open `oauth_creds.json`, `.credentials.json`, or any `env`/`headers` secrets inside `mcp_config.json`.

---

## 4. Phased Implementation Steps

### Phase 0: Model Rate Card & Valuation Engine (`src/core/pricing.mjs` + `src/core/habits_audit.mjs` + `bin/ctxtop.mjs`)

**Estimated Effort:** 4 to 5 hours.

1. **Create `src/core/pricing.mjs` (and mirror into `burnoff/src/config/pricing.mjs`):**
   - Export `RATE_CARD_VERSION`, `resolveModelRateCard({ model, label, timestampMs, promptTokens, serviceTier })`, `valuateCall(call)`, and `valuateBatch(calls)`.
   - Implement exact date-aware rate table (backed by `config/modelCatalog.json` + frozen fallback table so pure unit tests work without disk I/O):
     - `gemini-4-neon`: `$3.00` in / `$0.15` cached (`0.05x`) / `$15.00` out, flat 1M, implicit cache floor `4,096` tokens, output includes thinking tokens.
     - `gemini-4-carbon` & `gemini-4-argon`: `$2.00` in / `$0.10` cached (`0.05x`) / `$10.00` out through `2026-11-30T23:59:59Z`; **`$4.00` in / `$0.20` cached (`0.05x`) / `$20.00` out starting `2026-12-01T00:00:00Z`**, flat 1M, implicit cache floor `4,096` tokens.
     - `gemini-4-hydrogen`: `$1.50` in / `$0.075` cached (`0.05x`) / `$7.50` out, flat 1M, implicit cache floor `4,096` tokens.
     - `gemini-3.8-flash`: `$0.75` in / `$0.075` cached (`0.10x`) / `$3.75` out through `2026-12-31T23:59:59Z`; `$1.50` in / `$0.15` cached (`0.10x`) / `$7.50` out starting `2027-01-01T00:00:00Z`.
     - `gemini-3.1-pro` (`$2.00` in / `$0.20` cached `0.10x` / `$12.00` out <= 200k; `$4.00` / `$0.40` / `$18.00` > 200k) and `gemini-2.5-pro` (`$1.25` / `$0.125` / `$10.00` <= 200k; `$2.50` / `$0.25` / `$15.00` > 200k).
     - `claude-opus-5-5`: `$4.00` in / `$0.20` cached read (`0.05x`) / `$5.00` 5m write (`1.25x`) / `$8.00` 1h write (`2.0x`) / `$20.00` out, flat 1M, cache floor `1,024` tokens.
     - `claude-sonnet-5-5`: `$2.00` in / `$0.10` cached read (`0.05x`) / `$2.50` 5m write (`1.25x`) / `$4.00` 1h write (`2.0x`) / `$10.00` out, flat 1M, cache floor `1,024` tokens.
     - `claude-fable-5-1`: `$10.00` in / `$0.25` cached read (`0.025x`) / `$12.50` 5m write / `$20.00` 1h write / `$50.00` out, flat 1M.
     - `claude-haiku-5-5`: `$0.10` in / `$0.01` read (`0.10x`) / `$0.50` out <= 100k; `$0.50` in / `$0.05` read / `$2.50` out (`5x` cliff) > 100k, cache floor `1,024` tokens.
     - `gpt-6.1-sol`: `$3.00` in (placeholder verified via catalog) / `0.05x` cached read / `1.25x` cache write, cache floor `512` tokens.
   - **Alias & Label Disambiguation (Grounded in Live 7d DBs):**
     - Strip effort suffixes (`-low`, `-medium`, `-med`, `-high`, `-xhigh`, `-extra-high`, `-tiered-high`) during normalization before lookup.
     - Handle `gemini-flash-worker-agy` paired with display label `Gemini 4 Hydrogen (Orchestrator)` -> resolve to `gemini-4-hydrogen` (not `gemini-3.8-flash`), while `gemini-flash-worker-agy` paired with `Gemini Flash` resolves to `gemini-3.8-flash`.
     - Map `gemini-pro-orchestrator-neon` / `Orchestrator (Neon)` -> `gemini-4-neon`, `gemini-pro-orchestrator` / `Orchestrator (Carbon)` -> `gemini-4-carbon`, `gemini-pro-orchestrator-argon` / `Orchestrator (Argon)` -> `gemini-4-argon`.
     - **Unknown Model Fallback:** Any unrecognized model string (such as a bare `Orchestrator` or `unknown`) returns `{ modelId: raw, unmappedModel: true, cachedReadWeight: 0.05, inputPer1M: null, estimatedUsd: null, minCacheableTokens: 4096 }`, so uncached-equivalent units still compute accurately at `0.05x` while USD totals exclude unpriced calls and emit an explicit `unmappedModelCalls` warning.
   - **Date Boundary & Projection Logic:**
     - Evaluate each call at its own UTC timestamp (`call.start * 1000` in Antigravity, `Date.parse(step.createdAt)` in Claude Code). A 7-day window spanning Nov 28 to Dec 4 automatically prices Nov 28-30 Carbon/Argon calls at `$2/$0.10/$10` and Dec 1-4 calls at `$4/$0.20/$20`.
     - When `nowMs` is within 14 days before a scheduled rate increase (`2026-12-01` Carbon/Argon or `2027-01-01` Flash), populate `valuation.upcomingRateChanges` with the projected weekly delta.

2. **Refactor `src/core/habits_audit.mjs` & `bin/ctxtop.mjs`:**
   - Remove hardcoded `HABITS_CONSTANTS.CACHED_TOKEN_WEIGHT = 0.25`. Compute per-item `weightedTokens` and `estimatedUsd` through `pricing.mjs` (weighted by the call's real `cachedReadWeight`, e.g. `0.05` on Gemini 4 / Claude 5.5, `0.10` on Gemini 3.1 Pro / Haiku 5.5).
   - Split the `>200k` prompt habit finding into two distinct findings using `resolveModelCliffSpec()` from `cliffBreaker.mjs`:
     - **`context_rot_compounding`** (flat-rate 1M models: Gemini 4, Claude Opus/Sonnet/Fable 5.5): Title `"Context Rot & Compounding Tax (>200k flat-rate 1M prompts)"`, priced at real `0.05x` cached read weight, with `Fix:` noting recall degradation and the `1x` blast radius if an idle or compaction miss hits.
     - **`pricing_cliff`** (tiered models: `gemini-3.1-pro` > 200k, `gemini-2.5-pro` > 200k, `claude-haiku-5-5` > 100k, `gpt-5.4+` > 272k): Title `"Long-Context Pricing Cliff (full prompt repriced)"`, priced at the exact incremental cliff surcharge (`aboveCliffRate - baseRate`) from `pricing.mjs`.
   - Preserve partial-week daily-rate normalization (`computeWeekOverlapDays`, L489-L497) across all findings and add `estimatedUsd` to CLI table lines.
   - Update `burnoff/src/ci/pr-cost.mjs` (L253-L254) to call `pricing.mjs` instead of `cacheReadTok * 0.1`.

---

### Phase 1: Full Uncached-Token Attribution & Cache-Safe Guardrail (Widened Upgrade 5)

**Estimated Effort:** 5 to 6 hours.

1. **Extend Extraction in `src/core/cache_survival.mjs` (Antigravity) & `src/storage/jsonl-parser.mjs` (Claude Code):**
   - **Antigravity (`extractCallsFromOpenDb`):**
     - Query `SELECT idx, step_type FROM steps ORDER BY idx` and map `steps.metadata` `20.3` (`gen_metadata.idx`) -> `stepIdx`.
     - Record `compactionStepIdxs`: sorted array of `steps.idx` where `step_type === 23`.
     - Query `parent_references` (`SELECT COUNT(*) AS c FROM parent_references`) to attach `isSubagent: boolean` on each call.
     - Do **not** drop calls lacking `start`/`end` timestamps from attribution; preserve them in `idx` order so total uncached tokens reconcile 100% with `totals.uncachedTokens`.
   - **Claude Code (`jsonl-parser.mjs` & `session_auditor.mjs`):**
     - Track `isCompactSummary === true`, `system.subtype === 'compact_boundary'`, `type === 'summary'`, and `isSidechain === true` per step.
     - Normalize Claude uncached input per turn as `input_tokens + cache_creation_input_tokens` (separating `ephemeral_5m` and `ephemeral_1h` writes for exact USD billing in `pricing.mjs` while keeping token bucket reconciliation exact).

2. **Create `src/core/uncached_attribution.mjs`:**
   - Partition every model call `c` (grouped per conversation, sorted chronologically by `start` then `idx`) into **exactly one** mutually exclusive bucket using deterministic precedence so `sum(bucket.tokens) === totalUncachedTokens` (zero drift):
     1. **`cold_start`**:
        - First model call of a conversation (`!prevAny`), OR first call of a subagent DB (`isSubagent && !prevAny`), OR `prevPrompt < rateCard.minCacheableTokens` (`4,096` on Gemini 4, `1,024` on Claude, `512` on OpenAI).
        - Attribute `c.uncached` to `cold_start`.
     2. **`compaction_rebuild`**:
        - A compaction occurred between `prev` and `c`:
          - Antigravity: at least one `step_type === 23` exists with `prev.stepIdx < compactIdx <= c.stepIdx` OR (`c.prompt < 0.80 * prevPrompt && !hit`).
          - Claude Code: an explicit `compact_boundary` / `isCompactSummary` / `summary` record appeared between `prev` and `c` OR (`c.prompt < 0.80 * prevPrompt && !hit`).
        - Attribute `c.uncached` to `compaction_rebuild`.
     3. **`model_or_effort_switch`**:
        - Same conversation, `(c.model, c.label)` differs from `(prev.model, prev.label)` (or Claude `api-request-shape` model/reasoning changed) AND cache missed (`c.cacheRead / prevPrompt < 0.50`).
        - Attribute `c.uncached` to `model_or_effort_switch`.
     4. **`idle_ttl_miss`**:
        - Same `(model, label)`, no compaction, cache missed (`c.cacheRead / prevPrompt < 0.50`), AND `idleSec >= IDLE_MISS_SECONDS` (`300`s default, or `3600`s when Claude `1h` TTL cache write was active on `prev`).
        - Attribute `c.uncached` to `idle_ttl_miss`.
     5. **`unexplained_prefix_reset`**:
        - Warm session (`idleSec < IDLE_MISS_SECONDS` or timestamp unavailable), no compaction, same `(model, label)`, AND cache dropped sharply (`c.cacheRead / prevPrompt < 0.50` AND `c.uncached >= Math.max(4096, 0.35 * prevPrompt)`).
        - Attribute `c.uncached` to `unexplained_prefix_reset` and attach top examples `(conv, idx, idleSec, prevPrompt, cacheRead, uncached)` plus likely-cause diagnostics: `/reload-plugins --force`, manual `/mcp` reload, dynamic tool-list mutation, gateway `cache_control` stripping, volatile system-prompt header, or (Antigravity Gemini 4) server-side implicit cache eviction.
     6. **`incremental_tail`**:
        - All remaining warm calls (`hit === true`, where `c.uncached` is simply the fresh user prompt + new tool output appended after the warm cached prefix, or small uncached deltas below reset threshold).
        - Attribute `c.uncached` to `incremental_tail`.
   - **Hard Assertion / Self-Check:** Compute `reconciliationDeltaTokens = totalUncachedTokens - sum(buckets)`. Unit tests enforce `reconciliationDeltaTokens === 0` across all synthetic and replayed logs.

3. **Drop `.mcp.json` File-Edit Runtime Hook & Update Canonical Rules:**
   - Do **not** implement a `PreToolUse` hook blocking edits to `.mcp.json` (editing `.mcp.json` on disk does not hot-reload Claude Code MCP tools mid-session, so a runtime hook produces friction with near-zero cache benefit).
   - Add one concise rule to `ga-visualizer-v2/rules/AGENTS.md` (and mirrored plugin rules via `sync_mirrors.mjs`): avoid running `/mcp` reload, `/reload-plugins --force`, or toggling tools mid-session; queue tool changes between sessions or after `/compact`.
   - Surface actual mid-session prefix wipes via the `unexplained_prefix_reset` telemetry bucket in `audit --habits`.

---

### Phase 2: Empirically Grounded Turn-0 Config Auditor & Verified CLI Fixes (Upgrades 1 & 4)

**Estimated Effort:** 6 to 7 hours.

1. **Create `src/core/fix_templates.mjs` (Shared Verified CLI Fix Helper):**
   - Accepts `{ platform = process.platform, harness }` and renders exact, shell-safe commands:
     - On `win32` (PowerShell): escapes inner double quotes safely (e.g., `claude --disallowedTools Artifact`, `claude --settings '{\"disableBundledSkills\": true}'` or PowerShell-safe single-quoted JSON verified in Step 2.1).
     - On POSIX (`darwin`/`linux`): standard single-quoted JSON (`claude --settings '{"disableBundledSkills": true}'`).
   - Maintains an explicit allowlist of verified Claude Code CLI flags (`--chrome`, `--no-chrome`, `--disallowedTools`, `--settings`, `--mcp-config`, `--strict-mcp-config`, `--model`) and a **hard blocklist** test asserting that `--tools` is **never** emitted as a single-tool workaround (because `--tools` is a strict allowlist that disables `Bash`, `Edit`, and `Write`).

2. **Create `src/core/startup_audit.mjs` (`audit --startup`):**
   - Implement tolerant **JSONC reader** (`parseJsoncReadOnly`) that strips `//` line comments, `/* ... */` block comments, and trailing commas without mangling `https://` URLs inside strings, returning `{ exists, parseOk, parsed, error }` so missing or commented settings files never crash the auditor.
   - **Check 1: Chrome Default Enabled (Claude Code only, exact path):**
     - Inspect `"claudeInChromeDefaultEnabled"` **exclusively in `~/.claude.json`**. Never read or warn on `~/.claude/settings.json` or `.claude/settings.json` for this key (Claude Code ignores it there).
     - Cross-check 7-day Claude Code transcripts for browser/Chrome MCP tool usage (`mcp__claude-in-chrome__*` or `chrome` tool calls).
     - If `"claudeInChromeDefaultEnabled": true` AND `browserToolCalls7d === 0`, emit `warn` with estimated/calibrated token tax and `Fix:` recommending setting `"claudeInChromeDefaultEnabled": false` in `~/.claude.json` and using `claude --chrome` on demand.
   - **Check 2: Artifact Built-In Tool & One-Way Lock Safety (Claude Code only):**
     - Inspect `"enableArtifact"` and deprecated `"disableArtifact"` across `~/.claude/settings.json`, `.claude/settings.json`, and `.claude/settings.local.json`.
     - Detect whether recent sessions used `entrypoint: "sdk-ts"` (IDE/SDK already drops `Artifact` unless `CLAUDE_CODE_ARTIFACT=1` is set) vs `entrypoint: "cli"`.
     - Flag deprecated `"disableArtifact": true` with migration guidance.
     - When `enableArtifact` is unset/`true` on CLI sessions and `Artifact` tool calls in 7d === 0, emit an explicit warning noting that `"enableArtifact": false` is a **one-way global lock** that cannot be overridden per session via `--settings '{"enableArtifact": true}'`, and emit **two distinct `Fix:` paths**:
       1. *Never use Artifacts:* set `"enableArtifact": false` in `~/.claude/settings.json`.
       2. *Need Artifacts occasionally:* leave `"enableArtifact"` unset and run terminal coding via `claude --disallowedTools Artifact` (or project `permissions.deny`), keeping plain `claude` available when Artifacts are needed.
   - **Check 3: Bundled Skills & Workflows (Claude Code only):**
     - Check `"disableBundledSkills": true` and `"disableWorkflows": true` / `"enableWorkflows": false` across settings layers.
     - Inspect workspace `package.json` (dependencies/devDependencies) and top-level source/README markers for `@anthropic-ai/sdk`, `claude-`, or `cache_control` / `prompt caching`. When matched, elevate severity to `high` because Claude Code's bundled `/claude-api` skill auto-triggers aggressively in Anthropic SDK repos.
   - **Check 4: Rules & Instruction-Count Audit (Both Harnesses, Strictly Separated):**
     - Scan active global + workspace rules files per harness:
       - Claude Code: `~/.claude/CLAUDE.md`, `<cwd>/CLAUDE.md`, `<cwd>/.claude/CLAUDE.md`, `<cwd>/AGENTS.md` (deduplicated by realpath).
       - Antigravity: `~/.gemini/GEMINI.md`, enabled plugin `rules/AGENTS.md` under `~/.gemini/config/plugins/`, `<cwd>/GEMINI.md`, `<cwd>/AGENTS.md`, `<cwd>/.agents/rules/*.md`.
     - For each file, compute:
       - `tokensEst = Math.ceil(chars / 4)`
       - `ruleCount`: count of discrete imperative bullets/numbered items (`^\s*(?:[-*+]|\d+\.)\s+\S`), excluding fenced code blocks and markdown table separator rows.
     - Emit tiered advisories even when token cost looks cheap at `0.05x`:
       - `ruleCount >= 100`: `caution` ("Approaching IFScale instruction adherence drop-off")
       - `ruleCount >= 200`: `warn` ("IFScale instruction cliff exceeded; move domain rules into on-demand SKILL.md files")
       - `tokensEst >= 8,000`: `warn` ("Static Turn-0 prefix bloat")
   - **Integration into `bin/ctxtop.mjs` and `src/core/habits_audit.mjs`:**
     - Add `audit --startup [--platform all|claude|antigravity] [--days 7] [--cwd <dir>] [--json]` to `bin/ctxtop.mjs` (and `burnoff audit --startup` in `bin/burnoff.mjs`).
     - Append a compact 1-line summary pointer to `formatHabitsReport()` output (and `startupSummary` in `--json`) so users running `audit --habits` discover Turn-0 issues without cluttering the habits table.

---

### Phase 3: Compaction-Bounded Mid-Session Schema & Skill Spike Detector (Upgrade 3)

**Estimated Effort:** 4 to 5 hours.

1. **Create `src/core/spike_detector.mjs`:**
   - Walk each conversation's ordered model calls alongside its tool/skill events and compaction boundaries (`compactionStepIdxs`).
   - Identify candidate mid-session prompt spikes where:
     - `idx > 0` (not cold start),
     - No compaction occurred between `prev` and `curr`,
     - `promptDelta = currPrompt - prevPrompt >= 8_000` (or `>= 5_000` when directly paired with a skill load).
   - **Classifier A: Deferred Tool / `ToolSearch` Spikes:**
     - **Claude Code trigger:** Preceding assistant turn invoked `ToolSearch` (or `MCPSearch`), injecting deferred tool schema(s) for namespace `<ns>`.
     - **Antigravity trigger:** Preceding step was `read_file` matching `[\\/]mcp[\\/]([^\\/]+)[\\/].*\.json$`.
     - **Waste rule:** Mark `classification = 'wasted'` if EITHER:
       1. The immediately following tool call in that namespace errored out (e.g., browser extension disconnected, MCP server unreachable, `status === 7` in Antigravity or `is_error === true` in Claude Code), OR
       2. Zero tool calls belonging to the loaded namespace executed in `(spikeStep .. min(nextCompactionStep, lastConversationStep)]`.
   - **Classifier B: Skill Load Spikes (Never Judge by Tool-Call Namespaces):**
     - **Claude Code trigger:** Assistant invoked `Skill` tool (auto-triggered when preceding user message did NOT contain an explicit `/<skill-name>` slash command), injecting `>= 5,000` tokens.
     - **Antigravity trigger:** Assistant called `read_file` on a `SKILL.md` path (`>= 5,000` tokens delta) without explicit `/<skill-name>` or skill-name mention in the preceding user turn.
     - **Waste rule:** Do **not** check downstream tool calls (skills inject guidance text, not tool schemas). Mark `classification = 'suspect_auto_trigger'` ONLY when the auto-invoked skill load is followed within `<= 2` model turns by:
       - `/clear` or new session boundary,
       - Context compaction (`step_type === 23` / `compact_boundary`),
       - Conversation end, OR
       - Explicit user correction/abort signal (e.g. user turn immediately contradicting/stopping the skill action).
     - **Fix recommendations:**
       - Custom workspace/user skill: add `disable-model-invocation: true` to `SKILL.md` YAML frontmatter.
       - Built-in Claude Code skill (e.g., `/claude-api`): set `"disableBundledSkills": true` in `~/.claude/settings.json`.
   - **Compaction-Bounded Cost Math:**
     - Let `endStep = min(nextCompactionStep - 1, lastConversationStep)` and `survivingReads = count(modelCalls in (spikeStep .. endStep])`.
     - Compute cost via `pricing.mjs`:
       - Write cost on `spikeStep`: `spikeTokens * 1.0` (or `1.25x` if Claude 5m cache creation) at `inputPer1M`.
       - Subsequent read tail cost: `spikeTokens * survivingReads * rateCard.cachedReadWeight` (e.g. `0.05x` on Gemini 4 / Claude 5.5) strictly capped at `endStep`.
     - Emit `{ spikeTokens, survivingReads, boundedByCompaction, uncachedWriteTokens, cachedReadEquivUnits, estimatedUsd }`.

---

### Phase 4 (Conditional): Eager-Only MCP Schema Tax Tracker (Upgrade 2)

**Estimated Effort:** 3 to 4 hours (only activates per-turn math when the Eager Gate trips).

1. **Implement the Eager-Loading Gate in `src/core/mcp_auditor.mjs` + `src/core/startup_audit.mjs`:**
   - **Antigravity Eager Gate:** Active ONLY if at least one non-disabled server in `~/.gemini/config/mcp_config.json`, `~/.gemini/antigravity/mcp_config.json`, or `<cwd>/.agents/mcp_config.json` explicitly sets:
     - `eager === true`, OR
     - `lazy === false`, OR
     - `loading === 'eager'`, OR
     - `loadingMode === 'eager'`.
   - **Claude Code Eager Gate:** Active ONLY if at least one of the following holds across `process.env`, `.claude/settings.local.json`, `.claude/settings.json`, or `~/.claude/settings.json`:
     - `ENABLE_TOOL_SEARCH` is explicitly `'false'` / `'0'`, OR
     - `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` is `'1'` / `'true'`, OR
     - `ANTHROPIC_BASE_URL` points to a non-first-party custom gateway AND detected Claude Code version `< 2.1.304` AND `ENABLE_TOOL_SEARCH` is not explicitly `'true'`, OR
     - Empirical Step 2.1 calibration confirms sub-threshold `auto` mode loads small MCP catalogs upfront AND `<cwd>/.mcp.json` / `~/.claude.json` defines active MCP servers whose combined schemas sit below the ~10% context deferral threshold.
   - **Default Lazy Output (Zero False Positives):**
     - When the gate is `false`, `audit --startup` reports:
       `MCP startup tax: 0 tok/turn (deferred loading active)`
     - Skip per-turn multiplication entirely (no phantom Turn-0 MCP waste).

2. **Eager Schema Sizing & 7-Day Usage Cross-Reference (Strictly Read-Only, Zero Server Spawning):**
   - Never execute or spawn stdio MCP servers to inspect schemas.
   - Size eager servers strictly from safe local metadata:
     - Antigravity: sum file sizes of `~/.gemini/antigravity/mcp/<server>/*.json` divided by `4` (`CHARS_PER_TOKEN`), falling back to explicit config hints (`estimatedTokens`) or conservative default (`3,200` tok, labeled `est.`).
     - Claude Code: read `tools-used` / `api-request-shape` from recent session JSONL transcripts when available, or labeled `est.` fallback.
   - Cross-reference each eager server against 7-day tool calls (`call_mcp_tool` / server-prefixed tool names in Antigravity `steps`, `mcp__<server>__*` in Claude Code JSONL).
   - For eager servers with `0` calls in 7 days, price the per-turn tax via `pricing.mjs` (both `1x` uncached cold/miss reloads and `0.05x` warm reads) and suggest between-session disabling (`ctxtop doctor --disable-idle-mcp=<server>` or removing `"eager": true` / `"loading": "eager"`).

---

### 4.1 Mirror Sync & `DET-05` Compatibility Rules

- **3-Way Mirror Sync (`ga-visualizer-v2`):** After implementing each phase in `c:\Projects\ga-visualizer-v2`, run `node scripts/sync_mirrors.mjs` and verify SHA-256 parity across:
  1. `c:\Projects\ga-visualizer-v2` (canonical root)
  2. `c:\Projects\ga-visualizer-v2\.agents\plugins\agy-horizon-flightcheck`
  3. `%USERPROFILE%\.gemini\config\plugins\agy-horizon-flightcheck` and `agy-horizon`
  4. `evaluation_bundles/`
- **No `DET-05` Violations:**
  - Keep all new unit tests in new dedicated `test/*.test.mjs` files (or strictly append new tests to existing files; never delete or skip existing assertions).
  - Never leave empty `catch {}` blocks without logging or `// ignore: <reason>`.
  - Never use em dashes (`\u2014`) in CLI output strings, `Fix:` coaching templates, or docs.

---

## 5. Test & Replay Validation Suite

### 5.1 Unit Tests (`node:test`)

All unit tests run via `node --test` with zero network access and zero writes outside temp dirs:

1. **`test/pricing_rate_card.test.mjs` (Phase 0):**
   - Verifies Dec 1, 2026 cutover for `gemini-4-carbon` and `gemini-4-argon`: `2026-11-30T23:59:59Z` -> `$2/$0.10/$10`, `2026-12-01T00:00:00Z` -> `$4/$0.20/$20` (`0.05x` cached read weight in both windows).
   - Verifies Jan 1, 2027 cutover for `gemini-3.8-flash`: `$0.75/$0.075/$3.75` -> `$1.50/$0.15/$7.50` (`0.10x`).
   - Verifies flat 1M pricing on `gemini-4-neon`, `gemini-4-hydrogen`, `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-fable-5-1` (`0.025x`), and `gpt-6.1-sol` (`0.05x` read, `1.25x` write).
   - Verifies tiered cliff step-up on `gemini-3.1-pro` (`>200k`), `gemini-2.5-pro` (`>200k`), and `claude-haiku-5-5` (`>100k`, `5x`).
   - Verifies alias resolution (`gemini-4-hydrogen-tiered-high`, `claude-opus-5-5-high`, `gemini-flash-worker-agy` + `Gemini 4 Hydrogen (Orchestrator)` label) and unknown fallback (`Orchestrator` -> `cachedReadWeight: 0.05`, `unmappedModel: true`, `estimatedUsd: null`).
   - Verifies `>200k` habit split: flat-1M calls route to `context_rot_compounding`, tiered calls route to `pricing_cliff`.

2. **`test/uncached_attribution.test.mjs` (Phase 1):**
   - Verifies exact 100% bucket reconciliation (`reconciliationDeltaTokens === 0`) across mixed synthetic conversations containing cold starts, subagent spawns, `<4096` below-floor prefixes, `>=5m` idle TTL misses, `step_type = 23` compactions, Claude `compact_boundary` / `isCompactSummary` compactions, model/effort switches, warm incremental tails, and `<5m` unexplained prefix resets.
   - Verifies calls with null timestamps still reconcile into the total without dropping tokens.

3. **`test/startup_audit.test.mjs` (Phases 2 & 4):**
   - **Chrome scoping test:** Asserts `"claudeInChromeDefaultEnabled": true` in `~/.claude.json` triggers a warning when 7d browser tool usage is `0`, whereas placing `"claudeInChromeDefaultEnabled": true` inside `~/.claude/settings.json` does **not** trigger a Chrome warning.
   - **One-way `enableArtifact` lock test:** Verifies output includes the one-way lock warning, offers both `~/.claude/settings.json` (`"enableArtifact": false`) and `claude --disallowedTools Artifact`, flags deprecated `"disableArtifact": true`, and skips CLI `Artifact` bloat warnings when only `sdk-ts` entrypoint is observed.
   - **Bundled skills & JSONC tolerance test:** Parses settings files containing `//` comments, `/* ... */` blocks, and trailing commas; elevates priority when `package.json` includes `@anthropic-ai/sdk`.
   - **Rules bullet-count test:** Ignores bullets inside fenced code blocks, flags `>= 100` bullets (`caution`) and `>= 200` bullets (`warn`, IFScale cliff) separately for Claude Code vs Antigravity.
   - **Lazy-vs-Eager MCP gate test (Phase 4):**
     - Default Antigravity (`loading: "lazy"` or unset) and default Claude Code (`ENABLE_TOOL_SEARCH` unset on first-party endpoint) -> `eagerGateActive: false`, `startupTaxTokensPerTurn: 0`, exact string `"MCP startup tax: 0 tok/turn (deferred loading active)"`.
     - Explicit `"eager": true` or `"loading": "eager"` in Antigravity, or `ENABLE_TOOL_SEARCH=false` / `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1` / custom gateway on `< 2.1.304` in Claude Code -> `eagerGateActive: true`, sizes cached manifests without spawning any process, and flags unused 7d servers.

4. **`test/spike_detector.test.mjs` (Phase 3):**
   - Verifies compaction-bounded cost math: a `20k` spike at step 10 with compaction at step 14 and conversation end at step 40 charges `1x` write + `3` surviving reads (`steps 11..13`), NOT `30` reads (`steps 11..40`).
   - Verifies Deferred Tool / `ToolSearch` classifier flags wasted spikes on immediate error OR zero calls to the loaded namespace before compaction.
   - Verifies Skill Load classifier does NOT flag a skill as wasted merely because zero MCP/custom tools were called; flags `suspect_auto_trigger` only when auto-invoked (`>= 5k` tok, no explicit user `/skill`) and followed within `<= 2` turns by `/clear`, compaction, end, or user correction.

5. **`test/fix_templates_flags.test.mjs` (Phase 2):**
   - Renders `win32` PowerShell and POSIX `sh` variants of every `Fix:` template.
   - Asserts every rendered `claude ...` command uses only allowlisted verified flags, NEVER emits `--tools` as a narrow allowlist, and contains zero em dashes (`\u2014`).

### 5.2 Local 7-Day Replay Validation (Pre-Ship Gate)

Before merging Phase 1 and cutting a release, run the read-only replay command against local 7-day logs in `c:\Projects\ga-visualizer-v2`:

```powershell
# 1. Run unit test suite
node --test test/pricing_rate_card.test.mjs test/uncached_attribution.test.mjs test/startup_audit.test.mjs test/spike_detector.test.mjs test/fix_templates_flags.test.mjs test/habits_audit.test.mjs test/cache_survival.test.mjs test/opt_a9_mcp_diet_and_auditor.test.mjs

# 2. Replay 7-day Antigravity logs and verify 100% uncached bucket reconciliation
node bin/ctxtop.mjs audit --habits --days 7 --json | node -e "const d = JSON.parse(require('node:fs').readFileSync(0,'utf8')); console.log({ totals: d.totals, reconciliationDelta: d.uncachedAttribution.reconciliationDeltaTokens, buckets: Object.fromEntries(Object.entries(d.uncachedAttribution.buckets).map(([k,v])=>[k, {calls:v.calls, M:+(v.tokens/1e6).toFixed(2), pct:v.sharePct, usd:v.estimatedUsd}])), usd: d.valuation.totalEstimatedUsd, unmapped: d.valuation.unmappedModels });"

# 3. Run Turn-0 startup audit (human + JSON)
node bin/ctxtop.mjs audit --startup --cwd C:\Projects\burnoff
node bin/ctxtop.mjs audit --startup --cwd C:\Projects\burnoff --json

# 4. Sync 3-way mirrors and verify SHA-256 parity
node scripts/sync_mirrors.mjs --check
```

**Replay Acceptance Criteria:**
- `uncachedAttribution.reconciliationDeltaTokens === 0` across all `61+` conversations in the 7-day window.
- The previously unattributed `78.1M` gap resolves cleanly across `compaction_rebuild` (`93` compactions), `cold_start`, `incremental_tail`, and `unexplained_prefix_reset` (with `< 1%` unmapped model calls after adding `gemini-4-hydrogen-tiered-high` and `gemini-flash-worker-agy` label disambiguation).
- `audit --startup` reports `MCP startup tax: 0 tok/turn (deferred loading active)` on the local default-lazy Antigravity and Claude Code setups with zero false positives.
- `scripts/sync_mirrors.mjs --check` exits `0` with 100% SHA-256 mirror parity.
