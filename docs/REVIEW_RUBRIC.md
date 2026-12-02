# Milestone 1 ("Stable 2.4") Review Rubric

Independent outside review run in a fresh session/subagent on a clean clone with an isolated temp `HOME`. Every dimension is scored `0.0-10.0`.

**Release gate for `v2.4.0`:** All 5 dimensions score **`>= 7.5`** AND **zero P0 defects** remain open.

| Dimension | Score Criteria (0-10) | Mandatory Evidence |
| :--- | :--- | :--- |
| **1. Core Wedge & Opt-In Safety** | Loop breakers (`DET-04/09/10/20`), read clamp (`DET-06`), and `audit --startup` work end-to-end. `guards.safety` defaults to `"off"`; when `"on"`, 0 false denies on 200+ benign corpus and 0 misses on known-bad corpus (`rm -rf /etc`, etc.). | `npm test` + `node --test test/safety-command-corpus.test.mjs` |
| **2. Latency & Complexity Bounds** | No O(N^2) hangs on 32 KB hostile inputs in `shell-walker`, `PostToolUse`, or `Write` checks. | `node --test test/hook-latency-budget.test.mjs`: in-process `p95 < 25 ms` (`max < 100 ms`), warm-daemon RPC `p95 < 50 ms` |
| **3. Parser & Spend Exactness** | Incremental JSONL parse matches full parse across streamed chunks and `/rewind` branches; `> 8 MB` transcripts stream completely by default and mark `truncated: true` when capped. | `node --test test/jsonl-parser-property.test.mjs` (`fast-check`) |
| **4. Fail-Closed CI & Release Hygiene** | `burnoff-startup-lint.yml` uses `set -euo pipefail`; `ci-gate` fails on `NaN` and `INVALID_POLICY`; CI `test` runs `npm ci`; 600-line PR cap fails hard; `npm run lint` = 0 errors (`lint:ratchet <= 219`). | `npm run lint && npm run lint:ratchet && npm run typecheck && npm run release:check` |
| **5. Honesty & Scope Discipline** | `README.md` matches opt-in safety posture, documents `Known limitations`, cites reproducible commands; `RULE_LIST.length <= 25`; zero root clutter; PR diffs `< 600` lines. | `npm run check:claims && node --test test/rule-budget.test.mjs && git status -u` |

## Reviewer Output Format

- Score table (5 dimensions + overall verdict: **PASS** / **FAIL**).
- Confirmed P0/P1 defects with exact reproduction commands.
- Explicit **Not checked** list.
