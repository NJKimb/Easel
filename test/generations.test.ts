// Old recordings keep the brushes they were drawn with.

import { createCanvas, type Canvas } from "@napi-rs/canvas";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BRUSH_GENERATION, brushesOf, rasterFor } from "../src/shared/generations.js";
import { ctxOf, Raster, surface } from "../src/shared/raster.js";
import { packSample, unpackSample, type BrushName, type Sample, type StrokeStyle } from "../src/shared/types.js";
import { beginDrawing, earlierDrawing } from "../src/server/controls.js";
import { PenDriver } from "../src/server/pen.js";
import { Playback } from "../src/server/playback.js";
import { Recorder } from "../src/server/recorder.js";
import { Studio } from "../src/server/studio.js";
import type { Runner } from "../src/server/runner.js";
import { runTool, type ToolEnv } from "../src/server/tools.js";

const W = 160;
const H = 80;
const make = (w: number, h: number) => surface(createCanvas(w, h));

/** A pen that rests, then swings down and up again, with its pressure changing. */
const SAMPLES: Sample[] = [
  ...Array.from({ length: 8 }, (_, i) => ({ x: 20, y: 24, p: 0.2 + i * 0.05, t: i * 8 })),
  ...Array.from({ length: 50 }, (_, i) => ({ x: 20 + (i + 1) * 2.4, y: 24 + 32 * Math.sin((i + 1) / 16) ** 2, p: 0.55 + 0.4 * Math.sin(i / 16), t: 64 + i * 8 })),
];

const styleOf = (brush: BrushName): StrokeStyle => ({ brush, color: "#305080", size: 18, opacity: 0.9, layer: "paint", seed: 7 });

/** The average alpha in each of 4 × 2 fields after one stroke. Smudge and eraser get a bar of paint to work on. */
function fields(raster: Raster, brush: BrushName): number[] {
  const layer = createCanvas(W, H);
  const c = layer.getContext("2d");
  const source = createCanvas(W, H);
  if (brush === "smudge" || brush === "eraser") {
    c.fillStyle = "#a05030";
    c.fillRect(50, 0, 40, H);
    source.getContext("2d").drawImage(layer, 0, 0);
  }
  raster.renderStroke([ctxOf(surface(layer))], make(W, H), styleOf(brush), SAMPLES, brush === "smudge" ? surface(source) : undefined);
  const d = c.getImageData(0, 0, W, H).data;
  const sums = new Array<number>(8).fill(0);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) sums[Math.floor(y / 40) * 4 + Math.floor(x / 40)]! += d[(y * W + x) * 4 + 3]! / 1600;
  return sums;
}

/** What the brushes of the first generation made of that stroke when they were in use. Never update these. */
const FIRST: Partial<Record<BrushName, number[]>> = {
  pencil: [24.7, 16.6, 17.7, 26.5, 0.1, 58.6, 61.5, 0.2],
  ink: [48, 28.7, 28.2, 51.3, 0.2, 82.2, 84.8, 0.4],
  marker: [60.9, 29.9, 28.6, 58.7, 0.4, 80.2, 81.6, 0.6],
  brush: [17.8, 12.7, 12.9, 18.7, 0, 43.2, 45.7, 0],
  flat: [80.3, 35, 33.3, 56.7, 1, 89.8, 91.1, 1.4],
  charcoal: [16.5, 11, 16.9, 15.5, 0.1, 48.5, 47.7, 0],
  pastel: [20.5, 14.3, 16.6, 21.8, 0.2, 54.5, 54.1, 0.8],
  rake: [10.4, 8.2, 8.7, 11.2, 0.1, 27.6, 28.9, 0.2],
  smudge: [0, 191.3, 63.7, 0, 0, 191.3, 69.6, 0],
  eraser: [0, 181.8, 63.7, 0, 0, 120.6, 39.8, 0],
};
const farthest = (a: number[], b: number[]) => Math.max(...a.map((v, i) => Math.abs(v - b[i]!)));

describe("generations of brushes", () => {
  it("still make the first generation's marks", () => {
    const first = rasterFor(1, make);
    for (const [brush, was] of Object.entries(FIRST) as [BrushName, number[]][]) expect(farthest(fields(first, brush), was), brush).toBeLessThan(0.3);
  });

  it("draw differently today, so the old ones are needed", () => {
    const today = rasterFor(BRUSH_GENERATION, make);
    for (const brush of ["pencil", "brush", "charcoal", "pastel", "rake", "smudge"] as const) expect(farthest(fields(today, brush), FIRST[brush]!), brush).toBeGreaterThan(3);
  });

  it("take a recording that says nothing for the first, and fall back to today's for one from the future", () => {
    expect(brushesOf({})).toBe(1);
    expect(brushesOf({ brushes: 2 })).toBe(2);
    const today = fields(new Raster(make), "pastel");
    expect(fields(rasterFor(BRUSH_GENERATION, make), "pastel")).toEqual(today);
    expect(fields(rasterFor(99, make), "pastel")).toEqual(today);
  });

  it("let an old recording that names a newer brush draw it anyway", () => {
    expect(Math.max(...fields(rasterFor(1, make), "watercolor"))).toBeGreaterThan(5);
  });
});

describe("recordings", () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
  });

  const canvas = { width: W, height: H, paper: "#ffffff" };
  const pixels = (c: Canvas) => Buffer.from(c.getContext("2d").getImageData(0, 0, W, H).data);

  function easel() {
    const dir = mkdtempSync(join(tmpdir(), "easel-gen-"));
    temps.push(dir);
    const studio = new Studio(canvas, "runner", { maxMarks: 100, maxTurns: 50 });
    studio.setSpeed(0);
    const recorder = new Recorder(studio, dir);
    const env: ToolEnv = { studio, pen: new PenDriver(studio), mode: "runner", imageFormat: "png", glimpses: false };
    const metaFile = (id: string) => join(dir, id, "session.json");
    // the artist: nobody, for these tests
    const runner = { halt() {}, begin() {}, resolve: () => ({ model: "test", effort: "high" }) } as unknown as Runner;
    return { studio, recorder, env, runner, metaFile };
  }

  /** One pastel stroke, recorded. `brushes` rewrites what the recording says about its brushes. */
  function record(e: ReturnType<typeof easel>, id: string, brushes?: number | null) {
    e.studio.reset(canvas);
    e.recorder.begin({ id, mode: "runner", prompt: "a stroke", model: null, effort: null, canvas });
    e.studio.emit({ type: "stroke_begin", id: 1, style: styleOf("pastel") });
    e.studio.emit({ type: "pen", id: 1, x: 0, y: 0, down: true, samples: SAMPLES.map(packSample) });
    e.studio.emit({ type: "stroke_end", id: 1 });
    e.recorder.end();
    const meta = JSON.parse(readFileSync(e.metaFile(id), "utf8")) as { brushes?: number };
    const noted = meta.brushes;
    if (brushes === null) delete meta.brushes;
    else if (brushes) meta.brushes = brushes;
    if (brushes !== undefined) writeFileSync(e.metaFile(id), JSON.stringify(meta, null, 1));
    return noted;
  }

  const drawnBy = (generation: number) => {
    const layer = createCanvas(W, H);
    rasterFor(generation, make).renderStroke([ctxOf(surface(layer))], make(W, H), styleOf("pastel"), SAMPLES.map(packSample).map(unpackSample));
    return layer;
  };
  /** The largest difference in any channel. */
  const apart = (a: Buffer, b: Buffer) => a.reduce((worst, v, i) => Math.max(worst, Math.abs(v - b[i]!)), 0);

  it("note today's generation, and play back with their own", async () => {
    const e = easel();
    expect(record(e, "new")).toBe(BRUSH_GENERATION);
    record(e, "old", null);
    record(e, "future", 99);
    for (const [id, generation] of [["new", BRUSH_GENERATION], ["old", 1], ["future", BRUSH_GENERATION]] as const) {
      const p = (await Playback.open(e.recorder, id))!;
      await p.toEnd();
      expect(apart(pixels(p.layers.paint), pixels(drawnBy(generation))), id).toBe(0);
    }
    expect(apart(pixels(drawnBy(1)), pixels(drawnBy(BRUSH_GENERATION)))).toBeGreaterThan(60);
  });

  it("carry an old drawing on from the picture it was, with today's brushes, as a new recording", async () => {
    const e = easel();
    record(e, "old", null);
    const p = (await Playback.open(e.recorder, "old"))!;
    await p.toEnd();
    const was = pixels(p.layers.paint);
    beginDrawing(e, { prompt: "go on", sheet: canvas, earlier: await earlierDrawing(e, "old") });
    const { id } = e.recorder.current!;
    expect(pixels(e.studio.layers.paint).equals(was)).toBe(true);
    const r = await runTool("draw", { tool: "charcoal", size: 20, color: "#702020", strokes: [{ points: [[20, 60], [140, 20]] }] }, e.env);
    expect(r.isError).toBeFalsy();
    const now = pixels(e.studio.layers.paint);
    e.recorder.end();
    expect(e.recorder.find(id)).toMatchObject({ brushes: BRUSH_GENERATION, continuedFrom: "old" });
    const again = (await Playback.open(e.recorder, id))!;
    await again.toEnd();
    expect(pixels(again.layers.paint).equals(now)).toBe(true);
  });
});
