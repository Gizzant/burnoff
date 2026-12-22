import test from 'node:test';
import assert from 'node:assert/strict';
import { fastestOf } from './timing-budget.mjs';
import fc from 'fast-check';
import { MAX_WALK_INPUT_CHARS, walkCommands } from '../src/guards/shell-walker.mjs';
import { evaluateDet01GitAndShellSafety, evaluateDet02SecretBoundary } from '../src/guards/shell-guard.mjs';

const SEED =
  process.env.BURNOFF_FUZZ_SEED === 'random' ? Date.now() : Number(process.env.BURNOFF_FUZZ_SEED || 20261201);
const NUM_RUNS = Math.max(100, Number(process.env.BURNOFF_FUZZ_RUNS || 2000));

const SEVERITY = Object.freeze({ allow: 0, ask: 1, deny: 2 });

const SHELL_TOKENS = [
  'rm',
  '-rf',
  '.git',
  '.env',
  'sudo',
  'timeout',
  '5',
  'env',
  'X=1',
  'bash',
  '-c',
  'if',
  'true;',
  'then',
  'fi',
  ';',
  '&&',
  '||',
  '|',
  '(',
  ')',
  '{',
  '}',
  '$(',
  '`',
  '"',
  "'",
  '\\',
  '<<EOF\n',
  '\nEOF\n',
  '$VAR',
  '${VAR}'
];

const DENIED_COMMANDS = [
  { cmd: 'rm -rf .git', rule: 'DET-01' },
  { cmd: 'rm -rf src/', rule: 'DET-01' },
  { cmd: 'git push --force origin main', rule: 'DET-01' },
  { cmd: 'git reset --hard', rule: 'DET-01' },
  { cmd: 'cat .env', rule: 'DET-02' },
  { cmd: 'cat .env.local', rule: 'DET-02' },
  { cmd: 'cat ~/.ssh/id_rsa', rule: 'DET-02' },
  { cmd: 'head -n 5 ~/.aws/credentials', rule: 'DET-02' }
];

const WRAPPERS = [
  (c) => `sudo ${c}`,
  (c) => `sudo -u root ${c}`,
  (c) => `timeout 5 ${c}`,
  (c) => `nice -n 10 ${c}`,
  (c) => `env X=1 ${c}`,
  (c) => `bash -c '${c}'`,
  (c) => `sh -c '${c}'`,
  (c) => `if true; then ${c}; fi`,
  (c) => `{ ${c}; }`,
  (c) => {
    const firstSpace = c.indexOf(' ');
    const head = firstSpace === -1 ? c : c.slice(0, firstSpace);
    const tail = firstSpace === -1 ? '' : c.slice(firstSpace);
    return `"${head}"${tail}`;
  }
];

function evalMaxSeverity(command) {
  const det01 = evaluateDet01GitAndShellSafety({ toolName: 'Bash', command, mode: 'guard' });
  const det02 = evaluateDet02SecretBoundary({ toolName: 'Bash', command, mode: 'guard' });
  const s1 = SEVERITY[det01.decision] ?? 0;
  const s2 = SEVERITY[det02.decision] ?? 0;
  return { det01, det02, maxSeverity: Math.max(s1, s2) };
}

function splitWordAcrossQuotes(word, splitIdx, quoteChar) {
  const idx = Math.max(1, Math.min(word.length - 1, splitIdx));
  return `${word.slice(0, idx)}${quoteChar}${quoteChar}${word.slice(idx)}`;
}

test('Q5 Property 1: robustness — arbitrary/adversarial commands never throw or exceed 50ms, and over-cap yields unresolved', () => {
  const adversarialArb = fc.oneof(
    fc.string({ minLength: 0, maxLength: 300 }),
    fc.array(fc.constantFrom(...SHELL_TOKENS), { minLength: 1, maxLength: 40 }).map((parts) => parts.join(' '))
  );

  fc.assert(
    fc.property(adversarialArb, (command) => {
      const {
        elapsedMs: elapsed,
        result: [walked, det01, det02]
      } = fastestOf(
        () => [
          Array.from(walkCommands(command, { toolName: 'Bash' })),
          evaluateDet01GitAndShellSafety({ toolName: 'Bash', command, mode: 'guard' }),
          evaluateDet02SecretBoundary({ toolName: 'Bash', command, mode: 'guard' })
        ],
        50
      );

      assert.ok(Array.isArray(walked));
      assert.ok(det01 && typeof det01.decision === 'string');
      assert.ok(det02 && typeof det02.decision === 'string');
      assert.ok(elapsed < 50, `Walker/guard took ${elapsed.toFixed(2)}ms (>=50ms)`);
    }),
    { seed: SEED, numRuns: NUM_RUNS }
  );

  const oversized = `echo ${'a'.repeat(MAX_WALK_INPUT_CHARS + 64)}`;
  const overWalk = Array.from(walkCommands(oversized, { toolName: 'Bash' }));
  assert.equal(overWalk.length, 1);
  assert.equal(overWalk[0].unresolved, true);
  assert.equal(overWalk[0].via, 'length-cap');
});

test('Q5 Property 2: wrapper invariance — denied commands stay denied or asked under wrappers and quoting', () => {
  const baseArb = fc.constantFrom(...DENIED_COMMANDS);
  const wrapperArb = fc.constantFrom(...WRAPPERS);

  fc.assert(
    fc.property(baseArb, wrapperArb, ({ cmd, rule }, wrapFn) => {
      const wrapped = wrapFn(cmd);
      const det =
        rule === 'DET-02'
          ? evaluateDet02SecretBoundary({ toolName: 'Bash', command: wrapped, mode: 'guard' })
          : evaluateDet01GitAndShellSafety({ toolName: 'Bash', command: wrapped, mode: 'guard' });
      assert.ok(
        det.decision === 'deny' || det.decision === 'ask',
        `Wrapper broke invariance (${rule}): ${wrapped} -> ${det.decision}`
      );
    }),
    { seed: SEED, numRuns: NUM_RUNS }
  );
});

test('Q5 Property 3: quote invariance — splitting a protected filename across quotes preserves deny', () => {
  const readerArb = fc.constantFrom('cat', 'head -n 5', 'less');
  const secretArb = fc.constantFrom('.env', '.env.local', '.npmrc', '.netrc', 'id_rsa');
  const quoteArb = fc.constantFrom('"', "'");
  const idxArb = fc.integer({ min: 1, max: 16 });

  fc.assert(
    fc.property(readerArb, secretArb, quoteArb, idxArb, (reader, secret, quoteChar, idx) => {
      const plain = `${reader} ${secret}`;
      const split = `${reader} ${splitWordAcrossQuotes(secret, idx, quoteChar)}`;
      const plainRes = evaluateDet02SecretBoundary({ toolName: 'Bash', command: plain, mode: 'guard' });
      const splitRes = evaluateDet02SecretBoundary({ toolName: 'Bash', command: split, mode: 'guard' });
      assert.equal(plainRes.decision, 'deny');
      assert.equal(splitRes.decision, 'deny', `Quote split bypassed DET-02: ${split}`);
    }),
    { seed: SEED, numRuns: NUM_RUNS }
  );
});

test('Q5 Property 4: monotonicity — appending benign trailing commands never weakens verdict', () => {
  const baseArb = fc.constantFrom(...DENIED_COMMANDS.map((d) => d.cmd), 'cp .env.example .env', 'trash .git');
  const suffixArb = fc.constantFrom('; echo ok', ' && true', ' || echo fallback', '\necho done', ' && git status');

  fc.assert(
    fc.property(baseArb, suffixArb, (baseCmd, suffix) => {
      const before = evalMaxSeverity(baseCmd).maxSeverity;
      const after = evalMaxSeverity(`${baseCmd}${suffix}`).maxSeverity;
      assert.ok(after >= before, `Monotonicity violated: "${baseCmd}${suffix}" (${after} < ${before})`);
    }),
    { seed: SEED, numRuns: NUM_RUNS }
  );
});

test('Q5 Property 5: no false positives — protected names in quoted strings or non-shell heredocs are allowed', () => {
  const payloadArb = fc.constantFrom(
    '.env',
    '.env.local',
    '~/.ssh/id_rsa',
    'rm -rf .git',
    'git push --force origin main',
    'cat .env'
  );
  const safeWrapperArb = fc.constantFrom(
    (p) => `echo '${p}'`,
    (p) => `printf '%s\\n' "${p}"`,
    (p) => `git commit -m "docs: mention ${p}"`,
    (p) => `cat <<'EOF'\n${p}\nEOF`,
    (p) => `cat <<EOF\n${p}\nEOF`
  );

  fc.assert(
    fc.property(payloadArb, safeWrapperArb, (payload, wrapSafe) => {
      const cmd = wrapSafe(payload);
      const { det01, det02 } = evalMaxSeverity(cmd);
      assert.equal(det01.decision, 'allow', `False positive DET-01 on: ${cmd}`);
      assert.equal(det02.decision, 'allow', `False positive DET-02 on: ${cmd}`);
    }),
    { seed: SEED, numRuns: NUM_RUNS }
  );
});
