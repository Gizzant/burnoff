/**
 * @file src/guards/rules/det-03-protected-files.mjs
 * DET-03: Protected migration, lockfile, and CI workflow modification ask gate.
 */

import { evaluateDet03ProtectedFilesAskGate } from '../shell-guard.mjs';

/** @type {import('../../types.mjs').Rule} */
export default {
  id: 'DET-03',
  hook: 'PreToolUse',
  stage: 'hard_safety',
  tools: '*',
  domain: 'safety',
  category: 'protected_files',
  severity: 'medium',
  defaultAction: 'ask',
  summary: 'Protected migration, lockfile, and CI workflow modification ask gate',

  evaluate(ctx) {
    const { guardsCfg, toolName, rawPath } = ctx;
    if (guardsCfg.det03Enabled === false) return null;

    const verdict = evaluateDet03ProtectedFilesAskGate({
      toolName,
      filePath: rawPath
    });
    if (!verdict?.triggered || verdict.decision !== 'ask') return null;

    return {
      verdict,
      snoozeTarget: rawPath
    };
  }
};
