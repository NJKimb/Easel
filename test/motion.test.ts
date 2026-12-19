import { describe, expect, it } from "vitest";
import { arcWaypoints, ellipseWaypoints, hoverPosition, strokeSamples, type Waypoint } from "../src/shared/motion.js";

const nearest = (samples: { x: number; y: number }[], p: Waypoint) =>
  Math.min(...samples.map((s) => Math.hypot(s.x - p.x, s.y - p.y)));

describe("the Hand", () => {
  const wiggle: Waypoint[] = [
    { x: 100, y: 100 },
    { x: 160, y: 130 },
    { x: 220, y: 110 },
    { x: 300, y: 180 },
    { x: 310, y: 260 },
  ];

  it("passes within 1.5 px of every waypoint", () => {
    for (const pace of ["slow", "normal", "quick"] as const) {
      const s = strokeSamples(wiggle, pace, 7);
      for (const p of wiggle) expect(nearest(s, p)).toBeLessThan(1.5);
    }
  });

  it("is deterministic for a seed and varies across seeds", () => {
    const a = strokeSamples(wiggle, "normal", 42);
    const b = strokeSamples(wiggle, "normal", 42);
    const c = strokeSamples(wiggle, "normal", 43);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
  });

  it("time only moves forward", () => {
    const s = strokeSamples(wiggle, "normal", 1);
    for (let i = 1; i < s.length; i++) expect(s[i].t).toBeGreaterThanOrEqual(s[i - 1].t);
    expect(s[0].t).toBe(0);
  });

  it("slows down into a sharp corner", () => {
    // an L: right 300 px, then down 300 px
    const s = strokeSamples(
      [
        { x: 100, y: 100 },
        { x: 400, y: 100 },
        { x: 400, y: 400 },
      ],
      "normal",
      3,
    );
    const speedAt = (x: number, y: number) => {
      let best = 0;
      let bestD = Infinity;
      s.forEach((p, i) => {
        const d = Math.hypot(p.x - x, p.y - y);
        if (d < bestD && i > 0 && i < s.length - 1) {
          bestD = d;
          best = i;
        }
      });
      const a = s[best - 1];
      const b = s[best + 1];
      return Math.hypot(b.x - a.x, b.y - a.y) / Math.max(1e-6, b.t - a.t);
    };
    expect(speedAt(398, 100)).toBeLessThan(speedAt(250, 100) * 0.25);
  });

  it("tapers pressure at both ends of a natural stroke", () => {
    const s = strokeSamples(wiggle, "normal", 5);
    const mid = s[Math.floor(s.length / 2)].p;
    expect(s[0].p).toBeLessThan(mid);
    expect(s[s.length - 1].p).toBeLessThan(mid);
  });

  it("follows explicit pressure", () => {
    const s = strokeSamples(
      [
        { x: 0, y: 0, p: 0.1 },
        { x: 200, y: 0, p: 1 },
      ],
      "normal",
      5,
    );
    expect(s[0].p).toBeCloseTo(0.1, 1);
    expect(s[s.length - 1].p).toBeCloseTo(1, 1);
  });

  it("makes a dot from a single point", () => {
    const s = strokeSamples([{ x: 50, y: 60 }], "normal", 2);
    expect(s.length).toBeGreaterThan(2);
    for (const p of s) expect(Math.hypot(p.x - 50, p.y - 60)).toBeLessThan(1);
  });

  it("draws an ellipse as one loop near its outline", () => {
    const pts = ellipseWaypoints({ cx: 300, cy: 200, rx: 120, ry: 60 }, 9);
    const s = strokeSamples(pts, "normal", 9);
    for (const p of s) {
      const e = Math.hypot((p.x - 300) / 120, (p.y - 200) / 60);
      expect(Math.abs(e - 1)).toBeLessThan(0.06);
    }
  });

  it("draws an arc between the given angles (0 = right, 90 = down)", () => {
    const pts = arcWaypoints({ cx: 0, cy: 0, r: 100, from: 0, to: 90 }, 1);
    expect(pts[0].x).toBeCloseTo(100, -1);
    expect(pts[pts.length - 1].y).toBeCloseTo(100, -1);
  });

  it("hovers smoothly between strokes", () => {
    expect(hoverPosition(0, 0, 100, 0, 0, 100).x).toBe(0);
    expect(hoverPosition(0, 0, 100, 0, 50, 100).x).toBeCloseTo(50, 5);
    expect(hoverPosition(0, 0, 100, 0, 100, 100).x).toBe(100);
  });
});
