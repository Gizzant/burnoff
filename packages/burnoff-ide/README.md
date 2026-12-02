# Burnoff IDE Companion (`burnoff.burnoff-ide`)

> **Status: Frozen.** Development is paused while core Burnoff CLI/hook adoption is established. This workspace package is marked `"private": true` and receives security/critical fixes only.

Lightweight, zero-telemetry OpenVSX / VS Code companion extension for **Burnoff**, bringing first-class Antigravity visibility alongside Claude Code:

- **Local Language Server Quota Client:** Queries Antigravity's local Language Server quota APIs cleanly over loopback (`127.0.0.1`) when `burnoff.languageServerPort` / `ANTIGRAVITY_LS_PORT` (and `ANTIGRAVITY_LS_CSRF` if required) are configured.
- **Local Ledger & Pause-State Fallback HUD:** Reads `~/.burnoff/ledger/burnoff_ledger.jsonl` (7-day saved tokens) and workspace `burnoff_snoozes.json` (`PAUSED Nm` state) even when no Language Server port is configured.
- **One-Click Flow Controls:** Triggers `burnoff pause 15m` / `burnoff pause off` directly from the IDE status bar or Command Palette across Windows and POSIX.

## Settings

- `burnoff.pollIntervalSec` (default `60`, min `15`): Refresh interval in seconds.
- `burnoff.languageServerPort` (default `0`): Optional Antigravity Language Server port (otherwise uses `ANTIGRAVITY_LS_PORT`).

## Build, Test & Package (OpenVSX)

```bash
npm install
npm run build
npm test
npm run package
```

To claim the `burnoff` namespace and publish the packaged `.vsix` to OpenVSX:

```bash
npx ovsx create-namespace burnoff -p <TOKEN>
npx ovsx publish burnoff-ide-0.1.0.vsix -p <TOKEN>
```
