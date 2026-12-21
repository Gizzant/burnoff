# Burnoff Ideas Parking Lot

New ideas go here instead of `main`. Review once per milestone against one filter:
**"Does this make the wedge better for a real user this month?"**

| Date | Idea | Why Parked | Revisit At |
| :--- | :--- | :--- | :--- |
| 2026-12-02 | Rust / native IPC hook shim for sub-15 ms cold start | Scope freeze during Stable 2.4; warm Node daemon covers active sessions | Milestone 2 |
| 2026-12-02 | Codex CLI, Cursor, and Gemini CLI harness adapters | Outside Claude Code / Antigravity core stability focus | Milestone 2 |
| 2026-12-02 | External multi-user real-session telemetry corpus intake | Blocked on Stable 2.4 reliability and first outside users | Milestone 2 |
| 2026-12-21 | Advisory when a recurring `CronCreate` interval exceeds the cache TTL on a large context (full cache re-write per firing) | New rule, medium effort, one reporter (anthropics/claude-code#113599) | More reports, or a scheduled-task user asks |
| 2026-12-21 | Advisory after ~5 image reads in the main session (suggest delegating visual checks to a subagent) | New rule; Reddit-sourced; cost lands on cache expiry, not every turn | Milestone 2 |
| 2026-12-21 | Advisory for `Grep` tool calls in content mode over lockfiles, `dist/`, `build/` or minified bundles | Never live-tested whether `Read(...)` deny rules also restrict `Grep` | After that live test |
| 2026-12-21 | Opt-in `UserPromptSubmit` block for accidental huge pastes (~200K+ characters) | One anecdote; blocking discards the prompt | Milestone 2 |
| 2026-12-21 | Startup lint for ALL-CAPS emphasis, "think hard" and "keep going" phrasing in `CLAUDE.md` / rules | Steering quality, not token waste; outside the wedge | Milestone 2 |
| 2026-12-21 | Warn on skill / command / agent frontmatter over 64 KB; drop the `/effort` hint when `lockedEffortLevel` is set | Very rare in practice | If a user reports it |
| 2026-12-21 | `BO-GW-01` upgrade hint for gateway resume cache loss on Claude Code < 2.1.346 | Narrow and version-bound | Drop if no report by Milestone 2 |
| 2026-12-21 | Startup check for project hooks that run large or `.github/` scripts (AI-Hulud style supply-chain worm) | Roadmap defers safety firewalls to `dcg` / `cc-safety-net` | Milestone 2, first to reconsider |
