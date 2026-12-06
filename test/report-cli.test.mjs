/**
 * @file test/report-cli.test.mjs
 * PR 5b E2E tests for `burnoff report`: discovery, `--out` with spaces, `--json`, redaction, `--anonymize`, and `--open`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../bin/burnoff.mjs';
import { runReportCommand } from '../src/cli/report.mjs';
import { recordHookFire } from '../src/storage/fire-log.mjs';

function makeIo() {
  let out = '';
  let err = '';
  return {
    stdout: { write: (s) => (out += s) },
    stderr: { write: (s) => (err += s) },
    getOut: () => out,
    getErr: () => err
  };
}

function makeClaudeTranscript(cwd, secretToken) {
  const lines = [
    JSON.stringify({
      type: 'user',
      timestamp: '2026-12-03T12:00:00Z',
      cwd,
      message: { role: 'user', content: `Debug token ${secretToken}` }
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-03T12:00:05Z',
      cwd,
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [
          {
            type: 'tool_use',
            id: 'tu_1',
            name: 'Read',
            input: { file_path: path.join(cwd, `src/${secretToken}.mjs`) }
          },
          {
            type: 'tool_use',
            id: 'tu_2',
            name: 'Bash',
            input: { command: `curl -H "Authorization: Bearer ${secretToken}" https://internal.local` }
          }
        ],
        usage: { input_tokens: 18_000, cache_read_input_tokens: 0, output_tokens: 200 }
      }
    }),
    JSON.stringify({
      type: 'user',
      timestamp: '2026-12-03T12:00:10Z',
      cwd,
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_1', content: 'console.log(1);'.repeat(80) },
          { type: 'tool_result', tool_use_id: 'tu_2', content: '200 OK'.repeat(40) }
        ]
      }
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-03T12:00:15Z',
      cwd,
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'Done inspecting.' }],
        usage: { input_tokens: 6_000, cache_read_input_tokens: 18_000, output_tokens: 150 }
      }
    })
  ];
  return lines.join('\n') + '\n';
}

test('burnoff report scrubs secrets from commands/paths, writes 0600 HTML to spaced paths, and supports --json', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-rep-cli-'));
  try {
    const fakeSecret = ['sk', 'ant', 'api03', 'SECRETKEY1234567890ABCDEFGH'].join('-');
    const ws = path.join(tmpDir, 'my workspace');
    const home = path.join(tmpDir, 'my home');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(home, { recursive: true });

    const trPath = path.join(ws, 'session-abc.jsonl');
    const titlePayload = `Debug token ${fakeSecret} <ADDITIONAL_METADATA> The current local time is: 2026`;
    fs.writeFileSync(
      trPath,
      makeClaudeTranscript(ws, fakeSecret).replace(`Debug token ${fakeSecret}`, titlePayload),
      'utf8'
    );

    recordHookFire(
      'PreToolUse',
      { detectorId: 'DET-06', wouldHave: 'clamp', verdict: { triggered: true, decision: 'allow', action: 'clamp' } },
      { cwd: ws, session_id: 'session-abc' },
      { cwd: ws, homeDir: home }
    );

    const outHtml = path.join(tmpDir, 'out dir', 'my report.html');
    const io1 = makeIo();
    const code1 = await runCli(['report', trPath, '--cwd', ws, '--home', home, '--out', outHtml], io1);
    assert.equal(code1, 0, io1.getErr());
    assert.equal(fs.existsSync(outHtml), true);

    const html = fs.readFileSync(outHtml, 'utf8');
    assert.equal(html.includes(fakeSecret), false);
    assert.equal(html.includes('ADDITIONAL_METADATA'), false);
    assert.match(html, /Burnoff session report/);
    assert.match(html, /Nothing was uploaded\./);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(outHtml).mode & 0o777, 0o600);
    }

    const ioJson = makeIo();
    const codeJson = await runCli(['report', trPath, '--cwd', ws, '--home', home, '--json', '--anonymize'], ioJson);
    assert.equal(codeJson, 0, ioJson.getErr());
    const parsed = JSON.parse(ioJson.getOut());
    assert.equal(parsed.schemaVersion, '2.0.0');
    assert.equal(parsed.session.client, 'claude');
    assert.equal(JSON.stringify(parsed).includes(fakeSecret), false);
    assert.equal(
      parsed.items.some((it) => it.label.includes('file_')),
      true
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('burnoff report discovers Antigravity --latest sessions and handles --open / missing target cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-rep-ag-'));
  try {
    const ws = path.join(tmpDir, 'ws');
    const home = path.join(tmpDir, 'home');
    const convDir = path.join(home, '.gemini', 'antigravity', 'brain', 'conv-99', '.system_generated', 'logs');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(convDir, { recursive: true });

    const agPath = path.join(convDir, 'transcript.jsonl');
    const wsJson = JSON.stringify(ws);
    fs.writeFileSync(
      agPath,
      [
        `{"type":"USER_INPUT","step_index":0,"content":${JSON.stringify(`Open ${wsJson}`)}}`,
        '{"type":"PLANNER_RESPONSE","step_index":1,"model":"gemini-3.1-pro","usage":{"promptTokens":12000,"inputTokens":12000,"outputTokens":150},"tool_calls":[{"name":"view_file","args":{"TargetFile":"README.md"}}]}',
        '{"type":"PLANNER_RESPONSE","step_index":2,"model":"gemini-3.1-pro","usage":{"promptTokens":15000,"inputTokens":3000,"cacheReadTokens":12000,"outputTokens":100}}'
      ].join('\n') + '\n',
      'utf8'
    );

    let opened = '';
    const io = makeIo();
    const code = runReportCommand(['report', '--latest'], { cwd: ws, home, latest: true, open: true }, io, {
      openFile: (p) => (opened = p)
    });
    assert.equal(code, 0, io.getErr());
    assert.equal(fs.existsSync(opened), true);
    assert.equal(fs.readFileSync(opened, 'utf8').includes('Antigravity'), true);

    const errIo = makeIo();
    assert.equal(runReportCommand(['report', path.join(ws, 'does-not-exist.jsonl')], { cwd: ws, home }, errIo), 1);
    assert.match(errIo.getErr(), /Transcript not found/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
