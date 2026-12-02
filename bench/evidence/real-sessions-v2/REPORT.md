# Burnoff Replay v2 Real-Session ROI Report (n = 22)

> **Single-Developer Data Notice:** All metrics below come from **1 developer's local sessions** (`uniqueUsers: 1`, `n = 22` sessions across `claude-code` and `antigravity`) using Burnoff `v2.3.0` (`preset: core`, `guards.safety: off`). Raw transcripts are **not** included; each row is traceable locally via its `sourceFileSha256`.

## Aggregate Summary

| Metric | Value |
|---|---:|
| Sessions Replayed | 22 (8 Claude Code, 14 Antigravity) |
| API Round-Trips | 1,430 |
| Tool Calls Replayed (Pre / Post / Fail) | 2,502 / 2,472 / 14 |
| Total Billed Tokens | 249,142,180 |
| Est. Provider Spend | $124.6146 |
| Rule Fires | 275 |
| Gross Avoided Tokens (Clamps + PostTool + Loops) | 11 |
| Friction Tax (Advisory Injection + Extra Round-Trips + Asks) | -73 |
| **Net Estimated Tokens Saved** | **-62** (0% of billed) |
| Positive vs Negative Net Sessions | 2 positive / 1 negative (rest 0) |

## Rules Fired Across Corpus

| Rule | Fires | Block | Ask | Clamp | Advisory | Tokens Affected |
|---|---:|---:|---:|---:|---:|---:|
| BO-PFX-01 | 274 | 0 | 0 | 0 | 274 | 0 |
| BO-MOD-02 | 1 | 0 | 0 | 0 | 1 | 0 |

## Per-Session Metrics

| # | Client | SHA-256 (prefix) | Model | RT | Calls (Pre/Fail) | Outcome | Billed Tok | Est. USD | Fires | Gross | Penalty | Net Saved |
|---:|---|---|---|---:|---:|---|---:|---:|---:|---:|---:|---:|
| 1 | claude-code | `e021ccdc5abd` | claude-sonnet-5-5 | 6 | 6/1 | completed | 413,795 | $0.0897 | 0 | 0 | 0 | 0 |
| 2 | claude-code | `52bed73cf9dd` | claude-sonnet-5-5 | 6 | 4/0 | completed | 412,170 | $0.1022 | 1 | 0 | 73 | -73 |
| 3 | claude-code | `e9ffa24ce944` | claude-opus-5-5 | 4 | 2/0 | completed | 115,642 | $0.0911 | 0 | 0 | 0 | 0 |
| 4 | claude-code | `15094ab6f470` | claude-opus-5-5 | 4 | 2/0 | completed | 121,325 | $0.1625 | 0 | 0 | 0 | 0 |
| 5 | claude-code | `478ea5cefd8a` | claude-opus-5-5 | 4 | 2/0 | completed | 123,905 | $0.1224 | 0 | 9 | 0 | 9 |
| 6 | claude-code | `46d77ec614e4` | claude-opus-5-5 | 6 | 3/0 | completed | 194,010 | $0.1721 | 0 | 0 | 0 | 0 |
| 7 | claude-code | `abfbd6c96f35` | claude-opus-5-5 | 6 | 3/0 | completed | 195,871 | $0.2158 | 0 | 0 | 0 | 0 |
| 8 | claude-code | `9a376b456f28` | claude-opus-5-5 | 5 | 2/1 | completed | 164,073 | $0.2165 | 0 | 2 | 0 | 2 |
| 9 | antigravity | `0720def55186` | gemini-4-hydrogen-high | 358 | 1043/4 | completed | 85,866,713 | $28.5838 | 131 | 0 | 0 | 0 |
| 10 | antigravity | `0613ed03a7c0` | claude-sonnet-5-5 | 831 | 829/7 | completed | 131,778,063 | $78.6442 | 80 | 0 | 0 | 0 |
| 11 | antigravity | `d78e123c5676` | gemini-4-hydrogen-tiered-high | 4 | 3/0 | completed | 77,386 | $0.0544 | 0 | 0 | 0 | 0 |
| 12 | antigravity | `589437e68c89` | gemini-4-hydrogen-tiered-high | 5 | 4/0 | completed | 97,056 | $0.0574 | 0 | 0 | 0 | 0 |
| 13 | antigravity | `4e6616972f22` | gemini-4-hydrogen-tiered-high | 10 | 9/0 | completed | 332,900 | $0.1808 | 0 | 0 | 0 | 0 |
| 14 | antigravity | `bdc190b7d34f` | gemini-4-hydrogen-tiered-high | 60 | 54/0 | completed | 3,516,198 | $1.4274 | 2 | 0 | 0 | 0 |
| 15 | antigravity | `c54d82971cb7` | gemini-4-hydrogen-tiered-high | 9 | 8/0 | completed | 312,913 | $0.1643 | 0 | 0 | 0 | 0 |
| 16 | antigravity | `e5757b735db6` | gemini-4-neon-xhigh | 25 | 108/0 | completed | 6,282,561 | $3.3025 | 9 | 0 | 0 | 0 |
| 17 | antigravity | `ed68968854d4` | gemini-4-hydrogen-tiered-high | 4 | 3/0 | completed | 64,709 | $0.0464 | 0 | 0 | 0 | 0 |
| 18 | antigravity | `92dbd4b8e543` | gemini-4-neon-xhigh | 15 | 88/1 | completed | 3,717,472 | $2.5412 | 15 | 0 | 0 | 0 |
| 19 | antigravity | `d8edde448f86` | gemini-4-neon-xhigh | 19 | 100/0 | completed | 5,228,597 | $2.4575 | 12 | 0 | 0 | 0 |
| 20 | antigravity | `20dd19ebd672` | gemini-4-neon-xhigh | 15 | 86/0 | completed | 3,938,924 | $2.1654 | 10 | 0 | 0 | 0 |
| 21 | antigravity | `12b7d80bb542` | gemini-4-neon-xhigh | 14 | 82/0 | completed | 3,992,967 | $2.3079 | 14 | 0 | 0 | 0 |
| 22 | antigravity | `91dba6cd8385` | gemini-4-neon-xhigh | 20 | 61/0 | completed | 2,194,930 | $1.5090 | 1 | 0 | 0 | 0 |

## Methodology & Honest Caveats

- **Real billed usage:** `totalBilledTokens` and `estimatedBilledUsd` come directly from transcript turn usage fields (`freshInput`, `cacheRead`, `cacheCreation`, `output`) valuated against `src/config/pricing/`. Models without published rate cards report `$0` instead of fabricated guesses.
- **Honest net accounting:** Any injected `additionalContext` and any `ask` interruption / counterfactual `DET-06` extra round-trip on non-error calls is subtracted directly as `penaltyTokens`. Sessions where advisories fired without preventing tool/loop bloat report negative net tokens rather than being floored at zero.
- **Reproduce locally on your own transcripts:**
  ```bash
  burnoff replay <path-to-transcript.jsonl> --preset core --json
  burnoff replay --corpus-export ~/burnoff-metrics-out --limit 30 --preset core
  ```
