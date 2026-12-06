/**
 * @file test/report-panel.test.mjs
 * Tests for `--target panel`, `--nonce`, `renderReportPanel` CSP safety, and CLI JSON output.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../bin/burnoff.mjs';
import { buildCarryModel } from '../src/cli/report/carry-model.mjs';
import { isValidReportNonce, renderReportPanel } from '../src/cli/report/render-html.mjs';

const VALID_NONCE = '0123456789abcdef0123456789abcdef';

function makePanelModel(title = 'Panel test') {
  return buildCarryModel({
    parsed: {
      sessionTitle: title,
      steps: [
        {
          type: 'PLANNER_RESPONSE',
          model: 'claude-sonnet-4-5',
          totalPromptTokens: 12_000,
          freshInputTokens: 12_000,
          outputTokens: 100
        },
        {
          type: 'PLANNER_RESPONSE',
          model: 'claude-sonnet-4-5',
          totalPromptTokens: 20_000,
          freshInputTokens: 8_000,
          cacheReadTokens: 12_000,
          outputTokens: 120
        }
      ]
    },
    harness: 'claude',
    sessionId: 'panel-1',
    modeInfo: { effective: 'coach' }
  });
}

test('renderReportPanel enforces nonce-only script-src, single script tag, and hostile XSS immunity', () => {
  const xss = '</script><img src=x onerror=alert(1)>';
  const html = renderReportPanel(makePanelModel(xss), { nonce: VALID_NONCE });
  const cspMatch = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/);
  assert.ok(cspMatch);
  assert.match(cspMatch[1], new RegExp(`script-src 'nonce-${VALID_NONCE}'`));
  assert.equal(cspMatch[1].includes("'unsafe-inline'") && /script-src[^;]*'unsafe-inline'/.test(cspMatch[1]), false);

  const scriptTags = html.match(/<script\b[^>]*>/gi) || [];
  assert.equal(scriptTags.length, 1);
  assert.equal(scriptTags[0], `<script nonce="${VALID_NONCE}">`);
  assert.equal(html.includes('<img src=x'), false);
  assert.equal(html.includes('</script><img'), false);
  assert.equal(/https?:\/\//i.test(html), false);
  assert.equal(/<[a-z][^>]*\son[a-z]+\s*=/i.test(html), false);
  assert.match(html, /data-set-mode="auto"/);
  assert.match(html, /data-panel-act="refresh"/);
  assert.match(html, /data-panel-act="exportFile"/);
});

test('renderReportPanel and isValidReportNonce reject invalid nonces', () => {
  assert.equal(isValidReportNonce(VALID_NONCE), true);
  for (const bad of ['', null, undefined, 'short', '0123456789abcdef0123456789abcdeg', `${VALID_NONCE}"`]) {
    assert.equal(isValidReportNonce(bad), false);
    assert.throws(() => renderReportPanel(makePanelModel(), { nonce: /** @type {any} */ (bad) }));
  }
});

test('burnoff report --target panel writes .panel.html, outputs final JSON, and fails cleanly on bad nonce or missing session', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-panel-cli-'));
  try {
    const ws = path.join(tmpDir, 'ws');
    const home = path.join(tmpDir, 'home');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    const tr = path.join(ws, 'sess-p.jsonl');
    fs.writeFileSync(
      tr,
      [
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-05T10:00:00Z',
          cwd: ws,
          message: { role: 'user', content: 'Hi' }
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-05T10:00:05Z',
          cwd: ws,
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            content: [{ type: 'text', text: 'One' }],
            usage: { input_tokens: 10_000, output_tokens: 50 }
          }
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-05T10:00:10Z',
          cwd: ws,
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            content: [{ type: 'text', text: 'Two' }],
            usage: { input_tokens: 14_000, output_tokens: 50 }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    );

    const ioOk = {
      out: '',
      err: '',
      stdout: { write: (s) => (ioOk.out += s) },
      stderr: { write: (s) => (ioOk.err += s) }
    };
    const codeOk = await runCli(
      ['report', tr, '--cwd', ws, '--home', home, '--target', 'panel', '--nonce', VALID_NONCE],
      ioOk
    );
    assert.equal(codeOk, 0, ioOk.err);
    const parsedOk = JSON.parse(ioOk.out.trim().split(/\r?\n/).pop());
    assert.equal(parsedOk.ok, true);
    assert.match(parsedOk.path, /report-sess-p\.panel\.html$/);
    assert.equal(parsedOk.sessionId, 'sess-p');
    assert.equal(fs.existsSync(parsedOk.path), true);
    assert.match(fs.readFileSync(parsedOk.path, 'utf8'), new RegExp(`<script nonce="${VALID_NONCE}">`));

    const ioBadNonce = {
      out: '',
      err: '',
      stdout: { write: (s) => (ioBadNonce.out += s) },
      stderr: { write: (s) => (ioBadNonce.err += s) }
    };
    const codeBad = await runCli(
      ['report', tr, '--cwd', ws, '--home', home, '--target', 'panel', '--nonce', 'bad'],
      ioBadNonce
    );
    assert.equal(codeBad, 1);
    const parsedBad = JSON.parse(ioBadNonce.out.trim());
    assert.equal(parsedBad.ok, false);
    assert.match(parsedBad.error, /nonce/i);

    const ioMiss = {
      out: '',
      err: '',
      stdout: { write: (s) => (ioMiss.out += s) },
      stderr: { write: (s) => (ioMiss.err += s) }
    };
    const codeMiss = await runCli(
      [
        'report',
        path.join(ws, 'missing.jsonl'),
        '--cwd',
        ws,
        '--home',
        home,
        '--target',
        'panel',
        '--nonce',
        VALID_NONCE
      ],
      ioMiss
    );
    assert.equal(codeMiss, 1);
    assert.equal(JSON.parse(ioMiss.out.trim()).ok, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
