/**
 * @file src/guards/rules/det-10-full-rewrite.mjs
 * `DET-10`: Full-file Write regurgitation guard on large existing files.
 */

import fs from 'node:fs';
import path from 'node:path';
import { noteSuppressed } from '../../storage/diagnostics.mjs';
import {
  GUARD_DETECTOR_DEFAULTS,
  WRITE_TOOL_REGEX,
  isExemptMcpConfigFile,
  resolveGuardDecision
} from './edit-guard-utils.mjs';

function readExistingSmallFileUtf8(filePath, cwd) {
  const baseDir = cwd ? path.resolve(String(cwd)) : process.cwd();
  const absPath = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(baseDir, filePath);
  try {
    if (!fs.existsSync(absPath)) return null;
    const st = fs.statSync(absPath);
    if (!st.isFile() || st.size === 0 || st.size > 524_288) return null;
    const text = fs.readFileSync(absPath, 'utf8');
    return text.includes('\0') ? null : text;
  } catch (err) {
    noteSuppressed('guards:det10_read_existing', err);
    return null;
  }
}

function countLines(text = '') {
  let count = 1;
  for (let idx = text.indexOf('\n'); idx !== -1; idx = text.indexOf('\n', idx + 1)) {
    count += 1;
  }
  return count;
}

function hasAtLeastLines(text = '', minLines = 1) {
  if (minLines <= 1) return true;
  let count = 1;
  for (let idx = text.indexOf('\n'); idx !== -1; idx = text.indexOf('\n', idx + 1)) {
    count += 1;
    if (count >= minLines) return true;
  }
  return false;
}

function splitNormalizedLines(text = '') {
  const lines = text.split('\n');
  if (text.includes('\r')) {
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].endsWith('\r')) lines[i] = lines[i].slice(0, -1);
    }
  }
  return lines;
}

function countSharedLineOverlap(oldLines, newLines) {
  const counts = new Map();
  for (const line of oldLines) counts.set(line, (counts.get(line) || 0) + 1);
  let sharedLines = 0;
  for (const line of newLines) {
    const c = counts.get(line) || 0;
    if (c > 0) {
      sharedLines += 1;
      counts.set(line, c - 1);
    }
  }
  return sharedLines;
}

/**
 * DET-10: Full-File Rewrite Regurgitation Guard.
 * Flags full-file `Write` operations on existing >=200-line files when >=85% of lines are unchanged.
 */
export function evaluateDet10FullFileRewriteGuard(params = {}) {
  const toolName = String(params.toolName || '');
  const filePath = String(params.filePath || '').trim();
  const basePass = {
    detectorId: 'DET-10',
    triggered: false,
    decision: 'allow',
    subType: null,
    unchangedRatio: 0,
    changedLines: 0,
    reason: null,
    additionalContext: null
  };

  if (!filePath || !WRITE_TOOL_REGEX.test(toolName) || isExemptMcpConfigFile(filePath)) return basePass;

  const guardMode = params.mode ?? params.flightMode ?? 'guard';
  const resolvedDecision = resolveGuardDecision(params.action ?? GUARD_DETECTOR_DEFAULTS.det10Action, guardMode);
  if (resolvedDecision === 'allow') return basePass;

  const toolInput = params.toolInput || {};
  const writeContent = toolInput.content ?? toolInput.Content ?? toolInput.CodeContent ?? toolInput.new_source;
  if (typeof writeContent !== 'string' || writeContent.length === 0) return basePass;
  if (!hasAtLeastLines(writeContent, 170)) return basePass;

  const oldText = readExistingSmallFileUtf8(filePath, params.cwd);
  if (oldText === null || !hasAtLeastLines(oldText, 200)) return basePass;

  let oldLineCount;
  let newLineCount;
  let sharedLines;
  if (oldText === writeContent) {
    oldLineCount = countLines(oldText);
    newLineCount = oldLineCount;
    sharedLines = oldLineCount;
  } else {
    const oldLines = splitNormalizedLines(oldText);
    const newLines = splitNormalizedLines(writeContent);
    oldLineCount = oldLines.length;
    newLineCount = newLines.length;
    sharedLines = countSharedLineOverlap(oldLines, newLines);
  }
  const unchangedRatio = sharedLines / oldLineCount;
  const changedLines = Math.max(oldLineCount, newLineCount) - sharedLines;
  const maxChangedAllowed = Math.max(60, Math.ceil(oldLineCount * 0.15));
  if (unchangedRatio < 0.85 || changedLines > maxChangedAllowed) return basePass;

  const pct = Math.round(unchangedRatio * 100);
  const estTok = Math.ceil(writeContent.length / 4);
  const reason =
    `[Burnoff DET-10 Full-File Rewrite Guard] ${toolName} rewrites ${newLineCount} lines (~${estTok.toLocaleString('en-US')} output tok) ` +
    `of "${path.basename(filePath)}" with ${pct}% (${sharedLines}/${oldLineCount}) unchanged lines (~${changedLines} changed). ` +
    `Use targeted Edit / MultiEdit hunks instead of regurgitating the entire file.`;
  const finalDecision = resolvedDecision === 'advisory' ? 'allow' : resolvedDecision;

  return {
    detectorId: 'DET-10',
    triggered: true,
    decision: finalDecision,
    subType: 'FULL_FILE_REWRITE',
    filePath,
    unchangedRatio: Number(unchangedRatio.toFixed(4)),
    changedLines,
    reason,
    additionalContext: finalDecision === 'allow' ? reason : null
  };
}

/** @type {import('../../types.mjs').Rule} */
export const det10FullRewrite = {
  id: 'DET-10',
  hook: 'PreToolUse',
  stage: 'loop_and_edit',
  tools: WRITE_TOOL_REGEX,
  domain: 'quality',
  category: 'full_rewrite',
  severity: 'medium',
  defaultAction: 'ask',
  summary: 'Full-file Write regurgitation guard on large existing files',

  evaluate(ctx) {
    const { options, toolName, baseCwd, guardsCfg, tIn, rawPath, guardMode, flightMode } = ctx;
    if (guardsCfg.det10Enabled === false || !rawPath) return null;

    const action =
      options.det10Action ??
      guardsCfg.fullFileRewriteAction ??
      guardsCfg.det10Action ??
      GUARD_DETECTOR_DEFAULTS.det10Action;
    const verdict = evaluateDet10FullFileRewriteGuard({
      toolName,
      filePath: rawPath,
      toolInput: tIn,
      cwd: baseCwd,
      mode: guardMode,
      flightMode,
      action
    });
    if (!verdict?.triggered) return null;

    return {
      verdict,
      snoozeTarget: rawPath,
      recordLedgerOnAsk: true,
      recordLedgerOnDeny: true,
      ledgerCategory: 'FULL_FILE_REWRITE_GUARDED',
      ring0Violation: false
    };
  }
};
