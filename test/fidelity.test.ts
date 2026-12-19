import { describe, expect, it } from "vitest";
import { strokeSamples } from "../src/shared/motion.js";
import { flattenPath } from "../src/shared/svgpath.js";
import { PenDriver } from "../src/server/pen.js";
import { Studio } from "../src/server/studio.js";
import { runTool, type ToolEnv, type ToolResult } from "../src/server/tools.js";
import { drawSchema, jsonSchema } from "../src/server/validate.js";

function setup(extra: Partial<ToolEnv> = {}) {
  const studio = new Studio({ width: 600, height: 400, paper: "#ffffff" }, "runner", { maxMarks: 200, maxTurns: 20 });
  studio.setSpeed(0);
  const pen = new PenDriver(studio);
  const env: ToolEnv = { studio, pen, mode: "runner", imageFormat: "png", glimpses: false, ...extra };
  return { studio, env };
}

const textOf = (r: ToolResult) => r.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
const ok = (d: string) => {
  const r = flattenPath(d, 48);
  if (!r.ok) throw new Error(r.error);
  return r;
};

describe("SVG path strokes", () => {
  it("follows lines, and relative commands from the current point", () => {
    expect(ok("M 100 200 L 300 200 L 300 400").points).toEqual([
      { x: 100, y: 200 },
      { x: 300, y: 200, corner: true },
      { x: 300, y: 400 },
    ]);
    const box = ok("m 10 10 l 20 0 v 20 h -20 z");
    expect(box.points.map((p) => [p.x, p.y])).toEqual([
      [10, 10],
      [30, 10],
      [30, 30],
      [10, 30],
      [10, 10],
    ]);
    expect(box.segments).toBe(4);
  });

  it("flattens curves and arcs onto their true shape", () => {
    const c = ok("M 0 0 C 0 100, 100 100, 100 0").points;
    expect(c[c.length - 1]).toEqual({ x: 100, y: 0 });
    expect(Math.max(...c.map((p) => p.y))).toBeCloseTo(75, 0); // a cubic's midpoint here is at y = 75

    const a = ok("M 100 100 A 50 50 0 0 1 200 100").points; // clockwise on screen: over the top
    for (const p of a) expect(Math.hypot(p.x - 150, p.y - 100)).toBeCloseTo(50, 0);
    expect(Math.min(...a.map((p) => p.y))).toBeCloseTo(50, 0);

    const t = ok("M 0 0 Q 50 100 100 0 T 200 0").points; // T mirrors the control point upwards
    expect(Math.max(...t.map((p) => p.y))).toBeCloseTo(50, 0);
    expect(Math.min(...t.map((p) => p.y))).toBeCloseTo(-50, 0);

    expect(flattenPath("M10 10a5 5 0 1010 0", 48).ok).toBe(true); // compact arc flags
  });

  it("keeps straight segments straight and their corners sharp, however gentle the turn", () => {
    // a wall going up into a roof: a 53° turn, which loose waypoints would round off
    const path = ok("M 300 600 L 300 340 L 512 180 L 724 340");
    expect(path.points.filter((p) => p.corner).map((p) => [p.x, p.y])).toEqual([
      [300, 340],
      [512, 180],
    ]);
    const samples = strokeSamples(path.points, "normal", 7);
    const wall = samples.filter((p) => p.y > 360 && p.y < 580);
    expect(Math.max(...wall.map((p) => Math.abs(p.x - 300)))).toBeLessThan(1.5); // only the hand's tremor
    const corner = Math.min(...samples.map((p) => Math.hypot(p.x - 300, p.y - 340)));
    expect(corner).toBeLessThan(1.5);
    // a smooth join between two curves is not a corner
    expect(ok("M 0 100 C 50 0, 100 0, 150 100 S 250 200, 300 100").points.some((p) => p.corner)).toBe(false);
  });

  it("explains what is wrong with a bad path", () => {
    const err = (d: string) => {
      const r = flattenPath(d, 3);
      return r.ok ? "" : r.error;
    };
    expect(err("L 10 10")).toMatch(/must start with M/);
    expect(err("M 0 0")).toMatch(/at least one drawing command/);
    expect(err("M 0 0 L 10 10 M 50 50 L 60 60")).toMatch(/only one M/);
    expect(err("M 0 0 C 1 2 3")).toMatch(/C expects 6 values/);
    expect(err("M 0 0 L 1 1 L 2 2 L 3 3 L 4 4")).toMatch(/at most 3 segments/);
    expect(err("M 0 0 X 5 5")).toMatch(/not a path command/);
  });

  it("draws a path stroke, and is offered to the model in the draw schema", async () => {
    const { studio, env } = setup();
    const r = await runTool("draw", { tool: "ink", strokes: [{ path: "M 100 300 C 200 100, 400 100, 500 300" }] }, env);
    expect(r.isError).toBeFalsy();
    expect(studio.marks).toHaveLength(1);
    expect(textOf(r)).toMatch(/Stroke ends: #1 \(\d+, \d+\)→\(\d+, \d+\)/);
    const off = await runTool("draw", { tool: "ink", strokes: [{ path: "M 100 300 L 900 300" }] }, env);
    expect(off.isError).toBe(true);
    expect(textOf(off)).toMatch(/off the canvas/);
    const js = jsonSchema(drawSchema) as { properties: { strokes: { items: { properties: Record<string, unknown> } } } };
    expect(Object.keys(js.properties.strokes.items.properties)).toContain("path");
  });
});

describe("stroke ends", () => {
  it("reports where strokes end and which ends stopped just short of other ink", async () => {
    const { env } = setup();
    await runTool("draw", { tool: "ink", size: 4, strokes: [{ points: [[100, 100], [300, 100]] }] }, env);
    const r = await runTool("draw", { tool: "ink", size: 4, strokes: [{ points: [[200, 300], [200, 108]] }, { points: [[400, 300], [400, 102]] }] }, env);
    const t = textOf(r);
    expect(t).toMatch(/Near misses, not touching: #1's end stopped \d+ px from ink at \(\d+, 10[0-2]\)/);
    expect(t).not.toMatch(/#2's end/); // that one touches the line
    expect(t).toMatch(/close the gap/);
  });

  it("calls a loop a loop and a dot a dot", async () => {
    const { env } = setup();
    const r = await runTool("draw", { tool: "ink", strokes: [{ ellipse: { cx: 300, cy: 200, rx: 80, ry: 50 } }, { points: [[50, 50]] }] }, env);
    expect(textOf(r)).toMatch(/#1 a closed loop from/);
    expect(textOf(r)).toMatch(/#2 a dot at \(50, 50\)/);
  });
});

describe("measure", () => {
  it("finds separate shapes with their bounds, and where a row crosses them", async () => {
    const { env } = setup();
    await runTool("draw", { tool: "ink", size: 4, strokes: [{ ellipse: { cx: 150, cy: 200, rx: 60, ry: 60 } }, { ellipse: { cx: 420, cy: 200, rx: 40, ry: 80 } }] }, env);
    const r = await runTool("measure", { layer: "lines", row: 200 }, env);
    const t = textOf(r);
    expect(t).toMatch(/2 separate shapes, largest first/);
    const boxes = [...t.matchAll(/#\d x (\d+)–(\d+), y (\d+)–(\d+)/g)].map((m) => m.slice(1).map(Number));
    // the circle r=60 around (150, 200) and the 40×80 ellipse around (420, 200), give or take the hand's wobble
    const near = (b: number[], want: number[]) => b.every((v, i) => Math.abs(v - want[i]!) <= 12);
    expect(boxes.some((b) => near(b, [90, 210, 140, 260]))).toBe(true);
    expect(boxes.some((b) => near(b, [380, 460, 120, 280]))).toBe(true);
    expect(t).toMatch(/Along y = 200, marks at x .*,.*,.*,/); // four crossings: two per loop
    const empty = await runTool("measure", { region: { x: 520, y: 10, width: 60, height: 60 } }, env);
    expect(textOf(empty)).toMatch(/No marks/);
  });
});

describe("preview", () => {
  it("shows strokes as a ghost without drawing them", async () => {
    const { studio, env } = setup();
    await runTool("draw", { tool: "ink", strokes: [{ points: [[100, 100], [300, 100]] }] }, env);
    const r = await runTool("preview", { tool: "ink", strokes: [{ points: [[100, 200], [300, 200]] }, { path: "M 100 300 Q 200 250 300 300" }] }, env);
    expect(r.isError).toBeFalsy();
    expect(studio.marks).toHaveLength(1); // still only the first line
    expect(textOf(r)).toMatch(/Preview only, nothing was drawn/);
    expect(textOf(r)).toMatch(/Stroke ends: #1/);
    expect(r.content.some((c) => c.type === "image")).toBe(true);
    expect(studio.feed.some((f) => f.kind === "look" && f.text.startsWith("Previewed 2 strokes"))).toBe(true);
  });
});

describe("review before signing", () => {
  it("returns the reviewer's notes once, then signs", async () => {
    const asked: string[] = [];
    const { studio, env } = setup({
      critique: true,
      critic: async (req) => {
        asked.push(req.title);
        expect(req.image.width).toBe(600);
        return "The sun at (500, 80) is too small: redraw it about 120 px across.";
      },
    });
    await runTool("draw", { tool: "ink", strokes: [{ points: [[100, 300], [500, 300]] }] }, env);
    const first = await runTool("finish", { title: "Dawn" }, env);
    expect(first.finished).toBeUndefined();
    expect(textOf(first)).toMatch(/a reviewer looked at the drawing/);
    expect(textOf(first)).toMatch(/The sun at \(500, 80\)/);
    expect(studio.feed.some((f) => f.kind === "review")).toBe(true);
    const second = await runTool("finish", { title: "Dawn" }, env);
    expect(second.finished?.title).toBe("Dawn");
    expect(asked).toEqual(["Dawn"]);
  });

  it("asks the artist to review it itself when no reviewer is available", async () => {
    const { env } = setup({ critique: true, critic: async () => null });
    const first = await runTool("finish", { title: "Empty" }, env);
    expect(first.finished).toBeUndefined();
    expect(textOf(first)).toMatch(/review it once with fresh eyes/);
    expect((await runTool("finish", { title: "Empty" }, env)).finished).toBeTruthy();
  });

  it("signs straight away when reviews are off", async () => {
    const { env } = setup();
    expect((await runTool("finish", { title: "Quick" }, env)).finished).toBeTruthy();
  });
});
