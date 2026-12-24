// The runner's life cycle: starting, stopping and carrying on at awkward moments.
import { describe, expect, it } from "vitest";
import { PenDriver } from "../src/server/pen.js";
import type { Providers } from "../src/server/providers/index.js";
import type { Turn, TurnEvents, TurnRequest, TurnSession } from "../src/server/providers/common.js";
import { Runner } from "../src/server/runner.js";
import { Studio } from "../src/server/studio.js";
import { runTool, type ToolEnv } from "../src/server/tools.js";

const spec = { width: 400, height: 300, paper: "#ffffff" };

/** A scripted model: each drawing opens the next session in the list. */
function setup(scripts: ((req: TurnRequest, on: TurnEvents, turn: number) => Promise<Turn>)[], speed = 0) {
  const studio = new Studio(spec, "runner", { maxMarks: 200, maxTurns: 50 });
  studio.setSpeed(speed);
  const pen = new PenDriver(studio);
  const env: ToolEnv = { studio, pen, mode: "runner", imageFormat: "png", glimpses: false };
  let opened = 0;
  const providers = {
    normalize: () => ({ model: "fake", effort: "high" }),
    for: () => ({
      open: (): TurnSession => {
        const script = scripts[opened++]!;
        let turn = 0;
        return { who: `artist ${opened}`, autoContinue: 0, turn: (req, on) => script(req, on, ++turn), critique: async () => ({ text: null, usage: {} }) };
      },
    }),
  } as unknown as Providers;
  const runner = new Runner(studio, pen, env, providers, { model: "fake", effort: "high", maxTurns: 10, liveInk: true });
  return { studio, pen, env, runner };
}

const call = (name: string, input: unknown): Turn => ({ content: [{ type: "tool_use", id: `t${Math.random()}`, name, input }], stopReason: "tool_use", usage: {} });
const say = (text: string): Turn => ({ content: [{ type: "text", text }], stopReason: "end_turn", usage: {} });
const line = (y: number) => ({ tool: "ink", strokes: [{ points: [[20, y], [380, y]] }] });
const untilAborted = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => {
    const stop = () => reject(new Error("aborted"));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });

async function until(ok: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!ok()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("runner life cycle", () => {
  it("starts a new drawing while the last one is still thinking", async () => {
    const { studio, runner } = setup([
      (req) => untilAborted(req.signal),
      async (_req, _on, turn) => (turn === 1 ? call("draw", line(100)) : call("finish", { title: "Second" })),
    ]);
    runner.begin({ prompt: "first" });
    await until(() => studio.status.turn === 1);
    runner.halt();
    studio.reset(spec);
    runner.begin({ prompt: "second" });
    await until(() => studio.status.state === "done");
    expect(studio.status.title).toBe("Second");
    expect(studio.marks).toHaveLength(1);
    expect(studio.feed.filter((f) => f.kind === "error")).toEqual([]);
  });

  it("keeps the strokes of the last drawing off the new sheet", async () => {
    const { studio, runner } = setup(
      [async () => call("draw", { tool: "ink", strokes: [50, 100, 150, 200].map((y) => ({ points: [[20, y], [380, y]] })) }), async () => say("Let me think.")],
      1,
    );
    runner.begin({ prompt: "first" });
    await until(() => studio.active !== null);
    runner.halt();
    studio.reset(spec);
    runner.begin({ prompt: "second" });
    await until(() => studio.status.state === "waiting");
    await new Promise((r) => setTimeout(r, 400));
    expect(studio.marks).toHaveLength(0);
    expect(studio.active).toBeNull();
    expect(studio.feed.some((f) => f.kind === "note")).toBe(false);
  });

  it("carries on when resumed before the halted turn has wound down", async () => {
    const { studio, runner } = setup([
      async (req, _on, turn) => {
        if (turn > 1) return call("finish", { title: "Carried on" });
        await untilAborted(req.signal).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 40)); // slow to let go
        throw new Error("aborted");
      },
    ]);
    runner.begin({ prompt: "one" });
    await until(() => studio.status.turn === 1);
    studio.stop();
    runner.halt();
    studio.resume();
    runner.resume();
    await until(() => studio.status.state === "done");
    expect(studio.status.title).toBe("Carried on");
  });

  it("goes back to thinking after a look or a stroke, also when it was paused", async () => {
    const { studio, env } = setup([]);
    for (const [name, input] of [["look", {}], ["draw", line(40)]] as const) {
      await runTool(name, input, env);
      expect(studio.status.state, name).toBe("thinking");
    }
    studio.pause();
    expect(studio.status.state).toBe("paused");
    studio.resume();
    expect(studio.status.state).toBe("thinking");
  });

  it("stays paused, and can go on, whatever the artist does in the meantime", async () => {
    const { studio, env } = setup([]);
    studio.setStatus({ state: "thinking" });
    studio.on((e) => e.type === "status" && e.status.state === "looking" && studio.pause());
    await runTool("look", {}, env); // the pause comes while it is at it
    studio.setStatus({ turn: 3 });
    expect(studio.status).toMatchObject({ state: "paused", turn: 3 });
    expect(studio.activity).toBe("thinking");
    studio.setStatus({ state: "waiting" });
    expect(studio.status.state).toBe("paused");
    studio.resume();
    expect(studio.status.state).toBe("waiting");
  });

  it("lets go of a paused drawing when a new sheet replaces it", async () => {
    const { studio, env } = setup([]);
    studio.pause();
    const late = runTool("draw", line(80), env);
    await new Promise((r) => setTimeout(r, 10));
    studio.reset(spec);
    const r = await late;
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toContain("This drawing is over");
    expect(studio.marks).toHaveLength(0);
  });

  it("tells the artist about a drawing that is already on the sheet", async () => {
    let asked = "";
    const { studio, runner } = setup([
      async (req) => {
        asked = JSON.stringify(req.messages[0]);
        return say("ok");
      },
    ]);
    runner.begin({ prompt: "add a moon", onSheet: { title: "Night", prompt: "a night sky" } });
    await runner.settled();
    expect(studio.status.state).toBe("waiting");
    expect(asked).toContain("carry on with the drawing");
    expect(asked).toContain("a night sky");
    expect(asked).not.toContain("it is blank");
  });
});
