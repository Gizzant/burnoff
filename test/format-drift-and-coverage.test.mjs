import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseClaudeCodeJsonl, parseTranscriptIncremental } from '../src/storage/jsonl-parser.mjs';
import { parseAntigravityTranscript } from '../src/storage/antigravity-parser.mjs';
import { auditClaudeSessions, formatAuditReport } from '../src/cli/audit.mjs';
import { buildDoctorFormatReport, formatDoctorFormatReportText } from '../src/cli/format-report.mjs';
import { evaluateCiBudgetGate } from '../src/ci/ci-gate.mjs';
import { runCli } from '../bin/burnoff.mjs';
import { loadTestedVersionsManifest, renderTestedVersionsMarkdown } from '../scripts/generate-tested-versions.mjs';

test('W5.3: parseCoverage detects >1% unrecognized transcript lines and flags unreliable cost in audit & ci-gate', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-w5-cov-'));
  const homeDir = path.join(tmpDir, 'home');
  try {
    const projDir = path.join(homeDir, '.claude', 'projects', 'demo');
    fs.mkdirSync(projDir, { recursive: true });
    const sessPath = path.join(projDir, 'drift.jsonl');
    fs.writeFileSync(
      sessPath,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          cwd: tmpDir,
          version: '2.1.999',
          timestamp: '2026-12-01T10:00:00.000Z',
          message: { role: 'user', content: 'Hi' }
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          parentUuid: 'u1',
          cwd: tmpDir,
          version: '2.1.999',
          timestamp: '2026-12-01T10:00:05.000Z',
          message: {
            id: 'm1',
            role: 'assistant',
            model: 'claude-sonnet-5-5',
            content: [{ type: 'text', text: 'Done' }],
            usage: { input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 100 }
          }
        }),
        JSON.stringify({
          type: 'future_vendor_event',
          secretPayload: 'sk_live_never_leak_this_value',
          mysteryNested: { a: 1 },
          mysteryFlag: true
        })
      ].join('\n') + '\n',
      'utf8'
    );

    const parsed = parseClaudeCodeJsonl(fs.readFileSync(sessPath, 'utf8'));
    assert.equal(parsed.parseCoverage.clientVersion, '2.1.999');
    assert.equal(parsed.parseCoverage.totalLines, 3);
    assert.equal(parsed.parseCoverage.unrecognizedLines, 1);
    assert.equal(parsed.parseCoverage.unreliableCost, true);
    assert.equal(parsed.parseCoverage.unknownTypes.future_vendor_event, 1);
    assert.deepEqual(parsed.parseCoverage.unknownFields.secretPayload, ['string']);
    assert.equal(JSON.stringify(parsed.parseCoverage).includes('sk_live_never_leak_this_value'), false);

    const audit = auditClaudeSessions({ cwd: tmpDir, homeDir, sessionPath: sessPath });
    assert.equal(audit.parseCoverage.unreliableCost, true);
    assert.ok(audit.notices.some((n) => n.code === 'PARSE_COVERAGE_LOW'));
    const text = formatAuditReport(audit);
    assert.match(text, /Parse Coverage\s*:\s*WARN/);

    const gate = evaluateCiBudgetGate({
      cwd: tmpDir,
      attribution: {
        parseCoverage: audit.parseCoverage,
        summary: {
          sessionCount: 1,
          totalTokens: 1100,
          totalInputTokens: 1000,
          totalCacheReadTokens: 0,
          estimatedCostUsd: 0.01,
          cacheHitPct: 0,
          wasteRatioPct: 0,
          ring0Violations: 0
        }
      }
    });
    assert.ok(gate.notices.some((n) => n.code === 'PARSE_COVERAGE_LOW'));

    // Value-stripped format report via helper & CLI
    const drift = buildDoctorFormatReport({ cwd: tmpDir, homeDir });
    assert.equal(drift.format, 'burnoff-format-report/v1');
    assert.equal(drift.privacy.valuesStripped, true);
    assert.equal(JSON.stringify(drift).includes('sk_live_never_leak_this_value'), false);
    const driftText = formatDoctorFormatReportText(drift);
    assert.match(driftText, /secretPayload: string/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('W5.3: burnoff doctor --format-report --json CLI works and audit prefers OTel cost when present', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-w5-otel-'));
  const homeDir = path.join(tmpDir, 'home');
  try {
    const projDir = path.join(homeDir, '.claude', 'projects', 'demo');
    fs.mkdirSync(projDir, { recursive: true });
    const sessPath = path.join(projDir, 'sess.jsonl');
    fs.writeFileSync(
      sessPath,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          cwd: tmpDir,
          timestamp: '2026-12-01T10:00:00.000Z',
          message: { role: 'user', content: 'Hi' }
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          parentUuid: 'u1',
          cwd: tmpDir,
          timestamp: '2026-12-01T10:00:02.000Z',
          message: {
            id: 'm1',
            role: 'assistant',
            model: 'claude-sonnet-5-5',
            content: [{ type: 'text', text: 'Ok' }],
            usage: { input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 100 }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    );

    const otelPath = path.join(tmpDir, 'otel.json');
    fs.writeFileSync(
      otelPath,
      JSON.stringify({
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    name: 'gen_ai.chat',
                    attributes: [
                      { key: 'gen_ai.response.model', value: { stringValue: 'claude-sonnet-5-5' } },
                      { key: 'gen_ai.usage.input_tokens', value: { intValue: 5000 } },
                      { key: 'gen_ai.usage.output_tokens', value: { intValue: 500 } },
                      { key: 'gen_ai.usage.cost', value: { doubleValue: 0.42 } }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      }),
      'utf8'
    );

    const audit = auditClaudeSessions({ cwd: tmpDir, homeDir, sessionPath: sessPath, otelPath });
    assert.equal(audit.totals.costSource, 'otel');
    assert.equal(audit.totals.estimatedCostUsd, 0.42);
    assert.ok(audit.totals.transcriptEstimatedCostUsd < 0.42);

    let out = '';
    const code = await runCli(['doctor', '--format-report', '--json', '--cwd', tmpDir, '--home', homeDir], {
      stdout: {
        write(s) {
          out += String(s);
          return true;
        }
      },
      stderr: { write: () => true }
    });
    assert.equal(code, 0);
    const parsedOut = JSON.parse(out);
    assert.equal(parsedOut.format, 'burnoff-format-report/v1');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('W5.3: every fixture in tested-versions manifest parses with <=1% unrecognized lines', () => {
  const manifest = loadTestedVersionsManifest();
  assert.ok(Array.isArray(manifest.fixtures) && manifest.fixtures.length >= 2);
  for (const item of manifest.fixtures) {
    const abs = path.resolve(process.cwd(), item.fixture);
    assert.equal(fs.existsSync(abs), true, `Missing fixture ${item.fixture}`);
    const parsed =
      item.clientKey === 'antigravity'
        ? parseAntigravityTranscript(abs)
        : parseTranscriptIncremental(abs, { readOnly: true });
    assert.ok(parsed.parseCoverage.totalLines > 0);
    assert.equal(parsed.parseCoverage.unreliableCost, false, `Fixture ${item.fixture} had >1% unrecognized lines`);
    assert.equal(parsed.parseCoverage.clientVersion, item.clientVersion);
  }
  const md = renderTestedVersionsMarkdown();
  assert.match(md, /Claude Code/);
  assert.match(md, /Google Antigravity/);
});
