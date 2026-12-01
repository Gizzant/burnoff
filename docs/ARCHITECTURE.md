# Burnoff Architecture

Burnoff uses a strict, acyclic layered layout under `src/` with zero runtime dependencies (`package.json` `"dependencies": {}`).

## Layer Hierarchy

```text
  bin/burnoff.mjs          hooks/*.mjs
         │                     │
         ▼                     ▼
   src/cli/  src/ci/      src/ipc/ (optional fast-path RPC daemon)
         │     │               │
         └──┬──┴───────────────┘
            ▼
       src/guards/   (rule registry dispatch, shell walker, read clamp, loop breakers)
            │
            ▼
       src/storage/  (ledger, atomic I/O, file lock, diagnostics, parsers, lazy FTS5)
            │
            ▼
       src/config/   (pricing catalog, policy loader, paths, pure redaction, shared typedefs)
```

Supporting cross-cutting modules:
- `src/clients/`: client normalization adapters (Claude Code & Google Antigravity) consumed by `hooks/` and `src/guards/`.
- `src/types.mjs`: JSDoc `@typedef` contracts checked across `src/config/` and `src/storage/` via `npm run typecheck`.

## Enforced Layer Boundaries

Import direction is checked in CI by ESLint (`no-restricted-imports` in `eslint.config.mjs`):

| Folder | May Import | Forbidden Targets |
| :--- | :--- | :--- |
| `src/config/` | `src/config/`, `src/types.mjs`, `node:*` | `storage`, `guards`, `ipc`, `cli`, `ci`, `hooks`, `bin` |
| `src/storage/` | `src/storage/`, `src/config/`, `src/types.mjs`, `node:*` | `guards`, `ipc`, `cli`, `ci`, `hooks`, `bin` |
| `src/guards/` | `src/guards/`, `src/storage/`, `src/config/`, `src/clients/`, `hooks/hook-io.mjs` | `cli`, `ci`, `ipc`, `bin` |
| `src/cli/`, `src/ci/` | Lower layers (`guards`, `storage`, `config`, `ipc`) | `bin` |

## Component Scope & Runtime Defaults

| Component | Scope & Ownership | Runtime Loading / Default |
| :--- | :--- | :--- |
| Deterministic guards (`DET-01`..`20`) & rules (`src/guards/`) | Core engine (`runPreToolRules` + domain rule modules under `src/guards/rules/`) | Always active on hook invocation |
| Prompt-cache forensics & startup audit (`src/cli/`) | Core CLI auditing (`audit`, `audit --startup`, `preview`, `doctor`) | On-demand via CLI |
| CI gates & pricing (`src/ci/`, `src/config/pricing/`) | Unified rate cards & PR spend attribution (`pr-cost`, `ci-gate`, `team-digest`) | On-demand in CLI & GitHub Actions |
| FTS5 archive & `search` (`src/storage/fts5-archive.mjs`) | Core archival & search (`burnoff search`) | On by default; lazy-loaded via `process.getBuiltinModule('node:sqlite')` in `sqlite-client.mjs` & dynamic `import()` in `bin/burnoff.mjs` (degrades gracefully on Node 20) |
| IPC auto-daemon (`src/ipc/`) | Warm workspace daemon & fast client (`hooks/*.mjs`, `daemon` CLI) | Enabled by default (`BURNOFF_AUTO_DAEMON=0` to opt out); retained based on `npm run test:bench` (`~42 ms` saved per hook: `127.6 ms` cold vs `85.8 ms` warm CLI, `9.5 ms` RPC) |
| Standalone proxy (`packages/burnoff-proxy/`) | Standalone MIT package | Separate workspace package; `proxy` CLI removed from `bin/burnoff.mjs` |
| IDE extension (`packages/burnoff-ide/`) | OpenVSX quota/HUD companion | Separate package & release cadence |
