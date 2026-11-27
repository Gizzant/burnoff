# Burnoff

**Burnoff CI — Infracost-style AI spend gates, Turn-0 config linting, deterministic circuit breakers, and bounded file-read guards for Claude Code and Google Antigravity teams.**

Burnoff gives engineering teams deterministic local guardrails and enforceable pull-request cost governance for **Claude Code** and **Google Antigravity** (2.0 CLI/App & IDE) — stopping runaway failure loops, blocking destructive shell commands and credential leaks, bounding oversized file reads, linting Turn-0 startup bloat, and gating PR AI spend in GitHub Actions.

## Why Burnoff?

- **Infracost-Style PR Spend Gates:** Correlates branch commits to Claude Code and Google Antigravity session spend, optionally reconciles against provider billing exports (`--provider-usage`), and enforces `.burnoff.yaml` budgets in GitHub Actions without touching shared `.claude/settings.json`.
- **Turn-0 Startup Config Linter:** Audits `.mcp.json`, Claude Code settings, `.agents/mcp_config.json`, `GEMINI.md`/`AGENTS.md`/`.agents/rules/*.md`, and tool bloat before a session starts, flagging reclaimable per-turn prompt overhead and misconfigurations.
- **Deterministic Runaway Loop Breaker:** Halts repeating tool or command failure loops after 3 consecutive identical failures using cross-process state locking, exempting read-only recovery steps and resetting cleanly on success or `git stash`.
- **Destructive Shell & Credential Guards:** Blocks high-risk shell/git commands (`git push --force`, `--no-verify`, `rm -rf`) and sensitive credential/env reads (allowing `.env.example` templates), while routing reversible resets through interactive confirmation.
- **Bounded File-Read & CLI Output Guards:** Clamps oversized non-code reads (`250 lines / 16 KB`), skips overlapping re-reads, leaves active source files unclamped, and archives verbose test/build stdout into local SQLite FTS5 (`burnoff search`) while preserving critical failure lines on Claude Code.

## Requirements & Scope

- **Supported Agents:** **Claude Code** and **Google Antigravity** (2.0 CLI/App & IDE v1).
- **Runtime:** **Node.js `>=20.19.0`** (`Node.js >=22.13.0` recommended for built-in `node:sqlite` FTS5 indexing; older supported Node.js versions automatically run in atomic JSONL fallback mode).
- **Dependencies:** **Zero runtime npm dependencies.**

### Client Capability Matrix

| Capability | Claude Code | Google Antigravity |
| :--- | :---: | :---: |
| **DET-01 / 02 / 03** (Shell, secret & protected-file guards) | Yes | Yes (`decision: deny \| ask`) |
| **DET-04** (Runaway loop breaker) | Yes (`PostToolUse` / `PostToolUseFailure`) | Yes (`PostToolUse.error`) |
| **DET-06** (Bounded file-read clamp & overlap trim) | Yes (`updatedInput`) | Yes (`overwrite: { StartLine, EndLine }`) |
| **DET-20** (Scope locks & quota hard brakes) | Yes | Yes (`~/.burnoff/state/<wshash>/`) |
| **`PostToolUse` context compression & 4k offload** | **Yes** | **No** (Claude Code only; Antigravity `PostToolUse` returns `{}`) |
| **Turn-0 startup audit (`burnoff audit --startup`)** | Yes | Yes (`GEMINI.md`, `AGENTS.md`, `.agents/`) |
| **FinOps (`audit`, `pr-cost`, `ci-gate`)** | Yes | Yes (Gemini rate cards & `transcript.jsonl`) |

## Quickstart

Install Burnoff in your project (or globally), preview changes, wire Claude Code or Google Antigravity hooks, and run your Turn-0 health & startup audit:

```bash
npm i -D burnoff
npx burnoff init --dry-run
npx burnoff init                              # Claude Code (.claude/settings.local.json)
npx burnoff init --client antigravity         # Google Antigravity (.agents/hooks.json)
npx burnoff init --client antigravity --global # Global (~/.gemini/config/hooks.json)
npx burnoff init --client both                # Wire both clients
npx burnoff audit --startup
npx burnoff doctor
```

Remove hooks cleanly at any time:

```bash
npx burnoff uninstall
npx burnoff uninstall --client antigravity [--global]
```

## Verified `v1.1.0` Output Samples

### 1. Turn-0 Startup Config Audit (`burnoff audit --startup`)

```text
Burnoff Claude Code Turn-0 Startup Audit | Findings: 2 | Reclaimable: ~14,500 tok/turn (est.) (~$1.01/wk)
  - MCP startup tax: 0 tok/turn (deferred loading active)
  - [pass] Chrome default disabled (or actively used)
  - [warn] Artifact built-in tool active (cli, 0 calls in 7d, ~8500 tok/turn est.)
    Note: Setting enableArtifact: false in settings.json is a one-way global lock and cannot be re-enabled per session with --settings.
    Fix (never use): Set "enableArtifact": false in ~/.claude/settings.json (permanent one-way global lock).
    Fix (occasional): Leave "enableArtifact" unset and run terminal coding with: claude --disallowedTools Artifact
  - [warn] Bundled skills/workflows enabled (~6000 tok/turn est.)
    Fix: Set "disableBundledSkills": true and "disableWorkflows": true in ~/.claude/settings.json (or pass per-session: claude --settings '{"disableBundledSkills":true,"disableWorkflows":true}').
  - Rules [pass]: 1 file(s), 1 discrete rules, ~13 est. tokens
```

### 2. Deterministic Secret & Destructive Guard Block (`PreToolUse` exit `2`)

```text
$ echo '{"session_id":"smoke-1","tool_name":"Bash","tool_input":{"command":"cat .env;echo ok"}}' | npx burnoff-pretool
[Burnoff DET-02 Secret & Credential Boundary] Access to sensitive credential path ".env" is blocked. (.env.example / .env.sample are permitted.)
# exits with code 2 before execution
```

### 3. PR Cost Attribution & CI Budget Gate (`pr-cost` + `ci-gate --strict`)

```markdown
### Burnoff PR Token & Cost Attribution (`HEAD~1..HEAD`)

| Metric | Value |
| :--- | :--- |
| **Commits / Files Changed** | `1` commits · `1` files (`+1 / -0`) |
| **Total Attributed Tokens** | `0.0k` |
| **Cache Hit Rate** | `0%` |
| **Estimated PR AI Cost** | `$0.0000` (`$0.0000 / 100 LOC`) |
| **Preventable Waste Ratio** | `0%` (`0.0k` tok) |
| **Estimated Saved USD** | `$0.0172` |
| **Ring-0 Violations** | `1` |

### Burnoff CI / PR Token-Budget Gate: **FAIL** (`mode: enforce`)

| Check | Actual | Limit | Status |
| :--- | :---: | :---: | :---: |
| `MAX_PR_COST_USD` | `$0.0000` | `<=$15.00` | **PASS** |
| `MAX_PR_TOKENS` | `0` | `<=1,500,000` | **PASS** |
| `MIN_CACHE_HIT_PCT` | `0%` | `>=50%` | **PASS** |
| `MAX_WASTE_RATIO_PCT` | `0%` | `<=35%` | **PASS** |
| `MAX_RING0_VIOLATIONS` | `1` | `<=0` | **FAIL** |

#### Notices

- **MISSING_TRANSCRIPTS**: No Claude Code session transcripts matched this PR window (0 tokens attributed). Upload .burnoff-ci/provider-usage.json or session transcripts, or set failOnMissingTranscripts: true to enforce.
```

## Local-Only Trust & Privacy

Burnoff runs 100% locally via Claude Code hook subprocesses and local CLI commands:

- **Zero outbound network calls & zero proxy/MITM:** Your prompts, source code, and credentials never leave your machine.
- **Exact paths touched:**
  - `~/.burnoff/` (or `$BURNOFF_HOME`): savings ledger, loop-breaker state, read-interval snapshots, FTS5/fallback CLI log archive, and optional local warm daemon socket/pipe.
  - `.claude/settings.local.json`: repo-local hook wiring only (never modifies shared `.claude/settings.json`).
  - `.git/info/exclude`: ignores `.claude/settings.local.json` privately so `git status` stays spotless without touching `.gitignore`.

## CLI Commands

| Command | Purpose |
| :--- | :--- |
| `burnoff init [--dry-run]` | Wire `PreToolUse` and `PostToolUse` hooks in `.claude/settings.local.json` and update `.git/info/exclude`. |
| `burnoff uninstall [--dry-run]` | Remove Burnoff hooks and `.git/info/exclude` block. |
| `burnoff doctor [--gc] [--json]` | Inspect Node/SQLite FTS5, `.burnoff.yaml`, hook wiring, warm daemon, ledger, and prune >14d caches with `--gc`. |
| `burnoff audit --startup [--json]` | Run the Turn-0 startup config linter across `.mcp.json`, Claude Code settings, and rule files. |
| `burnoff audit [--session <file>] [--json]` | Parse Claude Code JSONL transcripts (`~/.claude/projects/`) and report per-session cost, cache hit %, and >200k-cliff turns. |
| `burnoff pr-cost [--base main] [--provider-usage file.json]` | Correlate `git log <base>..HEAD` commits with session spend and output Markdown or `burnoff-pr-attribution/v1` JSON. |
| `burnoff ci-gate --input pr-cost.json [--strict] [--github-annotations]` | Enforce `.burnoff.yaml` `ciBudgetGate` thresholds (`MAX_PR_COST_USD`, `MAX_PR_TOKENS`, `MIN_CACHE_HIT_PCT`, `MAX_WASTE_RATIO_PCT`, `MAX_RING0_VIOLATIONS`). |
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
  failOnMissingTranscripts: false
```

## GitHub Actions PR Gate

See [`.github/workflows/burnoff-pr-gate.yml`](.github/workflows/burnoff-pr-gate.yml) for a SHA-pinned, least-privilege (`permissions: contents: read`) workflow built for `burnoff@1.2.0`:

- Runs `npx -y burnoff@1.2.0 pr-cost` (automatically passing `--provider-usage .burnoff-ci/provider-usage.json` when present) to produce `.burnoff-ci/pr-cost.json` and `.burnoff-ci/pr-cost.md`.
- Runs `npx -y burnoff@1.2.0 ci-gate --input .burnoff-ci/pr-cost.json --strict --github-annotations`.
- Appends the Markdown breakdown to `$GITHUB_STEP_SUMMARY` and posts non-fork PR summary comments.

## Burnoff Team Cloud (Waitlist)

Need organization-wide AI spend governance across repositories without syncing local developer transcripts into CI artifacts?

- **Pricing:** `$19 / active AI-committing dev / mo` (10-seat minimum = `$190/mo` floor).
- **Org-Wide Governance:** Centralized `.burnoff.yaml` policy enforcement and branch-protection status checks across all repositories.
- **Provider Billing Reconciliation:** Automated Anthropic Admin API, AWS Bedrock, and Google Vertex AI invoice reconciliation against PR attribution.
- **Executive Reporting:** Scheduled Slack weekly Engineering Manager digests (`team-digest`) and cache-efficiency alerts.

Open an issue titled `[Waitlist] Burnoff Team Cloud` in the repository to request early access.

## Environment Variables

- `BURNOFF_HOME`: Override `~/.burnoff/` state directory.
- `BURNOFF_IPC_PATH`: Override daemon named pipe / Unix domain socket path.
- `BURNOFF_PRETOOL_FAIL_MODE`: Set to `closed` to fail-closed on internal hook faults (guard `exitCode: 2` blocks always fail-closed).
- `BURNOFF_POST_OUTPUT_MODE`: Override `PostToolUse` output mode (`auto`, `updatedToolOutput`, `additionalContext`).
- `BURNOFF_TIER1_ACTIVE`: Set to `1` to enable Tier-1 `Grep`/`Glob` fast-path pass-through.

## License

MIT — see [LICENSE](LICENSE).
