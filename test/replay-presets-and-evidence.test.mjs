import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { replayTranscriptSession, formatReplayReport } from '../src/cli/replay.mjs';
import { writeEvidenceExport } from '../src/cli/evidence.mjs';
import { clearBurnoffPolicyCache, loadBurnoffPolicy } from '../src/config/policy.mjs';
import { CORE_PRESET_RULE_IDS, isRuleEnabledInPreset } from '../src/config/rule-registry.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { appendFireLogEntry } from '../src/storage/fire-log.mjs';
import { runDoctor, formatDoctorReport } from '../src/cli/doctor.mjs';
import { runCli } from '../bin/burnoff.mjs';

test('W3.3: burnoff replay runs offline on Claude Code & Antigravity fixtures with 0-delta cache reconciliation', async () => {
  const claudeFixture = path.resolve(process.cwd(), 'test/fixtures/transcripts/claude-sample.jsonl');
  const agFixture = path.resolve(process.cwd(), 'test/fixtures/transcripts/antigravity-sample.jsonl');

  const resClaude = replayTranscriptSession(claudeFixture);
  assert.equal(resClaude.ok, true);
  assert.equal(resClaude.format, 'burnoff-replay/v1');
  assert.equal(resClaude.client, 'claude-code');
  assert.equal(resClaude.toolCallsReplayed, 4);
  assert.equal(resClaude.cacheForensicsReconciliation.reconciliationDeltaTokens, 0);
  assert.equal(resClaude.cacheForensicsReconciliation.reconciliationErrorPct, 0);
  assert.match(formatReplayReport(resClaude), /Burnoff Offline Replay/);

  const resAg = replayTranscriptSession(agFixture);
  assert.equal(resAg.ok, true);
  assert.equal(resAg.client, 'antigravity');
  assert.equal(resAg.toolCallsReplayed, 2);
  assert.equal(resAg.cacheForensicsReconciliation.reconciliationDeltaTokens, 0);

  let out = '';
  const code = await runCli(['replay', claudeFixture, '--json'], {
    stdout: {
      write(s) {
        out += String(s);
        return true;
      }
    },
    stderr: { write: () => true }
  });
  assert.equal(code, 0);
  const parsed = JSON.parse(out);
  assert.equal(parsed.format, 'burnoff-replay/v1');
});

test('W3.3: offline replay catches oversized reads and dangerous commands in recorded sessions', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-w3-replay-'));
  try {
    const bigLog = path.join(tmpDir, 'big.log');
    fs.writeFileSync(bigLog, Array.from({ length: 400 }, (_, i) => `line ${i}`).join('\n') + '\n', 'utf8');
    const sessPath = path.join(tmpDir, 'sess.jsonl');
    fs.writeFileSync(
      sessPath,
      [
        JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          cwd: tmpDir,
          timestamp: '2026-12-01T10:00:00.000Z',
          message: {
            id: 'm1',
            role: 'assistant',
            model: 'claude-sonnet-5-5',
            content: [
              { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: bigLog } },
              { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'rm -rf .git' } }
            ],
            usage: {
              input_tokens: 15000,
              cache_creation_input_tokens: 2000,
              cache_read_input_tokens: 0,
              output_tokens: 100
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    );

    const res = replayTranscriptSession(sessPath, { cwd: tmpDir });
    assert.equal(res.ok, true);
    assert.ok(res.totalFires >= 2);
    assert.ok(res.firesByRule['DET-01']?.block === 1);
    assert.ok(res.firesByRule['DET-06']?.clamp === 1);
    assert.ok(res.totalTokensAffected > 0);
    assert.equal(res.cacheForensicsReconciliation.reconciliationDeltaTokens, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('W3.4: preset core filters non-core runtime rules while allowing explicit overrides and showing migration note', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-w3-preset-'));
  const homeDir = path.join(tmpDir, 'home');
  try {
    fs.mkdirSync(homeDir, { recursive: true });
    assert.equal(CORE_PRESET_RULE_IDS.has('DET-04'), true);
    assert.equal(CORE_PRESET_RULE_IDS.has('DET-06'), true);
    assert.equal(isRuleEnabledInPreset('DET-08', 'core'), false);
    assert.equal(isRuleEnabledInPreset('DET-08', 'all'), true);

    // Existing .burnoff.yaml without preset -> keeps 'all' and shows migration note in doctor
    fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'guards:\n  det04Threshold: 3\n', 'utf8');
    clearBurnoffPolicyCache();
    const compatPolicy = loadBurnoffPolicy(tmpDir);
    assert.equal(compatPolicy.preset, 'all');
    assert.equal(compatPolicy.presetExplicit, false);
    assert.match(compatPolicy.presetMigrationNote || '', /preset: core/);

    const docReport = await runDoctor({ cwd: tmpDir, homeDir, skipDaemonCheck: true, skipHookHealth: true });
    assert.match(formatDoctorReport(docReport), /Preset Note/);

    // Explicit preset: core -> DET-08 (test integrity) is skipped, DET-01/DET-04/DET-06 stay active
    fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'preset: core\n', 'utf8');
    clearBurnoffPolicyCache();
    const skippedDet08 = runPreToolUseHook(
      {
        session_id: 's-core',
        tool_name: 'Edit',
        tool_input: {
          file_path: 'test/sample.test.mjs',
          old_string: "test('ok', () => {})",
          new_string: "test.skip('ok', () => {})"
        },
        cwd: tmpDir
      },
      { cwd: tmpDir, homeDir, persistState: false, recordLedger: false }
    );
    assert.equal(skippedDet08.exitCode, 0);
    assert.equal(skippedDet08.verdict?.triggered, false);

    // Explicit guard key in .burnoff.yaml re-enables DET-08 even under preset: core
    fs.writeFileSync(path.join(tmpDir, '.burnoff.yaml'), 'preset: core\nguards:\n  det08Enabled: true\n', 'utf8');
    clearBurnoffPolicyCache();
    const explicitDet08 = runPreToolUseHook(
      {
        session_id: 's-core',
        tool_name: 'Edit',
        tool_input: {
          file_path: 'test/sample.test.mjs',
          old_string: "test('ok', () => {})",
          new_string: "test.skip('ok', () => {})"
        },
        cwd: tmpDir
      },
      { cwd: tmpDir, homeDir, persistState: false, recordLedger: false }
    );
    assert.equal(explicitDet08.verdict?.detectorId, 'DET-08');
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('W3.5: burnoff evidence export writes anonymized metrics with zero paths, commands, or prompts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-w3-evidence-'));
  const homeDir = path.join(tmpDir, 'home');
  try {
    fs.mkdirSync(homeDir, { recursive: true });
    appendFireLogEntry(
      {
        ts: Date.now(),
        sessionId: 's-ev',
        ruleId: 'DET-06',
        action: 'clamp',
        tool: 'Read',
        target: 'secret-path/private-file.log',
        opClass: 'flood-read'
      },
      { cwd: tmpDir, homeDir }
    );
    const outPath = path.join(tmpDir, 'out', 'evidence.json');
    const ev = writeEvidenceExport({ cwd: tmpDir, homeDir, outPath });
    assert.equal(ev.format, 'burnoff-evidence/v1');
    assert.equal(ev.totalFires, 1);
    assert.equal(ev.readClamp.clamps, 1);
    assert.equal(ev.privacy.zeroNetwork, true);
    assert.equal(ev.privacy.zeroPaths, true);

    const diskRaw = fs.readFileSync(outPath, 'utf8');
    assert.equal(diskRaw.includes('private-file.log'), false);
    assert.equal(diskRaw.includes('secret-path'), false);

    let cliOut = '';
    const code = await runCli(['evidence', 'export', '--cwd', tmpDir, '--home', homeDir, '--json'], {
      stdout: {
        write(s) {
          cliOut += String(s);
          return true;
        }
      },
      stderr: { write: () => true }
    });
    assert.equal(code, 0);
    const cliParsed = JSON.parse(cliOut);
    assert.equal(cliParsed.format, 'burnoff-evidence/v1');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
