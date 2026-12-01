# Burnoff Claude Code Plugin & Status Line

Burnoff ships a lightweight Claude Code plugin manifest (`.claude-plugin/plugin.json`), the `/burnoff` slash command (`commands/burnoff.md`), and a zero-dependency fail-silent status-line renderer (`scripts/burnoff-statusline.mjs`).

## 1. Install Deterministic Hooks & Status Line

Run the CLI installer in your repository (or pass `--global` for user-wide defaults):

```bash
npm i -g burnoff && burnoff init --client claude
```

> **Bundled Plugin Defaults & `PreSkillShellCommand` (`>= 2.1.332`):** The bundled plugin manifest (`hooks/hooks.json`) wires the 6 default core hooks (`PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `SessionStart`, `PreCompact`, `SubagentStop`) for universal compatibility across Claude Code releases. When installing via `burnoff init`, Burnoff checks your installed Claude Code version and additionally enables `PreSkillShellCommand` automatically on Claude Code `>= 2.1.332` (omitting it on `< 2.1.332` to avoid unknown-hook startup dialogs).

Pass `--no-statusline` if you prefer to keep your terminal footer untouched. When no custom `"statusLine"` already exists in `.claude/settings.local.json` (or `~/.claude/settings.json` for `--global`), `burnoff init` auto-wires `scripts/burnoff-statusline.mjs` alongside the core hooks (`PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `SessionStart`, `PreCompact`, `SubagentStop`), plus opt-in `PreSkillShellCommand` on Claude Code `>= 2.1.332`. Existing custom user `statusLine` entries are never overwritten or deleted on `uninstall`.

Verify installation anytime with:

```bash
npx burnoff doctor
```

## 2. Enable `/burnoff` Slash Command

Load the plugin directory when testing locally:

```bash
claude --plugin-dir /path/to/burnoff
```

Or copy `commands/burnoff.md` into your project's `.claude/commands/` folder so team members get `/burnoff` automatically:

- `/burnoff` — run `doctor` + `team-digest --days 7`
- `/burnoff startup` — run Turn-0 repo-local linter (`audit --startup --ci`)
- `/burnoff pause 15m` — soft-pause ask gates & read clamps for 15 minutes (Ring-0 denies stay active)
- `/burnoff allow DET-03 --scope deploy.yml` — grant a single-use `ask` override (`--ttl 15m` for timed, or `allow -- <cmd>` to run outside clamps; aliases: `allow-once`, `snooze`, `bypass`)
- `/burnoff pr-cost` — inspect branch spend attribution

## 3. Status-Line Telemetry Output

`scripts/burnoff-statusline.mjs` renders in `<50 ms` locally with zero network calls and fail-silent stdin parsing:

```text
burnoff | 7d saved: 14.2k tok | guards: 2 | ctx: 38%
```

- Sub-`$0.10` estimated savings suppress the `($0.XX)` badge to reduce noise; once `7d saved >= $0.10`, the formatted USD amount renders automatically: `7d saved: 34.2k tok ($0.14)`.
- When `burnoff pause <duration>` is active, a live countdown badge renders at the end: `| PAUSED 15m`.
- Optional live telemetry segments appear automatically when supplied by the host or local breaker snapshot: `ctx:`, `hit:`, `clamp:`, `cliff:`, `sess:`, `ttft:`, `tok/s`, `ttl:`, `mcp: idle`, `tpm:`, `hint: /clear`, and `think:`.

## 4. Temporary Overrides (`pause` & `allow`)

Pause non-blocking friction gates (`ask` prompts and `DET-06` read clamps) across your workspace, or issue a targeted `DET-*` override / direct command execution via `allow` (legacy aliases `allow-once`, `snooze`, and `bypass` remain supported):

```bash
npx burnoff pause 15m
npx burnoff pause status
npx burnoff pause off

npx burnoff allow DET-03 --scope deploy.yml
npx burnoff allow DET-04 --ttl 15m
npx burnoff allow --grant huge.log
npx burnoff allow -- npm test
npx burnoff allow --list
npx burnoff allow --clear
```

Security invariant: `pause`, `allow`, and legacy aliases (`allow-once`, `snooze`, `bypass`) never weaken Ring-0 `deny` / `exitCode: 2` hard blocks (`git push --force`, `--no-verify`, `rm -rf`, `.env`/credential reads, or `strict`-mode blocks).
