import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPreToolUseHook } from '../src/guards/pre-tool-engine.mjs';
import { runPostToolUseHook } from '../src/guards/post-tool-engine.mjs';
import { runUserPromptSubmitHook } from '../src/guards/prompt-guard.mjs';
import { DEFAULT_POLICY } from '../src/config/policy.mjs';
import { RULE_REGISTRY } from '../src/config/rule-registry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'hook-events');
const SNAPSHOT_PATH = path.join(FIXTURE_DIR, 'golden-snapshot.json');
const SUITE_FILES = [
  'pre-safety.json',
  'pre-read-clamp.json',
  'pre-loops-and-edits.json',
  'post-tool.json',
  'user-prompt.json'
];
const FIXED_NOW_MS = Date.parse('2026-11-15T12:00:00.000Z');

function buildLargeCodeFile(linesCount = 2600) {
  const lines = [];
  for (let i = 1; i <= linesCount; i += 1) {
    lines.push(`export function fn_${i}(value) { return value + ${i}; } // deterministic sample line`);
  }
  return lines.join('\n') + '\n';
}

function buildLargeMarkdownFile(linesCount = 900) {
  const lines = ['# Architecture Guide', ''];
  for (let i = 1; i <= linesCount; i += 1) {
    lines.push(`## Section ${i}\nDetails for section ${i} covering deterministic bounded-read behavior.`);
  }
  return lines.join('\n') + '\n';
}

function buildHugePostOutput() {
  const lines = ['Starting test run...'];
  for (let i = 1; i <= 700; i += 1) {
    lines.push(`ok ${i} - unit check ${i} completed with deterministic payload padding 0123456789abcdef`);
  }
  lines.push('AssertionError: expected 42 to equal 43');
  return lines.join('\n') + '\n';
}

function buildPytestVerboseOutput() {
  const lines = ['============================= test session starts ============================='];
  for (let i = 1; i <= 30; i += 1) {
    lines.push(`tests/test_suite.py::test_case_${i} PASSED [ ${Math.round((i / 30) * 100)}%]`);
  }
  lines.push('============================== 30 passed in 0.42s ===============================');
  return lines.join('\n') + '\n';
}

function buildTwentySixCodeLines() {
  const lines = [];
  for (let i = 1; i <= 26; i += 1) {
    lines.push(`  const item${i} = computeValue(${i});`);
  }
  return lines.join('\n');
}

function createFixtureWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'burnoff-golden-'));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(cwd, 'src', 'auth'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'src', 'billing'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'test'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'db', 'migrations'), { recursive: true });
  fs.mkdirSync(path.join(cwd, '.github', 'workflows'), { recursive: true });

  const smallFile = path.join(cwd, 'src', 'small.mjs');
  const mediumFile = path.join(cwd, 'src', 'medium.mjs');
  const largeFile = path.join(cwd, 'src', 'large.mjs');
  const hugeFile = path.join(cwd, 'huge.log');
  const markdownFile = path.join(cwd, 'docs', 'guide.md');
  const testFile = path.join(cwd, 'test', 'sample.test.mjs');
  const appFile = path.join(cwd, 'src', 'app.mjs');
  const otherFile = path.join(cwd, 'src', 'other.mjs');
  const mixedIndentFile = path.join(cwd, 'src', 'mixed.mjs');
  const imageFile = path.join(cwd, 'assets', 'diagram.png');
  const pdfFile = path.join(cwd, 'docs', 'spec.pdf');

  fs.writeFileSync(smallFile, 'export const small = 1;\n', 'utf8');
  fs.writeFileSync(mediumFile, buildLargeCodeFile(260), 'utf8');
  const largeContent = buildLargeCodeFile(2600);
  fs.writeFileSync(largeFile, largeContent, 'utf8');
  const hugeChunk = '2026-11-15T12:00:00Z INFO worker=1 status=ok deterministic log line padding\n';
  fs.writeFileSync(hugeFile, hugeChunk.repeat(Math.ceil(8_600_000 / hugeChunk.length)).slice(0, 8_600_000), 'utf8');
  fs.writeFileSync(markdownFile, buildLargeMarkdownFile(900), 'utf8');
  fs.writeFileSync(testFile, "test('works', () => { assert.equal(1, 1); });\n", 'utf8');
  fs.writeFileSync(appFile, 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(otherFile, 'export const b = 1;\n', 'utf8');
  fs.writeFileSync(mixedIndentFile, 'function f() {\n\tconst x = 1;\n  const y = 2;\n  return x + y;\n}\n', 'utf8');
  fs.writeFileSync(imageFile, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  fs.writeFileSync(pdfFile, '%PDF-1.4\n1 0 obj\n<<>>\nendobj\n', 'utf8');
  fs.writeFileSync(path.join(cwd, 'src', 'auth', 'login.mjs'), 'export const auth = 1;\n', 'utf8');
  fs.writeFileSync(path.join(cwd, 'src', 'billing', 'invoice.mjs'), 'export const inv = 1;\n', 'utf8');

  const placeholders = {
    __CWD__: cwd,
    __HOME__: homeDir,
    __SMALL_FILE__: smallFile,
    __MEDIUM_FILE__: mediumFile,
    __LARGE_FILE__: largeFile,
    __HUGE_FILE__: hugeFile,
    __MARKDOWN_FILE__: markdownFile,
    __TEST_FILE__: testFile,
    __APP_FILE__: appFile,
    __OTHER_FILE__: otherFile,
    __MIXED_INDENT_FILE__: mixedIndentFile,
    __IMAGE_FILE__: imageFile,
    __PDF_FILE__: pdfFile,
    __LARGE_WRITE_PAYLOAD__: largeContent,
    __HUGE_POST_OUTPUT__: buildHugePostOutput(),
    __PYTEST_VERBOSE_OUTPUT__: buildPytestVerboseOutput(),
    __TWENTY_SIX_CODE_LINES__: buildTwentySixCodeLines()
  };

  return { root, homeDir, cwd, placeholders };
}

function expandPlaceholders(value, placeholders) {
  if (typeof value === 'string') {
    let out = value;
    for (const [token, replacement] of Object.entries(placeholders)) {
      if (out.includes(token)) {
        out = out.split(token).join(replacement);
      }
    }
    return out;
  }
  if (Array.isArray(value)) {
    return value.map((item) => expandPlaceholders(item, placeholders));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = expandPlaceholders(val, placeholders);
    }
    return out;
  }
  return value;
}

function mergePolicy(override = null) {
  if (!override || typeof override !== 'object') return undefined;
  return {
    ...DEFAULT_POLICY,
    ...override,
    guards: { ...DEFAULT_POLICY.guards, ...(override.guards || {}) },
    readClamp: { ...DEFAULT_POLICY.readClamp, ...(override.readClamp || {}) },
    postTool: { ...DEFAULT_POLICY.postTool, ...(override.postTool || {}) }
  };
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildPathNormalizers(cwd, homeDir) {
  const variants = (absPath, tag) => {
    const fwd = absPath.replace(/\\/g, '/');
    const back = absPath.replace(/\//g, '\\');
    const dblBack = back.replace(/\\/g, '\\\\');
    const list = [dblBack, back, fwd, absPath];
    return list.map((v) => ({ re: new RegExp(escapeRegExp(v), 'gi'), tag }));
  };
  return [...variants(homeDir, '<HOME>'), ...variants(cwd, '<CWD>')];
}

function normalizeString(text, normalizers) {
  let out = String(text);
  for (const { re, tag } of normalizers) {
    out = out.replace(re, tag);
  }
  out = out.replace(/<(HOME|CWD)>([^\s"'`]*)/g, (_, tag, rest) => `<${tag}>${rest.replace(/\\/g, '/')}`);
  out = out.replace(/(\.burnoff\/state\/)[0-9a-f]{8,64}(\/|$)/gi, '$1<WS_HASH>$2');
  out = out.replace(/(\.burnoff\/artifacts\/[^\s"'/]+\/)[0-9a-f]{8,64}(\.[a-z0-9]+)/gi, '$1<ARTIFACT_HASH>$2');
  return out;
}

function normalizeValue(value, normalizers) {
  if (typeof value === 'string') return normalizeString(value, normalizers);
  if (Array.isArray(value)) return value.map((item) => normalizeValue(item, normalizers));
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) {
      out[key] = normalizeValue(value[key], normalizers);
    }
    return out;
  }
  return value;
}

function normalizeHookResult(res, normalizers) {
  let parsedStdout = null;
  if (res?.stdout) {
    try {
      parsedStdout = JSON.parse(res.stdout);
    } catch (_err) {
      parsedStdout = res.stdout;
    }
  }
  const out = {
    exitCode: res?.exitCode ?? 0,
    stderr: normalizeValue(res?.stderr || '', normalizers),
    stdout: normalizeValue(parsedStdout, normalizers),
    verdict: normalizeValue(res?.verdict ?? null, normalizers)
  };
  if (res?.detectorId) out.detectorId = res.detectorId;
  if (res?.subType) out.subType = res.subType;
  return out;
}

function invokeStepHook(step, event, hookOptions) {
  const origDateNow = Date.now;
  Date.now = () => hookOptions.nowMs;
  try {
    if (step.hook === 'PreToolUse') return runPreToolUseHook(event, hookOptions);
    if (step.hook === 'PostToolUse' || step.hook === 'PostToolUseFailure') {
      return runPostToolUseHook(event, hookOptions);
    }
    if (step.hook === 'UserPromptSubmit') return runUserPromptSubmitHook(event, hookOptions);
    throw new Error(`Unsupported golden hook type: ${step.hook}`);
  } finally {
    Date.now = origDateNow;
  }
}

function runScenario(scenario) {
  const ws = createFixtureWorkspace();
  const normalizers = buildPathNormalizers(ws.cwd, ws.homeDir);
  const policy = mergePolicy(scenario.policy);
  try {
    const steps = [];
    for (const step of scenario.steps) {
      const event = expandPlaceholders(step.event, ws.placeholders);
      const extraOpts = expandPlaceholders(step.options || {}, ws.placeholders);
      const nowMs = FIXED_NOW_MS + Number(step.stepOffsetMs || 0);
      const hookOptions = {
        cwd: ws.cwd,
        homeDir: ws.homeDir,
        persistState: true,
        nowMs,
        enableFts5CliCompression: false,
        ...(policy ? { policy } : {}),
        ...extraOpts
      };
      const res = invokeStepHook(step, event, hookOptions);
      steps.push({ id: step.id, hook: step.hook, result: normalizeHookResult(res, normalizers) });
    }
    return { id: scenario.id, client: scenario.client, steps };
  } finally {
    fs.rmSync(ws.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function runAllGoldenSuites() {
  const suites = {};
  let totalSteps = 0;
  const clients = new Set();
  for (const fileName of SUITE_FILES) {
    const raw = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, fileName), 'utf8'));
    const scenarios = [];
    for (const scenario of raw.scenarios) {
      clients.add(scenario.client);
      const executed = runScenario(scenario);
      totalSteps += executed.steps.length;
      scenarios.push(executed);
    }
    suites[raw.suite] = scenarios;
  }
  return { suites, totalSteps, clients: [...clients].sort() };
}

function collectTriggeredDetectors(suites) {
  const triggered = new Set();
  const collectText = (text) => {
    for (const m of String(text || '').matchAll(/\bDET-\d{2}\b/g)) {
      triggered.add(m[0]);
    }
  };
  for (const scenarios of Object.values(suites)) {
    for (const scenario of scenarios) {
      for (const step of scenario.steps) {
        const r = step.result;
        if (r.detectorId) triggered.add(r.detectorId);
        if (r.verdict?.detectorId) triggered.add(r.verdict.detectorId);
        for (const id of r.verdict?.detectorIds || []) triggered.add(id);
        if (r.verdict?.hugeFileFastClamp) triggered.add('DET-11');
        if (String(r.verdict?.reason || '').includes('pricing cliff')) triggered.add('DET-12');
        collectText(r.stderr);
        collectText(r.verdict?.reason);
        collectText(r.verdict?.additionalContext);
        collectText(JSON.stringify(r.stdout || ''));
      }
    }
  }
  return triggered;
}

test('golden verdict corpus covers >=150 events, both clients, and all DET-* rules', () => {
  const { suites, totalSteps, clients } = runAllGoldenSuites();
  assert.ok(totalSteps >= 150, `Expected >= 150 golden events, got ${totalSteps}`);
  assert.deepEqual(clients, ['antigravity', 'claude-code']);

  const triggered = collectTriggeredDetectors(suites);
  const expectedDetectors = Object.keys(RULE_REGISTRY).filter((id) => id.startsWith('DET-'));
  const missing = expectedDetectors.filter((id) => !triggered.has(id));
  assert.deepEqual(missing, [], `Missing DET-* rule coverage in golden corpus: ${missing.join(', ')}`);

  if (process.env.UPDATE_GOLDEN === '1') {
    fs.writeFileSync(SNAPSHOT_PATH, JSON.stringify(suites, null, 2) + '\n', 'utf8');
  } else {
    assert.ok(fs.existsSync(SNAPSHOT_PATH), 'Missing golden-snapshot.json; run with UPDATE_GOLDEN=1 to generate.');
    const expected = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
    assert.deepEqual(suites, expected);
  }
});
