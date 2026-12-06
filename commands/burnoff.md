---
description: Run Burnoff diagnostics, Turn-0 startup audits, pause/allow overrides, or PR spend digests
argument-hint: "[doctor|audit|startup|mode [off|coach|auto|status]|tips [--session <id>] [--json]|report [--latest]|pause [15m|1h|status|off]|allow <DET-xx|slug> [--ttl 15m]|pr-cost|team-digest|init]"
---

Run Burnoff (`npx -y burnoff@2.5.0` or local `node bin/burnoff.mjs` when developing in the Burnoff repo) according to `$ARGUMENTS`:

- Empty arguments: run `burnoff doctor` and `burnoff team-digest --days 7` and summarize findings clearly.
- `doctor`: run `burnoff doctor` to verify Node/SQLite FTS5, hooks, statusLine, and warm daemon health.
- `startup` or `audit --startup`: run `burnoff audit --startup --ci` for repo-local Turn-0 rule, secret, and MCP linting (or drop `--ci` to include local machine config).
- `audit`: run `burnoff audit --limit 10` across recent local transcripts.
- `mode [off|coach|auto|status]`: inspect or set the workspace Burnoff enforcement mode (`off` passive telemetry, `coach` advisories + `wouldHave`, `auto` full enforcement).
- `tips [--session <id>] [--json]`: list Coach tips from this workspace in plain words, newest first, with token estimates.
- `report [<transcript>|--session <id>|--latest]`: generate a self-contained local HTML context carry-cost report (`--json`, `--out <file>`, `--anonymize`, `--open`).
- `pause [15m|1h|status|off]`: temporarily soft-pause non-Ring-0 `ask` gates, read clamps, and coaches for the workspace while keeping Ring-0 `deny` / `exitCode: 2` blocks (`DET-01`, `DET-02`, `DET-20`) active.
- `allow ...` (aliases: `allow-once`, `snooze`, `bypass`): run `burnoff $ARGUMENTS` to grant/list/clear scoped overrides for interactive `ask` gates using either rule IDs (`DET-01`..`DET-04`, `DET-07`..`DET-10`, `DET-17`, `DET-20`) or human slugs (`edit-lock`, `git-output-guard`, `loop-breaker`, `edit-thrash`, `full-rewrite`, `protected-files`, `test-integrity`), add `--ttl 15m` for a timed grant, use `--grant <substr>` for a 1-use `DET-07` override, or run `burnoff allow -- <cmd...>` directly outside hook read clamps (add `--client claude|antigravity|both|auto` to target a harness; never bypasses `deny` hard blocks).
- `pr-cost` or `team-digest`: run `burnoff $ARGUMENTS` to inspect AI branch cost attribution or 7-day savings telemetry.
- `init`: run `burnoff init` (defaults to `--client auto`) to install/refresh `.claude/settings.local.json` hooks, wire the terminal `statusLine`, and configure Antigravity `.agents/hooks.json` when present.

Keep the response concise and show exact command output numbers without guessing or extrapolating.
