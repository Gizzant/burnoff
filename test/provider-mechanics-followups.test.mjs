import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveModelRateCard } from '../src/config/pricing.mjs';
import { attributeUncachedTokens, UNEXPLAINED_RESET_LIKELY_CAUSES } from '../src/config/uncached-attribution.mjs';
import { parseClaudeCodeJsonl } from '../src/storage/jsonl-parser.mjs';
import { auditClaudeSessions, formatAuditReport } from '../src/cli/audit.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { evaluatePrefixIntegrity } from '../src/guards/prefix-guard.mjs';
import { runUserPromptSubmitHook } from '../src/guards/prompt-guard.mjs';
import { auditVolatilePromptPrefix } from '../src/cli/startup-audit.mjs';
import { resolveEffortLevel, effortChangePreservesCache } from '../src/config/effort.mjs';

const DOC_URL = 'https://platform.claude.com/docs/en/build-with-claude/prompt-caching';

function makeTmpDir(prefix = 'burnoff-pm-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildSanitizedTranscript({
  model = 'claude-sonnet-4-6',
  turn1ContentBlocks = [{ type: 'text', text: 'Initial context established.' }],
  interleavedSteps = [],
  rebuildInputTokens = 28_000
} = {}) {
  const lines = [];
  let seq = 0;
  let parentUuid = null;
  const push = (obj) => {
    const uuid = `uuid-${++seq}`;
    const entry = {
      parentUuid,
      isSidechain: false,
      uuid,
      ...obj
    };
    parentUuid = uuid;
    lines.push(JSON.stringify(entry));
    return uuid;
  };

  // Initial user turn
  push({
    type: 'user',
    timestamp: '2026-11-28T10:00:00.000Z',
    message: { role: 'user', content: 'Analyze the workspace and run checks.' }
  });

  // Main-thread API call 1 (write each content block as a separate JSONL chunk sharing message.id, like Claude Code)
  const msg1Id = 'msg_01SanitizedCall00001';
  for (let i = 0; i < turn1ContentBlocks.length; i += 1) {
    push({
      type: 'assistant',
      timestamp: '2026-11-28T10:00:05.000Z',
      message: {
        model,
        id: msg1Id,
        type: 'message',
        role: 'assistant',
        content: [turn1ContentBlocks[i]],
        usage: {
          input_tokens: 2,
          cache_creation_input_tokens: 19_668,
          cache_read_input_tokens: 0,
          output_tokens: 120
        }
      }
    });
  }

  // Interleaved messages/blocks before call 2
  for (const step of interleavedSteps) {
    push(step);
  }

  // Main-thread API call 2 (cold rebuild after <5m idle)
  push({
    type: 'assistant',
    timestamp: '2026-11-28T10:00:25.000Z',
    message: {
      model,
      id: 'msg_01SanitizedCall00002',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'Completed post-turn evaluation.' }],
      usage: {
        input_tokens: rebuildInputTokens,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 90
      }
    }
  });

  return lines.join('\n') + '\n';
}

test('Item 1: table-driven Claude minCacheableTokens and catalog/rate-card resolution', () => {
  const expected = [
    // 512
    ['claude-fable-5-2', 512],
    ['claude-mythos-5-2', 512],
    ['claude-fable-5-1', 512],
    ['claude-mythos-5-1', 512],
    ['claude-opus-5-5', 512],
    ['claude-opus-5', 512],
    ['claude-sonnet-5-5', 512],
    ['claude-fable-5', 512],
    ['claude-mythos-5', 512],
    ['claude-haiku-5-5', 512],
    // 1024
    ['claude-opus-4-8', 1024],
    ['claude-sonnet-5', 1024],
    ['claude-sonnet-4-6', 1024],
    ['claude-sonnet-4-5', 1024],
    ['claude-opus-4-1', 1024],
    ['claude-opus-4-0', 1024],
    ['claude-sonnet-4-0', 1024],
    // 2048
    ['claude-opus-4-7', 2048],
    ['Mythos Preview', 2048],
    // 4096
    ['claude-opus-4-6', 4096],
    ['claude-opus-4-5', 4096],
    ['claude-haiku-4-5', 4096]
  ];

  for (const [model, minTokens] of expected) {
    const card = resolveModelRateCard({ model });
    assert.equal(card.minCacheableTokens, minTokens, `${model} expected minCacheableTokens=${minTokens}`);
    assert.equal(card.minCacheableSourceUrl, DOC_URL, `${model} sourceUrl`);
    assert.equal(card.minCacheableCheckedOn, '2026-11-28', `${model} checkedOn`);
  }

  // Unmapped fallback stays 4096
  assert.equal(resolveModelRateCard({ model: 'unknown-vendor-model-x' }).minCacheableTokens, 4096);
});

test('Item 1: 2,000-token prompt is sub-threshold on claude-opus-4-6 and cacheable on claude-fable-5-1', () => {
  const t0 = 1_760_000_000;
  const opus46 = attributeUncachedTokens([
    { conv: 'm1', idx: 0, model: 'claude-opus-4-6', freshInputTokens: 2000, cacheReadTokens: 0, start: t0 },
    { conv: 'm1', idx: 1, model: 'claude-opus-4-6', freshInputTokens: 2050, cacheReadTokens: 0, start: t0 + 20 },
    { conv: 'm1', idx: 2, model: 'claude-opus-4-6', freshInputTokens: 2100, cacheReadTokens: 0, start: t0 + 40 }
  ]);
  assert.equal(opus46.reconciliationDeltaTokens, 0);
  assert.equal(opus46.buckets.cold_start.calls, 3);
  assert.equal(opus46.buckets.unexplained_prefix_reset.calls, 0);
  assert.equal(opus46.subThresholdSummary.calls, 3);

  const fable51 = attributeUncachedTokens([
    { conv: 'm2', idx: 0, model: 'claude-fable-5-1', freshInputTokens: 2000, cacheReadTokens: 0, start: t0 },
    { conv: 'm2', idx: 1, model: 'claude-fable-5-1', freshInputTokens: 2050, cacheReadTokens: 0, start: t0 + 20 },
    { conv: 'm2', idx: 2, model: 'claude-fable-5-1', freshInputTokens: 2100, cacheReadTokens: 0, start: t0 + 40 }
  ]);
  assert.equal(fable51.reconciliationDeltaTokens, 0);
  assert.equal(fable51.buckets.cold_start.calls, 1);
  assert.equal(fable51.buckets.unexplained_prefix_reset.calls, 2);
  assert.equal(fable51.subThresholdSummary.calls, 0);
});

test('Item 2: likely_lookback_miss counts message.id-deduped positions, collapses runs, and keeps actionable basis', () => {
  assert.ok(UNEXPLAINED_RESET_LIKELY_CAUSES.some((c) => c.includes('likely_lookback_miss')));

  // (a) 25 appended positions (12 alternating text+tool_use chunks in call 1 + 1 tool_result + 12 user text blocks = 25)
  const alternatingCall1Blocks = [];
  for (let i = 0; i < 6; i += 1) {
    alternatingCall1Blocks.push({ type: 'text', text: `Thought step ${i}` });
    alternatingCall1Blocks.push({
      type: 'tool_use',
      id: `toolu_01A${i}`,
      name: 'Read',
      input: { file_path: `f${i}.js` }
    });
  }
  const interleaved25 = [
    {
      type: 'user',
      timestamp: '2026-11-28T10:00:10.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_01A5', content: 'ok' },
          ...Array.from({ length: 12 }, (_, idx) => ({ type: 'text', text: `note ${idx}` }))
        ]
      }
    }
  ];
  const parsedA = parseClaudeCodeJsonl(
    buildSanitizedTranscript({
      model: 'claude-sonnet-4-6',
      turn1ContentBlocks: alternatingCall1Blocks,
      interleavedSteps: interleaved25
    })
  );
  const usageCallsA = parsedA.steps.filter((s) => s.totalPromptTokens > 0);
  assert.equal(usageCallsA.length, 2);
  assert.equal(usageCallsA[0].appendedPositionsSincePrevCall, 0);
  assert.equal(usageCallsA[1].appendedPositionsSincePrevCall, 25);

  const attrA = attributeUncachedTokens(
    usageCallsA.map((s) => ({
      conv: 'lookback-a',
      idx: s.stepIndex,
      model: s.model,
      freshInputTokens: s.freshInputTokens,
      cacheCreationTokens: s.cacheCreationTokens,
      cacheReadTokens: s.cacheReadTokens,
      createdAt: s.createdAt,
      appendedPositionsSincePrevCall: s.appendedPositionsSincePrevCall
    }))
  );
  assert.equal(attrA.reconciliationDeltaTokens, 0);
  assert.equal(attrA.buckets.unexplained_prefix_reset.calls, 1);
  assert.equal(attrA.buckets.unexplained_prefix_reset.subBuckets.likely_lookback_miss.calls, 1);
  assert.equal(attrA.buckets.unexplained_prefix_reset.subBuckets.likely_lookback_miss.attributionStatus, 'heuristic');
  assert.equal(attrA.buckets.unexplained_prefix_reset.subBuckets.actionable_prefix_reset.calls, 0);
  assert.equal(attrA.buckets.unexplained_prefix_reset.examples[0].classification, 'likely_lookback_miss');
  assert.equal(attrA.buckets.unexplained_prefix_reset.examples[0].attributionStatus, 'heuristic');
  assert.ok(attrA.buckets.unexplained_prefix_reset.examples[0].advice.includes('20-block lookback'));
  // Remains inside actionable waste basis
  assert.equal(attrA.wasteSummary.actionableWasteTokens, attrA.buckets.unexplained_prefix_reset.tokens);

  const reportA = formatAuditReport({
    totals: {
      sessions: 1,
      turns: 2,
      totalTokens: 50_000,
      cacheHitPct: 0,
      estimatedCostUsd: 0.2,
      cliffTurns: 0,
      rewindBranches: 0
    },
    uncachedAttribution: attrA,
    ledger: { avoidedWriteUSD: 0, avoidedWriteTokens: 0 },
    sessions: []
  });
  assert.ok(reportA.includes('likely_lookback_miss'));

  // (b) 8 positions stays actionable_prefix_reset
  const attrB = attributeUncachedTokens([
    {
      conv: 'lookback-b',
      idx: 0,
      model: 'claude-sonnet-4-6',
      freshInputTokens: 20_000,
      cacheReadTokens: 0,
      createdAt: '2026-11-28T10:00:00Z'
    },
    {
      conv: 'lookback-b',
      idx: 1,
      model: 'claude-sonnet-4-6',
      freshInputTokens: 25_000,
      cacheReadTokens: 0,
      createdAt: '2026-11-28T10:00:20Z',
      appendedPositionsSincePrevCall: 8
    }
  ]);
  assert.equal(attrB.reconciliationDeltaTokens, 0);
  assert.equal(attrB.buckets.unexplained_prefix_reset.subBuckets.actionable_prefix_reset.calls, 1);
  assert.equal(attrB.buckets.unexplained_prefix_reset.subBuckets.likely_lookback_miss.calls, 0);

  // (c) 25 consecutive tool_result blocks collapse to 1 position -> not relabelled
  const parsedC = parseClaudeCodeJsonl(
    buildSanitizedTranscript({
      model: 'claude-sonnet-4-6',
      turn1ContentBlocks: [
        { type: 'text', text: 'Calling tools.' },
        { type: 'tool_use', id: 'toolu_01C1', name: 'Read', input: { file_path: 'a.js' } }
      ],
      interleavedSteps: [
        {
          type: 'user',
          timestamp: '2026-11-28T10:00:10.000Z',
          message: {
            role: 'user',
            content: Array.from({ length: 25 }, (_, i) => ({
              type: 'tool_result',
              tool_use_id: `toolu_01C${i}`,
              content: `res ${i}`
            }))
          }
        }
      ]
    })
  );
  const usageCallsC = parsedC.steps.filter((s) => s.totalPromptTokens > 0);
  assert.equal(usageCallsC[1].appendedPositionsSincePrevCall, 3); // text (1) + tool_use (1) + 25x tool_result run (1)
  const attrC = attributeUncachedTokens(
    usageCallsC.map((s) => ({
      conv: 'lookback-c',
      idx: s.stepIndex,
      model: s.model,
      freshInputTokens: s.freshInputTokens,
      cacheCreationTokens: s.cacheCreationTokens,
      cacheReadTokens: s.cacheReadTokens,
      createdAt: s.createdAt,
      appendedPositionsSincePrevCall: s.appendedPositionsSincePrevCall
    }))
  );
  assert.equal(attrC.reconciliationDeltaTokens, 0);
  assert.equal(attrC.buckets.unexplained_prefix_reset.subBuckets.actionable_prefix_reset.calls, 1);
  assert.equal(attrC.buckets.unexplained_prefix_reset.subBuckets.likely_lookback_miss.calls, 0);

  // (d) Gemini call with 25 positions -> not relabelled
  const attrD = attributeUncachedTokens([
    {
      conv: 'lookback-d',
      idx: 0,
      model: 'gemini-3.1-pro',
      freshInputTokens: 20_000,
      cacheReadTokens: 0,
      createdAt: '2026-11-28T10:00:00Z'
    },
    {
      conv: 'lookback-d',
      idx: 1,
      model: 'gemini-3.1-pro',
      freshInputTokens: 25_000,
      cacheReadTokens: 0,
      createdAt: '2026-11-28T10:00:20Z',
      appendedPositionsSincePrevCall: 25
    }
  ]);
  assert.equal(attrD.reconciliationDeltaTokens, 0);
  assert.equal(attrD.buckets.unexplained_prefix_reset.subBuckets.actionable_prefix_reset.calls, 1);
  assert.equal(attrD.buckets.unexplained_prefix_reset.subBuckets.likely_lookback_miss.calls, 0);
});

test('Item 3: mid-session subagent definition edits, SessionStart writes, and CLAUDE.md wording', () => {
  const dir = makeTmpDir('burnoff-agent-edit-');
  try {
    const agentFile = path.join(dir, '.claude', 'agents', 'reviewer.md');
    const docsAgentFile = path.join(dir, 'docs', 'agents', 'notes.md');
    const claudeMd = path.join(dir, 'CLAUDE.md');
    fs.mkdirSync(path.dirname(agentFile), { recursive: true });
    fs.mkdirSync(path.dirname(docsAgentFile), { recursive: true });
    fs.writeFileSync(agentFile, '# Reviewer\nCheck code.\n');
    fs.writeFileSync(docsAgentFile, '# Notes\n');
    fs.writeFileSync(claudeMd, '# Rules\n');

    // Turn 1 edit to .claude/agents/reviewer.md -> no SUBAGENT_DEFINITION_EDIT advisory
    runUserPromptSubmitHook(
      { session_id: 's-agent', cwd: dir, model: 'claude-sonnet-4-6', prompt: 'turn 1' },
      { cwd: dir, homeDir: dir, persistState: true }
    );
    const turn1Res = runPreToolUseHook(
      {
        session_id: 's-agent',
        cwd: dir,
        model: 'claude-sonnet-4-6',
        tool_name: 'Edit',
        tool_input: { file_path: agentFile, old_string: 'Check code.', new_string: 'Check code carefully.' }
      },
      { cwd: dir, homeDir: dir, persistState: true }
    );
    assert.equal(turn1Res.verdict?.decision, 'allow');
    assert.equal(JSON.stringify(turn1Res.verdict).includes('SUBAGENT_DEFINITION_EDIT'), false);

    // Advance to turn 3 -> SUBAGENT_DEFINITION_EDIT advisory fires
    runUserPromptSubmitHook(
      { session_id: 's-agent', cwd: dir, model: 'claude-sonnet-4-6', prompt: 'turn 2' },
      { cwd: dir, homeDir: dir, persistState: true }
    );
    runUserPromptSubmitHook(
      { session_id: 's-agent', cwd: dir, model: 'claude-sonnet-4-6', prompt: 'turn 3' },
      { cwd: dir, homeDir: dir, persistState: true }
    );
    const turn3Res = runPreToolUseHook(
      {
        session_id: 's-agent',
        cwd: dir,
        model: 'claude-sonnet-4-6',
        tool_name: 'Edit',
        tool_input: { file_path: agentFile, old_string: 'Check code carefully.', new_string: 'Check code strictly.' }
      },
      { cwd: dir, homeDir: dir, persistState: true }
    );
    assert.equal(turn3Res.verdict?.decision, 'allow');
    assert.equal(turn3Res.verdict?.detectorId, 'BO-MOD-02');
    assert.equal(turn3Res.verdict?.subType, 'SUBAGENT_DEFINITION_EDIT');
    assert.ok(String(turn3Res.verdict?.reason || '').includes('Editing agent reviewer mid-session'));

    // Edit to docs/agents/notes.md on turn 3 -> no SUBAGENT_DEFINITION_EDIT advisory
    const docsRes = runPreToolUseHook(
      {
        session_id: 's-agent',
        cwd: dir,
        model: 'claude-sonnet-4-6',
        tool_name: 'Edit',
        tool_input: { file_path: docsAgentFile, old_string: '# Notes', new_string: '# Notes v2' }
      },
      { cwd: dir, homeDir: dir, persistState: true }
    );
    assert.equal(JSON.stringify(docsRes.verdict).includes('SUBAGENT_DEFINITION_EDIT'), false);

    // CLAUDE.md advisory no longer contains "rebuilding"
    const claudeMdRes = runPreToolUseHook(
      {
        session_id: 's-agent',
        cwd: dir,
        model: 'claude-sonnet-4-6',
        tool_name: 'Edit',
        tool_input: { file_path: claudeMd, old_string: '# Rules', new_string: '# Rules v2' }
      },
      { cwd: dir, homeDir: dir, persistState: true }
    );
    assert.equal(/rebuilding/i.test(JSON.stringify(claudeMdRes.verdict)), false);
    assert.ok(/takes effect after \/clear, \/compact, or restart/i.test(JSON.stringify(claudeMdRes.verdict)));

    // SessionStart hook writing into .claude/agents/ -> BO-CFG-11 lint
    const audit = auditVolatilePromptPrefix({
      settingsLayers: [
        {
          label: '.claude/settings.json',
          doc: {
            parsed: {
              hooks: {
                SessionStart: [{ hooks: [{ type: 'command', command: 'echo x > .claude/agents/a.md' }] }]
              }
            }
          }
        }
      ]
    });
    assert.equal(audit.status, 'warn');
    assert.equal(audit.lints.length, 1);
    assert.equal(audit.lints[0].ruleId, 'BO-CFG-11');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Item 4: model-aware effort guidance and effort payload normalization', () => {
  // Effort resolution parity: { level: 'max' }, 'max', and absent -> $CLAUDE_EFFORT='max'
  assert.equal(resolveEffortLevel({ effort: { level: 'max' } }, { env: {} }), 'max');
  assert.equal(resolveEffortLevel({ effort: 'max' }, { env: {} }), 'max');
  assert.equal(resolveEffortLevel({}, { env: { CLAUDE_EFFORT: 'max' } }), 'max');

  // Cache-safe matrix
  assert.equal(effortChangePreservesCache({ model: 'claude-opus-5-5', env: {} }), true);
  assert.equal(effortChangePreservesCache({ model: 'claude-opus-4-6', env: {} }), false);
  assert.equal(
    effortChangePreservesCache({ model: 'claude-opus-5-5', env: { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1' } }),
    false
  );
  assert.equal(effortChangePreservesCache({ model: 'claude-opus-5-5', env: { CLAUDE_CODE_USE_BEDROCK: '1' } }), false);
  assert.equal(effortChangePreservesCache({ model: 'claude-opus-5-5', env: { CLAUDE_CODE_USE_VERTEX: '1' } }), false);

  const dir = makeTmpDir('burnoff-effort-verify-');
  try {
    const runThreeTrivial = (session, model, env = {}) => {
      let last = null;
      for (let i = 1; i <= 3; i += 1) {
        const f = path.join(dir, `${session}-${i}.ts`);
        fs.writeFileSync(f, `export const x${i} = 1;\n`);
        last = runPreToolUseHook(
          {
            session_id: session,
            cwd: dir,
            model,
            effort: { level: 'max' },
            tool_name: 'Edit',
            tool_input: { file_path: f, old_string: `x${i} = 1`, new_string: `x${i} = 2` }
          },
          { cwd: dir, homeDir: dir, env }
        );
      }
      return String(last?.verdict?.reason || '');
    };

    const opus55Reason = runThreeTrivial('e-55', 'claude-opus-5-5', {});
    assert.ok(opus55Reason.includes('/effort low'), opus55Reason);

    const opus46Reason = runThreeTrivial('e-46', 'claude-opus-4-6', {});
    assert.ok(opus46Reason.includes('invalidates the prompt cache'), opus46Reason);
    assert.ok(opus46Reason.includes('lower effort at your next fresh session'), opus46Reason);

    const opus55NoBetaReason = runThreeTrivial('e-55-nb', 'claude-opus-5-5', {
      CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1'
    });
    assert.ok(opus55NoBetaReason.includes('invalidates the prompt cache'), opus55NoBetaReason);
    assert.equal(opus55NoBetaReason.includes('/effort low'), false, opus55NoBetaReason);

    // BO-THK-01 check for CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1
    const thkNoBeta = runUserPromptSubmitHook(
      {
        session_id: 'e-thk-nb',
        cwd: dir,
        model: 'claude-opus-5-5',
        prompt: 'check',
        usage: { cache_read_input_tokens: 50_000, input_tokens: 1_000, output_tokens: 500, thinking_tokens: 4_800 }
      },
      {
        cwd: dir,
        homeDir: dir,
        persistState: true,
        nowMs: 6_000_000,
        env: { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1' }
      }
    );
    assert.ok((thkNoBeta.stdout || '').includes('Do NOT toggle reasoning effort mid-session'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Thinking token estimation: reported output_tokens_details, omitted-summary upper bound, and BO-THK-01 labeling', () => {
  // (a) Real sanitized Claude Code claude-opus-5-5 shape: explicit output_tokens_details.thinking_tokens + empty thinking block
  const reportedJsonl = [
    JSON.stringify({
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      timestamp: '2026-11-28T11:00:00.000Z',
      message: { role: 'user', content: 'Inspect pricing config.' }
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-11-28T11:00:04.000Z',
      message: {
        model: 'claude-opus-5-5',
        id: 'msg_01ReportedReal001',
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '', signature: 'sig_abc123' },
          { type: 'text', text: 'Done.' }
        ],
        usage: {
          input_tokens: 2,
          cache_creation_input_tokens: 570,
          cache_read_input_tokens: 27_992,
          output_tokens: 296,
          output_tokens_details: { thinking_tokens: 50 }
        }
      }
    })
  ].join('\n');
  const parsedReported = parseClaudeCodeJsonl(reportedJsonl);
  assert.equal(parsedReported.steps.length, 2);
  assert.equal(parsedReported.steps[0].thinkingTokens, 0);
  assert.equal(parsedReported.steps[1].thinkingTokens, 50);
  assert.equal(parsedReported.steps[1].thinkingTokensEstimated, false);
  assert.equal(parsedReported.steps[1].thinkingTokensSource, 'reported');

  // (b) Omitted thinking summary + tool_use block, NO output_tokens_details
  const toolInputObj = { file_path: 'src/config/pricing.mjs', offset: 1, limit: 50 };
  const toolName = 'Read';
  const expectedVisibleChars = toolName.length + JSON.stringify(toolInputObj).length;
  const expectedUpperBound = 4500 - Math.ceil(expectedVisibleChars / 4);
  const omittedJsonl = [
    JSON.stringify({
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      timestamp: '2026-11-28T11:01:00.000Z',
      message: { role: 'user', content: 'Read pricing.mjs.' }
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-11-28T11:01:05.000Z',
      message: {
        model: 'claude-opus-4-6',
        id: 'msg_01OmittedSummary001',
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '', signature: 'sig_xyz999' },
          { type: 'tool_use', id: 'toolu_01', name: toolName, input: toolInputObj }
        ],
        usage: {
          input_tokens: 4,
          cache_creation_input_tokens: 1_200,
          cache_read_input_tokens: 28_000,
          output_tokens: 4500
        }
      }
    })
  ].join('\n');
  const parsedOmitted = parseClaudeCodeJsonl(omittedJsonl);
  assert.equal(parsedOmitted.steps.length, 2);
  assert.equal(parsedOmitted.steps[1].thinkingTokens, expectedUpperBound);
  assert.equal(parsedOmitted.steps[1].thinkingTokensEstimated, true);
  assert.equal(parsedOmitted.steps[1].thinkingTokensSource, 'output_minus_visible_upper_bound');

  const guardEval = evaluatePrefixIntegrity({
    event: {
      model: 'claude-opus-4-6',
      usage: {
        input_tokens: 4,
        cache_creation_input_tokens: 1_200,
        cache_read_input_tokens: 28_000,
        output_tokens: 4500,
        thinkingTokens: parsedOmitted.steps[1].thinkingTokens,
        thinkingTokensEstimated: parsedOmitted.steps[1].thinkingTokensEstimated
      }
    }
  });
  const thkFinding = guardEval.findings.find((f) => f.detectorId === 'BO-THK-01');
  assert.ok(thkFinding, 'BO-THK-01 should fire using the upper-bound estimate');
  assert.match(thkFinding.reason, /est\. thinking tokens/);
  assert.match(thkFinding.reason, /upper bound/);

  // (c) Summarized thinking block: short summary must NOT produce 4 tokens
  const summarizedJsonl = [
    JSON.stringify({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: null,
      timestamp: '2026-11-28T11:02:00.000Z',
      message: {
        model: 'claude-opus-5-5',
        id: 'msg_01Summary001',
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'short summary', signature: 'sig_sum' },
          { type: 'text', text: 'Done.' }
        ],
        usage: {
          input_tokens: 100,
          output_tokens: 5000
        }
      }
    })
  ].join('\n');
  const parsedSummarized = parseClaudeCodeJsonl(summarizedJsonl);
  assert.equal(parsedSummarized.steps[0].thinkingTokens, 4998);
  assert.equal(parsedSummarized.steps[0].thinkingTokensEstimated, true);
  assert.equal(parsedSummarized.steps[0].thinkingTokensSource, 'output_minus_visible_upper_bound');

  // (d) Non-thinking assistant turn: stays 0 and not estimated
  const plainJsonl = [
    JSON.stringify({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: null,
      timestamp: '2026-11-28T11:03:00.000Z',
      message: {
        model: 'claude-sonnet-4-6',
        id: 'msg_01Plain001',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'Plain response.' }],
        usage: { input_tokens: 100, output_tokens: 500 }
      }
    })
  ].join('\n');
  const parsedPlain = parseClaudeCodeJsonl(plainJsonl);
  assert.equal(parsedPlain.steps[0].thinkingTokens, 0);
  assert.equal(parsedPlain.steps[0].thinkingTokensEstimated, false);
  assert.equal(parsedPlain.steps[0].thinkingTokensSource, 'none');

  // (e) Audit report formatting labels estimated thinking tokens and keeps reconciliation at 0
  const tmpDir = makeTmpDir('burnoff-thk-audit-');
  try {
    const sessPath = path.join(tmpDir, 'omitted.jsonl');
    fs.writeFileSync(sessPath, `${omittedJsonl}\n`, 'utf8');
    const report = auditClaudeSessions({ sessionPath: sessPath, homeDir: tmpDir });
    assert.equal(report.totals.thinkingTokens, expectedUpperBound);
    assert.equal(report.totals.thinkingTokensEstimated, true);
    assert.equal(report.uncachedAttribution.reconciliationDeltaTokens, 0);
    const formatted = formatAuditReport(report);
    assert.match(formatted, /\(est\. upper bound;/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
