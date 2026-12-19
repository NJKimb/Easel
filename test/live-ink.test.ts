import { describe, expect, it } from "vitest";
import { LiveInk } from "../src/server/live-ink.js";
import { PenDriver } from "../src/server/pen.js";
import { Studio } from "../src/server/studio.js";
import { runTool, type ToolEnv } from "../src/server/tools.js";

function setup() {
  const studio = new Studio({ width: 400, height: 300, paper: "#ffffff" }, "runner", { maxMarks: 100, maxTurns: 10 });
  studio.setSpeed(0);
  const pen = new PenDriver(studio);
  const live = new LiveInk(studio, pen);
  const env: ToolEnv = { studio, pen, mode: "runner", imageFormat: "png", glimpses: false, claimLiveInk: (id) => live.claim(id) };
  const begun: number[] = [];
  studio.on((e) => {
    if (e.type === "stroke_begin") begun.push(e.id);
  });
  return { studio, pen, live, env, begun };
}

const s1 = { points: [[10, 10], [100, 10]] };
const s2 = { points: [[10, 50], [100, 50]] };
const s3 = { points: [[10, 90], [100, 90]] };

describe("live ink", () => {
  it("starts strokes while the call streams, and the tool reuses them", async () => {
    const { studio, pen, live, env, begun } = setup();
    live.beginMessage();
    live.blockStart({ type: "tool_use", id: "t1", name: "draw" });
    live.inputSnapshot({ tool: "ink", strokes: [s1, { points: [[10, 50]] }] }); // stroke 2 still being written
    await pen.idle();
    expect(begun).toHaveLength(1); // stroke 1 is already on paper
    live.inputSnapshot({ tool: "ink", strokes: [s1, s2, { points: [] }] });
    live.blockDone({ type: "tool_use", id: "t1", input: { tool: "ink", strokes: [s1, s2, s3] } });
    await pen.idle();
    expect(begun).toHaveLength(3);

    const r = await runTool("draw", { tool: "ink", strokes: [s1, s2, s3] }, env, "t1");
    expect(r.isError).toBeFalsy();
    expect(studio.marks).toHaveLength(3); // nothing drawn twice
    expect(begun).toHaveLength(3);
  });

  it("takes strokes back when the finished call differs", async () => {
    const { studio, pen, live, env } = setup();
    live.beginMessage();
    live.blockStart({ type: "tool_use", id: "t2", name: "draw" });
    live.inputSnapshot({ tool: "ink", strokes: [s1, s2] });
    await pen.idle();
    expect(studio.marks).toHaveLength(1);
    // the brush fields arrived after the strokes and changed the color
    const r = await runTool("draw", { tool: "ink", color: "red", strokes: [s1, s2] }, env, "t2");
    expect(r.isError).toBeFalsy();
    expect(studio.marks).toHaveLength(2);
    expect(studio.marks.every((m) => m.kind === "stroke" && m.style.color === "#d23a2f")).toBe(true);
  });

  it("rolls back unclaimed strokes when a turn fails", async () => {
    const { studio, pen, live } = setup();
    live.beginMessage();
    live.blockStart({ type: "tool_use", id: "t3", name: "draw" });
    live.inputSnapshot({ tool: "ink", strokes: [s1, s2, s3] });
    await pen.idle();
    expect(studio.marks).toHaveLength(2);
    expect(await live.rollback()).toBe(2);
    expect(studio.marks).toHaveLength(0);
  });

  it("stays out of draw calls that follow another tool call", async () => {
    const { pen, live, begun } = setup();
    live.beginMessage();
    live.blockStart({ type: "tool_use", id: "a", name: "look" });
    live.blockStart({ type: "tool_use", id: "b", name: "draw" });
    live.inputSnapshot({ tool: "ink", strokes: [s1, s2] });
    await pen.idle();
    expect(begun).toHaveLength(0);
  });
});
