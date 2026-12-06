/**
 * @file src/cli/report.mjs
 * CLI handler for `burnoff report [<transcript> | --session <id> | --latest] [--out <file>] [--open] [--json] [--anonymize]`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { redactSecretsPure } from '../config/credential-scrubber.mjs';
import { resolveEffectiveMode } from '../config/mode.mjs';
import { getHomeDir, getWorkspaceStateDir } from '../config/paths.mjs';
import { loadBurnoffPolicy } from '../config/policy.mjs';
import { readWorkspaceControlState } from '../guards/snooze.mjs';
import {
  discoverAntigravityTranscripts,
  isAntigravityTranscriptContent,
  parseAntigravityTranscript
} from '../storage/antigravity-parser.mjs';
import { atomicWriteFileSync } from '../storage/atomic-io.mjs';
import { noteSuppressed } from '../storage/diagnostics.mjs';
import { readFireLogEntries } from '../storage/fire-log.mjs';
import { discoverClaudeCodeSessions, parseClaudeCodeJsonl, readBoundedTailUtf8 } from '../storage/jsonl-parser.mjs';
import { readLedgerEntries } from '../storage/ledger.mjs';
import { replayTranscriptSession } from './replay.mjs';
import { markCoachTipsSeen } from './tips.mjs';
import { buildCarryModel, classifyRuleActionGroup } from './report/carry-model.mjs';
import { isValidReportNonce, renderReportFile, renderReportPanel } from './report/render-html.mjs';

function shortHash(value) {
  return crypto
    .createHash('sha256')
    .update(String(value || ''))
    .digest('hex')
    .slice(0, 8);
}

function cleanTitleText(raw) {
  return String(raw || '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '')
    .replace(/<\/?(?:USER_REQUEST|CONTEXT_SUMMARY|SYSTEM_MESSAGE|ADDITIONAL_METADATA)[^>]*>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 72);
}

function stripPathPrefix(resolvedNorm, prefixNorm, isWin) {
  const resCmp = isWin ? resolvedNorm.toLowerCase() : resolvedNorm;
  const pfxCmp = isWin ? prefixNorm.toLowerCase() : prefixNorm;
  if (resCmp === pfxCmp) return '.';
  if (resCmp.startsWith(`${pfxCmp}/`)) return resolvedNorm.slice(prefixNorm.length + 1) || '.';
  return null;
}

function makeLabelSanitizer({ cwd, homeDir, anonymize }) {
  const cwdNorm = path.resolve(cwd).replace(/\\/g, '/');
  const homeNorm = path.resolve(homeDir).replace(/\\/g, '/');
  const isWin = process.platform === 'win32';
  return (rawText, kind = 'cmd') => {
    const scrubbed = redactSecretsPure(String(rawText || '')).sanitized;
    if (kind === 'path') {
      const normalized = scrubbed.replace(/\\/g, '/');
      const resolvedNorm = path.resolve(cwd, normalized).replace(/\\/g, '/');
      let rel = normalized;
      const cwdRel = stripPathPrefix(resolvedNorm, cwdNorm, isWin);
      const homeRel = homeNorm ? stripPathPrefix(resolvedNorm, homeNorm, isWin) : null;
      if (cwdRel !== null) rel = cwdRel;
      else if (homeRel !== null) rel = homeRel === '.' ? '~' : `~/${homeRel}`;
      return anonymize ? `file_${shortHash(rel)}${path.extname(rel)}` : rel;
    }
    if (anonymize) return kind === 'title' ? `session_${shortHash(scrubbed)}` : 'redacted';
    if (kind === 'title') return cleanTitleText(scrubbed);
    return kind === 'cmd' && scrubbed.length > 80 ? `${scrubbed.slice(0, 77)}...` : scrubbed;
  };
}

function discoverAllSessions({ cwd, homeDir, allWorkspaces = false }) {
  const cc = discoverClaudeCodeSessions(homeDir, { cwd, allWorkspaces }).map((s) => ({ ...s, harness: 'claude' }));
  const ag = discoverAntigravityTranscripts({ homeDir, cwd, allWorkspaces }).map((s) => ({
    ...s,
    harness: 'antigravity'
  }));
  return [...cc, ...ag].sort((a, b) => Number(b.mtimeMs || 0) - Number(a.mtimeMs || 0));
}

function resolveTranscriptTarget({ targetPath, sessionId, cwd, homeDir }) {
  if (targetPath) {
    const abs = path.resolve(cwd, targetPath);
    if (!fs.existsSync(abs)) return { ok: false, error: `Transcript not found: ${abs}` };
    return { ok: true, filePath: abs, sessionId: path.basename(abs, path.extname(abs)) || 'session', harness: null };
  }
  const scoped = discoverAllSessions({ cwd, homeDir, allWorkspaces: false });
  if (sessionId) {
    const pool = scoped.length > 0 ? scoped : discoverAllSessions({ cwd, homeDir, allWorkspaces: true });
    const hit = pool.find((s) => s.sessionId === sessionId || String(s.sessionId || '').startsWith(sessionId));
    return hit
      ? { ok: true, filePath: hit.filePath, sessionId: hit.sessionId, harness: hit.harness }
      : { ok: false, error: `No session matching "${sessionId}" found.` };
  }
  if (scoped.length > 0) {
    const latest = scoped[0];
    return { ok: true, filePath: latest.filePath, sessionId: latest.sessionId, harness: latest.harness };
  }
  return { ok: false, error: `No workspace transcript found for ${cwd}. Pass a path or --session <id>.` };
}

function buildOffReplayTips(transcriptPath, cwd) {
  try {
    const res = /** @type {any} */ (replayTranscriptSession(transcriptPath, { cwd }));
    if (!res?.ok || !res.firesByRule || typeof res.firesByRule !== 'object') return null;
    const acc = new Map();
    let total = 0;
    for (const [ruleId, stats] of Object.entries(res.firesByRule)) {
      const count = Number(stats?.fires || 0);
      if (count <= 0) continue;
      const group = classifyRuleActionGroup({ ruleId });
      let tokens = Number(stats?.tokensAffected || 0);
      if (ruleId === 'DET-04' && tokens <= 0 && Number(res.savings?.loopBreakTokens || 0) > 0) {
        tokens = Number(res.savings.loopBreakTokens);
      }
      const cur = acc.get(group) || { group, count: 0, tokens: 0 };
      cur.count += count;
      cur.tokens += Math.max(0, Math.round(tokens));
      acc.set(group, cur);
      total += Math.max(0, Math.round(tokens));
    }
    const byGroup = [...acc.values()]
      .filter((g) => g.tokens > 0)
      .sort((a, b) => b.tokens - a.tokens || b.count - a.count);
    return byGroup.length > 0 && total > 0 ? { byGroup, total } : null;
  } catch (err) {
    noteSuppressed('cli:report_off_replay', err);
    return null;
  }
}

function collectSessionLogs(cwd, homeDir, sessionId) {
  const counts = { deny: 0, ask: 0, clamp: 0, replace: 0 };
  let fireEntries = [];
  let ledgerEntries = [];
  if (sessionId) {
    try {
      fireEntries = readFireLogEntries(cwd, { homeDir });
      for (const e of fireEntries) {
        if (!e || !e.wouldHave) continue;
        if (e.sessionId !== sessionId && !String(sessionId).startsWith(String(e.sessionId || ''))) continue;
        if (Object.prototype.hasOwnProperty.call(counts, e.wouldHave)) counts[e.wouldHave] += 1;
      }
    } catch (err) {
      noteSuppressed('cli:report_read_fires', err);
    }
    try {
      ledgerEntries = readLedgerEntries({ homeDir, includeAllShards: true });
    } catch (err) {
      noteSuppressed('cli:report_read_ledger', err);
    }
  }
  return { counts, fireEntries, ledgerEntries };
}

function openFileSafely(filePath, customOpener) {
  if (typeof customOpener === 'function') {
    customOpener(filePath);
    return;
  }
  const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(cmd, [filePath], { stdio: 'ignore', detached: true, shell: false });
  child.unref();
}

function readPackageVersionSafe() {
  try {
    const pkgPath = new URL('../../package.json', import.meta.url);
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (pkg?.version) return String(pkg.version);
  } catch {
    return '2.5.0';
  }
  return '2.5.0';
}

function emitPanelError(io, message) {
  io.stdout.write(`${JSON.stringify({ ok: false, error: String(message || 'Report failed') })}\n`);
  return 1;
}

function validateReportTarget(flags) {
  const rawTarget = flags.target !== undefined ? String(flags.target).trim().toLowerCase() : 'file';
  if (rawTarget !== 'file' && rawTarget !== 'panel') {
    return { ok: false, target: 'file', error: `Invalid --target "${flags.target}". Expected "file" or "panel".` };
  }
  if (rawTarget === 'panel') {
    const nonce = typeof flags.nonce === 'string' ? flags.nonce.trim() : '';
    if (!isValidReportNonce(nonce)) {
      return { ok: false, target: 'panel', error: 'Panel target requires --nonce <32 hex chars>.' };
    }
    return { ok: true, target: 'panel', nonce };
  }
  return { ok: true, target: 'file', nonce: '' };
}

function writeReportOutput(model, outSessionId, flags, cwd, homeDir, io, options, targetSpec) {
  const safeSlug = String(outSessionId || 'session').replace(/[^a-zA-Z0-9._-]+/g, '_');
  const fileName = targetSpec.target === 'panel' ? `report-${safeSlug}.panel.html` : `report-${safeSlug}.html`;
  const outPath =
    typeof flags.out === 'string' && flags.out.trim()
      ? path.resolve(cwd, flags.out.trim())
      : path.join(getWorkspaceStateDir(cwd, homeDir), 'reports', fileName);
  fs.mkdirSync(path.dirname(outPath), { recursive: true, mode: 0o700 });
  const html =
    targetSpec.target === 'panel' ? renderReportPanel(model, { nonce: targetSpec.nonce }) : renderReportFile(model);
  atomicWriteFileSync(outPath, html, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    fs.chmodSync(outPath, 0o600);
  }
  if (targetSpec.target === 'panel') {
    io.stdout.write(
      `${JSON.stringify({ ok: true, path: outPath, sessionId: outSessionId, mode: model.mode?.effective || 'coach' })}\n`
    );
    return 0;
  }
  io.stdout.write(`Wrote Burnoff context report (${Buffer.byteLength(html, 'utf8')} bytes) to ${outPath}\n`);
  if (flags.open) openFileSafely(outPath, options.openFile);
  return 0;
}

function buildModelForTarget(target, flags, cwd, homeDir, options) {
  const rawContent = readBoundedTailUtf8(target.filePath, 0);
  const detectedAg =
    target.harness === 'antigravity' || (!target.harness && isAntigravityTranscriptContent(rawContent));
  const harness = detectedAg ? 'antigravity' : 'claude';
  const parsed = detectedAg
    ? parseAntigravityTranscript(target.filePath, { tailBytes: 0 })
    : parseClaudeCodeJsonl(rawContent);
  const policy = loadBurnoffPolicy(cwd);
  const control = readWorkspaceControlState(
    {},
    { cwd, homeDir, client: harness === 'antigravity' ? 'antigravity' : 'claude-code' }
  );
  const effectiveMode = resolveEffectiveMode({
    policy,
    snoozeDoc: control.doc,
    env: options.env || process.env
  }).mode;
  const anonymize = Boolean(flags.anonymize);
  const outSessionId = anonymize ? shortHash(target.sessionId) : target.sessionId;
  const sanitize = makeLabelSanitizer({ cwd, homeDir, anonymize });
  const logs = collectSessionLogs(cwd, homeDir, target.sessionId);
  const replayTips = effectiveMode === 'off' ? buildOffReplayTips(target.filePath, cwd) : null;
  const model = buildCarryModel({
    parsed,
    harness,
    sessionId: outSessionId,
    rawSessionId: target.sessionId,
    sessionTitle: parsed.sessionTitle || '',
    burnoffVersion: readPackageVersionSafe(),
    modeInfo: { effective: effectiveMode },
    wouldHaveCounts: logs.counts,
    ledgerEntries: logs.ledgerEntries,
    fireEntries: logs.fireEntries,
    replayTips,
    formatLabel: sanitize
  });
  const maxFireTs = (logs.fireEntries || []).reduce((m, e) => Math.max(m, Number(e?.ts || 0)), 0);
  return { model, outSessionId, maxFireTs };
}

/**
 * Executes `burnoff report` cleanly and returns a CLI exit code.
 * @param {string[]} [positionals]
 * @param {Record<string, any>} [flags]
 * @param {{ stdout: { write: (s: string) => any }, stderr: { write: (s: string) => any } }} [io]
 * @param {{ openFile?: (p: string) => void, env?: Record<string, string | undefined> }} [options]
 */
export function runReportCommand(
  positionals = [],
  flags = {},
  io = { stdout: process.stdout, stderr: process.stderr },
  options = {}
) {
  const targetSpec = validateReportTarget(flags);
  if (!targetSpec.ok) {
    if (
      String(flags.target || '')
        .trim()
        .toLowerCase() === 'panel'
    )
      return emitPanelError(io, targetSpec.error);
    io.stderr.write(`${targetSpec.error}\n`);
    return 1;
  }

  const cwd = path.resolve(flags.cwd || process.cwd());
  const homeDir = flags.home ? path.resolve(flags.home) : getHomeDir();
  const rawPos = String(positionals[1] || '').trim();
  const target = resolveTranscriptTarget({
    targetPath: rawPos.startsWith('-') ? '' : rawPos,
    sessionId: typeof flags.session === 'string' ? flags.session.trim() : '',
    cwd,
    homeDir
  });
  if (!target.ok) {
    return targetSpec.target === 'panel' ? emitPanelError(io, target.error) : (io.stderr.write(`${target.error}\n`), 1);
  }

  try {
    const { model, outSessionId, maxFireTs } = buildModelForTarget(target, flags, cwd, homeDir, options);
    const seenNowMs = Math.max(Date.now(), maxFireTs || 0);
    if (flags.json) {
      markCoachTipsSeen({ cwd, homeDir, nowMs: seenNowMs });
      io.stdout.write(`${JSON.stringify(model, null, 2)}\n`);
      return 0;
    }
    const exitCode = writeReportOutput(model, outSessionId, flags, cwd, homeDir, io, options, targetSpec);
    if (exitCode === 0) markCoachTipsSeen({ cwd, homeDir, nowMs: seenNowMs });
    return exitCode;
  } catch (err) {
    const msg = err?.message || String(err);
    return targetSpec.target === 'panel' ? emitPanelError(io, msg) : (io.stderr.write(`${msg}\n`), 1);
  }
}

export default { runReportCommand };
