// The runner's awkward moments: replies that can't be kept, messages that come while a piece is
// being signed, stopping in the middle, failures worth another try, and agents.
import { describe, expect, it } from "vitest";
import { PenDriver } from "../src/server/pen.js";
import { ProviderError, type AgentEvents, type AgentRunRequest, type AgentSession, type Turn, type TurnEvents, type TurnRequest, type TurnSession } from "../src/server/providers/common.js";
import type { Providers } from "../src/server/providers/index.js";
import { Runner } from "../src/server/runner.js";
import { Studio } from "../src/server/studio.js";
import { runTool, type ToolEnv } from "../src/server/tools.js";

const spec = { width: 400, height: 300, paper: "#ffffff" };

function easel(sessions: (TurnSession | AgentSession)[], { speed = 0, maxTurns = 10 } = {}) {
  const studio = new Studio(spec, "runner", { maxMarks: 200, maxTurns });
  studio.setSpeed(speed);
  const env: ToolEnv = { studio, pen: new PenDriver(studio), mode: "runner", imageFormat: "png", glimpses: false };
  let opened = 0;
  const providers = { normalize: () => ({ model: "fake", effort: "high" }), for: () => ({ open: () => sessions[opened++]! }) } as unknown as Providers;
  const runner = new Runner(studio, env.pen, env, providers, { model: "fake", effort: "high", maxTurns, liveInk: true });
  runner.setToolEndpoint(() => ({ url: "http://127.0.0.1:1/mcp", token: "t" }));
  const errors = () => studio.feed.filter((f) => f.kind === "error").map((f) => f.text);
  return { studio, env, runner, errors };
}

/** A scripted model that answers one turn after the other; `asked` holds the history it was sent each time. */
function model(...script: ((on: TurnEvents, req: TurnRequest) => Turn | Promise<Turn>)[]) {
  const asked: TurnRequest["messages"][] = [];
  const session: TurnSession = {
    kind: "turns",
    who: "The artist",
    autoContinue: 0,
    turn: async (req, on) => {
      asked.push([...req.messages]);
      return script[Math.min(asked.length, script.length) - 1]!(on, req);
    },
    critique: async () => ({ text: null, usage: {} }),
  };
  return { asked, session };
}

function agent(resumable: () => boolean, run: (req: AgentRunRequest, on: AgentEvents, n: number) => Promise<{ error?: string }>) {
  const told: string[] = [];
  const session: AgentSession = {
    kind: "agent",
    who: "The agent",
    get resumable() {
      return resumable();
    },
    run: (req, on) => run(req, on, told.push(req.message)),
  };
  return { told, session };
}

let calls = 0;
const call = (name: string, input: unknown): Turn => ({ content: [{ type: "tool_use", id: `call${++calls}`, name, input }], stopReason: "tool_use", usage: {} });
const say = (text: string): Turn => ({ content: [{ type: "text", text }], stopReason: "end_turn", usage: {} });
const line = (y: number) => ({ tool: "ink", strokes: [{ points: [[20, y], [380, y]] }] });
/** The model streams a draw call, so live ink puts it on the paper right away. */
const drawLive = (on: TurnEvents, turn: Turn) => {
  const block = turn.content[0] as { type: string; id: string; name: string; input: unknown };
  on.blockStart(block);
  on.blockDone(block);
};
async function until(ok: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!ok()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("the history", () => {
  it("leaves out replies of nothing or of thoughts only, which the next request would be refused for", async () => {
    const { asked, session } = model(
      () => ({ content: [{ type: "thinking", thinking: "Hm.", signature: "s" }], stopReason: "end_turn", usage: {} }),
      () => ({ content: [], stopReason: "end_turn", usage: {} }),
      () => say("Here I am."),
    );
    const { runner } = easel([session]);
    runner.begin({ prompt: "one" });
    await runner.settled();
    for (const text of ["hello?", "are you there?"]) {
      runner.nudge(text);
      await runner.settled();
    }
    expect(asked).toHaveLength(3);
    expect(asked[2]!.map((m) => m.role)).toEqual(["user", "user", "user"]);
  });

  it("keeps a tool call's result even if something breaks right after it", async () => {
    const { asked, session } = model(() => call("draw", line(100)), () => say("ok"));
    const { runner, studio } = easel([session]);
    runner.begin({ prompt: "one" });
    const live = (runner as unknown as { drawing: { live: { rollback: () => Promise<number> } } }).drawing.live;
    const rollback = live.rollback.bind(live);
    live.rollback = () => Promise.reject(new Error("the pen broke"));
    await runner.settled();
    expect(studio.status.state).toBe("error");
    live.rollback = rollback;
    runner.nudge("go on");
    await runner.settled();
    expect(JSON.stringify(asked[1]!.at(-1))).toMatch(/tool_result.*go on/);
  });
});

describe("what the person says and does", () => {
  it("answers a message that came while the piece was being signed", async () => {
    const { asked, session } = model(() => call("finish", { title: "Done" }), () => say("Of course."));
    const { runner, studio } = easel([session]);
    studio.on((e) => e.type === "finished" && runner.nudge("wait, add a moon"));
    runner.begin({ prompt: "a night sky" });
    await runner.settled();
    expect(asked).toHaveLength(2);
    expect(JSON.stringify(asked[1]!.at(-1))).toContain("wait, add a moon");
  });

  it("carries on after a stop, though the artist was only waiting", async () => {
    const { asked, session } = model(() => say("What next?"), () => call("finish", { title: "Carried on" }));
    const { runner, studio } = easel([session]);
    runner.begin({ prompt: "one" });
    await runner.settled();
    studio.stop();
    runner.halt();
    studio.resume();
    runner.resume();
    await runner.settled();
    expect(JSON.stringify(asked[1]!.at(-1))).toContain("lets you carry on");
    expect(studio.status.state).toBe("done");
  });

  it("leaves a signed piece signed when it is stopped and resumed", async () => {
    const { asked, session } = model(() => call("finish", { title: "Done" }));
    const { runner, studio } = easel([session]);
    runner.begin({ prompt: "one" });
    await runner.settled();
    studio.stop();
    runner.halt();
    studio.resume();
    runner.resume();
    await runner.settled();
    expect(asked).toHaveLength(1);
    expect(studio.status.state).toBe("done");
  });

  it("keeps a refused turn that is still being taken back out of the next drawing", async () => {
    const refused = model((on) => {
      drawLive(on, call("draw", line(50)));
      return { content: [], stopReason: "refusal", usage: {} };
    });
    const next = model(() => say("Let me think."));
    const { runner, studio, errors } = easel([refused.session, next.session], { speed: 1 });
    runner.begin({ prompt: "first" });
    await until(() => studio.active !== null);
    runner.halt();
    studio.reset(spec);
    runner.begin({ prompt: "second" });
    await runner.settled();
    await new Promise((r) => setTimeout(r, 300));
    expect(errors()).toEqual([]);
    expect(studio.marks).toHaveLength(0);
  });

  it("takes back live strokes of a turn that was halted just as it ended", async () => {
    const { session } = model((on) => {
      const turn = call("draw", line(50));
      drawLive(on, turn);
      runner.halt();
      return turn;
    });
    const { runner, studio } = easel([session]);
    runner.begin({ prompt: "one" });
    await runner.settled();
    expect(studio.marks).toHaveLength(0);
  });
});

describe("a stop in the middle of a turn", () => {
  it("leaves the rest of its calls undone, whoever has the paper by then", async () => {
    const first = model(() => ({
      content: [...call("look", {}).content, ...call("draw", line(200)).content, ...call("finish", { title: "Not mine" }).content],
      stopReason: "tool_use",
      usage: {},
    }));
    const next = model(() => say("Let me think."));
    const { runner, studio } = easel([first.session, next.session]);
    let turned = false;
    studio.on((e) => {
      if (e.type !== "status" || e.status.state !== "looking" || turned) return;
      turned = true;
      runner.halt();
      studio.reset(spec);
      runner.begin({ prompt: "second" });
    });
    runner.begin({ prompt: "first" });
    await until(() => turned);
    await runner.settled();
    await new Promise((r) => setTimeout(r, 50));
    expect(studio.marks).toHaveLength(0);
    expect(studio.feed.map((f) => f.text).join()).not.toContain("Not mine");
    expect(studio.status.state).toBe("waiting");
  });
});

describe("failures", () => {
  it("asks up to four more times when that may help, and not at all when it can't", async () => {
    const busy = model(() => Promise.reject(new ProviderError("busy", true, 1)));
    const wrong = model(() => Promise.reject(new ProviderError("wrong key")));
    const { runner, studio, errors } = easel([busy.session, wrong.session]);
    runner.begin({ prompt: "one" });
    await runner.settled();
    expect(busy.asked).toHaveLength(5);
    expect(errors()).toEqual(["busy"]);
    expect(studio.status.state).toBe("error");
    runner.begin({ prompt: "two" });
    await runner.settled();
    expect(wrong.asked).toHaveLength(1);
  });
});

describe("agents", () => {
  it("tells an agent everything again if it has no conversation to go back to", async () => {
    let known = false;
    const { told, session } = agent(() => known, async (_req, _on, n) => {
      if (n === 1) {
        await runTool("draw", line(100), env);
        return { error: "It crashed." };
      }
      known = true;
      return {};
    });
    const { runner, env } = easel([session]);
    runner.begin({ prompt: "a red boat" });
    await runner.settled();
    runner.nudge("try again");
    await runner.settled();
    runner.nudge("bigger");
    await runner.settled();
    expect(told[0]).toMatch(/a red boat[^]*it is blank/);
    expect(told[0]).toMatch(/easel MCP tools \([^)]*\bdraw\b/); // the names, not the code that lists them
    expect(told[1]).toMatch(/a red boat[^]*already holds marks[^]*try again/);
    expect(told[2]).toBe("Message from the person watching: bigger");
  });

  it("asks an agent to finish when its calls run out, and stops it if it won't", async () => {
    const notes: (string | null)[] = [];
    const { session } = agent(() => true, async (req) => {
      while (!req.signal.aborted && notes.length < 100) notes.push(runner.agentCalls());
      return {};
    });
    const { runner, studio, errors } = easel([session], { maxTurns: 5 });
    runner.begin({ prompt: "one" });
    await runner.settled();
    expect(notes.slice(0, 4)).toEqual([null, null, null, null]);
    expect(notes[4]).toMatch(/call finish/);
    expect(notes).toHaveLength(18);
    expect(errors()).toEqual(["Stopped after 18 tool calls, the limit for one session."]);
    expect(studio.status.state).toBe("stopped");
    expect(runner.refusal()).toMatch(/stopped/);
  });

  it("may only call tools while at work", async () => {
    const seen: (string | null)[] = [];
    const { session } = agent(() => true, async () => {
      seen.push(runner.refusal());
      runner.halt();
      seen.push(runner.refusal());
      return {};
    });
    const { runner } = easel([session]);
    expect(runner.refusal()).toMatch(/stopped/);
    runner.begin({ prompt: "one" });
    await runner.settled();
    expect(seen).toEqual([null, expect.stringMatching(/stopped/)]);
  });

  it("keeps a signed piece signed when the agent fails at its closing words", async () => {
    const { session } = agent(() => true, async () => {
      await runTool("finish", { title: "Done" }, env);
      return { error: "The connection dropped." };
    });
    const { runner, env, studio, errors } = easel([session]);
    runner.begin({ prompt: "one" });
    await runner.settled();
    expect(errors()).toEqual(["The connection dropped."]);
    expect(studio.status.state).toBe("done");
  });
});
