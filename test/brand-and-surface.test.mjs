import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildClaudeHooksConfig, buildClaudePluginHooksManifest } from '../src/cli/init.mjs';
import { recordSavingsReceipt } from '../src/storage/ledger.mjs';
import { setWorkspacePauseAtomicSync } from '../src/guards/snooze.mjs';
import { renderBurnoffStatusLine } from '../scripts/burnoff-statusline.mjs';
import { RULE_LIST } from '../src/config/rule-registry.mjs';
import { renderRulesMarkdown } from '../scripts/generate-rules-doc.mjs';
import { renderTestedVersionsMarkdown } from '../scripts/generate-tested-versions.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('zero legacy brand strings across shipped files', () => {
  const legacyRegex = new RegExp(
    [
      'ctx' + 'top',
      'high' + 'beam',
      'attention[-_]' + 'horizon',
      'ga-visual' + 'izer-v2',
      'pro_' + 'license',
      'ah-status' + 'line',
      '\\bHB' + '-(?:CFG|MCP|SEC)-',
      '\\ba' + 'gy',
      'default' + '_api:',
      'phase0' + '_'
    ].join('|'),
    'i'
  );

  const hits = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(mjs|json|ya?ml|md)$/i.test(entry.name)) {
        const text = fs.readFileSync(full, 'utf8');
        if (legacyRegex.test(text)) hits.push(path.relative(REPO_ROOT, full));
      }
    }
  };

  for (const sub of ['bin', 'hooks', 'src', '.github', 'test', '.claude-plugin', 'commands', 'scripts']) {
    walk(path.join(REPO_ROOT, sub));
  }
  for (const rootFile of ['package.json', 'README.md', 'docs/CLAUDE_CODE_PLUGIN.md', 'docs/DESIGN_PARTNER_INTAKE.md']) {
    const p = path.join(REPO_ROOT, rootFile);
    if (fs.existsSync(p) && legacyRegex.test(fs.readFileSync(p, 'utf8'))) {
      hits.push(rootFile);
    }
  }

  assert.deepEqual(hits, [], `Unexpected legacy brand leaks: ${hits.join(', ')}`);
});

test('package.json has 0 runtime dependencies and clean ESM surface', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'burnoff');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.license, 'MIT');
  assert.deepEqual(pkg.dependencies || {}, {});
  assert.equal(pkg.bin?.burnoff, 'bin/burnoff.mjs');
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('hooks/*.mjs'));
  assert.ok(pkg.files.includes('.claude-plugin/'));
  assert.ok(pkg.files.includes('commands/'));
  assert.equal(pkg.files.includes('scripts/'), false);
  assert.ok(pkg.files.includes('scripts/burnoff-statusline.mjs'));
  assert.ok(pkg.files.includes('.github/workflows/burnoff-startup-lint.yml'));
  assert.ok(pkg.files.includes('docs/CLAUDE_CODE_PLUGIN.md'));
  assert.ok(pkg.files.includes('docs/DESIGN_PARTNER_INTAKE.md'));
  assert.equal(pkg.files.includes('hooks/'), false);
  assert.ok(pkg.files.includes('hooks/hooks.json'), 'plugin hook manifest must ship in the npm package');

  const hooksJsonPath = path.join(REPO_ROOT, 'hooks', 'hooks.json');
  const disk = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
  const commands = Object.values(disk.hooks || {})
    .flat()
    .flatMap((group) => group.hooks || [])
    .map((h) => String(h.command || ''));
  assert.equal(commands.length, 8);
  for (const command of commands) {
    assert.ok(
      command.includes('${CLAUDE_PLUGIN_ROOT}/hooks/'),
      `hooks.json command must resolve via CLAUDE_PLUGIN_ROOT: ${command}`
    );
  }
});

test('hook wiring covers tool, session, model-switch, and prompt events', () => {
  const defaultConfig = buildClaudeHooksConfig();
  assert.deepEqual(Object.keys(defaultConfig).sort(), [
    'PermissionDenied',
    'PostToolUse',
    'PostToolUseFailure',
    'PreCompact',
    'PreToolUse',
    'SessionStart',
    'Stop',
    'SubagentStop'
  ]);

  const optionalConfig = buildClaudeHooksConfig({ includeAllOptionalHooks: true });
  assert.deepEqual(Object.keys(optionalConfig).sort(), [
    'PermissionDenied',
    'PostModelSwitch',
    'PostToolUse',
    'PostToolUseFailure',
    'PreCompact',
    'PreModelSwitch',
    'PreSkillShellCommand',
    'PreToolUse',
    'SessionStart',
    'Stop',
    'SubagentStop',
    'UserPromptSubmit'
  ]);
  const postMatcher = defaultConfig.PostToolUse?.[0]?.matcher || '';
  assert.equal(/\bGrep\b|\bGlob\b/.test(postMatcher), false, 'POST_TOOL_MATCHER should exclude Grep|Glob');

  const hooksJsonPath = path.join(REPO_ROOT, 'hooks', 'hooks.json');
  if (fs.existsSync(hooksJsonPath)) {
    const disk = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
    const expectedManifest = buildClaudePluginHooksManifest();
    assert.deepEqual(disk, expectedManifest, 'hooks/hooks.json must match buildClaudePluginHooksManifest()');
    assert.deepEqual(Object.keys(disk.hooks || {}).sort(), [
      'PermissionDenied',
      'PostToolUse',
      'PostToolUseFailure',
      'PreCompact',
      'PreToolUse',
      'SessionStart',
      'Stop',
      'SubagentStop'
    ]);
    for (const eventName of Object.keys(expectedManifest.hooks)) {
      const genMatchers = (expectedManifest.hooks[eventName] || []).map((g) => g.matcher ?? null);
      const diskMatchers = (disk.hooks?.[eventName] || []).map((g) => g.matcher ?? null);
      assert.deepEqual(diskMatchers, genMatchers, `hooks manifest matcher drift for ${eventName}`);
    }
    assert.equal(
      /\bGrep\b|\bGlob\b/.test(disk.hooks?.PostToolUse?.[0]?.matcher || ''),
      false,
      'hooks manifest PostToolUse matcher should exclude Grep|Glob'
    );
  }
});

test('GitHub workflow uses SHA-pinned actions and least-privilege permissions', () => {
  const wfPath = path.join(REPO_ROOT, '.github', 'workflows', 'burnoff-pr-gate.yml');
  const yml = fs.readFileSync(wfPath, 'utf8');
  assert.match(yml, /^permissions:\s*\r?\n\s+contents:\s+read/m);
  assert.match(yml, /\.burnoff-ci\//);
  const { version } = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const escapedVersion = version.replace(/\./g, '\\.');
  assert.match(
    yml,
    new RegExp(
      `cd "\\$BURNOFF_CLI_DIR" && npm install --prefix "\\$BURNOFF_CLI_DIR" --no-save --no-audit --no-fund --ignore-scripts burnoff@${escapedVersion}`
    )
  );
  assert.match(yml, /"\$BURNOFF_BIN" pr-cost/);
  assert.match(yml, /"\$BURNOFF_BIN" ci-gate --input \.burnoff-ci\/pr-cost\.json/);

  const usesMatches = [...yml.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1]);
  assert.ok(usesMatches.length >= 4, 'Expected SHA-pinned workflow actions');
  for (const ref of usesMatches) {
    assert.match(ref, /@[0-9a-f]{40}$/i, `Action must be pinned to 40-char SHA: ${ref}`);
  }
});

test('Turn-0 CI lint workflow, Claude plugin manifest, statusline, and intake docs stay clean', () => {
  const lintWf = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'burnoff-startup-lint.yml'), 'utf8');
  assert.match(lintWf, /^permissions:\s*\r?\n\s+contents:\s+read/m);
  assert.match(lintWf, /audit --startup --ci --github-annotations/);
  for (const ref of [...lintWf.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1])) {
    assert.match(ref, /@[0-9a-f]{40}$/i, `Action must be pinned to 40-char SHA: ${ref}`);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.equal(pluginJson.name, 'burnoff');
  assert.equal(pluginJson.version, pkg.version);
  assert.equal(pluginJson.license, 'MIT');

  const cmdDoc = fs.readFileSync(path.join(REPO_ROOT, 'commands', 'burnoff.md'), 'utf8');
  assert.match(cmdDoc, /allow-once/);
  assert.match(cmdDoc, /audit --startup --ci/);

  const pluginDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'CLAUDE_CODE_PLUGIN.md'), 'utf8');
  assert.match(pluginDoc, /burnoff-statusline\.mjs/);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'docs', 'DESIGN_PARTNER_INTAKE.md')), true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-statusline-'));
  try {
    const emptyLine = renderBurnoffStatusLine({}, { cwd: tmpDir, homeDir: tmpDir });
    assert.match(emptyLine, /^\[COACH\] burnoff \| 7d saved: 0 tok \| guards: 0$/);

    recordSavingsReceipt(
      {
        sessionId: 'sl-sess',
        cwd: tmpDir,
        category: 'BOUNDED_READ_ENFORCED',
        savedTokens: 14200,
        savedUSD: 0.042
      },
      { cwd: tmpDir, homeDir: tmpDir }
    );
    recordSavingsReceipt(
      {
        sessionId: 'sl-sess',
        cwd: tmpDir,
        category: 'RING0_VIOLATION_BLOCKED',
        savedTokens: 0,
        savedUSD: 0
      },
      { cwd: tmpDir, homeDir: tmpDir }
    );
    const activeLine = renderBurnoffStatusLine(
      { context_window: { used_percentage: 38 }, cost: { total_cost_usd: 0.12 } },
      { cwd: tmpDir, homeDir: tmpDir }
    );
    // Suppresses <$0.10 clutter
    assert.match(activeLine, /7d saved: 14\.2k tok \|/);
    assert.equal(/\(\$0\.04\)/.test(activeLine), false);
    assert.match(activeLine, /guards: 2/);
    assert.match(activeLine, /ctx: 38%/);
    assert.match(activeLine, /sess: \$0\.12/);

    // Once >=$0.10 saved, displays USD + PAUSED Nm when workspace pause is active
    recordSavingsReceipt(
      {
        sessionId: 'sl-sess',
        cwd: tmpDir,
        category: 'BOUNDED_READ_ENFORCED',
        savedTokens: 20000,
        savedUSD: 0.1
      },
      { cwd: tmpDir, homeDir: tmpDir }
    );
    const nowMs = Date.now();
    setWorkspacePauseAtomicSync({ durationMs: 15 * 60 * 1000, nowMs }, { cwd: tmpDir, homeDir: tmpDir });
    const pausedLine = renderBurnoffStatusLine({}, { cwd: tmpDir, homeDir: tmpDir, nowMs });
    assert.match(pausedLine, /7d saved: 34\.2k tok \(\$0\.14\)/);
    assert.match(pausedLine, /\| PAUSED 15m$/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Release script parity check and PR gate trusted-CLI execution stay enforced', async () => {
  const { verifyReleaseParity } = await import('../scripts/release.mjs');
  const parity = verifyReleaseParity(REPO_ROOT);
  assert.equal(parity.ok, true, `Release parity failed: ${parity.errors.join('; ')}`);

  const prGateYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'burnoff-pr-gate.yml'), 'utf8');
  const startupLintYml = fs.readFileSync(
    path.join(REPO_ROOT, '.github', 'workflows', 'burnoff-startup-lint.yml'),
    'utf8'
  );
  const outsideInstallRe =
    /cd "\$BURNOFF_CLI_DIR" && npm install --prefix "\$BURNOFF_CLI_DIR" --no-save --no-audit --no-fund --ignore-scripts burnoff@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/;
  for (const [name, yml] of [
    ['burnoff-pr-gate.yml', prGateYml],
    ['burnoff-startup-lint.yml', startupLintYml]
  ]) {
    assert.doesNotMatch(yml, /if \[ -f bin\/burnoff\.mjs \]/, `${name} must not run PR-head bin/burnoff.mjs`);
    assert.doesNotMatch(yml, /npx -y burnoff@/, `${name} must not use npx -y burnoff@ inside repo checkout`);
    assert.match(yml, /BURNOFF_CLI_DIR="\$RUNNER_TEMP\/burnoff-cli"/, `${name} must install into $RUNNER_TEMP`);
    assert.match(yml, outsideInstallRe, `${name} must install pinned burnoff from outside the checkout`);
    assert.match(
      yml,
      /echo "BURNOFF_BIN=\$BURNOFF_CLI_DIR\/node_modules\/\.bin\/burnoff" >> "\$GITHUB_ENV"/,
      `${name} must export BURNOFF_BIN`
    );
  }
  assert.match(prGateYml, /"\$BURNOFF_BIN" pr-cost/);
  assert.match(prGateYml, /"\$BURNOFF_BIN" ci-gate/);
  assert.match(prGateYml, /git archive "\$BASE_REF" packages\/burnoff-usage-fetch/);
  assert.match(startupLintYml, /"\$BURNOFF_BIN" audit --startup --ci/);

  const relSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'release.mjs'), 'utf8');
  assert.match(relSrc, /verifyReleaseQualityGates/);
  assert.match(relSrc, /lint:ratchet/);
  assert.match(relSrc, /lint:filenames/);
  assert.match(relSrc, /typecheck/);
  assert.match(relSrc, /generate-rules-doc\.mjs/);
  assert.match(relSrc, /golden-verdicts\.test\.mjs/);
});

test('BUG-37: release.mjs verifies per-version endpoint + gitHead and fails closed', async () => {
  const { fetchPublishedVersionMeta, verifyPublishedOnNpm } = await import('../scripts/release.mjs');
  const expectedSha = '7ecadf8844c961702f4e95c84274d2ddbe58ea05';

  // 1. Retries 404s on the per-version endpoint until matching version + gitHead arrive
  let seenUrls = [];
  let calls = 0;
  const retryingFetch = async (url, init) => {
    seenUrls.push({ url, cacheControl: init?.headers?.['cache-control'] });
    calls += 1;
    if (calls < 3) {
      return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ version: '2.1.3', gitHead: expectedSha })
    };
  };
  const verified = await verifyPublishedOnNpm('2.1.3', expectedSha, {
    maxAttempts: 5,
    intervalMs: 1,
    sleepImpl: async () => {},
    fetchImpl: retryingFetch
  });
  assert.equal(verified.ok, true);
  assert.equal(verified.reason, 'VERIFIED');
  assert.equal(verified.attempts, 3);
  assert.equal(verified.gitHead, expectedSha);
  assert.equal(seenUrls[0].url, 'https://registry.npmjs.org/burnoff/2.1.3');
  assert.equal(seenUrls[0].cacheControl, 'no-cache');

  // 2. Fails fast on gitHead mismatch (stale/wrong commit already on npm)
  const mismatch = await verifyPublishedOnNpm('2.1.3', expectedSha, {
    maxAttempts: 5,
    intervalMs: 1,
    sleepImpl: async () => {},
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ version: '2.1.3', gitHead: '0000000000000000000000000000000000000000' })
    })
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'GIT_HEAD_MISMATCH');
  assert.equal(mismatch.attempts, 1);

  // 3. Fails fast when gitHead is missing from registry metadata
  const missingHead = await verifyPublishedOnNpm('2.1.3', expectedSha, {
    maxAttempts: 5,
    intervalMs: 1,
    sleepImpl: async () => {},
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ version: '2.1.3' })
    })
  });
  assert.equal(missingHead.ok, false);
  assert.equal(missingHead.reason, 'GIT_HEAD_MISSING');
  assert.equal(missingHead.attempts, 1);

  // 4. Fails closed with VERIFICATION_TIMEOUT after exhausting retries
  const timedOut = await verifyPublishedOnNpm('2.1.3', expectedSha, {
    maxAttempts: 3,
    intervalMs: 1,
    sleepImpl: async () => {},
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) })
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.reason, 'VERIFICATION_TIMEOUT');
  assert.equal(timedOut.attempts, 3);

  // 5. fetchPublishedVersionMeta handles network errors cleanly without throwing
  const netErr = await fetchPublishedVersionMeta('2.1.3', {
    fetchImpl: async () => {
      throw new Error('ECONNRESET');
    }
  });
  assert.equal(netErr.ok, false);
  assert.match(netErr.error, /ECONNRESET/);

  // 6. Release script fails closed before tagging (no warning-and-continue path)
  const releaseSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'release.mjs'), 'utf8');
  assert.equal(/Release warning:/.test(releaseSrc), false);
  assert.match(releaseSrc, /if \(!verification\.ok\) \{[\s\S]*?process\.exit\(1\);/);
});

test('CLI commands, rule registry table, and relative markdown links stay in sync', () => {
  const readmePath = path.join(REPO_ROOT, 'README.md');
  const readme = fs.readFileSync(readmePath, 'utf8');
  const binSrc = fs.readFileSync(path.join(REPO_ROOT, 'bin', 'burnoff.mjs'), 'utf8');
  const commands = [...binSrc.matchAll(/case '([^']+)':/g)].map((m) => m[1]);
  assert.ok(commands.length >= 10);
  for (const cmd of commands) {
    assert.equal(readme.includes(cmd), true, `README.md must document CLI subcommand: ${cmd}`);
  }

  const rulesDocPath = path.join(REPO_ROOT, 'docs', 'RULES.md');
  const rulesDoc = fs.readFileSync(rulesDocPath, 'utf8');
  for (const entry of RULE_LIST) {
    assert.equal(rulesDoc.includes(`| ${entry.id} |`), true, `docs/RULES.md missing rule ${entry.id}`);
  }
  assert.equal(rulesDoc, renderRulesMarkdown(), 'docs/RULES.md drifted from RULE_LIST');
  assert.equal(
    readme.includes(renderTestedVersionsMarkdown()),
    true,
    'README.md tested-versions table drifted from test/fixtures/transcripts/manifest.json'
  );

  const retiredPositioningRe = /\bRing-0\b|fail-closed|firewall|hard[\s-]block/i;
  for (const relDoc of ['README.md', 'SECURITY.md', 'SPONSORS.md', 'docs/launch/LAUNCH_KIT.md']) {
    const content = fs.readFileSync(path.join(REPO_ROOT, relDoc), 'utf8');
    const match = content.match(retiredPositioningRe);
    assert.equal(match, null, `${relDoc} must not use retired positioning term: ${match?.[0]}`);
  }

  for (const docPath of [readmePath, rulesDocPath]) {
    const body = fs.readFileSync(docPath, 'utf8');
    const dir = path.dirname(docPath);
    for (const m of body.matchAll(/\[[^\]]+\]\(([^)#\s]+)(?:#[^)]+)?\)/g)) {
      const target = m[1];
      if (!target || /^(?:https?:|mailto:)/i.test(target)) continue;
      assert.equal(fs.existsSync(path.resolve(dir, target)), true, `Broken link in ${docPath}: ${target}`);
    }
  }
});
