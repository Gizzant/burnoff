# Burnoff Replay v2 Real-Session ROI Report (n = 30)

> **Single-Developer Data Notice:** All metrics below come from **1 developer's local sessions** (`uniqueUsers: 1`, `n = 30` sessions across `claude-code` and `antigravity`) using Burnoff `v2.4.3` (`preset: core`, `guards.safety: off`). Raw transcripts are **not** included; each row is traceable locally via its `sourceFileSha256`.

## Aggregate Summary

| Metric | Value |
|---|---:|
| Sessions Replayed | 30 (15 Claude Code, 15 Antigravity) |
| API Round-Trips | 1,368 |
| Tool Calls Replayed (Pre / Post / Fail) | 2,573 / 2,559 / 21 |
| Total Billed Tokens | 260,459,807 |
| Est. Provider Spend | $91.6947 |
| Rule Fires | 5 |
| Gross Avoided Tokens (Clamps + PostTool + Loops) | 194,203 |
| Friction Tax (Advisory Injection + Extra Round-Trips + Asks) | -19,934 |
| **Net Estimated Tokens Saved** | **174,269** (0.07% of billed) |
| Positive vs Negative Net Sessions | 6 positive / 0 negative (rest 24) |

## Rules Fired Across Corpus

| Rule | Fires | Block | Ask | Clamp | Advisory | Tokens Affected |
|---|---:|---:|---:|---:|---:|---:|
| DET-06 | 5 | 3 | 0 | 0 | 2 | 188,202 |

## Per-Session Metrics

| # | Client | SHA-256 (prefix) | Model | RT | Calls (Pre/Fail) | Outcome | Billed Tok | Est. USD | Fires | Gross | Penalty | Net Saved |
|---:|---|---|---|---:|---:|---|---:|---:|---:|---:|---:|---:|
| 1 | claude-code | `f19108b6d2f0` | claude-fable-5-2 | 2 | 5/0 | completed | 198,214 | $1.1806 | 0 | 0 | 0 | 0 |
| 2 | claude-code | `6a9719ef7727` | claude-fable-5-2 | 22 | 52/0 | completed | 3,959,513 | $5.2868 | 0 | 0 | 0 | 0 |
| 3 | claude-code | `e021ccdc5abd` | claude-sonnet-5-5 | 6 | 6/1 | completed | 413,795 | $0.1122 | 0 | 0 | 0 | 0 |
| 4 | claude-code | `52bed73cf9dd` | claude-sonnet-5-5 | 6 | 4/0 | completed | 412,170 | $0.1376 | 0 | 0 | 0 | 0 |
| 5 | claude-code | `2db66314adc6` | claude-opus-5-5 | 2 | 1/0 | completed | 57,312 | $0.0881 | 0 | 0 | 0 | 0 |
| 6 | claude-code | `4cb4695d4bd5` | claude-opus-5-5 | 2 | 1/0 | completed | 64,877 | $0.1683 | 0 | 5,983 | 0 | 5,983 |
| 7 | claude-code | `ed2335015f02` | claude-opus-5-5 | 2 | 1/0 | completed | 56,718 | $0.1076 | 0 | 0 | 0 | 0 |
| 8 | claude-code | `70f4dda00604` | claude-opus-5-5 | 2 | 1/0 | completed | 56,705 | $0.0923 | 0 | 0 | 0 | 0 |
| 9 | claude-code | `da9ab1f626dc` | claude-opus-5-5 | 2 | 1/0 | completed | 57,260 | $0.0964 | 0 | 9 | 0 | 9 |
| 10 | claude-code | `e9ffa24ce944` | claude-opus-5-5 | 4 | 2/0 | completed | 115,642 | $0.1226 | 0 | 0 | 0 | 0 |
| 11 | claude-code | `9a6e6e7fce7d` | claude-opus-5-5 | 2 | 1/0 | completed | 56,107 | $0.0862 | 0 | 0 | 0 | 0 |
| 12 | claude-code | `faee51dd858c` | claude-opus-5-5 | 2 | 1/0 | completed | 56,289 | $0.0883 | 0 | 0 | 0 | 0 |
| 13 | claude-code | `53241bf889b9` | claude-opus-5-5 | 2 | 1/1 | ended_with_error | 56,552 | $0.0931 | 0 | 0 | 0 | 0 |
| 14 | claude-code | `15094ab6f470` | claude-opus-5-5 | 4 | 2/0 | completed | 121,325 | $0.2405 | 0 | 0 | 0 | 0 |
| 15 | claude-code | `478ea5cefd8a` | claude-opus-5-5 | 4 | 2/0 | completed | 123,905 | $0.1783 | 0 | 9 | 0 | 9 |
| 16 | antigravity | `04947c6b77ec` | gemini-4-hydrogen-high | 85 | 181/10 | completed | 12,614,765 | $4.3896 | 2 | 152,222 | 13,053 | 139,169 |
| 17 | antigravity | `1d1ab76b9181` | gemini-4-neon-high | 184 | 437/4 | completed | 49,933,945 | $13.8505 | 0 | 0 | 0 | 0 |
| 18 | antigravity | `e060fad0facb` | gemini-4-neon-high | 33 | 65/0 | completed | 6,608,113 | $2.5532 | 0 | 0 | 0 | 0 |
| 19 | antigravity | `5ed685f400cb` | gemini-4-neon-high | 24 | 61/0 | completed | 4,020,649 | $1.9010 | 0 | 0 | 0 | 0 |
| 20 | antigravity | `62a60aafd603` | gemini-4-neon-high | 15 | 64/0 | completed | 2,250,112 | $1.3613 | 0 | 0 | 0 | 0 |
| 21 | antigravity | `dc1ea287d590` | gemini-4-hydrogen-high | 673 | 1066/3 | completed | 139,274,457 | $48.5812 | 0 | 0 | 0 | 0 |
| 22 | antigravity | `18ecb96c7f2a` | gemini-4-hydrogen-tiered-high | 59 | 97/2 | completed | 7,452,719 | $1.7523 | 2 | 30,710 | 6,881 | 23,829 |
| 23 | antigravity | `ba69d27e2e4b` | gemini-4-hydrogen-tiered-high | 29 | 41/0 | completed | 3,215,471 | $0.9236 | 0 | 0 | 0 | 0 |
| 24 | antigravity | `88f67ec418e7` | gemini-4-hydrogen-tiered-high | 34 | 63/0 | completed | 3,700,257 | $0.9229 | 0 | 0 | 0 | 0 |
| 25 | antigravity | `5025fbbfa3b0` | gemini-4-hydrogen-tiered-high | 21 | 26/0 | completed | 1,734,271 | $0.4585 | 0 | 0 | 0 | 0 |
| 26 | antigravity | `00d7de1a04b6` | gemini-4-hydrogen-tiered-high | 26 | 53/0 | completed | 2,610,935 | $0.7503 | 0 | 0 | 0 | 0 |
| 27 | antigravity | `58ce645f69de` | gemini-4-hydrogen-tiered-high | 27 | 52/0 | completed | 2,618,840 | $0.7262 | 1 | 5,270 | 0 | 5,270 |
| 28 | antigravity | `e75389be9a2c` | gemini-4-neon-high | 27 | 124/0 | completed | 7,726,083 | $3.5349 | 0 | 0 | 0 | 0 |
| 29 | antigravity | `b9e55ef553b0` | gemini-4-hydrogen-high | 36 | 80/0 | completed | 6,140,824 | $0.9888 | 0 | 0 | 0 | 0 |
| 30 | antigravity | `1f84a1ffbe18` | gemini-4-hydrogen-high | 31 | 82/0 | completed | 4,751,982 | $0.9214 | 0 | 0 | 0 | 0 |

## Methodology & Honest Caveats

- **Real billed usage:** `totalBilledTokens` and `estimatedBilledUsd` come directly from transcript turn usage fields (`freshInput`, `cacheRead`, `cacheCreation`, `output`) valuated against `src/config/pricing/`. Models without published rate cards report `$0` instead of fabricated guesses.
- **Honest net accounting:** Any injected `additionalContext` and any `ask` interruption / counterfactual `DET-06` extra round-trip on non-error calls is subtracted directly as `penaltyTokens`. Sessions where advisories fired without preventing tool/loop bloat report negative net tokens rather than being floored at zero.
- **Reproduce locally on your own transcripts:**
  ```bash
  burnoff replay <path-to-transcript.jsonl> --preset core --json
  burnoff replay --corpus-export ~/burnoff-metrics-out --limit 30 --preset core
  ```
