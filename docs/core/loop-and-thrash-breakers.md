# Core Spec: Loop & Edit-Thrash Breakers (`DET-04`, `DET-09`, `DET-10`)

**Claim to prove:** Stops repeated identical failures and edit-thrash loops without interrupting legitimate retries or normal multi-step refactoring.

## 1. What Triggers Each Rule

| Rule | Hook | Trigger Condition |
| :--- | :--- | :--- |
| `DET-04` (Retry Loop Breaker) | `PreToolUse` + `PostToolUseFailure` | `N` consecutive identical failing tool calls (normalized command/target + failure state) on the same session without an intervening success or file edit. |
| `DET-09` (Edit-Thrash Breaker) | `PreToolUse` (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, IDE edit tools) | More than `det09MaxEditsPerFile` edits to the same normalized file within `det09WindowSec` without an intervening passing verification run (test/build/lint). |
| `DET-10` (Full-File Rewrite Guard) | `PreToolUse` (`Write`, `write_file`, `write_to_file`) | Full-file rewrite of an existing file `>= 200` lines where `>= 85%` of lines are unchanged and changed lines `<= max(60, ceil(lines * 0.15))`. |

## 2. Thresholds & Defaults (`.burnoff.yaml`)

- `guards.det04Enabled`: `true`
- `guards.det04Threshold`: `3` (blocks/asks on attempt `#4` after 3 identical failures)
- `guards.det09Enabled`: `true`
- `guards.det09Action`: `'advisory'` (`'ask'` / `'deny'` / `'advisory'`; test runs reset the counter)
- `guards.det09MaxEditsPerFile`: `5`
- `guards.det09WindowSec`: `300` (5 minutes)
- `guards.det10Enabled`: `true`
- `guards.fullFileRewriteAction`: `'ask'`

## 3. What the Agent Sees

- **`DET-04`:** Interactive `ask` (or `deny` if configured) with message `[Burnoff DET-04 Loop Breaker] Command/tool failed 3 consecutive times...` prompting the agent to inspect the error or change approach rather than re-running verbatim.
- **`DET-09`:** Advisory context (default) or `ask` gate `[Burnoff DET-09 Edit-Thrash Breaker] Edit #N to "<file>" within 300s...` advising to run tests/build or consolidate edits.
- **`DET-10`:** Interactive `ask` gate `[Burnoff DET-10 Full-File Rewrite Guard]` reporting line count and `%` unchanged, instructing the agent to use targeted `Edit` / `MultiEdit` hunks.

## 4. Escape Hatch

- `burnoff allow <DET-04|DET-09|DET-10|slug> [--scope <substr>] [--ttl 15m]` grants a scoped single-use or timed override.
- `burnoff pause 15m` temporarily silences `ask` gates (`pause off` resumes).
- Passing `Edit` or a succeeding test/command automatically resets `DET-04` and `DET-09` state.

## 5. Known Blind Spots

- **Varying args / non-deterministic flags:** If an agent mutates flags or timestamps on each failing attempt, `DET-04` normalizes whitespace/paths but intentionally avoids fuzzy grouping that could suppress distinct probes.
- **Bash-based edits:** Edits written via shell redirection (`cat <<EOF > file`) bypass `DET-09`/`DET-10` file-tool matching unless matched by shell rules.
- **Intentional wholesale refactors:** Valid large rewrites that touch `< 85%` shared lines pass `DET-10`, though heavy formatting changes may briefly trip `DET-10` and require `burnoff allow`.

## 6. Measurement & False-Positive Budget

- **Override rate budget:** `< 10%` per rule in `burnoff audit` (`overrideRatePct = (explicitOverrides + immediateRetries) / fires`).
- **Offline verification:** `burnoff replay <transcript>` measures fires and tokens affected against recorded sessions.
