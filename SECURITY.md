# Security Policy & Privacy Guarantees

Burnoff (`burnoff`) is a local-first token-waste circuit breaker, read clamp, prompt-cache forensics tool, and context-hygiene linter for Claude Code and Google Antigravity.

## Security & Network Model

- **Zero outbound network calls.** Burnoff makes no HTTP, HTTPS, WebSocket, telemetry, analytics, or update-check requests at install time, hook runtime, daemon runtime, or CLI audit time. (An optional standalone usage fetcher in `packages/burnoff-usage-fetch/` runs separately in CI and never shares runtime dependencies with core.)
- **Zero runtime npm dependencies.** `package.json` declares `"dependencies": {}` and relies exclusively on built-in Node.js modules (`node:fs`, `node:path`, `node:sqlite`, `node:net`, `node:crypto`, `node:child_process`).
- **Opt-in accident backstop (`guards.safety: "off"` default | `"on"`).** Destructive shell/Git commands (`DET-01`), secret & credential boundaries (`DET-02` for `.env`, PEM/SSH keys, token dumps), and subagent scope limits (`DET-20`) are disabled for shell/file safety by default (`legacy "auto" is deprecated and treated as "off"`). Enable the safety backstop via `burnoff init --safety` or `guards.safety: "on"` in `.burnoff.yaml`; when enabled, denies cannot be silently snoozed via `burnoff pause` or `burnoff allow`, and pair with dedicated guards like `dcg` or `cc-safety-net` for defense in depth. Concurrent subagent scope-lock conflicts (`DET-20`) default to `ask` (overridable via `burnoff allow DET-20` or `burnoff pause`, or denied via `guards.scopeLockStrictDeny: true`). `BO-CFG-28` (`burnoff audit --startup`) checks OS sandbox posture. **Threat-model scope:** `DET-01`/`DET-02` are deterministic static command/path patterns designed to catch agent accidents and common shell wrappers, not adversaries. Out of scope: base64/`eval` decoding of opaque data and interpreters (e.g. Python/Node) deleting files or reading secrets via library calls. Pair Burnoff with your client's OS sandbox for security isolation.

## Local Filesystem Paths

Burnoff only reads or writes local workspace and user-home files inside explicit client/state locations:

| Purpose | Local Path | Mode / Notes |
| --- | --- | --- |
| Workspace hook wiring (Claude) | `.claude/settings.local.json` | Read-write; git-excluded via `.git/info/exclude` (never `settings.json`) |
| Global hook wiring (Claude `--global`) | `~/.claude/settings.json` | Read-write (`--global` only); only modified when `--global` is passed |
| Workspace hook wiring (Antigravity) | `.agents/hooks.json` | Read-write; git-excluded via `.git/info/exclude` |
| Global hook wiring (Antigravity `--global`) | `~/.gemini/config/hooks.json` | Read-write (`--global` only); only modified when `--global` is passed |
| Repo policy (optional) | `.burnoff.yaml` | Read-only team policy overrides |
| Local savings ledger | `~/.burnoff/ledger/burnoff_ledger.jsonl` | Read-write (`0600`, plus `.dedupe.json`); rotated via `burnoff doctor --gc` |
| SQLite FTS5 tool log index | `~/.burnoff/cache/tool_logs_fts5.db` | Read-write (`0600`); 30-day TTL & `burnoff doctor --gc` prune |
| GC watermark | `~/.burnoff/cache/burnoff_last_gc.json` | Read-write (`0600`); last garbage-collection timestamp |
| Compaction restoration baton | `~/.burnoff/state/<hash>/baton_<sid>.json` | Read-write (`0600`, max 3,584 B, 24h expiry, consumed on SessionStart) |
| Breaker & pause/snooze state | `<repo>/.claude/cache/burnoff_breaker_state_<sid>.json` | Read-write (`0600`, git-excluded); reaped via `burnoff doctor --gc` |
| Bounded-read interval snapshots | `<repo>/.claude/cache/read_snapshots_<sid>.json` | Read-write (`0600`, git-excluded); 30m / 15-turn expiry |
| Scrubbed tool-output copies | `<repo>/.claude/cache/artifacts/` | Read-write; full credential-scrubbed copies (200 files / 50 MB cap, LRU-pruned, git-excluded) |
| Concurrent subagent scope locks | `<repo>/.claude/locks/active_scopes.json` | Read-write (`DET-20`); 120s TTL, released on PostToolUse / PostToolUseFailure / SubagentStop / PermissionDenied / Stop |
| Workspace snooze & pause state | `<repo>/.claude/cache/burnoff_snoozes.json` | Read-write (`0600`, git-excluded; Antigravity copy in `~/.burnoff/state/<hash>/burnoff_snoozes.json`) |
| Incremental transcript parse index | `~/.burnoff/cache/*.idx.json` | Read-write (`0600`); TTL-pruned & LRU-capped (100 max) by `burnoff doctor --gc` |
| Antigravity workspace state | `~/.burnoff/state/<hash>/` | Read-write (`0600`): `burnoff_breaker_state_*`, `read_snapshots_*`, `active_scopes.json`, `burnoff_snoozes.json` |
| Local rule-fire log | `~/.burnoff/state/<hash>/fires.jsonl` | Read-write (`0600`); 512 KB rotation to `fires.1.jsonl`, 30-day prune (`guards.fireLog: "off"` to disable); target commands scrubbed & capped at 120 chars |
| Suppressed diagnostics log | `~/.burnoff/diagnostics.jsonl` | Read-write (`0600`); 256 KB rotation to `diagnostics.1.jsonl`; records non-benign fail-open errors (plus `ENOENT`/`EEXIST` when `BURNOFF_DEBUG=1`) |
| Warm IPC daemon socket | `~/.burnoff/run/*.sock` | Enabled by default (`BURNOFF_AUTO_DAEMON=0` opt-out); `/tmp/bo-*.sock` (`0600`) or `\\.\pipe\burnoff-*`, 15m idle reap |
| Warm daemon PID & spawn lock | `~/.burnoff/run/daemon-*.pid` | Read-write (`0600`, plus `daemon-spawn-*.lock`); cleaned up on daemon exit |
| Space-free Antigravity hook shim | `~/.burnoff/bin/hook-shim.mjs` | Read-write when package path contains spaces (or `.burnoff/hook-shim.mjs`); removed on `uninstall` |
| Zero-secret CI PR summary | `.burnoff-ci/pr-summary.json` | Written only via `burnoff pr-cost --write-summary` for ephemeral CI runners |
| Opt-in hook debug trace | `BURNOFF_HOOK_TRACE_PATH` | Write-only local JSONL hook trace when `BURNOFF_HOOK_TRACE_PATH` is explicitly set |
| Read-only Claude Code transcripts | `~/.claude/projects/**/*.jsonl` | Read-only during `preview`, `audit`, and `pr-cost` |
| Read-only Antigravity transcripts/DBs | `~/.gemini/antigravity/` | Read-only during `preview`, `audit`, and `pr-cost` |

> During bare `npx burnoff` (or `burnoff preview`), Burnoff runs strictly read-only and writes **zero** files, index caches, or directories.

## Credential & Path Scrubbing

- `burnoff export` and `burnoff pr-cost` scrub user home directory paths before emitting JSON or markdown reports so local usernames and home paths do not leak into CI artifacts.
- `burnoff audit --startup` (`BO-CFG-*`) detects plaintext secrets committed to `.claude/settings.local.json` or MCP configurations and checks that `.claude/settings.local.json` is git-ignored.

## Reporting a Vulnerability

If you discover an accident-backstop bypass (e.g., an unhandled destructive shell command pattern or secret read vector) or another security issue:

1. **Do not** open a public issue with exploit payloads against live credentials.
2. Report privately via [GitHub Security Advisories](https://github.com/Gizzant/burnoff/security/advisories/new) on `Gizzant/burnoff`.
3. Include minimal reproduction steps (harness/OS, tool input payload, expected vs actual hook verdict).
