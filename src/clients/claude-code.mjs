/**
 * @file src/clients/claude-code.mjs
 * Claude Code hook adapter: normalizes Claude Code `stdin` payloads into Burnoff's
 * canonical event shape and renders verdicts in Claude Code's exit-code/JSON contract.
 */

import { resolveEffortLevel } from '../config/effort.mjs';

export const CLIENT_ID = 'claude-code';

/**
 * Returns true if the payload resembles a Claude Code hook event.
 * @param {Record<string, any>} [payload]
 */
export function detect(payload = {}) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.toolCall && typeof payload.toolCall === 'object') return false;
  if (payload.conversationId || Array.isArray(payload.workspacePaths)) return false;
  return Boolean(
    payload.tool_name || payload.toolName || payload.session_id || payload.sessionId || payload.hook_event_name
  );
}

/**
 * Normalizes a Claude Code hook payload into Burnoff's `CanonicalEvent`.
 * @param {Record<string, any>} [payload]
 * @param {Record<string, any>} [options]
 */
export function normalize(payload = {}, options = {}) {
  if (payload && payload.__canonical === true && payload.client === CLIENT_ID) {
    return payload;
  }
  const hookEventName = String(payload.hook_event_name || payload.hookEventName || '');
  let rawToolName = String(payload.tool_name || payload.toolName || '');
  let toolInput =
    payload.tool_input && typeof payload.tool_input === 'object'
      ? payload.tool_input
      : payload.toolInput && typeof payload.toolInput === 'object'
        ? payload.toolInput
        : payload.args && typeof payload.args === 'object'
          ? payload.args
          : {};
  if (hookEventName === 'PreSkillShellCommand') {
    const skillCommand = payload.command ?? payload.shell_command ?? payload.command_name ?? toolInput.command ?? '';
    if (!rawToolName) {
      rawToolName = 'Bash';
    }
    toolInput = {
      ...toolInput,
      ...(skillCommand ? { command: String(skillCommand) } : {})
    };
  }
  const model =
    typeof payload.model === 'string'
      ? payload.model
      : payload.model?.id || payload.model?.model_id || payload.modelId || payload.model_id || '';
  // Claude Code sends `effort: { level }`; never `String()`-coerce it (`"[object object]"`).
  const effort = resolveEffortLevel(payload, options);

  return {
    __canonical: true,
    client: CLIENT_ID,
    hookEventName,
    sessionId: String(payload.session_id || payload.sessionId || 'default'),
    cwd: String(payload.cwd || options.cwd || ''),
    toolName: rawToolName,
    rawToolName,
    toolInput,
    rawArgs: toolInput,
    toolUseId: String(payload.tool_use_id || payload.toolUseId || payload.turn_id || payload.turnId || ''),
    agentId: payload.agent_id ?? payload.agentId ?? null,
    parentToolUseId: payload.parent_tool_use_id ?? payload.parentToolUseId ?? null,
    isSidechain: Boolean(payload.isSidechain ?? payload.is_sidechain),
    model: String(model || ''),
    effort,
    lastUserInput: String(payload.prompt || payload.lastUserInput || ''),
    transcriptPath: String(payload.transcript_path || payload.transcriptPath || ''),
    failed: hookEventName === 'PostToolUseFailure' ? true : undefined,
    raw: payload
  };
}

/**
 * Renders a `PreToolUse` or `PreSkillShellCommand` engine result into Claude Code's stdout/stderr/exitCode contract.
 */
export function renderPre(engineResult = {}, options = {}) {
  const verdict = engineResult.verdict || null;
  const hookEventName = String(options.hookEventName || engineResult.hookEventName || '');
  if (hookEventName === 'PreSkillShellCommand') {
    const detectorId = String(verdict?.detectorId || verdict?.ruleId || '');
    const isRing0Ask = verdict?.decision === 'ask' && /^(?:DET-01|DET-02)$/i.test(detectorId);
    if (engineResult.exitCode === 2 || verdict?.decision === 'deny' || isRing0Ask) {
      const reason = String(engineResult.stderr || verdict?.reason || 'Blocked by Burnoff guardrail').trim();
      return {
        ...engineResult,
        exitCode: 2,
        stdout: '',
        stderr: reason
      };
    }
    return {
      ...engineResult,
      exitCode: 0,
      stdout: '',
      stderr: ''
    };
  }

  if (engineResult.exitCode === 2 || verdict?.decision === 'deny') {
    const reason = String(engineResult.stderr || verdict?.reason || 'Blocked by Burnoff guardrail').trim();
    return {
      ...engineResult,
      exitCode: 2,
      stdout: '',
      stderr: reason
    };
  }

  if (engineResult.stdout) {
    return {
      ...engineResult,
      exitCode: 0,
      stderr: ''
    };
  }

  if (verdict?.decision === 'ask') {
    const askOut = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason: String(verdict.reason || 'Requires confirmation').trim()
      }
    };
    return {
      ...engineResult,
      exitCode: 0,
      stdout: JSON.stringify(askOut),
      stderr: ''
    };
  }

  if (verdict?.updatedInput) {
    const allowOut = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: verdict.updatedInput,
        ...(verdict.reason ? { additionalContext: verdict.reason } : {})
      }
    };
    return {
      ...engineResult,
      exitCode: 0,
      stdout: JSON.stringify(allowOut),
      stderr: ''
    };
  }

  if (verdict?.additionalContext || verdict?.reason) {
    const advOut = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: String(verdict.additionalContext || verdict.reason)
      }
    };
    return {
      ...engineResult,
      exitCode: 0,
      stdout: JSON.stringify(advOut),
      stderr: ''
    };
  }

  return {
    ...engineResult,
    exitCode: 0,
    stdout: '',
    stderr: ''
  };
}

/**
 * Renders a `PostToolUse` engine result into Claude Code's stdout/stderr/exitCode contract.
 */
export function renderPost(engineResult = {}) {
  return {
    ...engineResult,
    exitCode: 0,
    stdout: engineResult.stdout || '',
    stderr: ''
  };
}

/**
 * Renders a fail-open diagnostic response on internal hook errors.
 */
export function renderFailOpen(reason, hookEventName = 'PreToolUse') {
  const msg = String(reason || 'Unexpected hook diagnostic').trim();
  return {
    exitCode: 0,
    stdout: '',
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
