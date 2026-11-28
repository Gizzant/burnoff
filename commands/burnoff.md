---
description: Run Burnoff diagnostics, Turn-0 startup audits, ask-gate overrides, or PR spend digests
argument-hint: "[doctor|audit|startup|allow-once <DET-xx>|snooze <DET-xx>|pr-cost|team-digest|init]"
---

Run Burnoff (`npx -y burnoff@2.0.0` or local `node bin/burnoff.mjs` when developing in the Burnoff repo) according to `$ARGUMENTS`:

- Empty arguments: run `burnoff doctor` and `burnoff team-digest --days 7` and summarize findings clearly.
- `doctor`: run `burnoff doctor` to verify Node/SQLite FTS5, hooks, and warm daemon health.
- `startup` or `audit --startup`: run `burnoff audit --startup --ci` for repo-local Turn-0 rule, secret, and MCP linting (or drop `--ci` to include local machine config).
- `audit`: run `burnoff audit --limit 10` across recent local transcripts.
- `allow-once ...` or `snooze ...`: run `burnoff $ARGUMENTS` to grant/list/clear temporary overrides for interactive `ask` gates (`DET-01`..`DET-04`, `DET-07`..`DET-10`, `DET-17`; add `--client claude|antigravity|both|auto` to target a harness; never bypasses `deny` hard blocks).
- `pr-cost` or `team-digest`: run `burnoff $ARGUMENTS` to inspect AI branch cost attribution or 7-day savings telemetry.
- `init`: run `burnoff init --client claude` to install/refresh `.claude/settings.local.json` hooks deterministically.

Keep the response concise and show exact command output numbers without guessing or extrapolating.
