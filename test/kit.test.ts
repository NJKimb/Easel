// The artist's kit: how each brush puts paint down, strokes along a ruler, and fills through several colors.

import { createCanvas } from "@napi-rs/canvas";
import { describe, expect, it } from "vitest";
import { BRUSH_PRESETS } from "../src/shared/brushes.js";
import { strokeSamples } from "../src/shared/motion.js";
import { ctxOf, Raster, SPATTER_DROPLETS, StrokeRenderer, surface, type Ctx2D } from "../src/shared/raster.js";
import { BRUSHES, type BrushName, type Sample, type StrokeStyle } from "../src/shared/types.js";
import { PenDriver } from "../src/server/pen.js";
import { Studio } from "../src/server/studio.js";
import { runTool, type ToolEnv } from "../src/server/tools.js";
import { LIMITS, planGesture, strokeSchema } from "../src/server/validate.js";

const W = 400;
const H = 300;

function setup(maxMarks = 200) {
  const studio = new Studio({ width: W, height: H, paper: "#ffffff" }, "runner", { maxMarks, maxTurns: 50 });
  studio.setSpeed(0);
  const env: ToolEnv = { studio, pen: new PenDriver(studio), mode: "runner", imageFormat: "png", glimpses: false };
  const call = async (name: string, input: object) => {
    const r = await runTool(name, input, env);
    return { error: !!r.isError, text: r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n") };
  };
  return { studio, call };
}

const style = (brush: BrushName, o: Partial<StrokeStyle> = {}): StrokeStyle => {
  const p = BRUSH_PRESETS[brush];
  return { brush, color: "#305080", size: p.defaultSize, opacity: p.defaultOpacity, layer: "paint", seed: 7, ...o };
};

/** Pixels [r, g, b, a, …] of strokes rendered one after another on a clear sheet. */
function render(strokes: { style: StrokeStyle; samples: Sample[] }[]): Uint8ClampedArray {
  const raster = new Raster((w, h) => surface(createCanvas(w, h)));
  const layer = ctxOf(surface(createCanvas(W, H)));
  const wet = surface(createCanvas(W, H));
  for (const s of strokes) raster.renderStroke([layer], wet, s.style, s.samples, s.style.brush === "smudge" ? surface(createCanvas(W, H)) : undefined);
  return layer.getImageData(0, 0, W, H).data as Uint8ClampedArray;
}

const line = (x0: number, y0: number, x1: number, y1: number, p = 0.8, n = 60): Sample[] =>
  Array.from({ length: n }, (_, i) => ({ x: x0 + ((x1 - x0) * i) / (n - 1), y: y0 + ((y1 - y0) * i) / (n - 1), p, t: i * 8 }));

const alphaAt = (d: Uint8ClampedArray, x: number, y: number) => d[(y * W + x) * 4 + 3]!;
const mean = (d: Uint8ClampedArray, x0: number, y0: number, x1: number, y1: number) => {
  let sum = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) sum += alphaAt(d, x, y);
  return sum / ((x1 - x0) * (y1 - y0));
};

describe("every brush", () => {
  it("makes the same marks again from the same stroke, whether it arrives at once or bit by bit", () => {
    for (const brush of BRUSHES) {
      if (brush === "smudge" || brush === "eraser") continue; // they need something to work on
      const st = style(brush, { size: 40 });
      const samples = line(60, 90, 340, 210);
      const once = render([{ style: st, samples }]);
      expect(render([{ style: st, samples }]), brush).toEqual(once);
      const raster = new Raster((w, h) => surface(createCanvas(w, h)));
      const wet = surface(createCanvas(W, H));
      const layer = ctxOf(surface(createCanvas(W, H)));
      const pen = new StrokeRenderer(raster, ctxOf(wet), st);
      for (let i = 0; i < samples.length; i += 4) pen.add(samples.slice(i, i + 4));
      pen.done();
      const all = { x: 0, y: 0, w: W, h: H };
      raster.settle(ctxOf(wet), all, st);
      raster.dry(layer, wet, st, all);
      let worst = 0;
      const bits = layer.getImageData(0, 0, W, H).data;
      for (let i = 0; i < once.length; i++) worst = Math.max(worst, Math.abs(once[i]! - bits[i]!));
      expect(worst, brush).toBeLessThanOrEqual(1);
      expect(mean(once, 0, 0, W, H), brush).toBeGreaterThan(0.2);
    }
  });

  it("stays near its path, and reports every pixel it touched", () => {
    for (const brush of BRUSHES) {
      if (brush === "smudge" || brush === "eraser") continue;
      const raster = new Raster((w, h) => surface(createCanvas(w, h)));
      const layer = ctxOf(surface(createCanvas(W, H)));
      const size = 40;
      const rect = raster.renderStroke([layer], surface(createCanvas(W, H)), style(brush, { size }), line(150, 150, 250, 150))!;
      const d = layer.getImageData(0, 0, W, H).data as Uint8ClampedArray;
      const reach = brush === "spatter" ? size * 1.5 : size * 0.8 + 4;
      const wrong: string[] = [];
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          if (!alphaAt(d, x, y)) continue;
          const known = x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h;
          const near = x >= 150 - reach && x <= 250 + reach && y >= 150 - reach && y <= 150 + reach;
          if (!known || !near) wrong.push(`${x},${y}`);
        }
      }
      expect(wrong.slice(0, 5), brush).toEqual([]);
    }
  });

  it("can be picked up at any size, down to a single dot", async () => {
    const { call } = setup();
    for (const tool of BRUSHES) {
      for (const size of [1, 240]) {
        const r = await call("draw", { tool, size, layer: "paint", strokes: [{ points: [[200, 150]] }, { points: [[20, 40], [380, 260]] }] });
        expect(r.error, `${tool} ${size}: ${r.text}`).toBe(false);
      }
    }
  });
});

describe("watercolor", () => {
  it("lays one even wash per stroke, however often it crosses itself", () => {
    const st = style("watercolor", { size: 40 });
    const there = line(80, 150, 320, 150);
    const once = render([{ style: st, samples: there }]);
    const zigzag = render([{ style: st, samples: [...there, ...line(320, 150, 80, 150), ...there] }]);
    const a = mean(once, 140, 145, 260, 155);
    expect(mean(zigzag, 140, 145, 260, 155)).toBeLessThan(a * 1.25);
  });

  it("deepens where washes overlap, and stays transparent", () => {
    const one = { style: style("watercolor", { size: 60 }), samples: line(80, 150, 320, 150) };
    const single = mean(render([one]), 140, 145, 260, 155);
    const double = mean(render([one, { ...one, style: { ...one.style, seed: 8 } }]), 140, 145, 260, 155);
    expect(single).toBeLessThan(170);
    expect(double).toBeGreaterThan(single * 1.25);
  });

  it("dries darker at the rim than in the middle", () => {
    const d = render([{ style: style("watercolor", { size: 80 }), samples: line(80, 150, 320, 150) }]);
    const rows = Array.from({ length: 60 }, (_, i) => mean(d, 140, 150 - i, 260, 151 - i));
    const rim = Math.max(...rows);
    expect(rows.indexOf(rim)).toBeGreaterThan(20);
    expect(rim).toBeGreaterThan(rows[0]! * 1.15);
  });
});

describe("spatter", () => {
  /** Counts the droplets a stroke throws. */
  const droplets = (st: StrokeStyle, samples: Sample[]) => {
    const raster = new Raster((w, h) => surface(createCanvas(w, h)));
    const ctx = createCanvas(W, H).getContext("2d");
    let n = 0;
    const counting = new Proxy(ctx, {
      get(t, k) {
        const v = Reflect.get(t, k) as unknown;
        if (typeof v !== "function") return v;
        return (...a: unknown[]) => {
          if (k === "ellipse" || k === "arc") n++;
          return (v as (...a: unknown[]) => unknown).apply(t, a);
        };
      },
      set: (t, k, v) => Reflect.set(t, k, v),
    });
    const pen = new StrokeRenderer(raster, counting as unknown as Ctx2D, st);
    pen.add(samples);
    pen.done();
    return n;
  };

  it("throws a bounded number of droplets, however long the stroke", () => {
    const back = Array.from({ length: 20 }, (_, i) => (i % 2 ? line(380, 150, 20, 150, 1) : line(20, 150, 380, 150, 1))).flat();
    for (const size of [6, 80, 240]) {
      expect(droplets(style("spatter", { size }), back)).toBeLessThanOrEqual(SPATTER_DROPLETS * 2); // a drop may have a tail
      expect(droplets(style("spatter", { size }), line(100, 150, 200, 150))).toBeGreaterThan(5);
    }
  });

  it("says when the brush ran dry before the end of its path", async () => {
    const { studio, call } = setup();
    expect((await call("draw", { tool: "spatter", size: 20, strokes: [{ points: [[20, 60], [380, 60], [20, 90], [380, 120]] }] })).text).toContain("ran dry before the end of #1");
    expect((await call("draw", { tool: "spatter", size: 80, strokes: [{ points: [[20, 200], [200, 200]] }] })).text).not.toContain("ran dry");
    expect(studio.marks).toHaveLength(2);
  });

  it("throws more when pressed harder, and somewhere else for another stroke", () => {
    const st = style("spatter", { size: 80 });
    const light = droplets(st, line(60, 150, 200, 150, 0.1));
    const hard = droplets(st, line(60, 150, 200, 150, 1));
    expect(hard).toBeGreaterThan(light * 1.3);
    expect(render([{ style: st, samples: line(60, 150, 200, 150) }])).not.toEqual(render([{ style: { ...st, seed: 8 }, samples: line(60, 150, 200, 150) }]));
  });
});

describe("the eraser", () => {
  it("only ever takes away, whatever blend it is given", async () => {
    const { studio, call } = setup();
    await call("draw", { tool: "flat", size: 200, color: "#ffcc00", strokes: [{ points: [[50, 150], [350, 150]] }] });
    for (const blend of ["multiply", "clip"]) await call("draw", { tool: "eraser", size: 60, blend, strokes: [{ points: [[100, 150], [300, 150]] }] });
    expect(studio.sampleColor(200, 150)).toBe("#ffffff");
  });

  it("lifts part of the color at low opacity, and all of it at full", async () => {
    const { studio, call } = setup();
    await call("draw", { tool: "flat", size: 100, color: "#204060", strokes: [{ points: [[50, 150], [350, 150]] }] });
    await call("draw", { tool: "eraser", size: 30, opacity: 0.3, layer: "paint", strokes: [{ points: [[100, 110], [100, 190]] }] });
    await call("draw", { tool: "eraser", size: 30, layer: "paint", strokes: [{ points: [[250, 110], [250, 190]] }] });
    const d = studio.ctx("paint").getImageData(0, 0, W, H).data as unknown as Uint8ClampedArray;
    expect(alphaAt(d, 180, 150)).toBe(255);
    expect(alphaAt(d, 100, 150)).toBeGreaterThan(150);
    expect(alphaAt(d, 100, 150)).toBeLessThan(215);
    expect(alphaAt(d, 250, 150)).toBe(0);
  });
});

describe("the edge of the sheet", () => {
  it("is crossed in full swing: a stroke only tapers at an end that lies on the sheet", () => {
    const ends = (points: number[][], more: object = {}) => {
      const p = planGesture(strokeSchema.parse({ points, ...more }), 0, W, H, 5, { brush: "brush", size: 100 });
      if (!p.ok) throw new Error(p.error);
      return [p.samples[0].p, p.samples.at(-1)!.p].map((v) => (v > 0.6 ? "full" : "thin"));
    };
    expect(ends([[40, 150], [360, 150]])).toEqual(["thin", "thin"]);
    expect(ends([[-30, 150], [360, 150]])).toEqual(["full", "thin"]);
    expect(ends([[40, 150], [W, 150]])).toEqual(["thin", "full"]);
    expect(ends([[-30, 150], [W + 30, 150]])).toEqual(["full", "full"]);
    expect(ends([[-30, 150], [W + 30, 150]], { taper: "both" })).toEqual(["thin", "thin"]);
  });
});

describe("strokes along a ruler", () => {
  const plan = (stroke: object, brush: BrushName = "ink", size = 4) => {
    const p = planGesture(strokeSchema.parse(stroke), 0, W, H, 42, { brush, size });
    if (!p.ok) throw new Error(p.error);
    return p.samples;
  };

  it("are perfectly straight between their points, with sharp corners and even weight", () => {
    const pts = [[50, 60], [350, 90], [300, 250]];
    const samples = plan({ ruler: true, points: pts });
    const off = (s: Sample, a: number[], b: number[]) => {
      const [dx, dy] = [b[0]! - a[0]!, b[1]! - a[1]!];
      const t = Math.max(0, Math.min(1, ((s.x - a[0]!) * dx + (s.y - a[1]!) * dy) / (dx * dx + dy * dy)));
      return Math.hypot(s.x - a[0]! - dx * t, s.y - a[1]! - dy * t);
    };
    for (const s of samples) expect(Math.min(off(s, pts[0]!, pts[1]!), off(s, pts[1]!, pts[2]!))).toBeLessThan(0.01);
    expect(samples.some((s) => Math.hypot(s.x - 350, s.y - 90) < 0.01)).toBe(true);
    expect(new Set(samples.map((s) => s.p.toFixed(3))).size).toBe(1);
    // the free hand wavers on the same path
    const free = plan({ points: pts.slice(0, 2) });
    expect(Math.max(...free.map((s) => off(s, pts[0]!, pts[1]!)))).toBeGreaterThan(0.05);
  });

  it("make true circles, closed exactly", () => {
    const samples = plan({ ruler: true, ellipse: { cx: 200, cy: 150, rx: 80, ry: 80 } });
    for (const s of samples) expect(Math.abs(Math.hypot(s.x - 200, s.y - 150) - 80)).toBeLessThan(0.1);
    const [a, b] = [samples[0]!, samples.at(-1)!];
    expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThan(0.1);
    const arc = plan({ ruler: true, arc: { cx: 200, cy: 150, r: 90, from: 180, to: 360 } });
    expect(arc[0]!.x).toBeCloseTo(110, 1);
    expect(arc.at(-1)!.x).toBeCloseTo(290, 1);
    for (const s of arc) expect(Math.abs(Math.hypot(s.x - 200, s.y - 150) - 90)).toBeLessThan(0.1);
  });

  it("still move at a human pace, and taper only when asked", () => {
    const ruled = plan({ ruler: true, points: [[20, 150], [380, 150]] });
    const free = plan({ points: [[20, 150], [380, 150]] });
    expect(ruled.at(-1)!.t).toBeGreaterThan(free.at(-1)!.t * 0.8);
    const tapered = plan({ ruler: true, taper: "both", points: [[20, 150], [380, 150]] });
    expect(tapered[0]!.p).toBeLessThan(ruled[0]!.p * 0.6);
    for (const s of tapered) expect(Math.abs(s.y - 150)).toBeLessThan(0.01);
  });

  it("land on the paper as a clean, even line", async () => {
    const { studio, call } = setup();
    await call("draw", { tool: "ink", size: 6, strokes: [{ ruler: true, points: [[40, 100], [360, 100]] }] });
    const d = studio.ctx("lines").getImageData(0, 0, W, H).data as unknown as Uint8ClampedArray;
    for (let y = 90; y < 110; y++) for (let x = 60; x < 340; x += 7) expect(Math.abs(alphaAt(d, x, y) - alphaAt(d, 200, y))).toBeLessThan(4);
  });
});

describe("undoing", () => {
  it("leaves fills as they were poured, though the paper has another color by now", async () => {
    const { studio, call } = setup();
    await call("draw", { tool: "pastel", size: 60, color: "#fff2c0", strokes: [{ points: [[60, 150], [340, 160]] }] });
    await call("fill", { x: 20, y: 20, color: "#88aaff", tolerance: 32 });
    const paint = () => studio.ctx("paint").getImageData(0, 0, W, H).data;
    const before = paint();
    await call("set_paper", { color: "#102030" });
    await call("draw", { tool: "ink", strokes: [{ points: [[20, 250], [300, 250]] }] });
    await call("undo", { count: 1 });
    expect(Buffer.compare(Buffer.from(paint().buffer), Buffer.from(before.buffer))).toBe(0);
  });
});

describe("filling a shape inked over paint", () => {
  it("covers all of it with tolerance 128, and says so when other colors stopped a fill", async () => {
    const { studio, call } = setup();
    await call("draw", { tool: "flat", size: 240, color: "#3050a0", strokes: [{ points: [[0, 150], [200, 150]] }] });
    await call("draw", { tool: "ink", size: 4, strokes: [{ ruler: true, points: [[100, 80], [300, 80], [300, 220], [100, 220], [100, 80]] }] });
    const part = await call("fill", { x: 150, y: 150, color: "#e0c090" });
    expect(part.text).toMatch(/That is (49|50|51)% of the inked shape.*tolerance 128/);
    const whole = await call("fill", { x: 150, y: 150, color: "#e0c090", tolerance: 128 });
    expect(whole.text).not.toMatch(/of the inked shape/);
    const px = (x: number, y: number) => [...studio.ctx("paint").getImageData(x, y, 1, 1).data].slice(0, 3);
    for (const x of [110, 199, 201, 290]) expect(px(x, 150)).toEqual([0xe0, 0xc0, 0x90]);
    expect(px(50, 150)).toEqual([0x30, 0x50, 0xa0]);
  });
});

describe("gradient fills through several colors", () => {
  const at = (studio: Studio, y: number) => [...studio.ctx("paint").getImageData(200, y, 1, 1).data].slice(0, 3);

  it("spread the colors evenly, or where they are told to be", async () => {
    const { studio, call } = setup();
    const gradient = { to_color: "#0000ff", from: [200, 0], to: [200, 300], via: ["#00ff00"] };
    expect((await call("fill", { x: 200, y: 150, color: "#ff0000", gradient })).error).toBe(false);
    expect(at(studio, 150)[1]).toBeGreaterThan(245);
    const placed = setup();
    await placed.call("fill", { x: 200, y: 150, color: "#ff0000", gradient: { ...gradient, via: ["#00ff00 80%"] } });
    expect(at(placed.studio, 240)[1]).toBeGreaterThan(245);
    expect(at(placed.studio, 150)[0]).toBeGreaterThan(80);
  });

  it("run down the area when they are given no direction", async () => {
    const { studio, call } = setup();
    await call("fill", { x: 100, y: 100, color: "#ff0000", gradient: { to_color: "#0000ff", from: [100, 100], to: [100, 100] } });
    expect(studio.sampleColor(200, 3)).toMatch(/^#f[0-9a-f]0000$|^#f[0-9a-f]000[0-9a-f]$/);
    expect(studio.sampleColor(200, H - 3)).toMatch(/^#0[0-9a-f]00f[0-9a-f]$/);
  });

  it("say so when a color or its place makes no sense", async () => {
    const { call } = setup();
    for (const via of [["blurple"], ["#00ff00 at 70"]]) {
      const r = await call("fill", { x: 200, y: 150, color: "#ff0000", gradient: { to_color: "#0000ff", via } });
      expect(r.error).toBe(true);
      expect(r.text).toMatch(/via/);
    }
  });
});

describe("the limits of one gesture", () => {
  it("hold for the new abilities too", () => {
    const many = Array.from({ length: LIMITS.pointsPerStroke + 1 }, (_, i) => [i * 4, 100]);
    expect(strokeSchema.safeParse({ ruler: true, points: many }).success).toBe(false);
    expect(strokeSamples([{ x: 10, y: 10 }], "normal", 1, "none", true).length).toBeGreaterThan(0);
  });
});
