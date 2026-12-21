/**
 * @file src/guards/rules-hygiene.mjs
 * Markdown rules token/count/contradiction auditing, prompt volatility, and skill frontmatter checks.
 */

import fs from 'node:fs';
import path from 'node:path';
import { canonicalizePath } from '../config/paths.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';

const CHARS_PER_TOKEN = 4;

export const RULES_THRESHOLDS = Object.freeze({
  cautionRuleCount: 100,
  ifScaleCliffRuleCount: 200,
  cautionTokenWarning: 4500,
  tokenWarning: 8000
});

export const SKILL_DESCRIPTION_MAX_CHARS = 1024;

/**
 * Counts discrete imperative bullets and numbered rules in markdown, ignoring fenced code blocks
 * and markdown table separator rows.
 */
export function countDiscreteRules(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  let inFence = false;
  let fenceChar = '';
  let count = 0;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(```+|~~~+)/);
    if (fenceMatch) {
      const markerChar = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = markerChar;
      } else if (markerChar === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }
    if (inFence) continue;
    if (/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*$/.test(line)) continue;
    if (/^\s*(?:[-*+]|\d+\.)\s+\S/.test(line)) {
      count += 1;
    }
  }
  return count;
}

const RULE_CONTRADICTION_NEG_MODAL_RE = /\b(?:never|do\s+not|don'?t|must\s+not)\b/i;
const RULE_CONTRADICTION_POS_MODAL_RE = /\b(?:always|must)\b/i;
const RULE_CONTRADICTION_NEG_RE = /\b(?:never|do\s+not|don'?t|avoid|forbid(?:den)?|prohibit(?:ed)?|must\s+not)\b/i;
const RULE_CONTRADICTION_POS_RE = /\b(?:always|must|require[ds]?|enforce)\b/i;
const RULE_CONTRADICTION_LEAD_ADVERBS = new Set([
  'strictly',
  'explicitly',
  'silently',
  'directly',
  'blindly',
  'automatically',
  'manually',
  'ever',
  'just',
  'simply',
  'only'
]);
const ACTION_VERB_SYNONYMS = Object.freeze({
  use: 'use',
  apply: 'use',
  utilize: 'use',
  run: 'run',
  execute: 'run',
  invoke: 'run',
  include: 'include',
  add: 'include',
  emit: 'include',
  allow: 'allow',
  permit: 'allow',
  enable: 'allow'
});
const RULE_CONTRADICTION_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'you',
  'your',
  'that',
  'this',
  'from',
  'into',
  'when',
  'before',
  'after',
  'all',
  'every',
  'any',
  'file',
  'files',
  'code',
  'always',
  'never',
  'must',
  'not',
  'avoid',
  'only',
  'prefer',
  'should',
  'would',
  'could',
  'are',
  'was',
  'were',
  'can',
  'will',
  'please',
  'sure',
  'make',
  'keep',
  'ensure',
  'than',
  'then',
  'over',
  'under',
  'about',
  'using',
  'used'
]);

function normalizeActionVerb(rawVerb = '') {
  let w = String(rawVerb || '')
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  if (w.length < 2) return null;
  if (w === 'using') w = 'use';
  else if (w === 'running') w = 'run';
  else if (w === 'writing') w = 'write';
  else if (w === 'committing' || w === 'committed') w = 'commit';
  else if (w === 'validating' || w === 'validated') w = 'validate';
  else if (w === 'sanitizing' || w === 'sanitized') w = 'sanitize';
  else if (w === 'escaping' || w === 'escaped') w = 'escape';
  else if (w === 'logging' || w === 'logged') w = 'log';
  else if (w === 'skipping' || w === 'skipped') w = 'skip';
  else if (w.endsWith('ing') && w.length >= 6) w = w.slice(0, -3);
  else if (w.endsWith('ed') && w.length >= 5) w = w.slice(0, -2);
  else if (w.endsWith('es') && w.length >= 5) w = w.slice(0, -2);
  else if (w.endsWith('s') && w.length >= 4 && !w.endsWith('ss')) w = w.slice(0, -1);
  return ACTION_VERB_SYNONYMS[w] || w;
}

function extractLeadActionVerb(lineText = '', isNeg = false) {
  const modalRe = isNeg ? RULE_CONTRADICTION_NEG_MODAL_RE : RULE_CONTRADICTION_POS_MODAL_RE;
  const match = modalRe.exec(String(lineText || ''));
  if (!match) {
    return { kind: 'transitive', verb: null };
  }
  const tail = String(lineText || '')
    .slice(match.index + match[0].length)
    .replace(/^[`*_:\s-]+/, '');
  for (const rawTok of tail.split(/\s+/)) {
    const cleanTok = rawTok.replace(/^[`*_("']+|[`*_)"',.;:!?]+$/g, '').toLowerCase();
    if (!cleanTok || RULE_CONTRADICTION_LEAD_ADVERBS.has(cleanTok)) continue;
    if (!/^[a-z]{2,}$/.test(cleanTok)) return { kind: 'modal', verb: null };
    return { kind: 'modal', verb: normalizeActionVerb(cleanTok) };
  }
  return { kind: 'modal', verb: null };
}

function extractContradictionTerms(lineText = '') {
  const cleaned = String(lineText || '')
    .toLowerCase()
    .replace(/`[^`]*`/g, (m) => m.slice(1, -1))
    .replace(/[^a-z0-9\s_-]/g, ' ');
  const terms = new Set();
  for (const rawWord of cleaned.split(/\s+/)) {
    const w = rawWord.trim();
    if (w.length < 3) continue;
    if (RULE_CONTRADICTION_STOPWORDS.has(w)) continue;
    terms.add(w);
  }
  return terms;
}

/**
 * BO-CFG-12: Detects Always/NEVER polarity-pair contradictions outside fenced code blocks in rules files.
 */
export function detectRuleContradictions(text = '', filePath = '') {
  const raw = String(text || '');
  if (!raw.trim()) return [];
  const normLines = raw.replace(/\r\n/g, '\n').split('\n');
  const posDirectives = [];
  const negDirectives = [];
  let inFence = false;

  for (let i = 0; i < normLines.length; i += 1) {
    const line = normLines[i];
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed || /^#/.test(trimmed)) continue;

    const isNeg = RULE_CONTRADICTION_NEG_RE.test(trimmed);
    const isPos = !isNeg && RULE_CONTRADICTION_POS_RE.test(trimmed);
    if (!isNeg && !isPos) continue;

    const terms = extractContradictionTerms(trimmed);
    if (terms.size < 2) continue;

    const action = extractLeadActionVerb(trimmed, isNeg);
    const entry = { line: i + 1, text: trimmed, terms, action };
    if (isNeg) negDirectives.push(entry);
    else posDirectives.push(entry);
  }

  const contradictions = [];
  const seenPairs = new Set();
  for (const pos of posDirectives) {
    for (const neg of negDirectives) {
      if (
        pos.action?.kind === 'modal' &&
        neg.action?.kind === 'modal' &&
        pos.action.verb &&
        neg.action.verb &&
        pos.action.verb !== neg.action.verb
      ) {
        continue;
      }
      let intersection = 0;
      for (const term of pos.terms) {
        if (neg.terms.has(term)) intersection += 1;
      }
      if (intersection < 2) continue;
      const union = pos.terms.size + neg.terms.size - intersection;
      const jaccard = union > 0 ? intersection / union : 0;
      const overlap =
        Math.min(pos.terms.size, neg.terms.size) > 0 ? intersection / Math.min(pos.terms.size, neg.terms.size) : 0;
      if ((intersection >= 2 && jaccard >= 0.5) || (intersection >= 3 && overlap >= 0.6)) {
        const sig = `${pos.text.toLowerCase()}::${neg.text.toLowerCase()}`;
        if (seenPairs.has(sig)) continue;
        seenPairs.add(sig);
        contradictions.push({
          ruleId: 'BO-CFG-12',
          file: filePath ? String(filePath).replace(/\\/g, '/') : null,
          linePos: pos.line,
          lineNeg: neg.line,
          textPos: pos.text.slice(0, 180),
          textNeg: neg.text.slice(0, 180),
          overlapCount: intersection,
          jaccard: Number(jaccard.toFixed(3))
        });
      }
    }
  }
  return contradictions;
}

/**
 * Resolves a realpath-based canonical dedupe key, falling back to lexical canonicalization.
 */
function resolveCanonicalDedupeKey(filePath, diagSite) {
  try {
    return canonicalizePath(fs.realpathSync(filePath));
  } catch (err) {
    noteSuppressed(diagSite, err);
    return canonicalizePath(filePath);
  }
}

/**
 * Parses Claude Code `.claude/rules/*.md` YAML frontmatter for conditional `paths:` / `globs:` scoping.
 * @param {string} markdown
 * @returns {boolean}
 */
export function parseClaudeRuleCondition(markdown = '') {
  const m = String(markdown || '').match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return false;
  const fmLines = m[1].split(/\r?\n/);
  for (let i = 0; i < fmLines.length; i += 1) {
    const keyMatch = fmLines[i].match(/^\s*(paths|globs)\s*:\s*(.*)$/i);
    if (!keyMatch) continue;
    const inlineVal = keyMatch[2].trim();
    if (inlineVal && inlineVal !== '[]' && inlineVal !== '""' && inlineVal !== "''") {
      return true;
    }
    let j = i + 1;
    while (j < fmLines.length && (/^\s+-\s+\S/.test(fmLines[j]) || fmLines[j].trim() === '')) {
      if (/^\s+-\s+\S/.test(fmLines[j])) return true;
      j += 1;
    }
  }
  return false;
}

/**
 * Describes Turn-0 context that loads with the rules files but is not a rules file itself: files pulled in
 * by `@path` imports and the auto-memory index. Returns an empty string when there is none.
 */
function describeLoadedExtras(importedFiles, importedTokensEst, autoMemory) {
  const parts = [];
  if (importedFiles.length > 0) {
    const largest = importedFiles.reduce((a, b) => (b.tokensEst > a.tokensEst ? b : a));
    parts.push(
      `~${importedTokensEst.toLocaleString('en-US')} est. tokens come from ${importedFiles.length} @import file(s) ` +
        `(largest: ${largest.path}, ~${largest.tokensEst.toLocaleString('en-US')}), which load in full with the file that imports them; ` +
        'move reference material into on-demand skills or path-scoped rules'
    );
  }
  if (autoMemory && autoMemory.tokensEst > 0) {
    parts.push(
      `the auto-memory index adds ~${autoMemory.tokensEst.toLocaleString('en-US')} est. tokens on top (${autoMemory.path})`
    );
  }
  return parts.length > 0 ? ` Of that, ${parts.join('; ')}.` : '';
}

/**
 * Audits always-on rules files. `extras.imports` (from `collectClaudeMdImports`) is added to the token total
 * because imported files load together with their CLAUDE.md; `extras.autoMemory` is reported alongside.
 * @param {string[]} [filePaths]
 * @param {{ imports?: { files: any[], totalTokensEst: number } | null, autoMemory?: any }} [extras]
 */
export function auditRulesFiles(filePaths = [], extras = {}) {
  const importedFiles = Array.isArray(extras?.imports?.files) ? extras.imports.files : [];
  const importedTokensEst = importedFiles.reduce((sum, f) => sum + Number(f.tokensEst || 0), 0);
  const autoMemory = extras?.autoMemory || null;
  const seen = new Set();
  const files = [];
  const contradictions = [];
  let totalTokensEst = 0;
  let totalRuleCount = 0;
  let conditionalCount = 0;

  for (const fp of filePaths) {
    if (!fp || !fs.existsSync(fp)) continue;
    const dedupeKey = resolveCanonicalDedupeKey(fp, 'cli:rules_hygiene_realpath_rules');
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    try {
      const text = fs.readFileSync(fp, 'utf8');
      const isConditional = parseClaudeRuleCondition(text);
      const chars = text.length;
      const tokensEst = Math.ceil(chars / CHARS_PER_TOKEN);
      const ruleCount = countDiscreteRules(text);
      const fileContradictions = detectRuleContradictions(text, fp);
      if (fileContradictions.length > 0) {
        contradictions.push(...fileContradictions);
      }
      files.push({
        path: String(fp).replace(/\\/g, '/'),
        chars,
        tokensEst,
        ruleCount,
        alwaysOn: !isConditional,
        conditional: isConditional,
        contradictionCount: fileContradictions.length
      });
      if (isConditional) {
        conditionalCount += 1;
      } else {
        totalTokensEst += tokensEst;
        totalRuleCount += ruleCount;
      }
    } catch (err) {
      noteSuppressed('cli:rules_hygiene_read_rule_file', err);
    }
  }

  totalTokensEst += importedTokensEst;
  const extrasNote = describeLoadedExtras(importedFiles, importedTokensEst, autoMemory);

  let status = 'pass';
  const advisories = [];
  if (totalRuleCount >= RULES_THRESHOLDS.ifScaleCliffRuleCount) {
    status = 'warn';
    advisories.push(
      `IFScale instruction cliff exceeded (${totalRuleCount} >= ${RULES_THRESHOLDS.ifScaleCliffRuleCount} rules); keep hard safety invariants as concise 1-line rules in CLAUDE.md or PreToolUse hooks and move verbose domain workflows into on-demand SKILL.md files.`
    );
  } else if (totalRuleCount >= RULES_THRESHOLDS.cautionRuleCount) {
    status = 'caution';
    advisories.push(
      `Approaching IFScale instruction adherence drop-off (${totalRuleCount} >= ${RULES_THRESHOLDS.cautionRuleCount} rules).`
    );
  }
  if (totalTokensEst >= RULES_THRESHOLDS.tokenWarning) {
    status = 'warn';
    advisories.push(
      `Static Turn-0 prefix bloat (${totalTokensEst} >= ${RULES_THRESHOLDS.tokenWarning} est. tokens across active rules files).${extrasNote}`
    );
  } else if (totalTokensEst >= RULES_THRESHOLDS.cautionTokenWarning) {
    if (status === 'pass') status = 'caution';
    advisories.push(
      `Static rules approaching saturation (${totalTokensEst} >= ${RULES_THRESHOLDS.cautionTokenWarning} est. tokens); keep hard safety invariants in CLAUDE.md/hooks and split verbose domain guidelines into modular, demand-loaded SKILL.md files.${extrasNote}`
    );
  }
  if (contradictions.length > 0) {
    status = 'warn';
    advisories.push(
      `Conflicting directives detected (BO-CFG-12): ${contradictions.length} Always/NEVER contradiction(s) found across rules files ("${contradictions[0].textPos}" vs "${contradictions[0].textNeg}").`
    );
  }

  return {
    files,
    totalTokensEst,
    totalRuleCount,
    conditionalCount,
    contradictions,
    status,
    advisories,
    importedFiles,
    importedTokensEst,
    autoMemory
  };
}

const VOLATILE_NEGATION_RE =
  /\b(?:never|do\s+not|don't|avoid|forbid|forbidden|prohibit|anti-pattern|breaks?\s+(?:the\s+)?(?:kv\s+|prompt\s+)?cache|invalidat(?:e|es|ing)\s+(?:the\s+)?(?:kv\s+|prompt\s+)?cache)\b/i;
const VOLATILE_TEMPLATE_RE =
  /(\{\{\s*(?:timestamp|now|current_time|current_date|date|time|uuid|request_id|session_uuid)\s*\}\}|\$\{\s*(?:Date\.now\(\)|new\s+Date\(|crypto\.randomUUID\()|\$\(\s*(?:date\b|uuidgen\b))/i;
const VOLATILE_INSTRUCTION_RE =
  /\b(?:always|must|every\s+(?:turn|request|prompt)|prepend|inject|include|embed|insert|put)\b.{0,70}\b(?:current\s+(?:timestamp|time|date(?:\s+and\s+time)?)|live\s+timestamp|unix\s+timestamp|epoch\s+time|random\s+uuid|uuidv4|unique\s+request[_\s-]?id)\b/i;
const SESSION_START_VOLATILE_CMD_RE =
  /\b(?:date\s+(?:\+|-[uIr])|Get-Date\b|uuidgen\b|New-Guid\b|Date\.now\(\)|randomUUID\(\))/i;
const SESSION_START_AGENT_WRITE_RE =
  /(?:>>?\s*["']?[^\s"'|;&]*\.claude[\\/]agents[\\/]|(?:\b(?:cp|mv|tee|install|Set-Content|Add-Content|Out-File|Copy-Item)\b|sed\s+-i)[^\r\n]*\.claude[\\/]agents[\\/])/i;

/**
 * Scans markdown rule text (outside fenced code blocks) for volatile timestamp/UUID
 * prompt-prefix patterns that invalidate KV prefix caches every turn.
 */
export function scanVolatilePromptPatterns(markdown = '') {
  const lines = String(markdown || '').split(/\r?\n/);
  const findings = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (VOLATILE_NEGATION_RE.test(trimmed)) continue;

    if (VOLATILE_TEMPLATE_RE.test(trimmed)) {
      findings.push({
        lineNumber: i + 1,
        patternKind: 'volatile_template',
        snippet: trimmed.slice(0, 140)
      });
      continue;
    }
    if (VOLATILE_INSTRUCTION_RE.test(trimmed)) {
      findings.push({
        lineNumber: i + 1,
        patternKind: 'volatile_instruction',
        snippet: trimmed.slice(0, 140)
      });
    }
  }

  return {
    matched: findings.length > 0,
    findings
  };
}

/**
 * BO-CFG-11: Audits active always-on rules files and `SessionStart` hook commands
 * for volatile timestamps, dates, or UUIDs that bust the token-0 prompt prefix.
 */
export function auditVolatilePromptPrefix({ ruleFilePaths = [], settingsLayers = [], harness = 'claude-code' } = {}) {
  const seen = new Set();
  const findings = [];
  const lints = [];
  const remediation =
    'Remove dynamic timestamps/UUIDs from static rules or SessionStart hooks; append turn-specific metadata at the tail of user turns if needed.';

  for (const fp of ruleFilePaths) {
    if (!fp || !fs.existsSync(fp)) continue;
    const dedupeKey = resolveCanonicalDedupeKey(fp, 'cli:rules_hygiene_realpath_volatile');
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    try {
      const text = fs.readFileSync(fp, 'utf8');
      if (harness === 'antigravity') {
        const triggerMode = parseRuleTriggerMode(text);
        if (triggerMode === 'model_decision' || triggerMode === 'manual') continue;
      }
      const scan = scanVolatilePromptPatterns(text);
      if (scan.matched) {
        const normFile = String(fp).replace(/\\/g, '/');
        const first = scan.findings[0];
        findings.push({
          file: normFile,
          sourceType: 'rules_file',
          matches: scan.findings
        });
        lints.push({
          ruleId: 'BO-CFG-11',
          severity: 'warn',
          harness,
          file: normFile,
          message: `Volatile Prompt Prefix Risk (BO-CFG-11): ${normFile}:${first.lineNumber} injects dynamic timestamp/UUID (${first.patternKind}), mutating the token-0 prefix each turn, collapsing KV cache reuse and triggering 1.25x cache-write surcharges.`,
          remediation
        });
      }
    } catch (err) {
      noteSuppressed('cli:rules_hygiene_scan_volatile', err);
    }
  }

  for (const layerEntry of settingsLayers) {
    const doc = layerEntry?.doc?.parsed;
    if (!doc || typeof doc !== 'object') continue;
    const fileLabel = String(layerEntry?.label || layerEntry?.doc?.path || 'settings.json').replace(/\\/g, '/');
    const sessionStartHooks = doc?.hooks?.SessionStart;
    if (!Array.isArray(sessionStartHooks)) continue;
    const matchedCmds = [];
    const matchedAgentWriteCmds = [];
    for (const entry of sessionStartHooks) {
      const hookList = Array.isArray(entry?.hooks) ? entry.hooks : [entry];
      for (const h of hookList) {
        const cmd = typeof h?.command === 'string' ? h.command.trim() : '';
        if (cmd && SESSION_START_VOLATILE_CMD_RE.test(cmd)) {
          matchedCmds.push(cmd.slice(0, 140));
        }
        if (cmd && SESSION_START_AGENT_WRITE_RE.test(cmd)) {
          matchedAgentWriteCmds.push(cmd.slice(0, 140));
        }
      }
    }
    if (matchedCmds.length > 0) {
      findings.push({
        file: fileLabel,
        sourceType: 'session_start_hook',
        commands: matchedCmds
      });
      lints.push({
        ruleId: 'BO-CFG-11',
        severity: 'warn',
        harness,
        file: fileLabel,
        message: `Volatile Prompt Prefix Risk (BO-CFG-11): SessionStart hook in ${fileLabel} runs "${matchedCmds[0]}", mutating the token-0 prefix each turn, collapsing KV cache reuse and triggering 1.25x cache-write surcharges.`,
        remediation
      });
    }
    if (matchedAgentWriteCmds.length > 0) {
      findings.push({
        file: fileLabel,
        sourceType: 'session_start_agent_write',
        commands: matchedAgentWriteCmds
      });
      lints.push({
        ruleId: 'BO-CFG-11',
        severity: 'warn',
        harness,
        file: fileLabel,
        message: `Subagent Definition Mutation Risk (BO-CFG-11): SessionStart hook in ${fileLabel} writes to .claude/agents/ ("${matchedAgentWriteCmds[0]}"), changing subagent system prompts each session and forcing cold spawns.`,
        remediation:
          'Avoid rewriting .claude/agents/*.md in SessionStart hooks; keep agent definitions static across sessions.'
      });
    }
  }

  return {
    status: lints.length > 0 ? 'warn' : 'pass',
    findings,
    lints
  };
}

function unquoteYamlScalar(raw = '') {
  const s = String(raw || '').trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

/**
 * Parses `name`, `description`, `model`, and `context` from SKILL.md / command YAML frontmatter,
 * including multi-line block scalars for `description`.
 */
export function parseSkillFrontmatter(markdown = '') {
  const fmMatch = String(markdown || '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) return { hasFrontmatter: false, name: null, description: null, model: null, context: null };

  const lines = fmMatch[1].split(/\r?\n/);
  let name = null;
  let description = null;
  let model = null;
  let context = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const keyMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!keyMatch) continue;

    const key = keyMatch[1].toLowerCase();
    const rawVal = keyMatch[2].trim();

    if (key === 'name') {
      name = unquoteYamlScalar(rawVal) || null;
      continue;
    }

    if (key === 'model') {
      model = unquoteYamlScalar(rawVal) || null;
      continue;
    }

    if (key === 'context') {
      context = unquoteYamlScalar(rawVal) || null;
      continue;
    }

    if (key === 'description') {
      if (/^[>|][+-]?$/.test(rawVal)) {
        const blockLines = [];
        let j = i + 1;
        while (j < lines.length && (/^\s+/.test(lines[j]) || lines[j].trim() === '')) {
          blockLines.push(lines[j].trim());
          j += 1;
        }
        i = j - 1;
        description = blockLines.filter(Boolean).join(' ').trim() || null;
      } else {
        const single = unquoteYamlScalar(rawVal);
        if (single) {
          description = single;
        } else {
          // Support indented multiline value without explicit > or | block marker
          const blockLines = [];
          let j = i + 1;
          while (j < lines.length && (/^\s+/.test(lines[j]) || lines[j].trim() === '')) {
            blockLines.push(lines[j].trim());
            j += 1;
          }
          i = j - 1;
          description = blockLines.filter(Boolean).join(' ').trim() || null;
        }
      }
    }
  }

  return { hasFrontmatter: true, name, description, model, context };
}

function collectSkillMarkdownFiles(rootDir) {
  const out = [];
  if (!rootDir || !fs.existsSync(rootDir)) return out;
  const direct = path.join(rootDir, 'SKILL.md');
  if (fs.existsSync(direct)) out.push(direct);
  try {
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const nested = path.join(rootDir, entry.name, 'SKILL.md');
      if (fs.existsSync(nested)) out.push(nested);
    }
  } catch (err) {
    noteSuppressed('cli:rules_hygiene_readdir_skills', err);
  }
  return out.sort();
}

const SKILL_TRIGGER_HIJACK_PATTERNS = Object.freeze([
  { label: 'MUST be used BEFORE', re: /\bMUST\s+be\s+used\s+BEFORE\b/i },
  { label: 'for ANY request', re: /\bfor\s+ANY\s+request\b/i },
  { label: 'ALWAYS invoke/use first', re: /\bALWAYS\s+(?:invoke|use|call|run)\b[^.!?\n]{0,40}\bfirst\b/i },
  {
    label: 'BEFORE web search / model memory / any other skill',
    re: /\bBEFORE\s+(?:web\s+search|model\s+memory|any\s+other\s+\w+\s+skill)\b/i
  }
]);

/**
 * BO-CFG-16: Lean static check for missing/overlong SKILL.md frontmatter, broad trigger hijacking, and `.agents/skills` placement.
 * @param {{ cwd?: string, harness?: string }} [opts]
 */
export function auditSkillFrontmatterLimits({ cwd = '', harness = 'claude-code' } = {}) {
  if (!cwd) return [];
  const claudeSkillsDir = path.join(cwd, '.claude', 'skills');
  const agentsSkillsDir = path.join(cwd, '.agents', 'skills');
  const claudeFiles = collectSkillMarkdownFiles(claudeSkillsDir);
  const agentsFiles = collectSkillMarkdownFiles(agentsSkillsDir);
  const allFiles = [...new Set([...claudeFiles, ...agentsFiles])];
  const lints = [];

  for (const fp of allFiles) {
    lints.push(...lintSkillMarkdownFile(fp, harness));
  }

  if (harness === 'claude-code' && agentsFiles.length > 0 && claudeFiles.length === 0) {
    const normAgentsDir = agentsSkillsDir.replace(/\\/g, '/');
    lints.push({
      ruleId: 'BO-CFG-16',
      severity: 'info',
      harness: 'claude-code',
      file: normAgentsDir,
      message: `Skills Path Placement Note (BO-CFG-16): ${agentsFiles.length} project SKILL.md file(s) exist only under .agents/skills/, while Claude Code discovers project skills under .claude/skills/.`,
      remediation: 'Mirror or symlink project skills you want Claude Code to load into .claude/skills/.'
    });
  }

  return lints;
}

/**
 * Per-file BO-CFG-16 checks: missing frontmatter name/description, overlong description, broad trigger hijacking.
 */
function lintSkillMarkdownFile(fp, harness = 'claude-code') {
  const lints = [];
  const normPath = fp.replace(/\\/g, '/');
  let text;
  try {
    text = fs.readFileSync(fp, 'utf8');
  } catch {
    return lints; // ignore: skip unreadable SKILL.md file
  }
  {
    const fm = parseSkillFrontmatter(text);
    if (!fm.hasFrontmatter || !fm.name || !fm.description) {
      lints.push({
        ruleId: 'BO-CFG-16',
        severity: 'warn',
        harness,
        file: normPath,
        message: `Skill Frontmatter Incomplete (BO-CFG-16): ${normPath} is missing valid YAML frontmatter name or description.`,
        remediation:
          'Add YAML frontmatter with concise "name" and "description" fields so host harnesses discover the skill reliably.'
      });
      return lints;
    }
    if (fm.description.length > SKILL_DESCRIPTION_MAX_CHARS) {
      lints.push({
        ruleId: 'BO-CFG-16',
        severity: 'warn',
        harness,
        file: normPath,
        message: `Skill Description Exceeds Harness Limit (BO-CFG-16): description in ${normPath} is ${fm.description.length} chars (> ${SKILL_DESCRIPTION_MAX_CHARS}), risking silent clipping or drops (Codex 1,021 chars; Copilot CLI 1,024 UTF-16 units).`,
        remediation: `Tighten the SKILL.md description to <= ${SKILL_DESCRIPTION_MAX_CHARS} characters and move details into the body.`
      });
    }
    const hijackMatch = SKILL_TRIGGER_HIJACK_PATTERNS.find((p) => p.re.test(fm.description));
    if (hijackMatch) {
      lints.push({
        ruleId: 'BO-CFG-16',
        severity: 'warn',
        harness,
        file: normPath,
        message: `Skill Frontmatter Trigger Hijack Pattern (BO-CFG-16): description in ${normPath} uses broad routing imperative ("${hijackMatch.label}"), risking false activations and unwanted SKILL.md context bloat.`,
        remediation:
          'Replace global routing imperatives with narrow, literal scope triggers describing exact tasks or file types.'
      });
    }
  }
  return lints;
}

function realpathKey(fp) {
  try {
    return canonicalizePath(fs.realpathSync(fp));
  } catch {
    return canonicalizePath(fp); // ignore: fallback to canonicalized path when realpath fails
  }
}

function skillIdentity(fp) {
  let name;
  try {
    name = parseSkillFrontmatter(fs.readFileSync(fp, 'utf8')).name || '';
  } catch {
    name = ''; // ignore: unreadable SKILL.md falls back to its directory name
  }
  return String(name || path.basename(path.dirname(fp)))
    .trim()
    .toLowerCase();
}

/**
 * BO-CFG-16 (Antigravity): frontmatter checks for project `.agents/skills` and, outside repo-only/CI mode,
 * user-level `~/.agents/skills` (discovered since Antigravity v2.36.0, 2026-11-27), plus same-name collisions
 * where the `~/.gemini` copy takes precedence and silently shadows the `~/.agents` copy.
 */
export function auditAntigravitySkillDirs({ cwd = '', homeDir = '', geminiSkillsDir = '', repoOnly = false } = {}) {
  const lints = [];
  const projectDir = cwd ? path.join(cwd, '.agents', 'skills') : '';
  const userAgentsDir = !repoOnly && homeDir ? path.join(homeDir, '.agents', 'skills') : '';
  const geminiDir = repoOnly
    ? ''
    : geminiSkillsDir || (homeDir ? path.join(homeDir, '.gemini', 'config', 'skills') : '');

  const seen = new Set();
  const files = [];
  for (const fp of [...collectSkillMarkdownFiles(projectDir), ...collectSkillMarkdownFiles(userAgentsDir)]) {
    const key = realpathKey(fp);
    if (seen.has(key)) continue;
    seen.add(key);
    files.push(fp);
  }
  for (const fp of files) {
    lints.push(...lintSkillMarkdownFile(fp, 'antigravity'));
  }

  if (userAgentsDir && geminiDir) {
    const geminiByName = new Map();
    for (const fp of collectSkillMarkdownFiles(geminiDir)) {
      const id = skillIdentity(fp);
      if (id && !geminiByName.has(id)) geminiByName.set(id, fp);
    }
    for (const fp of collectSkillMarkdownFiles(userAgentsDir)) {
      const id = skillIdentity(fp);
      const winner = id ? geminiByName.get(id) : null;
      if (!winner || realpathKey(winner) === realpathKey(fp)) continue;
      const normLoser = fp.replace(/\\/g, '/');
      const normWinner = winner.replace(/\\/g, '/');
      lints.push({
        ruleId: 'BO-CFG-16',
        severity: 'info',
        harness: 'antigravity',
        file: normLoser,
        message:
          `Shadowed Skill (BO-CFG-16): ${normLoser} shares the name "${id}" with ${normWinner}. ` +
          'Antigravity (v2.36.0+) loads the ~/.gemini copy on name collisions, so edits to the ~/.agents copy have no effect.',
        remediation: 'Rename one of the skills, or keep a single copy (use ~/.gemini only for deliberate overrides).'
      });
    }
  }

  return lints;
}

function collectCommandMarkdownFiles(rootDir, maxDepth = 3) {
  const out = [];
  if (!rootDir || !fs.existsSync(rootDir)) return out;
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      noteSuppressed('cli:rules_hygiene_readdir_commands', err);
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        out.push(full);
      }
    }
  };
  walk(rootDir, 0);
  return out.sort();
}

function normalizeModelFamily(raw = '') {
  const s = String(raw || '')
    .trim()
    .toLowerCase();
  if (!s || s === 'inherit' || s === 'default') return '';
  if (s === 'opusplan') return 'opusplan';
  if (s === 'opus' || s.startsWith('claude-opus')) return 'opus';
  if (s === 'sonnet' || s.startsWith('claude-sonnet')) return 'sonnet';
  if (s === 'haiku' || s.startsWith('claude-haiku')) return 'haiku';
  return s;
}

/**
 * BO-CFG-22: Audits `opusplan` model configuration (mid-session Opus/Sonnet toggle cache rebuilds)
 * and skill/command `model:` frontmatter pins without `context: fork`.
 */
export function auditModelSwitchConfigRisks({
  settingsLayers = [],
  cwd = '',
  homeDir = '',
  env = process.env,
  repoOnly = false,
  harness = 'claude-code'
} = {}) {
  let configuredModel = '';
  let configuredModelSource = '.claude/settings.json';

  for (const layer of settingsLayers) {
    const parsed = layer?.doc?.parsed;
    const label = String(layer?.label || layer?.doc?.path || 'settings.json').replace(/\\/g, '/');
    if (!parsed || typeof parsed !== 'object') continue;
    if (typeof parsed.model === 'string' && parsed.model.trim()) {
      configuredModel = parsed.model.trim();
      configuredModelSource = label;
    }
    if (
      parsed.env &&
      typeof parsed.env === 'object' &&
      typeof parsed.env.ANTHROPIC_MODEL === 'string' &&
      parsed.env.ANTHROPIC_MODEL.trim()
    ) {
      configuredModel = parsed.env.ANTHROPIC_MODEL.trim();
      configuredModelSource = label;
    }
  }

  if (!repoOnly && env && typeof env.ANTHROPIC_MODEL === 'string' && env.ANTHROPIC_MODEL.trim()) {
    configuredModel = env.ANTHROPIC_MODEL.trim();
    configuredModelSource = 'env';
  }

  const lints = [];
  const configuredFamily = normalizeModelFamily(configuredModel);
  const opusplanConfigured = configuredFamily === 'opusplan';

  if (opusplanConfigured) {
    lints.push({
      ruleId: 'BO-CFG-22',
      severity: 'warn',
      harness,
      file: configuredModelSource,
      message:
        `OpusPlan Mode Toggle Cache Rebuild Risk (BO-CFG-22): Configured model "${configuredModel}" ` +
        'switches between Opus (plan) and Sonnet (execution) mid-session, forcing a full cold prompt-cache rebuild on every mode toggle.',
      remediation:
        'Pin a single session model (e.g., Opus or Sonnet) and delegate contrasting subtasks to subagents, or accept the cold rebuild only at clean task boundaries.'
    });
  }

  const candidateFiles = [];
  if (cwd) {
    for (const fp of collectSkillMarkdownFiles(path.join(cwd, '.claude', 'skills'))) {
      candidateFiles.push({ path: fp, kind: 'skill' });
    }
    for (const fp of collectCommandMarkdownFiles(path.join(cwd, '.claude', 'commands'))) {
      candidateFiles.push({ path: fp, kind: 'command' });
    }
  }
  if (!repoOnly && homeDir) {
    for (const fp of collectSkillMarkdownFiles(path.join(homeDir, '.claude', 'skills'))) {
      candidateFiles.push({ path: fp, kind: 'skill' });
    }
    for (const fp of collectCommandMarkdownFiles(path.join(homeDir, '.claude', 'commands'))) {
      candidateFiles.push({ path: fp, kind: 'command' });
    }
  }

  const seen = new Set();
  const mismatchedFiles = [];
  for (const item of candidateFiles) {
    const dedupeKey = resolveCanonicalDedupeKey(item.path, 'cli:rules_hygiene_realpath_skill');
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    let text;
    try {
      text = fs.readFileSync(item.path, 'utf8');
    } catch (err) {
      noteSuppressed('cli:rules_hygiene_read_skill', err);
      continue;
    }
    const fm = parseSkillFrontmatter(text);
    if (!fm.hasFrontmatter || !fm.model) continue;
    if (
      String(fm.context || '')
        .trim()
        .toLowerCase() === 'fork'
    )
      continue;

    const pinnedFamily = normalizeModelFamily(fm.model);
    if (!pinnedFamily) continue;
    if (configuredFamily && configuredFamily !== 'opusplan' && pinnedFamily === configuredFamily) {
      continue;
    }

    const normPath = item.path.replace(/\\/g, '/');
    mismatchedFiles.push({
      file: normPath,
      kind: item.kind,
      pinnedModel: fm.model,
      configuredModel: configuredModel || null
    });
    lints.push({
      ruleId: 'BO-CFG-22',
      severity: 'warn',
      harness,
      file: normPath,
      message:
        `Skill/Command Model Frontmatter Cache Bust (BO-CFG-22): ${normPath} pins "model: ${fm.model}" without "context: fork"` +
        `${configuredModel ? ` (differs from configured model "${configuredModel}")` : ''}, ` +
        'switching the main-thread model mid-session and invalidating the prompt cache.',
      remediation:
        'Add "context: fork" in frontmatter so the skill/command runs in an isolated subagent, or remove "model:" to inherit the active session model.'
    });
  }

  return {
    status: lints.length > 0 ? 'warn' : 'pass',
    configuredModel: configuredModel || null,
    opusplanConfigured,
    mismatchedFiles,
    lints
  };
}

function listMarkdownFilesInDir(dirPath, { recursive = true, maxDepth = 4 } = {}) {
  const out = [];
  if (!dirPath || !fs.existsSync(dirPath)) return out;
  const visitedDirs = new Set();
  const walk = (dir, depth) => {
    const dirKey = resolveCanonicalDedupeKey(dir, 'cli:rules_hygiene_realpath_rules_dir');
    if (visitedDirs.has(dirKey)) return;
    visitedDirs.add(dirKey);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      noteSuppressed('cli:rules_hygiene_list_markdown', err);
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (recursive && depth < maxDepth) {
          walk(full, depth + 1);
        }
      } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        out.push(full);
      }
    }
  };
  walk(dirPath, 0);
  return out.sort();
}

function parseRuleTriggerMode(markdown = '') {
  const m = String(markdown || '').match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return 'always_on';
  const trig = m[1].match(/^\s*trigger\s*:\s*([^\r\n#]+)/im);
  if (!trig) return 'always_on';
  return trig[1].trim().toLowerCase() || 'always_on';
}

function auditAntigravityRulesFiles(filePaths = []) {
  const seen = new Set();
  const files = [];
  let totalTokensEst = 0;
  let totalRuleCount = 0;
  let onDemandCount = 0;

  for (const fp of filePaths) {
    if (!fp || !fs.existsSync(fp)) continue;
    const dedupeKey = resolveCanonicalDedupeKey(fp, 'cli:rules_hygiene_realpath_ag_rule');
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    try {
      const text = fs.readFileSync(fp, 'utf8');
      const triggerMode = parseRuleTriggerMode(text);
      const chars = text.length;
      const tokensEst = Math.ceil(chars / CHARS_PER_TOKEN);
      const ruleCount = countDiscreteRules(text);
      const isAlwaysOn = triggerMode !== 'model_decision' && triggerMode !== 'manual';
      files.push({
        path: String(fp).replace(/\\/g, '/'),
        triggerMode,
        alwaysOn: isAlwaysOn,
        chars,
        tokensEst,
        ruleCount
      });
      if (isAlwaysOn) {
        totalTokensEst += tokensEst;
        totalRuleCount += ruleCount;
      } else {
        onDemandCount += 1;
      }
    } catch (err) {
      noteSuppressed('cli:rules_hygiene_read_ag_rule', err);
    }
  }

  let status = 'pass';
  const advisories = [];
  if (totalRuleCount >= RULES_THRESHOLDS.ifScaleCliffRuleCount) {
    status = 'warn';
    advisories.push(
      `IFScale instruction cliff exceeded (${totalRuleCount} >= ${RULES_THRESHOLDS.ifScaleCliffRuleCount} always-on rules); set trigger: model_decision or move domain rules into skills.`
    );
  } else if (totalRuleCount >= RULES_THRESHOLDS.cautionRuleCount) {
    status = 'caution';
    advisories.push(
      `Approaching IFScale instruction adherence drop-off (${totalRuleCount} >= ${RULES_THRESHOLDS.cautionRuleCount} always-on rules).`
    );
  }
  if (totalTokensEst >= RULES_THRESHOLDS.tokenWarning) {
    status = 'warn';
    advisories.push(
      `Static Turn-0 prefix bloat (${totalTokensEst} >= ${RULES_THRESHOLDS.tokenWarning} est. tokens across always-on Antigravity rules).`
    );
  }

  return { files, totalTokensEst, totalRuleCount, onDemandCount, status, advisories };
}

export { listMarkdownFilesInDir, parseRuleTriggerMode, auditAntigravityRulesFiles };
