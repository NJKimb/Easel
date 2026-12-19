// Deterministic randomness. Everything that looks "hand made" (tremor, grain, shape
// imperfection) is seeded, so the server, the viewer and replays all agree exactly.

/** Integer hash of up to three values into 32 bits (avalanche mixing with odd multipliers). */
export function hash3(a: number, b = 0, c = 0): number {
  let h = (Math.imul(a | 0, 0x27d4eb2d) ^ Math.imul(b | 0, 0x165667b1) ^ Math.imul(c | 0, 0x1b873593)) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x85ebca77) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae3d) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

/** Hash to a float in [0, 1). */
export function hashUnit(a: number, b = 0, c = 0): number {
  return hash3(a, b, c) / 4294967296;
}

/** A small seeded generator: xorshift state stepped, then passed through the hash for good low bits. */
export class Rng {
  private state: number;

  constructor(seed: number) {
    this.state = (hash3(seed, 0x51ed270b) || 0x9e3779b9) >>> 0;
  }

  next(): number {
    let s = this.state;
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    this.state = s;
    return hash3(s) / 4294967296;
  }

  /** Uniform in [lo, hi). */
  range(lo: number, hi: number): number {
    return lo + (hi - lo) * this.next();
  }

  /** Roughly normal, mean 0 and spread about 1 (sum of uniforms). */
  gauss(): number {
    return (this.next() + this.next() + this.next() + this.next() - 2) * 1.7320508;
  }
}

/**
 * Smooth 1-D noise in about [-1, 1]: random values on integer lattice points,
 * blended with a quintic ease so the curve has no kinks.
 */
export function noise1(x: number, seed: number): number {
  const i = Math.floor(x);
  const f = x - i;
  const a = hashUnit(i, seed) * 2 - 1;
  const b = hashUnit(i + 1, seed) * 2 - 1;
  const u = f * f * f * (f * (f * 6 - 15) + 10);
  return a + (b - a) * u;
}

/** Two octaves of noise1, for a wobble that is mostly slow with a little fine shake. */
export function wobble(x: number, seed: number): number {
  return noise1(x, seed) * 0.75 + noise1(x * 3.1 + 17.3, seed ^ 0x5bd1e995) * 0.25;
}
