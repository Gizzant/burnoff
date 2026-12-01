# Contributing to Burnoff

Thank you for helping improve Burnoff (`burnoff`)!

## Release Cadence & Tag Integrity

- **On-demand releases:** Releases ship on demand once verified changes are ready and CI, `npm run release:check` (version parity, ESLint ratchet, filename hygiene, `tsc` typecheck, `docs/RULES.md` sync, CHANGELOG entry, and golden verdict snapshot), and cross-OS `npm pack` verification pass.
- **No git tag rewrites:** Once a release tag (for example `v2.1.0`) is pushed or published to npm, it is **immutable**. Never delete, force-move, or re-point a published git tag (`git tag -f` / `git push --force`). Always advance to the next version number.

## Pull Request Discipline

- **Protected `main` workflow:** Land changes through pull requests with green CI checks.
- **600-line soft cap:** Keep PR diffs under **600 changed lines** outside fixtures and generated files (`test/fixtures/`, `docs/RULES.md`, `lint-baseline.json`, `CHANGELOG.md`). CI emits a warning annotation when a PR exceeds 600 non-generated lines.

## Local Development & Verification

- **Node.js:** `>=20.19.0` (`>=22.13.0` recommended for built-in `node:sqlite` FTS5).
- **Zero runtime dependencies:** `package.json` keeps `"dependencies": {}`. Use only Node built-in modules in shipped code (`bin/`, `hooks/`, `src/`, `scripts/`).
- **Run full test suite:**
  ```bash
  npm test
  ```
- **Verify packed npm tarball before publishing:**
  ```bash
  npm pack --dry-run
  ```
