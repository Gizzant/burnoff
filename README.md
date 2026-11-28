# Burnoff

**Burnoff** — Deterministic circuit breakers, bounded file-read guards, and Turn-0 config linting for Claude Code (with experimental Google Antigravity CLI support).

Burnoff runs locally via `PreToolUse` and `PostToolUse` hooks to bound oversized file reads (`updatedInput`), stop runaway command failure loops, block destructive shell/git operations and credential reads, and statically lint Turn-0 repository config bloat (`CLAUDE.md`/`AGENTS.md`, `.mcp.json`, volatile prompt-prefix instructions `BO-CFG-11`). Zero runtime dependencies, MIT licensed, 100% local, and no proxy or daemon required.

## Why Burnoff?

- **Bounded File-Read Guards (`DET-06`):** Clamps oversized non-code reads (`250 lines / 16 KB`) via `updatedInput`, skips overlapping re-reads, and leaves active source files unclamped.
- **Deterministic Runaway Loop Breaker (`DET-04`):** Halts repeating tool or command failure loops after 3 consecutive failures using cross-process state locking, exempting read-only recovery steps and resetting cleanly on success or `git stash`.
- **Destructive Shell & Credential Guards (`DET-01` / `DET-02` / `DET-03`):** Blocks high-risk shell/git commands (`git push --force`, `--no-verify`, `rm -rf`) and sensitive credential/env paths (allowing `.env.example`/`.env.sample` templates), while routing reversible git resets and lockfile/workflow edits through interactive confirmation.
- **Turn-0 Startup Config Linter (`audit --startup`):** Audits `.mcp.json`, Claude Code settings, `.agents/mcp_config.json`, `GEMINI.md`/`AGENTS.md`/`.agents/rules/*.md`, volatile prompt-prefix instructions (`BO-CFG-11`), and tool bloat before a session starts.
- **Repo Policy & Local FinOps (`pr-cost` / `ci-gate`):** Correlates branch commits with local Claude Code and Google Antigravity CLI session transcripts, optionally reconciles against `.burnoff-ci/provider-usage.json`, and evaluates `.burnoff.yaml` thresholds via `ci-gate`.

## Requirements & Scope

- **Supported Agents:** **Claude Code** and **Google Antigravity CLI (experimental)**.
- **Runtime:** **Node.js `>=20.19.0`** (`Node.js >=22.13.0` recommended for built-in `node:sqlite` FTS5 indexing; older supported Node.js versions automatically run in local JSON fallback mode).
- **Dependencies:** **Zero runtime npm dependencies.**

### Client Capability Matrix

| Capability | Claude Code | Google Antigravity CLI (experimental) |
| :--- | :---: | :---: |
| **DET-01 / 02 / 03** (Shell, secret & protected-file guards) | Yes | Yes (`decision: deny \| ask`) |
| **DET-04** (Runaway loop breaker) | Yes (`PostToolUse` / `PostToolUseFailure`) | Yes (`PostToolUse.error`) |
| **DET-05** (Subagent fan-out & prompt-bloat guard) | Yes (`Task` / `Agent`, advisory by default) | Yes (`invoke_subagent`, advisory by default) |
| **DET-06** (Bounded file-read clamp & overlap trim) | Yes (`updatedInput`) | Yes (`overwrite: { StartLine, EndLine }`) |
| **DET-07** (Bash stdout-flood & `Read`-clamp bypass guard) | Yes (`ask` by default) | Yes (`decision: ask \| deny`) |
| **DET-08** (Edit-time test-weakening, empty-catch & destructive-shrinkage guard) | Yes (`ask` by default) | Yes (`decision: ask \| deny`) |
| **DET-09** (Same-file rapid edit-thrash breaker) | Yes (`ask` after 5 edits/300s) | Yes (`decision: ask \| deny`) |
| **DET-10** (Full-file rewrite regurgitation guard) | Yes (`ask` on >=200-line `Write` >=85% unchanged) | Yes (`decision: ask \| deny`) |
| **DET-13 / 14 / 17 / BO-TTL-01** (`UserPromptSubmit` coach) | Yes (`hooks/user-prompt-submit.mjs` + blind multi-file edit gate) | Not wired (Claude Code only) |
| **DET-15 / 18 / 19 / BO-MOD-01 / BO-MOD-02 / BO-MCP-11** (Runtime budget, vision, thread-rot, model/effort & idle-MCP coaching) | Yes (`PreToolUse` / `PreCompact` `BO-TTL-02` / `SessionStart` `BO-CFG-12`) | Partial (`PreToolUse` budgets/coaching only; `SessionStart`/`PreCompact` Claude Code only) |
| **DET-20** (Concurrent scope locks, quota brake & subagent duplicate cold-read dedup) | Yes (`active_scopes.json`) | Yes |
| **`PostToolUse` FTS5 log archive, WebFetch budget cap & formatter coach (`BO-FMT-01`)** | Built-in/MCP output replacement + <=4,000-tok `WebFetch` / raw MCP fetch offload | **No** (`PostToolUse` returns `{}`) |
| **Turn-0 startup audit (`burnoff audit --startup`)** | Yes | Yes (`GEMINI.md`, `AGENTS.md`, `.agents/`) |
| **Local FinOps (`audit`, `pr-cost`, `ci-gate`)** | Yes | Yes (Gemini rate cards & `transcript.jsonl`) |

## Quickstart

Install Burnoff in your project, preview changes, wire hooks, and run your Turn-0 health & startup audit:

```bash
npm i -D burnoff
npx burnoff init --dry-run
npx burnoff init                              # Claude Code (.claude/settings.local.json)
npx burnoff init --client antigravity         # Google Antigravity CLI (.agents/hooks.json)
npx burnoff init --client antigravity --global # Global (~/.gemini/config/hooks.json)
npx burnoff init --client both                # Wire both clients
npx burnoff audit --startup
npx burnoff doctor
npx burnoff doctor --gc                       # Prune >14d caches & rotate prior-month ledger
```

Remove hooks cleanly at any time:

```bash
npx burnoff uninstall
npx burnoff uninstall --client antigravity [--global]
```

## Smoke Test (`PreToolUse` exit `2`)

Verify that the `PreToolUse` guard blocks secret reads before execution:

```bash
echo '{"session_id":"smoke-1","tool_name":"Bash","tool_input":{"command":"cat .env;echo ok"}}' | node node_modules/burnoff/hooks/pre-tool-use.mjs; echo "exit=$?"
```

Expected output:

```text
[Burnoff DET-02 Secret & Credential Boundary] Access to sensitive credential path ".env" is blocked. (.env.example / .env.sample are permitted.)
exit=2
```

## Measured Hook Latency & `Read`-Clamp Savings

Measured directly on **Windows (`win32 10.0.26300`, x64)**, CPU **AMD Ryzen 5 7535U with Radeon Graphics**, **Node `v25.6.0`** (cold-spawn CLI hook runs `n=7` after 1 warmup; reproduce locally with `node scripts/bench-hooks.mjs --runs 7`, or run `npm run test:bench` for warm daemon RPC benchmarks):

| Hook / Path | Median (`p50`) | `p95` | Min | Max |
| :--- | :---: | :---: | :---: | :---: |
| `PreToolUse` (Claude `Bash`) | `105.8 ms` | `108.3 ms` | `100.1 ms` | `108.3 ms` |
| `PreToolUse` (Claude `Read` bounded) | `90.9 ms` | `92.8 ms` | `87.2 ms` | `92.8 ms` |
| `PreToolUse` (Claude `Grep` Tier-1 fast allow) | `95.9 ms` | `130.5 ms` | `87.7 ms` | `130.5 ms` |
| `PreToolUse` (Antigravity `run_command`) | `109.6 ms` | `110.8 ms` | `107.5 ms` | `110.8 ms` |
| `PostToolUse` (Claude `Bash`) | `119.7 ms` | `138.5 ms` | `107.5 ms` | `138.5 ms` |
| `SessionStart` (Claude) | `90.7 ms` | `93.4 ms` | `88.8 ms` | `93.4 ms` |

Example measured `Read`-clamp (`DET-06`) run on an 800-line, `72,000`-byte (`~18,000` est. tokens) log file (`APP_SERVER.log`):

![Burnoff DET-06 Read-clamp demo](docs/assets/read-clamp-demo.gif)

- **Before clamp:** `800` lines / `72,000` bytes (`~18,000` est. tokens).
- **After `PreToolUse` `updatedInput` (`offset: 1, limit: 182`):** `182` lines / `16,379` bytes (`~4,095` est. tokens) — **`~13,905` est. tokens (`77.3%`) saved** in a single intercepted `Read` while respecting the `16 KB` (`16,384` B) ceiling.

## Local-Only Trust & Privacy

Burnoff runs 100% locally via hook subprocesses and local CLI commands:

- **Zero outbound network calls & zero proxy/MITM:** Your prompts, source code, and credentials never leave your machine.
- **Exact paths touched:**
  - `~/.burnoff/` (or `$BURNOFF_HOME`): savings ledger, FTS5/JSON CLI log archive, and optional local warm daemon socket/pipe.
  - `.claude/settings.local.json`: repo-local Claude Code hook wiring only (never modifies shared `.claude/settings.json`).
  - `.claude/cache/` and `.claude/locks/`: session loop-breaker state, read-interval snapshots, lockfiles, and offloaded `>=4k`-token tool output artifacts (`.claude/cache/artifacts/burnoff_<sha256>.txt`, pruned via `npx burnoff doctor --gc`).
  - `.agents/hooks.json` (project) or `~/.gemini/config/hooks.json` (global): written only when `--client antigravity` or `--client both` is passed.
  - `.git/info/exclude`: privately ignores Burnoff's local files so `git status` stays spotless without touching `.gitignore`.

## CLI Commands

| Command | Purpose |
| :--- | :--- |
| `burnoff init [--dry-run]` | Wire `PreToolUse`, `PostToolUse`, and `PostToolUseFailure` hooks and update `.git/info/exclude`. |
| `burnoff uninstall [--dry-run]` | Remove Burnoff hooks and `.git/info/exclude` block. |
| `burnoff doctor [--gc] [--json]` | Inspect Node/SQLite FTS5, `.burnoff.yaml`, hook wiring, warm daemon, ledger, and prune >14d caches with `--gc`. |
| `burnoff audit --startup [--json]` | Run the Turn-0 startup config linter across `.mcp.json`, Claude Code settings, rule files, and `BO-MCP-10` proxy/meta-tool checks. |
| `burnoff audit [--session <file>] [--otel <path>] [--json]` | Parse local JSONL transcripts, Antigravity conversation DBs, and `gen_ai.usage.*` OTel spans (`TTFT`, `tok/s`, cost, cache hit %). |
| `burnoff pr-cost [--base main] [--provider-usage file.json]` | Correlate `git log <base>..HEAD` commits with session spend and output Markdown or `burnoff-pr-attribution/v1` JSON. |
| `burnoff export --since <7d\|ISO-date\|sha> [--base <ref>] [--format json\|csv] [--out file]` | Export clean `burnoff-pr-attribution/v1` spend & violation JSON for `ci-gate` from local transcripts. |
| `burnoff ci-gate --input pr-cost.json [--strict] [--github-annotations]` | Enforce `.burnoff.yaml` `ciBudgetGate` thresholds (`MAX_PR_COST_USD`, `MAX_PR_TOKENS`, `MIN_CACHE_HIT_PCT`, `MAX_WASTE_RATIO_PCT`, `MAX_RING0_VIOLATIONS`). |
| `burnoff team-digest [--days 7]` | Output a 5-line weekly summary of local spend, cache efficiency, top cost driver, and guard savings. |
| `burnoff search <turnId> [keyword]` | Search archived FTS5 CLI output without re-running expensive test or build commands. |
| `burnoff daemon <start\|stop\|status>` | Manage the workspace-scoped warm IPC daemon (`~/.burnoff/run/` or Windows named pipe). |

## For Teams: Repo Policy & GitHub Actions

Commit an optional `.burnoff.yaml` in your repository root so every developer shares the same deterministic guardrails, read bounds, and CI gate thresholds:

```yaml
guards:
  mode: guard
  det04Threshold: 3
  strictTestIntegrity: false
  scopeLockEnabled: true
  subagentFanoutEnabled: true
  subagentFanoutAction: advisory
  subagentMaxBurstCount: 4
  subagentBurstWindowSec: 60
  subagentMaxPromptChars: 8000
  det07Enabled: true
  det07Action: ask
  det08Enabled: true
  det08Action: ask
  det09Enabled: true
  det09Action: ask
  det09MaxEditsPerFile: 5
  det09WindowSec: 300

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
  failOnMissingTranscripts: false
```

See [`.github/workflows/burnoff-pr-gate.yml`](.github/workflows/burnoff-pr-gate.yml) for a SHA-pinned, least-privilege (`permissions: contents: read`) workflow built for `burnoff@2.0.0`:

- Runs `npx -y burnoff@2.0.0 pr-cost` (automatically passing `--provider-usage .burnoff-ci/provider-usage.json` when present) to produce `.burnoff-ci/pr-cost.json` and `.burnoff-ci/pr-cost.md`.
- Runs `npx -y burnoff@2.0.0 ci-gate --input .burnoff-ci/pr-cost.json --strict --github-annotations`.
- Appends the Markdown breakdown to `$GITHUB_STEP_SUMMARY` and posts non-fork PR summary comments.

> **Note on CI runners:** Ephemeral GitHub Actions runners do not have access to developers' local `~/.claude/projects/` transcripts. `failOnMissingTranscripts` automatically defaults to `true` when `CI` or `GITHUB_ACTIONS` is set (unless explicitly overridden in `.burnoff.yaml`), so upload `.burnoff-ci/provider-usage.json` or session transcripts before running `pr-cost` to enforce budgets cleanly.

## Turn-0 CI Config Linting (`audit --startup --ci`)

See [`.github/workflows/burnoff-startup-lint.yml`](.github/workflows/burnoff-startup-lint.yml) for a SHA-pinned, repo-local workflow that lints `CLAUDE.md`, `GEMINI.md`, `.claude/**`, `.agents/**`, `.mcp.json`, and `.burnoff.yaml` on PRs without touching runner home directories:

```bash
npx -y burnoff@2.0.0 audit --startup --ci --github-annotations --client auto
```

Pass `--strict` to fail the workflow on warn-level lints as well as error-level secret/deprecated-model findings.

## Temporary `ask` Overrides (`allow-once` & `snooze`)

When an interactive `ask` prompt (`DET-01` soft discard, `DET-02` public-cert/arg check, `DET-03` lockfile/workflow edit, `DET-04` loop pause, `DET-07` stdout-flood guard, `DET-08` edit-integrity guard, `DET-09` edit-thrash breaker, `DET-10` full-file rewrite guard, or `DET-17` blind multi-file refactor gate) blocks an intentional action:

```bash
npx -y burnoff@2.0.0 allow-once DET-03 --scope deploy.yml
npx -y burnoff@2.0.0 allow-once DET-07 --scope "git log"
npx -y burnoff@2.0.0 snooze DET-04 --minutes 15
npx -y burnoff@2.0.0 allow-once DET-10 --client both
npx -y burnoff@2.0.0 allow-once --list
npx -y burnoff@2.0.0 allow-once --clear
```

`allow-once` and `snooze` apply strictly to `ask` verdicts — Ring-0 `deny` / `exitCode: 2` hard blocks (`git push --force`, `.env`/credential reads, `strict`-mode blocks) are never bypassed.

By default (`--client auto`) the override is written for every client with Burnoff hooks installed (Claude Code and/or Antigravity, project or global); pass `--client claude|antigravity|both` to target explicitly.

## Claude Code Plugin & Status Line

Burnoff includes `.claude-plugin/plugin.json`, the `/burnoff` slash command (`commands/burnoff.md`), and a fail-silent terminal status-line script (`scripts/burnoff-statusline.mjs`). See [`docs/CLAUDE_CODE_PLUGIN.md`](docs/CLAUDE_CODE_PLUGIN.md) for setup and [`docs/DESIGN_PARTNER_INTAKE.md`](docs/DESIGN_PARTNER_INTAKE.md) for the private MIT design-partner intake form.

## Environment Variables

- `BURNOFF_HOME`: Override `~/.burnoff/` state directory.
- `BURNOFF_IPC_PATH`: Override daemon named pipe / Unix domain socket path.
- `BURNOFF_PRETOOL_FAIL_MODE`: Set to `closed` to fail-closed on internal hook faults (guard `exitCode: 2` blocks always fail-closed).
- `BURNOFF_POST_OUTPUT_MODE`: Override `PostToolUse` output mode (`auto`, `updatedToolOutput`, `additionalContext`).
- `BURNOFF_TIER1_ACTIVE`: Set to `1` to enable Tier-1 `Grep`/`Glob` fast-path pass-through.

## License

MIT — see [LICENSE](LICENSE).
