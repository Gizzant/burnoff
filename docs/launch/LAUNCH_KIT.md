# Burnoff `v2.4.3` Launch Kit (Drafts — Not Yet Posted)

> `burnoff@2.4.3` prepares the patch release with the single-dev `n = 30` replay baseline in [`bench/evidence/real-sessions-v2/REPORT.md`](../../bench/evidence/real-sessions-v2/REPORT.md) and [`docs/BENCHMARKS.md`](../BENCHMARKS.md).
>
> All items below remain staged drafts for user review and manual publishing; Milestone 2 multi-user real-session proof is tracked in [`ROADMAP.md`](../../ROADMAP.md).

---

## 1. Show HN Draft

**Title:**
`Show HN: Burnoff – Break AI coding retry loops, clamp file reads, and debug prompt-cache invalidation (0 deps)`

**Maker Comment:**
Hey HN — Burnoff stops coding agents from wasting tokens: it breaks retry and edit-thrash loops, clamps oversized file reads, and shows what invalidated your prompt cache (`Gizzant/burnoff`, MIT, `0` npm dependencies, zero runtime network calls).

Most tools in this space sit behind a proxy or only count spend after the fact. Burnoff installs natively into Claude Code (`PreToolUse` / `PostToolUse` / `SessionStart`, plus Google Antigravity CLI support) with zero MITM:

1. **Preview in 3s without installing anything:** `npx burnoff` scans local session transcripts strictly read-only and prints token waste and prompt-cache invalidation causes over the last 7 days, or `burnoff replay <transcript>` tests rules offline on existing logs.
2. **Loop & thrash breakers + bounded `Read` clamps (`DET-04/06/09/10/20`):** Stops 3x identical failing retries (`DET-04`), edit-thrash cycles (`DET-09`), clamps oversized file reads to `<=250 lines / 16 KB` via `updatedInput`, and offloads verbose test output into local SQLite FTS5.
3. **Sub-15 ms warm local IPC daemon:** `SessionStart` spawns a workspace-scoped local pipe/socket daemon (`p50 ~8.87 ms` RPC on Windows 11) with a 15-minute idle timeout, falling back to cold hooks cleanly.
4. **Honest measurement & accident backstop:** Leads with tokens everywhere (with dated estimates and OpenTelemetry `gen_ai.cost` support when present) and keeps its optional accident backstop (`DET-01`/`DET-02`) off by default (`guards.safety: "off"`, opt-in via `burnoff init --safety` or `guards.safety: "on"`) so dedicated tools like `dcg` or `cc-safety-net` stay in charge.

Repo: https://github.com/Gizzant/burnoff. Happy to answer questions about Claude Code hook contracts, prompt-cache math, or cross-OS named pipes in zero-dep Node!

---

## 2. `r/ClaudeCode` Post Draft

**Title:**
`Burnoff (v2.4.3): 0-dep local tool that breaks 3x retry loops, clamps giant Read calls, and explains prompt-cache misses`

**Body:**
Burnoff stops coding agents from wasting tokens: it breaks retry and edit-thrash loops, clamps oversized file reads, and shows what invalidated your prompt cache—all locally with `0` runtime npm deps and `0` telemetry.

Try the read-only 7-day audit first without editing `.claude/` or installing any dependencies (or run `burnoff replay <transcript.jsonl>` on any session file):
```bash
npx burnoff
```

If it catches real waste, wire hooks (`core` preset by default on new installs) + a compact footer in one command:
```bash
npx burnoff init
```

- Keeps `git status` completely clean (`.claude/settings.local.json` excluded via `.git/info/exclude`)
- Keeps optional accidental-destruction/secret guards (`DET-01`/`DET-02`) off by default (`guards.safety: "off"`) so `dcg` or `cc-safety-net` stay in charge (opt in with `burnoff init --safety`), and warns via `BO-CFG-28` if OS sandboxing is disabled
- Cleanly removes itself with `npx burnoff uninstall`

Feedback on noise levels or default rules is super welcome (`preset: core` ships the 8 highest-signal rules with documented `<10%` false-positive override targets).

---

## 3. 12-Second X / Twitter Video Script (`DET-04` Loop-Breaker Demo)

- **0:00–0:03:** Split screen — left: Claude Code agent runs `pytest tests/test_checkout.py` and hits `AssertionError`; right: `npx burnoff init` status line active.
- **0:03–0:07:** Agent retries the exact same failing command 3 times without reading or editing code.
- **0:07–0:10:** `[Burnoff DET-04]` intercepts attempt #4 in `PreToolUse` BEFORE spawning Python again, instructing the agent to inspect the diff / fixture instead.
- **0:10–0:12:** Agent fixes the root cause in 1 edit; end card: `npx burnoff` · `github.com/Gizzant/burnoff` (`0 deps · MIT · tokens first`).

---

## 4. Phase-2 GitHub RFC Issue Drafts

### RFC #1: Provider Billing Reconciliation & Ephemeral CI Agent Workflows
- **Labels:** `enhancement`, `rfc`, `ci-gate`
- **Summary:** Developer-generated `.burnoff-ci/pr-summary.json` is informational (`source: self-reported`). Teams wanting verified spend enforcement can run `packages/burnoff-usage-fetch` (`source: provider-reported`) or `.github/workflows/burnoff-ci-agent-session.yml` (`source: ci-generated`).

### RFC #2: Signed `.burnoff.org.yaml` Policy Packs & Team Dashboard (Phase-2 Commercial / OSS Split)
- **Labels:** `rfc`, `enterprise`, `roadmap`
- **Summary:** Keep 100% of hooks, `DET-01`..`20`, `audit`, `replay`, `evidence`, `pr-cost`, and `ci-gate` MIT forever; gather design-partner feedback via `docs/DESIGN_PARTNER_INTAKE.md` on multi-repo signed policy distribution and org spend digests.

---

## 5. Direct Outreach & Milestone 2 Corpus Call-to-Action (Drafts — Not Yet Posted)

### 1. Direct Outreach / Community DM Template (Target: First 5 Outside Users — Issue #26)
Hey — I just shipped `burnoff@2.4.3` (MIT, `0` runtime npm deps, `0` telemetry), a local hook tool for Claude Code & Google Antigravity that breaks 3x retry loops, clamps oversized file reads, and pinpoints prompt-cache invalidation. You can preview the last 7 days strictly read-only in ~3 seconds with `npx -y burnoff@2.4.3` (it leaves `guards.safety: "off"` by default so your existing workflow stays intact). If you try it on a real repo, honest noise/bug feedback via GitHub Issues (`https://github.com/Gizzant/burnoff/issues`) would help a ton.

### 2. Milestone 2 Anonymized Corpus Call-to-Action (Target: `>= 20` Real Sessions — Issue #25)
Want to help benchmark real multi-user net token ROI in `docs/BENCHMARKS.md`? Run the sanitized offline exporters (`--corpus-export` refuses git directories and strips paths, commands, and prompts) and paste `burnoff-evidence.json` or `corpus-summary.json` via [Anonymized Session Evidence Submission](https://github.com/Gizzant/burnoff/issues/new?template=evidence-submission.yml):
```bash
npx -y burnoff@2.4.3 evidence export --days 30 --out burnoff-evidence.json
npx -y burnoff@2.4.3 replay --corpus-export ~/burnoff-metrics --preset core
```
