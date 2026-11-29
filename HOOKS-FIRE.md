# Burnoff Multi-OS Live Hook Verification (`HOOKS-FIRE.md`)

> Automated end-to-end verification of real Burnoff hook subprocesses (`hooks/pre-tool-use.mjs`, `hooks/post-tool-use.mjs`, `hooks/session-lifecycle.mjs`) and warm IPC daemon dispatch across **Claude Code** and **Google Antigravity**.

- **Verified Platform:** `win32 (x64)`
- **Node.js Runtime:** `v25.6.0`
- **Verified At:** `2026-11-29T22:38:23.418Z`

| Live Hook Check | Status | Duration | Observed Output / Detail |
| :--- | :---: | :---: | :--- |
| Claude PreToolUse DET-02 blocks Windows backslash .env | PASS | 132.6 ms | `exit=2 (132.28 ms)` |
| Claude PreToolUse DET-01 blocks rm -rf .git | PASS | 123.59 ms | `exit=2 (123.52 ms)` |
| Antigravity PreToolUse blocks Remove-Item C:\project\src | PASS | 120.69 ms | `decision=deny exit=0 (120.49 ms)` |
| Claude PostToolUse inline filter shrinks pytest output | PASS | 138.8 ms | `2343B -> 154B (138.38 ms)` |
| Session lifecycle Stop releases DET-20 edit scope lock | PASS | 126.28 ms | `locks remaining=0 (120.48 ms)` |
| Antigravity init emits space-free executable command | PASS | 196.69 ms | `node pre-tool-use.mjs` |
| Warm IPC daemon PreToolUse RPC latency | PASS | 8.87 ms | `median=8.87 ms (5 calls)` |

Run locally anytime via `node scripts/verify-hooks-fire.mjs` (and executed in CI across `ubuntu-latest`, `macos-latest`, and `windows-latest` in `.github/workflows/ci.yml`).
