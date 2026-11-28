# Prompt Cache Billing Math: Why Blind Output Clamps Fail Without Prefix Discipline

Most developer tools framed around "saving AI coding tokens" focus purely on shortening bash stdout. That optimizes a small fraction of your session spend while leaving the biggest cost multiplier untouched: **prompt cache write vs. cache read asymmetry** and **Turn-0 context bloat**.

## 1. The `0.27x` Discount Reality (Why Every Token Must Be Valued Twice)

Modern coding agents replay the full conversation prefix on every turn. Once a prefix block sits warm inside the model provider's cache window (`5m` or `1h` ephemeral tiers), repeated turns read those cached input tokens at roughly **`0.05x` to `0.27x`** the cold uncached input price (`src/config/pricing.mjs`).

That cuts two ways:
1. **Unnecessary tool bloat enters the warm prefix once — and gets paid for repeatedly.** An unguarded `800`-line log read (`~18,000` tokens) or a `40 KB` noisy `npm test` failure dump isn't paid once. It stays in context across `N` subsequent turns, plus triggers cache-creation (`1.25x` / `2.0x`) writes on every prefix append.
2. **Naive `$ / token` calculators lie by ~4x.** Estimating savings as if every avoided token were billed at full uncached `1.0x` input rate inflates receipts when the real baseline was partially cached. That is why Burnoff reconciles both cold write avoidance and conservative **`0.27x` cache-read amortized** values side by side (`scripts/bench-savings.mjs`).

## 2. How One Mid-Session Edit Invalidates Everything Downstream

Prompt caches match strictly by exact prefix byte equality up to cache breakpoints:

- Mutating `.mcp.json` or reordering system/instruction files mid-session alters the very top of the prompt tree.
- Switching between Model A -> Model B -> Model A (`A -> B -> A` ping-pong) evicts or misses warm prefix state across providers (`PreModelSwitch` / `PostModelSwitch`).
- Exceeding long-context pricing cliffs (`200k` or `272k` prompt tokens depending on model family) doubles the marginal per-token rate across the entire turn (`2x`).

## 3. Separating Actionable Waste from Upstream Harness Evictions

Burnoff's `attributeUncachedTokens()` (`src/config/uncached-attribution.mjs`) separates **developer-controlled / loop waste** (`actionableWasteTokens`) from upstream provider or harness cache evictions (`<=60s` unexplained evictions, fixed shard cuts, host `256K` clamps).

That prevents false-positive CI failures in `burnoff ci-gate` when upstream providers recycle a cache tier, while still catching runaway `3x` failure loops, duplicate cold reads, and `>16 KB` eager MCP schemas at PR time.
