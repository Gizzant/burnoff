# Burnoff Roadmap

## Goal (The Wedge)

Stop wasted agent turns: break retry and edit-thrash loops (`DET-04`/`09`/`10`/`20`), clamp oversized file reads (`DET-06`), and catch Turn-0 context bloat (`audit --startup`). Defer dedicated safety firewalls to `dcg` / `cc-safety-net`, usage reporting to `ccusage`, and shell compression to `rtk`.

If a plan isn't in `ROADMAP.md`, it isn't a plan.

## Measurable Targets

| Goal | Target |
| :--- | :--- |
| Hook speed | In-process `p95 < 25 ms` (`max < 100 ms`) on inputs up to 32 KB; warm-daemon RPC `p95 < 50 ms`, checked in CI on all 3 OSes |
| False blocks | 0 hard denies on a corpus of 200+ ordinary developer commands |
| Missed bad commands | 0 misses on known destructive and secret-reading corpus when `guards.safety: "on"` |
| Spend numbers | Incremental parse matches full parse, enforced by a `fast-check` property test |
| CI gates | Fail closed: malformed input, `NaN`, or policy typos mean `FAIL`, never `PASS` |
| Proof | Net billed-token savings measured across 20+ real sessions, with published method |
| Adoption | 5 outside users and first 10 GitHub issues filed by outside users |

## Scope Freeze & Rule Budget

- **Feature freeze** completed for Milestone 1 (`v2.4.0`): keep new additions aligned with the wedge and avoid unnecessary surface bloat.
- **Rule budget:** Hard cap of `<= 25` registered rules in `RULE_LIST` (currently 20, enforced in CI). A new registered rule must pass the parking-lot gate; once the cap is reached, it must replace or delete an existing one. Startup-audit lints that only advise don't count toward the cap but must still pass the gate.
- **Parking-lot gate:** *"Does this make the wedge better for a real user this month?"* If not, log it in `IDEAS.md` with a date.

## Milestone 1: "Stable 2.4" (Complete — v2.4.0)

All exit criteria below passed across 3-OS CI and cleared `docs/REVIEW_RUBRIC.md` (`0` P0, `0` P1):

1. Keep `guards.safety: "off"` default (README aligned to opt-in), fix `rm -rf /etc` miss and `find . -name __pycache__ -exec rm -rf {} +` false deny, and pass 200+ benign and known-bad command corpora.
2. Remove quadratic slowdowns in `shell-walker.mjs`, `post-tool-engine.mjs`, and `Write` checks; enforce in-process (`p95 < 25 ms`, `max < 100 ms`) and warm-daemon (`p95 < 50 ms`) latency gates in CI.
3. Fix incremental JSONL parser (streamed dedupe + `/rewind` branches + `fast-check` property test) and stream `> 8 MB` files honestly by default (with explicit opt-in `tailBytes` + `truncated` metadata).
4. Fail-closed CI gates: `set -euo pipefail` in `burnoff-startup-lint.yml`, reject all `NaN`/non-finite summary metrics, and emit `INVALID_POLICY` for typos (`mode: Enforced`, etc.).
5. Run `npm ci` in CI `test` job so `fast-check` tests execute on clean runners; make the 600-line PR cap a hard failure (added+modified lines, excluding pure deletions and generated files).
6. Keep `npm run lint` at 0 errors (`lint:ratchet <= 219`), add README `Known limitations` + `npm run check:claims` CI verifier, and pass a fresh outside review against `docs/REVIEW_RUBRIC.md`.

## Milestone 2: "Real-Session Proof & Adoption" (Active)

- Publish reproducible net-positive billed-token savings across `>= 20` real sessions (beyond the single-dev `n = 30` baseline).
- Reach 5 outside users and 10 GitHub issues filed by outside users.
- Launch assets approved `2026-12-03`: add `burnoff mode [off|coach|auto|status]` and the self-contained HTML context-carry `burnoff report`.

## Not Doing

- Rust or native hook shim
- Codex CLI, Cursor, or Gemini CLI harness support
- HTTP/MCP proxy package (removed)
- `packages/burnoff-ide` extension features (frozen, except the session report panel)
- `packages/burnoff-usage-fetch` expansion (frozen)
- New `BO-*` advisory rules

## Task Tracking

Milestone 1 (`Stable 2.4`) is complete (`v2.4.0` released; GitHub Milestone #1 closed). Milestone 2 (`Real-Session Proof & Adoption`) items are tracked in GitHub Issues (`Gizzant/burnoff`).
