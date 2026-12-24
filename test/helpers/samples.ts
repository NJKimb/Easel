import type { Sample } from "../../src/shared/types.js";

/** A straight stroke that takes this many ms to draw. */
export const toSamples = (ms: number): Sample[] => Array.from({ length: 11 }, (_, i) => ({ x: 20 + i * 10, y: 50, p: 0.5, t: (ms * i) / 10 }));
