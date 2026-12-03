# Burnoff Reproducible Benchmark Evidence (`bench/evidence/`)

Every security, compression, and latency figure cited in [`README.md`](../../README.md) is backed by runnable offline scripts in this repository—never unverified claims:

1. **Multi-OS Live Subprocess Hook Verification ([`HOOKS-FIRE.md`](../../HOOKS-FIRE.md)):**
   ```bash
   node scripts/verify-hooks-fire.mjs
   ```
   Spawns real `hooks/pre-tool-use.mjs`, `hooks/post-tool-use.mjs`, and `hooks/session-lifecycle.mjs` processes against Claude Code & Google Antigravity fixtures (Windows backslash `.env` block, `rm -rf .git` block, `pytest` inline compression `2,343 B → 154 B`, `Stop` `DET-20` lock cleanup, space-safe Antigravity init, and warm IPC daemon `PreToolUse` RPC median **`8.87 ms`** on Win11 `Node v25.6.0`).

2. **Offline Workload Savings Benchmark ([`scripts/bench-savings.mjs`](../../scripts/bench-savings.mjs)):**
   ```bash
   node scripts/bench-savings.mjs --json
   ```
   Replays [`session-savings-sample.json`](session-savings-sample.json) across `DET-06` log clamping, `DET-04` 3x failure loop halting + FTS5 offload, and Turn-0 `CLAUDE.md`/`.mcp.json` startup bloat detection (`65,825` estimated tokens saved).

3. **Real-Session Replay v2 Corpus Metrics ([`real-sessions-v2/REPORT.md`](real-sessions-v2/REPORT.md)):**
   ```bash
   burnoff replay <path-to-transcript.jsonl> --preset core --json
   burnoff replay --corpus-export ~/burnoff-metrics-out --limit 30 --preset core
   ```
   Metrics-only (`n = 30`, single-developer dataset, `uniqueUsers: 1`) Replay v2 results across real Claude Code (`15` sessions) and Google Antigravity (`15` sessions) transcripts in [`real-sessions-v2/metrics.json`](real-sessions-v2/metrics.json), reporting actual billed tokens/USD, round-trips, task outcomes, and net token ROI (subtracting `additionalContext` injection and counterfactual extra-round-trip penalties). Raw transcripts are never committed.

> **Honest Accounting Note:** Local hook token estimates use `bytes / 4` (±20–40% margin on minified JSON or dense code) and never claim that cutting tool stdout equals an identical cut to total provider bills. Session USD & PR cost reports (`burnoff audit`, `burnoff pr-cost`) read actual provider usage tokens when present and mark unknown models as `$0 (unpriced)`.
