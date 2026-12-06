# Changelog

## [0.2.0] - 2026-12-05

### Added
- **Session Report WebviewPanel (`burnoff.openReport`):** Opens the local Burnoff Session Report directly in an editor tab via `burnoff report --target panel --nonce <32-hex>` with a nonce-locked CSP (`script-src 'nonce-...'`), single-instance reuse, visibility refresh, and 60s active polling.
- **Interactive Panel Controls:** Supports strict allowlisted mode switching (`burnoff mode off|coach|auto`), manual refresh, and standalone HTML export (`burnoff report --open`) from inside the panel.
- **Status Bar Wiring:** Clicking the Burnoff status bar item now opens the Session Report panel (`burnoff.refreshQuota` remains available in the Command Palette).

## [0.1.0] - 2026-11-29

### Added
- **CommonJS Bundled Extension (`dist/extension.cjs`):** Bundled with `esbuild` for VS Code `^1.85.0` and Google Antigravity IDE compatibility with zero runtime npm dependencies.
- **Official Language Server Quota Client (`src/language-server-client.mjs`):** Queries local Antigravity Language Server loopback RPC (`GetUserStatus`) with `burnoff.languageServerPort` configuration and `ANTIGRAVITY_LS_PORT` / `ANTIGRAVITY_LS_CSRF` env fallbacks.
- **Local Ledger & Pause-State Fallback HUD (`src/extension.mjs`):** Reads `~/.burnoff/ledger/burnoff_ledger.jsonl` (7-day saved tokens & guard triggers) and `<repo>/.claude/cache/burnoff_snoozes.json` (`softPause` state) locally when Language Server quota is unavailable.
- **Cross-Platform Status Bar Flow Controls:** `burnoff.refreshQuota`, `burnoff.pause15m`, and `burnoff.resume` commands with Windows `ComSpec` (`cmd.exe /d /s /c burnoff ...`) and POSIX execution.
