// The arithmetic of a closer look: fitting, zooming about a point, staying on the desk, and
// following the pen.

import { describe, expect, it } from "vitest";
import { clampView, fitView, followStep, recenter, wheelFactor, zoomAt, type Pad, type View } from "../src/viewer/view.js";

const area = { width: 1000, height: 700 };
const sheet = { width: 1024, height: 768 };
const pad: Pad = { top: 20, right: 20, bottom: 50, left: 20 };
const onScreen = (v: View, x: number, y: number) => ({ x: x * v.scale + v.x, y: y * v.scale + v.y });

describe("fitView", () => {
  it("shows the whole sheet inside the padding, centered", () => {
    const v = fitView(area, sheet, pad);
    const a = onScreen(v, 0, 0);
    const b = onScreen(v, sheet.width, sheet.height);
    expect(a.x).toBeGreaterThanOrEqual(pad.left);
    expect(a.y).toBeGreaterThanOrEqual(pad.top);
    expect(b.x).toBeLessThanOrEqual(area.width - pad.right + 1);
    expect(b.y).toBeLessThanOrEqual(area.height - pad.bottom + 1);
    expect(Math.abs(a.x - (area.width - b.x))).toBeLessThanOrEqual(1);
  });

  it("does not blow a small sheet up to fill a huge screen, or vanish in a tiny one", () => {
    expect(fitView({ width: 9000, height: 9000 }, sheet, pad).scale).toBe(1.6);
    expect(fitView({ width: 0, height: 0 }, sheet, pad).scale).toBeGreaterThan(0);
  });
});

describe("zoomAt and clampView", () => {
  it("keeps what is under the cursor under the cursor", () => {
    const v = fitView(area, sheet, pad);
    const cursor = { x: 640, y: 210 };
    const under = { x: (cursor.x - v.x) / v.scale, y: (cursor.y - v.y) / v.scale };
    const close = clampView(zoomAt(v, 3, cursor), area, sheet, pad);
    const now = onScreen(close, under.x, under.y);
    expect(now.x).toBeCloseTo(cursor.x, 6);
    expect(now.y).toBeCloseTo(cursor.y, 6);
  });

  it("never drags the sheet off the desk", () => {
    for (const [x, y] of [[9999, 9999], [-9999, -9999], [9999, -9999]]) {
      const v = clampView({ scale: 4, x, y }, area, sheet, pad);
      const a = onScreen(v, 0, 0);
      const b = onScreen(v, sheet.width, sheet.height);
      expect(a.x).toBeLessThanOrEqual(pad.left);
      expect(a.y).toBeLessThanOrEqual(pad.top);
      expect(b.x).toBeGreaterThanOrEqual(area.width - pad.right);
      expect(b.y).toBeGreaterThanOrEqual(area.height - pad.bottom);
    }
  });

  it("closes in on the fitted view without a jump", () => {
    const fit = fitView(area, sheet, pad);
    const near = clampView(zoomAt(fit, fit.scale * 1.002, { x: 0, y: 0 }), area, sheet, pad);
    expect(Math.abs(near.x - fit.x)).toBeLessThan(3);
    expect(Math.abs(near.y - fit.y)).toBeLessThan(3);
  });
});

it("recenter keeps the middle in the middle when the window changes", () => {
  const v = { scale: 3, x: -700, y: -500 };
  const smaller = { width: 600, height: 400 };
  const middle = { x: (area.width / 2 - v.x) / v.scale, y: (area.height / 2 - v.y) / v.scale };
  expect(onScreen(recenter(v, area, smaller), middle.x, middle.y)).toEqual({ x: 300, y: 200 });
});

it("wheelFactor zooms the same way back and forth, and treats lines, pages and pinches alike", () => {
  const step = (deltaY: number, deltaMode = 0, ctrlKey = false) => wheelFactor({ deltaY, deltaMode, ctrlKey });
  expect(step(100) * step(-100)).toBeCloseTo(1, 10);
  expect(step(-100)).toBeGreaterThan(1.1);
  expect(step(-3, 1)).toBeCloseTo(step(-96), 10);
  expect(step(-1e6)).toBe(step(-240));
  expect(step(-10, 0, true)).toBeGreaterThan(step(-10));
});

describe("followStep", () => {
  const run = (pen: { x: number; y: number }, from: View, steps: number, dt = 1 / 60) => {
    let s = { view: from, vel: { x: 0, y: 0 } };
    const path = [s.view];
    for (let i = 0; i < steps; i++) path.push((s = followStep(s.view, s.vel, pen, area, sheet, pad, dt)).view);
    return path;
  };
  const start: View = { scale: 3, x: -400, y: -400 };

  it("leaves the view alone while the pen is near the middle", () => {
    const pen = { x: (area.width / 2 + 60 - start.x) / 3, y: (area.height / 2 - 40 - start.y) / 3 };
    expect(run(pen, start, 30).at(-1)).toEqual(start);
  });

  it("glides until the pen is back in view, without overshooting or jerking", () => {
    const pen = { x: 800, y: 500 };
    const path = run(pen, start, 180);
    const end = onScreen(path.at(-1)!, pen.x, pen.y);
    expect(end.x).toBeGreaterThan(area.width * 0.2);
    expect(end.x).toBeLessThan(area.width * 0.8);
    expect(end.y).toBeLessThan(area.height * 0.8);
    const steps = path.slice(1).map((v, i) => path[i].x - v.x);
    expect(Math.min(...steps)).toBeGreaterThanOrEqual(-1e-9); // one way only
    expect(steps[0]).toBeLessThan(Math.max(...steps)); // eases in
  });

  it("arrives at the same place at any frame rate, and stays stable on a slow one", () => {
    const pen = { x: 700, y: 420 };
    const smooth = run(pen, start, 240, 1 / 120).at(-1)!;
    const slow = run(pen, start, 40, 0.05).at(-1)!;
    expect(Math.abs(smooth.x - slow.x)).toBeLessThan(6);
    expect(Math.abs(smooth.y - slow.y)).toBeLessThan(6);
  });

  it("stops at the edge of the sheet", () => {
    const v = run({ x: 0, y: 0 }, start, 300).at(-1)!;
    expect(v.x).toBe(pad.left);
    expect(v.y).toBe(pad.top);
  });
});
