/**
 * @file test/timing-budget.mjs
 * Wall-clock budgets in tests guard against pathological slowness (lock deadlocks, quadratic walks),
 * not scheduler noise on shared CI runners. Budgets are re-measured a few times and judged on the
 * fastest attempt: a real regression is slow on every attempt, a noisy neighbour is not.
 */
import { performance } from 'node:perf_hooks';

/** How many times a timing budget may be re-measured before it counts as missed. */
export const TIMING_ATTEMPTS = 3;

/**
 * Runs `fn(attempt)` until one run finishes under `budgetMs` (at most `attempts` runs).
 * Returns the fastest run's elapsed time and that run's return value.
 * @template T
 * @param {(attempt: number) => T} fn
 * @param {number} budgetMs
 * @param {number} [attempts]
 * @returns {{ elapsedMs: number, result: T }}
 */
export function fastestOf(fn, budgetMs, attempts = TIMING_ATTEMPTS) {
  let elapsedMs = Infinity;
  let result;
  for (let attempt = 0; attempt < attempts && elapsedMs >= budgetMs; attempt += 1) {
    const t0 = performance.now();
    const value = fn(attempt);
    const took = performance.now() - t0;
    if (took < elapsedMs) {
      elapsedMs = took;
      result = value;
    }
  }
  return { elapsedMs, result: /** @type {T} */ (result) };
}
