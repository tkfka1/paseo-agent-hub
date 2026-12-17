/**
 * Deterministic property-test settings by default (reproducible CI/mutation runs), with an optional
 * FAST_CHECK_SEED for ad-hoc wider exploration. Each property still uses its own generator.
 */
export function propertyOptions(numRuns: number) {
  const raw = process.env.FAST_CHECK_SEED;
  const seed = raw === undefined ? 20261217 : Number(raw);
  if (!Number.isInteger(seed) || seed < 0) throw new Error(`FAST_CHECK_SEED must be a non-negative integer, got: ${raw}`);
  return { numRuns, seed };
}
