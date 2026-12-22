// Ways of looking: the mirror with truthful rulers, squinting, and values with their report.
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { describe, expect, it } from "vitest";
import { PenDriver } from "../src/server/pen.js";
import { describeTones } from "../src/server/seeing.js";
import { Studio } from "../src/server/studio.js";
import { runTool, type ToolEnv, type ToolResult } from "../src/server/tools.js";
import { drawLabel, textWidth } from "../src/shared/digits.js";
import { ctxOf, surface } from "../src/shared/raster.js";

function setup(width = 1024, height = 768) {
  const studio = new Studio({ width, height, paper: "#ffffff" }, "runner", { maxMarks: 50, maxTurns: 10 });
  studio.setSpeed(0);
  const env: ToolEnv = { studio, pen: new PenDriver(studio), mode: "runner", imageFormat: "png", glimpses: false };
  const block = (color: string, x: number, y: number, w: number, h: number) => {
    const ctx = studio.ctx("paint");
    ctx.fillStyle = color;
    ctx.fillRect(x, y, w, h);
  };
  return { studio, env, block };
}

const words = (r: ToolResult) => r.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");

async function pixels(r: ToolResult) {
  const img = r.content.find((c) => c.type === "image");
  if (img?.type !== "image") throw new Error("no image");
  const canvas = createCanvas(img.width!, img.height!);
  canvas.getContext("2d").drawImage(await loadImage(Buffer.from(img.data, "base64")), 0, 0);
  const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
  return { width: canvas.width, height: canvas.height, data, at: (x: number, y: number) => [...data.slice((y * canvas.width + x) * 4, (y * canvas.width + x) * 4 + 3)] };
}

/** Where the label `text` is drawn along the top ruler, as the image x of its middle; null if it isn't there. */
function labelAt(img: Awaited<ReturnType<typeof pixels>>, text: string): number | null {
  const w = textWidth(text, 2);
  const probe = createCanvas(w, 10);
  drawLabel(ctxOf(surface(probe)), text, 0, 0, 2);
  const want = probe.getContext("2d").getImageData(0, 0, w, 10).data;
  const dark = (d: ArrayLike<number>, i: number) => d[i]! < 100;
  for (let x = 0; x + w <= img.width; x++) {
    let same = true;
    for (let i = 0; same && i < w * 10; i++) {
      const at = ((14 + Math.floor(i / w)) * img.width + x + (i % w)) * 4;
      same = dark(img.data, at) === dark(want, i * 4);
    }
    if (same) return x + w / 2;
  }
  return null;
}

describe("the mirror", () => {
  it("flips the picture and keeps the rulers true", async () => {
    const { env, block } = setup();
    block("#d02020", 100, 300, 80, 80);
    const r = await runTool("look", { through: "mirror" }, env);
    const img = await pixels(r);
    // canvas x 100–180 shows at image x 844–924
    expect(img.at(843, 340)).toEqual([255, 255, 255]);
    expect(img.at(844, 340)).toEqual([208, 32, 32]);
    expect(img.at(923, 340)).toEqual([208, 32, 32]);
    expect(img.at(924, 340)).toEqual([255, 255, 255]);
    expect(labelAt(img, "128")).toBeCloseTo(1024 - 128, -1);
    expect(labelAt(img, "896")).toBeCloseTo(1024 - 896, -1);
    expect(words(r)).toContain("canvas x = 1024 − image_x");
    expect(env.studio.feed.at(-1)).toMatchObject({ kind: "look", text: expect.stringContaining("in the mirror"), image: expect.stringContaining("data:image/png") });
  });

  it("numbers a mirrored close-up with canvas coordinates", async () => {
    const { env, block } = setup();
    block("#2040c0", 400, 200, 32, 256);
    const r = await runTool("look_closer", { x: 384, y: 200, width: 256, height: 256, through: "mirror" }, env);
    const img = await pixels(r); // 3x
    // canvas x 400–432 of 384–640 lies at image x (640 - 432) * 3 to (640 - 400) * 3
    expect(img.at(622, 400)).toEqual([255, 255, 255]);
    expect(img.at(626, 400)).toEqual([32, 64, 192]);
    expect(img.at(717, 400)).toEqual([32, 64, 192]);
    expect(img.at(722, 400)).toEqual([255, 255, 255]);
    expect(labelAt(img, "512")).toBeCloseTo((640 - 512) * 3, -1);
    expect(words(r)).toContain("canvas x = 640 − image_x / 3");
  });

  it("leaves a plain look as it was", async () => {
    const { env, block } = setup();
    block("#d02020", 100, 300, 80, 80);
    const img = await pixels(await runTool("look", { grid: true }, env));
    expect(img.at(100, 340)).toEqual([208, 32, 32]);
    expect(labelAt(img, "128")).toBeCloseTo(128, -1);
  });
});

describe("squinting", () => {
  it("melts small marks away and keeps the big shapes", async () => {
    const { env, block } = setup();
    block("#101010", 200, 200, 400, 400);
    block("#101010", 800, 300, 4, 4);
    const img = await pixels(await runTool("look", { through: "squint" }, env));
    expect(img.at(400, 400)[0]).toBeLessThan(20);
    expect(img.at(801, 301)[0]).toBeGreaterThan(240);
    const edge = img.at(200, 400)[0]!;
    expect(edge).toBeGreaterThan(80);
    expect(edge).toBeLessThan(190);
  });
});

describe("values", () => {
  it("shows a few grays and says how they are spread and where", async () => {
    const { env, block } = setup();
    block("#777777", 0, 0, 1024, 768);
    block("#f4e9a0", 700, 100, 200, 160);
    block("#1c1330", 100, 400, 256, 256);
    const r = await runTool("look", { through: "values" }, env);
    const img = await pixels(r);
    const inside = new Set<number>();
    for (let y = 60; y < 740; y += 4) for (let x = 60; x < 1000; x += 4) {
      const [red, green, blue] = img.at(x, y);
      expect(green).toBe(red);
      expect(blue).toBe(red);
      inside.add(red!);
    }
    expect(inside.size).toBeLessThanOrEqual(6);
    const said = words(r);
    expect(said).toMatch(/Tones: 4% light, 8\d% middle, [89]% dark\./);
    const dark = /Darkest mass around \((\d+), (\d+)\)/.exec(said)!;
    expect(Math.hypot(Number(dark[1]) - 228, Number(dark[2]) - 528)).toBeLessThan(20);
    const light = /lightest painted mass around \((\d+), (\d+)\)/.exec(said)!;
    expect(Math.hypot(Number(light[1]) - 800, Number(light[2]) - 180)).toBeLessThan(20);
  });

  it("makes it plain when everything is middle gray", () => {
    const canvas = createCanvas(400, 300);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#808080";
    ctx.fillRect(0, 0, 400, 300);
    ctx.fillStyle = "#6a6a6a";
    ctx.fillRect(0, 0, 150, 300);
    const said = describeTones(ctx.getImageData(0, 0, 400, 300), { x: 0, y: 0, w: 400, h: 300 });
    expect(said).toContain("0% light, 100% middle, 0% dark");
    expect(said).toContain("There are no real darks.");
    expect(said).toContain("There are no lights.");
    expect(said).toContain("read flat");
  });

  it("doesn't take bare paper for a painted light", async () => {
    const { env, block } = setup();
    expect(words(await runTool("look", { through: "values" }, env))).toContain("bare paper is 100%");
    block("#666666", 0, 0, 512, 768);
    const said = words(await runTool("look", { through: "values" }, env));
    expect(said).toContain("bare paper is 50%");
    expect(said).toContain("sits in one step");
  });
});
