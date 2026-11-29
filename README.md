# Burnoff

**Burnoff** — The local safety and token firewall for Claude Code and Google Antigravity. Zero dependencies, 100% MIT.

Deterministic circuit breakers, bounded file-read guards, and CI spend gates that stop runaway test loops, oversized log reads, secret leaks, and Turn-0 context bloat before they hit your API bill.

[![CI](https://github.com/Gizzant/burnoff/actions/workflows/ci.yml/badge.svg)](https://github.com/Gizzant/burnoff/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/burnoff.svg)](https://www.npmjs.com/package/burnoff)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![Socket Security](https://socket.dev/api/badge/npm/package/burnoff)](https://socket.dev/npm/package/burnoff)

Burnoff intercepts tool calls locally via `PreToolUse` and `PostToolUse` hooks (`~60–150 ms` end-to-end per hook depending on OS; see [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md)), keeping oversized reads bounded (`updatedInput`), breaking 3x failing command loops, and blocking destructive shell commands and `.env` credential reads before execution. It also audits Turn-0 config bloat (`CLAUDE.md`, `GEMINI.md`, `.mcp.json`) and reconciles branch spend in GitHub Actions without proxies, MITM, or outbound telemetry.

![Burnoff DET-06 Read-clamp demo](docs/assets/read-clamp-demo.gif)

*One intercepted `Read` on an 800-line log file (`APP_SERVER.log`): clamped from `800` lines / `72,000` B (`~18,000` est. tok) to `182` lines / `16,379` B (`~4,095` est. tok) — `~13,905` tokens (`77.3%`) saved cleanly.*

## Zero-Commitment Quickstart (`< 30 Seconds`)

Preview your last 7 days of local Claude Code & Antigravity transcripts without installing anything or writing a single file:

```bash
npx burnoff
```

Install Burnoff globally so hook shims point to a persistent install (avoids `npx` cache-eviction gaps), then wire deterministic hooks + status line:

```bash
npm i -g burnoff && burnoff init            # Claude Code (.claude/settings.local.json + statusLine)
burnoff init --no-statusline                 # Hooks only (keep your existing footer)
burnoff init --client antigravity            # Google Antigravity CLI (experimental, .agents/hooks.json)
burnoff doctor                               # Verify Node, SQLite FTS5, hook targets & ledger
```

Escape hatches when you need full speed on an intentional task:

```bash
burnoff pause 15m                            # Soft-pause ask gates & read clamps (Ring-0 blocks stay active!)
burnoff pause off                            # Resume normal guardrails immediately
burnoff bypass -- npm test                   # Run one command directly outside read clamps
burnoff bypass --grant huge.log              # Grant a single-use DET-07 override
burnoff allow-once DET-20                    # Release/override a pending subagent scope-lock prompt
burnoff uninstall                            # Cleanly removes hooks, statusLine & git exclude entries
```

### Smoke Test (`PreToolUse` Exit `2` Hard Block)

<details>
<summary>Bash (macOS / Linux / Git Bash) and Windows PowerShell smoke tests</summary>

**Bash:**
```bash
echo '{"session_id":"smoke-1","tool_name":"Bash","tool_input":{"command":"cat .env;echo ok"}}' | burnoff hook pre; echo "exit=$?"
```

**Windows PowerShell:**
```powershell
'{"session_id":"smoke-1","tool_name":"Bash","tool_input":{"command":"cat .env;echo ok"}}' | burnoff hook pre; "exit=$LASTEXITCODE"
```

Expected:
```text
[Burnoff DET-02 Secret & Credential Boundary] Access to sensitive credential path ".env" is blocked. (.env.example / .env.sample are permitted.)
exit=2
```

</details>

## Measured Latency & Workload Savings

Hooks execute synchronously as zero-dependency Node subprocesses (`~60–85 ms` typical on Linux/macOS; `~105–150 ms` on Windows due to NTFS + process startup). An optional workspace-scoped IPC daemon is **opt-in** (`BURNOFF_AUTO_DAEMON=1` or `.burnoff.yaml` `autoStart: true`) and achieves `~8–10 ms` inside raw RPC loops — see [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) to reproduce on your machine:

| Path | Mode | End-to-End Subprocess (`p50`) | Notes |
| :--- | :--- | :---: | :--- |
| `PreToolUse` (Linux/macOS baseline) | Cold CLI subprocess | `~60–85 ms` | Full Node startup + deterministic rules engine |
| `PreToolUse` (`Grep` Tier-1 fast allow) | Cold CLI subprocess (Win11) | `95.7 ms` (`p95 103.3 ms`) | Regex bypass without full engine load |
| `SessionStart` (Claude) | Cold CLI subprocess (Win11) | `121.8 ms` (`p95 124.5 ms`) | Startup audit & compaction baton restore |
| `PreToolUse` (Claude `Bash`) | Cold CLI subprocess (Win11) | `128.8 ms` (`p95 140.0 ms`) | Full `DET-01`..`20` evaluation |
| `PostToolUse` (Claude `Bash`) | Cold CLI subprocess (Win11) | `143.5 ms` (`p95 159.2 ms`) | Includes SQLite FTS5 archive + secret scrub |
| `PreToolUse` (Claude `Read` bounded) | Cold CLI subprocess (Win11) | `146.6 ms` (`p95 165.4 ms`) | Bounded read firewall (`DET-06`) |
| Raw `PreToolUse` daemon RPC only | Opt-in daemon (`BURNOFF_AUTO_DAEMON=1`) | `8.0–10.4 ms` (RPC leg) | See [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) |

Single-pass **synthetic workload** benchmark (`node scripts/bench-savings.mjs`, `claude-sonnet-5-5` ref rate): **`65,825` tokens saved** across `DET-06` log clamp (`14,625`), `DET-04` loop break + FTS5 offload (`38,400`), Turn-0 config audit (`12,800`), and `3/3` Ring-0 security blocks — `$0.1573` uncached / `$0.0355` at `0.27x` cache-read weight.

## How Burnoff Compares

| Feature | **Burnoff (`v2.1.1`)** | Cloud API Proxies | CLI Output Compressors (RTK, etc.) | Usage Viewers (`ccusage`) | Hand-Rolled Shell Hooks |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **100% Local (Zero MITM / Zero Network)** | Yes | No (proxy server) | Yes | Yes | Yes |
| **Ring-0 Secret & Destructive Shell Hard Blocks** | Yes (`DET-01`/`02`/`03`) | Partial | No | No | Fragile regexes |
| **3x Failure Loop Breaker + FTS5 Search** | Yes (`DET-04`) | No | Partial | No | Rarely |
| **Non-Code `Read` Clamping (`16 KB` cap)** | Yes (`DET-06`) | No | Bash stdout only | No | Rarely |
| **Zero-Dependency Local Hooks (`~60–150 ms`)** | Yes (`0` npm deps) | Network RTT | Native binary | Read-only CLI | Node cold start |
| **Turn-0 Config Lint & GitHub PR Cost Gate** | Yes | Cloud dashboard | No | Reports only | No |

## Permanent MIT Core & Privacy Audit

- **Permanent MIT Core & Zero-Telemetry Pledge:** Burnoff's core CLI, deterministic hooks (`DET-01`..`20`), Turn-0 linter, and CI budget gate will remain **100% MIT-licensed forever** with **zero outbound network requests** and **zero runtime npm dependencies**.
- **Security & Trust Documentation:** See [`SECURITY.md`](SECURITY.md) for credential scrubbing rules, fail-closed Ring-0 guarantees, exact file permissions (`0600`/`0700`), and vulnerability reporting. See [`SPONSORS.md`](SPONSORS.md) for sustainable open-source backing, and [`CONTRIBUTING.md`](CONTRIBUTING.md) for our weekly release train and strict no-tag-rewrite policy.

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
| `~/.burnoff/state/<hash>/baton_<sid>.json` | User home (read-write) | Compaction restoration baton (`0600`, max `3,584 B`, `24h` expiry, consumed on restore) |
| `<repo>/.claude/cache/burnoff_breaker_state_<sid>.json` | Workspace (read-write) | Session loop/snooze/pause state (`0600`, git-excluded); reaped via `burnoff doctor --gc` |
| `<repo>/.claude/cache/read_snapshots_<sid>.json` | Workspace (read-write) | Read dedup/interval snapshots (`0600`, git-excluded); expires after `30m` / `15` turns |
| `<repo>/.claude/cache/artifacts/` | Workspace (read-write) | Credential-scrubbed offloaded tool outputs (`200 files / 50 MB cap`, LRU-pruned, git-excluded) |
| `<repo>/.claude/locks/active_scopes.json` | Workspace (read-write) | Concurrent subagent scope locks (`DET-20`, `120s` TTL, released on `PostToolUse` / `SubagentStop`) |
| `~/.burnoff/run/*.sock` | User home / IPC (opt-in) | Warm daemon socket (`/tmp/bo-*.sock` `0600` or `\\.\pipe\burnoff-*`), `15m` idle auto-reap |
| `~/.claude/projects/**/*.jsonl` | User home (read-only) | Claude Code transcripts opened read-only by `preview`, `audit`, and `pr-cost` |
| `~/.gemini/antigravity/` | User home (read-only) | Antigravity transcripts/SQLite DBs opened read-only by `preview`, `audit`, and `pr-cost` |

<details>
<summary>Full Client Capability Matrix (Claude Code & Google Antigravity CLI)</summary>

| Capability | Claude Code | Google Antigravity CLI (experimental) |
| :--- | :---: | :---: |
| **DET-01 / 02 / 03** (Shell, secret & protected-file guards) | Yes | Yes (`decision: deny \| ask`) |
| **DET-04** (Runaway loop breaker) | Yes (`PostToolUse` / `PostToolUseFailure`) | Yes (`PostToolUse.error`) |
| **DET-05** (Subagent fan-out & prompt-bloat guard) | Yes (`Task` / `Agent`, advisory by default) | Yes (`invoke_subagent`, advisory by default) |
| **DET-06** (Bounded file-read clamp & overlap trim) | Yes (`updatedInput`) | Yes (`overwrite: { StartLine, EndLine }`) |
| **DET-07 / 08 / 09 / 10** (Flood bypass, test integrity, edit thrash, rewrite guards) | Yes (`ask` / quiet defaults) | Yes (`decision: ask \| deny`) |
| **DET-13 / 14 / 17 / BO-TTL-01** (`UserPromptSubmit` coach — opt-in) | Opt-in (`promptCoachEnabled: true`) | Not wired (Claude Code only) |
| **DET-15 / 18 / 19 / BO-MOD-01..02 / BO-MCP-11** (Budgets, thread-rot, model/effort) | Yes | Partial (`PreToolUse` only) |
| **DET-20** (Concurrent scope locks, quota brake & cold-read dedup) | Yes (`active_scopes.json`) | Yes |
| **`PostToolUse` FTS5 log archive & `WebFetch` <=4k cap** | Yes | No (`PostToolUse` returns `{}`) |
| **Turn-0 startup audit (`burnoff audit --startup`)** | Yes | Yes (`GEMINI.md`, `AGENTS.md`, `.agents/`) |
| **Local FinOps (`audit`, `pr-cost`, `ci-gate`)** | Yes | Yes (Gemini rate cards & `transcript.jsonl`) |

</details>

<details>
<summary>CLI Command Reference</summary>

| Command | Description |
| :--- | :--- |
| `burnoff` / `burnoff preview [--days 7]` | Run the 3-second zero-mutation read-only transcript preview receipt. |
| `burnoff init [--client auto\|claude\|antigravity\|both] [--no-statusline] [--global]` | Install hooks, auto-wire `statusLine`, and keep `git status` clean. |
| `burnoff pause [15m\|1h\|status\|off]` | Temporarily silence ask gates & read clamps while Ring-0 denies stay active. |
| `burnoff bypass [--grant <substr> \| -- <cmd...>]` | Grant a 1-use `DET-07` override or run a command directly outside clamps. |
| `burnoff allow-once <DET-ID> --scope <substr>` | Single-use scoped `ask` override (`snooze` for timed overrides). |
| `burnoff doctor [--gc] [--json]` | Run Node, SQLite FTS5, hook, warm daemon, and ledger diagnostics. |
| `burnoff audit [--startup [--ci] [--strict] [--github-annotations]]` | Audit local sessions or lint Turn-0 `CLAUDE.md`/`GEMINI.md`/`.mcp.json` bloat. |
| `burnoff pr-cost [--base main] [--write-summary [file]]` / `burnoff ci-gate [--summary <file>]` | Attribute branch spend, export zero-secret `.burnoff-ci/pr-summary.json` for ephemeral CI runners, & enforce `.burnoff.yaml` CI thresholds. |
| `burnoff team-digest [--days 7]` / `burnoff search <turnId> [kw]` | 5-line EM spend summary & FTS5 log search. |
| `burnoff daemon <start\|stop\|status>` | Manually inspect or manage the auto-spawned workspace IPC daemon. |

</details>

<details>
<summary>Team Policy (`.burnoff.yaml`), GitHub Actions CI Gates & Environment Variables</summary>

Commit `.burnoff.yaml` in your repo root to enforce shared policy across Claude Code and GitHub Actions (see [`.github/workflows/burnoff-pr-gate.yml`](.github/workflows/burnoff-pr-gate.yml) and [`.github/workflows/burnoff-startup-lint.yml`](.github/workflows/burnoff-startup-lint.yml)):

```yaml
guards:
  mode: guard
  det04Threshold: 3
  det09Action: advisory
  promptCoachEnabled: false
readClamp:
  enabled: true
  maxLines: 250
  maxBytes: 16384
  neverClampCodeOffCliff: true
postTool:
  fts5Enabled: true
  minBytesToCompress: 6144
  webFetchMaxTokens: 4000
ciBudgetGate:
  maxPrCostUsd: 15
  maxPrTokens: 1500000
  minCacheHitPct: 50
  maxWasteRatioPct: 35
  wasteRatioBasis: actionable
  maxRing0Violations: 0
```

**Ephemeral CI Runner Sync (Zero-Secret):** GitHub Actions runners lack local `~/.claude/projects/` transcripts. Run `burnoff pr-cost --write-summary` locally to export a scrubbed, corruption-checked, self-reported usage summary in `.burnoff-ci/pr-summary.json` (zero prompts, zero secrets, zero OS home paths) that `burnoff pr-cost` and `burnoff ci-gate` automatically hydrate in CI.

**Environment Variables:**
- `BURNOFF_HOME` — Override `~/.burnoff/` state directory.
- `BURNOFF_IPC_PATH` — Override daemon pipe / socket path (disables auto-daemon spawn).
- `BURNOFF_AUTO_DAEMON` — Set `1` to opt into automatic background daemon launch on `SessionStart` (off by default).
- `BURNOFF_NO_AUTO_DAEMON` — Set `1` to force-disable daemon auto-spawn even when enabled in `.burnoff.yaml`.
- `BURNOFF_PRETOOL_FAIL_MODE` — Set `closed` to fail-closed on internal hook faults (`exitCode: 2` Ring-0 blocks always fail-closed).
- `BURNOFF_POST_OUTPUT_MODE` — Override `PostToolUse` output mode (`auto`, `updatedToolOutput`, `additionalContext`).

</details>

## Requirements, Plugin, Release Cadence & License

- **Node.js `>=20.19.0`** (`Node.js >=22.13.0` recommended for built-in `node:sqlite` FTS5 indexing; JSON fallback runs automatically on earlier `>=20.19` releases).
- **Plugin & Status Line Docs:** [`docs/CLAUDE_CODE_PLUGIN.md`](docs/CLAUDE_CODE_PLUGIN.md) · [`docs/DESIGN_PARTNER_INTAKE.md`](docs/DESIGN_PARTNER_INTAKE.md)
- **Release Cadence & Tag Policy:** Weekly release train with immutable git release tags — see [`CONTRIBUTING.md`](CONTRIBUTING.md).
- **License:** MIT — see [LICENSE](LICENSE).
