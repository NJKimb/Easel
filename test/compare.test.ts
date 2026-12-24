// Working from a reference: where it lies on the sheet, and what compare finds.
import { createCanvas, loadImage, type SKRSContext2D } from "@napi-rs/canvas";
import { describe, expect, it } from "vitest";
import { PenDriver } from "../src/server/pen.js";
import { artistBriefing } from "../src/server/prompts.js";
import type { TurnRequest } from "../src/server/providers/common.js";
import type { Providers } from "../src/server/providers/index.js";
import { place } from "../src/server/reference-sheet.js";
import { Runner } from "../src/server/runner.js";
import { Studio } from "../src/server/studio.js";
import { runTool, type CritiqueRequest, type ToolEnv, type ToolResult } from "../src/server/tools.js";
import type { VisionImage } from "../src/server/vision.js";

type Draw = (ctx: SKRSContext2D) => void;

function picture(width: number, height: number, draw: Draw): VisionImage {
  const canvas = createCanvas(width, height);
  draw(canvas.getContext("2d"));
  return { data: canvas.encodeSync("png").toString("base64"), mediaType: "image/png", width, height };
}

function setup(reference: VisionImage | null, canvas?: Draw, size = { width: 1024, height: 768 }) {
  const studio = new Studio({ ...size, paper: "#ffffff" }, "runner", { maxMarks: 50, maxTurns: 10 });
  studio.setSpeed(0);
  studio.setReference(reference);
  const env: ToolEnv = { studio, pen: new PenDriver(studio), mode: "runner", imageFormat: "png", glimpses: false };
  canvas?.(studio.ctx("paint") as unknown as SKRSContext2D);
  return { studio, env };
}

const words = (r: ToolResult) => r.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");

async function pixels(r: ToolResult) {
  const img = r.content.find((c) => c.type === "image");
  if (img?.type !== "image") throw new Error("no image");
  const canvas = createCanvas(img.width!, img.height!);
  canvas.getContext("2d").drawImage(await loadImage(Buffer.from(img.data, "base64")), 0, 0);
  const ctx = canvas.getContext("2d");
  return { width: canvas.width, height: canvas.height, at: (x: number, y: number) => [...ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data.slice(0, 3)] };
}

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const close = (got: number[], hex: string) => rgb(hex).forEach((v, i) => expect(Math.abs(v - got[i]!)).toBeLessThanOrEqual(6));

/** Sky, ground, and a face with a hat, all in plain colors. */
const scene =
  (o: { face?: [number, number]; sky?: string; ground?: string } = {}): Draw =>
  (ctx) => {
    const [x, y] = o.face ?? [500, 300];
    ctx.fillStyle = o.sky ?? "#8fb7d8";
    ctx.fillRect(0, 0, 1024, 500);
    if (o.ground !== "none") {
      ctx.fillStyle = o.ground ?? "#5d7a3c";
      ctx.fillRect(0, 500, 1024, 268);
    }
    ctx.fillStyle = "#e3b592";
    ctx.beginPath();
    ctx.ellipse(x, y, 90, 120, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#3a2a22";
    ctx.fillRect(x - 110, y - 130, 220, 60);
  };

/** The reference drawn over the whole canvas in its own pixels, whatever its shape. */
const corner = (w: number, h: number) =>
  picture(w, h, (ctx) => {
    ctx.fillStyle = "#406080";
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = "#e04020";
    ctx.fillRect(w / 2, h / 2, w / 4, h / 4); // starts at the exact middle
  });

describe("the reference on the sheet", () => {
  it("fits it whole and centered, or filling the sheet, without stretching it", () => {
    expect(place(900, 600, 1024, 768, "whole")).toEqual({ x: 0, y: 43, w: 1024, h: 683 });
    expect(place(600, 900, 1024, 768, "whole")).toEqual({ x: 256, y: 0, w: 512, h: 768 });
    expect(place(900, 600, 1024, 768, "fill")).toEqual({ x: -64, y: 0, w: 1152, h: 768 });
    expect(place(80, 60, 1024, 768, "whole")).toEqual({ x: 0, y: 0, w: 1024, h: 768 });
  });

  it("shows a portrait reference where it belongs, and hatches the rest", async () => {
    const { env } = setup(corner(600, 900));
    const r = await runTool("look_reference", {}, env);
    const img = await pixels(r);
    expect([img.width, img.height]).toEqual([1024, 768]);
    close(img.at(300, 200), "#406080");
    close(img.at(516, 388), "#e04020");
    close(img.at(508, 388), "#406080");
    close(img.at(636, 570), "#e04020");
    expect(img.at(120, 400).every((v) => v > 180)).toBe(true); // outside the picture
    expect(words(r)).toContain("it covers x 256–768, y 0–768");
    expect(env.studio.feed.at(-1)).toMatchObject({ kind: "look", image: expect.any(String) });
  });

  it("leans in on a region in canvas coordinates, also in the mirror", async () => {
    const { env } = setup(corner(600, 900));
    const region = { x: 448, y: 320, width: 128, height: 128 };
    const plain = await pixels(await runTool("look_reference", { region }, env)); // 6x
    close(plain.at((516 - 448) * 6, (390 - 320) * 6), "#e04020");
    close(plain.at((508 - 448) * 6, (390 - 320) * 6), "#406080");
    const flipped = await pixels(await runTool("look_reference", { region, through: "mirror" }, env));
    close(flipped.at((576 - 516) * 6, (390 - 320) * 6), "#e04020");
    close(flipped.at((576 - 508) * 6, (390 - 320) * 6), "#406080");
  });

  it("remembers the fit for every tool, until another drawing begins", async () => {
    const { env, studio } = setup(corner(1200, 600));
    const at = { x: 300, y: 40, from: "reference" };
    expect(words(await runTool("sample_color", at, env))).toContain("outside the reference picture");
    expect(words(await runTool("look_reference", { fit: "fill" }, env))).toContain("cropped off its left and right");
    expect(words(await runTool("sample_color", at, env))).toContain("is #406080");
    studio.reset(studio.spec);
    studio.setReference(corner(1200, 600));
    expect(words(await runTool("sample_color", at, env))).toContain("outside the reference picture");
  });

  it("samples the reference through the same mapping, with paper behind see-through parts", async () => {
    const see = picture(600, 900, (ctx) => {
      ctx.fillStyle = "#2060a0";
      ctx.fillRect(300, 0, 300, 900);
    });
    const { env } = setup(see, (ctx) => {
      ctx.fillStyle = "#d02020";
      ctx.fillRect(0, 0, 1024, 768);
    });
    const right = words(await runTool("sample_color", { x: 600, y: 400, from: "reference" }, env));
    expect(right).toContain("The reference at (600, 400) is #2060a0");
    expect(right).toContain("your canvas there is #d02020");
    expect(words(await runTool("sample_color", { x: 400, y: 400, from: "reference" }, env))).toContain("is #ffffff");
    expect(words(await runTool("sample_color", { x: 600, y: 400 }, env))).toContain("Color at (600, 400) is #d02020");
  });

  it("answers kindly when there is no reference", async () => {
    const { env } = setup(null);
    for (const [tool, input] of [["look_reference", {}], ["compare", {}], ["sample_color", { x: 5, y: 5, from: "reference" }]] as const) {
      const r = await runTool(tool, input, env);
      expect(r.isError).toBeFalsy();
      expect(words(r)).toContain("No reference image was provided");
    }
  });
});

/** Sky down to a horizon at y 500. */
function ground(ctx: SKRSContext2D): void {
  ctx.fillStyle = "#cfe0ee";
  ctx.fillRect(0, 0, 1024, 500);
  ctx.fillStyle = "#7a8f5a";
  ctx.fillRect(0, 500, 1024, 268);
}

describe("compare", () => {
  it("has little to say about a faithful copy", async () => {
    const { env } = setup(picture(1024, 768, scene()), scene());
    const said = words(await runTool("compare", {}, env));
    expect(said).toContain("100% of that is close to the reference");
    expect(said).toContain("No sizeable painted area is far off");
    expect(said).not.toContain("out of place");
    expect(said).not.toContain("Not painted yet");
  });

  it("puts the reference on the left and the canvas on the right, at the same scale", async () => {
    const { env } = setup(picture(1024, 768, scene()), scene({ sky: "#d8c08f" }));
    const r = await runTool("compare", {}, env);
    const img = await pixels(r);
    expect(img.width).toBeLessThanOrEqual(1568);
    const panel = (img.width - 16) / 2;
    const zoom = panel / 1024;
    close(img.at(200 * zoom, 28 + 200 * zoom), "#8fb7d8");
    close(img.at(panel + 16 + 200 * zoom, 28 + 200 * zoom), "#d8c08f");
    expect(words(r)).toContain("reference on the left, your canvas on the right");
    const wide = words(await runTool("compare", { region: { x: 0, y: 300, width: 1024, height: 200 } }, env));
    expect(wide).toContain("reference on top, your canvas below");
  });

  it("names the areas that are off, biggest first, with the reference's color", async () => {
    const { env } = setup(picture(1024, 768, scene()), scene({ sky: "#dce8f0", ground: "#7a5a3c" }));
    const lines = words(await runTool("compare", {}, env)).split("\n");
    const sky = lines.find((l) => l.startsWith("1. "))!;
    expect(sky).toMatch(/y 0–\d+/);
    expect(sky).toContain("too light by 19");
    expect(sky).toContain("needs more blue");
    expect(sky).toContain("Reference #8fb7d8, canvas #dce8f0");
    const ground = lines.find((l) => l.startsWith("2. "))!;
    const [, x, y] = /around \((\d+), (\d+)\)/.exec(ground)!;
    expect(Number(y)).toBeGreaterThan(500);
    expect(Number(x)).toBeGreaterThan(0);
    expect(ground).toContain("more green");
    expect(ground).toContain("Reference #5d7a3c");
  });

  it("says which shape is in the wrong place, and by how much", async () => {
    const { env } = setup(picture(1024, 768, scene()), scene({ face: [532, 284] }));
    const said = words(await runTool("compare", {}, env));
    const m = /what belongs around \((\d+), (\d+)\).*? is about (\d+) px too far right and (\d+) px too high/.exec(said)!;
    expect(m).not.toBeNull();
    const [x, y, dx, dy] = m.slice(1).map(Number) as [number, number, number, number];
    expect(Math.hypot(x - 500, y - 290)).toBeLessThan(180);
    expect(Math.abs(dx - 32)).toBeLessThanOrEqual(6);
    expect(Math.abs(dy - 16)).toBeLessThanOrEqual(6);
  });

  it("finds a misplaced shape already in the pencil sketch", async () => {
    const { env } = setup(picture(1024, 768, scene()));
    const strokes = [{ ellipse: { cx: 460, cy: 300, rx: 90, ry: 120 } }, { points: [[350, 170], [570, 170], [570, 230], [350, 230], [350, 170]] }];
    await runTool("draw", { tool: "pencil", strokes }, env); // as faint as the artist's own pencil
    const said = words(await runTool("compare", {}, env));
    expect(said).toContain("Nothing is painted in the picture yet");
    const dx = Number(/is about (\d+) px too far left/.exec(said)?.[1]);
    expect(Math.abs(dx - 40)).toBeLessThanOrEqual(8);
  });

  it("doesn't take a shape for misplaced when it is another one that is missing", async () => {
    const { env } = setup(
      picture(1024, 768, (ctx) => {
        ground(ctx);
        ctx.fillStyle = "#e8d8a0";
        ctx.fillRect(600, 300, 240, 260);
      }),
      ground,
    );
    const said = words(await runTool("compare", {}, env));
    expect(said).not.toContain("what belongs around");
    expect(said).toContain("reference #e8d8a0".replace("r", "R")); // it does say what is missing
  });

  it("tells unpainted paper apart from wrong color", async () => {
    const { env } = setup(picture(1024, 768, scene()), scene({ ground: "none" }));
    const said = words(await runTool("compare", {}, env));
    const bare = said.split("\n").find((l) => l.startsWith("Not painted yet"))!;
    expect(bare).toMatch(/35% of the picture/);
    expect(bare).toContain("reference #5d7a3c");
    expect(said).toContain("No sizeable painted area is far off");
  });

  it("uses canvas coordinates for a fitted reference and a region of it", async () => {
    // a square reference lies at x 128–896; its middle block belongs at canvas (512–704, 384–576)
    const reference = corner(600, 600);
    const { env } = setup(reference, (ctx) => {
      ctx.fillStyle = "#406080";
      ctx.fillRect(0, 0, 1024, 768);
    });
    const said = words(await runTool("compare", {}, env));
    expect(said).toContain("it covers x 128–896, y 0–768");
    const [, x, y, x0, x1, y0, y1] = /1\. around \((\d+), (\d+)\), x (\d+)–(\d+), y (\d+)–(\d+)/.exec(said)!.map(Number) as number[];
    for (const [got, want] of [[x, 608], [y, 480], [x0, 512], [x1, 704], [y0, 384], [y1, 576]] as const) expect(Math.abs(got! - want)).toBeLessThanOrEqual(16);
    const near = words(await runTool("compare", { region: { x: 600, y: 400, width: 100, height: 100 } }, env));
    expect(near).toMatch(/1\. around \(6[45]\d, 4[45]\d\), x 600–700, y 400–500/);
    const beside = words(await runTool("compare", { region: { x: 0, y: 0, width: 120, height: 120 } }, env));
    expect(beside).toContain("outside the reference picture");
  });

  it("lays the contours over a copy of the canvas only", async () => {
    const { env, studio } = setup(picture(1024, 768, scene()));
    const img = await pixels(await runTool("compare", { overlay: true }, env));
    const magenta = (x: number, y: number) => {
      const [r, g, b] = img.at(x, y) as [number, number, number];
      return r > 180 && g < 120 && b > 90;
    };
    const near = (x: number, y: number) => [-3, -2, -1, 0, 1, 2, 3].some((d) => magenta(x + d, y) || magenta(x, y + d));
    expect(near(410, 300)).toBe(true); // the side of the face
    expect(near(200, 500)).toBe(true); // the horizon
    expect(near(200, 250)).toBe(false);
    expect(studio.marks).toHaveLength(0);
    expect(studio.sampleColor(410, 300)).toBe("#ffffff");
  });
});

describe("the artist's and the reviewer's side of it", () => {
  it("only briefs about the reference when there is one", () => {
    expect(artistBriefing(1024, 768, "runner")).not.toContain("Working from the reference");
    expect(artistBriefing(1024, 768, "runner", true)).toContain("Working from the reference");
  });

  it("tells the model about the reference it is given", async () => {
    const { env, studio } = setup(null);
    const asked: TurnRequest[] = [];
    const turn = async (req: TurnRequest) => (asked.push(req), { content: [], stopReason: "end_turn", usage: {} });
    const session = { who: "a model", autoContinue: 0, turn, critique: async () => ({ text: null, usage: {} }) };
    const providers = { normalize: () => ({ model: "fake", effort: "high" }), for: () => ({ open: () => session }) } as unknown as Providers;
    const runner = new Runner(studio, env.pen, env, providers, { model: "fake", effort: "high", maxTurns: 10, liveInk: false });
    runner.begin({ prompt: "him", reference: picture(600, 900, scene()) });
    await runner.settled();
    expect(asked[0]!.system).toContain("Working from the reference");
    expect(asked[0]!.messages[0]!.content).toEqual([expect.objectContaining({ type: "image" }), expect.objectContaining({ text: expect.stringContaining("600×900") })]);
  });

  it("gives the reviewer the fitted reference and the measured differences", async () => {
    const { env } = setup(picture(600, 900, scene()), scene({ sky: "#d8c08f" }));
    let asked: CritiqueRequest | null = null;
    env.critique = true;
    env.critic = async (req) => {
      asked = req;
      return "Cool the sky.";
    };
    await runTool("finish", { title: "Test" }, env);
    expect(asked!.reference).toMatchObject({ width: 1024, height: 768 });
    expect(asked!.measured).toContain("Tones: ");
    expect(asked!.measured).toContain("Biggest differences");
  });

  it("shows both when the artist reviews its own work, and still signs if the reference can't be read", async () => {
    const { env, studio } = setup(picture(1024, 768, scene()), scene());
    env.critique = true;
    const own = await runTool("finish", { title: "Test" }, env);
    expect(own.content.filter((c) => c.type === "image")).toHaveLength(2);

    studio.reviewed = false;
    studio.setReference({ data: "bm90IGFuIGltYWdl", mediaType: "image/png", width: 10, height: 10 });
    const broken = await runTool("finish", { title: "Test" }, env);
    expect(broken.isError).toBeFalsy();
    expect(broken.content.filter((c) => c.type === "image")).toHaveLength(1);
    expect(words(await runTool("compare", {}, env))).toContain("the reference image could not be read");
  });
});
