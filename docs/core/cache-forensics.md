# Core Spec: Prompt-Cache Forensics (`uncached-attribution`, `prefix-guard`)

**Claim to prove:** Every uncached token in a session transcript is partitioned into 6 mutually exclusive buckets that sum exactly to provider-reported uncached tokens (`reconciliationDeltaTokens === 0`).

## 1. What Triggers Attribution & Prefix Checks

| Component | Surface | Function |
| :--- | :--- | :--- |
| `attributeUncachedTokens` (`src/config/uncached-attribution.mjs`) | `burnoff audit`, `burnoff pr-cost`, `burnoff replay` | Classifies every API call's uncached tokens (`freshInput + cacheCreation`) into 6 buckets: `cold_start`, `compaction_rebuild`, `model_or_effort_switch`, `idle_ttl_miss`, `unexplained_prefix_reset`, and `incremental_tail`. |
| `prefix-guard` (`src/guards/prefix-guard.mjs`) | `PreToolUse` / `SessionStart` / `audit` | Detects volatile prompt-prefix mutations (dynamic MCP `listChanged`, toolset changes, mid-session model/effort switches, TTL downgrades `BO-TTL-03..05`, custom gateway header stripping). |

## 2. Thresholds & Defaults

- **Reconciliation invariant:** `sum(6 buckets) === totalUncachedTokens` (`reconciliationDeltaTokens === 0`) for every session.
- **Cache TTL tiers:** `5m` (`300s`) and `1h` (`3600s`) idle expiry windows; `guards.cacheTtlTier: '5m'`.
- **Model-switch warm threshold:** `guards.modelSwitchWarmMinTokens: 10000`.
- **Upstream quirk separation:** Separates actionable prefix resets from known provider/harness behaviors (e.g., Anthropic 20-block cache lookback `likely_lookback_miss`, Gemini 4 append floor `2050` tokens / short-gap eviction, Claude 5.5 `/compact` miss `#99624`, `--resume` cold rebuild `#42338`).

## 3. What the User / Agent Sees

- **`burnoff audit`:** Prints `Uncached Drivers` sorted by token impact, highlighting actionable vs upstream-attributed resets, `BO-READ-01` serial single-read triangles, `BO-OUT-01` output truncation loops, and `BO-CMP-02` excessive compaction cycles.
- **Runtime hooks:** Non-blocking advisories (`BO-TTL-03`, `BO-MOD-01`, `BO-CLF-01`) injected into `additionalContext` before expensive cache invalidations or pricing cliffs.

## 4. Escape Hatch

- Set `ciBudgetGate.excludeUpstreamBugHeuristics: true` or `--exclude-upstream-bugs` in `pr-cost`/`ci-gate` to compare gross vs actionable waste.
- Set `guards.modelSwitchAction: 'allow'` (default) or `guards.preCliffEnabled: false` in `.burnoff.yaml` to silence runtime advisories.

## 5. Known Blind Spots

- **Transcript schema drift:** Relies on client JSONL fields (`usage`, `cache_read_input_tokens`, `cache_creation`, `isCompactSummary`). Monitored via parser `parseCoverage` (`> 1%` unrecognized lines marks cost/attribution unreliable).
- **Antigravity attribution:** Marked `experimental` because Antigravity omits explicit `cache_creation` buckets and splits telemetry across JSONL + SQLite DBs.
- **Opaque server-side evictions:** When a provider evicts a warm KV cache without a visible transcript mutation, it lands in `unexplained_prefix_reset` (labeled as upstream eviction when matching short-gap patterns).

## 6. Measurement & Reconciliation Proof

- **Accuracy test:** `burnoff replay <transcript>` and `burnoff audit` assert `reconciliationDeltaTokens === 0` (`0%` reconciliation error) against provider-reported `freshInput + cacheCreation` tokens across every session.
