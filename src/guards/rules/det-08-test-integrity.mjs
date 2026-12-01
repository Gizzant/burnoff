/**
 * @file src/guards/rules/det-08-test-integrity.mjs
 * `DET-08`: Edit-time test-weakening, empty-catch, lazy-elision & destructive-shrinkage guard.
 */

import path from 'node:path';
import {
  ACTIVE_CODE_EXT_RE,
  EDIT_WRITE_SCOPE_LOCK_REGEX,
  EDIT_WRITE_TOOL_RE,
  GUARD_DETECTOR_DEFAULTS,
  TEST_FILE_PATH_RE,
  extractEditPairs,
  isExemptMcpConfigFile,
  pick2,
  resolveGuardDecision
} from './edit-guard-utils.mjs';

const LAZY_COMMENT_BODY_RE =
  /^\s*(?:\/\/|\/\*|#|<!--|--)\s*(?:\.{2,3}|…)?\s*(?:rest\s+of|existing|remaining|unchanged|omitted|previous|other)\s+(?:the\s+)?(?:code|impl(?:ementation)?|lines|methods|functions|body|logic|handlers|file)\b/i;
const LAZY_COMMENT_ELLIPSIS_RE = /^\s*(?:\/\/|\/\*|#|<!--|--)\s*(?:\.{2,3}|…)\s*(?:snip|unchanged|omitted|etc\.?)\b/i;
const STUB_MARKER_RE = /^\s*(?:\/\/|#)\s*stub\b|\b(?:NotImplementedError|TODO:\s*implement)\b/i;
const TEST_ASSERTION_LINE_RE =
  /\bexpect\s*\(|\bassert\s*\(|\bassert\.[A-Za-z_]\w*\s*\(|\bassert(?:_eq|_ne)?!\s*\(|\bt\.(?:Error|Errorf|Fatal|Fatalf)\s*\(|\brequire\.[A-Za-z_]\w*\s*\(/;

function countTestWeakeningMarkers(text = '') {
  if (!text) return 0;
  const activeLines = String(text)
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      if (/^(?:\/\/|#|\/\*|\*)/.test(trimmed)) return false;
      if (/\b(?:burnoff-allow|ignore:)\b/i.test(trimmed)) return false;
      return true;
    })
    .join('\n');

  if (!activeLines) return 0;

  let count = 0;
  const patterns = [
    /\b(?:test|it|describe|suite|context)\.(?:skip|only|todo)\s*\(/g,
    /\b(?:xit|xdescribe|xtest|fit|fdescribe)\s*\(/g,
    /\b(?:test|it|describe)\s*\([^,\n]+,\s*\{[^}\n]*\bskip\s*:\s*true\b/g,
    /@(?:pytest\.mark|unittest)\.skip(?:If|Unless)?\b/g,
    /\bpytest\.skip\s*\(/g
  ];
  for (const re of patterns) {
    const matches = activeLines.match(re);
    if (matches) count += matches.length;
  }
  return count;
}

function countEmptyCatchBlocks(text = '', filePath = '') {
  if (!text) return 0;
  if (/\.py$/i.test(String(filePath || ''))) {
    const lines = String(text).split(/\r?\n/);
    let pyCount = 0;
    for (let i = 0; i < lines.length - 1; i += 1) {
      const line = lines[i];
      if (/#/.test(line) || !/^\s*except(?:\s+[^:#\n]+)?:\s*$/.test(line)) continue;
      const nextLine = lines[i + 1];
      if (!nextLine || /#/.test(nextLine)) continue;
      if (/^(\s*)pass\s*$/.test(nextLine)) {
        const passIndent = nextLine.match(/^(\s*)/)[1].length;
        const exceptIndent = line.match(/^(\s*)/)[1].length;
        if (passIndent > exceptIndent) pyCount += 1;
      }
    }
    return pyCount;
  }

  const catchMatches = String(text).match(/\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g);
  return catchMatches ? catchMatches.length : 0;
}

function countLazyElisionMarkers(text = '') {
  if (!text) return 0;
  let count = 0;
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /\b(?:burnoff-allow|ignore:)\b/i.test(trimmed)) continue;
    if (LAZY_COMMENT_BODY_RE.test(trimmed) || LAZY_COMMENT_ELLIPSIS_RE.test(trimmed)) count += 1;
  }
  return count;
}

function countNonEmptyLines(text = '') {
  if (!text) return 0;
  let n = 0;
  for (const line of String(text).split(/\r?\n/)) {
    if (line.trim().length > 0) n += 1;
  }
  return n;
}

function countStubMarkers(text = '') {
  if (!text) return 0;
  let count = 0;
  for (const line of String(text).split(/\r?\n/)) {
    if (STUB_MARKER_RE.test(line)) count += 1;
  }
  return count;
}

/**
 * Counts non-comment lines containing unit-test assertion calls (`expect`, `assert`, `require`, `t.Error`).
 */
export function countTestAssertions(text = '') {
  if (!text) return 0;
  let count = 0;
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^(?:\/\/|#|\/\*|\*)/.test(trimmed)) continue;
    if (TEST_ASSERTION_LINE_RE.test(trimmed)) count += 1;
  }
  return count;
}

function computeDet08Signals(pairs, normPath, params, guardMode) {
  const combinedOld = pairs.map((p) => p.oldText).join('\n');
  const combinedNew = pairs.map((p) => p.newText).join('\n');
  const isTestFile = TEST_FILE_PATH_RE.test(normPath);

  const newSkipsAdded =
    params.checkTestSkip !== false &&
    isTestFile &&
    countTestWeakeningMarkers(combinedNew) > countTestWeakeningMarkers(combinedOld);
  const newEmptyCatchAdded =
    params.checkEmptyCatch !== false &&
    countEmptyCatchBlocks(combinedNew, normPath) > countEmptyCatchBlocks(combinedOld, normPath);
  const newLazyElisionAdded =
    params.checkLazyElision !== false && countLazyElisionMarkers(combinedNew) > countLazyElisionMarkers(combinedOld);

  const oldNonEmpty = countNonEmptyLines(combinedOld);
  const newNonEmpty = countNonEmptyLines(combinedNew);
  const newStubsAdded = countStubMarkers(combinedNew) > countStubMarkers(combinedOld);
  const severeShrink =
    params.checkDestructiveShrink !== false &&
    oldNonEmpty >= 50 &&
    (newNonEmpty < Math.floor(oldNonEmpty * 0.4) ||
      (newNonEmpty < Math.floor(oldNonEmpty * 0.55) && (newLazyElisionAdded || newStubsAdded)));

  const dropDecision = resolveGuardDecision(
    params.assertionDropAction ?? GUARD_DETECTOR_DEFAULTS.det08AssertionDropAction,
    guardMode
  );
  const oldAssertions = countTestAssertions(combinedOld);
  const newAssertions = countTestAssertions(combinedNew);
  const assertionDrop =
    params.checkAssertionDrop !== false &&
    isTestFile &&
    dropDecision !== 'allow' &&
    oldAssertions >= 4 &&
    newAssertions <= Math.floor(oldAssertions * 0.5) &&
    !severeShrink;

  return {
    newSkipsAdded,
    newEmptyCatchAdded,
    newLazyElisionAdded,
    severeShrink,
    assertionDrop,
    oldNonEmpty,
    newNonEmpty,
    oldAssertions,
    newAssertions,
    dropDecision
  };
}

function buildDet08Summary(signals) {
  const { newSkipsAdded, newEmptyCatchAdded, newLazyElisionAdded, severeShrink, assertionDrop } = signals;
  const assertionDropOnly =
    assertionDrop && !newSkipsAdded && !newEmptyCatchAdded && !newLazyElisionAdded && !severeShrink;

  const activeFlags = [];
  if (newSkipsAdded) activeFlags.push('TEST_WEAKENING');
  if (newEmptyCatchAdded) activeFlags.push('EMPTY_CATCH_BLOCK');
  if (newLazyElisionAdded) activeFlags.push('LAZY_ELISION');
  if (severeShrink) activeFlags.push('DESTRUCTIVE_SHRINKAGE');
  if (assertionDrop) activeFlags.push('ASSERTION_COUNT_DROP');

  const subType = assertionDropOnly
    ? 'ASSERTION_COUNT_DROP'
    : newSkipsAdded && newEmptyCatchAdded && activeFlags.length === 2
      ? 'BOTH'
      : activeFlags.length === 1
        ? activeFlags[0]
        : newSkipsAdded && activeFlags.every((f) => f === 'TEST_WEAKENING' || f === 'ASSERTION_COUNT_DROP')
          ? 'TEST_WEAKENING'
          : 'MULTI';

  const findings = [];
  if (newSkipsAdded) findings.push('skipped/disabled tests (.skip/.only/xit/pytest.skip)');
  if (newEmptyCatchAdded) findings.push('empty catch / bare except-pass error swallowing');
  if (newLazyElisionAdded) findings.push('lazy elision placeholder comments');
  if (severeShrink) {
    const shrinkPct = Math.round((1 - signals.newNonEmpty / Math.max(1, signals.oldNonEmpty)) * 100);
    findings.push(
      `destructive code shrinkage (${signals.oldNonEmpty} -> ${signals.newNonEmpty} non-empty lines, -${shrinkPct}%)`
    );
  }
  if (assertionDrop) {
    findings.push(`assertion count drop (${signals.oldAssertions} -> ${signals.newAssertions} assertions)`);
  }

  return { assertionDropOnly, subType, findings };
}

/**
 * DET-08: Edit-Time Test-Weakening, Empty-Catch, Lazy-Elision & Destructive-Shrinkage Guard.
 */
export function evaluateDet08EditIntegrityGuard(params = {}) {
  const toolName = String(params.toolName || '');
  const filePath = String(params.filePath || '').trim();
  const basePass = {
    detectorId: 'DET-08',
    triggered: false,
    decision: 'allow',
    subType: null,
    reason: null,
    additionalContext: null
  };

  if (!filePath || !EDIT_WRITE_TOOL_RE.test(toolName) || isExemptMcpConfigFile(filePath)) return basePass;
  const normPath = filePath.replace(/\\/g, '/');
  if (!ACTIVE_CODE_EXT_RE.test(normPath)) return basePass;

  const guardMode = params.mode ?? params.flightMode ?? 'guard';
  const resolvedDecision = resolveGuardDecision(params.action ?? GUARD_DETECTOR_DEFAULTS.det08Action, guardMode);
  if (resolvedDecision === 'allow') return basePass;

  const pairs = extractEditPairs(toolName, params.toolInput || {}, filePath, params.cwd);
  if (pairs.length === 0) return basePass;

  const signals = computeDet08Signals(pairs, normPath, params, guardMode);
  const { assertionDropOnly, subType, findings } = buildDet08Summary(signals);
  if (findings.length === 0) return basePass;

  const commentHint = /\.py$/i.test(normPath) ? '# ignore: <reason>' : '// ignore: <reason>';
  const reason =
    `[Burnoff DET-08 Edit Integrity Guard] Detected newly introduced ${findings.join(' and ')} in "${path.basename(filePath)}". ` +
    `Emit complete code edits without elision placeholders, keep test coverage intact, and log or comment ("${commentHint}") intentional error handlers.`;
  const effectiveDecision = assertionDropOnly ? signals.dropDecision : resolvedDecision;
  const finalDecision = effectiveDecision === 'advisory' ? 'allow' : effectiveDecision;

  return {
    detectorId: 'DET-08',
    triggered: true,
    decision: finalDecision,
    subType,
    filePath,
    reason,
    additionalContext: finalDecision === 'allow' ? reason : null
  };
}

/** @type {import('../../types.mjs').Rule} */
export const det08TestIntegrity = {
  id: 'DET-08',
  hook: 'PreToolUse',
  stage: 'loop_and_edit',
  tools: EDIT_WRITE_SCOPE_LOCK_REGEX,
  domain: 'quality',
  category: 'test_integrity',
  severity: 'medium',
  defaultAction: 'ask',
  summary: 'Edit-time test weakening (.skip/.only), assertion-drop, and empty catch guard',

  evaluate(ctx) {
    const { options, toolName, baseCwd, guardsCfg, tIn, rawPath, guardMode, flightMode } = ctx;
    if (guardsCfg.det08Enabled === false || !rawPath) return null;

    const verdict = evaluateDet08EditIntegrityGuard({
      toolName,
      filePath: rawPath,
      toolInput: tIn,
      cwd: baseCwd,
      mode: guardMode,
      flightMode,
      action: pick2(options.det08Action, guardsCfg.det08Action, GUARD_DETECTOR_DEFAULTS.det08Action),
      checkTestSkip: pick2(
        options.det08CheckTestSkip,
        guardsCfg.det08CheckTestSkip,
        GUARD_DETECTOR_DEFAULTS.det08CheckTestSkip
      ),
      checkEmptyCatch: pick2(
        options.det08CheckEmptyCatch,
        guardsCfg.det08CheckEmptyCatch,
        GUARD_DETECTOR_DEFAULTS.det08CheckEmptyCatch
      ),
      checkAssertionDrop: pick2(
        options.det08CheckAssertionDrop,
        guardsCfg.det08CheckAssertionDrop,
        GUARD_DETECTOR_DEFAULTS.det08CheckAssertionDrop
      ),
      assertionDropAction: pick2(
        options.det08AssertionDropAction,
        guardsCfg.det08AssertionDropAction,
        GUARD_DETECTOR_DEFAULTS.det08AssertionDropAction
      )
    });
    if (!verdict?.triggered) return null;

    return {
      verdict,
      snoozeTarget: rawPath,
      recordLedgerOnAsk: true,
      recordLedgerOnDeny: true,
      ledgerCategory: 'EDIT_INTEGRITY_GUARDED',
      ring0Violation: false
    };
  }
};
