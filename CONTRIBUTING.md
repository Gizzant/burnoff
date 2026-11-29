# Contributing to Burnoff

Thank you for helping improve Burnoff (`burnoff`)!

## Release Cadence & Tag Integrity

- **Weekly release train:** Planned releases ship on a predictable weekly cadence (patch/minor releases batched after CI + cross-OS `npm pack` verification), rather than rapid multi-version churn. Emergency Ring-0 security fixes may still ship out-of-band as patch releases.
- **No git tag rewrites:** Once a release tag (for example `v2.1.0`) is pushed or published to npm, it is **immutable**. Never delete, force-move, or re-point a published git tag (`git tag -f` / `git push --force`). Always advance to the next version number.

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
