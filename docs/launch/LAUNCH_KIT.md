# Burnoff `v2.0.0` Launch Kit (Drafts — Not Yet Posted)

> All items below are pre-staged drafts for user review and manual publishing after `npm publish` / `git push`.

---

## 1. Show HN Draft

**Title:**
`Show HN: Burnoff – Zero-dep local safety & token firewall for Claude Code (<15ms hooks)`

**Maker Comment:**
Hey HN — I built Burnoff (`Gizzant/burnoff`, MIT, 0 npm dependencies) after watching AI coding agents repeatedly read 800-line log files into warm context, burn tokens retrying the exact same failing test 5 times, and occasionally try to `cat .env` or `git push --force`.

Most tools in this space either sit behind an HTTPS proxy or only summarize CLI stdout. Burnoff installs natively into Claude Code (`PreToolUse` / `PostToolUse` / `SessionStart`, plus experimental Google Antigravity CLI support) with zero network calls and zero MITM:

1. **Preview in 3s without installing anything:** `npx burnoff` scans local session transcripts strictly read-only and prints where tokens actually leaked over the last 7 days.
2. **Sub-15 ms warm local IPC daemon:** `SessionStart` spawns a workspace-scoped local pipe/socket daemon (`p50 ~8 ms`) with a 15-minute idle timeout, falling back to cold hooks cleanly.
3. **Ring-0 hard blocks + bounded `Read` clamps (`DET-01`..`20`):** Blocks `.env`/credential reads and destructive git/rm commands (`exit 2`), clamps non-code file reads to `<=250 lines / 16 KB` via `updatedInput`, offloads huge test outputs into local SQLite FTS5, and breaks 3x identical failure loops.
4. **Pause without disabling safety:** `burnoff pause 15m` silences interactive ask gates & clamps while keeping Ring-0 secret/destructive denials armed.

Repo: https://github.com/Gizzant/burnoff (benchmark reproduction script at `scripts/bench-savings.mjs`). Happy to answer questions about Claude Code hook contracts, prompt-cache math, or cross-OS named pipes in zero-dep Node!

---

## 2. `r/ClaudeCode` Post Draft

**Title:**
`I built a 0-dependency MIT local safety & token firewall for Claude Code — 3s read-only audit + <15ms hooks`

**Body:**
If you've ever watched Claude Code read a 70 KB log file repeatedly, loop 4 times on the same broken test, or load `>16 KB` of eager MCP schemas on turn 0, I put together **Burnoff (`v2.0.0`)** to stop it locally.

Try the read-only 7-day audit first without editing `.claude/` or installing any dependencies:
```bash
npx burnoff
```

If it catches real waste, wire hooks + a compact footer (`burnoff | 7d saved: ...`) in one command:
```bash
npx burnoff init
```

- Keeps `git status` completely clean (`.claude/settings.local.json` excluded via `.git/info/exclude`)
- Hard-blocks `.env` reads and `git push --force` (`DET-01`/`DET-02`) even if you run `burnoff pause 15m`
- Cleanly removes itself with `npx burnoff uninstall`

Feedback on noise levels or default rules is super welcome (`det09Action` & verbose prompt coaches are now quiet by default in `v2.0.0`).

---

## 3. 12-Second X / Twitter Video Script (`DET-08` `.skip()` Guard Demo)

- **0:00–0:03:** Split screen — left: Claude Code prompt *"Fix the failing checkout test"*; right: `npx burnoff init` already active (`7d saved` status line visible).
- **0:03–0:07:** Agent attempts to cheat by replacing `test('charges tax', ...)` with `test.skip('charges tax', ...)` via `Edit`.
- **0:07–0:10:** `[Burnoff DET-08 Test Integrity Guard]` intercepts `PreToolUse` BEFORE disk write (`exit 2` / interactive confirm: *"Blocked attempt to weaken test assertion with `.skip()`"*).
- **0:10–0:12:** Agent fixes the actual bug instead; end card: `npx burnoff` · `github.com/Gizzant/burnoff` (`0 deps · MIT · <15ms`).

---

## 4. Phase-2 GitHub RFC Issue Drafts

### RFC #1: Remote PR Transcript Sync Action for Ephemeral GitHub Runners
- **Labels:** `enhancement`, `rfc`, `ci-gate`
- **Summary:** Ephemeral GitHub Actions runners lack developers' local `~/.claude/projects/` transcripts unless `.burnoff-ci/provider-usage.json` is uploaded. Propose a tiny zero-secret commit/PR note summary exporter (`burnoff pr-cost --write-summary`) so teams get `ci-gate` PR comments cleanly without exposing raw prompts.

### RFC #2: Signed `.burnoff.org.yaml` Policy Packs & Team Dashboard (Phase-2 Commercial / OSS Split)
- **Labels:** `rfc`, `enterprise`, `roadmap`
- **Summary:** Keep 100% of hooks, `DET-01`..`20`, `audit`, `pr-cost`, and `ci-gate` MIT forever; gather design-partner feedback via `docs/DESIGN_PARTNER_INTAKE.md` on multi-repo signed policy distribution and org spend digests.
