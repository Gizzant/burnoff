# Burnoff Private Design-Partner Intake

Burnoff (`MIT`, zero runtime dependencies, 100% local execution) is onboarding a small cohort of engineering teams using Claude Code and/or Google Antigravity to validate Turn-0 CI config linting, bounded file-read savings, and PR cost gates on real repositories.

- **Cost & Terms:** Free open-source MIT CLI during design partnership — no public SaaS tier, no seat license keys, and zero external telemetry uploads without explicit export.
- **How to Submit:** GitHub Issues are public — open a sanitized issue marked `[Design Partner]` on `https://github.com/Gizzant/burnoff/issues` (zero secrets, `.env` values, file paths, or proprietary code), use one of our structured forms ([Evidence Submission](https://github.com/Gizzant/burnoff/issues/new?template=evidence-submission.yml), [Bug Report](https://github.com/Gizzant/burnoff/issues/new?template=bug-report.yml), [Rule False Positive](https://github.com/Gizzant/burnoff/issues/new?template=rule-false-positive.yml)), or email maintainers privately if needed.

---

## Intake Questionnaire

### 1. Team & Repository Profile
- **Organization / Team Name:**
- **GitHub Org / Repo Count:**
- **Primary Languages & Monorepo Layout:**
- **Active Coding Harnesses (check all):**
  - [ ] Claude Code CLI / IDE
  - [ ] Google Antigravity CLI / IDE
  - [ ] GitHub Actions PR Workflows

### 2. Current Failure Modes & Spend Hotspots (rank top 3)
- [ ] Oversized file reads blowing context (`Read` / `read_file`)
- [ ] Retry loops burning turns (`DET-04` repeated test/build failures)
- [ ] Turn-0 startup token tax (`CLAUDE.md` / `GEMINI.md` / eager MCP schemas / `BO-CFG-*`)
- [ ] Subagent fan-out or prompt bloat (`DET-05` / `BO-MCP-09`)
- [ ] PR cost visibility & CI budget enforcement (`pr-cost` / `ci-gate`)
- [ ] Destructive command / credential boundary incidents (`DET-01` / `DET-02`)

### 3. Baseline Snapshot (optional, local-only commands)
Run inside a representative repo and paste sanitized summary lines only:

```bash
npx -y burnoff@2.4.2 doctor
npx -y burnoff@2.4.2 audit --startup --ci
npx -y burnoff@2.4.2 team-digest --days 7
```

Optional sanitized Milestone 2 corpus exports (`--corpus-export` refuses directories inside a git repo and writes path-free `corpus-summary.json`):

```bash
npx -y burnoff@2.4.2 evidence export --days 30 --out burnoff-evidence.json
npx -y burnoff@2.4.2 replay --corpus-export ~/burnoff-metrics --preset core
```

### 4. Security & Privacy Requirements
- **Strict air-gap / offline CI runner?** (Yes / No)
- **Strict JSON-only config requirement?** (`BO-CFG-01`) (Yes / No)
- **Custom `.burnoff.yaml` thresholds needed?**

### 5. Success Criteria (30-Day Pilot)
What measurable outcome would make Burnoff a permanent default in your repos? (e.g., Turn-0 prefix tokens reduced, CI catches unignored secrets in `.claude/settings.local.json`, or zero runaway retry loops.)
