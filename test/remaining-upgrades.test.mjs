import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAntigravityStartupAudit } from '../src/cli/startup-audit.mjs';
import { scanAntigravityTelemetrySummary } from '../src/cli/startup-audit/telemetry-scan.mjs';
import { formatAntigravityStartupAuditReport } from '../src/cli/startup-audit/formatter.mjs';
import { formatUsageProbeReport, parseAntigravityUsageOutput, probeAntigravityUsage } from '../src/cli/usage-probe.mjs';
import { runCli } from '../bin/burnoff.mjs';
import { readLatestTranscriptTailMeta } from '../src/guards/prefix-guard.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';

test('Item 2 & 3: BO-CFG-25 flags scripted/narrow agents without excludeDefaultComponents and BO-CFG-19 adapts to Antigravity version', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-rem-23-'));
  const home = path.join(tmpDir, 'home');
  const ws = path.join(tmpDir, 'ws');
  const agCli = `${'a'}gy`;
  try {
    const agentsDir = path.join(ws, '.agents', 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.mkdirSync(home, { recursive: true });

    fs.writeFileSync(
      path.join(ws, 'package.json'),
      JSON.stringify({
        name: 'ag-scripts',
        scripts: {
          triage: `${agCli} -p --agent triage-bot`
        }
      }),
      'utf8'
    );

    fs.writeFileSync(
      path.join(agentsDir, 'triage-bot.md'),
      '---\nname: triage-bot\ndescription: Headless triage worker\n---\nTriage issues.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(agentsDir, 'narrow-reader.md'),
      '---\nname: narrow-reader\ndescription: Code reviewer\ntools: [read_file, grep_search]\n---\nRead code.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(agentsDir, 'opted-out.md'),
      '---\nname: opted-out\ndescription: Minimal agent\ntools: [read_file]\nexcludeDefaultComponents: true\n---\nMinimal.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(agentsDir, 'general-reviewer.md'),
      '---\nname: general-reviewer\ndescription: Full workspace reviewer\n---\nReview PRs.\n',
      'utf8'
    );

    const defaultReport = runAntigravityStartupAudit({ homeDir: home, cwd: ws });
    const cfg19Warn = defaultReport.lints.find((l) => l.ruleId === 'BO-CFG-19');
    assert.ok(cfg19Warn && cfg19Warn.severity === 'warn');
    assert.match(cfg19Warn.message, /unconfirmed outside 1\.5\.17\/1\.5\.18/);

    const cfg25 = defaultReport.lints.find((l) => l.ruleId === 'BO-CFG-25');
    assert.ok(cfg25 && cfg25.severity === 'info');
    assert.match(cfg25.message, /Antigravity Custom Agent excludeDefaultComponents Opportunity \(BO-CFG-25\):/);
    assert.match(cfg25.message, /triage-bot/);
    assert.match(cfg25.message, /narrow-reader/);
    assert.doesNotMatch(cfg25.message, /opted-out|general-reviewer/);
    assert.match(cfg25.remediation, /excludeDefaultComponents: true/);
    assert.match(cfg25.remediation, /removes built-in tools/i);

    const v159Report = runAntigravityStartupAudit({
      homeDir: home,
      cwd: ws,
      antigravityVersion: '1.5.9'
    });
    const cfg19Info = v159Report.lints.find((l) => l.ruleId === 'BO-CFG-19');
    assert.ok(cfg19Info && cfg19Info.severity === 'info');
    assert.match(cfg19Info.message, /unconfirmed on detected Antigravity 1\.5\.9/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Item 6: scanAntigravityTelemetrySummary measures cold subagent step-1 input_tokens and surfaces BO-CFG-26', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-rem-6-'));
  const home = path.join(tmpDir, 'home');
  const ws = path.join(tmpDir, 'ws');
  try {
    fs.mkdirSync(ws, { recursive: true });
    const brainRoot = path.join(home, '.gemini', 'antigravity', 'brain');
    const skillsDir = path.join(home, '.gemini', 'config', 'skills');
    const pluginsDir = path.join(home, '.gemini', 'config', 'plugins');
    fs.mkdirSync(path.join(skillsDir, 'skill-one'), { recursive: true });
    fs.mkdirSync(path.join(skillsDir, 'skill-two'), { recursive: true });
    fs.mkdirSync(path.join(pluginsDir, 'plugin-one'), { recursive: true });

    // 3 cold subagent transcripts
    const coldInputs = [17900, 18200, 18500];
    coldInputs.forEach((tok, idx) => {
      const logDir = path.join(brainRoot, `sub-${idx}`, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const lines = [
        { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'System prompt' },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          input_tokens: tok,
          cache_read_tokens: 0,
          output_tokens: 150
        }
      ];
      fs.writeFileSync(
        path.join(logDir, 'transcript.jsonl'),
        lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
        'utf8'
      );
    });

    // Normal user conversation should NOT be counted as a cold subagent
    const userLogDir = path.join(brainRoot, 'user-tab-1', '.system_generated', 'logs');
    fs.mkdirSync(userLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(userLogDir, 'transcript.jsonl'),
      [
        { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'System prompt' },
        { step_index: 1, source: 'USER', type: 'USER_INPUT', content: 'Hello' },
        { step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 45000, cache_read_tokens: 0, output_tokens: 100 }
      ]
        .map((l) => JSON.stringify(l))
        .join('\n') + '\n',
      'utf8'
    );

    const tel = scanAntigravityTelemetrySummary({ homeDir: home, cwd: ws });
    assert.equal(tel.sessionsScanned, 4);
    assert.equal(tel.subagentSpawns, 3);
    assert.equal(tel.medianColdStartInputTokens, 18200);
    assert.equal(tel.totalColdStartInputTokens, 17900 + 18200 + 18500);

    const agAudit = runAntigravityStartupAudit({ homeDir: home, cwd: ws });
    assert.equal(agAudit.antigravity.checks.coldSubagentTax.status, 'info');
    assert.equal(agAudit.antigravity.checks.coldSubagentTax.installedSkillCount, 2);
    assert.equal(agAudit.antigravity.checks.coldSubagentTax.installedPluginCount, 1);

    const cfg26 = agAudit.lints.find((l) => l.ruleId === 'BO-CFG-26');
    assert.ok(cfg26 && cfg26.severity === 'info');
    assert.match(cfg26.message, /Cold Subagent Prompt Tax \(BO-CFG-26\):/);
    assert.match(cfg26.message, /3 cold subagent transcript\(s\) measured median 18,200 step-1 input tok/);
    assert.match(cfg26.message, /2 global skill\(s\) and 1 plugin\(s\)/);

    const formatted = formatAntigravityStartupAuditReport(agAudit);
    assert.match(
      formatted,
      /Cold Subagents \[info\]: 3 spawn\(s\), median 18,200 step-1 input tok \(2 skills, 1 plugins\)/
    );
    assert.match(formatted, /\[info\] BO-CFG-26: Cold Subagent Prompt Tax \(BO-CFG-26\):/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Item 7: parseAntigravityUsageOutput, probeAntigravityUsage, and CLI probe-usage handle lag/jitter via min(5h)', async () => {
  const direct = parseAntigravityUsageOutput(
    JSON.stringify({
      five_hour: { remaining_fraction: 0.72 },
      weekly: { remaining_fraction: 0.91 }
    })
  );
  assert.equal(direct.ok, true);
  assert.equal(direct.fiveHourRemainingFraction, 0.72);
  assert.equal(direct.weeklyRemainingFraction, 0.91);

  const noisy = parseAntigravityUsageOutput(
    '[info] Checking quota...\n{"windows":[{"name":"5h","remainingFraction":0.64},{"name":"weekly","remainingFraction":0.88}]}\ndone\n'
  );
  assert.equal(noisy.ok, true);
  assert.equal(noisy.fiveHourRemainingFraction, 0.64);
  assert.equal(noisy.weeklyRemainingFraction, 0.88);

  const snapshots = [
    JSON.stringify({ five_hour: { remaining_fraction: 0.81 }, weekly: { remaining_fraction: 0.9 } }),
    JSON.stringify({ five_hour: { remaining_fraction: 0.74 }, weekly: { remaining_fraction: 0.92 } }),
    JSON.stringify({ five_hour: { remaining_fraction: 0.77 }, weekly: { remaining_fraction: 0.91 } })
  ];
  const sleeps = [];
  const probe = probeAntigravityUsage({
    samples: 3,
    intervalSec: 90,
    execFn: (idx) => ({ status: 0, stdout: snapshots[idx], stderr: '' }),
    sleepFn: (sec) => sleeps.push(sec)
  });
  assert.equal(probe.ok, true);
  assert.equal(probe.samplesValid, 3);
  assert.deepEqual(sleeps, [90, 90]);
  assert.equal(probe.minFiveHourRemainingFraction, 0.74);
  assert.equal(probe.maxFiveHourRemainingFraction, 0.81);
  assert.equal(probe.spread, 0.07);

  const reportText = formatUsageProbeReport(probe);
  assert.match(reportText, /5h Remaining \(min\): 74\.00% \(0\.74\)/);

  let helpOut = '';
  const code = await runCli(['probe-usage', '--help'], {
    stdout: {
      write: (s) => {
        helpOut += s;
      }
    },
    stderr: { write: () => {} }
  });
  assert.equal(code, 0);
  assert.match(helpOut, /probe-usage/);
});

test('Item 1 follow-up: readLatestTranscriptTailMeta + DET-15 distinguish serial vs batched reads at runtime', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-rem-det15-'));
  const home = path.join(tmpDir, 'home');
  const ws = path.join(tmpDir, 'ws');
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    const targetFile = path.join(ws, 'src.txt');
    fs.writeFileSync(targetFile, 'line1\nline2\n', 'utf8');

    const agTranscript = path.join(tmpDir, 'ag-tail.jsonl');
    fs.writeFileSync(
      agTranscript,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon',
        input_tokens: 2000,
        cache_read_tokens: 60000,
        output_tokens: 100,
        tool_calls: [{ name: 'read_file', args: { Path: targetFile } }]
      }) + '\n',
      'utf8'
    );
    const agTail = readLatestTranscriptTailMeta(agTranscript);
    assert.equal(agTail.toolCallCount, 1);
    assert.equal(agTail.totalPromptTokens, 62000);
    assert.equal(agTail.stepIndex, 1);

    const claudeTranscript = path.join(tmpDir, 'claude-tail.jsonl');
    fs.writeFileSync(
      claudeTranscript,
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg-batched',
          model: 'claude-sonnet-5-5',
          usage: {
            input_tokens: 1000,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 70000,
            output_tokens: 100
          },
          content: [
            { type: 'tool_use', id: '1', name: 'Read', input: { file_path: targetFile } },
            { type: 'tool_use', id: '2', name: 'Read', input: { file_path: targetFile } }
          ]
        }
      }) + '\n',
      'utf8'
    );
    const claudeTail = readLatestTranscriptTailMeta(claudeTranscript);
    assert.equal(claudeTail.toolCallCount, 2);
    assert.equal(claudeTail.totalPromptTokens, 71000);

    // Run 5 serial steps on high prefix, then 1 batched step (should reset), then 8 serial steps (should emit SERIAL_READ_TRIANGLE)
    const hookOpts = {
      homeDir: home,
      cwd: ws,
      inspectReadOnlyTools: true,
      explorationBudgetCalls: 20
    };
    const sid = 'det15-serial-test';

    for (let step = 1; step <= 5; step += 1) {
      fs.appendFileSync(
        agTranscript,
        JSON.stringify({
          step_index: step + 1,
          type: 'PLANNER_RESPONSE',
          input_tokens: 1500,
          cache_read_tokens: 60000 + step * 1000,
          output_tokens: 50,
          tool_calls: [{ name: 'grep_search', args: { Query: 'foo', SearchPath: ws } }]
        }) + '\n',
        'utf8'
      );
      const res = runPreToolUseHook(
        {
          hookEventName: 'PreToolUse',
          conversationId: sid,
          cwd: ws,
          transcriptPath: agTranscript,
          toolCall: { id: `call-${step}`, name: 'grep_search', args: { Query: 'foo', SearchPath: ws } }
        },
        hookOpts
      );
      assert.doesNotMatch(res.stdout, /SERIAL_READ_TRIANGLE|Serial Read Triangle/);
    }

    // Batched turn (2 tool calls) resets the serial counter
    fs.appendFileSync(
      agTranscript,
      JSON.stringify({
        step_index: 99,
        type: 'PLANNER_RESPONSE',
        input_tokens: 1500,
        cache_read_tokens: 66000,
        output_tokens: 50,
        tool_calls: [
          { name: 'read_file', args: { Path: targetFile } },
          { name: 'read_file', args: { Path: targetFile } }
        ]
      }) + '\n',
      'utf8'
    );
    runPreToolUseHook(
      {
        hookEventName: 'PreToolUse',
        conversationId: sid,
        cwd: ws,
        transcriptPath: agTranscript,
        toolCall: { id: 'call-batch', name: 'grep_search', args: { Query: 'foo', SearchPath: ws } }
      },
      hookOpts
    );

    // Now run 8 serial turns after the reset -> 8th should trigger DET-15 SERIAL_READ_TRIANGLE
    let eighthRes = null;
    for (let s = 1; s <= 8; s += 1) {
      fs.appendFileSync(
        agTranscript,
        JSON.stringify({
          step_index: 100 + s,
          type: 'PLANNER_RESPONSE',
          input_tokens: 1500,
          cache_read_tokens: 68000 + s * 1000,
          output_tokens: 50,
          tool_calls: [{ name: 'grep_search', args: { Query: 'bar', SearchPath: ws } }]
        }) + '\n',
        'utf8'
      );
      eighthRes = runPreToolUseHook(
        {
          hookEventName: 'PreToolUse',
          conversationId: sid,
          cwd: ws,
          transcriptPath: agTranscript,
          toolCall: { id: `call-after-${s}`, name: 'grep_search', args: { Query: 'bar', SearchPath: ws } }
        },
        hookOpts
      );
      if (s < 8) {
        assert.doesNotMatch(eighthRes.stdout, /Serial Read Triangle/);
      }
    }
    const parsed8 = JSON.parse(eighthRes.stdout);
    assert.equal(parsed8.decision, 'allow');
    assert.match(String(parsed8.reason || ''), /Burnoff DET-15 Serial Read Triangle.*8 consecutive single-read turns/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
