# Security Policy & Privacy Guarantees

Burnoff (`burnoff`) is a local-first safety firewall, circuit breaker, and context-hygiene linter for Claude Code and Google Antigravity.

## Security & Network Model

- **Zero outbound network calls.** Burnoff makes no HTTP, HTTPS, WebSocket, telemetry, analytics, or update-check requests at install time, hook runtime, daemon runtime, or CLI audit time.
- **Zero runtime npm dependencies.** `package.json` declares `"dependencies": {}` and relies exclusively on built-in Node.js modules (`node:fs`, `node:path`, `node:sqlite`, `node:net`, `node:crypto`, `node:child_process`).
- **Ring-0 fail-closed protections.** Hard blocks for destructive shell/Git commands (`DET-01`), secret & credential boundaries (`DET-02` for `.env`, PEM/SSH keys, token dumps), and concurrent multi-agent write locks (`DET-20`) are never bypassed by `burnoff pause`, `burnoff allow-once`, `burnoff snooze`, or `burnoff bypass --grant`.

## Local Filesystem Paths

Burnoff only reads or writes local workspace and user-home files inside explicit client/state locations:

| Purpose | Local Path | Mode / Notes |
| --- | --- | --- |
| Workspace hook wiring (Claude) | `.claude/settings.local.json` | Git-excluded via `.git/info/exclude` (never `settings.json`) |
| Global hook wiring (Claude `--global`) | `~/.claude/settings.json` | Only touched when `--global` is explicitly passed |
| Hook wiring (Antigravity) | `.agents/hooks.json` or `~/.gemini/config/hooks.json` | Selected by `--client` / `--global` |
| Repo policy (optional) | `.burnoff.yaml` | Read-only policy overrides |
| Runtime breaker, read-clamp, snooze & pause state | `<repo>/.burnoff/` or `~/.burnoff/` | POSIX directories `0700`, files `0600`, atomic temp+rename writes |
| Warm local IPC daemon | Workspace-hashed named pipe (`\\.\pipe\burnoff-*` on Windows) or UDS (`0600` on POSIX) | Localhost/UID only, idle-reaped after 15m |
| Read-only transcript & config audits | `~/.claude/projects/**/*.jsonl`, `~/.gemini/antigravity/` | Opened read-only during `audit` and bare `burnoff` preview |

> During bare `npx burnoff` (or `burnoff preview`), Burnoff runs strictly read-only and writes **zero** files, index caches, or directories.

## Credential & Path Scrubbing

- `burnoff export` and `burnoff pr-cost` scrub user home directory paths before emitting JSON or markdown reports so local usernames and home paths do not leak into CI artifacts.
- `burnoff audit --startup` (`BO-CFG-*`) detects plaintext secrets committed to `.claude/settings.local.json` or MCP configurations and checks that `.claude/settings.local.json` is git-ignored.

## Reporting a Vulnerability

If you discover a Ring-0 bypass (e.g., an unhandled destructive shell command pattern or secret read vector) or another security issue:

1. **Do not** open a public issue with exploit payloads against live credentials.
2. Report privately via [GitHub Security Advisories](https://github.com/Gizzant/burnoff/security/advisories/new) on `Gizzant/burnoff`.
3. Include minimal reproduction steps (harness/OS, tool input payload, expected vs actual hook verdict).
