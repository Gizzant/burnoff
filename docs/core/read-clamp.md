# Core Spec: Bounded File-Read Clamp (`DET-06`, `DET-11`, `DET-12`)

**Claim to prove:** Cuts oversized file-read tokens without forcing extra round trips to re-read the same file.

## 1. What Triggers Each Rule

| Rule | Hook | Trigger Condition |
| :--- | :--- | :--- |
| `DET-06` (Bounded Read & Interval Dedup) | `PreToolUse` (`Read`, `read_file`, `view_file`) | Unbounded read exceeding `maxLines` or `maxBytes` (higher bounds for `.md`), unchanged re-read of a previously cached file slice, or overlapping read range against fresh turn intervals. |
| `DET-11` (Huge-File Head-Probe Clamp) | `PreToolUse` (`Read`, `read_file`, `view_file`) | Unbounded read of a file `>= headProbeMaxBytes` (`8 MB`), preventing OOM or massive tool-result spikes. |
| `DET-12` (Pricing-Cliff-Aware Clamp) | `PreToolUse` (`Read`, `read_file`, `view_file`) | Unbounded read when current prompt tokens are near or past a model's long-context pricing cliff (`neverClampCodeOffCliff` respects source code below the cliff while clamping logs/data/lockfiles). |

## 2. Thresholds & Defaults (`.burnoff.yaml`)

- `readClamp.enabled`: `true`
- `readClamp.maxLines`: `250` (`markdownMaxLines`: `500`)
- `readClamp.maxBytes`: `16384` (16 KB; `markdownMaxBytes`: `49152` / 48 KB)
- `readClamp.neverClampCodeOffCliff`: `true` (avoids clamping code files when prompt is safely below the model pricing cliff)
- `readClamp.neverClampExt`: `[]` (user allowlist of extensions never clamped)
- `readClamp.headProbeMaxBytes`: `8388608` (8 MB)
- `readClamp.codeRealizationDiscount`: `0.27` (conservative realization factor for token-savings accounting)

## 3. What the Agent Sees

- **Claude Code:** Rewrites tool parameters silently via `hookSpecificOutput.updatedInput` (`offset` / `limit`) and attaches `additionalContext` explaining the bounded window (`lines 1–250 of N`) and how to read a specific slice (`offset`, `limit`) if needed.
- **Google Antigravity:** Returns `allow` with modified arguments/overwrite or advisory slice guidance (overlap interval trimming is skipped on Antigravity where partial `view_file` semantics differ).

## 4. Escape Hatch

- Pass explicit line bounds (`offset` + `limit`, or `StartLine` + `EndLine`) to read the exact slice needed.
- Add file extensions to `readClamp.neverClampExt` in `.burnoff.yaml`.
- Run `burnoff pause 15m` or `burnoff allow -- <cmd...>` for one-off bypasses.

## 5. Known Blind Spots

- **Extra round trips on truncated reads:** If an agent needs the bottom of a log or a symbol past line 250, clamping forces a follow-up `Read(offset=251)`. Measured directly by `readClampExtraRoundTrips` in `burnoff audit`.
- **Byte-to-token estimate:** Inline clamp savings use `bytes / 4` (±20–40% variance on dense JSON/minified code).
- **Shell `cat` / `Get-Content`:** Shell reads bypass `Read` tool bounds unless `DET-07` (`all` preset) is active.

## 6. Measurement & False-Positive Budget

- **Extra round-trip metric:** `burnoff audit` tracks clamped `DET-06`/`DET-11`/`DET-12` fires followed by another `Read` of the same file within 5 tool calls (`extraRoundTripRatePct`).
- **Offline verification:** `burnoff replay <transcript>` reports total `Read` tokens clamped per session.
