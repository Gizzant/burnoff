#!/usr/bin/env node
/**
 * @file scripts/release.mjs
 * Atomic Burnoff release orchestrator & version-pin verifier.
 *
 * Guarantees a git tag or `main` push can NEVER outrun npm publication:
 *   1. `--bump <X.Y.Z>`: Synchronizes all 8 version-pinned files in lockstep.
 *   2. `--check`: Verifies version-pin parity, plugin hooks manifest parity,
 *      and `CHANGELOG.md` section presence + heading uniqueness.
 *   3. `--dry-run`: Runs `--check`, verifies clean git index & unused tag,
 *      executes `npm test` and `npm pack --dry-run`.
 *   4. Default (`npm run release`): Runs full preflight, publishes to npm FIRST,
 *      verifies registry availability, creates annotated git tag `v<version>`,
 *      pushes `HEAD` + tag, and creates the GitHub Release from `CHANGELOG.md`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildClaudePluginHooksManifest } from '../src/cli/init.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const PINNED_FILES = Object.freeze([
  {
    relPath: 'package.json',
    check: (content, ver) => JSON.parse(content).version === ver,
    bump: (content, ver) => {
      const parsed = JSON.parse(content);
      parsed.version = ver;
      return JSON.stringify(parsed, null, 2) + '\n';
    }
  },
  {
    relPath: '.claude-plugin/plugin.json',
    check: (content, ver) => JSON.parse(content).version === ver,
    bump: (content, ver) => {
      const parsed = JSON.parse(content);
      parsed.version = ver;
      return JSON.stringify(parsed, null, 2) + '\n';
    }
  },
  {
    relPath: 'bin/burnoff.mjs',
    check: (content, ver) => content.includes(`return '${ver}';`),
    bump: (content, ver) =>
      content.replace(/return '\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?';/, `return '${ver}';`)
  },
  {
    relPath: '.github/workflows/burnoff-pr-gate.yml',
    check: (content, ver) => {
      const matches = [...content.matchAll(/burnoff@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/g)];
      return matches.length >= 2 && matches.every((m) => m[1] === ver);
    },
    bump: (content, ver) =>
      content.replace(/burnoff@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/g, `burnoff@${ver}`)
  },
  {
    relPath: '.github/workflows/burnoff-startup-lint.yml',
    check: (content, ver) => {
      const matches = [...content.matchAll(/burnoff@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/g)];
      return matches.length >= 1 && matches.every((m) => m[1] === ver);
    },
    bump: (content, ver) =>
      content.replace(/burnoff@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/g, `burnoff@${ver}`)
  },
  {
    relPath: 'README.md',
    check: (content, ver) => content.includes(`Burnoff (\`v${ver}\`)`),
    bump: (content, ver) =>
      content.replace(/Burnoff \(`v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?`\)/g, `Burnoff (\`v${ver}\`)`)
  },
  {
    relPath: 'commands/burnoff.md',
    check: (content, ver) => {
      const matches = [...content.matchAll(/burnoff@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/g)];
      return matches.length >= 1 && matches.every((m) => m[1] === ver);
    },
    bump: (content, ver) =>
      content.replace(/burnoff@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/g, `burnoff@${ver}`)
  },
  {
    relPath: 'docs/DESIGN_PARTNER_INTAKE.md',
    check: (content, ver) => {
      const matches = [...content.matchAll(/burnoff@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/g)];
      return matches.length >= 1 && matches.every((m) => m[1] === ver);
    },
    bump: (content, ver) =>
      content.replace(/burnoff@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/g, `burnoff@${ver}`)
  }
]);

export function extractChangelogSection(changelogText, version) {
  const escaped = String(version).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headerRe = new RegExp(`^## \\[${escaped}\\][^\\r\\n]*\\r?\\n`, 'm');
  const match = headerRe.exec(changelogText);
  if (!match) return null;
  const rest = changelogText.slice(match.index + match[0].length);
  const nextHeader = /^## \[/m.exec(rest);
  const body = (nextHeader ? rest.slice(0, nextHeader.index) : rest).trim();
  return body;
}

export function bumpVersionPins(repoRoot = REPO_ROOT, targetVersion) {
  const ver = String(targetVersion || '').trim();
  if (!SEMVER_RE.test(ver)) {
    throw new Error(`Invalid semver version: "${targetVersion}"`);
  }
  const updated = [];
  for (const spec of PINNED_FILES) {
    const abs = path.join(repoRoot, spec.relPath);
    const prev = fs.readFileSync(abs, 'utf8');
    const next = spec.bump(prev, ver).replace(/\r\n/g, '\n');
    if (next !== prev) {
      fs.writeFileSync(abs, next, 'utf8');
      updated.push(spec.relPath);
    }
  }
  return updated;
}

export function verifyReleaseParity(repoRoot = REPO_ROOT) {
  const errors = [];
  const pkgPath = path.join(repoRoot, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const version = String(pkg.version || '').trim();
  if (!SEMVER_RE.test(version)) {
    errors.push(`package.json version "${version}" is not valid semver`);
    return { ok: false, version, errors };
  }

  for (const spec of PINNED_FILES) {
    const abs = path.join(repoRoot, spec.relPath);
    if (!fs.existsSync(abs)) {
      errors.push(`Missing pinned file: ${spec.relPath}`);
      continue;
    }
    const content = fs.readFileSync(abs, 'utf8');
    if (!spec.check(content, version)) {
      errors.push(`Version pin drift in ${spec.relPath} (expected ${version})`);
    }
  }

  const hooksManifestPath = path.join(repoRoot, 'hooks', 'hooks.json');
  const expectedManifest = JSON.stringify(buildClaudePluginHooksManifest(), null, 2) + '\n';
  const actualManifest = fs.existsSync(hooksManifestPath)
    ? fs.readFileSync(hooksManifestPath, 'utf8').replace(/\r\n/g, '\n')
    : '';
  if (actualManifest !== expectedManifest) {
    errors.push('hooks/hooks.json is out of sync with buildClaudePluginHooksManifest()');
  }

  const changelogPath = path.join(repoRoot, 'CHANGELOG.md');
  const changelog = fs.existsSync(changelogPath) ? fs.readFileSync(changelogPath, 'utf8') : '';
  const section = extractChangelogSection(changelog, version);
  if (!section) {
    errors.push(`CHANGELOG.md is missing "## [${version}]" release section`);
  } else {
    const headings = [...section.matchAll(/^### ([^\r\n]+)/gm)].map((m) => m[1].trim());
    const seen = new Set();
    for (const h of headings) {
      if (seen.has(h)) {
        errors.push(`CHANGELOG.md [${version}] has duplicate "### ${h}" heading`);
      }
      seen.add(h);
    }
  }

  return { ok: errors.length === 0, version, section, errors };
}

function runCmd(bin, args, { cwd = REPO_ROOT, inherit = false } = {}) {
  const res = spawnSync(bin, args, {
    cwd,
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  if (res.error) throw res.error;
  return res;
}

function runNpm(args, { cwd = REPO_ROOT, inherit = false } = {}) {
  if (process.platform === 'win32') {
    return runCmd(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm', ...args], {
      cwd,
      inherit
    });
  }
  return runCmd('npm', args, { cwd, inherit });
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isPublishedOnNpm(version, cwd = REPO_ROOT) {
  const res = runNpm(['view', `burnoff@${version}`, 'version', '--json'], { cwd, inherit: false });
  if (res.status !== 0) return false;
  const out = String(res.stdout || '').trim().replace(/^"|"$/g, '');
  return out === version;
}

function runCli() {
  const argv = process.argv.slice(2);
  const bumpIdx = argv.indexOf('--bump');
  if (bumpIdx !== -1) {
    const target = argv[bumpIdx + 1];
    if (!target) {
      process.stderr.write('Usage: node scripts/release.mjs --bump <X.Y.Z>\n');
      process.exit(1);
    }
    const updated = bumpVersionPins(REPO_ROOT, target);
    process.stdout.write(
      `Updated version pins to ${target} (${updated.length} files): ${updated.join(', ') || 'already up to date'}\n`
    );
    process.exit(0);
  }

  const checkOnly = argv.includes('--check');
  const dryRun = argv.includes('--dry-run');
  let otp = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--otp=')) {
      otp = argv[i].slice('--otp='.length).trim();
    } else if (argv[i] === '--otp' && argv[i + 1]) {
      otp = String(argv[i + 1]).trim();
      i += 1;
    }
  }
  const parity = verifyReleaseParity(REPO_ROOT);
  if (!parity.ok) {
    for (const err of parity.errors) {
      process.stderr.write(`Release parity error: ${err}\n`);
    }
    process.exit(1);
  }
  if (checkOnly) {
    process.stdout.write(`Release parity OK for v${parity.version} (all 8 pins + hooks + CHANGELOG verified).\n`);
    process.exit(0);
  }

  const tag = `v${parity.version}`;
  const trackedStatus = runCmd('git', ['status', '--porcelain', '--untracked-files=no']);
  if (trackedStatus.status !== 0 || String(trackedStatus.stdout || '').trim() !== '') {
    process.stderr.write(
      `Release aborted: tracked working tree is dirty. Commit changes before releasing ${tag}.\n${trackedStatus.stdout || ''}`
    );
    process.exit(1);
  }

  const localTag = runCmd('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}`]);
  if (localTag.status === 0) {
    process.stderr.write(
      `Release aborted: git tag ${tag} already exists locally (tags are immutable per CONTRIBUTING.md).\n`
    );
    process.exit(1);
  }

  process.stdout.write(`[1/5] Running full test suite for ${tag}...\n`);
  if (runNpm(['test'], { inherit: true }).status !== 0) {
    process.stderr.write('Release aborted: npm test failed.\n');
    process.exit(1);
  }

  process.stdout.write(`[2/5] Verifying npm pack --dry-run...\n`);
  if (runNpm(['pack', '--dry-run'], { inherit: true }).status !== 0) {
    process.stderr.write('Release aborted: npm pack --dry-run failed.\n');
    process.exit(1);
  }

  if (dryRun) {
    process.stdout.write(`Release preflight OK for ${tag} [DRY RUN].\n`);
    process.exit(0);
  }

  // Publish to npm BEFORE creating/pushing git tag so origin/main never references an unpublished version.
  process.stdout.write(`[3/5] Publishing burnoff@${parity.version} to npm...\n`);
  if (isPublishedOnNpm(parity.version)) {
    process.stdout.write(`  burnoff@${parity.version} is already live on npm.\n`);
  } else {
    const publishArgs = otp ? ['publish', `--otp=${otp}`] : ['publish'];
    if (runNpm(publishArgs, { inherit: true }).status !== 0) {
      process.stderr.write(
        'Release aborted: npm publish failed (no git tag created and main was not pushed). Re-run with `npm run release -- --otp=<code>`.\n'
      );
      process.exit(1);
    }
    let verified = false;
    for (let attempt = 0; attempt < 10; attempt++) {
      if (isPublishedOnNpm(parity.version)) {
        verified = true;
        break;
      }
      sleepMs(2000);
    }
    if (!verified) {
      process.stderr.write(
        `Release warning: npm publish exited 0, waiting for registry propagation of burnoff@${parity.version}.\n`
      );
    }
  }

  process.stdout.write(`[4/5] Creating annotated tag ${tag} and pushing HEAD + tag to origin...\n`);
  if (runCmd('git', ['tag', '-a', tag, '-m', `Release ${tag}`], { inherit: true }).status !== 0) {
    process.stderr.write(`Release error: failed to create git tag ${tag}.\n`);
    process.exit(1);
  }
  if (runCmd('git', ['push', 'origin', 'HEAD:main', '--follow-tags'], { inherit: true }).status !== 0) {
    process.stderr.write(`Release error: failed to push main and ${tag} to origin.\n`);
    process.exit(1);
  }

  process.stdout.write(`[5/5] Creating GitHub Release ${tag}...\n`);
  const tmpNotes = path.join(os.tmpdir(), `burnoff-release-notes-${parity.version}.md`);
  try {
    fs.writeFileSync(tmpNotes, parity.section + '\n', 'utf8');
    const ghView = runCmd('gh', ['release', 'view', tag]);
    if (ghView.status !== 0) {
      const ghCreate = runCmd(
        'gh',
        ['release', 'create', tag, '--title', tag, '--notes-file', tmpNotes],
        { inherit: true }
      );
      if (ghCreate.status !== 0) {
        process.stderr.write(`Release error: gh release create ${tag} failed.\n`);
        process.exit(1);
      }
    }
  } finally {
    try {
      fs.unlinkSync(tmpNotes);
    } catch (err) {
      void err; // ignore: temp release notes cleanup best-effort
    }
  }

  process.stdout.write(`Released burnoff@${parity.version} (${tag}) across npm, git tag, and GitHub Releases.\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
