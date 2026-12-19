import { describe, expect, it } from "vitest";
import { StrokeRenderer, ctxOf, surface } from "../src/shared/raster.js";
import { packSample, unpackSample, type StrokeMark } from "../src/shared/types.js";
import { createCanvas } from "@napi-rs/canvas";
import { PenDriver } from "../src/server/pen.js";
import { Studio } from "../src/server/studio.js";
import { runTool, type ToolEnv } from "../src/server/tools.js";

const W = 400;
const H = 300;

function setup() {
  const studio = new Studio({ width: W, height: H, paper: "#ffffff" }, "runner", { maxMarks: 200, maxTurns: 50 });
  studio.setSpeed(0);
  const env: ToolEnv = { studio, pen: new PenDriver(studio), mode: "runner", imageFormat: "png", glimpses: false };
  const draw = async (stroke: object, size: number, extra: object = {}) => {
    const r = await runTool("draw", { tool: "flat", color: "#ffcc00", size, strokes: [stroke], ...extra }, env);
    expect(r.isError).toBeFalsy();
  };
  return { studio, env, draw };
}

function alphaOf(studio: Studio) {
  const d = studio.ctx("paint").getImageData(0, 0, W, H).data;
  return (x: number, y: number) => d[(y * W + x) * 4 + 3]!;
}

/** Every pixel is painted if `inside` says so, and blank otherwise. */
function expectExactly(studio: Studio, inside: (x: number, y: number) => boolean) {
  const a = alphaOf(studio);
  const wrong: string[] = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (a(x, y) !== (inside(x, y) ? 255 : 0)) wrong.push(`${x},${y}=${a(x, y)}`);
  expect(wrong.slice(0, 10)).toEqual([]);
}

const within = (x: number, y: number, x0: number, y0: number, x1: number, y1: number) => x >= x0 && x < x1 && y >= y0 && y < y1;

describe("the flat brush", () => {
  it("makes an exact square from one stroke, horizontal or vertical, whatever the taper", async () => {
    for (const s of [{ points: [[80, 115], [150, 115]] }, { points: [[115, 150], [115, 80]], taper: "both", pace: "quick" }]) {
      const { studio, draw } = setup();
      await draw(s, 70);
      expectExactly(studio, (x, y) => within(x, y, 80, 80, 150, 150));
    }
  });

  it("stacks rows into a block with straight sides", async () => {
    const { studio, draw } = setup();
    for (const y of [90, 110, 130]) await draw({ points: [[80, y], [160, y]] }, 20);
    expectExactly(studio, (x, y) => within(x, y, 80, 80, 160, 140));
  });

  it("stamps an upright square for a single point", async () => {
    const { studio, draw } = setup();
    await draw({ points: [[100, 100]] }, 40);
    expectExactly(studio, (x, y) => within(x, y, 80, 80, 120, 120));
  });

  it("keeps all four corners of a closed box square", async () => {
    for (const s of [{ path: "M 100 80 L 260 80 L 260 220 L 100 220 Z" }, { points: [[100, 80], [100, 220], [260, 220], [260, 80], [100, 80]] }]) {
      const { studio, draw } = setup();
      await draw(s, 20);
      expectExactly(studio, (x, y) => within(x, y, 90, 70, 270, 230) && !within(x, y, 110, 90, 250, 210));
    }
  });

  it("leaves no seams in diagonal and curved strokes", async () => {
    const { studio, draw } = setup();
    await draw({ points: [[60, 60], [200, 143]] }, 40);
    let a = alphaOf(studio);
    for (let u = 0.05; u < 0.95; u += 0.002) expect(a(Math.floor(60 + 140 * u), Math.floor(60 + 83 * u))).toBe(255);

    const arc = setup();
    await arc.draw({ arc: { cx: 200, cy: 200, r: 100, from: 180, to: 360 } }, 40);
    a = alphaOf(arc.studio);
    for (const r of [86, 100, 114]) {
      for (let d = 183; d < 357; d += 0.25) {
        const t = (d * Math.PI) / 180;
        expect(a(Math.floor(200 + r * Math.cos(t)), Math.floor(200 + r * Math.sin(t)))).toBeGreaterThanOrEqual(250);
      }
    }
  });

  it("looks the same streamed live as it does once dry", async () => {
    const { studio, draw } = setup();
    await draw({ points: [[60, 60], [200, 60], [200, 200], [90, 230]] }, 24);
    const mark = studio.marks[0] as StrokeMark;
    const samples = mark.samples.map((s) => unpackSample(packSample(s)));
    const render = (batch: number) => {
      const c = createCanvas(W, H);
      const pen = new StrokeRenderer(studio.raster, ctxOf(surface(c)), mark.style);
      for (let i = 0; i < samples.length; i += batch) pen.add(samples.slice(i, i + batch));
      return c.encodeSync("png");
    };
    expect(Buffer.compare(render(3), render(samples.length))).toBe(0);
  });

  it("previews with the same square ends and replays exactly through undo", async () => {
    const { studio, env, draw } = setup();
    const stroke = { points: [[80, 115], [150, 115]] };
    const p = await runTool("preview", { tool: "flat", size: 70, strokes: [stroke] }, env);
    const said = p.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
    expect(said).toContain("span x 79–151, y 79–151");

    await draw(stroke, 70);
    const before = studio.view().encodeSync("png");
    await draw({ points: [[40, 40], [300, 200], [60, 250]] }, 30, { color: "#224466" });
    await runTool("undo", { count: 1 }, env);
    expect(Buffer.compare(studio.view().encodeSync("png"), before)).toBe(0);
  });
});
