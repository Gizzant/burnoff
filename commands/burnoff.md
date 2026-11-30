---
description: Run Burnoff diagnostics, Turn-0 startup audits, pause/bypass overrides, or PR spend digests
argument-hint: "[doctor|audit|startup|allow-once <DET-xx|slug>|snooze <DET-xx|slug>|pause [15m|1h|status|off]|bypass [--grant <substr>|-- <cmd>]|pr-cost|team-digest|init]"
---

Run Burnoff (`npx -y burnoff@2.3.0` or local `node bin/burnoff.mjs` when developing in the Burnoff repo) according to `$ARGUMENTS`:

- Empty arguments: run `burnoff doctor` and `burnoff team-digest --days 7` and summarize findings clearly.
- `doctor`: run `burnoff doctor` to verify Node/SQLite FTS5, hooks, statusLine, and warm daemon health.
- `startup` or `audit --startup`: run `burnoff audit --startup --ci` for repo-local Turn-0 rule, secret, and MCP linting (or drop `--ci` to include local machine config).
- `audit`: run `burnoff audit --limit 10` across recent local transcripts.
- `allow-once ...` or `snooze ...`: run `burnoff $ARGUMENTS` to grant/list/clear temporary overrides for interactive `ask` gates using either rule IDs (`DET-01`..`DET-04`, `DET-07`..`DET-10`, `DET-17`, `DET-20`) or human slugs (`edit-lock`, `git-output-guard`, `loop-breaker`, `edit-thrash`, `full-rewrite`, `protected-files`, `test-integrity`; add `--client claude|antigravity|both|auto` to target a harness; never bypasses `deny` hard blocks).
- `pause [15m|1h|status|off]`: temporarily soft-pause non-Ring-0 `ask` gates, read clamps, and coaches for the workspace while keeping Ring-0 `deny` / `exitCode: 2` blocks (`DET-01`, `DET-02`, `DET-20`) active.
- `bypass [--grant <substr> | -- <cmd...>]`: grant a 1-use `git-output-guard` (`DET-07`) override or execute a command directly outside hook read clamps.
- `pr-cost` or `team-digest`: run `burnoff $ARGUMENTS` to inspect AI branch cost attribution or 7-day savings telemetry.
- `init`: run `burnoff init` (defaults to `--client auto`) to install/refresh `.claude/settings.local.json` hooks, wire the terminal `statusLine`, and configure Antigravity `.agents/hooks.json` when present.

Keep the response concise and show exact command output numbers without guessing or extrapolating.
