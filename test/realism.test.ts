import { describe, expect, it } from "vitest";
import { strokeSamples } from "../src/shared/motion.js";
import { LAYERS } from "../src/shared/types.js";
import { PenDriver } from "../src/server/pen.js";
import { Studio } from "../src/server/studio.js";
import { runTool, type ToolEnv } from "../src/server/tools.js";

function setup() {
  const studio = new Studio({ width: 400, height: 300, paper: "#ffffff" }, "runner", { maxMarks: 200, maxTurns: 50 });
  studio.setSpeed(0);
  const pen = new PenDriver(studio);
  const env: ToolEnv = { studio, pen, mode: "runner", imageFormat: "png", glimpses: false };
  return { studio, env };
}

function layerPixel(studio: Studio, layer: "paint" | "lines" | "highlights" | "sketch", x: number, y: number) {
  const d = studio.ctx(layer).getImageData(Math.round(x), Math.round(y), 1, 1).data;
  return { r: d[0]!, g: d[1]!, b: d[2]!, a: d[3]! };
}

function viewPixel(studio: Studio, x: number, y: number) {
  const d = studio.view().getContext("2d").getImageData(Math.round(x), Math.round(y), 1, 1).data;
  return { r: d[0]!, g: d[1]!, b: d[2]!, a: d[3]! };
}

async function drawBox(env: ToolEnv, x0: number, y0: number, x1: number, y1: number) {
  const r = await runTool(
    "draw",
    {
      tool: "ink",
      size: 6,
      color: "#111111",
      layer: "lines",
      strokes: [{ path: `M ${x0} ${y0} L ${x1} ${y0} L ${x1} ${y1} L ${x0} ${y1} Z` }],
    },
    env,
  );
  expect(r.isError).toBeFalsy();
}

describe("realism capabilities", () => {
  it("places highlights above lines and below sketch, without blocking fill walls", async () => {
    expect(LAYERS.indexOf("highlights")).toBeGreaterThan(LAYERS.indexOf("lines"));
    expect(LAYERS.indexOf("highlights")).toBeLessThan(LAYERS.indexOf("sketch"));

    const { studio, env } = setup();
    await drawBox(env, 80, 60, 320, 240);

    // Draw a bright highlight stroke across the vertical divider area and across the top ink line.
    const hi = await runTool(
      "draw",
      {
        tool: "ink",
        layer: "highlights",
        color: "#ffe040",
        size: 10,
        opacity: 1,
        strokes: [{ path: "M 200 40 L 200 260" }],
      },
      env,
    );
    expect(hi.isError).toBeFalsy();

    // Highlights appear above the ink line at (200, 60).
    const onIntersection = viewPixel(studio, 200, 60);
    expect(onIntersection.r).toBeGreaterThan(200);
    expect(onIntersection.g).toBeGreaterThan(180);
    expect(onIntersection.b).toBeLessThan(120);

    // The highlights stroke must NOT act as a fill wall when filling from the left side of the box.
    const filled = await runTool("fill", { x: 130, y: 150, color: "#2f61c0" }, env);
    expect(filled.isError).toBeFalsy();

    const leftPaint = layerPixel(studio, "paint", 130, 150);
    const rightPaint = layerPixel(studio, "paint", 270, 150);
    expect(leftPaint.a).toBe(255);
    expect(rightPaint.a).toBe(255);
    expect(rightPaint.b).toBeGreaterThan(170);
    expect(rightPaint.r).toBeLessThan(80);
  });

  it("draws charcoal, pastel, rake, and smudge cleanly and replays through undo", async () => {
    const { studio, env } = setup();

    // Seed some base paint so smudge has pigment to work with.
    const base = await runTool(
      "draw",
      {
        tool: "brush",
        color: "#d23a2f",
        size: 32,
        opacity: 1,
        layer: "paint",
        strokes: [{ points: [[60, 150], [180, 150]] }],
      },
      env,
    );
    expect(base.isError).toBeFalsy();

    const snapshots: Buffer[] = [studio.view().encodeSync("png")];
    const tools = ["charcoal", "pastel", "rake", "smudge"] as const;

    for (let i = 0; i < tools.length; i++) {
      const tool = tools[i]!;
      const res = await runTool(
        "draw",
        {
          tool,
          color: tool === "smudge" ? "#000000" : "#224466",
          size: 20,
          layer: "paint",
          strokes: [{ points: [[80 + i * 20, 120 + i * 15], [220 + i * 20, 120 + i * 15]] }],
        },
        env,
      );
      expect(res.isError).toBeFalsy();
      snapshots.push(studio.view().encodeSync("png"));
    }

    // Undo each new brush stroke in reverse and verify exact replay fidelity.
    for (let i = tools.length - 1; i >= 0; i--) {
      const u = await runTool("undo", { count: 1 }, env);
      expect(u.isError).toBeFalsy();
      const after = studio.view().encodeSync("png");
      expect(Buffer.compare(after, snapshots[i]!)).toBe(0);
    }
  });

  it("supports blend: 'clip' (source-atop) and blend: 'multiply'", async () => {
    const { studio, env } = setup();

    // Paint a solid warm rect on the paint layer.
    const pctx = studio.ctx("paint");
    pctx.fillStyle = "#e8d0b0";
    pctx.fillRect(100, 100, 100, 100);
    const beforeInside = layerPixel(studio, "paint", 150, 150);

    // Clip-blend stroke spanning well outside the painted rect on both sides.
    const clipped = await runTool(
      "draw",
      {
        tool: "brush",
        layer: "paint",
        color: "#c03020",
        size: 24,
        opacity: 1,
        blend: "clip",
        strokes: [{ path: "M 50 150 L 250 150" }],
      },
      env,
    );
    expect(clipped.isError).toBeFalsy();

    // Inside the painted rect, color changed toward red.
    const afterInside = layerPixel(studio, "paint", 150, 150);
    expect(afterInside.a).toBe(255);
    expect(afterInside.r).toBeGreaterThan(afterInside.b + 40);
    expect(afterInside.g).toBeLessThan(beforeInside.g);

    // Adjacent blank pixels outside the rect stayed untouched (transparent).
    expect(layerPixel(studio, "paint", 70, 150).a).toBe(0);
    expect(layerPixel(studio, "paint", 230, 150).a).toBe(0);

    // Multiply blend darkens underlying paint.
    const baseAtMul = layerPixel(studio, "paint", 150, 120);
    const mul = await runTool(
      "draw",
      {
        tool: "brush",
        layer: "paint",
        color: "#6080b0",
        size: 24,
        opacity: 0.85,
        blend: "multiply",
        strokes: [{ path: "M 120 120 L 180 120" }],
      },
      env,
    );
    expect(mul.isError).toBeFalsy();

    const afterMul = layerPixel(studio, "paint", 150, 120);
    expect(afterMul.r).toBeLessThan(baseAtMul.r);
    expect(afterMul.g).toBeLessThan(baseAtMul.g);
    expect(afterMul.b).toBeLessThan(baseAtMul.b);
  });

  it("supports taper: 'none' (uniform ends) and taper: 'end' (end-only taper)", async () => {
    const pts = [
      { x: 20, y: 100 },
      { x: 300, y: 100 },
    ];

    const none = strokeSamples(pts, "normal", 42, "none");
    const end = strokeSamples(pts, "normal", 42, "end");
    const start = none[0]!.p;
    const finish = none[none.length - 1]!.p;

    // taper: "none" keeps start and end pressure high and symmetric.
    expect(start).toBeGreaterThan(0.7);
    expect(finish).toBeGreaterThan(0.7);
    expect(Math.abs(start - finish)).toBeLessThan(0.1);

    // taper: "end" keeps start full while tapering the end down steeply.
    const endStart = end[0]!.p;
    const endFinish = end[end.length - 1]!.p;
    expect(endStart).toBeGreaterThan(0.7);
    expect(endFinish).toBeLessThan(0.3);
    expect(endFinish).toBeLessThan(endStart * 0.4);

    // Verify both also pass through runTool("draw", ...).
    const { studio, env } = setup();
    const res = await runTool(
      "draw",
      {
        tool: "ink",
        strokes: [
          { path: "M 40 80 L 320 80", taper: "none" },
          { path: "M 40 160 L 320 160", taper: "end" },
        ],
      },
      env,
    );
    expect(res.isError).toBeFalsy();
    expect(studio.marks).toHaveLength(2);
    const m0 = studio.marks[0]!;
    const m1 = studio.marks[1]!;
    if (m0.kind === "stroke" && m1.kind === "stroke") {
      expect(m0.samples[m0.samples.length - 1]!.p).toBeGreaterThan(0.7);
      expect(m1.samples[0]!.p).toBeGreaterThan(0.7);
      expect(m1.samples[m1.samples.length - 1]!.p).toBeLessThan(0.3);
    }
  });

  it("supports fill with opacity < 1 and linear gradient (including combined)", async () => {
    const { studio, env } = setup();
    await drawBox(env, 40, 40, 180, 260);
    await drawBox(env, 210, 40, 360, 260);

    // Translucent solid fill blends over white paper.
    const solid = await runTool("fill", { x: 110, y: 150, color: "#0000ff", opacity: 0.5 }, env);
    expect(solid.isError).toBeFalsy();
    const rawSolid = layerPixel(studio, "paint", 110, 150);
    expect(rawSolid.a).toBeGreaterThan(120);
    expect(rawSolid.a).toBeLessThan(136);
    const blendedSolid = viewPixel(studio, 110, 150);
    expect(blendedSolid.r).toBeGreaterThan(100);
    expect(blendedSolid.g).toBeGreaterThan(100);
    expect(blendedSolid.b).toBeGreaterThan(240);

    // Translucent linear gradient fill transitions top -> bottom while preserving opacity.
    const grad = await runTool(
      "fill",
      {
        x: 285,
        y: 150,
        color: "#e04030",
        opacity: 0.6,
        gradient: { to_color: "#2f61c0", style: "linear" },
      },
      env,
    );
    expect(grad.isError).toBeFalsy();

    const top = layerPixel(studio, "paint", 285, 70);
    const mid = layerPixel(studio, "paint", 285, 150);
    const bot = layerPixel(studio, "paint", 285, 230);

    // Gradient progression from red-orange (top) to blue (bottom).
    expect(top.r).toBeGreaterThan(top.b);
    expect(bot.b).toBeGreaterThan(bot.r);
    expect(mid.r).toBeLessThan(top.r);
    expect(mid.r).toBeGreaterThan(bot.r);
    expect(mid.b).toBeGreaterThan(top.b);
    expect(mid.b).toBeLessThan(bot.b);

    // Translucent alpha preserved across the filled gradient region.
    expect(top.a).toBeGreaterThan(140);
    expect(top.a).toBeLessThan(165);
    expect(bot.a).toBeGreaterThan(140);
    expect(bot.a).toBeLessThan(165);
  });

  it("smudge executes cleanly on paint and moves color along the stroke direction", async () => {
    const { studio, env } = setup();

    // Paint a crisp red block on the left; leave the right side blank.
    const pctx = studio.ctx("paint");
    pctx.fillStyle = "#d92b2b";
    pctx.fillRect(100, 100, 60, 100);
    expect(layerPixel(studio, "paint", 164, 150).a).toBe(0);

    const res = await runTool(
      "draw",
      {
        tool: "smudge",
        layer: "paint",
        size: 32,
        opacity: 1,
        strokes: [{ path: "M 140 150 L 210 150" }],
      },
      env,
    );
    expect(res.isError).toBeFalsy();

    // Color from inside the red block was dragged rightward past x = 160 along the stroke direction.
    const dragged = layerPixel(studio, "paint", 164, 150);
    expect(dragged.a).toBeGreaterThan(0);
    expect(dragged.r).toBeGreaterThan(dragged.g);
    expect(dragged.r).toBeGreaterThan(dragged.b);

    // Unrelated area outside the smudge path remains blank.
    expect(layerPixel(studio, "paint", 164, 80).a).toBe(0);
  });
});
