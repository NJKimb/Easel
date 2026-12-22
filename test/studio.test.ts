import { describe, expect, it } from "vitest";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { PenDriver } from "../src/server/pen.js";
import { Providers } from "../src/server/providers/index.js";
import { Runner } from "../src/server/runner.js";
import { Studio } from "../src/server/studio.js";
import { runTool, TOOLS, type ToolEnv, type ToolResult } from "../src/server/tools.js";
import { jsonSchema } from "../src/server/validate.js";
import type { ServerMsg } from "../src/shared/protocol.js";

function setup(speed = 0) {
  const studio = new Studio({ width: 400, height: 300, paper: "#fbf8f1" }, "runner", { maxMarks: 200, maxTurns: 50 });
  studio.setSpeed(speed);
  const pen = new PenDriver(studio);
  const env: ToolEnv = { studio, pen, mode: "runner", imageFormat: "png", glimpses: true };
  const events: ServerMsg[] = [];
  studio.on((e) => {
    if (e.type !== "reset") events.push(e);
  });
  return { studio, pen, env, events };
}

const textOf = (r: ToolResult) => r.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("\n");
const images = (r: ToolResult) => r.content.filter((c) => c.type === "image") as { data: string; mediaType: string }[];

async function pixel(studio: Studio, x: number, y: number) {
  return studio.sampleColor(x, y);
}

describe("studio + tools", () => {
  it("draws a house: strokes, fill, look, undo, finish", async () => {
    const { studio, env, events } = setup();

    const outline = await runTool(
      "draw",
      {
        tool: "ink",
        size: 4,
        note: "house outline",
        strokes: [
          { points: [[100, 150], [300, 150], [300, 280], [100, 280], [100, 150]] },
          { points: [[90, 155], [200, 70], [310, 155]] },
        ],
      },
      env,
    );
    expect(outline.isError).toBeFalsy();
    expect(textOf(outline)).toMatch(/Drew 2 strokes with the ink/);
    expect(images(outline)).toHaveLength(1); // the glimpse
    expect(studio.marks).toHaveLength(2);

    // the ink is on the lines layer
    expect(await pixel(studio, 200, 150)).not.toBe("#fbf8f1");

    const fill = await runTool("fill", { x: 200, y: 220, color: "#d23a2f" }, env);
    expect(fill.isError).toBeFalsy();
    expect(textOf(fill)).toMatch(/Filled \d+ px/);
    expect(await pixel(studio, 200, 220)).toBe("#d23a2f");
    expect(await pixel(studio, 20, 20)).toBe("#fbf8f1");

    const look = await runTool("look", { grid: true }, env);
    const img = images(look)[0];
    expect(img.mediaType).toBe("image/png");
    const decoded = await loadImage(Buffer.from(img.data, "base64"));
    expect(decoded.width).toBe(400);
    expect(decoded.height).toBe(300);

    const closer = await runTool("look_closer", { x: 100, y: 100, width: 100, height: 100 }, env);
    expect(textOf(closer)).toMatch(/Region x 100–200, y 100–200 at 7\.68x/);

    const undo = await runTool("undo", { count: 1 }, env);
    expect(textOf(undo)).toMatch(/Undid 1 mark/);
    expect(await pixel(studio, 200, 220)).toBe("#fbf8f1");

    const done = await runTool("finish", { title: "Little House" }, env);
    expect(done.finished?.title).toBe("Little House");

    // viewers saw the strokes as begin -> pen... -> end
    const order = events
      .filter((e) => e.type === "stroke_begin" || e.type === "stroke_end" || (e.type === "pen" && e.id !== undefined))
      .map((e) => e.type);
    expect(order[0]).toBe("stroke_begin");
    expect(order.filter((t) => t === "stroke_begin")).toHaveLength(2);
    expect(order.lastIndexOf("stroke_end")).toBeGreaterThan(order.lastIndexOf("pen"));
  });

  it("rejects gestures over the limits with a precise message", async () => {
    const { env } = setup();
    const many = Array.from({ length: 17 }, () => ({ points: [[10, 10], [20, 20]] }));
    const r1 = await runTool("draw", { tool: "ink", strokes: many }, env);
    expect(r1.isError).toBe(true);
    expect(textOf(r1)).toMatch(/strokes/);

    const longStroke = Array.from({ length: 49 }, (_, i) => [i * 2, 10]);
    const r2 = await runTool("draw", { tool: "ink", strokes: [{ points: longStroke }] }, env);
    expect(r2.isError).toBe(true);
    expect(textOf(r2)).toMatch(/stroke #1/);

    const r3 = await runTool("draw", { tool: "ink", strokes: [{ points: [[10, 10], [5000, 10]] }] }, env);
    expect(r3.isError).toBe(true);
    expect(textOf(r3)).toMatch(/off the canvas/);

    const r4 = await runTool("draw", { tool: "ink", color: "plaid", strokes: [{ points: [[10, 10], [50, 10]] }] }, env);
    expect(textOf(r4)).toMatch(/color "plaid"/);

    const r5 = await runTool("draw", { tool: "ink", layer: "all", strokes: [{ points: [[10, 10], [50, 10]] }] }, env);
    expect(textOf(r5)).toMatch(/only for the eraser/);

    const r6 = await runTool("draw", { tool: "ink", strokes: [{ points: [[10, 10], [50, 10]], ellipse: { cx: 1, cy: 1, rx: 4, ry: 4 } }] }, env);
    expect(textOf(r6)).toMatch(/exactly one of/);
  });

  it("undo restores exactly what a fresh replay of the log produces", async () => {
    const { studio, env } = setup();
    for (let i = 0; i < 30; i++) {
      await runTool("draw", { tool: i % 2 ? "marker" : "brush", color: "#2f61c0", strokes: [{ points: [[20 + i * 10, 40], [40 + i * 10, 200]] }] }, env);
    }
    const before = studio.view().encodeSync("png");
    await runTool("draw", { tool: "pencil", strokes: [{ points: [[10, 280], [390, 20]] }] }, env);
    await runTool("undo", { count: 1 }, env);
    const after = studio.view().encodeSync("png");
    expect(Buffer.compare(before, after)).toBe(0);
  });

  it("delivers nudges at the end of the next tool result", async () => {
    const { studio, env } = setup();
    studio.nudge("make the sky darker");
    const r = await runTool("sample_color", { x: 5, y: 5 }, env);
    expect(textOf(r)).toMatch(/Message from the person watching: make the sky darker/);
    const r2 = await runTool("sample_color", { x: 5, y: 5 }, env);
    expect(textOf(r2)).not.toMatch(/Message from/);
  });

  it("plays strokes in real time at 1x", async () => {
    const { env } = setup(1);
    const t0 = performance.now();
    await runTool("draw", { tool: "ink", strokes: [{ points: [[10, 150], [390, 150]] }] }, env);
    const elapsed = performance.now() - t0;
    // ~380 px at 1200 px/s is ~320 ms, plus hovering from the corner to the start
    expect(elapsed).toBeGreaterThan(250);
  });

  it("produces JSON schemas for every tool", () => {
    for (const t of TOOLS) {
      const js = jsonSchema(t.schema);
      expect(js.type).toBe("object");
    }
    expect(createCanvas).toBeTypeOf("function");
  });

  it("does not auto-continue with 'Keep drawing' after a piece is finished", async () => {
    const { studio, pen, env } = setup();
    env.critique = false;
    const turnCalls: string[] = [];
    const fakeSession = {
      kind: "turns" as const,
      who: "Fake",
      autoContinue: 1,
      turn: async (req: { messages: { role: string; content: unknown }[] }) => {
        const idx = turnCalls.length;
        turnCalls.push(JSON.stringify(req.messages));
        if (idx === 0) {
          return {
            content: [{ type: "tool_use" as const, id: "f1", name: "finish", input: { title: "Done" } }],
            stopReason: "tool_use",
            usage: {},
          };
        }
        return {
          content: [{ type: "text" as const, text: "Glad you like it!" }],
          stopReason: "end_turn",
          usage: {},
        };
      },
      critique: async () => ({ text: null, usage: {} }),
    };
    const providers = {
      resolveModel: () => "fake",
      resolveEffort: () => "high",
      normalize: () => ({ model: "fake", effort: "high" }),
      for: () => ({ open: () => fakeSession }),
    } as unknown as Providers;
    const runner = new Runner(studio, pen, env, providers, { model: "fake", effort: "high", maxTurns: 10, liveInk: false });
    runner.begin({ prompt: "draw a dot" });
    await new Promise<void>((resolve) => {
      const check = () => (studio.status.state === "done" ? resolve() : setTimeout(check, 10));
      check();
    });
    expect(turnCalls).toHaveLength(1);
    runner.nudge("looks great!");
    await new Promise<void>((resolve) => {
      const check = () => (turnCalls.length >= 2 && studio.status.state === "waiting" ? resolve() : setTimeout(check, 10));
      check();
    });
    // Wait briefly to confirm no extra auto-continue turn fires
    await new Promise((r) => setTimeout(r, 50));
    expect(turnCalls).toHaveLength(2);
    expect(turnCalls.every((m) => !m.includes("Keep drawing"))).toBe(true);
  });
});
