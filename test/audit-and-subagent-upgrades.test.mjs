import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyAntigravityCheckpoint, parseAntigravityTranscript } from '../src/storage/antigravity-parser.mjs';
import { mergeAntigravitySessionSources } from '../src/storage/telemetry-metrics.mjs';
import { auditClaudeSessions, detectSerialReadTriangles, formatAuditReport } from '../src/cli/audit.mjs';
import { runAntigravityStartupAudit } from '../src/cli/startup-audit.mjs';
import { scanAntigravityCustomAgentSpecs } from '../src/cli/startup-audit/telemetry-scan.mjs';
import { evaluateSubagentModelInheritance, writeBreakerStateSnapshot } from '../src/guards/loop-breaker.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';

test('Item 5: classifyAntigravityCheckpoint distinguishes compaction, browser, and other checkpoints', () => {
  assert.equal(
    classifyAntigravityCheckpoint({
      type: 'CHECKPOINT',
      content: '# Resuming from a compaction\n\nSummary of work so far.'
    }),
    'compaction'
  );
  assert.equal(
    classifyAntigravityCheckpoint({
      type: 'CHECKPOINT',
      content: 'Session snapshot\nThis compaction summary captures recent decisions.'
    }),
    'compaction'
  );
  assert.equal(
    classifyAntigravityCheckpoint({
      type: 'CHECKPOINT',
      content: '# Browser Session Checkpoint\n\nNavigated to example.com'
    }),
    'browser'
  );
  assert.equal(
    classifyAntigravityCheckpoint({
      type: 'CHECKPOINT',
      content: 'General status note'
    }),
    'other'
  );
});

test('Item 5: parseAntigravityTranscript counts only compaction checkpoints and excludes browser checkpoints', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-item5-ag-'));
  try {
    const convDir = path.join(tmpDir, 'conv-compaction', '.system_generated', 'logs');
    fs.mkdirSync(convDir, { recursive: true });
    const browserTranscript = path.join(convDir, 'transcript.jsonl');

    const rows = [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Browse site</USER_REQUEST>' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon',
        input_tokens: 4000,
        cache_read_tokens: 80000,
        output_tokens: 200
      },
      { step_index: 2, type: 'CHECKPOINT', content: '# Browser Session Checkpoint\nStep 1' },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon',
        input_tokens: 2000,
        cache_read_tokens: 84000,
        output_tokens: 150
      },
      { step_index: 4, type: 'CHECKPOINT', content: '# Browser Session Checkpoint\nStep 2' },
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon',
        input_tokens: 2000,
        cache_read_tokens: 86000,
        output_tokens: 150
      },
      { step_index: 6, type: 'CHECKPOINT', content: '# Browser Session Checkpoint\nStep 3' },
      {
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon',
        input_tokens: 2000,
        cache_read_tokens: 88000,
        output_tokens: 150
      }
    ];
    fs.writeFileSync(browserTranscript, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const parsed = parseAntigravityTranscript(browserTranscript);
    assert.equal(parsed.compactionCheckpoints, 0);
    assert.equal(parsed.browserCheckpoints, 3);
    assert.equal(
      parsed.steps.every((s) => s.hadCompactionBefore === false),
      true
    );

    const browserAudit = auditClaudeSessions({ sessionPath: browserTranscript });
    assert.equal(browserAudit.sessions[0].compactionCycles, 0);
    assert.equal(browserAudit.sessions[0].peakPromptTokens, 90000);
    assert.equal(browserAudit.compactionAudit.flaggedSessions.length, 0);
    const formattedOk = formatAuditReport(browserAudit);
    assert.doesNotMatch(formattedOk, /BO-CMP-02/);
    assert.match(formattedOk, /Context Peak\s*:\s*90\.0k max prompt \| 0 compaction cycle\(s\)/);

    const compactTranscript = path.join(convDir, 'compact.jsonl');
    const compactRows = [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Long session</USER_REQUEST>' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon',
        input_tokens: 5000,
        cache_read_tokens: 500000,
        output_tokens: 500
      },
      { step_index: 2, type: 'CHECKPOINT', content: '# Resuming from a compaction\nCycle 1' },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon',
        input_tokens: 3000,
        cache_read_tokens: 80000,
        output_tokens: 300
      },
      { step_index: 4, type: 'CHECKPOINT', content: '# Resuming from a compaction\nCycle 2' },
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon',
        input_tokens: 3000,
        cache_read_tokens: 90000,
        output_tokens: 300
      },
      { step_index: 6, type: 'CHECKPOINT', content: '# Resuming from a compaction\nCycle 3' },
      {
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon',
        input_tokens: 3000,
        cache_read_tokens: 85000,
        output_tokens: 300
      }
    ];
    fs.writeFileSync(compactTranscript, compactRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const compactAudit = auditClaudeSessions({ sessionPath: compactTranscript });
    assert.equal(compactAudit.sessions[0].compactionCycles, 3);
    assert.equal(compactAudit.sessions[0].compactionCyclesSource, 'explicit');
    assert.equal(compactAudit.sessions[0].peakPromptTokens, 505000);
    assert.equal(compactAudit.compactionAudit.flaggedSessions.length, 1);
    const formattedWarn = formatAuditReport(compactAudit);
    assert.match(
      formattedWarn,
      /Compaction Warn:\s*\[BO-CMP-02\] 1 session\(s\) hit >= 3 compaction cycles \(max 3 cycles, peak 505\.0k tok\)/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Item 5: mergeAntigravitySessionSources deduplicates SQLite stepType=23 and CHECKPOINT, and shrink heuristic works as fallback', () => {
  const merged = mergeAntigravitySessionSources({
    sessionId: 'conv-dedup',
    dbResult: {
      ok: true,
      trajectoryType: 'cascade',
      steps: [
        {
          idx: 1,
          stepType: 15,
          inputTokens: 4000,
          cacheReadTokens: 100000,
          outputTokens: 200,
          hadCompactionBefore: false
        },
        {
          idx: 3,
          stepType: 15,
          inputTokens: 3000,
          cacheReadTokens: 40000,
          outputTokens: 200,
          hadCompactionBefore: true
        }
      ]
    },
    transcriptParsed: {
      steps: [
        {
          stepIndex: 1,
          model: 'gemini-4-carbon',
          hadCompactionBefore: false,
          freshInputTokens: 4000,
          cacheReadTokens: 100000,
          outputTokens: 200,
          toolCalls: []
        },
        {
          stepIndex: 3,
          model: 'gemini-4-carbon',
          hadCompactionBefore: true,
          freshInputTokens: 3000,
          cacheReadTokens: 40000,
          outputTokens: 200,
          toolCalls: []
        }
      ]
    }
  });
  const markedSteps = merged.steps.filter((s) => s.hadCompactionBefore);
  assert.equal(markedSteps.length, 1);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-item5-shrink-'));
  try {
    const shrinkFile = path.join(tmpDir, 'shrink.jsonl');
    const shrinkRows = [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon',
        input_tokens: 5000,
        cache_read_tokens: 195000,
        output_tokens: 300
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon',
        input_tokens: 3000,
        cache_read_tokens: 47000,
        output_tokens: 300
      }
    ];
    fs.writeFileSync(shrinkFile, shrinkRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const audit = auditClaudeSessions({ sessionPath: shrinkFile });
    assert.equal(audit.sessions[0].compactionCycles, 1);
    assert.equal(audit.sessions[0].compactionCyclesSource, 'heuristic_shrink');
    assert.equal(audit.sessions[0].peakPromptTokens, 200000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Item 1: audit headlines Cache Re-Reads USD + share % and detects serial single-read O(N^2) triangles', () => {
  const agSerialSteps = Array.from({ length: 9 }, (_, idx) => ({
    stepIndex: idx + 1,
    model: 'gemini-4-carbon',
    freshInputTokens: 1000,
    cacheReadTokens: 60000 + idx * 1000,
    outputTokens: 100,
    totalPromptTokens: 61000 + idx * 1000,
    toolCalls: [{ name: idx % 2 === 0 ? 'read_file' : 'grep_search', args: {} }]
  }));
  const batchedSteps = Array.from({ length: 10 }, (_, idx) => ({
    stepIndex: idx + 1,
    model: 'gemini-4-carbon',
    freshInputTokens: 1000,
    cacheReadTokens: 80000,
    outputTokens: 100,
    totalPromptTokens: 81000,
    toolCalls: [
      { name: 'read_file', args: {} },
      { name: 'read_file', args: {} }
    ]
  }));
  const smallPrefixSteps = Array.from({ length: 10 }, (_, idx) => ({
    stepIndex: idx + 1,
    model: 'gemini-4-carbon',
    freshInputTokens: 1000,
    cacheReadTokens: 20000,
    outputTokens: 100,
    totalPromptTokens: 21000,
    toolCalls: [{ name: 'read_file', args: {} }]
  }));

  const tri = detectSerialReadTriangles([
    { sessionId: 'sess-serial-ag', sessionTitle: 'AG Serial', _steps: agSerialSteps },
    { sessionId: 'sess-batched', sessionTitle: 'Batched', _steps: batchedSteps },
    { sessionId: 'sess-small', sessionTitle: 'Small', _steps: smallPrefixSteps }
  ]);
  assert.equal(tri.totalStreaks, 1);
  assert.equal(tri.affectedSessions, 1);
  assert.equal(tri.maxStreak, 9);
  assert.equal(tri.findings[0].sessionId, 'sess-serial-ag');
  assert.deepEqual(tri.findings[0].tools, ['read_file', 'grep_search']);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-item1-'));
  try {
    // Claude session with interleaved USER_INPUT tool_results must NOT break the assistant streak
    const claudeFile = path.join(tmpDir, 'claude-serial.jsonl');
    const claudeLines = [];
    for (let i = 0; i < 8; i += 1) {
      claudeLines.push(
        JSON.stringify({
          type: 'assistant',
          timestamp: `2026-11-30T10:0${i}:00Z`,
          message: {
            model: 'claude-sonnet-5-5',
            usage: {
              input_tokens: 500,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 70000 + i * 2000,
              output_tokens: 120
            },
            content: [
              { type: 'tool_use', id: `tu_${i}`, name: i % 2 === 0 ? 'Read' : 'Grep', input: { file_path: 'src/a.js' } }
            ]
          }
        })
      );
      claudeLines.push(
        JSON.stringify({
          type: 'user',
          timestamp: `2026-11-30T10:0${i}:05Z`,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: `tu_${i}`, content: 'ok' }]
          }
        })
      );
    }
    fs.writeFileSync(claudeFile, claudeLines.join('\n') + '\n', 'utf8');

    const report = auditClaudeSessions({ sessionPath: claudeFile });
    assert.ok(report.totals.cacheReadCostUsd > 0);
    assert.ok(report.totals.cacheReadShareOfCostPct > 0);
    assert.equal(report.cacheReadSummary.worstSessions[0].sessionId, 'claude-serial');
    assert.equal(report.serialReadTriangles.totalStreaks, 1);
    assert.equal(report.serialReadTriangles.maxStreak, 8);

    const text = formatAuditReport(report);
    assert.match(text, /Cache Re-Reads\s*:\s*\$\d+\.\d{4} \(\d+(?:\.\d+)?% of est\. cost;/);
    assert.match(text, /worst: claude-seria/);
    assert.match(
      text,
      /Read Triangle\s*:\s*\[BO-READ-01\] 1 serial single-read streak\(s\) across 1 session\(s\) \(max 8 turns >= 50k prefix/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Item 4: Antigravity startup audit flags lookup subagents inheriting model (BO-CFG-24) and accepts flash/pro/flash_lite', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-item4-cfg-'));
  const tmpHome = path.join(tmpDir, 'home');
  const tmpCwd = path.join(tmpDir, 'repo');
  try {
    const projectAgentsDir = path.join(tmpCwd, '.agents', 'agents');
    fs.mkdirSync(projectAgentsDir, { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.gemini', 'config', 'agents'), { recursive: true });

    fs.writeFileSync(
      path.join(projectAgentsDir, 'code-search.md'),
      '---\nname: code-search\ndescription: Fast codebase lookup and grep worker\n---\nSearch files quickly.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(projectAgentsDir, 'log-scout.md'),
      '---\nname: log-scout\ndescription: Log triage scout\nmodel: inherit\n---\nRead logs.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(projectAgentsDir, 'fast-finder.md'),
      '---\nname: fast-finder\ndescription: Lookup agent with flash\nmodel: flash\n---\nFast.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(projectAgentsDir, 'lite-finder.md'),
      '---\nname: lite-finder\ndescription: Lookup agent with flash_lite\nmodel: flash_lite\n---\nLite.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(projectAgentsDir, 'code-reviewer.md'),
      '---\nname: code-reviewer\ndescription: Deep code reviewer and architect\n---\nReview PRs.\n',
      'utf8'
    );

    const specScan = scanAntigravityCustomAgentSpecs({ homeDir: tmpHome, cwd: tmpCwd });
    assert.equal(specScan.totalAgents, 5);
    assert.deepEqual(specScan.inheritModelCandidates.map((a) => a.name).sort(), ['code-search', 'log-scout']);

    const audit = runAntigravityStartupAudit({ homeDir: tmpHome, cwd: tmpCwd });
    const boCfg24 = audit.lints.find((l) => l.ruleId === 'BO-CFG-24');
    assert.ok(boCfg24, 'expected BO-CFG-24 lint');
    assert.equal(boCfg24.severity, 'warn');
    assert.match(boCfg24.message, /Subagent Model Inherit Overhead \(BO-CFG-24\):/);
    assert.match(boCfg24.message, /code-search/);
    assert.match(boCfg24.message, /log-scout/);
    assert.doesNotMatch(boCfg24.message, /fast-finder|lite-finder|code-reviewer/);
    assert.match(boCfg24.remediation, /"model: flash"/);
    assert.doesNotMatch(boCfg24.remediation, /flash_lite/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Item 4: runtime SUBAGENT_MODEL_INHERIT fires non-blocking advisory for high-tier parents via invoke_subagent', () => {
  const highCarbon = evaluateSubagentModelInheritance({
    toolName: 'Task',
    rawToolName: 'invoke_subagent',
    client: 'antigravity',
    parentModel: 'gemini-4-carbon',
    childModel: '',
    subagentRole: 'Codebase Researcher'
  });
  assert.equal(highCarbon.triggered, true);
  assert.equal(highCarbon.decision, 'allow');
  assert.equal(highCarbon.advisory, true);
  assert.equal(highCarbon.subType, 'SUBAGENT_MODEL_INHERIT');
  assert.match(highCarbon.reason, /Model: "flash"/);

  const highNeon = evaluateSubagentModelInheritance({
    toolName: 'Task',
    rawToolName: 'invoke_subagent',
    client: 'antigravity',
    parentModel: 'gemini-4-neon-high',
    childModel: 'inherit'
  });
  assert.equal(highNeon.triggered, true);

  const highOpus = evaluateSubagentModelInheritance({
    toolName: 'Task',
    client: 'claude-code',
    parentModel: 'claude-opus-5-5',
    childModel: ''
  });
  assert.equal(highOpus.triggered, true);
  assert.match(highOpus.reason, /model: "haiku"/);

  for (const childModel of ['flash', 'pro', 'flash_lite']) {
    const explicit = evaluateSubagentModelInheritance({
      toolName: 'Task',
      rawToolName: 'invoke_subagent',
      client: 'antigravity',
      parentModel: 'gemini-4-carbon',
      childModel
    });
    assert.equal(explicit.triggered, false, `expected childModel=${childModel} not to trigger`);
  }

  for (const parentModel of ['gemini-4-hydrogen', 'gemini-3.8-flash', 'claude-sonnet-5-5']) {
    const cheapParent = evaluateSubagentModelInheritance({
      toolName: 'Task',
      rawToolName: 'invoke_subagent',
      client: 'antigravity',
      parentModel,
      childModel: ''
    });
    assert.equal(cheapParent.triggered, false, `expected parentModel=${parentModel} not to trigger`);
  }

  // Verify end-to-end Antigravity PreToolUse hook falling back to priorSnap.lastModel when modelName is omitted
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-item4-hook-'));
  const tmpHome = path.join(tmpDir, 'home');
  const tmpCwd = path.join(tmpDir, 'repo');
  try {
    fs.mkdirSync(tmpHome, { recursive: true });
    fs.mkdirSync(tmpCwd, { recursive: true });
    const sessionId = 'ag-inherit-hook-test';
    writeBreakerStateSnapshot(
      sessionId,
      { lastModel: 'gemini-4-carbon', consecutiveFailures: 0 },
      { homeDir: tmpHome, cwd: tmpCwd, client: 'antigravity' }
    );

    const hookRes = runPreToolUseHook(
      {
        hookEventName: 'PreToolUse',
        conversationId: sessionId,
        cwd: tmpCwd,
        toolCall: {
          id: 'tc-sub-1',
          name: 'invoke_subagent',
          args: {
            TypeName: 'research',
            Role: 'Codebase Researcher',
            Prompt: 'Find all references to auditClaudeSessions'
          }
        }
      },
      { homeDir: tmpHome, cwd: tmpCwd, effectiveMode: 'auto', readOnly: true }
    );

    assert.equal(hookRes.exitCode, 0);
    const out = JSON.parse(hookRes.stdout);
    assert.equal(out.decision, 'allow');
    assert.match(String(out.reason || ''), /SUBAGENT MODEL INHERIT|Subagent Model Inherit/i);
    assert.match(String(out.reason || ''), /Model: "flash"/);

    // Explicit Model: "flash" suppresses the advisory
    const hookResFlash = runPreToolUseHook(
      {
        hookEventName: 'PreToolUse',
        conversationId: sessionId,
        cwd: tmpCwd,
        toolCall: {
          id: 'tc-sub-2',
          name: 'invoke_subagent',
          args: {
            TypeName: 'research',
            Role: 'Codebase Researcher',
            Model: 'flash',
            Prompt: 'Find all references to auditClaudeSessions'
          }
        }
      },
      { homeDir: tmpHome, cwd: tmpCwd, effectiveMode: 'auto', readOnly: true }
    );
    assert.equal(hookResFlash.exitCode, 0);
    const outFlash = JSON.parse(hookResFlash.stdout);
    assert.equal(outFlash.decision, 'allow');
    assert.doesNotMatch(String(outFlash.reason || ''), /Subagent Model Inherit/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
