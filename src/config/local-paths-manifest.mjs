/**
 * @file src/config/local-paths-manifest.mjs
 * Single source of truth for every local filesystem path read or written by Burnoff.
 * Used by documentation parity tests (`README.md`, `SECURITY.md`) so privacy tables never drift.
 */

export const BURNOFF_LOCAL_PATHS_MANIFEST = Object.freeze([
  {
    path: '.claude/settings.local.json',
    scope: 'workspace',
    access: 'read-write',
    retention: 'Git-excluded via .git/info/exclude; removed cleanly on `burnoff uninstall`'
  },
  {
    path: '~/.claude/settings.json',
    scope: 'user-home',
    access: 'read-write (`--global` only)',
    retention: 'Only modified when `--client claude --global` is passed; removed on `--global uninstall`'
  },
  {
    path: '.agents/hooks.json',
    scope: 'workspace',
    access: 'read-write',
    retention: 'Git-excluded via .git/info/exclude; removed cleanly on `burnoff uninstall --client antigravity`'
  },
  {
    path: '~/.gemini/config/hooks.json',
    scope: 'user-home',
    access: 'read-write (`--global` only)',
    retention: 'Only modified when `--client antigravity --global` is passed; removed on `--global uninstall`'
  },
  {
    path: '.burnoff.yaml',
    scope: 'workspace',
    access: 'read-only',
    retention: 'Team-committed optional policy file (never modified by hooks)'
  },
  {
    path: '~/.burnoff/ledger/burnoff_ledger.jsonl',
    scope: 'user-home',
    access: 'read-write (with `.dedupe.json`)',
    retention: 'Append-only local savings ledger (`0600`); monthly rotation via `burnoff doctor --gc`'
  },
  {
    path: '~/.burnoff/cache/tool_logs_fts5.db',
    scope: 'user-home',
    access: 'read-write',
    retention: 'SQLite FTS5 compressed tool-output archive (`0600`); 30-day TTL & `burnoff doctor --gc` prune'
  },
  {
    path: '~/.burnoff/cache/burnoff_last_gc.json',
    scope: 'user-home',
    access: 'read-write',
    retention: 'Last garbage-collection timestamp marker (`0600`)'
  },
  {
    path: '~/.burnoff/state/<hash>/baton_<sid>.json',
    scope: 'user-home',
    access: 'read-write',
    retention: 'PreCompact -> SessionStart state baton (`0600`, max 3,584 B, 24h expiry, consumed on restore)'
  },
  {
    path: '<repo>/.claude/cache/burnoff_breaker_state_<sid>.json',
    scope: 'workspace',
    access: 'read-write',
    retention: 'Per-session loop/snooze/pause state (`0600`, git-excluded); reaped by `burnoff doctor --gc`'
  },
  {
    path: '<repo>/.claude/cache/read_snapshots_<sid>.json',
    scope: 'workspace',
    access: 'read-write',
    retention: 'Bounded-read dedup & interval cache (`0600`, git-excluded); expires after 30m / 15-turn gap'
  },
  {
    path: '<repo>/.claude/cache/artifacts/',
    scope: 'workspace',
    access: 'read-write',
    retention: 'Full credential-scrubbed tool-output copies (200 files / 50 MB cap, LRU-pruned, git-excluded)'
  },
  {
    path: '<repo>/.claude/locks/active_scopes.json',
    scope: 'workspace',
    access: 'read-write',
    retention:
      'Concurrent subagent scope locks (`DET-20`, 120s TTL, released on PostToolUse / PostToolUseFailure / SubagentStop / PermissionDenied / Stop)'
  },
  {
    path: '~/.burnoff/run/*.sock',
    scope: 'user-home / IPC',
    access: 'read-write (auto-daemon)',
    retention: 'Also `/tmp/bo-*.sock` (POSIX `0600`) or `\\\\.\\pipe\\burnoff-*` (Windows); 15m idle auto-reap'
  },
  {
    path: '~/.burnoff/run/daemon-*.pid',
    scope: 'user-home / IPC',
    access: 'read-write',
    retention: 'Daemon PID marker & `daemon-spawn-*.lock` throttle; reaped on daemon close'
  },
  {
    path: '<repo>/.claude/cache/burnoff_snoozes.json',
    scope: 'workspace',
    access: 'read-write',
    retention:
      'Workspace snooze & `softPause` state (`0600`, git-excluded; Antigravity in `~/.burnoff/state/<hash>/burnoff_snoozes.json`)'
  },
  {
    path: '~/.burnoff/cache/*.idx.json',
    scope: 'user-home',
    access: 'read-write',
    retention:
      'Incremental transcript parse caches (`0600`); TTL-pruned & LRU-capped (100 max) by `burnoff doctor --gc`'
  },
  {
    path: '~/.burnoff/state/<hash>/',
    scope: 'user-home',
    access: 'read-write',
    retention:
      'Antigravity workspace state (`burnoff_breaker_state_*`, `read_snapshots_*`, `active_scopes.json`, `burnoff_snoozes.json`)'
  },
  {
    path: '~/.burnoff/state/<hash>/fires.jsonl',
    scope: 'user-home',
    access: 'read-write',
    retention:
      'Local rule-fire log (`0600`); 512 KB rotation to `fires.1.jsonl`, 30-day TTL prune via opportunistic GC (`guards.fireLog: "off"` to disable)'
  },
  {
    path: '~/.burnoff/diagnostics.jsonl',
    scope: 'user-home',
    access: 'read-write',
    retention:
      'Suppressed non-benign fail-open diagnostics (`0600`, 256 KB rotation to `diagnostics.1.jsonl`; includes `ENOENT`/`EEXIST` when `BURNOFF_DEBUG=1`)'
  },
  {
    path: '~/.burnoff/bin/hook-shim.mjs',
    scope: 'user-home / workspace',
    access: 'read-write (when package path has spaces)',
    retention: 'Space-free Antigravity shim (`~/.burnoff/bin/` or `.burnoff/hook-shim.mjs`); removed on `uninstall`'
  },
  {
    path: '.burnoff-ci/pr-summary.json',
    scope: 'workspace (explicit `--write-summary`)',
    access: 'read-write',
    retention: 'Zero-secret scrubbed PR usage summary for ephemeral GitHub Actions runners'
  },
  {
    path: 'BURNOFF_HOOK_TRACE_PATH',
    scope: 'opt-in debug env var',
    access: 'write-only (when env var set)',
    retention: 'Optional local JSONL hook timing trace; disabled by default'
  },
  {
    path: '~/.claude/projects/**/*.jsonl',
    scope: 'user-home',
    access: 'read-only',
    retention: 'Claude Code transcripts scanned read-only by `preview`, `audit`, and `pr-cost`'
  },
  {
    path: '~/.gemini/antigravity/',
    scope: 'user-home',
    access: 'read-only',
    retention: 'Antigravity transcripts/SQLite DBs opened read-only by `preview`, `audit`, and `pr-cost`'
  }
]);

export default {
  BURNOFF_LOCAL_PATHS_MANIFEST
};
