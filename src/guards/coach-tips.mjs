/**
 * @file src/guards/coach-tips.mjs
 * Single plain-word Coach tip catalogue and formatting helpers shared by hooks,
 * `burnoff tips`, `burnoff report`, and the IDE extension. Pure module with zero disk I/O.
 */

import path from 'node:path';
import { redactSecretsPure } from '../config/credential-scrubber.mjs';

export const MAX_TIP_SENTENCE_WORDS = 22;
export const MAX_TIP_LABEL_CHARS = 60;
export const BANNED_COACH_WORDS = Object.freeze([
  'carry',
  'clamp',
  'deny',
  'verdict',
  'ring-0',
  'detector',
  'baseline',
  'unattributed',
  'utilization',
  'kpi'
]);

const GROUP_TO_TIP_ID = Object.freeze({
  read_trimmed: 'read-too-large',
  output_shortened: 'output-too-long',
  loop_stopped: 'repeat-failure',
  edit_thrash: 'edit-thrash',
  full_rewrite: 'full-rewrite',
  long_session: 'long-session',
  reread: 'reread',
  budget: 'budget-half'
});

function plural(n, singular, pluralWord) {
  return Number(n) === 1 ? singular : pluralWord || `${singular}s`;
}

function fmtTokens(n) {
  const num = Math.max(0, Math.round(Number(n || 0)));
  return num.toLocaleString('en-US');
}

function lowercaseInitial(text) {
  const s = String(text || '').trim();
  if (!s || s.startsWith('Burnoff ')) return s;
  return s[0].toLowerCase() + s.slice(1);
}

/**
 * Redacts credentials, strips control characters, converts paths inside `cwd` to relative
 * paths, and caps labels at 60 characters for safe plain-text display.
 */
export function sanitizeTipLabel(raw, cwd = '', fallback = 'that file') {
  let text = String(raw ?? '')
    .replace(/\p{Cc}+/gu, ' ')
    .trim();
  if (!text) return fallback;
  text = redactSecretsPure(text).sanitized;
  if (cwd) {
    const absCwd = path.resolve(String(cwd));
    const absTarget = path.isAbsolute(text) ? path.resolve(text) : null;
    if (absTarget) {
      const rel = path.relative(absCwd, absTarget);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        text = rel;
      }
    }
  }
  text = text.replace(/\\/g, '/').replace(/\s+/g, ' ').trim();
  if (!text) return fallback;
  if (text.length > MAX_TIP_LABEL_CHARS) {
    text = `${text.slice(0, MAX_TIP_LABEL_CHARS - 3)}...`;
  }
  return redactSecretsPure(text).sanitized;
}

function resolveValues(values = {}, cwd = '') {
  const rawFile = values.file ?? values.target ?? '';
  const file = sanitizeTipLabel(rawFile, cwd, 'that file');
  const tokens = fmtTokens(values.N ?? values.tokens ?? values.estTokens ?? 0);
  const count = Math.max(1, Math.round(Number(values.k ?? values.count ?? 1) || 1));
  return { file, tokens, count };
}

export const COACH_TIP_CATALOGUE = Object.freeze({
  'read-too-large': Object.freeze({
    tipId: 'read-too-large',
    reportGroup: 'read_trimmed',
    happened: (v) => `The agent read all of ${v.file}, about ${v.tokens} tokens.`,
    action: 'Ask it to read only the function or lines you need.',
    reportGroupHeading: (n) => `${n} ${plural(n, 'file read')} ${n === 1 ? 'was' : 'were'} larger than needed`
  }),
  'output-too-long': Object.freeze({
    tipId: 'output-too-long',
    reportGroup: 'output_shortened',
    happened: (v) => `A command printed about ${v.tokens} tokens of output.`,
    action: 'Ask for only the errors or the last 50 lines.',
    reportGroupHeading: (n) => `${n} ${plural(n, 'command output')} ${n === 1 ? 'was' : 'were'} very long`
  }),
  'repeat-failure': Object.freeze({
    tipId: 'repeat-failure',
    reportGroup: 'loop_stopped',
    happened: (v) =>
      v.count === 1 ? 'The same command has failed 1 time.' : `The same command has failed ${v.count} times in a row.`,
    action: 'Tell the agent to stop and try another way.',
    reportGroupHeading: (n, g) => {
      const k = g?.repeatCount || 3;
      return `${n} ${plural(n, 'command')} failed the same way ${k} ${plural(k, 'time')}`;
    }
  }),
  'edit-thrash': Object.freeze({
    tipId: 'edit-thrash',
    reportGroup: 'edit_thrash',
    happened: (v) => `The agent has edited ${v.file} ${v.count} ${plural(v.count, 'time')} in a few minutes.`,
    action: 'Ask it to explain its plan before the next edit.',
    reportGroupHeading: (n) =>
      `${n} ${plural(n, 'file')} ${n === 1 ? 'was' : 'were'} edited repeatedly in a few minutes`
  }),
  'full-rewrite': Object.freeze({
    tipId: 'full-rewrite',
    reportGroup: 'full_rewrite',
    happened: (v) => `The agent rewrote all of ${v.file} to change a small part.`,
    action: 'Ask it to edit only the lines that change.',
    reportGroupHeading: (n) =>
      `${n} ${plural(n, 'file')} ${n === 1 ? 'was' : 'were'} rewritten in full for a small change`
  }),
  'long-session': Object.freeze({
    tipId: 'long-session',
    reportGroup: 'long_session',
    happened: (v) => `This conversation now holds about ${v.tokens} tokens, and all of it is sent again on every step.`,
    action: 'When the task changes, start a new session.',
    reportGroupHeading: () => 'This conversation grew very long'
  }),
  reread: Object.freeze({
    tipId: 'reread',
    reportGroup: 'reread',
    happened: (v) => `The agent has read ${v.file} ${v.count} ${plural(v.count, 'time')}.`,
    action: 'Ask it to read only the part it needs.',
    reportGroupHeading: (n) => `${n} ${plural(n, 'file')} ${n === 1 ? 'was' : 'were'} read several times`
  }),
  'budget-half': Object.freeze({
    tipId: 'budget-half',
    reportGroup: 'budget',
    happened: () => "You have used about half of today's token budget.",
    action: 'Smaller models use less of it. Type /model to switch for simple tasks.',
    reportGroupHeading: () => 'Daily token budget updates'
  }),
  'budget-80': Object.freeze({
    tipId: 'budget-80',
    reportGroup: 'budget',
    happened: () => "About 80% of today's token budget is used.",
    action: '',
    reportGroupHeading: () => 'Daily token budget updates'
  }),
  'budget-full': Object.freeze({
    tipId: 'budget-full',
    reportGroup: 'budget',
    happened: () => "Today's token budget is used up.",
    action: "Burnoff will not stop you, but your company's limit may.",
    reportGroupHeading: () => 'Daily token budget updates'
  }),
  welcome: Object.freeze({
    tipId: 'welcome',
    reportGroup: null,
    happened: () => 'Burnoff is in Coach mode. It shows a short tip when something uses a lot of tokens.',
    action: 'It never blocks anything and never changes what the agent sees.',
    reportGroupHeading: () => ''
  })
});

/**
 * Formats a user-facing Coach tip from `COACH_TIP_CATALOGUE`, or returns `null` for unknown IDs.
 * @param {string} tipId
 * @param {{ file?: string, target?: string, N?: number, tokens?: number, estTokens?: number, k?: number, count?: number }} [values]
 * @param {{ cwd?: string }} [options]
 */
export function formatCoachTipMessage(tipId, values = {}, options = {}) {
  const key = String(tipId || '').trim();
  const entry = Object.hasOwn(COACH_TIP_CATALOGUE, key) ? COACH_TIP_CATALOGUE[key] : null;
  if (!entry) return null;
  const resolved = resolveValues(values, options.cwd || '');
  const head = entry.happened(resolved);
  return entry.action ? `Burnoff tip: ${head} ${entry.action}` : `Burnoff tip: ${head}`;
}

/**
 * Maps an existing detector/check ID to its Coach tip ID, or `null` if it stays silent in Coach mode.
 * @param {string} ruleId
 * @param {string} [subType]
 */
export function mapRuleToCoachTip(ruleId, subType = '') {
  const id = String(ruleId || '')
    .trim()
    .toUpperCase();
  const sub = String(subType || '')
    .trim()
    .toUpperCase();
  if (id === 'DET-06' || sub === 'READ_CLAMP_BYPASS' || sub === 'ARTIFACT_READ_BYPASS') return 'read-too-large';
  if (id === 'DET-07' || id === 'POST_TOOL_COMPRESS') return 'output-too-long';
  if (id === 'DET-04') return 'repeat-failure';
  if (id === 'DET-09') return 'edit-thrash';
  if (id === 'DET-10') return 'full-rewrite';
  if (id === 'REREAD') return 'reread';
  if (id === 'LONG_SESSION') return 'long-session';
  return null;
}

/**
 * Builds one grouped row for `burnoff report` Coach mode using the shared tip catalogue.
 * @param {{ group?: string, count?: number, repeatCount?: number }} [groupObj]
 */
export function formatCoachReportRow(groupObj = {}) {
  const n = Number(groupObj?.count || 0);
  const tipId = Object.hasOwn(GROUP_TO_TIP_ID, String(groupObj?.group || '')) ? GROUP_TO_TIP_ID[groupObj.group] : null;
  const entry = tipId ? COACH_TIP_CATALOGUE[tipId] : null;
  if (!entry) {
    return { title: `Other (${n})`, desc: '', descClass: 'sub-dark' };
  }
  const title = entry.reportGroupHeading(n, groupObj);
  const desc = entry.action ? `Try this: ${lowercaseInitial(entry.action)}` : '';
  return { title, desc, descClass: 'sub-dark' };
}

export default {
  BANNED_COACH_WORDS,
  COACH_TIP_CATALOGUE,
  MAX_TIP_LABEL_CHARS,
  MAX_TIP_SENTENCE_WORDS,
  formatCoachReportRow,
  formatCoachTipMessage,
  mapRuleToCoachTip,
  sanitizeTipLabel
};
