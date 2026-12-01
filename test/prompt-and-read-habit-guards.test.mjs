import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { runPostToolUseHook } from '../src/guards/post-tool-engine.mjs';
import { runUserPromptSubmitHook } from '../src/guards/prompt-guard.mjs';
import { runSessionLifecycleHook } from '../src/guards/session-hook.mjs';
import { renderBurnoffStatusLine } from '../scripts/burnoff-statusline.mjs';
import { detectRuleContradictions, auditRulesFiles } from '../src/cli/startup-audit.mjs';
import { attributeUncachedTokens } from '../src/config/uncached-attribution.mjs';
import { formatAuditReport } from '../src/cli/audit.mjs';
import { evaluatePrefixIntegrity } from '../src/guards/prefix-guard.mjs';
import { evaluateShieldReadGuard, trimRequestedRangeAgainstIntervals } from '../src/guards/read-clamp.mjs';
import { evaluateDet07CommandOutputGuard } from '../src/guards/rules/det-07-stdout-flood.mjs';
import { evaluateDet08EditIntegrityGuard } from '../src/guards/rules/det-08-test-integrity.mjs';
import { evaluateDet10FullFileRewriteGuard } from '../src/guards/rules/det-10-full-rewrite.mjs';

function makeTmpDir(prefix = 'burnoff-p6-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeLines(count, fn) {
  return Array.from({ length: count }, (_, i) => fn(i)).join('\n');
}

test('Phase 6: UserPromptSubmit coaches DET-13, DET-14, DET-17, BO-TTL-01, BO-MOD-02, and DET-04 retry cues', () => {
  const dir = makeTmpDir('burnoff-p6-prompt-');
  try {
    const coachOpts = { cwd: dir, homeDir: dir, policy: { guards: { mode: 'coach' } } };

    // 0. Rank 4: DET-13 / DET-14 / DET-17 stay silent under default guard mode
    const pasted = makeLines(30, (i) => `  const val_${i} = ${i};`);
    const quietDet13 = runUserPromptSubmitHook(
      {
        session_id: 'p6-prompt-quiet',
        cwd: dir,
        prompt: `Please fix the indentation and sort imports:\n\`\`\`ts\n${pasted}\n\`\`\``
      },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(quietDet13.detectorIds.includes('DET-13'), false);

    // 1. DET-13: pasted code + format-only intent (coach mode)
    const det13 = runUserPromptSubmitHook(
      {
        session_id: 'p6-prompt-13',
        cwd: dir,
        prompt: `Please fix the indentation and sort imports:\n\`\`\`ts\n${pasted}\n\`\`\``
      },
      coachOpts
    );
    assert.ok(det13.detectorIds.includes('DET-13'));

    // 2. DET-14: >=4 micro-prompts <=15 words in 120s (coach mode)
    const sid = 'p6-prompt-14';
    const baseTs = 1_700_000_000_000;
    for (let i = 0; i < 3; i += 1) {
      const early = runUserPromptSubmitHook(
        { session_id: sid, cwd: dir, prompt: `make button step ${i}`, timestamp: baseTs + i * 5000 },
        coachOpts
      );
      assert.equal(early.detectorIds.includes('DET-14'), false);
    }
    const fourth = runUserPromptSubmitHook(
      { session_id: sid, cwd: dir, prompt: 'now round the corners', timestamp: baseTs + 20_000 },
      coachOpts
    );
    assert.ok(fourth.detectorIds.includes('DET-14'));

    // 3. DET-17 + BO-TTL-01 + BO-MOD-02
    const sidTtl = 'p6-prompt-ttl';
    runUserPromptSubmitHook(
      {
        session_id: sidTtl,
        cwd: dir,
        model: 'claude-opus-4-6',
        effort: 'high',
        prompt: 'Inspect src/billing/tax.ts first',
        timestamp: baseTs
      },
      coachOpts
    );
    const coldSwitch = runUserPromptSubmitHook(
      {
        session_id: sidTtl,
        cwd: dir,
        model: 'claude-haiku-4-5',
        effort: 'low',
        prompt: 'Refactor the billing pipeline',
        timestamp: baseTs + 420_000
      },
      coachOpts
    );
    assert.ok(coldSwitch.detectorIds.includes('BO-TTL-01'));
    assert.ok(coldSwitch.detectorIds.includes('BO-MOD-02'));
    assert.ok(coldSwitch.detectorIds.includes('DET-17'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 6: Read firewall clamps lockfiles, denies minified bundles, and dedups unchanged re-reads', () => {
  const dir = makeTmpDir('burnoff-p6-read-');
  try {
    const pkgLock = path.join(dir, 'package-lock.json');
    fs.writeFileSync(
      pkgLock,
      JSON.stringify(
        {
          name: 'app',
          lockfileVersion: 3,
          packages: Object.fromEntries(
            Array.from({ length: 450 }, (_, i) => [
              `node_modules/pkg-${i}`,
              { version: `1.${i}.0`, integrity: `sha512-${'x'.repeat(40)}` }
            ])
          )
        },
        null,
        2
      )
    );
    const bundle = path.join(dir, 'dist', 'app.min.js');
    fs.mkdirSync(path.dirname(bundle), { recursive: true });
    fs.writeFileSync(
      bundle,
      makeLines(3, (i) => `!function(){${'var a=1,b=2;function c(d){return d*a+b}'.repeat(1500)}}();/*${i}*/`)
    );

    const lockVerdict = evaluateShieldReadGuard({
      sessionId: 'p6-lock',
      cwd: dir,
      homeDir: dir,
      filePath: pkgLock,
      recordLedger: false
    });
    assert.equal(lockVerdict.action, 'clamp');
    assert.equal(lockVerdict.detectorId, 'DET-06');
    assert.ok(lockVerdict.clampLimit <= 80);

    const bundleVerdict = evaluateShieldReadGuard({
      sessionId: 'p6-bundle',
      cwd: dir,
      homeDir: dir,
      filePath: bundle,
      recordLedger: false
    });
    assert.equal(bundleVerdict.action, 'deny');
    assert.equal(bundleVerdict.detectorId, 'DET-06');

    // Backward-compatibility check on 3-arg trim vs opt-in detectFullCover
    assert.equal(trimRequestedRangeAgainstIntervals(1, 200, [[1, 300]]).status, 'none');
    assert.equal(
      trimRequestedRangeAgainstIntervals(1, 200, [[1, 300]], { detectFullCover: true }).status,
      'fully_covered'
    );

    // Full unchanged re-read dedup via PreToolUse
    const authFile = path.join(dir, 'src', 'auth.ts');
    fs.mkdirSync(path.dirname(authFile), { recursive: true });
    fs.writeFileSync(
      authFile,
      makeLines(300, (i) => `export const line_${i} = ${i};`)
    );
    const first = runPreToolUseHook(
      { session_id: 'p6-reread', cwd: dir, tool_name: 'Read', tool_input: { file_path: authFile } },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(first.stdout, '');
    const second = runPreToolUseHook(
      { session_id: 'p6-reread', cwd: dir, tool_name: 'Read', tool_input: { file_path: authFile } },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(second.verdict?.detectorId, 'DET-06');
    assert.equal(second.verdict?.subType, 'UNCHANGED_REREAD_DEDUP');
    assert.ok(second.verdict?.updatedInput?.limit <= 15);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 6: DET-07, DET-08 elision/shrinkage, and DET-10 full-file Write regurgitation guards', () => {
  const dir = makeTmpDir('burnoff-p6-d7810-');
  try {
    // DET-07 traversal & lockfile cat bypass
    assert.equal(
      evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: 'ls -laR src', cwd: dir }).triggered,
      true
    );
    assert.equal(evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: 'tree', cwd: dir }).triggered, true);
    assert.equal(
      evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: 'find / -name "*.ts"', cwd: dir }).triggered,
      true
    );
    fs.writeFileSync(
      path.join(dir, 'Cargo.lock'),
      makeLines(300, (i) => `name = "pkg-${i}"`)
    );
    assert.equal(
      evaluateDet07CommandOutputGuard({ toolName: 'Bash', command: 'cat Cargo.lock', cwd: dir }).triggered,
      true
    );

    // DET-08 elision placeholder & destructive shrinkage
    const origSrc = makeLines(200, (i) => `export const fn_${i} = () => ${i};`);
    const targetSrc = path.join(dir, 'src', 'pay.ts');
    fs.mkdirSync(path.dirname(targetSrc), { recursive: true });
    fs.writeFileSync(targetSrc, origSrc);
    const elisionComment = ['//', '...', 'existing', 'code', '...'].join(' ');
    const det08 = evaluateDet08EditIntegrityGuard({
      toolName: 'Edit',
      filePath: targetSrc,
      cwd: dir,
      toolInput: {
        file_path: targetSrc,
        old_string: origSrc,
        new_string: `export function keep() {\n  ${elisionComment}\n  return 1;\n}`
      }
    });
    assert.equal(det08.triggered, true);
    assert.equal(det08.decision, 'ask');

    // DET-10 full-file Write regurgitation
    const bigFile = path.join(dir, 'src', 'big.ts');
    const bigLines = Array.from({ length: 260 }, (_, i) => `export const b_${i} = ${i};`);
    fs.writeFileSync(bigFile, bigLines.join('\n'));
    const nextBig = [...bigLines];
    nextBig[100] = 'export const b_100 = 999;';
    const det10 = evaluateDet10FullFileRewriteGuard({
      toolName: 'Write',
      filePath: bigFile,
      cwd: dir,
      toolInput: { file_path: bigFile, content: nextBig.join('\n') }
    });
    assert.equal(det10.triggered, true);
    assert.equal(det10.detectorId, 'DET-10');
    assert.equal(det10.decision, 'ask');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 6: PreToolUse DET-05 swarm scope, DET-20 dup cold read, DET-15, DET-17, DET-18, DET-19, BO-MOD-01/02, BO-MCP-11', () => {
  const dir = makeTmpDir('burnoff-p6-pre-');
  try {
    // 1. DET-05 overlapping target + general-purpose swarm & DET-20 duplicate cold reads
    const coreA = path.join(dir, 'src', 'core', 'a.ts');
    fs.mkdirSync(path.dirname(coreA), { recursive: true });
    fs.writeFileSync(
      coreA,
      makeLines(40, (i) => `export const a_${i} = ${i};`)
    );

    const spawn1 = runPreToolUseHook(
      { session_id: 'p6-swarm', cwd: dir, tool_name: 'Task', tool_input: { prompt: 'Check src/core/a.ts' } },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(spawn1.verdict?.detectorId, undefined);
    const spawn2 = runPreToolUseHook(
      { session_id: 'p6-swarm', cwd: dir, tool_name: 'Task', tool_input: { prompt: 'Review src/core/a.ts' } },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(spawn2.verdict?.detectorId, 'DET-05');
    assert.equal(spawn2.verdict?.subType, 'REDUNDANT_SWARM_SCOPE');

    runPreToolUseHook(
      { session_id: 'p6-swarm', agent_id: 'agent-1', cwd: dir, tool_name: 'Read', tool_input: { file_path: coreA } },
      { cwd: dir, homeDir: dir }
    );
    const dupRead = runPreToolUseHook(
      { session_id: 'p6-swarm', agent_id: 'agent-2', cwd: dir, tool_name: 'Read', tool_input: { file_path: coreA } },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(dupRead.verdict?.detectorId, 'DET-20');
    assert.equal(dupRead.verdict?.subType, 'DUPLICATE_COLD_READ');

    // 2. BO-MOD-02 non-blocking advisory on CLAUDE.md + .mcp.json edits
    const claudeMd = path.join(dir, 'CLAUDE.md');
    fs.writeFileSync(claudeMd, '# Rules\n');
    const ruleEdit = runPreToolUseHook(
      {
        session_id: 'p6-rules',
        cwd: dir,
        tool_name: 'Edit',
        tool_input: { file_path: claudeMd, old_string: '# Rules', new_string: '# Rules\n- Be brief' }
      },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(ruleEdit.exitCode, 0);
    assert.equal(ruleEdit.verdict?.detectorId, 'BO-MOD-02');
    assert.equal(ruleEdit.verdict?.decision, 'allow');

    // 3. BO-MOD-01 trivial edit streak on Opus max effort & DET-17 blind multi-file refactor ask
    for (let i = 1; i <= 3; i += 1) {
      const tf = path.join(dir, 'src', `t${i}.ts`);
      fs.writeFileSync(tf, `export const v${i} = 1;\n`);
      const res = runPreToolUseHook(
        {
          session_id: 'p6-opus',
          cwd: dir,
          model: 'claude-opus-4-6',
          effort: 'max',
          tool_name: 'Edit',
          tool_input: { file_path: tf, old_string: `v${i} = 1`, new_string: `v${i} = 2` }
        },
        { cwd: dir, homeDir: dir }
      );
      if (i === 3) {
        assert.ok(JSON.stringify(res.verdict).includes('BO-MOD-01'));
      }
    }

    runUserPromptSubmitHook(
      { session_id: 'p6-d17', cwd: dir, prompt: 'Refactor the billing pipeline' },
      { cwd: dir, homeDir: dir, policy: { guards: { mode: 'coach' } } }
    );
    const b1 = path.join(dir, 'src', 'b1.ts');
    const b2 = path.join(dir, 'src', 'b2.ts');
    fs.writeFileSync(b1, 'export const a = 1;\n');
    fs.writeFileSync(b2, 'export const b = 1;\n');
    const e1 = runPreToolUseHook(
      {
        session_id: 'p6-d17',
        cwd: dir,
        tool_name: 'Edit',
        tool_input: { file_path: b1, old_string: 'a = 1', new_string: 'a = 2' }
      },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(e1.verdict?.decision, 'allow');
    const e2 = runPreToolUseHook(
      {
        session_id: 'p6-d17',
        cwd: dir,
        tool_name: 'Edit',
        tool_input: { file_path: b2, old_string: 'b = 1', new_string: 'b = 2' }
      },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(e2.verdict?.detectorId, 'DET-17');
    assert.equal(e2.verdict?.decision, 'ask');

    // 4. DET-18 vision read & BO-MCP-11 idle MCP & DET-19 post-commit
    const imgPath = path.join(dir, 'ui.png');
    fs.writeFileSync(imgPath, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(1_200_000, 1)]));
    const imgRes = runPreToolUseHook(
      { session_id: 'p6-img', cwd: dir, tool_name: 'Read', tool_input: { file_path: imgPath } },
      { cwd: dir, homeDir: dir }
    );
    assert.ok((imgRes.verdict?.reason || '').includes('DET-18'));

    const mcpServers = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`s${i}`, { command: 'node' }]));
    fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers }));
    let mcpHit = null;
    for (let t = 1; t <= 5; t += 1) {
      mcpHit = runPreToolUseHook(
        { session_id: 'p6-mcp', cwd: dir, tool_name: 'Bash', tool_input: { command: `echo ${t}` } },
        { cwd: dir, homeDir: dir }
      );
    }
    assert.ok((mcpHit?.stdout || '').includes('BO-MCP-11'));

    runPostToolUseHook(
      {
        session_id: 'p6-commit',
        cwd: dir,
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m "feat"' },
        tool_response: { stdout: '[main 123] feat', exit_code: 0 }
      },
      { cwd: dir, homeDir: dir, persistState: true }
    );
    const modNew = path.join(dir, 'src', 'reports', 'out.ts');
    fs.mkdirSync(path.dirname(modNew), { recursive: true });
    fs.writeFileSync(modNew, 'export const x = 1;\n');
    const postCommitEdit = runPreToolUseHook(
      {
        session_id: 'p6-commit',
        cwd: dir,
        tool_name: 'Write',
        tool_input: { file_path: modNew, content: 'export const x = 2;\n' }
      },
      { cwd: dir, homeDir: dir }
    );
    assert.ok((postCommitEdit.stdout || '').includes('DET-19'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 6: PostToolUse WebFetch <=4000 tok budget, BO-FMT-01 formatter coach, BO-CFG-12 contradictions, PreCompact, statusline & attribution', () => {
  const dir = makeTmpDir('burnoff-p6-phase2-');
  try {
    // 1. WebFetch <= 4,000 tok budget even on prose containing Error keywords
    let docs = '';
    for (let i = 0; docs.length < 100_000; i += 1) {
      docs += `\n## fetchItem${i}(id)\nThrows NotFoundError or ValidationError if missing.\n`;
    }
    const wfRes = runPostToolUseHook(
      {
        session_id: 'p6-wf',
        cwd: dir,
        tool_name: 'WebFetch',
        tool_input: { url: 'https://docs.example.com' },
        tool_response: { result: docs, code: 200 }
      },
      { cwd: dir, homeDir: dir, persistState: true }
    );
    assert.ok(wfRes.sanitized.finalTokens <= 4000);
    assert.ok(wfRes.sanitized.offloaded);

    // 2. BO-FMT-01 mixed indentation after Edit
    const messyFile = path.join(dir, 'src', 'messy.ts');
    fs.mkdirSync(path.dirname(messyFile), { recursive: true });
    fs.writeFileSync(messyFile, 'function a() {\n\t  return 1;\n}\n');
    const fmtRes = runPostToolUseHook(
      {
        session_id: 'p6-fmt',
        cwd: dir,
        tool_name: 'Edit',
        tool_input: { file_path: messyFile, old_string: '1', new_string: '2' },
        tool_response: { success: true }
      },
      { cwd: dir, homeDir: dir, persistState: true }
    );
    assert.ok((fmtRes.stdout || '').includes('BO-FMT-01'));
    assert.ok((fmtRes.stdout || '').includes('prettier'));

    // 3. BO-CFG-12 contradictions + SessionStart + PreCompact BO-TTL-02
    const mdPath = path.join(dir, 'CLAUDE.md');
    fs.writeFileSync(mdPath, '# Rules\n- Always use tabs for indentation.\n- NEVER use tabs for indentation.\n');
    const contradictions = detectRuleContradictions(fs.readFileSync(mdPath, 'utf8'), mdPath);
    assert.equal(contradictions.length, 1);
    assert.equal(auditRulesFiles([mdPath]).status, 'warn');

    const startRes = runSessionLifecycleHook(
      { hook_event_name: 'SessionStart', session_id: 'p6-sess', cwd: dir, source: 'startup' },
      { cwd: dir, homeDir: dir }
    );
    assert.ok((startRes.stdout || '').includes('BO-CFG-12'));

    const warmCompact = runSessionLifecycleHook(
      { hook_event_name: 'PreCompact', session_id: 'p6-sess-warm', cwd: dir },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(warmCompact.stdout, '');

    const coldCompact = runSessionLifecycleHook(
      { hook_event_name: 'PreCompact', session_id: 'p6-sess', cwd: dir, cacheCold: true },
      { cwd: dir, homeDir: dir }
    );
    assert.ok((coldCompact.stdout || '').includes('BO-TTL-02'));

    // 4. Statusline baseline stays clean without session_id and shows ttl/hint when snapshot exists
    const baseLine = renderBurnoffStatusLine({}, { cwd: dir, homeDir: dir });
    assert.equal(baseLine.includes('ttl:'), false);
    runPostToolUseHook(
      {
        session_id: 'p6-status',
        cwd: dir,
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m "chore: checkpoint"' },
        tool_response: { stdout: '[main abc] checkpoint', exit_code: 0 }
      },
      { cwd: dir, homeDir: dir, persistState: true }
    );
    const badgeLine = renderBurnoffStatusLine(
      { session_id: 'p6-status', cwd: dir, context_window: { used_percentage: 25, total_input_tokens: 40000 } },
      { cwd: dir, homeDir: dir }
    );
    assert.ok(badgeLine.includes('ttl:'));
    assert.ok(badgeLine.includes('hint: /clear'));

    // 5. Attribution effort switch + truncationKind + routerPingPong
    const effortAttr = attributeUncachedTokens([
      {
        conv: 'e1',
        idx: 1,
        model: 'claude-opus-4-6',
        effort: 'high',
        start: 0,
        end: 10,
        uncachedTokens: 1000,
        cachedTokens: 60000
      },
      {
        conv: 'e1',
        idx: 2,
        model: 'claude-opus-4-6',
        effort: 'low',
        start: 30,
        end: 40,
        uncachedTokens: 1000,
        cacheWrite5mTokens: 61000,
        cachedTokens: 0
      }
    ]);
    assert.equal(effortAttr.buckets.model_or_effort_switch.calls, 1);

    const pingPongAttr = attributeUncachedTokens([
      { conv: 'pp', idx: 1, model: 'claude-opus-4-6', start: 0, end: 10, uncachedTokens: 1000, cachedTokens: 120000 },
      {
        conv: 'pp',
        idx: 2,
        model: 'claude-haiku-4-5',
        start: 20,
        end: 25,
        uncachedTokens: 1000,
        cacheWrite5mTokens: 121000,
        cachedTokens: 0
      },
      { conv: 'pp', idx: 3, model: 'claude-opus-4-6', start: 40, end: 50, uncachedTokens: 1000, cachedTokens: 122000 }
    ]);
    assert.ok(pingPongAttr.providerQuirks.router_ping_pong.events >= 1);

    const sliceAttr = attributeUncachedTokens([
      { conv: 'sl', idx: 1, model: 'claude-sonnet-4-6', start: 0, end: 10, uncachedTokens: 1000, cachedTokens: 60000 },
      {
        conv: 'sl',
        idx: 2,
        model: 'claude-sonnet-4-6',
        start: 30,
        end: 40,
        uncachedTokens: 1000,
        cacheWrite5mTokens: 52000,
        cachedTokens: 0
      }
    ]);
    assert.equal(sliceAttr.buckets.unexplained_prefix_reset.examples[0].truncationKind, 'front_slice');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 6: prefix-guard detects MCP mutation, A->B->A ping-pong, BO-PFX-01 slicing, and TTL tier persistence', () => {
  const dir = makeTmpDir('burnoff-p6-prefix-');
  try {
    // 1. MCP config mutation via .mcp.json fingerprint
    fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { a: { command: 'node' } } }));
    const mcpT1 = runUserPromptSubmitHook(
      { session_id: 'p6-mcp-mut', cwd: dir, prompt: 'Turn 1', timestamp: 1_700_000_000_000 },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(mcpT1.detectorIds.includes('BO-MOD-02'), false);
    fs.writeFileSync(
      path.join(dir, '.mcp.json'),
      JSON.stringify({ mcpServers: { a: { command: 'node' }, b: { command: 'node' } } })
    );
    const mcpT2 = runUserPromptSubmitHook(
      { session_id: 'p6-mcp-mut', cwd: dir, prompt: 'Turn 2', timestamp: 1_700_000_020_000 },
      { cwd: dir, homeDir: dir }
    );
    assert.ok(mcpT2.detectorIds.includes('BO-MOD-02'));

    // 2. A -> B -> A model router ping-pong via PreToolUse
    const p1 = runPreToolUseHook(
      {
        session_id: 'p6-pingpong',
        cwd: dir,
        model: 'claude-opus-4-6',
        tool_name: 'Bash',
        tool_input: { command: 'echo 1' }
      },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(p1.verdict?.detectorId, undefined);
    const p2 = runPreToolUseHook(
      {
        session_id: 'p6-pingpong',
        cwd: dir,
        model: 'claude-haiku-4-5',
        tool_name: 'Bash',
        tool_input: { command: 'echo 2' }
      },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(p2.verdict?.detectorId, 'BO-MOD-02');
    assert.equal(p2.verdict?.subType, 'MID_SESSION_MODEL_EFFORT_SWITCH');
    const p3 = runPreToolUseHook(
      {
        session_id: 'p6-pingpong',
        cwd: dir,
        model: 'claude-opus-4-6',
        tool_name: 'Bash',
        tool_input: { command: 'echo 3' }
      },
      { cwd: dir, homeDir: dir }
    );
    assert.equal(p3.verdict?.detectorId, 'BO-MOD-02');
    assert.equal(p3.verdict?.subType, 'MODEL_ROUTER_PING_PONG');

    // 3. BO-PFX-01 front-slice & mid-history mutation + negative controls (warm growth / idle expiry)
    runUserPromptSubmitHook(
      {
        session_id: 'p6-pfx-front',
        cwd: dir,
        prompt: 'Warm turn',
        timestamp: 1_700_000_000_000,
        usage: { cache_read_input_tokens: 55000, cache_creation_input_tokens: 3000, input_tokens: 1000 }
      },
      { cwd: dir, homeDir: dir }
    );
    const frontSlice = runUserPromptSubmitHook(
      {
        session_id: 'p6-pfx-front',
        cwd: dir,
        prompt: 'After slice',
        timestamp: 1_700_000_030_000,
        usage: { cache_read_input_tokens: 0, cache_creation_input_tokens: 52000, input_tokens: 1000 }
      },
      { cwd: dir, homeDir: dir }
    );
    assert.ok(frontSlice.detectorIds.includes('BO-PFX-01'));
    assert.match(frontSlice.stdout, /FRONT_SLICE|Front-Slice/i);

    runUserPromptSubmitHook(
      {
        session_id: 'p6-pfx-mid',
        cwd: dir,
        prompt: 'Warm turn',
        timestamp: 1_700_000_000_000,
        usage: { cache_read_input_tokens: 72000, cache_creation_input_tokens: 4500, input_tokens: 1500 }
      },
      { cwd: dir, homeDir: dir }
    );
    const midMut = runUserPromptSubmitHook(
      {
        session_id: 'p6-pfx-mid',
        cwd: dir,
        prompt: 'Mid drop',
        timestamp: 1_700_000_030_000,
        usage: { cache_read_input_tokens: 12000, cache_creation_input_tokens: 62500, input_tokens: 1500 }
      },
      { cwd: dir, homeDir: dir }
    );
    assert.ok(midMut.detectorIds.includes('BO-PFX-01'));
    assert.match(midMut.stdout, /12,000 tok/);

    const warmGrowth = evaluatePrefixIntegrity({
      event: {
        timestamp: 1_700_000_030_000,
        usage: { cache_read_input_tokens: 78000, cache_creation_input_tokens: 2000, input_tokens: 1200 }
      },
      prior: {
        promptCount: 1,
        lastTurnAtMs: 1_700_000_000_000,
        lastPromptTokens: 78000,
        lastCacheReadTokens: 72000
      },
      cwd: dir,
      homeDir: dir,
      nowMs: 1_700_000_030_000
    });
    assert.equal(warmGrowth.findings.length, 0);

    const idleExpired = evaluatePrefixIntegrity({
      event: {
        idle_ms: 400_000,
        usage: { cache_read_input_tokens: 0, cache_creation_input_tokens: 60000, input_tokens: 1200 }
      },
      prior: {
        promptCount: 1,
        lastTurnAtMs: 1_700_000_000_000,
        lastPromptTokens: 60000,
        lastCacheReadTokens: 55000
      },
      cwd: dir,
      homeDir: dir,
      effectiveTtlMs: 300_000,
      nowMs: 1_700_000_400_000
    });
    assert.equal(
      idleExpired.findings.some((f) => f.detectorId === 'BO-PFX-01'),
      false
    );

    // 4. cacheTtlTier persistence across UserPromptSubmit -> PreCompact -> statusline
    const T0 = 1_700_000_000_000;
    const T1 = T0 + 420_000;
    runUserPromptSubmitHook(
      { session_id: 'p6-ttl-1h', cwd: dir, cacheTtlTier: '1h', prompt: 'Turn 1', timestamp: T0 },
      { cwd: dir, homeDir: dir }
    );
    const compact1h = runSessionLifecycleHook(
      { hook_event_name: 'PreCompact', session_id: 'p6-ttl-1h', cwd: dir },
      { cwd: dir, homeDir: dir, nowMs: T1 }
    );
    assert.equal(compact1h.stdout, '');
    const sl1h = renderBurnoffStatusLine({ session_id: 'p6-ttl-1h', cwd: dir }, { cwd: dir, homeDir: dir, nowMs: T1 });
    assert.equal(/ttl:\s*COLD/i.test(sl1h), false);
    assert.match(sl1h, /ttl:\s*53m00s/);

    // 5. Attribution truncationSummary + formatAuditReport output
    const attrReport = attributeUncachedTokens([
      { conv: 'ar', idx: 1, model: 'claude-opus-4-6', start: 0, end: 10, uncachedTokens: 1000, cachedTokens: 80000 },
      {
        conv: 'ar',
        idx: 2,
        model: 'claude-haiku-4-5',
        start: 20,
        end: 25,
        uncachedTokens: 1000,
        cacheWrite5mTokens: 81000,
        cachedTokens: 0
      },
      { conv: 'ar', idx: 3, model: 'claude-opus-4-6', start: 40, end: 50, uncachedTokens: 1000, cachedTokens: 82000 },
      {
        conv: 'ar',
        idx: 4,
        model: 'claude-opus-4-6',
        start: 60,
        end: 70,
        uncachedTokens: 1000,
        cacheWrite5mTokens: 60000,
        cachedTokens: 12000
      }
    ]);
    assert.equal(attrReport.buckets.unexplained_prefix_reset.truncationSummary.mid_history_mutation.calls, 1);
    assert.match(attrReport.buckets.unexplained_prefix_reset.examples[0].diagnosis, /history truncated\/mutated/i);
    const formatted = formatAuditReport({
      totals: { sessions: 1, turns: 4, totalTokens: 300000, cacheHitPct: 75, estimatedCostUsd: 1.5 },
      ledger: { avoidedWriteUSD: 0, avoidedWriteTokens: 0 },
      uncachedAttribution: attrReport
    });
    assert.match(formatted, /router_ping_pong:/);
    assert.match(formatted, /history truncated\/mutated/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
