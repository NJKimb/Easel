import { describe, expect, it } from "vitest";
import { LiveInk } from "../src/server/live-ink.js";
import { PenDriver } from "../src/server/pen.js";
import { Studio } from "../src/server/studio.js";
import { runTool, type ToolEnv } from "../src/server/tools.js";

function setup(maxMarks = 100) {
  const studio = new Studio({ width: 400, height: 300, paper: "#ffffff" }, "runner", { maxMarks, maxTurns: 10 });
  studio.setSpeed(0);
  const pen = new PenDriver(studio);
  const live = new LiveInk(studio, pen);
  const env: ToolEnv = { studio, pen, mode: "runner", imageFormat: "png", glimpses: false, claimLiveInk: (id) => live.claim(id), liveMarks: (id) => live.landed(id) };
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

  it("leaves a new sheet alone when another drawing starts while strokes are taken back", async () => {
    const { studio, pen, live, env, begun } = setup();
    studio.setSpeed(1);
    live.beginMessage();
    live.blockStart({ type: "tool_use", id: "t2", name: "draw" });
    live.inputSnapshot({ tool: "ink", strokes: [s1, s2] });
    const call = runTool("draw", { tool: "ink", color: "red", strokes: [s1, s2] }, env, "t2");
    await new Promise((r) => setTimeout(r, 30));
    studio.reset(studio.spec);
    studio.setSpeed(0);
    begun.length = 0;
    expect((await call).isError).toBe(true);
    await pen.idle();
    expect([studio.marks.length, begun.length]).toEqual([0, 0]);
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

  it("leaves a call alone after one it had to leave to the draw tool, since that may be what it builds on", async () => {
    const { studio, pen, live, env } = setup();
    const outline = { strokes: [{ ellipse: { cx: 200, cy: 150, rx: 80, ry: 80 } }], tool: "ink" };
    const inside = { tool: "brush", size: 60, inside: [200, 150], strokes: [{ points: [[60, 150], [340, 150]] }] };
    live.beginMessage();
    for (const [id, input] of [["a", outline], ["b", inside]] as const) {
      live.blockStart({ type: "tool_use", id, name: "draw" });
      if (id === "a") live.inputSnapshot({ strokes: [...outline.strokes, { points: [] }] }); // which tool comes later
      live.blockDone({ type: "tool_use", id, input });
    }
    await pen.idle();
    expect(studio.marks).toHaveLength(0);
    for (const [id, input] of [["a", outline], ["b", inside]] as const) expect((await runTool("draw", input, env, id)).isError).toBeFalsy();
    expect(studio.marks).toHaveLength(2);
  });

  it("doesn't count strokes twice near the limit on marks", async () => {
    const { studio, pen, live, env } = setup(4);
    live.beginMessage();
    live.blockStart({ type: "tool_use", id: "t", name: "draw" });
    live.blockDone({ type: "tool_use", id: "t", input: { tool: "ink", strokes: [s1, s2, s3] } });
    await pen.idle();
    expect((await runTool("draw", { tool: "ink", strokes: [s1, s2, s3] }, env, "t")).isError).toBeFalsy();
    expect(studio.marks).toHaveLength(3);
    // and doesn't begin a call that can't be finished
    live.beginMessage();
    live.blockStart({ type: "tool_use", id: "u", name: "draw" });
    live.blockDone({ type: "tool_use", id: "u", input: { tool: "ink", strokes: [s1, s2] } });
    await pen.idle();
    expect(studio.marks).toHaveLength(3);
  });

  it("says that nothing was drawn when there was no area to stay inside of", async () => {
    const { studio, pen, live, env } = setup();
    const input = { tool: "brush", inside: [200, 150], strokes: [s1, s2, { points: [[10, 10], [3000, 10]] }] };
    live.beginMessage();
    live.blockStart({ type: "tool_use", id: "t", name: "draw" });
    live.blockDone({ type: "tool_use", id: "t", input });
    await pen.idle();
    const said = JSON.stringify((await runTool("draw", input, env, "t")).content);
    expect(said).toContain("Nothing was drawn");
    expect(said).not.toContain("were drawn as you wrote them");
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
