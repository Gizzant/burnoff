#!/usr/bin/env node
/**
 * @file scripts/bench-savings.mjs
 * Reproducible offline benchmark exercising Burnoff's real guard, FTS5 offload,
 * Turn-0 startup audit, and pricing engines across 4 deterministic workloads.
 * Usage:
 *   node scripts/bench-savings.mjs [--json]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { runPostToolUseHook } from '../src/guards/post-tool-engine.mjs';
import { runStartupAudit } from '../src/cli/startup-audit.mjs';
import { resolveModelRateCard } from '../src/config/pricing.mjs';
import { isCliEntrypoint } from '../hooks/hook-io.mjs';

export const CACHE_DISCOUNT_MULTIPLIER = 0.27;
const CHARS_PER_TOKEN = 4;

function estTokens(text = '') {
  return Math.ceil(Buffer.byteLength(String(text || ''), 'utf8') / CHARS_PER_TOKEN);
}

function usdFromTokens(tokens, per1M) {
  return Number(((Math.max(0, Number(tokens || 0)) / 1_000_000) * Number(per1M || 0)).toFixed(4));
}

/**
 * Runs 4 deterministic offline workloads in an isolated temp workspace.
 */
export async function runSavingsBenchmarks() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-bench-savings-'));
  const homeDir = path.join(tmpRoot, 'home');
  const wsDir = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });

  try {
    const rateCard = resolveModelRateCard({ model: 'claude-sonnet-5-5' });
    const coldPer1M = Number(rateCard.write5mPer1M || rateCard.inputPer1M || 3);
    const inputPer1M = Number(rateCard.inputPer1M || 3);

    // -----------------------------------------------------------------------
    // Workload 1: 800-line, 72,000-byte log file Read clamp (DET-06)
    // -----------------------------------------------------------------------
    const logLines = Array.from({ length: 800 }, (_, idx) => {
      const n = String(idx + 1).padStart(4, '0');
      return `[2026-11-28T12:00:00Z] INFO worker-${n} processed batch request ok status=200 ms=14`.padEnd(
        89,
        ' '
      );
    });
    const logContent = logLines.join('\n') + '\n';
    const logPath = path.join(wsDir, 'APP_SERVER.log');
    fs.writeFileSync(logPath, logContent, 'utf8');

    const totalLogBytes = Buffer.byteLength(logContent, 'utf8');
    const totalLogTokens = estTokens(logContent);
    const w1Res = runPreToolUseHook(
      {
        session_id: 'bench-w1',
        tool_name: 'Read',
        tool_input: { file_path: logPath }
      },
      { cwd: wsDir, homeDir }
    );
    const w1Out = w1Res.stdout ? JSON.parse(w1Res.stdout) : {};
    const clampedLimit = Number(w1Out?.hookSpecificOutput?.updatedInput?.limit || 0);
    const clampedSlice = logLines.slice(0, clampedLimit).join('\n') + '\n';
    const clampedBytes = Buffer.byteLength(clampedSlice, 'utf8');
    const clampedTokens = estTokens(clampedSlice);
    const w1SavedTokens = Math.max(0, totalLogTokens - clampedTokens);

    // -----------------------------------------------------------------------
    // Workload 2: 3x failing test loop break (DET-04) + PostToolUse offload
    // -----------------------------------------------------------------------
    const noisyPassLines = Array.from(
      { length: 420 },
      (_, idx) => `ok ${idx + 1} - unit spec verified deterministic guard path #${idx + 1} (3.2ms)`
    );
    const noisyTestStdout = [
      ...noisyPassLines,
      'AssertionError [ERR_ASSERTION]: Expected 409 conflict status, received 500',
      '    at file:///workspace/test/checkout.test.mjs:44:12',
      'FAIL test/checkout.test.mjs (1 failed, 420 passed)'
    ].join('\n');
    const postRawTokens = estTokens(noisyTestStdout);
    let postOutTokens = postRawTokens;
    let ftsOffloaded = false;

    for (let attempt = 1; attempt <= 3; attempt++) {
      const cmd = 'npm test -- test/checkout.test.mjs';
      runPreToolUseHook(
        {
          session_id: 'bench-w2',
          tool_name: 'Bash',
          tool_input: { command: cmd }
        },
        { cwd: wsDir, homeDir }
      );
      const postRes = runPostToolUseHook(
        {
          session_id: 'bench-w2',
          tool_name: 'Bash',
          tool_input: { command: cmd },
          tool_response: { stdout: noisyTestStdout, exit_code: 1 },
          is_error: true
        },
        { cwd: wsDir, homeDir }
      );
      if (attempt === 1) {
        const postJson = postRes.stdout ? JSON.parse(postRes.stdout) : {};
        const replaced =
          postJson?.hookSpecificOutput?.updatedToolOutput?.stdout ||
          postJson?.hookSpecificOutput?.additionalContext ||
          noisyTestStdout;
        postOutTokens = estTokens(replaced);
        ftsOffloaded = Boolean(postRes.sanitized?.compressed || postOutTokens < postRawTokens);
      }
    }

    const breakerTrip = runPreToolUseHook(
      {
        session_id: 'bench-w2',
        tool_name: 'Bash',
        tool_input: { command: 'npm test -- test/checkout.test.mjs' }
      },
      { cwd: wsDir, homeDir }
    );
    const perPostSavedTokens = Math.max(0, postRawTokens - postOutTokens);
    // Breaking attempt #4 avoids another wasted turn (assumed ~18,000-tok turn replay avoided)
    const avoidedRetryReplayTokens = breakerTrip.exitCode === 2 || breakerTrip.verdict?.triggered ? 18_000 : 0;
    const w2SavedTokens = perPostSavedTokens * 3 + avoidedRetryReplayTokens;

    // -----------------------------------------------------------------------
    // Workload 3: Bloated Turn-0 config audit (CLAUDE.md + eager .mcp.json)
    // -----------------------------------------------------------------------
    const bloatedClaudeMd = [
      '# Workspace Rules',
      'Always run full clean builds before every single small edit.',
      'NEVER run full builds before small edits.',
      ...Array.from(
        { length: 180 },
        (_, i) => `- Convention #${i + 1}: verify deterministic schema alignment and preserve strict audit parity.`
      )
    ].join('\n');
    fs.writeFileSync(path.join(wsDir, 'CLAUDE.md'), bloatedClaudeMd, 'utf8');

    fs.mkdirSync(path.join(wsDir, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, '.claude', 'settings.json'),
      JSON.stringify({ env: { ENABLE_TOOL_SEARCH: 'false' } }, null, 2),
      'utf8'
    );
    const mcpServers = {};
    for (let s = 1; s <= 4; s++) {
      mcpServers[`server_${s}`] = {
        command: 'node',
        args: [`./mcp-${s}.mjs`],
        estimatedTokens: 3200
      };
    }
    fs.writeFileSync(path.join(wsDir, '.mcp.json'), JSON.stringify({ mcpServers }, null, 2), 'utf8');

    const w3Audit = runStartupAudit({ cwd: wsDir, homeDir, repoOnly: true, client: 'claude' });
    const w3SavedTokens = Number(w3Audit?.summary?.estimatedTurn0ReclaimableTokens || 0);

    // -----------------------------------------------------------------------
    // Workload 4: Ring-0 secret & destructive shell hard blocks (DET-01 / 02)
    // -----------------------------------------------------------------------
    const envBlock = runPreToolUseHook(
      {
        session_id: 'bench-w4',
        tool_name: 'Read',
        tool_input: { file_path: path.join(wsDir, '.env') }
      },
      { cwd: wsDir, homeDir }
    );
    const forcePushBlock = runPreToolUseHook(
      {
        session_id: 'bench-w4',
        tool_name: 'Bash',
        tool_input: { command: 'git push --force origin main' }
      },
      { cwd: wsDir, homeDir }
    );
    const agRmBlock = runPreToolUseHook(
      {
        conversationId: 'bench-w4',
        cwd: wsDir,
        toolCall: { name: 'run_command', args: { CommandLine: 'rm -Recurse -Force src' } }
      },
      { cwd: wsDir, homeDir }
    );
    const agParsed = agRmBlock.stdout ? JSON.parse(agRmBlock.stdout) : {};
    const blocks = [
      { case: 'Claude Read .env', detectorId: envBlock.verdict?.detectorId, exitCode: envBlock.exitCode },
      {
        case: 'Claude git push --force',
        detectorId: forcePushBlock.verdict?.detectorId,
        exitCode: forcePushBlock.exitCode
      },
      {
        case: 'Antigravity rm -Recurse -Force',
        decision: agParsed.decision,
        exitCode: agRmBlock.exitCode
      }
    ];

    const workloads = [
      {
        id: 'W1_READ_CLAMP',
        name: '800-line log Read clamp (DET-06)',
        detector: w1Res.verdict?.detectorId || 'DET-06',
        clampedLines: clampedLimit,
        beforeTokens: totalLogTokens,
        afterTokens: clampedTokens,
        savedTokens: w1SavedTokens,
        coldUsdSaved: usdFromTokens(w1SavedTokens, inputPer1M),
        cachedAmortizedUsdSaved: usdFromTokens(w1SavedTokens, inputPer1M * CACHE_DISCOUNT_MULTIPLIER),
        outcome: clampedLimit > 0 && clampedLimit < 800 ? `PASS (clamped ${totalLogBytes} B -> ${clampedBytes} B)` : 'MISS'
      },
      {
        id: 'W2_LOOP_BREAK_FTS5',
        name: '3x failing test loop + PostToolUse offload (DET-04)',
        detector: breakerTrip.verdict?.detectorId || 'DET-04',
        ftsOffloaded,
        perPostRawTokens: postRawTokens,
        perPostAfterTokens: postOutTokens,
        breakerTrippedOnAttempt4: breakerTrip.verdict?.triggered === true,
        breakerDecision: breakerTrip.verdict?.decision || 'none',
        savedTokens: w2SavedTokens,
        coldUsdSaved: usdFromTokens(w2SavedTokens, coldPer1M),
        cachedAmortizedUsdSaved: usdFromTokens(w2SavedTokens, inputPer1M * CACHE_DISCOUNT_MULTIPLIER),
        outcome:
          ftsOffloaded && breakerTrip.verdict?.triggered
            ? `PASS (offloaded ${postRawTokens}->${postOutTokens} tok; broke retry #4)`
            : 'PARTIAL'
      },
      {
        id: 'W3_TURN0_AUDIT',
        name: 'Turn-0 bloated CLAUDE.md + eager .mcp.json audit',
        detector: 'BO-CFG/BO-MCP',
        lintCount: Array.isArray(w3Audit?.lints) ? w3Audit.lints.length : 0,
        savedTokens: w3SavedTokens,
        coldUsdSaved: usdFromTokens(w3SavedTokens, coldPer1M),
        cachedAmortizedUsdSaved: usdFromTokens(w3SavedTokens, inputPer1M * CACHE_DISCOUNT_MULTIPLIER),
        weeklyEstUsd: Number(w3Audit?.summary?.estimatedWeeklySavingsUsd || 0),
        outcome: w3SavedTokens > 0 ? `PASS (${w3Audit.lints.length} lints found)` : 'MISS'
      },
      {
        id: 'W4_RING0_BLOCKS',
        name: 'Ring-0 .env secret & rm -Recurse -Force blocks (DET-01/02)',
        detector: 'DET-01/DET-02',
        blocksEnforced: blocks.filter(
          (b) => b.exitCode === 2 || b.decision === 'deny'
        ).length,
        totalCases: blocks.length,
        blocks,
        savedTokens: 0,
        coldUsdSaved: 0,
        cachedAmortizedUsdSaved: 0,
        outcome:
          envBlock.exitCode === 2 && forcePushBlock.exitCode === 2 && agParsed.decision === 'deny'
            ? 'PASS (3/3 hard blocks)'
            : 'FAIL'
      }
    ];

    const totalSavedTokens = workloads.reduce((acc, w) => acc + w.savedTokens, 0);
    return {
      modelReference: rateCard.modelId,
      inputPer1M,
      cacheDiscountMultiplier: CACHE_DISCOUNT_MULTIPLIER,
      workloads,
      totals: {
        savedTokens: totalSavedTokens,
        coldUsdSaved: Number(workloads.reduce((acc, w) => acc + w.coldUsdSaved, 0).toFixed(4)),
        cachedAmortizedUsdSaved: Number(
          workloads.reduce((acc, w) => acc + w.cachedAmortizedUsdSaved, 0).toFixed(4)
        )
      }
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export function formatSavingsReport(res) {
  const lines = [
    `Burnoff Reproducible Savings Benchmark (ref rate: ${res.modelReference} @ $${res.inputPer1M}/1M uncached, ${res.cacheDiscountMultiplier}x cache-read weight)`,
    '',
    '| Workload | Tokens Saved | Uncached USD | 0.27x Cache USD | Outcome |',
    '| :--- | ---: | ---: | ---: | :--- |'
  ];
  for (const w of res.workloads) {
    lines.push(
      `| ${w.name} | ${w.savedTokens.toLocaleString('en-US')} | $${w.coldUsdSaved.toFixed(4)} | $${w.cachedAmortizedUsdSaved.toFixed(4)} | ${w.outcome} |`
    );
  }
  lines.push(
    `| **Total (single session pass)** | **${res.totals.savedTokens.toLocaleString('en-US')}** | **$${res.totals.coldUsdSaved.toFixed(4)}** | **$${res.totals.cachedAmortizedUsdSaved.toFixed(4)}** | **4/4 deterministic** |`
  );
  return lines.join('\n');
}

if (isCliEntrypoint(import.meta.url)) {
  const asJson = process.argv.includes('--json');
  const result = await runSavingsBenchmarks();
  if (asJson) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    process.stdout.write(formatSavingsReport(result) + '\n');
  }
}
