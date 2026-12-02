/** Deterministic FNV-1a + xorshift PRNG in [0, 1) for generative canvas decorations. */
export function seededRandom(str: string): () => number {
  let h = 2166136261;
  for (const c of str) {
    h ^= c.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return () => {
    h ^= h << 13;
    h ^= h >>> 17;
    h ^= h << 5;
    return ((h >>> 0) % 100000) / 100000;
  };
}

/** The device pixel ratio decorative canvas art is painted at (capped: more is not visible in a decoration). */
export const fillerDpr = (ratio: number | undefined) => Math.min(2, ratio || 1);
