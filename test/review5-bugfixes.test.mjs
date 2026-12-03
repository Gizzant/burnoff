import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { runCli } from '../bin/burnoff.mjs';
import { buildPrCostAttribution, writePrSummary } from '../src/ci/pr-cost.mjs';
import { readPrSummary } from '../src/ci/pr-summary.mjs';
import { valuateCall } from '../src/config/pricing.mjs';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { grantAskSnoozeAtomicSync, setWorkspacePauseAtomicSync } from '../src/guards/snooze.mjs';
import { BurnoffHttpHookServer } from '../src/ipc/http-server.mjs';
import { initBurnoff, uninstallBurnoff } from '../src/cli/init.mjs';
import { clearBurnoffPolicyCache, loadBurnoffPolicy } from '../src/config/policy.mjs';
import { replayTranscriptSession } from '../src/cli/replay.mjs';
import { mergeAntigravitySessionSources, validateAntigravityDbCounters } from '../src/storage/telemetry-metrics.mjs';
import { fetchBedrockUsage } from '../packages/burnoff-usage-fetch/src/bedrock.mjs';
import { normalizeAnthropicAdminReport } from '../packages/burnoff-usage-fetch/src/fetch-usage.mjs';
import { fetchVertexBigQueryUsage, normalizeVertexBillingExport } from '../packages/burnoff-usage-fetch/src/vertex.mjs';

function makeCap() {
  let buf = '';
  return { stream: { write: (s) => (buf += String(s)) }, read: () => buf };
}

function initTempGitRepo(dir) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'app.mjs'), 'export const x = 1;\n', 'utf8');
  execFileSync('git', ['add', 'app.mjs'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], {
    cwd: dir,
    stdio: 'ignore'
  });
}

test('CI anti-spoof: readPrSummary downgrades spoofed provider-reported claims and workflows avoid PR code', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-r5-spoof-'));
  try {
    initTempGitRepo(tmp);
    const report = buildPrCostAttribution({
      cwd: tmp,
      readSessions: false,
      readLedger: false,
      steps: [
        { sessionId: 's1', model: 'claude-sonnet-5-5', timestampMs: Date.now(), inputTokens: 1000, outputTokens: 100 }
      ]
    });
    const written = writePrSummary(report, { cwd: tmp });
    assert.equal(written.ok, true, written.error);
    const raw = JSON.parse(fs.readFileSync(written.path, 'utf8'));
    raw.source = 'provider-reported';
    raw.summary.reconciledCostUsd = 0.01;
    fs.writeFileSync(written.path, JSON.stringify(raw, null, 2), 'utf8');

    const hydrated = readPrSummary(written.path, { cwd: tmp, verifyIntegrity: false });
    assert.equal(hydrated.ok, true);
    assert.equal(hydrated.report.source, 'self-reported');
    assert.equal(hydrated.report.summary.reconciledCostUsd, null);
    assert.ok(hydrated.report.notices.some((n) => n.code === 'PR_SUMMARY_SOURCE_DOWNGRADED'));

    const prWf = fs.readFileSync(path.join(process.cwd(), '.github/workflows/burnoff-pr-gate.yml'), 'utf8');
    const lintWf = fs.readFileSync(path.join(process.cwd(), '.github/workflows/burnoff-startup-lint.yml'), 'utf8');
    assert.doesNotMatch(prWf, /if \[ -f bin\/burnoff\.mjs \]/);
    assert.doesNotMatch(prWf, /node packages\/burnoff-usage-fetch\/bin\/burnoff-usage-fetch\.mjs/);
    assert.match(prWf, /git archive "\$BASE_REF" packages\/burnoff-usage-fetch/);
    assert.doesNotMatch(lintWf, /if \[ -f bin\/burnoff\.mjs \]/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Corpus aggregator, replay Antigravity advisory penalty, BO-PFX-01 removal, and 1h cache valuation work accurately', () => {
  const aggRun = spawnSync(
    process.execPath,
    ['scripts/aggregate-corpus.mjs', 'bench/evidence/real-sessions-v2/metrics.json', '--json'],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(aggRun.status, 0, aggRun.stderr);
  const agg = JSON.parse(aggRun.stdout);
  assert.equal(agg.replay.sessionCount >= 22, true);
  assert.equal(agg.replay.totalNetTokensSaved >= 0, true);
  assert.equal(agg.replay.maxCacheReconciliationErrorPct, 0);

  const val = valuateCall({
    model: 'claude-sonnet-5-5',
    input_tokens: 0,
    cache_creation_ephemeral_1h_input_tokens: 1_000_000,
    output_tokens: 0
  });
  assert.equal(val.write1hTokens, 1_000_000);
  assert.equal(val.totalEstimatedUsd, 4);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-r5-ag-replay-'));
  try {
    const agTr = path.join(tmp, 'ag.jsonl');
    const step0 = { step_index: 0, type: 'USER_INPUT', cwd: tmp, content: 'Run tests' };
    const step1 = {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      created_at: '2026-12-02T10:00:00.000Z',
      input_tokens: 1000,
      cache_read_tokens: 15000,
      output_tokens: 200,
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }]
    };
    const step2 = {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-carbon-high',
      created_at: '2026-12-02T10:00:05.000Z',
      input_tokens: 18000,
      cache_read_tokens: 0,
      output_tokens: 200,
      tool_calls: [{ name: 'edit_file', args: { TargetFile: path.join(tmp, 'GEMINI.md') } }]
    };
    fs.writeFileSync(agTr, `${JSON.stringify(step0)}\n${JSON.stringify(step1)}\n${JSON.stringify(step2)}\n`, 'utf8');
    const repCore = replayTranscriptSession(agTr, { cwd: tmp, preset: 'core' });
    assert.equal(repCore.ok, true);
    assert.equal(repCore.firesByRule['BO-PFX-01'], undefined);
    const repAll = replayTranscriptSession(agTr, { cwd: tmp, preset: 'all' });
    assert.equal(repAll.ok, true);
    assert.ok(repAll.firesByRule['BO-MOD-02']?.fires >= 1);
    assert.ok(repAll.savings.advisoryInjectionTokens > 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Usage-fetch hashes PII, separates org scope, uses Bedrock us-east-1 CE, and polls Vertex jobComplete', async () => {
  const anth = normalizeAnthropicAdminReport({
    data: [{ date: '2026-12-01', actor: { email_address: 'alice@example.com' }, total_cost_usd: 42.5 }]
  });
  assert.equal(anth.scope, 'org');
  assert.doesNotMatch(JSON.stringify(anth), /alice@example\.com/);
  assert.match(anth.records[0].user, /^user_[0-9a-f]{12}$/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-r5-org-'));
  try {
    initTempGitRepo(tmp);
    const orgFile = path.join(tmp, 'org-usage.json');
    fs.writeFileSync(orgFile, JSON.stringify(anth), 'utf8');
    const prAttr = buildPrCostAttribution({
      cwd: tmp,
      readSessions: false,
      readLedger: false,
      providerUsagePath: orgFile,
      allowCommittedProviderUsage: true,
      steps: [
        { sessionId: 's1', model: 'claude-sonnet-5-5', timestampMs: Date.now(), inputTokens: 1000, outputTokens: 100 }
      ]
    });
    assert.equal(prAttr.ok, true, prAttr.error);
    assert.equal(prAttr.summary.reconciledCostUsd, null);
    assert.equal(prAttr.summary.providerOrgTotalCostUsd, 42.5);
    assert.equal(prAttr.summary.providerScope, 'org');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const prevRegion = process.env.AWS_REGION;
  process.env.AWS_REGION = 'eu-west-1';
  try {
    const bedrockCalls = [];
    await fetchBedrockUsage({
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      startDate: '2026-12-01',
      endDate: '2026-12-02',
      fetchImpl: async (url, init) => {
        bedrockCalls.push({ url, auth: init.headers.authorization });
        return { ok: true, status: 200, json: async () => ({ ResultsByTime: [] }) };
      }
    });
    assert.equal(bedrockCalls[0].url, 'https://ce.us-east-1.amazonaws.com/');
    assert.match(bedrockCalls[0].auth, /\/us-east-1\/ce\/aws4_request/);
  } finally {
    if (prevRegion === undefined) delete process.env.AWS_REGION;
    else process.env.AWS_REGION = prevRegion;
  }

  let pollIdx = 0;
  const vtx = await fetchVertexBigQueryUsage({
    projectId: 'p1',
    billingTable: 'p1.ds.tbl',
    accessToken: 'tok',
    startDate: '2026-12-01',
    endDate: '2026-12-02',
    fetchImpl: async (url) => {
      pollIdx += 1;
      if (pollIdx === 1)
        return {
          ok: true,
          status: 200,
          json: async () => ({ jobComplete: false, jobReference: { jobId: 'j1', location: 'EU' } })
        };
      assert.match(url, /location=EU/);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          jobComplete: true,
          schema: { fields: [{ name: 'usage_date' }, { name: 'project_id' }, { name: 'net_cost' }] },
          rows: [{ f: [{ v: '2026-12-01' }, { v: 'p1' }, { v: '7.5' }] }]
        })
      };
    }
  });
  assert.equal(vtx.totalCostUsd, 7.5);
  assert.equal(
    normalizeVertexBillingExport([{ cost: 10, credits_total: null, credits: [{ amount: -3 }] }]).totalCostUsd,
    7
  );
});

test('Safety: cross-rule DET-01->DET-02, Grep glob, traversal, env -iS, Bash &, and for-32+ all trigger', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-r5-safety-'));
  try {
    grantAskSnoozeAtomicSync({ detectorId: 'DET-01', scope: '*', count: 5 }, { cwd: tmp, homeDir: tmp });
    setWorkspacePauseAtomicSync({ durationMs: 60_000 }, { cwd: tmp, homeDir: tmp });
    const opts = { cwd: tmp, homeDir: tmp, safetyGuards: 'on', persistState: true, recordLedger: false };

    const cross = runPreToolUseHook(
      { session_id: 's1', cwd: tmp, tool_name: 'Bash', tool_input: { command: 'git checkout -- foo && cat .env' } },
      opts
    );
    assert.equal(cross.exitCode, 2);
    assert.equal(cross.verdict?.detectorId, 'DET-02');

    const grepGlob = runPreToolUseHook(
      { session_id: 's1', cwd: tmp, tool_name: 'Grep', tool_input: { pattern: 'KEY', glob: '.env' } },
      opts
    );
    assert.equal(grepGlob.exitCode, 2);

    const cmds = [
      'rm -rf C:/tmp/../src',
      'rm -rf $TMPDIR/../src',
      'env -iS "rm -rf src"',
      'echo ok & echo hi; `rm -rf src`'
    ];
    for (const command of cmds) {
      const res = runPreToolUseHook({ session_id: 's1', cwd: tmp, tool_name: 'Bash', tool_input: { command } }, opts);
      assert.equal(res.exitCode, 2, `Expected deny for: ${command}`);
    }

    const manyItems = Array.from({ length: 34 }, (_, i) => `item${i}`).join(' ') + ' src';
    const forRes = runPreToolUseHook(
      {
        session_id: 's1',
        cwd: tmp,
        tool_name: 'Bash',
        tool_input: { command: `for d in ${manyItems}; do rm -rf "$d"; done` }
      },
      { ...opts, mode: 'strict' }
    );
    assert.equal(forRes.exitCode, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI flags, init preset preservation, global uninstall shim, HTTP abort, and zero-DB merge safety', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-r5-cli-'));
  const ws = path.join(tmp, 'ws');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  try {
    const out1 = makeCap();
    const err1 = makeCap();
    const badScope = await runCli(['allow', 'DET-01', '--scope', '--cwd', ws, '--home', home], {
      stdout: out1.stream,
      stderr: err1.stream
    });
    assert.equal(badScope, 1);

    const out2 = makeCap();
    const err2 = makeCap();
    const dashRf = await runCli(['allow', 'DET-01', '--scope', '-rf', '--json=false', '--cwd', ws, '--home', home], {
      stdout: out2.stream,
      stderr: err2.stream
    });
    assert.equal(dashRf, 0, err2.read());
    assert.match(out2.read(), /scope=-rf/);

    fs.writeFileSync(path.join(ws, '.burnoff.yaml'), 'preset: all\n', 'utf8');
    clearBurnoffPolicyCache();
    await runCli(['init', '--client', 'claude', '--cwd', ws, '--home', home], {
      stdout: makeCap().stream,
      stderr: makeCap().stream
    });
    clearBurnoffPolicyCache();
    assert.equal(loadBurnoffPolicy(ws).preset, 'all');

    initBurnoff({ cwd: ws, homeDir: home, client: 'antigravity', useShim: true });
    const localShim = path.join(ws, '.burnoff', 'hook-shim.mjs');
    fs.mkdirSync(path.dirname(localShim), { recursive: true });
    fs.writeFileSync(localShim, '// local', 'utf8');
    uninstallBurnoff({ cwd: ws, homeDir: home, client: 'antigravity', global: true });
    assert.equal(fs.existsSync(localShim), true);

    const srv = new BurnoffHttpHookServer({
      cwd: ws,
      homeDir: home,
      port: 0,
      idleTimeoutMs: 0,
      authToken: 'test-token-123'
    });
    await srv.listen();
    try {
      assert.equal(srv.server.headersTimeout, 10_000);
      assert.equal(srv.server.requestTimeout, 15_000);
      await new Promise((resolve) => {
        const req = http.request({
          host: '127.0.0.1',
          port: srv.boundPort,
          path: '/hook/pre',
          method: 'POST',
          headers: {
            Authorization: `Bearer ${srv.authToken}`,
            'Content-Type': 'application/json',
            'Content-Length': '500'
          }
        });
        req.on('error', () => resolve());
        req.write('{"partial":');
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 30);
      });
    } finally {
      await srv.close();
    }

    const zeroDb = { ok: true, steps: [{ idx: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 }] };
    assert.equal(validateAntigravityDbCounters(zeroDb).valid, false);
    const merged = mergeAntigravitySessionSources({
      dbResult: zeroDb,
      transcriptParsed: { steps: [{ stepIndex: 0, inputTokens: 500, cacheReadTokens: 100, outputTokens: 50 }] }
    });
    assert.equal(merged.steps[0].inputTokens, 500);
  } finally {
    clearBurnoffPolicyCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
