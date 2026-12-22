// The command line: what it accepts, what it says about mistakes, and drawing from a script.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { fileName, runDrawCommand, type DrawResult } from "../src/server/draw-command.js";
import { checkModels, parseCommand, UsageError, type Command } from "../src/server/options.js";
import type { AgentRunRequest, Turn, TurnEvents, TurnRequest } from "../src/server/providers/common.js";
import { Providers } from "../src/server/providers/index.js";
import { runSessionsCommand, runTimelapseCommand } from "../src/server/recordings-command.js";
import { count, duration, plain, table } from "../src/server/terminal.js";

const temps: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "easel-cli-"));
  temps.push(d);
  return d;
};
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

function parse<K extends Command["command"]>(kind: K, ...args: string[]): Command & { command: K } {
  const cmd = parseCommand(args);
  expect(cmd.command).toBe(kind);
  return cmd as Command & { command: K };
}

/** What a run wrote to each stream. */
function capture() {
  const text = { out: "", err: "" };
  vi.spyOn(process.stdout, "write").mockImplementation((s) => ((text.out += String(s)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((s) => ((text.err += String(s)), true));
  return text;
}

describe("reading the command line", () => {
  it("fills in the defaults", () => {
    expect(parse("serve", "serve")).toMatchObject({ open: false, app: { mode: "runner", port: 4777, host: "127.0.0.1", speed: 1, maxMarks: 1500, maxTurns: 160, sheet: { width: 1024, height: 768, paper: "#fbf8f1" }, glimpses: true, liveInk: true, critique: true } });
    expect(parse("mcp", "mcp", "--open", "--model", "whatever")).toMatchObject({ open: true, app: { mode: "mcp" } });
    expect(parse("draw", "draw", "a fox")).toMatchObject({ prompt: "a fox", models: [undefined], json: false, watch: false, app: { speed: 0 } });
    expect(parse("help").command).toBe("help");
    expect(parse("help", "draw", "--help").command).toBe("help");
  });

  it("takes what it is given", () => {
    const cmd = parse("draw", "draw", "--model", "claude-opus-5-6", "a fox", "--model=ollama:qwen3-vl:8b", "--canvas", "portrait", "--paper", "navy", "--speed", "2", "--no-critique", "--watch");
    expect(cmd).toMatchObject({ prompt: "a fox", models: ["claude-opus-5-6", "ollama:qwen3-vl:8b"], watch: true, app: { speed: 2, critique: false, sheet: { width: 768, height: 1024, paper: "#1d2a57" } } });
    expect(parse("draw", "draw", "--reference", "cat.png").prompt).toBe("Draw the reference image");
    expect(parse("timelapse", "timelapse", "latest", "--seconds", "8")).toMatchObject({ id: "latest", seconds: 8 });
  });

  it.each([
    [["paint"], /there is no "paint" command/],
    [["serve", "--canvas", "foo"], /--canvas "foo".*landscape, portrait or square/],
    [["serve", "--canvas", "constructor"], /--canvas "constructor"/],
    [["serve", "--nope"], /unknown option '--nope'/],
    [["serve", "--port"], /'--port <value>' argument missing/],
    [["serve", "--port", "70000"], /--port 70000 is out of range; use 1 to 65,535/],
    [["serve", "--speed", "-1"], /--speed needs a value; if it starts with a dash, write --speed=<value>/],
    [["serve", "--speed=-1"], /--speed -1 is out of range/],
    [["serve", "--speed", "fast"], /--speed "fast" is not a number/],
    [["serve", "--max-turns", "1.5"], /--max-turns 1.5 is not a whole number/],
    [["serve", "--paper", "plaid"], /--paper "plaid" is not a color/],
    [["serve", "--image-format", "bmp"], /png, webp or jpeg/],
    [["serve", "--model", "a", "--model", "b"], /--model can be given once/],
    [["draw"], /say what to draw/],
    [["draw", "a", "lighthouse"], /put it in quotes/],
    [["draw", "x".repeat(4001)], /too long/],
    [["timelapse"], /takes one recording/],
    [["sessions", "extra"], /unexpected argument 'extra'/i],
  ])("explains %j in one line", (args, message) => {
    let err: unknown;
    try {
      parseCommand(args);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(UsageError);
    expect((err as Error).message).toMatch(message);
    expect((err as Error).message).not.toContain("\n");
  });

  it("knows which models and efforts exist", () => {
    const providers = new Providers(parse("serve", "serve").app.backends);
    expect(() => checkModels(providers, [undefined, "claude-opus-5-6", "ollama:anything"], "max")).not.toThrow();
    expect(() => checkModels(providers, ["claud"], undefined)).toThrow(/no backend serves a model called "claud"/);
    expect(() => checkModels(providers, [], "hihg")).toThrow(/--effort "hihg"/);
  });
});

// ------------------------------------------------------------------- drawing

const call = (name: string, input: unknown): Turn => ({ content: [{ type: "tool_use", id: `t${Math.random()}`, name, input }], stopReason: "tool_use", usage: { input: 100, output: 10, cacheRead: 50 } });
const line = (y: number) => call("draw", { tool: "ink", note: "a line", strokes: [{ points: [[20, y], [600, y]] }] });

type Artist = (turn: number, req: TurnRequest, on: TurnEvents) => Turn | Promise<Turn>;

/** Stand-in backends: each model id is answered by the artist of that name. */
function artists(cast: Record<string, Artist>): Providers {
  const provider = {
    id: "claude",
    efforts: ["high"],
    defaultEffort: "high",
    owns: (m: string) => m in cast,
    info: () => ({}),
    models: () => [],
    open: (model: string) => {
      let turn = 0;
      return { kind: "turns", who: model, autoContinue: 0, critique: async () => ({ text: null, usage: {} }), turn: async (req: TurnRequest, on: TurnEvents) => cast[model](++turn, req, on) };
    },
  };
  return Object.assign(Object.create(Providers.prototype) as Providers, { list: [provider] });
}

async function draw(cast: Record<string, Artist>, ...args: string[]) {
  const sessions = temp();
  const cmd = parse("draw", "draw", ...args, "--sessions-dir", sessions, "--port", "4946", "--no-critique");
  cmd.app.providers = artists(cast);
  const text = capture();
  const code = await runDrawCommand(cmd);
  return { code, sessions, ...text };
}

const signs: Artist = (turn) => (turn === 1 ? line(100) : call("finish", { title: "A Line" }));

describe("easel draw", () => {
  it("gives each model the same prompt and saves its picture", async () => {
    const out = join(temp(), "pictures");
    const r = await draw({ "house:a": signs, b: signs }, "a line", "--model", "house:a", "--model", "b", "--model", "b", "--out", out, "--json");
    expect(r.code).toBe(0);
    const results = JSON.parse(r.out) as DrawResult[];
    expect(results.map((x) => [x.model, x.status, x.title, x.marks, x.turns, x.file])).toEqual([
      ["house:a", "finished", "A Line", 1, 2, join(out, "house-a.png")],
      ["b", "finished", "A Line", 1, 2, join(out, "b.png")],
      ["b", "finished", "A Line", 1, 2, join(out, "b-2.png")],
    ]);
    expect(results[0].tokens).toEqual({ input: 200, output: 20, cacheRead: 100, cacheWrite: 0 });
    expect(readdirSync(out).sort()).toEqual(["b-2.png", "b.png", "house-a.png"]);
    expect(readdirSync(r.sessions).sort()).toEqual(results.map((x) => x.id).sort());
    const picture = await loadImage(join(out, "b.png"));
    expect([picture.width, picture.height]).toEqual([1024, 768]);
    expect(r.err).toContain("[2/3] b (high): a line");
    expect(r.err).toMatch(/turn 1 .* 0 marks {2}a line/);
  });

  it("tells apart the ways a drawing can fail", async () => {
    const said: Artist = (_turn, _req, on) => (on.text("I would rather not."), { content: [{ type: "text", text: "I would rather not." }], stopReason: "end_turn", usage: {} });
    const { ProviderError } = await import("../src/server/providers/common.js");
    const r = await draw(
      {
        signs,
        stops: (turn, req, on) => (turn === 1 ? line(100) : said(turn, req, on)),
        said,
        broken: () => {
          throw new ProviderError("The key is wrong.");
        },
      },
      "a line",
      ...["signs", "stops", "said", "broken"].flatMap((m) => ["--model", m]),
      "--json",
    );
    expect(r.code).toBe(1);
    const results = JSON.parse(r.out) as DrawResult[];
    expect(results.map((x) => [x.model, x.status, x.file !== null])).toEqual([["signs", "finished", true], ["stops", "unfinished", true], ["said", "failed", false], ["broken", "failed", false]]);
    expect(results.map((x) => x.problem)).toEqual([null, expect.stringContaining('Its last words: "I would rather not."'), expect.stringContaining("without calling finish"), "The key is wrong."]);
    expect(r.err).not.toContain("Send a message");
  });

  it("shows a reference image to every model", async () => {
    const file = join(temp(), "photo.png");
    writeFileSync(file, createCanvas(40, 30).encodeSync("png"));
    const seen: string[] = [];
    const looks: Artist = (turn, req) => {
      if (turn === 1) seen.push(JSON.stringify(req.messages[0]).slice(0, 60));
      return signs(turn, req, undefined as unknown as TurnEvents);
    };
    const r = await draw({ a: looks, b: looks }, "--reference", file, "--model", "a", "--model", "b");
    expect(r.code).toBe(0);
    expect(seen).toHaveLength(2);
    expect(seen.every((s) => s.includes('"type":"image"'))).toBe(true);
    expect(r.out.split("\n")[0]).toMatch(/^model +result +title +marks +turns +tokens in +out +time +file$/);
    for (const id of readdirSync(r.sessions)) expect(JSON.parse(readFileSync(join(r.sessions, id, "session.json"), "utf8")).reference).toMatch(/\.png$/);
  });

  it("gives agent backends the tools over the local endpoint, and refuses drawings from the viewer", async () => {
    const refused: unknown[] = [];
    const agent = {
      kind: "agent",
      who: "The agent",
      resumable: false,
      run: async ({ tools }: AgentRunRequest) => {
        const ws = new WebSocket(tools.url.replace("http", "ws").replace("/mcp", "/ws"));
        await new Promise<void>((done) => {
          ws.on("open", () => ws.send(JSON.stringify({ type: "start", prompt: "something else" })));
          ws.on("message", (m) => {
            const msg = JSON.parse(String(m)) as { type: string };
            if (msg.type === "start_reply") (refused.push(msg), ws.close(), done());
          });
        });
        const client = new Client({ name: "agent", version: "1" });
        await client.connect(new StreamableHTTPClientTransport(new URL(tools.url), { requestInit: { headers: { authorization: `Bearer ${tools.token}` } } }));
        await client.callTool({ name: "draw", arguments: { tool: "ink", strokes: [{ points: [[20, 40], [600, 40]] }] } });
        await client.callTool({ name: "finish", arguments: { title: "By an agent" } });
        await client.close();
        return {};
      },
    };
    const providers = artists({ agent: signs });
    (providers.list[0] as { open: unknown }).open = () => agent;
    const cmd = parse("draw", "draw", "a line", "--model", "agent", "--sessions-dir", temp(), "--port", "4946", "--no-critique", "--json");
    cmd.app.providers = providers;
    const text = capture();
    expect(await runDrawCommand(cmd)).toBe(0);
    expect(JSON.parse(text.out)[0]).toMatchObject({ status: "finished", title: "By an agent", marks: 1, turns: 2 });
    expect(refused).toEqual([{ type: "start_reply", ok: false, error: expect.stringContaining("from the command line") }]);
  });

  it("stops cleanly on Ctrl+C and keeps what is there", async () => {
    const waits: Artist = (turn, req) => {
      if (turn === 1) return line(100);
      setTimeout(() => process.emit("SIGINT"), 20);
      return new Promise((_, reject) => req.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    };
    const r = await draw({ waits, signs }, "a line", "--model", "waits", "--model", "signs", "--json");
    expect(r.code).toBe(130);
    const results = JSON.parse(r.out) as DrawResult[];
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ model: "waits", status: "stopped", marks: 1 });
    expect(existsSync(results[0].file!)).toBe(true);
    expect(process.listenerCount("SIGINT")).toBe(0);
  });

  it("refuses what it can't use before anything is drawn", async () => {
    await expect(draw({ signs }, "x", "--model", "nobody")).rejects.toThrow(/no backend serves/);
    await expect(draw({ signs }, "x", "--model", "signs", "--reference", "nowhere.png")).rejects.toThrow(/there is no such file/);
    const text = join(temp(), "not-a-picture.png");
    writeFileSync(text, "hello");
    await expect(draw({ signs }, "x", "--model", "signs", "--reference", text)).rejects.toThrow(/--reference .* can't be used: Could not read/);
    await expect(draw({ signs }, "x", "--model", "signs", "--out", join(text, "sub"))).rejects.toThrow(/--out .* can't be used/);
  });

  it("says in one line what is wrong with a folder or an address", async () => {
    const file = join(temp(), "a-file");
    writeFileSync(file, "");
    const start = (...args: string[]) =>
      new Promise<{ code: number | null; err: string }>((done) => {
        const child = spawn(process.execPath, ["--import", "tsx", "src/server/index.ts", "mcp", "--port", "4995", ...args], { stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        child.stderr.on("data", (d) => (err += d));
        child.on("close", (code) => done({ code, err }));
      });
    const all = await Promise.all([start("--sessions-dir", file), start("--host", "192.0.2.1")]);
    for (const { code, err } of all) {
      expect(err.split("\n").filter((l) => l && !l.startsWith("[easel]"))).toEqual([expect.stringMatching(/^easel: \S/)]);
      expect(code).toBe(2);
    }
  });

  it("names files after models", () => {
    const taken = new Set<string>();
    expect(["ollama:qwen3-vl:8b", "A", "a", "../..", "claude-opus-5-6"].map((m) => fileName(m, taken))).toEqual(["ollama-qwen3-vl-8b", "A", "a-2", "drawing", "claude-opus-5-6"]);
  });
});

describe("easel sessions and easel timelapse", () => {
  it("lists recordings and saves one as a GIF", async () => {
    const { sessions } = await draw({ signs }, "a line\u001b[31m", "--model", "signs");
    vi.restoreAllMocks();
    let text = capture();
    expect(await runSessionsCommand(parse("sessions", "sessions", "--sessions-dir", sessions))).toBe(0);
    expect(text.out).toMatch(/^id +model +marks +time +title\n\S+ +signs +1 +\d+s +signed +A Line\n$/);
    vi.restoreAllMocks();
    text = capture();
    await runSessionsCommand(parse("sessions", "sessions", "--json", "--sessions-dir", sessions));
    expect(JSON.parse(text.out)).toHaveLength(1);

    const file = join(sessions, "made", "line.gif");
    vi.restoreAllMocks();
    text = capture();
    expect(await runTimelapseCommand(parse("timelapse", "timelapse", "latest", "--seconds", "3", "--width", "200", "--out", file, "--sessions-dir", sessions))).toBe(0);
    expect(text.out).toBe(`${file}\n`);
    expect(readFileSync(file).toString("latin1", 0, 6)).toBe("GIF89a");
    await expect(runTimelapseCommand(parse("timelapse", "timelapse", "nope", "--sessions-dir", sessions))).rejects.toThrow(/there is no recording "nope"/);
    await expect(runTimelapseCommand(parse("timelapse", "timelapse", "latest", "--width", "9", "--sessions-dir", sessions))).rejects.toThrow(/--width must be a number from 160 to 1024/);
  });
});

describe("text for the terminal", () => {
  it("keeps other people's words on one harmless line", () => {
    expect(plain("a\u001b[31m\nb\u0007")).toBe("a [31m b");
    expect(plain("x".repeat(20), 10)).toBe("xxxxxxxxx…");
    expect([duration(400), duration(65_000), duration(3_725_000)]).toEqual(["0s", "1m 05s", "1h 02m"]);
    expect([count(999), count(12_345), count(1_250_000)]).toEqual(["999", "12.3k", "1.3M"]);
    expect(table(["a", "n"], [["xx", "5"], ["y", "12"]], ["n"])).toBe("a    n\nxx   5\ny   12\n");
  });
});
