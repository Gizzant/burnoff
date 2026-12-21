# Core Spec: Startup-Config & MCP Lint (`BO-CFG-*`, `BO-MCP-*`)

**Claim to prove:** Turn-0 configuration, rules, MCP, and sandbox posture findings are actionable, zero-false-speculation, and low-noise.

## 1. What Triggers the Audit

`burnoff audit --startup [--ci] [--strict] [--client auto|claude|antigravity|both]` inspects workspace and (outside `--ci`) user-home configs read-only:

- **Claude Code:** `.claude/settings.json`, `.claude/settings.local.json`, `~/.claude.json`, `~/.claude/settings.json`, `.mcp.json`, `CLAUDE.md`, `.claude/rules/*.md`, `.claude/agents/*.md`, `.claude/skills/*/SKILL.md`.
- **Google Antigravity:** `.agents/hooks.json`, `.agents/settings.json`, `.mcp.json`, `GEMINI.md`, `.agents/rules/*.md`, `.agents/skills/*/SKILL.md`, `~/.gemini/config/*`.

Checks include:
- **Context bloat (`BO-CFG-11`, `BO-CFG-16`, `BO-CFG-18`, `BO-CFG-25`, `BO-MCP-07..10`):** Oversized always-on rules files (including files pulled in by `@path` imports, plus the auto-memory `MEMORY.md` index), eager MCP server schemas, bloated `SKILL.md` frontmatter, missing `omitClaudeMd: true` / `excludeDefaultComponents: true` on narrow subagents.
- **Cache-busting & silent failures (`BO-CFG-01..04`, `BO-CFG-09..10`, `BO-CFG-17`, `BO-CFG-20..23`, `BO-MCP-05..06`):** Non-strict JSONC trailing commas/comments, retired model pins, volatile `SessionStart` / `listChanged` prefixes, custom gateway header stripping, >64-char MCP tool names.
- **Billing precedence (`BO-CFG-29`):** Warns when `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` is set alongside a saved Claude login, because `claude -p`, Agent SDK and scheduled runs always use the key and bill at API rates (existence check only; never reads credentials; `info` on macOS, where the login is in the Keychain; skipped for cloud providers, custom gateways, CI and `--ci`).
- **Sandbox posture (`BO-CFG-28`, non-blocking `info`):** Reports native Windows Claude Code unsandboxed state, sandbox off on macOS/Linux/Antigravity, and missing `.env` / credential `permissions.deny` rules.

## 2. Thresholds & Defaults

- **Rules bloat thresholds:** Warn above `50` discrete rules or `15,000` estimated tokens (`RULES_THRESHOLDS`).
- **Eager MCP gate (`BO-MCP-07`):** Flags `>= 3` configured MCP servers when eager loading is active (tool search disabled, custom proxy `< 2.1.304`, or ACP `--stdio` manifest `> 16,384 B`).
- **MCP tool name length (`BO-MCP-05`):** Flags `mcp__<server>__<tool>` `> 64` characters.
- **Skill frontmatter (`BO-CFG-16`):** Flags `description` `> 250` chars or overly broad triggers.

## 3. What the User Sees

- Terminal summary grouped by harness with `Reclaimable: ~N tok/turn (est.)`, exact file paths, rule IDs, and concrete remediation steps.
- In GitHub Actions (`--ci --github-annotations`), emits `::warning` / `::error` annotations on repo-local files only (`repoOnly: true`, never reading user-home files).

## 4. Escape Hatch

- Omit `--strict` in CI (`burnoff audit --startup --ci`) to run in advisory mode (`exit 0` on warnings).
- `BO-CFG-28` posture findings are always `severity: 'info'` and `blocking: false`, so they never fail `--strict` CI checks.
- Suppress specific rules or custom gateways via `.burnoff.yaml` policy where applicable.

## 5. Known Blind Spots

- **Turn-0 token savings are calibrated estimates (`CALIBRATION_MANIFEST`, `isEstimated: true`):** Built-in tool schema sizes (`artifactTool`, `chromeTools`, `mcpInstructions`) come from periodic calibration snapshots rather than live tokenizers.
- **Dynamic runtime MCP servers:** Servers injected dynamically via CLI flags (`--mcp-config`) outside settings files are only visible via session telemetry.

## 6. Measurement & Noise Budget

- **Actionability goal:** Zero speculative findings on clean/empty machines (`BUG-14` invariant); repo-only isolation in `--ci`.
- **Override / dismissal tracking:** `BO-CFG-*` and `BO-MCP-*` lints are read-only and never block interactive tool calls.
