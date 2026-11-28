# Zero-Dependency Crash-Safe Agent Hooks in Node.js (Sub-15 ms Warm IPC)

When an IDE or CLI agent invokes a `PreToolUse` hook before every file read or shell command, two failure modes kill adoption immediately:

1. **Latency death by cold process spawn:** Booting a Node.js process from scratch on Windows or macOS takes ~`90–120 ms` per hook invocation. Over 40 tool calls in a tight loop, that turns into seconds of sluggishness.
2. **Silent fail-open security bugs or corrupted JSON state:** Under concurrent subagent writes, naive `fs.writeFileSync` truncates JSON files, crashes silently, or worse — leaks `.env` reads when a third-party npm dependency breaks.

## 1. Zero Runtime Dependencies as a Security Boundary

Any package running inside `PreToolUse` sits directly inline with repository files, git remotes, and terminal shells. Keeping `"dependencies": {}` completely empty (`package.json`) eliminates transitive supply-chain risk, speeds up `npx burnoff` downloads, and lets teams audit the entire runtime surface statically.

## 2. Tier-1 Fast Shell + Auto-Managed Warm IPC Daemon (`p50 < 15 ms`)

Burnoff splits execution into two layers (`hooks/pre-tool-use.mjs`, `src/ipc/daemon.mjs`, `src/ipc/fast-client.mjs`):

- **SessionStart lazy spawn:** On session start, Burnoff detaches a workspace-scoped local IPC daemon (`~/.burnoff/run/*.sock` on POSIX, Windows named pipe `\\.\pipe\burnoff-...`) guarded by a `30s` lockfile cooldown and a `15m` idle auto-reap timer (`BURNOFF_NO_AUTO_DAEMON=1` disables).
- **Sub-15 ms RPC hot path:** Subsequent `PreToolUse` / `PostToolUse` invocations connect over local IPC in **`~7.8 ms` median (`12.5 ms` p95)** on Windows — zero full-engine cold boot.
- **Cold fallback preserved:** If the daemon isn't running or IPC times out, the thin hook shell lazily imports the full JS engine cleanly so protections never quietly vanish.

## 3. Crash-Safe Persistence Without Killing Hot-Path Speed

Persistent ledgers and security snooze grants (`allow-once`, `burnoff pause`, `.burnoff.yaml` state) write through a temp-file + `fsyncSync` + atomic `renameSync` helper wrapped in cross-process directory lockfiles (`src/storage/sqlite-client.mjs`).

Meanwhile, ephemeral hot-path telemetry (like per-session breaker counters and line-range read snapshots) passes `{ skipFsync: true }`: updates remain atomic via temp-file rename (`renameSync`) so partial writes never corrupt state, without paying `10–30 ms` per turn waiting on physical disk flush barriers.

## 4. Ring-0 Fail-Closed Invariant

Convenience features (`burnoff pause 15m`, `burnoff bypass`, `allow-once`) must **never** become accidental privilege-escalation backdoors. Burnoff evaluates `DET-01` (destructive shell/git), `DET-02` (`.env`/credential boundaries), and `DET-20` (concurrent scope locks) strictly ahead of pause/snooze exemptions, always returning non-zero `exitCode: 2` hard blocks when a Ring-0 rule matches.
