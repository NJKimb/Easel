// Masks: `inside` keeps a draw call's paint within an inked shape.

import { createCanvas, loadImage } from "@napi-rs/canvas";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ServerMsg } from "../src/shared/protocol.js";
import { ctxOf, Raster, StrokeRenderer, surface } from "../src/shared/raster.js";
import { unpackSample, type PackedSample, type StrokeStyle } from "../src/shared/types.js";
import { LiveInk } from "../src/server/live-ink.js";
import { PenDriver } from "../src/server/pen.js";
import { Playback } from "../src/server/playback.js";
import { Recorder } from "../src/server/recorder.js";
import { Studio, type StudioEvent } from "../src/server/studio.js";
import { runTool, type ToolEnv } from "../src/server/tools.js";

const W = 400;
const H = 300;

function setup() {
  const studio = new Studio({ width: W, height: H, paper: "#ffffff" }, "runner", { maxMarks: 200, maxTurns: 50 });
  studio.setSpeed(0);
  const pen = new PenDriver(studio);
  const live = new LiveInk(studio, pen);
  const env: ToolEnv = { studio, pen, mode: "runner", imageFormat: "png", glimpses: false, claimLiveInk: (id) => live.claim(id) };
  const events: StudioEvent[] = [];
  studio.on((e) => events.push(e));
  const call = async (name: string, input: object, id?: string) => {
    const r = await runTool(name, input, env, id);
    return { error: !!r.isError, text: r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"), images: r.content.filter((c) => c.type === "image").length };
  };
  return { studio, pen, live, env, events, call };
}

type Setup = ReturnType<typeof setup>;

const alpha = (studio: Studio, layer: "paint" | "lines" | "highlights") => {
  const d = studio.ctx(layer).getImageData(0, 0, W, H).data;
  return (x: number, y: number) => d[(y * W + x) * 4 + 3]!;
};
const paint = (studio: Studio) => Buffer.from(studio.ctx("paint").getImageData(0, 0, W, H).data);

/** A box of 4 px ink from (x0, y0) to (x1, y1); `gap` px are left open in the middle of its top. */
async function box(s: Setup, x0: number, y0: number, x1: number, y1: number, gap = 0) {
  const mid = (x0 + x1) / 2;
  const r = await s.call("draw", {
    tool: "ink",
    size: 4,
    strokes: [{ ruler: true, points: [[mid + gap / 2, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0], [mid - gap / 2, y0]] }],
  });
  expect(r.error).toBe(false);
}

/** Painted pixels farther than `slack` px outside the box. */
function spilled(studio: Studio, x0: number, y0: number, x1: number, y1: number, slack = 3): string[] {
  const a = alpha(studio, "paint");
  const out: string[] = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (a(x, y) && (x < x0 - slack || x >= x1 + slack || y < y0 - slack || y >= y1 + slack)) out.push(`${x},${y}`);
  return out.slice(0, 5);
}

/** A broad stroke right across the sheet. */
const across = { points: [[10, 150], [390, 150]] };

describe("drawing inside a shape", () => {
  it("lets nothing land outside it, with any brush, and says how big it is", async () => {
    for (const tool of ["brush", "watercolor", "spatter", "marker", "flat", "charcoal", "pastel", "rake"]) {
      const s = setup();
      await box(s, 120, 80, 280, 220);
      const r = await s.call("draw", { tool, size: 200, color: "#c04020", inside: [200, 150], strokes: [across] });
      expect(r.error).toBe(false);
      expect(spilled(s.studio, 120, 80, 280, 220), tool).toEqual([]);
      const a = alpha(s.studio, "paint");
      let covered = 0;
      for (let y = 90; y < 210; y++) for (let x = 130; x < 270; x++) if (a(x, y)) covered++;
      expect(covered / (140 * 120), tool).toBeGreaterThan(tool === "spatter" ? 0.02 : 0.5);
      const area = Number(/: (\d+) px \(/.exec(r.text)?.[1]);
      expect(area).toBeGreaterThan(156 * 136);
      expect(area).toBeLessThan(166 * 146);
    }
  });

  it("tucks paint under the ink but stops highlights at its edge", async () => {
    const s = setup();
    await box(s, 120, 80, 280, 220);
    await s.call("draw", { tool: "flat", size: 200, inside: [200, 150], strokes: [across] });
    await s.call("draw", { tool: "flat", size: 200, inside: [200, 150], layer: "highlights", strokes: [across] });
    expect(alpha(s.studio, "lines")(121, 150)).toBeGreaterThan(200);
    expect(alpha(s.studio, "paint")(121, 150)).toBeGreaterThan(200);
    expect(alpha(s.studio, "highlights")(121, 150)).toBeLessThan(10);
    expect(alpha(s.studio, "highlights")(125, 150)).toBe(255);
  });

  it("closes small gaps in the outline and says where they are", async () => {
    const s = setup();
    await box(s, 120, 80, 280, 220, 12);
    const r = await s.call("draw", { tool: "brush", size: 200, inside: [200, 150], strokes: [across] });
    expect(r.error).toBe(false);
    expect(spilled(s.studio, 120, 80, 280, 220, 8)).toEqual([]);
    expect(r.text).toMatch(/open near \((19|20)\d, (7|8)\d\)/);
  });

  it("joins the areas around several points", async () => {
    const s = setup();
    await box(s, 40, 80, 140, 220);
    await box(s, 240, 80, 340, 220);
    await s.call("draw", { tool: "flat", size: 60, inside: [[90, 150], [290, 150]], strokes: [across] });
    const a = alpha(s.studio, "paint");
    expect([a(90, 150), a(190, 150), a(290, 150), a(380, 150)]).toEqual([255, 0, 255, 0]);
  });

  it("warns when the mask covers most of the sheet", async () => {
    const s = setup();
    await box(s, 120, 80, 280, 220);
    const r = await s.call("draw", { tool: "brush", size: 100, inside: [20, 20], strokes: [across] });
    expect(r.text).toMatch(/right for a background; if you meant a smaller shape/);
    expect(alpha(s.studio, "paint")(200, 150)).toBe(0); // the box is not part of the background
  });

  it("explains what is wrong with a point, and draws nothing", async () => {
    const s = setup();
    const blank = await s.call("draw", { tool: "brush", inside: [200, 150], strokes: [across] });
    expect(blank.text).toMatch(/no ink on the lines layer closes off an area/);
    await box(s, 120, 80, 280, 220);
    const onInk = await s.call("draw", { tool: "brush", inside: [120, 150], strokes: [across] });
    expect(onInk.text).toMatch(/is on an ink line.*e\.g\. \(12\d, 150\).*\(11\d, 150\)/);
    const off = await s.call("draw", { tool: "brush", inside: [500, 150], strokes: [across] });
    expect(off.text).toMatch(/off the canvas/);
    const odd = await s.call("draw", { tool: "brush", inside: [200, 150, 3], strokes: [across] });
    expect([blank.error, onInk.error, off.error, odd.error]).toEqual([true, true, true, true]);
    expect(s.studio.marks).toHaveLength(1);
    expect(s.events.some((e) => e.type === "stencil")).toBe(false);
  });

  it("smudges only what lies inside", async () => {
    const s = setup();
    await s.call("draw", { tool: "flat", size: 60, color: "#ff0000", strokes: [{ points: [[20, 150], [118, 150]] }] });
    await s.call("draw", { tool: "flat", size: 60, color: "#0000ff", strokes: [{ points: [[124, 150], [380, 150]] }] });
    await box(s, 120, 80, 280, 220);
    const before = paint(s.studio);
    await s.call("draw", { tool: "smudge", size: 50, inside: [200, 150], strokes: [across] });
    const after = paint(s.studio);
    const px = (b: Buffer, x: number, y: number) => [...b.subarray((y * W + x) * 4, (y * W + x) * 4 + 4)];
    expect(px(after, 100, 150)).toEqual(px(before, 100, 150));
    expect(px(after, 300, 150)).toEqual(px(before, 300, 150));
    for (let x = 128; x < 160; x++) expect(px(after, x, 150)[0], `red dragged in at ${x}`).toBeLessThan(40);
  });

  it("says so when a previewed stroke misses the area altogether", async () => {
    const { call } = setup();
    await call("draw", { tool: "ink", strokes: [{ ellipse: { cx: 100, cy: 100, rx: 50, ry: 50 } }] });
    const said = (await call("preview", { tool: "brush", size: 30, inside: [100, 100], strokes: [{ points: [[220, 200], [280, 200]] }] })).text;
    expect(said).toContain("None of it would land on the paper");
    expect(said).not.toContain("They would span");
  });

  it("previews with the mask in place, without drawing", async () => {
    const s = setup();
    await box(s, 120, 80, 280, 220);
    const r = await s.call("preview", { tool: "brush", size: 80, inside: [200, 150], strokes: [across] });
    expect(r.error).toBe(false);
    expect(r.images).toBe(1);
    expect(r.text).toMatch(/They would stay inside the inked area around \(200, 150\)/);
    expect(s.studio.marks).toHaveLength(1);
    expect((await s.call("preview", { tool: "brush", inside: [120, 150], strokes: [across] })).error).toBe(true);
  });
});

describe("masks over time", () => {
  it("undo redraws a masked stroke exactly as it was, even after its outline is gone", async () => {
    const s = setup();
    await box(s, 120, 80, 280, 220);
    await s.call("draw", { tool: "watercolor", size: 120, color: "#2060a0", inside: [200, 150], strokes: [across] });
    const shaded = paint(s.studio);
    await s.call("clear_layer", { layer: "lines" });
    await box(s, 20, 20, 380, 280);
    await s.call("draw", { tool: "brush", size: 40, color: "#a03020", strokes: [across] });
    expect(paint(s.studio).equals(shaded)).toBe(false);
    await s.call("undo", { count: 1 });
    expect(paint(s.studio).equals(shaded)).toBe(true);
  });

  it("shares one mask between calls that use the same area", async () => {
    const s = setup();
    await box(s, 120, 80, 280, 220);
    for (const [x, y] of [[200, 150], [150, 100], [270, 210]]) await s.call("draw", { tool: "brush", inside: [x, y], strokes: [across] });
    const ids = s.studio.marks.flatMap((m) => (m.kind === "stroke" && m.style.stencil !== undefined ? [m.style.stencil] : []));
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(1);
    expect(s.events.filter((e) => e.type === "stencil")).toHaveLength(1);
  });

  it("holds for live ink: the mask is cut after earlier ink has dried, and the call reuses the strokes", async () => {
    const s = setup();
    await box(s, 120, 80, 280, 220);
    const strokes = [across, { points: [[10, 180], [390, 180]] }, { points: [[10, 110], [390, 110]] }];
    const input = { tool: "brush", size: 60, inside: [200, 150], strokes };
    s.live.beginMessage();
    s.live.blockStart({ type: "tool_use", id: "m1", name: "draw" });
    s.live.inputSnapshot({ ...input, strokes: strokes.slice(0, 2) });
    await s.pen.idle();
    expect(s.studio.marks).toHaveLength(2); // the box and the first stroke
    expect(spilled(s.studio, 120, 80, 280, 220)).toEqual([]);
    s.live.blockDone({ type: "tool_use", id: "m1", input });
    const r = await s.call("draw", input, "m1");
    expect(r.error).toBe(false);
    expect(r.text).toMatch(/Paint stayed inside/);
    expect(s.studio.marks).toHaveLength(4);
    expect(spilled(s.studio, 120, 80, 280, 220)).toEqual([]);
  });

  it("takes live strokes back when the finished call has another mask, and draws none if there is no area", async () => {
    const s = setup();
    await box(s, 40, 80, 140, 220);
    await box(s, 240, 80, 340, 220);
    const strokes = [across, { points: [[10, 180], [390, 180]] }];
    s.live.beginMessage();
    s.live.blockStart({ type: "tool_use", id: "m2", name: "draw" });
    s.live.inputSnapshot({ tool: "flat", inside: [90, 150], strokes });
    await s.pen.idle();
    await s.call("draw", { tool: "flat", inside: [290, 150], strokes }, "m2");
    const a = alpha(s.studio, "paint");
    expect([a(90, 150), a(290, 150)]).toEqual([0, 255]);

    s.live.beginMessage();
    s.live.blockStart({ type: "tool_use", id: "m3", name: "draw" });
    s.live.inputSnapshot({ tool: "flat", inside: [40, 150], strokes }); // on the ink
    await s.pen.idle();
    const r = await s.call("draw", { tool: "flat", inside: [40, 150], strokes }, "m3");
    expect(r.error).toBe(true);
    expect(s.studio.marks).toHaveLength(4);
  });
});

describe("masks reach everyone who shows the drawing", () => {
  const root = mkdtempSync(join(tmpdir(), "easel-masks-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("sends the mask before the first stroke that uses it, again after another one, and to newcomers", async () => {
    const s = setup();
    await box(s, 40, 80, 140, 220);
    await box(s, 240, 80, 340, 220);
    expect(s.studio.stencilShown()).toBeNull();
    for (const x of [90, 290, 90]) await s.call("draw", { tool: "brush", inside: [x, 150], strokes: [across] });
    let shown: number | undefined;
    const order: number[] = [];
    for (const e of s.events) {
      if (e.type === "stencil") order.push((shown = e.id));
      if (e.type === "stroke_begin" && e.style.stencil !== undefined) expect(e.style.stencil).toBe(shown);
    }
    expect(order).toEqual([1, 2, 1]);
    expect(s.studio.stencilShown()).toMatchObject({ id: 1, png: expect.stringMatching(/^data:image\/png;base64,/) });
  });

  it("gives a viewer all it needs to draw the same stroke, wet and dry", async () => {
    for (const tool of ["brush", "watercolor", "spatter", "marker", "charcoal", "rake"]) {
      const s = setup();
      await box(s, 120, 80, 280, 220);
      s.events.length = 0;
      await s.call("draw", { tool, size: 90, color: "#305080", inside: [200, 150], strokes: [{ points: [[60, 110], [200, 190], [340, 120]] }] });

      // what a browser does with these events, a few samples at a time
      let style!: StrokeStyle;
      let mask = createCanvas(W, H);
      const packed: PackedSample[] = [];
      for (const e of s.events) {
        if (e.type === "stencil") mask.getContext("2d").drawImage(await loadImage(Buffer.from(e.png.split(",")[1]!, "base64")), 0, 0);
        if (e.type === "stroke_begin") style = e.style;
        if (e.type === "pen" && e.samples) packed.push(...e.samples);
      }
      const raster = new Raster((w, h) => surface(createCanvas(w, h)));
      const wet = createCanvas(W, H);
      const dried = createCanvas(W, H);
      const pen = new StrokeRenderer(raster, ctxOf(surface(wet)), style);
      for (let i = 0; i < packed.length; i += 3) pen.add(packed.slice(i, i + 3).map(unpackSample));
      pen.done();
      const all = { x: 0, y: 0, w: W, h: H };
      raster.settle(ctxOf(surface(wet)), all, style, surface(mask));
      raster.dry(ctxOf(surface(dried)), surface(wet), style, all);

      const theirs = dried.getContext("2d").getImageData(0, 0, W, H).data;
      const ours = paint(s.studio);
      let worst = 0;
      for (let i = 0; i < ours.length; i++) worst = Math.max(worst, Math.abs(ours[i]! - theirs[i]!));
      expect(worst, tool).toBeLessThanOrEqual(1);
    }
  });

  it("records each mask once, as a file, and plays the drawing back the same", async () => {
    const s = setup();
    const recorder = new Recorder(s.studio, root);
    recorder.begin({ id: "masked", mode: "runner", prompt: "boxes", model: null, effort: null, canvas: { width: W, height: H, paper: "#ffffff" } } as never);
    await box(s, 40, 80, 140, 220);
    await box(s, 240, 80, 340, 220);
    for (const x of [90, 290, 90]) await s.call("draw", { tool: "watercolor", size: 70, color: "#208060", inside: [x, 150], strokes: [across] });
    recorder.end();

    const lines = readFileSync(join(root, "masked", "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as ServerMsg);
    const stencils = lines.flatMap((e) => (e.type === "stencil" ? [e] : []));
    expect(stencils.map((e) => e.id)).toEqual([1, 2, 1]);
    expect(stencils[0]!.png).toBe(stencils[2]!.png);
    for (const e of stencils) {
      expect(e.png).toMatch(/\/files\/[^/]+\.png$/);
      expect(existsSync(join(root, "masked", "files", e.png.split("/").at(-1)!))).toBe(true);
    }

    const playback = (await Playback.open(recorder, "masked"))!;
    await playback.toEnd();
    expect(playback.problems).toBe(0);
    const replayed = playback.layers.paint.getContext("2d").getImageData(0, 0, W, H).data;
    const ours = paint(s.studio);
    expect(ours.equals(Buffer.from(replayed))).toBe(true);
  });
});
