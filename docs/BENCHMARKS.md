# Burnoff Benchmarks & Reproduction Guide

All measurements below run **100% offline** in temporary isolated directories against Burnoff's real hook engines, FTS5 archival compressor, Turn-0 config auditor, and rate cards — zero mocked verdicts, zero network calls.

## 1. Real-Session Replay (`burnoff replay <transcript>`)

Burnoff evaluates real session impact by replaying recorded Claude Code and Antigravity transcripts offline through `PreToolUse` hooks (`burnoff replay <transcript> --preset core`) and verifying 6-bucket cache-forensics reconciliation against provider-reported uncached tokens:

```bash
burnoff replay <path/to/session.jsonl> --json
burnoff evidence export --days 30 --out burnoff-evidence.json
```

| Core Feature | Corpus Sample Size (`n`) | Median Effect | Range | Override / Round-Trip Rate |
| :--- | :---: | :---: | :---: | :--- |
| Loop & thrash breakers (`DET-04/09/10`) | `n = 0` (collecting partner corpus) | Pending | Pending | Measured via `burnoff audit` (`<10%` budget) |
| Read clamp (`DET-06/11/12`) | `n = 0` (collecting partner corpus) | Pending | Pending | Measured via `readClampExtraRoundTrips` |
| Cache forensics (`uncached-attribution`) | Verified per session | `0` tok error | `0%`–`0%` | 6 buckets sum strictly to provider uncached tokens |
| Startup-config lint (`BO-CFG-*`, `BO-MCP-*`) | `n = 0` (collecting partner corpus) | Pending | Pending | Zero speculative global findings (`BUG-14`) |

> **Corpus Status:** Real-session partner collection is open via [`docs/DESIGN_PARTNER_INTAKE.md`](DESIGN_PARTNER_INTAKE.md). Submit anonymized counts (zero paths, commands, or prompts) with `burnoff evidence export` or `burnoff replay --corpus-export <external-dir>`.
>
> **Single-Developer Baseline (`uniqueUsers: 1`, not Milestone 2 multi-user proof):** Offline replay across `n = 30` local sessions (`15` Claude Code, `15` Antigravity) on `burnoff@2.4.3` (`preset: core`, `guards.safety: off`) measured `+174,269` net billed tokens saved (`194,203` gross avoided minus `19,934` advisory/extra-round-trip penalties across `260,459,807` billed tokens; `6/30` net positive, `0/30` net negative, `0%` max cache reconciliation error). See [`bench/evidence/real-sessions-v2/REPORT.md`](../bench/evidence/real-sessions-v2/REPORT.md).

### Net Billed-Token Savings Methodology (Milestone 2)

Each session evaluated by [`burnoff replay`](../src/cli/replay.mjs) computes net billed-token savings (`netTokensSaved`) rather than gross trigger counts, subtracting both hook-injected hint tokens and any extra turn round-trips caused by clamping or `ask` prompts:

```text
grossAvoidedTokens    = readClampTokens + postToolCompressionTokens + loopBreakTokens
extraRoundTripTokens  = inducedExtraRoundTrips * avgTurnFreshAndOut + askPenaltyTokens
                        (avgTurnFreshAndOut = round((freshInputTokens + outputTokens) / roundTrips), default 1500)
penaltyTokens         = advisoryInjectionTokens + extraRoundTripTokens
netTokensSaved        = grossAvoidedTokens - penaltyTokens
netRoiPctOfBilled     = (netTokensSaved / totalBilledTokens) * 100
```

- **Prompt-cache & write accounting:** `totalBilledTokens` sums provider-reported `freshInputTokens + cacheCreationTokens (5m + 1h) + cacheReadTokens + outputTokens` from the recorded session steps; USD estimates are reported at both uncached input rates and `0.27x` cache-amortized input weight so cache-warm turns are never overstated.
- **Reproducible offline aggregation:** Combine exported partner bundles (`burnoff-corpus-metrics/v2`, per-session `.metrics.json`, and `burnoff-evidence/v1`) offline with fail-closed sanitization (rejects raw `filePath`, `command`, `prompt`, filesystem paths, secret tokens, or non-finite values):

```bash
node scripts/aggregate-corpus.mjs <exported-bundles-dir> --markdown
node scripts/aggregate-corpus.mjs <exported-bundles-dir> --json
```

## 2. Hook Latency (`scripts/bench-hooks.mjs`)

**Test environment:** `win32 10.0.26300 (x64)`, CPU `AMD Ryzen 5 7535U with Radeon Graphics`, Node `v25.6.0`, `5` measured runs after warmup.

```bash
node scripts/bench-hooks.mjs --runs 5
npm run test:bench
```

| Scenario | Median (`p50`) | `p95` | Min | Max |
| :--- | :---: | :---: | :---: | :---: |
| **Warm Auto-Daemon IPC (`PreToolUse` `Bash`, in-process RPC only — no Node boot)** | **`8.0 ms`** | **`12.1 ms`** | `6.3 ms` | `12.1 ms` |
| End-to-end `node hooks/pre-tool-use.mjs` (Warm Daemon, `Bash`, 7 runs) | **`80.7 ms`** | **`83.1 ms`** | `77.9 ms` | `83.1 ms` |
| End-to-end `node hooks/pre-tool-use.mjs` (Warm Daemon, `Read`, 7 runs) | **`82.6 ms`** | **`89.1 ms`** | `79.6 ms` | `89.1 ms` |
| Raw `node -e ""` process startup floor (7 runs) | `49.5 ms` | `52.7 ms` | `49.0 ms` | `52.7 ms` |
| `PreToolUse` (`Grep` Tier-1 fast allow) | `95.7 ms` | `103.3 ms` | `94.0 ms` | `103.3 ms` |
| `SessionStart` (Claude) | `121.8 ms` | `124.5 ms` | `116.3 ms` | `124.5 ms` |
| `PreToolUse` (Claude `Bash` cold) | `128.8 ms` | `140.0 ms` | `127.2 ms` | `140.0 ms` |
| `PreToolUse` (Antigravity `run_command` cold) | `136.7 ms` | `162.5 ms` | `127.3 ms` | `162.5 ms` |
| `PostToolUse` (Claude `Bash` cold + FTS5 archive) | `143.5 ms` | `159.2 ms` | `136.0 ms` | `159.2 ms` |
| `PreToolUse` (Claude `Read` bounded cold) | `146.6 ms` | `165.4 ms` | `143.5 ms` | `165.4 ms` |

> **Latency Clarification:** `8.0 ms` measures the in-process daemon RPC round-trip (`tryFastDaemonRpc`) without Node startup overhead. Full spawned Node command hooks reflect the `~49.5 ms` Windows V8 process startup floor plus warm daemon RPC (`80.7–82.6 ms` end-to-end).

## 3. Deterministic 4-Workload Smoke Test (`scripts/bench-savings.mjs`)

> **Smoke-Test Note:** The workloads below are synthetic offline regression fixtures constructed to exercise each detector in one pass (`DET-06` oversized log, `DET-04` 3x failing test loop, `BO-CFG`/`BO-MCP` Turn-0 bloat, `DET-01`/`DET-02` accident backstop). They verify deterministic hook behavior rather than representing average live session savings.

Reproduce in ~1 second (outputs both Markdown and `--json`):

```bash
node scripts/bench-savings.mjs
node scripts/bench-savings.mjs --json
```

**Reference pricing card:** `claude-sonnet-5-5` (prices as of `2026-11-15`: `$2/1M` uncached input, `0.27x` conservative cache-read amortization factor).

| Workload | Measured Tokens Saved | Uncached USD (est.) | `0.27x` Cache USD (est.) | Deterministic Outcome |
| :--- | ---: | ---: | ---: | :--- |
| **W1:** 800-line log `Read` clamp (`DET-06`) | `14,625` | `$0.0293` | `$0.0079` | PASS (clamped `72000 B -> 13500 B`) |
| **W2:** 3x failing test loop + `PostToolUse` FTS5 offload (`DET-04`) | `20,400` | `$0.0510` | `$0.0110` | PASS (offloaded `6921 -> 121 tok`; broke retry #4) |
| **W3:** Turn-0 bloated `CLAUDE.md` + eager `.mcp.json` audit | `12,800` | `$0.0320` | `$0.0069` | PASS (`2` lints found) |
| **W4:** `.env` secret & `rm -Recurse -Force` backstop (`DET-01`/`02`) | `0` | `$0.0000` | `$0.0000` | PASS (`3/3` accident blocks) |
| **Smoke-test total (assumed retry constant excluded)** | **`47,825`** | **`$0.1123`** | **`$0.0258`** | **`4/4` deterministic** |

### Methodology Notes

- **Assumed retry constant excluded:** Breaking retry #4 also avoids replaying the active turn, tracked separately in `--json` as `assumedRetryReplayAvoidedTokens` and **excluded** from the smoke-test total (`47,825`) above.
- **Dual USD reporting:** Uncached USD shows cold turn/cache-write avoidance; `0.27x` Cache USD applies a conservative prompt-cache-read weight so savings estimates never exaggerate warm-prefix sessions.
- **Zero persistent side effects:** `scripts/bench-savings.mjs` creates a temporary OS directory (`fs.mkdtempSync`), runs `runPreToolUseHook`, `runPostToolUseHook`, and `runStartupAudit` directly, and cleans up in `finally`.
- **Latency budget regression test:** `npm run test:bench` (`test/ipc-daemon-bench.test.mjs`) enforces sub-`25 ms` warm daemon IPC RPC medians across runs.
