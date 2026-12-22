import { describe, expect, it } from "vitest";
import type { LayerName } from "../src/shared/types.js";
import { Keyframes } from "../src/viewer/keyframes.js";
import type { Op } from "../src/viewer/timeline.js";

const ink = (layer: LayerName, cost = 1) => ({ kind: "stroke", layers: [layer], cost }) as unknown as Op;
const picture = (layer: LayerName) => ({ kind: "picture", layers: [layer], cost: 1 }) as unknown as Op;
const many = (n: number, layer: LayerName, cost = 1) => Array.from({ length: n }, () => ink(layer, cost));

describe("keyframes", () => {
  it("keeps no more copies than it may, however long the recording", () => {
    for (const n of [10, 500, 5000]) {
      const keys = new Keyframes([...many(n, "paint", 7), ...many(n, "lines", 2)], 20, 40);
      expect(keys.count).toBeLessThanOrEqual(40);
    }
    expect(new Keyframes(many(5000, "paint"), 20, 40).count).toBeGreaterThan(20);
    expect(new Keyframes([], 20, 40).count).toBe(0);
  });

  it("spaces the copies evenly by what the marks cost to redraw", () => {
    const keys = new Keyframes(many(100, "paint"), 10, 40);
    const at = Array.from({ length: 101 }, (_, n) => n).filter((n) => keys.wants("paint", n));
    expect(at).toEqual([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
    expect(at.some((n) => keys.wants("lines", n))).toBe(false);
  });

  it("starts each layer from the cheapest place", () => {
    const keys = new Keyframes(many(100, "paint"), 10, 40);
    // going on is cheapest when what is there is close behind
    expect(keys.start("paint", 25, 24, [10, 20])).toEqual({ kind: "here", from: 24 });
    // the last copy before the moment, when what is there is far behind or already past it
    expect(keys.start("paint", 25, 3, [10, 20, 30])).toEqual({ kind: "copy", from: 20 });
    expect(keys.start("paint", 25, 90, [10, 20, 30])).toEqual({ kind: "copy", from: 20 });
    // and the empty sheet when there is nothing else
    expect(keys.start("paint", 25, 90, [])).toEqual({ kind: "fresh", from: 0 });
  });

  it("doesn't touch a layer that already is as it should be", () => {
    const keys = new Keyframes([...many(5, "paint"), ...many(50, "lines")], 10, 40);
    expect(keys.start("paint", 40, 5, [])).toEqual({ kind: "here", from: 5 });
  });

  it("never starts from before a picture that replaced the layer", () => {
    const keys = new Keyframes([...many(20, "paint"), picture("paint"), ...many(5, "paint")], 10, 40);
    expect(keys.start("paint", 26, 12, [10, 20])).toEqual({ kind: "fresh", from: 20 });
    // before the picture, it is as if it weren't there
    expect(keys.start("paint", 19, 0, [10])).toEqual({ kind: "copy", from: 10 });
  });

  it("goes back to the marks when a stored picture turns out to be missing", () => {
    const keys = new Keyframes([...many(20, "paint"), picture("paint"), ...many(5, "paint")], 10, 40);
    keys.lose(20);
    expect(keys.start("paint", 26, 0, [10, 20])).toEqual({ kind: "copy", from: 20 });
  });
});
