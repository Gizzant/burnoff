#!/usr/bin/env node
/**
 * @file scripts/check-pr-size.mjs
 * Enforces the hard 600-line PR cap on added/modified lines outside generated/fixture files.
 */

import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const MAX_PR_ADDED_LINES = 600;

export const IGNORED_PR_SIZE_RE =
  /^(?:test\/fixtures\/|docs\/RULES\.md$|lint-baseline\.json$|package-lock\.json$|CHANGELOG\.md$)/;

/**
 * Normalizes a git `--numstat` path, resolving rename syntax to the destination path.
 * @param {string} [rawPath]
 * @returns {string}
 */
export function normalizeDiffPath(rawPath = '') {
  const trimmed = String(rawPath).trim();
  if (!trimmed.includes('=>')) return trimmed;
  const braceExpanded = trimmed.replace(/\{[^{}]*?\s*=>\s*([^{}]*?)\}/g, '$1');
  if (braceExpanded !== trimmed) return braceExpanded.replace(/\/{2,}/g, '/');
  const parts = trimmed.split('=>');
  return parts[parts.length - 1].trim();
}

/**
 * Sums added/modified lines from `git diff --numstat` output, excluding deletions, binaries, and ignored paths.
 * @param {string} [numstatOutput]
 * @returns {number}
 */
export function computePrAddedLines(numstatOutput = '') {
  let addedLines = 0;
  for (const line of String(numstatOutput).split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const [add, , file] = parts;
    if (!file) continue;
    const normalized = normalizeDiffPath(file);
    if (!normalized || IGNORED_PR_SIZE_RE.test(normalized)) continue;
    addedLines += Number(add) || 0;
  }
  return addedLines;
}

/**
 * Evaluates whether a `git diff --numstat` diff is within `maxLines` added/modified lines.
 * @param {{ numstat?: string, maxLines?: number }} [options]
 * @returns {{ ok: boolean, addedLines: number, maxLines: number }}
 */
export function checkPrSize({ numstat = '', maxLines = MAX_PR_ADDED_LINES } = {}) {
  const addedLines = computePrAddedLines(numstat);
  return {
    ok: addedLines <= maxLines,
    addedLines,
    maxLines
  };
}

/**
 * CLI entrypoint for the CI `pr-size` job. Fails closed when env vars are missing or cap is exceeded.
 * @returns {number}
 */
export function runCli() {
  const baseSha = String(process.env.BASE_SHA || '').trim();
  const headSha = String(process.env.HEAD_SHA || '').trim();
  if (!baseSha || !headSha) {
    console.error('::error::Missing BASE_SHA or HEAD_SHA for PR size check.');
    return 1;
  }
  const out = execFileSync('git', ['diff', '--numstat', '--diff-filter=d', `${baseSha}...${headSha}`], {
    encoding: 'utf8'
  });
  const result = checkPrSize({ numstat: out });
  console.log(`Non-generated PR diff size: ${result.addedLines} added/modified lines (hard cap: ${result.maxLines}).`);
  if (!result.ok) {
    console.error(
      `::error::PR adds/modifies ${result.addedLines} lines outside fixtures/generated files (hard cap: ${result.maxLines}). Split into smaller PRs.`
    );
    return 1;
  }
  return 0;
}

const isEntrypoint = Boolean(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isEntrypoint) {
  process.exitCode = runCli();
}
