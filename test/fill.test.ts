import { describe, expect, it } from "vitest";
import { floodFill } from "../src/shared/fill.js";

const W = 100;
const H = 100;

/** White reference with a black square outline from (20,20) to (79,79), 2 px thick, optional gap. */
function scene(gapWidth = 0) {
  const ref = new Uint8ClampedArray(W * H * 4).fill(255);
  const lines = new Uint8ClampedArray(W * H * 4);
  const ink = (x: number, y: number) => {
    const o = (y * W + x) * 4;
    ref[o] = ref[o + 1] = ref[o + 2] = 0;
    lines[o + 3] = 255;
  };
  for (let t = 0; t < 2; t++) {
    for (let i = 20; i < 80; i++) {
      ink(i, 20 + t);
      ink(i, 78 + t);
      ink(20 + t, i);
      // right wall has an optional gap around y = 50
      if (!(gapWidth > 0 && i >= 50 && i < 50 + gapWidth)) ink(78 + t, i);
    }
  }
  return { ref, lines };
}

describe("floodFill", () => {
  it("fills a closed shape and stops at its outline", () => {
    const { ref, lines } = scene();
    const r = floodFill({ width: W, height: H, reference: ref, lines, x: 50, y: 50, tolerance: 32, gapClose: 0 });
    expect(r.mask[50 * W + 50]).toBe(1);
    expect(r.mask[5 * W + 5]).toBe(0);
    // interior is 56x56, plus one pixel tucked under the walls on each side
    expect(r.area).toBeGreaterThan(56 * 56);
    expect(r.area).toBeLessThan(60 * 60);
  });

  it("leaks through a 3 px gap without gap closing", () => {
    const { ref, lines } = scene(3);
    const r = floodFill({ width: W, height: H, reference: ref, lines, x: 50, y: 50, tolerance: 32, gapClose: 0 });
    expect(r.mask[5 * W + 5]).toBe(1);
  });

  it("does not leak through a 3 px gap with gapClose 2", () => {
    const { ref, lines } = scene(3);
    const r = floodFill({ width: W, height: H, reference: ref, lines, x: 50, y: 50, tolerance: 32, gapClose: 2 });
    expect(r.mask[5 * W + 5]).toBe(0);
    expect(r.mask[50 * W + 50]).toBe(1);
    // and the paint still reaches the wall (tucked under it)
    expect(r.mask[50 * W + 22]).toBe(1);
  });

  it("respects tolerance on color boundaries without lines", () => {
    const ref = new Uint8ClampedArray(W * H * 4).fill(255);
    for (let y = 0; y < H; y++) {
      for (let x = 50; x < W; x++) {
        const o = (y * W + x) * 4;
        ref[o] = 200; // slightly pink half
      }
    }
    const tight = floodFill({ width: W, height: H, reference: ref, lines: null, x: 10, y: 10, tolerance: 20, gapClose: 0 });
    const loose = floodFill({ width: W, height: H, reference: ref, lines: null, x: 10, y: 10, tolerance: 80, gapClose: 0 });
    expect(tight.mask[10 * W + 80]).toBe(0);
    expect(loose.mask[10 * W + 80]).toBe(1);
  });

  it("refuses a seed on a line", () => {
    const { ref, lines } = scene();
    const r = floodFill({ width: W, height: H, reference: ref, lines, x: 20, y: 50, tolerance: 32, gapClose: 0 });
    expect(r.area).toBe(0);
    expect(r.reason).toMatch(/on a line/);
  });
});
