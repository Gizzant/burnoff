# Burnoff Claude Code Plugin & Status Line

Burnoff ships a lightweight Claude Code plugin manifest (`.claude-plugin/plugin.json`), the `/burnoff` slash command (`commands/burnoff.md`), and a zero-dependency status-line snippet (`scripts/burnoff-statusline.mjs`).

## 1. Install Deterministic Hooks

Run the CLI installer in your repository (or pass `--global` for user-wide defaults):

```bash
npx -y burnoff@1.4.0 init --client claude
```

Why hooks are installed via `burnoff init` instead of a static hook file:

- `burnoff init` resolves node paths cleanly across Windows, macOS, and Linux and configures `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `SessionStart`, and `PreCompact`.
- Verify installation anytime with:

```bash
npx -y burnoff@1.4.0 doctor
```

## 2. Enable `/burnoff` Slash Command

Load the plugin directory when testing locally:

```bash
claude --plugin-dir /path/to/burnoff
```

Or copy `commands/burnoff.md` into your project's `.claude/commands/` folder so team members get `/burnoff` automatically:

- `/burnoff` — run `doctor` + `team-digest --days 7`
- `/burnoff startup` — run Turn-0 repo-local linter (`audit --startup --ci`)
- `/burnoff allow-once DET-03 --scope deploy.yml` — grant a single-use `ask` override
- `/burnoff pr-cost` — inspect branch spend attribution

## 3. Add Status-Line Telemetry Snippet

Add a `"statusLine"` entry to `.claude/settings.local.json` or `~/.claude/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "node /abs/path/to/burnoff/scripts/burnoff-statusline.mjs"
  }
}
```

Example terminal output (`<50 ms`, zero network calls, fail-silent):

```text
burnoff | saved: 14.2k tok ($0.04) | guards: 2 | ctx: 38%
```

## 4. Temporary Overrides for `ask` Prompts

When interactive `ask` gates pause an intentional edit or command (`DET-01`, `DET-02`, `DET-03`, or `DET-04`), grant a scoped single-use or timed snooze from your terminal:

```bash
npx -y burnoff@1.4.0 allow-once DET-03 --scope deploy.yml
npx -y burnoff@1.4.0 snooze DET-04 --minutes 15
npx -y burnoff@1.4.0 allow-once --list
npx -y burnoff@1.4.0 allow-once --clear
```

Security invariant: `allow-once` and `snooze` apply **only** to `ask` decisions. Ring-0 `deny` / `exitCode: 2` hard blocks (`git push --force`, `.env`/credential reads, strict-mode blocks) are never bypassed.
