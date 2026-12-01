# Burnoff

> Stop runaway AI coding loops, secret leaks, and bloated agent configs—locally, with zero dependencies and zero telemetry.

Deterministic circuit breakers, prompt-cache forensics & CI spend gates for Claude Code & Google Antigravity. `0` runtime npm deps, 100% MIT.

[![CI](https://github.com/Gizzant/burnoff/actions/workflows/ci.yml/badge.svg)](https://github.com/Gizzant/burnoff/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/burnoff.svg)](https://www.npmjs.com/package/burnoff)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![Socket Security](https://socket.dev/api/badge/npm/package/burnoff)](https://socket.dev/npm/package/burnoff)

Built-in `/cost` and `/compact` tell you what you spent after the fact; **Burnoff** actively prevents runaway 3x retry loops, destructive shell commands (`rm -rf .git`, `Remove-Item C:\project\src`), `.env` reads (including Windows backslash paths), and silent prompt-cache cliffs before they burn your quota or break your repo. It also audits `CLAUDE.md`, `GEMINI.md`, and `.mcp.json` startup bloat and enforces PR token budgets in GitHub Actions—100% locally under a permanent MIT license with zero npm dependencies and zero outbound network calls. Run `npx burnoff` to inspect your last 7 days of local Claude Code and Antigravity sessions in 3 seconds without installing or modifying a single file.

![Burnoff DET-06 Read-clamp demo](docs/assets/read-clamp-demo.gif)

*Reproducible evidence in [`HOOKS-FIRE.md`](HOOKS-FIRE.md) and [`bench/evidence/`](bench/evidence/README.md) (`npm test` passing; `pytest` inline filter `2,343 B -> 154 B`; warm daemon RPC `8.87 ms` median on Windows 11).*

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
burnoff pause 15m                            # Soft-pause ask gates & read clamps (Ring-0 blocks stay active!)
burnoff pause off                            # Resume normal guardrails immediately
burnoff allow edit-lock                      # Single-use scoped override via human slug (or DET-20)
burnoff allow git-output-guard --ttl 15m     # Timed override via human slug (or DET-07)
burnoff allow -- npm test                    # Run one command directly outside read clamps
burnoff uninstall                            # Cleanly removes hooks, statusLine & git exclude entries
```

### Smoke Test (`PreToolUse` Hard Block)

<details>
<summary>Bash (POSIX) and Windows PowerShell native-path smoke tests</summary>

**Bash:**
```bash
echo '{"session_id":"smoke-1","tool_name":"Bash","tool_input":{"command":"cat .env;echo ok"}}' | burnoff hook pre; echo "exit=$?"
```

**Windows PowerShell (unquoted backslash path):**
```powershell
'{"session_id":"smoke-1","tool_name":"Bash","tool_input":{"command":"cat C:\project\.env"}}' | burnoff hook pre; "exit=$LASTEXITCODE"
```

Expected:
```text
[Burnoff DET-02 Secret & Credential Boundary] Access to sensitive credential path "C:/project/.env" is blocked. (.env.example / .env.sample are permitted.)
exit=2
```

</details>

## Measured Latency & Reproducible Proof

Hooks run locally with a **warm workspace IPC daemon enabled by default** (`BURNOFF_AUTO_DAEMON=0` or `BURNOFF_NO_AUTO_DAEMON=1` to opt out), plus deterministic inline CLI filters (`git`, `pytest`, `jest`/`vitest`/`node --test`, `cargo`, `npm`) ahead of SQLite FTS5 archiving (`burnoff search`).

| Check / Path | Mode | Observed Windows 11 (`Node v25.6.0`) | Evidence / Reproduction |
| :--- | :--- | :---: | :--- |
| Warm IPC daemon `PreToolUse` RPC | In-process RPC only (excludes Node spawn) | **`8.87 ms` median** | `node scripts/verify-hooks-fire.mjs` ([`HOOKS-FIRE.md`](HOOKS-FIRE.md)) |
| End-to-end `node hooks/pre-tool-use.mjs` (warm daemon) | Full spawned Node hook (`~49.5 ms` raw Node startup floor + warm daemon RPC) | **`80.7–82.6 ms` median** | 7-run `Bash`/`Read` warm-daemon check ([`docs/BENCHMARKS.md`](docs/BENCHMARKS.md)) |
| Cold `PreToolUse` CLI subprocess | Fallback when daemon cold | **`120–133 ms`** | `node scripts/verify-hooks-fire.mjs` ([`HOOKS-FIRE.md`](HOOKS-FIRE.md)) |
| `PostToolUse` inline `pytest` filter | `<4 KB` inline compression | **`2,343 B -> 154 B`** | Preserves `FAILED` / tracebacks verbatim ([`cli-output-filters.mjs`](src/guards/cli-output-filters.mjs)) |
| Synthetic fixture replay (`bench-savings.mjs`) | Synthetic offline test fixtures (not live usage) | **Deterministic fixture check** | `node scripts/bench-savings.mjs` ([`bench/evidence/`](bench/evidence/README.md)) |

> **Honest Measurement & Threat-Model Caveat:** Inline token estimates use `bytes / 4` (±20–40% margin on dense code/JSON); `burnoff audit` and `burnoff pr-cost` read exact provider usage tokens whenever present and mark unrecognized models as `$0 (unpriced)` without fabricating rates. `DET-01`/`DET-02` are deterministic cooperative guardrails against accidental agent mistakes—static command inspection is not an OS sandbox against intentional evasion (`eval`, shell variable indirection, or symlinks).

## How Burnoff Compares

| Capability | **Burnoff (`v2.3.0`)** | Native Defaults (`/cost`, `/compact`, `/usage`) | CLI Output Compressors (`RTK`, `Context Mode`) | Usage Viewers (`ccusage`) | Cloud / Local Proxies (`Headroom`) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Deterministic Loop / Thrash / Rewrite Breakers** | **Yes (`DET-04/09/10/20`)** | No | No | No | No |
| **Ring-0 Secret & Destructive Shell Blocks** | **Yes (Win & POSIX)** | Partial permissions | Gateway/manual only | No | No |
| **Prompt-Cache Invalidation Forensics** | **Yes (6-bucket audit)** | No | No | Counts tokens | `CacheAligner` |
| **Turn-0 `CLAUDE.md` / `.mcp.json` Lint & PR CI Gate** | **Yes (`ci-gate`, `pr-cost`)** | No | No | No | No |
| **Inline CLI Filters + FTS5 Search** | **Yes (`PostToolUse` + `burnoff search`)** | Auto-compact ~95% | Yes (`<25 ms` / FTS5) | No | Yes (`0.21 ms` proxy) |
| **License & Telemetry** | **100% MIT, `0` network** | Proprietary | `BUSL-1.1` / `ELv2` | MIT (opt-out ping) | `Apache-2.0` (Python) |

## Permanent MIT Core & Complete Local File Audit

- **Permanent MIT Core & Zero-Telemetry Pledge:** Burnoff's core CLI, deterministic hooks (`DET-01`..`20`), inline CLI filters, OpenVSX companion (`packages/burnoff-ide/`), Turn-0 linter, and CI budget gate will remain **100% MIT-licensed forever** with **zero outbound runtime network requests** and **zero runtime npm dependencies**. Standalone local proxy lives in [`packages/burnoff-proxy/`](packages/burnoff-proxy/README.md).
- **Architecture, Security, Rules & Trust Docs:** See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`docs/RULES.md`](docs/RULES.md) (generated rule registry), [`SECURITY.md`](SECURITY.md), [`SPONSORS.md`](SPONSORS.md), and [`CONTRIBUTING.md`](CONTRIBUTING.md).

Every single file path read or written by Burnoff in production (`src/config/local-paths-manifest.mjs`):

| Data / Path | Scope & Access | Retention / Privacy Safeguards |
| :--- | :--- | :--- |
| `.claude/settings.local.json` | Workspace (read-write) | Claude Code hook & `statusLine` wiring; git-excluded via `.git/info/exclude` |
| `~/.claude/settings.json` | User home (read-write, `--global`) | Only touched when `--client claude --global` is passed |
| `.agents/hooks.json` | Workspace (read-write) | Antigravity hook wiring; git-excluded via `.git/info/exclude` |
| `~/.gemini/config/hooks.json` | User home (read-write, `--global`) | Only touched when `--client antigravity --global` is passed |
| `.burnoff.yaml` | Workspace (read-only) | Optional team-committed policy overrides |
| `~/.burnoff/ledger/burnoff_ledger.jsonl` | User home (read-write) | Local savings ledger + `.dedupe.json` (`0600`); monthly rotation via `burnoff doctor --gc` |
| `~/.burnoff/cache/tool_logs_fts5.db` | User home (read-write) | Local FTS5 index (`0600`); 30-day TTL & `burnoff doctor --gc` prune |
| `~/.burnoff/cache/burnoff_last_gc.json` | User home (read-write) | Garbage-collection timestamp marker (`0600`) |
| `~/.burnoff/cache/*.idx.json` | User home (read-write) | Incremental transcript parse caches (`0600`); TTL-pruned & LRU-capped (100 max) by `burnoff doctor --gc` |
| `~/.burnoff/state/<hash>/baton_<sid>.json` | User home (read-write) | Compaction restoration baton (`0600`, max `3,584 B`, `24h` expiry, consumed atomically once) |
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
| **DET-01 / 02 / 03** (Shell, Windows `\`, secret & file guards) | Yes | Yes (`decision: deny \| ask`) |
| **DET-04 / 09 / 10 / 20** (Loop, thrash, rewrite & scope-lock breakers) | Yes (`PermissionDenied`/`Stop` wired) | Yes (`PostToolUse.error` + TTL) |
| **DET-06** (Bounded file-read clamp & overlap trim) | Yes (`updatedInput`) | Yes (`overwrite` + clear `reason`) |
| **Inline CLI Filters + FTS5 Search** | Yes (`PostToolUse` + `burnoff search`) | `PostToolUse` `{}` only |
| **IDE / Quota HUD** | Terminal `statusLine` | [`burnoff.burnoff-ide`](https://open-vsx.org/extension/burnoff/burnoff-ide) ([`packages/burnoff-ide/`](packages/burnoff-ide/README.md)) |
| **Turn-0 Lint & FinOps (`audit`, `pr-cost`, `ci-gate`)** | Yes | Yes (workspace-scoped + `schema_changed_fallback`) |

</details>

<details>
<summary>CLI Command Reference</summary>

| Command | Description |
| :--- | :--- |
| `burnoff` / `burnoff preview [--days 7]` | Run the 3-second zero-mutation read-only transcript preview receipt. |
| `burnoff init [--client auto\|claude\|antigravity\|both] [--no-statusline] [--global]` | Install hooks (space-safe 8.3 short paths on Windows), auto-wire `statusLine`, and keep `git status` clean. |
| `burnoff pause [15m\|1h\|status\|off]` | Temporarily silence ask gates & read clamps while Ring-0 denies stay active. |
| `burnoff allow <DET-ID\|slug> [--scope <substr>] [--ttl 15m] \| -- <cmd...>` | Scoped `ask` override (`--ttl` for timed) or direct command execution outside clamps (aliases: `allow-once`, `snooze`, `bypass`). |
| `burnoff doctor [--gc] [--json]` | Run Node, SQLite FTS5, hook, warm daemon, `*.idx.json` cap, and ledger diagnostics. |
| `burnoff audit [--startup [--ci] [--strict] [--github-annotations]]` | Audit local sessions (`BO-READ-01`, `BO-CMP-02`) or lint Turn-0 configs & subagents (`BO-CFG-24..26`). |
| `burnoff probe-usage [--samples 3] [--interval-sec 90] [--json]` | Opt-in local Antigravity `/usage` 5h quota sampler for A/B experiments (`0` direct network calls). |
| `burnoff pr-cost [--base main] [--write-summary [file]]` / `burnoff ci-gate` | Attribute branch spend, export zero-secret `.burnoff-ci/pr-summary.json`, & enforce `.burnoff.yaml` CI thresholds. |
| `burnoff team-digest [--days 7]` / `burnoff search <turnId> [kw]` | 5-line EM spend summary & FTS5 log search (requires Node >= 22.13). |
| `burnoff daemon <start\|stop\|status>` | Inspect or manage the auto-spawned workspace IPC daemon. |

</details>

<details>
<summary>Team Policy (`.burnoff.yaml`), GitHub Actions CI Gates & Environment Variables</summary>

- **Recommended Default Zero-Friction CI Gate:** Add [`.github/workflows/burnoff-startup-lint.yml`](.github/workflows/burnoff-startup-lint.yml) (`burnoff audit --startup --ci`) to lint committed `CLAUDE.md`, `GEMINI.md`, `.mcp.json`, and `.burnoff.yaml`/`.burnoff.json` files on PRs with zero laptop transcript exports required.
- **Advisory PR Cost Summary:** [`.github/workflows/burnoff-pr-gate.yml`](.github/workflows/burnoff-pr-gate.yml) + opt-in `.burnoff-ci/pr-summary.json` (`burnoff pr-cost --write-summary`) run in **advisory (`warn`) mode by default**. Pass `--strict` or set `ciBudgetGate.mode: enforce` (with `failOnMissingTranscripts: true` if desired) in `.burnoff.yaml` / `.burnoff.json` to block merges on budget or transcript checks:

```yaml
guards:
  mode: guard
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
ciBudgetGate:
  mode: advisory
  maxPrCostUsd: 15
  maxPrTokens: 1500000
  minCacheHitPct: 50
  maxWasteRatioPct: 35
  wasteRatioBasis: actionable
  maxRing0Violations: 0
```

**Environment Variables:**
- `BURNOFF_HOME` — Override `~/.burnoff/` state directory.
- `BURNOFF_IPC_PATH` — Override daemon pipe / socket path (disables auto-daemon spawn).
- `BURNOFF_AUTO_DAEMON` — Enabled by default; set `0` (or `BURNOFF_NO_AUTO_DAEMON=1`) to opt out.
- `BURNOFF_PRETOOL_FAIL_MODE` — Set `closed` to fail-closed on internal hook faults (`exitCode: 2` Ring-0 blocks always fail-closed).
- `BURNOFF_POST_OUTPUT_MODE` — Override `PostToolUse` output mode (`auto`, `updatedToolOutput`, `additionalContext`).

</details>

## Sponsors, Teams & Advisory

- **Support Burnoff:** If Burnoff saved your quota or prevented a runaway loop, consider backing development via [GitHub Sponsors](.github/FUNDING.yml) (see [`SPONSORS.md`](SPONSORS.md)).
- **Teams & Architecture Reviews:** Engineering leads looking for multi-repo CI policy governance or AI coding cost/architecture audits can reach out via [`docs/DESIGN_PARTNER_INTAKE.md`](docs/DESIGN_PARTNER_INTAKE.md).

## Requirements, Plugin & License

- **Node.js `>=20.19.0`** for hooks, guards, and startup/cost audits; **`Node.js >=22.13.0`** required for built-in `node:sqlite` FTS5 archiving (`burnoff search`) and Antigravity conversation DB metrics.
- **Plugin & Status Line Docs:** [`docs/CLAUDE_CODE_PLUGIN.md`](docs/CLAUDE_CODE_PLUGIN.md) · [`CONTRIBUTING.md`](CONTRIBUTING.md)
- **License:** MIT — see [LICENSE](LICENSE).
