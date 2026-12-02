/**
 * @file src/cli/startup-audit/auto-fix.mjs
 * Safe, workspace-scoped Turn-0 configuration & rules auto-fix planner,
 * unified diff emitter, and atomic applier (`burnoff audit --startup --fix --diff`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { canonicalizePath } from '../../config/paths.mjs';
import { atomicWriteFileSync } from '../../storage/atomic-io.mjs';
import { noteSuppressed } from '../../storage/diagnostics.mjs';
import { CHARS_PER_TOKEN, parseJsoncReadOnly } from './jsonc.mjs';

const JSON_TRAILING_NL_RE = /\r?\n$/;

function isInsideWorkspace(filePath, cwd) {
  if (!filePath || !cwd) return false;
  const resolvedFile = path.resolve(filePath);
  const resolvedCwd = path.resolve(cwd);
  const rel = path.relative(resolvedCwd, resolvedFile);
  return (
    Boolean(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) ||
    canonicalizePath(resolvedFile) === canonicalizePath(resolvedCwd)
  );
}

function toRelPath(filePath, cwd) {
  return path.relative(path.resolve(cwd), path.resolve(filePath)).replace(/\\/g, '/');
}

/**
 * Generates a compact standard unified diff (`--- a/...`, `+++ b/...`) with 3 context lines.
 * Pure JS LCS/Myers-style line diff bounded safely for config/markdown files.
 */
export function formatUnifiedDiff(relPath, beforeText, afterText, { context = 3 } = {}) {
  const normRel = String(relPath || 'file')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  const beforeLines = String(beforeText ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  const afterLines = String(afterText ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n');

  let prefix = 0;
  const minLen = Math.min(beforeLines.length, afterLines.length);
  while (prefix < minLen && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1;
  }
  let bEnd = beforeLines.length - 1;
  let aEnd = afterLines.length - 1;
  while (bEnd >= prefix && aEnd >= prefix && beforeLines[bEnd] === afterLines[aEnd]) {
    bEnd -= 1;
    aEnd -= 1;
  }
  if (prefix > bEnd && prefix > aEnd) return '';

  const aSlice = beforeLines.slice(prefix, bEnd + 1);
  const bSlice = afterLines.slice(prefix, aEnd + 1);
  const ops = [];

  for (let i = 0; i < prefix; i += 1) {
    ops.push({ type: ' ', line: beforeLines[i] });
  }

  // Use DP LCS on the changed middle window when reasonably sized; else simple replace block.
  const n = aSlice.length;
  const m = bSlice.length;
  if (n * m <= 250000) {
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        if (aSlice[i] === bSlice[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
        else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (aSlice[i] === bSlice[j]) {
        ops.push({ type: ' ', line: aSlice[i] });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: '-', line: aSlice[i] });
        i += 1;
      } else {
        ops.push({ type: '+', line: bSlice[j] });
        j += 1;
      }
    }
    while (i < n) {
      ops.push({ type: '-', line: aSlice[i] });
      i += 1;
    }
    while (j < m) {
      ops.push({ type: '+', line: bSlice[j] });
      j += 1;
    }
  } else {
    for (const line of aSlice) ops.push({ type: '-', line });
    for (const line of bSlice) ops.push({ type: '+', line });
  }

  for (let i = bEnd + 1; i < beforeLines.length; i += 1) {
    ops.push({ type: ' ', line: beforeLines[i] });
  }

  // Group into hunks with `context` lines around each non-equal run.
  const changeIndices = [];
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx].type !== ' ') changeIndices.push(idx);
  }
  if (changeIndices.length === 0) return '';

  const ranges = [];
  let hStart = Math.max(0, changeIndices[0] - context);
  let hEnd = Math.min(ops.length - 1, changeIndices[0] + context);
  for (let k = 1; k < changeIndices.length; k += 1) {
    const s = Math.max(0, changeIndices[k] - context);
    const e = Math.min(ops.length - 1, changeIndices[k] + context);
    if (s <= hEnd + 1) {
      hEnd = Math.max(hEnd, e);
    } else {
      ranges.push([hStart, hEnd]);
      hStart = s;
      hEnd = e;
    }
  }
  ranges.push([hStart, hEnd]);

  // Compute 1-based line numbers for each op position.
  const aLineAt = new Array(ops.length);
  const bLineAt = new Array(ops.length);
  let aCur = 1;
  let bCur = 1;
  for (let idx = 0; idx < ops.length; idx += 1) {
    aLineAt[idx] = aCur;
    bLineAt[idx] = bCur;
    if (ops[idx].type !== '+') aCur += 1;
    if (ops[idx].type !== '-') bCur += 1;
  }

  const out = [`--- a/${normRel}`, `+++ b/${normRel}`];
  for (const [start, end] of ranges) {
    let aCount = 0;
    let bCount = 0;
    const body = [];
    for (let idx = start; idx <= end; idx += 1) {
      const op = ops[idx];
      if (op.type !== '+') aCount += 1;
      if (op.type !== '-') bCount += 1;
      body.push(`${op.type}${op.line}`);
    }
    const aStart = aCount === 0 ? Math.max(0, aLineAt[start] - 1) : aLineAt[start];
    const bStart = bCount === 0 ? Math.max(0, bLineAt[start] - 1) : bLineAt[start];
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`, ...body);
  }
  return out.join('\n') + '\n';
}

function normalizeRulesLosslessly(markdown = '') {
  const eol = markdown.includes('\r\n') ? '\r\n' : '\n';
  const lines = String(markdown || '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  const out = [];
  let inFence = false;
  let fenceChar = '';
  let inHtmlComment = false;
  let consecutiveBlanks = 0;
  let prevBulletNormalized = null;

  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];
    const fenceMatch = line.match(/^\s*(```+|~~~+)/);
    if (fenceMatch && !inHtmlComment) {
      const ch = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      consecutiveBlanks = 0;
      prevBulletNormalized = null;
      out.push(line);
      continue;
    }

    if (inFence) {
      out.push(line);
      continue;
    }

    if (inHtmlComment) {
      const endIdx = line.indexOf('-->');
      if (endIdx === -1) continue;
      line = line.slice(endIdx + 3);
      inHtmlComment = false;
    }

    // Strip inline HTML comments outside code fences.
    let cleaned = '';
    let pos = 0;
    while (pos < line.length) {
      const startIdx = line.indexOf('<!--', pos);
      if (startIdx === -1) {
        cleaned += line.slice(pos);
        break;
      }
      cleaned += line.slice(pos, startIdx);
      const endIdx = line.indexOf('-->', startIdx + 4);
      if (endIdx === -1) {
        inHtmlComment = true;
        break;
      }
      pos = endIdx + 3;
    }

    cleaned = cleaned.replace(/[ \t]+$/g, '');
    if (cleaned === '') {
      consecutiveBlanks += 1;
      if (consecutiveBlanks > 2) continue;
      prevBulletNormalized = null;
      out.push('');
      continue;
    }
    consecutiveBlanks = 0;

    if (/^\s*(?:[-*+]|\d+\.)\s+\S/.test(cleaned)) {
      const normBullet = cleaned.replace(/\s+/g, ' ').trim();
      if (prevBulletNormalized !== null && normBullet === prevBulletNormalized) {
        continue;
      }
      prevBulletNormalized = normBullet;
    } else {
      prevBulletNormalized = null;
    }

    out.push(cleaned);
  }

  while (out.length > 1 && out[out.length - 1] === '' && out[out.length - 2] === '') {
    out.pop();
  }
  return out.join(eol);
}

function findLargeMarkdownSections(markdown = '', minTokens = 350) {
  const lines = String(markdown || '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  const sections = [];
  let curTitle = null;
  let curStart = 0;
  let curChars = 0;

  const flush = (endLine) => {
    if (!curTitle) return;
    const estTokens = Math.ceil(curChars / CHARS_PER_TOKEN);
    if (estTokens >= minTokens) {
      const slug =
        curTitle
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 40) || 'section';
      sections.push({ title: curTitle, slug, startLine: curStart, endLine, estTokens });
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const h = lines[i].match(/^##\s+(.+)$/);
    if (h) {
      flush(i);
      curTitle = h[1].trim();
      curStart = i + 1;
      curChars = lines[i].length;
    } else if (curTitle) {
      curChars += lines[i].length + 1;
    }
  }
  flush(lines.length);
  return sections.sort((a, b) => b.estTokens - a.estTokens);
}

function createJsonMutator(resolvedCwd, skipped, jsonEdits) {
  return (filePath) => {
    const resolved = path.resolve(filePath);
    if (!isInsideWorkspace(resolved, resolvedCwd)) return null;
    if (jsonEdits.has(resolved)) return jsonEdits.get(resolved);
    if (!fs.existsSync(resolved)) return null;
    const res = parseJsoncReadOnly(resolved);
    if (!res.parseOk || !res.parsed || typeof res.parsed !== 'object' || Array.isArray(res.parsed)) {
      return null;
    }
    if (!res.strictJsonValid) {
      skipped.push({
        filePath: resolved.replace(/\\/g, '/'),
        relPath: toRelPath(resolved, resolvedCwd),
        reason: 'jsonc_comments_present',
        detail: 'Contains JSONC comments or trailing commas; skipped to preserve formatting and comments.'
      });
      return null;
    }
    let raw;
    try {
      raw = fs.readFileSync(resolved, 'utf8');
    } catch (err) {
      noteSuppressed('cli:auto_fix_read_json', err);
      return null;
    }
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const trailingNl = JSON_TRAILING_NL_RE.test(raw);
    const rec = {
      filePath: resolved,
      relPath: toRelPath(resolved, resolvedCwd),
      parsed: JSON.parse(JSON.stringify(res.parsed)),
      raw,
      eol,
      trailingNl,
      ruleIds: new Set(),
      notes: [],
      tokensSaved: 0
    };
    jsonEdits.set(resolved, rec);
    return rec;
  };
}

function planWorkspaceSettingsFixes(report, resolvedCwd, getMutableJson, textChanges) {
  const claudeSettingsCandidates = [
    path.join(resolvedCwd, '.claude', 'settings.json'),
    path.join(resolvedCwd, '.claude', 'settings.local.json')
  ];
  for (const cfgPath of claudeSettingsCandidates) {
    const rec = getMutableJson(cfgPath);
    if (!rec) continue;
    const doc = rec.parsed;

    if (
      doc.env &&
      typeof doc.env === 'object' &&
      /^(false|0)$/i.test(String(doc.env.ENABLE_TOOL_SEARCH ?? '').trim())
    ) {
      doc.env.ENABLE_TOOL_SEARCH = 'auto:5';
      rec.ruleIds.add('BO-MCP-DEFER');
      rec.notes.push('Set env.ENABLE_TOOL_SEARCH="auto:5" to enable deferred MCP loading');
      rec.tokensSaved += Number(report?.claudeCode?.checks?.mcpStartupTax?.startupTaxTokensPerTurn || 0);
    }
    if (doc.disableArtifact === true) {
      delete doc.disableArtifact;
      if (doc.enableArtifact === undefined) doc.enableArtifact = false;
      rec.ruleIds.add('BO-CFG-09');
      rec.notes.push('Migrate deprecated disableArtifact: true -> enableArtifact: false');
      rec.tokensSaved += 8500;
    }
    if (doc.claudeInChromeDefaultEnabled !== undefined) {
      delete doc.claudeInChromeDefaultEnabled;
      rec.ruleIds.add('BO-CFG-02');
      rec.notes.push('Remove misplaced claudeInChromeDefaultEnabled from project settings');
    }
  }

  const agRec = getMutableJson(path.join(resolvedCwd, '.agents', 'mcp_config.json'));
  const agMap = agRec ? agRec.parsed.mcpServers || agRec.parsed.servers : null;
  if (agRec && agMap && typeof agMap === 'object' && !Array.isArray(agMap)) {
    for (const [srvName, srvCfg] of Object.entries(agMap)) {
      if (!srvCfg || typeof srvCfg !== 'object' || Array.isArray(srvCfg)) continue;
      if (srvCfg.eager === true || String(srvCfg.loading || '').toLowerCase() === 'eager') {
        delete srvCfg.eager;
        srvCfg.loading = 'lazy';
        agRec.ruleIds.add('BO-MCP-DEFER');
        agRec.notes.push(`Switch server "${srvName}" from eager loading to lazy`);
      }
    }
  }

  for (const rec of textChanges.jsonEdits.values()) {
    if (rec.ruleIds.size === 0) continue;
    let nextText = JSON.stringify(rec.parsed, null, 2);
    if (rec.eol !== '\n') nextText = nextText.replace(/\n/g, rec.eol);
    if (rec.trailingNl) nextText += rec.eol;
    if (nextText === rec.raw) continue;
    textChanges.list.push({
      id: Array.from(rec.ruleIds).join('+'),
      ruleIds: Array.from(rec.ruleIds),
      filePath: rec.filePath.replace(/\\/g, '/'),
      relPath: rec.relPath,
      summary: rec.notes.join('; '),
      estimatedTokensSaved: rec.tokensSaved,
      before: rec.raw,
      after: nextText,
      diff: formatUnifiedDiff(rec.relPath, rec.raw, nextText)
    });
  }
}

function planAgentOmitClaudeMdFixes(report, resolvedCwd, textChanges, manualSuggestions) {
  const claudeRootTokens = Number(report?.rulesAudit?.byHarness?.claudeCode?.totalTokensEst || 0);
  const candidates = report?.claudeCode?.checks?.customAgents?.omitClaudeMdCandidates || [];
  if (claudeRootTokens < 1500 || !Array.isArray(candidates)) return;
  for (const cand of candidates) {
    if (!cand?.path) continue;
    if (!isInsideWorkspace(cand.path, resolvedCwd)) {
      manualSuggestions.push({
        ruleId: 'BO-CFG-18',
        file: String(cand.path),
        suggestion: `Add "omitClaudeMd: true" to frontmatter of global agent ${cand.name} (${cand.path})`
      });
      continue;
    }
    let raw;
    try {
      raw = fs.readFileSync(cand.path, 'utf8');
    } catch (err) {
      noteSuppressed('cli:auto_fix_read_agent', err);
      continue;
    }
    const fmMatch = raw.match(/^(---\r?\n[\s\S]*?)(\r?\n---)/);
    if (!fmMatch || /(?:^|\r?\n)omitClaudeMd\s*:/i.test(fmMatch[1])) continue;
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const nextText = raw.replace(/^(---\r?\n[\s\S]*?)(\r?\n---)/, `$1${eol}omitClaudeMd: true$2`);
    if (nextText === raw) continue;
    const relPath = toRelPath(cand.path, resolvedCwd);
    textChanges.push({
      id: 'BO-CFG-18',
      ruleIds: ['BO-CFG-18'],
      filePath: path.resolve(cand.path).replace(/\\/g, '/'),
      relPath,
      summary: `Add omitClaudeMd: true to lookup agent "${cand.name}" (saves ~${claudeRootTokens} tok/spawn)`,
      estimatedTokensSaved: claudeRootTokens,
      before: raw,
      after: nextText,
      diff: formatUnifiedDiff(relPath, raw, nextText)
    });
  }
}

function planRulesTrimAndSplitFixes(report, resolvedCwd, textChanges, manualSuggestions) {
  const seenRules = new Set();
  for (const harnessKey of ['claudeCode', 'antigravity']) {
    const bucket = report?.rulesAudit?.byHarness?.[harnessKey];
    if (!bucket || (bucket.status !== 'warn' && bucket.status !== 'caution')) continue;
    for (const f of bucket.files || []) {
      if (!f?.path || seenRules.has(f.path)) continue;
      seenRules.add(f.path);
      if (!isInsideWorkspace(f.path, resolvedCwd)) continue;
      let raw;
      try {
        raw = fs.readFileSync(f.path, 'utf8');
      } catch (err) {
        noteSuppressed('cli:auto_fix_read_rule', err);
        continue;
      }
      const normalized = normalizeRulesLosslessly(raw);
      const savedChars = raw.length - normalized.length;
      const relPath = toRelPath(f.path, resolvedCwd);
      let effectiveText = raw;
      if (savedChars >= 100 && normalized !== raw) {
        const savedTokens = Math.max(1, Math.ceil(savedChars / CHARS_PER_TOKEN));
        effectiveText = normalized;
        textChanges.push({
          id: 'BO-RULE-TRIM',
          ruleIds: ['BO-RULE-TRIM'],
          filePath: path.resolve(f.path).replace(/\\/g, '/'),
          relPath,
          summary: `Losslessly trim HTML comments, excess blank lines, and consecutive duplicate bullets (-${savedChars} chars / ~${savedTokens} tok)`,
          estimatedTokensSaved: savedTokens,
          before: raw,
          after: normalized,
          diff: formatUnifiedDiff(relPath, raw, normalized)
        });
      }
      const remainingTokens = Math.ceil(effectiveText.length / CHARS_PER_TOKEN);
      if (remainingTokens >= 1500) {
        for (const sec of findLargeMarkdownSections(effectiveText, 350).slice(0, 3)) {
          const target =
            harnessKey === 'claudeCode'
              ? `.claude/rules/${sec.slug}.md (with "paths:" frontmatter) or .claude/skills/${sec.slug}/SKILL.md`
              : `.agents/skills/${sec.slug}/SKILL.md (or set "trigger: model_decision" in .agents/rules/${sec.slug}.md)`;
          manualSuggestions.push({
            ruleId: 'BO-RULE-SPLIT',
            file: relPath,
            suggestion: `Split section "## ${sec.title}" (L${sec.startLine}-L${sec.endLine}, ~${sec.estTokens} tok) from ${relPath} into ${target}`
          });
        }
      }
    }
  }
}

function appendGlobalManualSuggestions(report, textChanges, manualSuggestions) {
  const chromeChk = report?.claudeCode?.checks?.chromeDefaultEnabled;
  if (chromeChk?.status === 'warn' && chromeChk.fix) {
    manualSuggestions.push({ ruleId: 'BO-CFG-01', file: '~/.claude.json', suggestion: chromeChk.fix });
  }
  const eagerGate = report?.claudeCode?.checks?.mcpStartupTax;
  if (eagerGate?.eagerGateActive && eagerGate.unusedEagerServers?.length > 0) {
    const hasLocalOverride = textChanges.some((c) => c.ruleIds.includes('BO-MCP-DEFER'));
    if (!hasLocalOverride) {
      manualSuggestions.push({
        ruleId: 'BO-MCP-DEFER',
        file: eagerGate.unusedEagerServers[0].sourceFile || 'settings.json',
        suggestion: `Enable deferred MCP loading (ENABLE_TOOL_SEARCH="auto:5") or disable unused eager servers: ${eagerGate.unusedEagerServers.map((s) => s.name).join(', ')}`
      });
    }
  }
}

/**
 * Computes a deterministic, safe workspace-only fix plan and unified diffs
 * from a startup audit report.
 */
export function planStartupAuditFixes(report = {}, { cwd = process.cwd() } = {}) {
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const skipped = [];
  const manualSuggestions = [];
  const jsonEdits = new Map();
  const textChanges = [];
  const getMutableJson = createJsonMutator(resolvedCwd, skipped, jsonEdits);

  planWorkspaceSettingsFixes(report, resolvedCwd, getMutableJson, { jsonEdits, list: textChanges });
  planAgentOmitClaudeMdFixes(report, resolvedCwd, textChanges, manualSuggestions);
  planRulesTrimAndSplitFixes(report, resolvedCwd, textChanges, manualSuggestions);
  appendGlobalManualSuggestions(report, textChanges, manualSuggestions);

  const totalEstimatedTokensSaved = textChanges.reduce((sum, c) => sum + Number(c.estimatedTokensSaved || 0), 0);
  return {
    ok: true,
    cwd: resolvedCwd.replace(/\\/g, '/'),
    changes: textChanges,
    skipped,
    manualSuggestions,
    totalEstimatedTokensSaved
  };
}

/**
 * Applies a fix plan atomically with `.burnoff.bak` backups and optimistic concurrency verification.
 */
export function applyStartupAuditFixes(plan, { dryRun = false, backup = true } = {}) {
  const changes = Array.isArray(plan?.changes) ? plan.changes : [];
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      applied: [],
      backups: [],
      skipped: [...(plan?.skipped || [])],
      plan
    };
  }

  const applied = [];
  const backups = [];
  const skipped = [...(plan?.skipped || [])];

  for (const ch of changes) {
    if (!ch?.filePath || typeof ch.after !== 'string') continue;
    if (!fs.existsSync(ch.filePath)) {
      skipped.push({ filePath: ch.filePath, relPath: ch.relPath, reason: 'missing_file' });
      continue;
    }
    let current;
    try {
      current = fs.readFileSync(ch.filePath, 'utf8');
    } catch (err) {
      noteSuppressed('cli:auto_fix_reverify_read', err);
      skipped.push({ filePath: ch.filePath, relPath: ch.relPath, reason: 'read_failed' });
      continue;
    }
    if (current !== ch.before) {
      skipped.push({ filePath: ch.filePath, relPath: ch.relPath, reason: 'modified_concurrently' });
      continue;
    }
    if (backup) {
      const bakPath = `${ch.filePath}.burnoff.bak`;
      atomicWriteFileSync(bakPath, ch.before, { encoding: 'utf8' });
      backups.push(bakPath.replace(/\\/g, '/'));
    }
    atomicWriteFileSync(ch.filePath, ch.after, { encoding: 'utf8' });
    applied.push({
      id: ch.id,
      relPath: ch.relPath,
      filePath: ch.filePath,
      summary: ch.summary,
      estimatedTokensSaved: ch.estimatedTokensSaved
    });
  }

  return {
    ok: true,
    dryRun: false,
    applied,
    backups,
    skipped
  };
}

/**
 * Formats auto-fix plan, diffs, skipped files, and manual suggestions for terminal output.
 */
export function formatStartupAuditFixReport(plan = {}, applyResult = null) {
  const lines = [];
  const changes = Array.isArray(plan?.changes) ? plan.changes : [];
  const applied = Array.isArray(applyResult?.applied) ? applyResult.applied : [];
  const dryRun = Boolean(applyResult?.dryRun || !applyResult);

  if (changes.length === 0 && (plan?.skipped?.length || 0) === 0 && (plan?.manualSuggestions?.length || 0) === 0) {
    return 'Turn-0 Auto-Fix: no safe workspace changes needed.\n';
  }

  lines.push(
    `Turn-0 Auto-Fix (${dryRun ? 'preview/diff' : `applied ${applied.length}/${changes.length}`}, est. -${Number(plan?.totalEstimatedTokensSaved || 0).toLocaleString('en-US')} tok):`
  );
  for (const ch of changes) {
    lines.push(`  - [${ch.id}] ${ch.relPath}: ${ch.summary}`);
    if (ch.diff) {
      lines.push(ch.diff.trimEnd());
    }
  }
  for (const sk of applyResult?.skipped || plan?.skipped || []) {
    lines.push(`  - [skipped] ${sk.relPath || sk.filePath}: ${sk.reason}${sk.detail ? ` (${sk.detail})` : ''}`);
  }
  for (const sug of plan?.manualSuggestions || []) {
    lines.push(`  - [manual] ${sug.ruleId} (${sug.file}): ${sug.suggestion}`);
  }
  return lines.join('\n') + '\n';
}
