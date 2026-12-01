/**
 * @file src/config/semver.mjs
 * Tiny dependency-free `major.minor.patch` comparison shared by the startup audit and hook engines.
 */

function parseSemver(v) {
  const m = String(v || '')
    .trim()
    .match(/^v?(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/**
 * Returns `-1`, `0`, or `1`, or `null` when either side is not a parseable semver.
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] < pb[i]) return -1;
    if (pa[i] > pb[i]) return 1;
  }
  return 0;
}

export default { compareSemver };
