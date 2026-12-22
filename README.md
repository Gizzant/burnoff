# Burnoff

> Burnoff stops coding agents from wasting tokens: it breaks retry and edit-thrash loops, clamps oversized file reads, and shows what invalidated your prompt cache.

Local-first circuit breakers, bounded file-read clamps, prompt-cache forensics, and Turn-0 config linting for Claude Code & Google Antigravity (`0` runtime npm deps, `0` telemetry, 100% MIT).

[![CI](https://github.com/Gizzant/burnoff/actions/workflows/ci.yml/badge.svg)](https://github.com/Gizzant/burnoff/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/burnoff.svg)](https://www.npmjs.com/package/burnoff)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![Socket Security](https://socket.dev/api/badge/npm/package/burnoff)](https://socket.dev/npm/package/burnoff)

Native `/cost` and `/compact` report spend only after a session burns your tokens. **Burnoff** acts inside local `PreToolUse` / `PostToolUse` hooks to break 3x identical retry loops (`DET-04`), edit-thrash cycles (`DET-09`), full-file rewrite thrash (`DET-10`), and subagent scope collisions (`DET-20`); clamp unbounded `Read` / `view_file` calls (`DET-06`); compress noisy CLI tool output into local SQLite FTS5; and pinpoint what broke your prompt cache across 6 forensic buckets (`burnoff audit`, `burnoff replay`, `burnoff evidence`). It also lints committed `CLAUDE.md`, `GEMINI.md`, and `.mcp.json` startup configs (`burnoff audit --startup --ci`), generates transparent PR spend reports, and includes an opt-in accident backstop (`guards.safety: "off"` by default; enable with `burnoff init --safety` or `guards.safety: "on"`, or pair with dedicated guards like `dcg` or `cc-safety-net`). Core hooks, loop/read/cache detectors, and the `BO-CFG-28` OS-sandbox posture check are tested on native Windows in CI—run `npx burnoff` to inspect your last 7 days of sessions in 3 seconds with zero mutations.

![Burnoff DET-06 Read-clamp demo](docs/assets/read-clamp-demo.gif)

*Reproducible evidence in [`HOOKS-FIRE.md`](HOOKS-FIRE.md) and [`bench/evidence/`](bench/evidence/README.md) (`npm test` passing; `pytest` inline filter `2,343 B -> 154 B` via `node --test test/det07-09-output-and-edit-guards.test.mjs`; warm daemon RPC `8.87 ms` median on Windows 11 via `node scripts/verify-hooks-fire.mjs`; CI latency budget via `node --test test/hook-latency-budget.test.mjs`).*

## Zero-Commitment Quickstart (`< 30 Seconds`)

Preview your last 7 days of workspace-scoped Claude Code & Antigravity transcripts without installing anything or writing a single file:

```bash
npx burnoff
```

Install globally so hook shims point to a persistent install, then auto-wire hooks + status line (auto-detects Claude Code & Antigravity):

```bash
npm i -g burnoff && burnoff init            # Auto-wires Claude Code & Antigravity when present
burnoff init --no-statusline                 # Hooks only (keep your existing footer)
burnoff init --client antigravity            # Google Antigravity CLI explicitly (.agents/hooks.json)
burnoff doctor                               # Verify Node, SQLite FTS5, hook targets & ledger
```

Escape hatches using either human-readable slugs or `DET-*` IDs (legacy aliases `allow-once`, `snooze`, and `bypass` remain supported):

```bash
burnoff mode coach                           # Switch mode: off (telemetry), coach (advisories), auto (enforce)
burnoff pause 15m                            # Soft-pause ask gates & read clamps (when guards.safety is enabled, denies stay active)
burnoff pause off                            # Resume normal guardrails immediately
burnoff allow edit-lock                      # Single-use scoped override via human slug (or DET-20)
burnoff allow git-output-guard --ttl 15m     # Timed override via human slug (or DET-07)
burnoff allow -- npm test                    # Run one command directly outside read clamps
burnoff uninstall                            # Cleanly removes hooks, statusLine & git exclude entries
```

## Coach Mode (Default for New Workspaces)

New workspaces start in **Coach** mode so developers new to coding agents can build good habits without interruptions:

1. **User-only plain tips, zero context cost:** Burnoff shows at most one short tip every 5 minutes (once per topic per session) without adding text to the agent's prompt or pausing its work. Review any session's tips anytime with `burnoff tips`.
2. **Optional approximate token budget share:** Set a daily limit with `burnoff init --daily-tokens 2000000` to see `today about X% of 2.0M` in your status line and get gentle 50%, 80%, and 100% notices.
3. **Just-in-time habits at natural pauses:** At the end of a turn, Burnoff spots long sessions and repeated full-file reads early—see [`docs/where-do-my-tokens-go.md`](docs/where-do-my-tokens-go.md) for how context grows and what each tip means.

Switch to active loop and read protection anytime with `burnoff mode auto`, or switch back with `burnoff mode coach`.

### Smoke Test (3x Retry Loop Breaker — `DET-04`)

<details>
<summary>Bash (POSIX) and Windows PowerShell loop-breaker smoke tests</summary>

**Bash:**
```bash
for i in 1 2 3; do
  echo '{"session_id":"smoke-loop","hook_event_name":"PostToolUseFailure","tool_name":"Bash","tool_input":{"command":"pytest tests/test_checkout.py"},"error":"AssertionError: expected 200"}' | burnoff hook post >/dev/null
done
echo '{"session_id":"smoke-loop","tool_name":"Bash","tool_input":{"command":"pytest tests/test_checkout.py"}}' | burnoff hook pre; echo "exit=$?"
echo '{"session_id":"smoke-loop","tool_name":"Bash","tool_input":{"command":"pytest tests/test_checkout.py"}}' | BURNOFF_MODE=auto burnoff hook pre; echo "exit=$?"
```

**Windows PowerShell:**
```powershell
1..3 | ForEach-Object {
  '{"session_id":"smoke-loop","hook_event_name":"PostToolUseFailure","tool_name":"Bash","tool_input":{"command":"pytest tests/test_checkout.py"},"error":"AssertionError: expected 200"}' | burnoff hook post | Out-Null
}
'{"session_id":"smoke-loop","tool_name":"Bash","tool_input":{"command":"pytest tests/test_checkout.py"}}' | burnoff hook pre; "exit=$LASTEXITCODE"
$env:BURNOFF_MODE = 'auto'
'{"session_id":"smoke-loop","tool_name":"Bash","tool_input":{"command":"pytest tests/test_checkout.py"}}' | burnoff hook pre; "exit=$LASTEXITCODE"
Remove-Item Env:BURNOFF_MODE
```

Expected from the first `burnoff hook pre` (Coach mode, the default; the tip shows once per session, so repeating the line prints nothing):
```json
{"systemMessage":"Burnoff tip: The same command has failed 3 times in a row. Tell the agent to stop and try another way."}
```

Expected from the `BURNOFF_MODE=auto` line (the same decision you get after `burnoff mode auto`):
```json
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"[Burnoff DET-04 Consecutive Failure Breaker] 3 consecutive identical tool failures detected on Bash. Confirm retry, re-verify assumptions, or /rewind to the last clean checkpoint (warm prefix) before continuing."}}
```

</details>

## Measured Latency & Reproducible Proof

Hooks run locally with a **warm workspace IPC daemon enabled by default** (`BURNOFF_AUTO_DAEMON=0` or `BURNOFF_NO_AUTO_DAEMON=1` to opt out), plus deterministic inline CLI filters (`git`, `pytest`, `jest`/`vitest`/`node --test`, `cargo`, `npm`) ahead of SQLite FTS5 archiving (`burnoff search`).

| Check / Path | Mode | Observed / Gate Target | Evidence / Reproduction |
| :--- | :--- | :---: | :--- |
| CI guard & warm-daemon budget (all 3 OSes) | In-process 32 KB hostile payloads + warm IPC | **`p95 < 25 ms`, `max < 100 ms` (`< 50 ms` IPC)** | `node --test test/hook-latency-budget.test.mjs` |
| Warm IPC daemon `PreToolUse` RPC | In-process RPC only (excludes Node spawn) | **`8.87 ms` median** (Windows 11, `Node v25.6.0`) | `node scripts/verify-hooks-fire.mjs` ([`HOOKS-FIRE.md`](HOOKS-FIRE.md)) |
| End-to-end `node hooks/pre-tool-use.mjs` (warm daemon) | Full spawned Node hook (`~49.5 ms` raw Node startup floor + warm daemon RPC) | **`80.7–82.6 ms` median** (Windows 11, `Node v25.6.0`) | `node scripts/verify-hooks-fire.mjs` ([`docs/BENCHMARKS.md`](docs/BENCHMARKS.md)) |
| Cold `PreToolUse` CLI subprocess | Fallback when daemon cold | **`120–133 ms`** (Windows 11, `Node v25.6.0`) | `node scripts/verify-hooks-fire.mjs` ([`HOOKS-FIRE.md`](HOOKS-FIRE.md)) |
| `PostToolUse` inline `pytest` filter | `<4 KB` inline compression | **`2,343 B -> 154 B`** | `node --test test/det07-09-output-and-edit-guards.test.mjs` ([`cli-output-filters.mjs`](src/guards/cli-output-filters.mjs)) |
| Synthetic fixture replay (`bench-savings.mjs`) | Synthetic offline test fixtures (not live usage) | **Deterministic fixture check** | `node scripts/bench-savings.mjs` ([`bench/evidence/`](bench/evidence/README.md)) |

> **Honest Measurement & Threat-Model Caveat:** Burnoff leads with **tokens first** everywhere and appends dated dollar estimates (`prices as of YYYY-MM-DD`, preferring OpenTelemetry `gen_ai.cost` when available). Inline estimates use `bytes / 4` (±20–40% margin on dense code/JSON); `burnoff audit` and `burnoff pr-cost` read exact provider usage tokens whenever present and mark unrecognized models as `$0 (unpriced)` without fabricating rates. Burnoff's opt-in accident backstop (`guards.safety: "off"` default, `DET-01`/`DET-02`) guards against accidental mistakes when enabled via `guards.safety: "on"` (pair with dedicated guards like `dcg` or `cc-safety-net` for specialized shell safety), not intentional adversaries—always pair coding agents with your client's OS sandbox (`BO-CFG-28` warns when missing).

## How Burnoff Compares

| Capability | **Burnoff (`v2.5.0`)** | Native Defaults (`/cost`, `/compact`, `/usage`) | Dedicated Guards (`dcg`, `cc-safety-net`) | CLI Output Compressors (`RTK`, `Context Mode`) | Usage Viewers (`ccusage`) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Deterministic Loop / Thrash / Rewrite Breakers** | **Yes (`DET-04/09/10/20`)** | No | No | No | No |
| **Bounded File-Read Clamp & Overlap Trim (`DET-06`)** | **Yes (250-line cap)** | No | No | No | No |
| **Prompt-Cache Invalidation Forensics** | **Yes (6-bucket audit)** | No | No | No | Counts tokens |
| **Turn-0 `CLAUDE.md` / `.mcp.json` Lint & PR Spend Report** | **Yes (`--startup`, `pr-cost`)** | No | No | No | No |
| **Inline CLI Filters + FTS5 Search** | **Yes (`PostToolUse` + `burnoff search`)** | Auto-compact ~95% | No | Yes (`<25 ms` / FTS5) | No |
| **Accident Backstop (`rm -rf` / `.env`)** | **Opt-in backstop (`guards.safety: "off"` default; pair with `dcg`/`cc-safety-net` for dedicated safety)** | Partial permissions | **Yes (dedicated specialist)** | Gateway/manual only | No |
| **OS Process / Filesystem Sandbox** | **Posture check (`BO-CFG-28`)** | Client sandbox / VM | No | No | No |
| **License & Telemetry** | **100% MIT, `0` network** | Proprietary | OSS | `BUSL-1.1` / `ELv2` | MIT (opt-out ping) |

## Permanent MIT Core & Complete Local File Audit

- **Permanent MIT Core & Zero-Telemetry Pledge:** Burnoff's core CLI, deterministic hooks (`DET-01`..`20`), inline CLI filters, Turn-0 linter, and CI budget gate will remain **100% MIT-licensed forever** with **zero outbound runtime network requests** and **zero runtime npm dependencies**. (`packages/burnoff-ide/` is frozen pending core adoption.)
- **Architecture, Security, Rules & Trust Docs:** See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`docs/RULES.md`](docs/RULES.md) (generated rule registry), [`SECURITY.md`](SECURITY.md), [`SPONSORS.md`](SPONSORS.md), and [`CONTRIBUTING.md`](CONTRIBUTING.md).

Every single file path read or written by Burnoff in production (`src/config/local-paths-manifest.mjs`):

| Data / Path | Scope & Access | Retention / Privacy Safeguards |
| :--- | :--- | :--- |
| `.claude/settings.local.json` | Workspace (read-write) | Claude Code hook & `statusLine` wiring; git-excluded via `.git/info/exclude` |
| `~/.claude/settings.json` | User home (read-write, `--global`) | Only touched when `--client claude --global` is passed |
| `.agents/hooks.json` | Workspace (read-write) | Antigravity hook wiring; git-excluded via `.git/info/exclude` |
| `~/.gemini/config/hooks.json` | User home (read-write, `--global`) | Only touched when `--client antigravity --global` is passed |
| `.burnoff.yaml` | Workspace (read-write; `init` writes it only when `--preset`, `--safety`, `--mode`, or a budget flag is passed; read-only in hooks) | Optional team-committed policy overrides (never modified by hooks) |
| `~/.burnoff/ledger/burnoff_ledger.jsonl` | User home (read-write) | Local savings ledger + `.dedupe.json` (`0600`); monthly rotation via `burnoff doctor --gc` |
| `~/.burnoff/cache/tool_logs_fts5.db` | User home (read-write) | Local FTS5 index (`0600`); 30-day TTL & `burnoff doctor --gc` prune |
| `~/.burnoff/cache/burnoff_last_gc.json` | User home (read-write) | Garbage-collection timestamp marker (`0600`) |
| `~/.burnoff/cache/*.idx.json` | User home (read-write) | Incremental transcript parse caches (`0600`); TTL-pruned & LRU-capped (100 max) by `burnoff doctor --gc` |
| `<repo>/.claude/cache/burnoff_breaker_state_<sid>.json` | Workspace (read-write) | Session loop/snooze/pause state (`0600`, git-excluded); reaped via `burnoff doctor --gc` |
| `<repo>/.claude/cache/burnoff_snoozes.json` | Workspace (read-write) | Workspace snooze & `softPause` state (`0600`, git-excluded) |
| `<repo>/.claude/cache/read_snapshots_<sid>.json` | Workspace (read-write) | Read dedup/interval snapshots (`0600`, git-excluded); expires after `30m` / `15` turns |
| `<repo>/.claude/cache/artifacts/` | Workspace (read-write) | Credential-scrubbed offloaded tool outputs (`200 files / 50 MB cap`, LRU-pruned, git-excluded) |
| `<repo>/.claude/locks/active_scopes.json` | Workspace (read-write) | Concurrent subagent scope locks (`DET-20`, `120s` TTL, released on `PostToolUse` / `PostToolUseFailure` / `SubagentStop` / `PermissionDenied` / `Stop`) |
| `~/.burnoff/state/<hash>/` | User home (read-write) | Antigravity workspace state (`burnoff_breaker_state_*`, `read_snapshots_*`, `active_scopes.json`, `burnoff_snoozes.json`) |
| `~/.burnoff/state/<hash>/fires.jsonl` | User home (read-write) | Local rule-fire log (`0600`, 512 KB rotation to `fires.1.jsonl`, 30-day prune; `guards.fireLog: "off"` to disable) |
| `~/.burnoff/diagnostics.jsonl` | User home (read-write) | Suppressed fail-open error log (`0600`, 256 KB rotation; surfaced by `burnoff doctor`) |
| `~/.burnoff/run/*.sock` | User home / IPC (auto-daemon) | Warm daemon socket (`/tmp/bo-*.sock` `0600` or `\\.\pipe\burnoff-*`), `15m` idle auto-reap |
| `~/.burnoff/run/daemon-*.pid` | User home / IPC | Daemon PID marker & `daemon-spawn-*.lock` throttle; reaped on daemon close |
| `~/.burnoff/bin/hook-shim.mjs` | User home / workspace | Space-free Antigravity shim when package path contains spaces (or `.burnoff/hook-shim.mjs`) |
| `.burnoff-ci/pr-summary.json` | Workspace (explicit `--write-summary`) | Zero-secret scrubbed PR usage summary for ephemeral GitHub Actions runners |
| `BURNOFF_HOOK_TRACE_PATH` | Opt-in debug env var | Optional local JSONL hook timing trace (only written when env var is set) |
| `~/.claude/projects/**/*.jsonl` | User home (read-only) | Claude Code transcripts opened read-only by `preview`, `audit`, and `pr-cost` |
| `~/.gemini/antigravity/` | User home (read-only) | Antigravity transcripts/SQLite DBs opened read-only by `preview`, `audit`, and `pr-cost` |

<details>
<summary>Full Client Capability Matrix (Claude Code & Google Antigravity CLI)</summary>

| Capability | Claude Code | Google Antigravity |
| :--- | :---: | :---: |
| **DET-04 / 09 / 10 / 20** (Loop, thrash, rewrite & scope-lock breakers) | Yes (`PermissionDenied`/`Stop` wired) | Yes (`PostToolUse.error` + TTL) |
| **DET-06** (Bounded file-read clamp & overlap trim) | Yes (`updatedInput`) | Yes (`overwrite` + clear `reason`) |
| **DET-01 / 02 / 03** (Opt-in accident backstop; pair with `dcg`/`cc-safety-net`) | Opt-in (`guards.safety: "off"` default \| `"on"`) | Yes (`decision: deny \| ask` when enabled) |
| **Inline CLI Filters + FTS5 Search** | Yes (`PostToolUse` + `burnoff search`) | `PostToolUse` `{}` only |
| **IDE / Quota HUD** | Terminal `statusLine` | [`burnoff.burnoff-ide`](https://open-vsx.org/extension/burnoff/burnoff-ide) ([`packages/burnoff-ide/`](packages/burnoff-ide/README.md)) |
| **Turn-0 Lint & FinOps (`audit`, `pr-cost`, `ci-gate`)** | Yes | Turn-0 Lint: Yes · Cost Attribution: **Yes (experimental)** (`schema_changed_fallback`) |

</details>

<!-- BEGIN:TESTED_VERSIONS -->
| Client | Tested Version | Parser Schema | Cost Support | Fixture |
| :--- | :---: | :---: | :--- | :--- |
| Claude Code | `2.1.332` | `rev 5` | Full (transcript + OTel spans) | [`claude-sample.jsonl`](test/fixtures/transcripts/claude-sample.jsonl) |
| Google Antigravity | `1.5.18` | `rev 1` | Experimental (JSONL + SQLite DB fallback) | [`antigravity-sample.jsonl`](test/fixtures/transcripts/antigravity-sample.jsonl) |
<!-- END:TESTED_VERSIONS -->

<details>
<summary>CLI Command Reference</summary>

| Command | Description |
| :--- | :--- |
| `burnoff` / `burnoff preview [--days 7]` | Run the 3-second zero-mutation read-only transcript preview receipt. |
| `burnoff init [--client auto\|claude\|antigravity\|both] [--preset core\|all] [--safety] [--mode off\|coach\|auto] [--daily-tokens <n>] [--no-statusline] [--global]` | Install hooks (space-safe 8.3 short paths on Windows), keep `guards.safety: "off"` unless `--safety` is passed, optionally set a daily token budget in `.burnoff.yaml`, and keep `git status` clean. |
| `burnoff mode [off\|coach\|auto\|status] [--clear]` | Switch or inspect the enforcement mode (`off` passive telemetry, `coach` user-only plain tips without touching agent context, `auto` full active guards). New workspaces default to `coach`. |
| `burnoff tips [--session <id>] [--json]` | List this session's Coach tips in plain words, newest first, and clear the status-line unread tip counter. |
| `burnoff pause [15m\|1h\|status\|off]` | Temporarily silence ask gates & read clamps while accident-backstop denies stay active. |
| `burnoff allow <DET-ID\|slug> [--scope <substr>] [--ttl 15m] \| -- <cmd...>` | Scoped `ask` override (`--ttl` for timed) or direct command execution outside clamps (aliases: `allow-once`, `snooze`, `bypass`). |
| `burnoff doctor [--gc] [--format-report] [--json]` | Run Node, SQLite FTS5, hook, warm daemon, `guards.safety` posture, parse-coverage, or `--format-report` drift diagnostics. |
| `burnoff audit [--startup [--ci] [--strict] [--github-annotations]]` | Audit local sessions (`BO-READ-01`, `BO-CMP-02`, override rates) or lint Turn-0 configs & OS sandbox posture (`BO-CFG-24..28`). |
| `burnoff replay <transcript> [--preset core\|all] [--format md\|json]` | Replay committed/local JSONL session transcripts offline to count preventable waste without installing hooks. |
| `burnoff evidence export [--days 7] [--format md\|json]` | Export redacted session evidence (rule fires, override rates, token savings) for sharing or benchmark runs. |
| `burnoff probe-usage [--samples 3] [--interval-sec 90] [--json]` | Opt-in local Antigravity `/usage` 5h quota sampler for A/B experiments (`0` direct network calls). |
| `burnoff pr-cost [--base main] [--source <src>] [--provider-usage <file>] [--write-summary [file]]` / `burnoff ci-gate` | Attribute branch spend, hydrate provider billing exports (`packages/burnoff-usage-fetch/`), export `.burnoff-ci/pr-summary.json`, & run PR spend checks. |
| `burnoff team-digest [--days 7]` / `burnoff search <turnId> [kw]` | 5-line EM spend summary & FTS5 log search (requires Node >= 22.13). |
| `burnoff daemon <start\|stop\|status>` | Inspect or manage the auto-spawned workspace IPC daemon. |

</details>

<details>
<summary>Team Policy (`.burnoff.yaml`), GitHub Actions PR Spend Report & Environment Variables</summary>

- **Recommended Default Zero-Friction CI Check:** Add [`.github/workflows/burnoff-startup-lint.yml`](.github/workflows/burnoff-startup-lint.yml) (`burnoff audit --startup --ci`) to lint committed `CLAUDE.md`, `GEMINI.md`, `.mcp.json`, and `.burnoff.yaml`/`.burnoff.json` files on PRs with zero laptop transcript exports required.
- **Advisory PR Spend Report:** [`.github/workflows/burnoff-pr-gate.yml`](.github/workflows/burnoff-pr-gate.yml) defaults to advisory reporting (`source: self-reported` for `.burnoff-ci/pr-summary.json` via `burnoff pr-cost --write-summary`, informational only). For org-verified spend checks, attach `--provider-usage` from the optional zero-core [`packages/burnoff-usage-fetch/`](packages/burnoff-usage-fetch/README.md) CLI (`source: provider-reported`), or run CI-executed agent sessions via [`.github/workflows/burnoff-ci-agent-session.yml`](.github/workflows/burnoff-ci-agent-session.yml) (`source: ci-generated`). Pass `--strict` or set `ciBudgetGate.mode: enforce` in `.burnoff.yaml`:

```yaml
mode: coach # set it explicitly: a .burnoff.yaml with no "mode" key runs in auto
preset: core # optional; "all" is the default when unset, "core" limits rules to the core set
guards:
  mode: guard
  safety: off # "off" (default) | "on" (legacy "auto" is deprecated and treated as "off")
  det04Threshold: 3
  det09Action: advisory
  promptCoachEnabled: false
  sightseeingClampEnabled: false
  fireLog: on # set to "off" to disable local fires.jsonl logging
readClamp:
  enabled: true
  maxLines: 250
  maxBytes: 16384
  markdownMaxLines: 500
  markdownMaxBytes: 49152
  neverClampCodeOffCliff: true
postTool:
  fts5Enabled: true
  inlineCliFilters: true
  minBytesToCompress: 6144
  webFetchMaxTokens: 4000
pricing:
  overrides: {} # optional modelId: { inputUsdPer1M, outputUsdPer1M, ... }
budget:
  perUserDailyUsd: null
  teamWeeklyUsd: null
ciBudgetGate:
  mode: advisory
  maxPrCostUsd: 15
  maxPrTokens: 1500000
  minCacheHitPct: 50
  maxWasteRatioPct: 35
  wasteRatioBasis: actionable
  maxReconciliationGapPct: 25
  maxRing0Violations: 0
```

**Environment Variables:**
- `BURNOFF_HOME` — Override `~/.burnoff/` state directory.
- `BURNOFF_IPC_PATH` — Override daemon pipe / socket path (disables auto-daemon spawn).
- `BURNOFF_AUTO_DAEMON` — Enabled by default; set `0` (or `BURNOFF_NO_AUTO_DAEMON=1`) to opt out.
- `BURNOFF_PRETOOL_FAIL_MODE` — Set `closed` to reject on internal hook faults (accident-backstop denies reject when enabled).
- `BURNOFF_POST_OUTPUT_MODE` — Override `PostToolUse` output mode (`auto`, `updatedToolOutput`, `additionalContext`).

</details>

## Known limitations

- **Single-developer session replay baseline (`n = 30`):** Net billed-token savings numbers so far come from offline replay of single-developer transcripts and synthetic test fixtures (`bench/evidence/`); broad multi-team proof (`>= 20` external sessions) is tracked in Milestone 2.
- **Opt-in safety backstop (`guards.safety: "off"` default):** Regex/AST shell checks (`DET-01`/`DET-02`) are off until enabled via `burnoff init --safety` or `.burnoff.yaml`, do not replace an OS process/filesystem sandbox, and defer to dedicated safety tools such as `dcg` or `cc-safety-net`.
- **Subprocess startup floor (`~50 ms`):** Even when the warm workspace IPC daemon handles RPC in single-digit milliseconds, each Claude Code / Antigravity hook invocation spawns `node` (`~80.7–82.6 ms` warm end-to-end on Windows 11, `120–133 ms` cold).
- **Approximate inline sizing & unpriced models:** Inline read/output clamps estimate tokens with `bytes / 4` (±20–40% variance on dense code/JSON); `burnoff audit` and `burnoff pr-cost` report unknown model IDs as `$0 (unpriced)` instead of guessing prices.
- **Experimental Antigravity cost attribution & Node version splits:** Antigravity `transcript.jsonl` + SQLite `.db` cost attribution falls back heuristically on schema drift (`antigravityCostExperimental: true`), and SQLite FTS5 (`burnoff search`) / DB metrics require `Node.js >=22.13.0`.
- **Bounded streaming & explicit `--tail-bytes`:** Transcripts `> 8 MB` stream completely in 64 KB chunks by default; passing `--tail-bytes` intentionally skips older turns and emits a `TRANSCRIPT_TRUNCATED` warning notice.
- **Frozen companion packages:** `packages/burnoff-ide/` (Open VSX sidebar/HUD) and `packages/burnoff-usage-fetch/` are frozen during Milestone 1 stabilization.

## Sponsors, Teams & Advisory

- **Support Burnoff:** If Burnoff saved your quota or prevented a runaway loop, consider backing development via [GitHub Sponsors](.github/FUNDING.yml) (see [`SPONSORS.md`](SPONSORS.md)).
- **Teams & Architecture Reviews:** Engineering leads looking for multi-repo CI policy governance or AI coding cost/architecture audits can reach out via [`docs/DESIGN_PARTNER_INTAKE.md`](docs/DESIGN_PARTNER_INTAKE.md).

## Requirements, Plugin & License

- **Node.js `>=20.19.0`** for hooks, guards, and startup/cost audits; **`Node.js >=22.13.0`** required for built-in `node:sqlite` FTS5 archiving (`burnoff search`) and Antigravity conversation DB metrics.
- **Plugin & Status Line Docs:** [`docs/CLAUDE_CODE_PLUGIN.md`](docs/CLAUDE_CODE_PLUGIN.md) · [`CONTRIBUTING.md`](CONTRIBUTING.md)
- **License:** MIT — see [LICENSE](LICENSE).
