/**
 * @file src/clients/antigravity.mjs
 * Google Antigravity hook adapter (supports both Antigravity 2.0 CLI/App and IDE v1/Cascade).
 * Normalizes camelCase/PascalCase `toolCall` payloads into Burnoff's `CanonicalEvent` and
 * renders verdicts strictly in Antigravity's `exitCode: 0` JSON stdout contract.
 */

import { fileURLToPath } from 'node:url';

export const CLIENT_ID = 'antigravity';

function normalizeWorkspaceUriOrPath(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^file:\/\//i.test(s)) {
    try {
      return fileURLToPath(s);
    } catch {
      try {
        return decodeURIComponent(s.replace(/^file:\/\/\/?/i, ''));
      } catch {
        return s.replace(/^file:\/\/\/?/i, '');
      }
    }
  }
  return s;
}

const ANTIGRAVITY_TOOL_MAP = Object.freeze({
  run_command: 'Bash',
  bash: 'Bash',
  read_file: 'Read',
  view_file: 'Read',
  read: 'Read',
  write_file: 'Write',
  write_to_file: 'Write',
  write: 'Write',
  edit_file: 'Edit',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  edit: 'Edit',
  grep_search: 'Grep',
  grep: 'Grep',
  find_by_name: 'Glob',
  list_dir: 'Glob',
  glob: 'Glob',
  invoke_subagent: 'Task',
  task: 'Task',
  read_url_content: 'WebFetch',
  web_fetch: 'WebFetch',
  webfetch: 'WebFetch'
});

function toSnakeLower(name = '') {
  return String(name || '')
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase();
}

/**
 * Returns true if the payload matches Google Antigravity's camelCase `toolCall` / `conversationId` contract.
 * @param {Record<string, any>} [payload]
 */
export function detect(payload = {}) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.toolCall && typeof payload.toolCall === 'object') return true;
  if (typeof payload.conversationId === 'string' && payload.conversationId.length > 0) return true;
  if (Array.isArray(payload.workspacePaths) && payload.workspacePaths.length > 0) return true;
  return false;
}

function mapToolName(rawName, args = {}) {
  const key = String(rawName || '').trim();
  if (!key) return '';
  const snake = toSnakeLower(key);
  if (ANTIGRAVITY_TOOL_MAP[snake]) {
    return ANTIGRAVITY_TOOL_MAP[snake];
  }
  if (snake === 'call_mcp_tool') {
    const server = String(args.ServerName || args.serverName || args.server || 'server').trim();
    const tool = String(args.ToolName || args.toolName || args.tool || 'tool').trim();
    return `mcp__${server}__${tool}`;
  }
  if (snake.startsWith('mcp_') && !snake.startsWith('mcp__')) {
    const rest = key.slice(4);
    const sep = rest.indexOf('_');
    if (sep > 0) {
      return `mcp__${rest.slice(0, sep)}__${rest.slice(sep + 1)}`;
    }
    return `mcp__${rest}`;
  }
  return key;
}

function mapToolArgs(rawName, args = {}, payload = {}) {
  const lower = toSnakeLower(rawName);
  const mapped = { ...(args && typeof args === 'object' ? args : {}) };

  if (lower === 'run_command') {
    if (mapped.CommandLine !== undefined && mapped.command === undefined) {
      mapped.command = String(mapped.CommandLine);
    }
    if (mapped.Cwd !== undefined && mapped.cwd === undefined) {
      mapped.cwd = String(mapped.Cwd);
    } else if (mapped.cwd === undefined && payload.cwd) {
      mapped.cwd = String(payload.cwd);
    }
    return mapped;
  }

  if (lower === 'read_file' || lower === 'view_file') {
    const targetPath = mapped.AbsolutePath ?? mapped.Path ?? mapped.path ?? mapped.file_path ?? '';
    if (targetPath && mapped.file_path === undefined) {
      mapped.file_path = String(targetPath);
    }
    const startRaw = mapped.StartLine ?? mapped.start_line ?? mapped.offset;
    const endRaw = mapped.EndLine ?? mapped.end_line;
    if (startRaw !== undefined && startRaw !== null) {
      const startNum = Math.max(1, Math.floor(Number(startRaw) || 1));
      if (mapped.offset === undefined) mapped.offset = startNum;
      if (endRaw !== undefined && endRaw !== null && mapped.limit === undefined) {
        const endNum = Math.floor(Number(endRaw) || startNum);
        mapped.limit = Math.max(1, endNum - startNum + 1);
      }
    } else if (endRaw !== undefined && endRaw !== null && mapped.limit === undefined) {
      const endNum = Math.max(1, Math.floor(Number(endRaw) || 1));
      mapped.offset = 1;
      mapped.limit = endNum;
    }
    return mapped;
  }

  if (
    lower === 'write_file' ||
    lower === 'write_to_file' ||
    lower === 'edit_file' ||
    lower === 'replace_file_content' ||
    lower === 'multi_replace_file_content'
  ) {
    const targetPath = mapped.AbsolutePath ?? mapped.Path ?? mapped.TargetFile ?? mapped.path ?? mapped.file_path ?? '';
    if (targetPath && mapped.file_path === undefined) {
      mapped.file_path = String(targetPath);
    }
    return mapped;
  }

  if (lower === 'grep_search') {
    if (mapped.SearchPath !== undefined && mapped.path === undefined) {
      mapped.path = String(mapped.SearchPath);
    }
    if (mapped.Query !== undefined && mapped.pattern === undefined) {
      mapped.pattern = String(mapped.Query);
    }
    return mapped;
  }

  if (lower === 'find_by_name' || lower === 'list_dir') {
    const dir = mapped.SearchDirectory ?? mapped.DirectoryPath ?? mapped.path;
    if (dir !== undefined && mapped.path === undefined) {
      mapped.path = String(dir);
    }
    if (mapped.Pattern !== undefined && mapped.pattern === undefined) {
      mapped.pattern = String(mapped.Pattern);
    }
    return mapped;
  }

  if (lower === 'read_url_content') {
    if (mapped.Url !== undefined && mapped.url === undefined) {
      mapped.url = String(mapped.Url);
    }
    return mapped;
  }

  return mapped;
}

/**
 * Normalizes a Google Antigravity hook payload into Burnoff's `CanonicalEvent`.
 */
export function normalize(payload = {}, options = {}) {
  if (payload && payload.__canonical === true && payload.client === CLIENT_ID) {
    return payload;
  }
  const toolCall = payload.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall : {};
  const rawToolName = String(toolCall.name || payload.toolName || payload.tool_name || '');
  const rawArgs =
    toolCall.args && typeof toolCall.args === 'object'
      ? { ...toolCall.args }
      : payload.args && typeof payload.args === 'object'
        ? { ...payload.args }
        : {};
  const toolInput = mapToolArgs(rawToolName, rawArgs, payload);
  const canonicalToolName = mapToolName(rawToolName, rawArgs);

  const firstWorkspace =
    Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]
      ? normalizeWorkspaceUriOrPath(payload.workspacePaths[0])
      : '';
  const cwd = normalizeWorkspaceUriOrPath(payload.cwd || firstWorkspace || options.cwd || '');
  const hasErrorStr = typeof payload.error === 'string' && payload.error.trim().length > 0;

  return {
    __canonical: true,
    client: CLIENT_ID,
    hookEventName: String(payload.hookEventName || payload.hook_event_name || ''),
    sessionId: String(payload.conversationId || payload.sessionId || payload.session_id || 'default'),
    cwd,
    toolName: canonicalToolName,
    rawToolName,
    toolInput,
    rawArgs,
    toolUseId: String(toolCall.id || payload.toolUseId || payload.tool_use_id || ''),
    model: String(payload.modelName || (typeof payload.model === 'string' ? payload.model : payload.model?.id) || ''),
    lastUserInput: String(payload.lastUserInput || payload.prompt || ''),
    transcriptPath: String(payload.transcriptPath || payload.transcript_path || ''),
    failed: hasErrorStr || payload.isError === true || payload.is_error === true,
    raw: payload
  };
}

/**
 * Renders a `PreToolUse` engine result into Antigravity's JSON stdout contract.
 * Always exits with code 0 and never emits `hookSpecificOutput`.
 */
export function renderPre(engineResult = {}) {
  const verdict = engineResult.verdict || null;

  if (engineResult.exitCode === 2 || verdict?.decision === 'deny') {
    const reason = String(engineResult.stderr || verdict?.reason || 'Blocked by Burnoff guardrail').trim();
    return {
      ...engineResult,
      exitCode: 0,
      stdout: JSON.stringify({ decision: 'deny', reason }),
      stderr: ''
    };
  }

  if (verdict?.decision === 'ask' || verdict?.decision === 'force_ask') {
    const decision = verdict.decision === 'force_ask' ? 'force_ask' : 'ask';
    const reason = String(verdict?.reason || 'Requires user confirmation').trim();
    return {
      ...engineResult,
      exitCode: 0,
      stdout: JSON.stringify({ decision, reason }),
      stderr: ''
    };
  }

  if (
    verdict?.updatedInput &&
    (verdict.updatedInput.offset !== undefined || verdict.updatedInput.limit !== undefined)
  ) {
    const startLine = Math.max(1, Math.floor(Number(verdict.updatedInput.offset || 1)));
    const limit = Math.max(1, Math.floor(Number(verdict.updatedInput.limit || 250)));
    const endLine = startLine + limit - 1;
    const out = {
      decision: 'allow',
      overwrite: {
        StartLine: startLine,
        EndLine: endLine
      }
    };
    out.reason = verdict.reason
      ? String(verdict.reason).trim()
      : `[Burnoff DET-06] Bounded read clamped to lines ${startLine}-${endLine}.`;
    return {
      ...engineResult,
      exitCode: 0,
      stdout: JSON.stringify(out),
      stderr: ''
    };
  }

  const out = { decision: 'allow' };
  const isSilentCoach = Boolean(engineResult.coachFire || engineResult.coachSilent || verdict?.coachSilent);
  const advisory = isSilentCoach ? null : verdict?.additionalContext || verdict?.reason;
  if (advisory) {
    out.reason = String(advisory).trim();
  }
  return {
    ...engineResult,
    exitCode: 0,
    stdout: JSON.stringify(out),
    stderr: ''
  };
}

/**
 * Renders a `PostToolUse` result into Antigravity's `{}` stdout contract.
 */
export function renderPost(engineResult = {}) {
  return {
    ...engineResult,
    exitCode: 0,
    stdout: '{}',
    stderr: ''
  };
}

/**
 * Renders a fail-open JSON response on internal hook faults so Antigravity receives valid JSON.
 */
export function renderFailOpen(reason, hookEventName = 'PreToolUse') {
  const msg = String(reason || 'Unexpected hook diagnostic').trim();
  const stdout = hookEventName === 'PostToolUse' ? '{}' : JSON.stringify({ decision: 'allow' });
  return {
    exitCode: 0,
    stdout,
    stderr: `[Burnoff ${hookEventName} Diagnostic] ${msg}\n`
  };
}

export default {
  CLIENT_ID,
  detect,
  normalize,
  renderPre,
  renderPost,
  renderFailOpen
};
