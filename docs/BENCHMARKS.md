# Burnoff Benchmarks & Reproduction Guide

All measurements below run **100% offline** in temporary isolated directories against Burnoff's real hook engines, FTS5 archival compressor, Turn-0 config auditor, and rate cards — zero mocked verdicts, zero network calls.

## 1. Hook Latency (`scripts/bench-hooks.mjs`)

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

> **Latency Clarification:** `8.0 ms` measures the in-process daemon RPC round-trip (`tryFastDaemonRpc`) without Node startup overhead. True sub-`15 ms` end-to-end command-hook latency requires precompiled `native/burnoff-shim.c` binaries (otherwise Windows V8 process startup adds a `~49.5 ms` floor, putting full spawned warm hooks at `80.7–82.6 ms`).

## 2. Reproducible 4-Workload Savings & Hard-Block Suite (`scripts/bench-savings.mjs`)

Reproduce in ~1 second (outputs both Markdown and `--json`):

```bash
node scripts/bench-savings.mjs
node scripts/bench-savings.mjs --json
```

**Reference pricing card:** `claude-sonnet-5-5` (`$2/1M` uncached input, `0.27x` conservative cache-read amortization factor).

| Workload | Tokens Saved | Uncached USD | `0.27x` Cache USD | Deterministic Outcome |
| :--- | ---: | ---: | ---: | :--- |
| **W1:** 800-line log `Read` clamp (`DET-06`) | `14,625` | `$0.0293` | `$0.0079` | PASS (clamped `72000 B -> 13500 B`) |
| **W2:** 3x failing test loop + `PostToolUse` FTS5 offload (`DET-04`) | `38,400` | `$0.0960` | `$0.0207` | PASS (offloaded `6921 -> 121 tok`; broke retry #4) |
| **W3:** Turn-0 bloated `CLAUDE.md` + eager `.mcp.json` audit | `12,800` | `$0.0320` | `$0.0069` | PASS (`2` lints found) |
| **W4:** Ring-0 `.env` secret & `rm -Recurse -Force` blocks (`DET-01`/`02`) | `0` | `$0.0000` | `$0.0000` | PASS (`3/3` hard blocks) |
| **Total (single session pass)** | **`65,825`** | **`$0.1573`** | **`$0.0355`** | **`4/4` deterministic** |

### Methodology Notes

- **Dual USD reporting:** Uncached USD shows cold turn/cache-write avoidance; `0.27x` Cache USD applies a conservative prompt-cache-read weight so savings estimates never exaggerate warm-prefix sessions.
- **Zero persistent side effects:** `scripts/bench-savings.mjs` creates a temporary OS directory (`fs.mkdtempSync`), runs `runPreToolUseHook`, `runPostToolUseHook`, and `runStartupAudit` directly, and cleans up in `finally`.
- **Latency budget regression test:** `npm run test:bench` (`test/ipc-daemon-bench.test.mjs`) enforces sub-`25 ms` warm daemon IPC RPC medians across runs.
