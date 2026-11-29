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
    retention: 'Concurrent subagent scope locks (`DET-20`, 120s TTL, released on PostToolUse / SubagentStop)'
  },
  {
    path: '~/.burnoff/run/*.sock',
    scope: 'user-home / IPC',
    access: 'read-write (opt-in daemon)',
    retention: 'Also `/tmp/bo-*.sock` (POSIX `0600`) or `\\\\.\\pipe\\burnoff-*` (Windows); 15m idle auto-reap'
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
