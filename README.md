# Burnoff

**Burnoff** — The local safety and token firewall for Claude Code and Google Antigravity. Zero dependencies, 100% MIT.

Deterministic circuit breakers, bounded file-read guards, and CI spend gates that stop runaway test loops, oversized log reads, secret leaks, and Turn-0 context bloat before they hit your API bill.

[![CI](https://github.com/Gizzant/burnoff/actions/workflows/ci.yml/badge.svg)](https://github.com/Gizzant/burnoff/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/burnoff.svg)](https://www.npmjs.com/package/burnoff)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![Socket Security](https://socket.dev/api/badge/npm/package/burnoff)](https://socket.dev/npm/package/burnoff)

Burnoff intercepts tool calls locally via `PreToolUse` and `PostToolUse` hooks with a warm local IPC daemon (`p50 8.0 ms, p95 12.1 ms`), keeping oversized reads bounded (`updatedInput`), breaking 3x failing command loops, and blocking destructive shell commands and `.env` credential reads before execution. It also audits Turn-0 config bloat (`CLAUDE.md`, `GEMINI.md`, `.mcp.json`) and reconciles branch spend in GitHub Actions without proxies, MITM, or outbound telemetry.

![Burnoff DET-06 Read-clamp demo](docs/assets/read-clamp-demo.gif)

*One intercepted `Read` on an 800-line log file (`APP_SERVER.log`): clamped from `800` lines / `72,000` B (`~18,000` est. tok) to `182` lines / `16,379` B (`~4,095` est. tok) — `~13,905` tokens (`77.3%`) saved cleanly.*

## Zero-Commitment Quickstart (`< 30 Seconds`)

Preview your last 7 days of local Claude Code & Antigravity transcripts without installing anything or writing a single file:

```bash
npx burnoff
```

Install deterministic hooks + auto-wired status line (no `npm i -D` required):

```bash
npx burnoff init                             # Claude Code (.claude/settings.local.json + statusLine)
npx burnoff init --no-statusline             # Hooks only (keep your existing footer)
npx burnoff init --client antigravity        # Google Antigravity CLI (experimental, .agents/hooks.json)
npx burnoff doctor                           # Verify Node, SQLite FTS5, hooks, warm daemon & ledger
```

Escape hatches when you need full speed on an intentional task:

```bash
npx burnoff pause 15m                        # Soft-pause ask gates & read clamps (Ring-0 blocks stay active!)
npx burnoff pause off                        # Resume normal guardrails immediately
npx burnoff bypass -- npm test               # Run one command directly outside read clamps
npx burnoff bypass --grant huge.log          # Grant a single-use DET-07 override
npx burnoff uninstall                        # Cleanly removes hooks, statusLine & git exclude entries
```

### Smoke Test (`PreToolUse` Exit `2` Hard Block)

<details>
<summary>Bash (macOS / Linux / Git Bash) and Windows PowerShell smoke tests</summary>

**Bash:**
```bash
echo '{"session_id":"smoke-1","tool_name":"Bash","tool_input":{"command":"cat .env;echo ok"}}' | npx --no-install burnoff hook pre; echo "exit=$?"
```

**Windows PowerShell:**
```powershell
'{"session_id":"smoke-1","tool_name":"Bash","tool_input":{"command":"cat .env;echo ok"}}' | node "$env:APPDATA\npm\node_modules\burnoff\hooks\pre-tool-use.mjs"; "exit=$LASTEXITCODE"
```

Expected:
```text
[Burnoff DET-02 Secret & Credential Boundary] Access to sensitive credential path ".env" is blocked. (.env.example / .env.sample are permitted.)
exit=2
```

</details>

## Measured Latency & Workload Savings

Burnoff auto-spawns a workspace-scoped local IPC daemon (`~/.burnoff/run/` on POSIX, Windows named pipe) on `SessionStart` with a 15-minute idle timeout (`BURNOFF_NO_AUTO_DAEMON=1` disables). Measured on **Windows (`win32 10.0.26300`, x64, Node `v25.6.0`)** — see [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) to reproduce locally:

| Path | Mode | Median (`p50`) | `p95` | Notes |
| :--- | :--- | :---: | :---: | :--- |
| `PreToolUse` (`DET-01`..`20` IPC) | **Warm auto-daemon** | **`8.0 ms`** | **`12.1 ms`** | Auto-managed IPC (`node scripts/bench-hooks.mjs --runs 5`) |
| `PreToolUse` (`Grep` Tier-1 fast allow) | Cold CLI subprocess | `95.7 ms` | `103.3 ms` | Regex bypass without full engine load |
| `SessionStart` (Claude) | Cold CLI subprocess | `121.8 ms` | `124.5 ms` | Spawns warm daemon asynchronously |
| `PreToolUse` (Claude `Bash`) | Cold CLI subprocess | `128.8 ms` | `140.0 ms` | Fallback when daemon stopped |
| `PostToolUse` (Claude `Bash`) | Cold CLI subprocess | `143.5 ms` | `159.2 ms` | Includes SQLite FTS5 archive |
| `PreToolUse` (Claude `Read` bounded) | Cold CLI subprocess | `146.6 ms` | `165.4 ms` | Bounded read firewall cold spawn |

Single-pass reproducible workload benchmark (`node scripts/bench-savings.mjs`, `claude-sonnet-5-5` ref rate): **`65,825` tokens saved** across `DET-06` log clamp (`14,625`), `DET-04` loop break + FTS5 offload (`38,400`), Turn-0 config audit (`12,800`), and `3/3` Ring-0 security blocks — `$0.1573` uncached / `$0.0355` at `0.27x` cache-read weight.

## How Burnoff Compares

| Feature | **Burnoff (`v2.1.0`)** | Cloud API Proxies | CLI Output Compressors (RTK, etc.) | Usage Viewers (`ccusage`) | Hand-Rolled Shell Hooks |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **100% Local (Zero MITM / Zero Network)** | Yes | No (proxy server) | Yes | Yes | Yes |
| **Ring-0 Secret & Destructive Shell Hard Blocks** | Yes (`DET-01`/`02`/`03`) | Partial | No | No | Fragile regexes |
| **3x Failure Loop Breaker + FTS5 Search** | Yes (`DET-04`) | No | Partial | No | Rarely |
| **Non-Code `Read` Clamping (`16 KB` cap)** | Yes (`DET-06`) | No | Bash stdout only | No | Rarely |
| **Sub-15 ms Warm IPC Daemon + 0 deps** | Yes (`0` npm deps) | Network RTT | Native binary | Read-only CLI | Node cold start |
| **Turn-0 Config Lint & GitHub PR Cost Gate** | Yes | Cloud dashboard | No | Reports only | No |

## Permanent MIT Core & Privacy Audit

- **Permanent MIT Core & Zero-Telemetry Pledge:** Burnoff's core CLI, deterministic hooks (`DET-01`..`20`), Turn-0 linter, and CI budget gate will remain **100% MIT-licensed forever** with **zero outbound network requests** and **zero runtime npm dependencies**.
- **Security & Trust Documentation:** See [`SECURITY.md`](SECURITY.md) for credential scrubbing rules, fail-closed Ring-0 guarantees, exact file permissions (`0600`/`0700`), and vulnerability reporting. See [`SPONSORS.md`](SPONSORS.md) for sustainable open-source backing.

| Data / Path | Purpose | Outbound Network? | Ignored by Git? |
| :--- | :--- | :---: | :---: |
| `~/.burnoff/ledger.db` (or `.json`) | Local token savings & guard counts | **Never** | Yes (home dir) |
| `~/.burnoff/fts/` & `~/.burnoff/snooze/` | Archived long test logs & active `pause`/`bypass` state | **Never** | Yes (home dir) |
| `.claude/settings.local.json` & `.claude/burnoff-hook-shim.mjs` | Hook & `statusLine` wiring | **Never** | Yes (`.git/info/exclude`) |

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

**Ephemeral CI Runner Sync (Zero-Secret):** GitHub Actions runners lack local `~/.claude/projects/` transcripts. Run `burnoff pr-cost --write-summary` locally to export a scrubbed, SHA-256 integrity-verified `.burnoff-ci/pr-summary.json` (zero prompts, zero secrets, zero OS home paths) that `burnoff pr-cost` and `burnoff ci-gate` automatically hydrate and verify in CI.

**Environment Variables:**
- `BURNOFF_HOME` — Override `~/.burnoff/` state directory.
- `BURNOFF_IPC_PATH` — Override daemon pipe / socket path (disables auto-daemon spawn).
- `BURNOFF_NO_AUTO_DAEMON` — Set `1` to disable automatic background daemon launch on `SessionStart`.
- `BURNOFF_PRETOOL_FAIL_MODE` — Set `closed` to fail-closed on internal hook faults (`exitCode: 2` Ring-0 blocks always fail-closed).
- `BURNOFF_POST_OUTPUT_MODE` — Override `PostToolUse` output mode (`auto`, `updatedToolOutput`, `additionalContext`).

</details>

## Requirements, Plugin & License

- **Node.js `>=20.19.0`** (`Node.js >=22.13.0` recommended for built-in `node:sqlite` FTS5 indexing; JSON fallback runs automatically on earlier `>=20.19` releases).
- **Plugin & Status Line Docs:** [`docs/CLAUDE_CODE_PLUGIN.md`](docs/CLAUDE_CODE_PLUGIN.md) · [`docs/DESIGN_PARTNER_INTAKE.md`](docs/DESIGN_PARTNER_INTAKE.md)
- **License:** MIT — see [LICENSE](LICENSE).
