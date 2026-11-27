# Burnoff

**Deterministic circuit breakers, bounded file-read guards, and CI spend gates for Claude Code.**

Burnoff stops runaway agent failure loops, protects repositories from destructive shell commands and credential reads, bounds oversized file reads before they blow up context windows, and enforces per-PR AI spend budgets in GitHub Actions. Designed as a zero-dependency, zero-proxy companion to `rtk` and `ccusage`.

## Why Burnoff?

- **Runaway Loop Circuit Breaker (`DET-04`):** Trips after 3 consecutive identical tool/command failures with atomic cross-process state locking (`O_EXCL`), resetting cleanly on success or `git stash`.
- **Destructive Command & Secret Guards (`DET-01`, `DET-02`, `DET-03`):** Blocks `git push --force`, `--no-verify`, `HUSKY=0`, `rm -rf`, and credential/env reads (allowing safe templates like `.env.example`), while downgrading reversible `git checkout --` / `git restore` calls to an interactive `ask` prompt.
- **Bounded File-Read Clamp (`updatedInput`):** Caps unbounded doc/log reads (`250 lines / 16 KB`), fast-clamps multi-megabyte sparse files via an `8 MB` head probe (`<50 ms`), trims overlapping re-reads, and leaves active source code unclamped (`neverClampCodeOffCliff: true`).
- **FTS5 CLI Output Archival (`node:sqlite`):** Archives noisy test/build stdout into `~/.burnoff/cache/tool_logs_fts5.db` while keeping `100%` of critical error lines and returning a `npx burnoff search <turnId> "<keyword>"` handle.
- **Infracost-Style PR Spend Gates (`pr-cost`, `ci-gate`, `team-digest`):** Attributes branch commits to Claude Code session spend, reconciles against `--provider-usage <export.json>`, and enforces `.burnoff.yaml` thresholds in CI without touching `.claude/settings.json`.

## Requirements

- **Node.js `>=20.19.0`** (`Node.js >=22.13.0` recommended for native built-in `node:sqlite` FTS5 indexing; older supported versions automatically run in JSONL fallback mode).
- **Zero runtime npm dependencies.**

## Quickstart

Install hooks into your repository's local Claude Code settings (`.claude/settings.local.json`) and protect `git status` via `.git/info/exclude`:

```bash
npx burnoff init
npx burnoff doctor
```

Remove hooks cleanly at any time:

```bash
npx burnoff uninstall
```

## CLI Commands

| Command | Purpose |
| :--- | :--- |
| `burnoff init [--dry-run]` | Wire `PreToolUse` and `PostToolUse` hooks in `.claude/settings.local.json` and update `.git/info/exclude`. |
| `burnoff uninstall [--dry-run]` | Remove Burnoff hooks and `.git/info/exclude` block. |
| `burnoff doctor [--gc] [--json]` | Inspect Node/SQLite FTS5, `.burnoff.yaml`, hook wiring, warm daemon, ledger, and prune >14d caches with `--gc`. |
| `burnoff audit [--session <file>] [--json]` | Parse Claude Code JSONL transcripts (`~/.claude/projects/`) and report per-session cost, cache hit %, and 200k-cliff turns. |
| `burnoff pr-cost [--base main] [--provider-usage file.json]` | Correlate `git log <base>..HEAD` commits with session spend and output Markdown or `burnoff-pr-attribution/v1` JSON. |
| `burnoff ci-gate [--strict] [--github-annotations]` | Enforce `.burnoff.yaml` `ciBudgetGate` thresholds (`MAX_PR_COST_USD`, `MAX_PR_TOKENS`, `MIN_CACHE_HIT_PCT`, `MAX_WASTE_RATIO_PCT`, `MAX_RING0_VIOLATIONS`). |
| `burnoff team-digest [--days 7]` | Output a 5-line weekly Engineering Manager summary of spend, cache efficiency, top cost driver, and guard savings. |
| `burnoff search <turnId> [keyword]` | Search archived FTS5 CLI output without re-running expensive test or build commands. |
| `burnoff daemon <start\|stop\|status>` | Manage the workspace-scoped warm IPC daemon (`~/.burnoff/run/` or Windows named pipe). |

## Team Policy (`.burnoff.yaml`)

Create an optional `.burnoff.yaml` in your repository root to customize guardrails and CI spend gates:

```yaml
guards:
  mode: guard
  det04Threshold: 3
  strictTestIntegrity: false
  scopeLockEnabled: true

readClamp:
  enabled: true
  maxLines: 250
  maxBytes: 16384
  neverClampCodeOffCliff: true

postTool:
  fts5Enabled: true
  minBytesToCompress: 6144
  retentionDays: 30

ciBudgetGate:
  maxPrCostUsd: 15
  maxPrTokens: 1500000
  minCacheHitPct: 50
  maxWasteRatioPct: 35
  maxRing0Violations: 0
  mode: enforce
```

## GitHub Actions PR Gate

See [`.github/workflows/burnoff-pr-gate.yml`](.github/workflows/burnoff-pr-gate.yml) for a SHA-pinned, least-privilege (`permissions: contents: read`) workflow that computes PR cost attribution, enforces `ci-gate --strict`, and posts PR summary comments on non-fork PRs.

## Environment Variables

- `BURNOFF_HOME`: Override `~/.burnoff/` state directory.
- `BURNOFF_IPC_PATH`: Override daemon named pipe / Unix domain socket path.
- `BURNOFF_PRETOOL_FAIL_MODE`: Set to `closed` to fail-closed on internal hook faults (guard `exitCode: 2` blocks always fail-closed).
- `BURNOFF_POST_OUTPUT_MODE`: Override `PostToolUse` output mode (`auto`, `updatedToolOutput`, `additionalContext`).
- `BURNOFF_TIER1_ACTIVE`: Set to `1` to enable Tier-1 `Grep`/`Glob` fast-path pass-through.

## License

MIT — see [LICENSE](LICENSE).
