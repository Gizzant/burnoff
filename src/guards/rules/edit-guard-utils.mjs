/**
 * @file src/guards/rules/edit-guard-utils.mjs
 * Shared constants, path helpers, decision resolver, and edit-diff utilities
 * for PreToolUse rules (`DET-07`, `DET-08`, `DET-09`, `DET-10`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { normalizePlatformPathKey } from '../../../hooks/hook-io.mjs';

export const GUARD_DETECTOR_DEFAULTS = Object.freeze({
  det07Enabled: true,
  det07Action: 'ask',
  det07ReadBypassMaxBytes: 16_384,
  det07ReadBypassMaxLines: 250,
  det08Enabled: true,
  det08Action: 'ask',
  det08CheckTestSkip: true,
  det08CheckEmptyCatch: true,
  det08CheckAssertionDrop: true,
  det08AssertionDropAction: 'advisory',
  det09Enabled: true,
  det09Action: 'advisory',
  det09MaxEditsPerFile: 5,
  det09WindowSec: 300,
  det10Enabled: true,
  det10Action: 'ask'
});

export const EDIT_WRITE_TOOL_RE =
  /^(?:Edit|Write|MultiEdit|NotebookEdit|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content)$/i;

export const EDIT_WRITE_SCOPE_LOCK_REGEX = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/i;

export const WRITE_TOOL_REGEX = /^(?:Write|write_file|write_to_file)$/i;

export const ACTIVE_CODE_EXT_RE =
  /\.(?:mjs|cjs|js|jsx|ts|tsx|py|go|rs|java|kt|kts|cs|cpp|cc|c|rb|php|swift|scala|vue|svelte)$/i;

export const TEST_FILE_PATH_RE =
  /(?:^|\/)(?:tests?|__tests__|spec)(?:\/|$)|\.(?:test|spec)\.[^./]+$|(?:^|\/)test_[^/]+\.py$/i;

const VERIFICATION_SHELL_RE =
  /\b(?:npm\s+(?:test|run\s+(?:test|build|lint|check|typecheck)\b)|npx\s+(?:vitest|jest|mocha|tsc|eslint|prettier|playwright|cypress|burnoff\s+(?:doctor|audit))\b|pnpm\s+(?:test|build|lint)|yarn\s+(?:test|build|lint)|node\s+--test\b|pytest\b|python(?:3)?\s+-m\s+(?:pytest|unittest)\b|cargo\s+(?:test|check|build|clippy)\b|go\s+(?:test|vet|build)\b|dotnet\s+(?:test|build)\b|mvn\s+test\b|gradle\s+test\b|tsc\b|eslint\b|ruff\b|mypy\b|git\s+(?:stash|commit|status|diff)\b)/i;

const EXEMPT_MCP_CONFIG_RE = /^(?:\.mcp\.json|mcp_config\.json)$/i;

export function pick2(a, b, fallback) {
  if (a !== undefined) return a;
  return b !== undefined ? b : fallback;
}

export function pick3(a, b, c, fallback) {
  for (const val of [a, b, c]) {
    if (val !== undefined) return val;
  }
  return fallback;
}

/**
 * Resolves the enforcement decision (`allow` | `advisory` | `ask` | `deny`) for edit/output guard detectors.
 */
export function resolveGuardDecision(configuredAction = 'ask', guardMode = 'guard') {
  const mode = String(guardMode || 'guard')
    .trim()
    .toLowerCase();
  const action = String(configuredAction || 'ask')
    .trim()
    .toLowerCase();

  if (mode === 'off' || mode === 'disabled') {
    return 'allow';
  }
  if (mode === 'advisory' || mode === 'warn') {
    return 'advisory';
  }
  if (mode === 'strict' || mode === 'auto' || mode === 'auto_pilot') {
    return action === 'advisory' ? 'advisory' : 'deny';
  }
  if (action === 'deny') return 'deny';
  if (action === 'advisory' || action === 'allow') return 'advisory';
  return 'ask';
}

/**
 * Returns true if the shell command represents a verification/test/build/lint/checkpoint step
 * whose successful execution clears `DET-09` same-file edit thrash history.
 */
export function isVerificationShellCommand(command = '') {
  return VERIFICATION_SHELL_RE.test(String(command || ''));
}

/**
 * Normalizes a target file path to a consistent POSIX key for `DET-09` edit-thrash tracking.
 */
export function normalizeEditThrashPath(filePath = '', cwd = '') {
  const raw = String(filePath || '').trim();
  if (!raw) return '';
  const resolved = cwd
    ? path.isAbsolute(raw)
      ? path.resolve(raw)
      : path.resolve(String(cwd), raw)
    : path.resolve(raw);
  return normalizePlatformPathKey(resolved);
}

export function isExemptMcpConfigFile(filePath = '') {
  const base = path.basename(String(filePath || '').trim());
  return EXEMPT_MCP_CONFIG_RE.test(base);
}

function extractWriteToolPair(toolName, writeContent, filePath, cwd) {
  let oldText = '';
  if (WRITE_TOOL_REGEX.test(toolName) && filePath) {
    const baseDir = cwd ? path.resolve(String(cwd)) : process.cwd();
    const absPath = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(baseDir, filePath);
    try {
      if (fs.existsSync(absPath)) {
        const st = fs.statSync(absPath);
        if (st.isFile() && st.size <= 524_288) oldText = fs.readFileSync(absPath, 'utf8');
      }
    } catch {
      oldText = ''; // ignore: unreadable existing target falls back to empty oldText
    }
  }
  return [{ oldText, newText: String(writeContent) }];
}

export function extractEditPairs(toolName, toolInput = {}, filePath = '', cwd = '') {
  if (Array.isArray(toolInput.edits)) {
    return toolInput.edits.map((e) => ({
      oldText: String(e?.old_string || ''),
      newText: String(e?.new_string || '')
    }));
  }
  if (Array.isArray(toolInput.ReplacementChunks)) {
    return toolInput.ReplacementChunks.map((c) => ({
      oldText: String(c?.TargetContent || ''),
      newText: String(c?.ReplacementContent || '')
    }));
  }
  if (
    toolInput.new_string !== undefined ||
    toolInput.Replacement !== undefined ||
    toolInput.ReplacementContent !== undefined
  ) {
    return [
      {
        oldText: String(toolInput.old_string ?? toolInput.Target ?? toolInput.TargetContent ?? ''),
        newText: String(toolInput.new_string ?? toolInput.Replacement ?? toolInput.ReplacementContent ?? '')
      }
    ];
  }
  const writeContent = toolInput.content ?? toolInput.Content ?? toolInput.CodeContent ?? toolInput.new_source;
  if (writeContent !== undefined) return extractWriteToolPair(toolName, writeContent, filePath, cwd);
  return [];
}
