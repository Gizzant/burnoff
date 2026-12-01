/**
 * @file src/guards/rules/bo-sec-09-self-transcript.mjs
 * BO-SEC-09: Self-transcript JSONL read advisory to avoid echoing per-request cch= hashes.
 */

import { SHELL_TOOL_REGEX } from '../shell-guard.mjs';

const READ_TOOL_REGEX = /^(?:Read|read_file|view_file)$/i;
const SELF_TRANSCRIPT_JSONL_RE = /(?:^|[\\/])\.claude[\\/]projects[\\/][^\r\n'"]*?\.jsonl(?:\b|['"\s]|$)/i;

/** @type {import('../../types.mjs').Rule} */
export default {
  id: 'BO-SEC-09',
  hook: 'PreToolUse',
  stage: 'hard_safety',
  tools: '*',
  domain: 'security',
  category: 'self_transcript_read',
  severity: 'info',
  defaultAction: 'advisory',
  summary: 'Self-transcript JSONL read advisory avoiding cch= hash echo',

  evaluate(ctx) {
    const { guardsCfg, toolName, rawPath, command } = ctx;
    if (guardsCfg.selfTranscriptReadGuardEnabled === false) return null;

    const isSelfTranscriptTarget =
      ((READ_TOOL_REGEX.test(toolName) || /^(?:Grep|Glob)$/i.test(toolName)) &&
        SELF_TRANSCRIPT_JSONL_RE.test(rawPath)) ||
      (SHELL_TOOL_REGEX.test(toolName) && SELF_TRANSCRIPT_JSONL_RE.test(command));

    if (!isSelfTranscriptTarget) return null;

    return {
      action: 'advisory',
      verdict: {
        detectorId: 'BO-SEC-09',
        triggered: true,
        decision: 'allow',
        subType: 'SELF_TRANSCRIPT_READ',
        reason:
          '[Burnoff BO-SEC-09 Self-Transcript Read Advisory] Reading or shelling into ~/.claude/projects/.../*.jsonl risks echoing per-request cch= billing hashes back into context and busting the prompt cache (#40652). Prefer `npx burnoff audit` or strip cch= tokens before printing.'
      }
    };
  }
};
