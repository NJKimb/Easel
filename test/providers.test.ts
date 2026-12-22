// What the model backends do when things don't go to plan, and how they say what is wrong.
import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeConfigDir } from "../src/server/providers/claude.js";
import { chatCodex } from "../src/server/providers/codex-api.js";
import { Lookout, type AgentRunRequest } from "../src/server/providers/common.js";
import { chatGemini, parseRetryDelayMs } from "../src/server/providers/gemini-api.js";
import * as googleCli from "../src/server/providers/google-cli-api.js";
import { AntigravityProvider, GeminiCliProvider } from "../src/server/providers/google-cli.js";
import { removeWorkspace } from "../src/server/providers/cli-process.js";
import { Providers } from "../src/server/providers/index.js";
import { buildMessages, chat, discoverOllama } from "../src/server/providers/ollama-api.js";

const signal = new AbortController().signal;
const nothing = () => {};
const temps: string[] = [];
let server: Server | null = null;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  server?.closeAllConnections();
  server?.close();
  server = null;
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function serve(handler: RequestListener): Promise<string> {
  server = createServer(handler);
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const streams = (events: unknown[], status = 200) =>
  vi.stubGlobal("fetch", async () => new Response(status === 200 ? events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") : JSON.stringify(events[0]), { status }));

describe("looking for models", () => {
  it("looks one at a time, not again right away, and survives a failure", async () => {
    let looks = 0;
    vi.spyOn(console, "error").mockImplementation(nothing);
    const lookout = new Lookout(async () => {
      looks++;
      throw new Error("no luck");
    });
    expect(lookout.done).toBe(false);
    await Promise.all([lookout.refresh(), lookout.refresh(), lookout.ready()]);
    await lookout.refresh();
    expect(looks).toBe(1);
    expect(lookout.done).toBe(true);
  });

  it("offers every backend's models before any of them has been looked for, with valid ids", () => {
    const providers = new Providers({ ollama: { url: "http://127.0.0.1:1", context: 16384 } });
    const { models, providers: infos } = providers.choices("claude-code:opus", "high");
    for (const id of ["claude-code", "codex-cli", "antigravity", "gemini-cli", "ollama"]) expect(infos.find((p) => p.id === id)!.setupHint).toBeUndefined();
    for (const m of models) expect(providers.for(m.id)?.id).toBe(m.provider);
    expect(models.filter((m) => m.usable === false)).toEqual([]);
  });
});

describe("Claude", () => {
  it("looks for the sign-in where the SDK keeps it", () => {
    expect(claudeConfigDir({ APPDATA: "/roaming" }, "win32")).toBe(join("/roaming", "Anthropic"));
    expect(claudeConfigDir({ XDG_CONFIG_HOME: "/xdg" }, "linux")).toBe(join("/xdg", "anthropic"));
    expect(claudeConfigDir({}, "darwin")).toBe(join(homedir(), ".config", "anthropic"));
    expect(claudeConfigDir({ ANTHROPIC_CONFIG_DIR: "/mine", APPDATA: "/roaming" }, "win32")).toBe("/mine");
  });
});

describe("Gemini API", () => {
  const ask = () => chatGemini({ apiKey: "k", model: "gemini-4-neon", system: "s", contents: [], tools: [], signal, onThinking: nothing, onText: nothing, onToolCall: nothing });

  it("doesn't count cached tokens twice", async () => {
    streams([{ candidates: [{ content: { parts: [{ text: "hi" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 120, cachedContentTokenCount: 100, candidatesTokenCount: 5 } }]);
    expect((await ask()).usage).toEqual({ input: 20, output: 5, cacheRead: 100 });
  });

  it("asks again after a garbled tool call, and explains a blocked request", async () => {
    streams([{ candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL" }] }]);
    await expect(ask()).rejects.toMatchObject({ retryable: true, message: expect.stringContaining("garbled") });
    streams([{ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } }]);
    expect(await ask()).toMatchObject({ stopReason: "refusal", explanation: expect.stringContaining("prohibited content") });
  });

  it("waits as long as Google asks", async () => {
    streams([{ error: { message: "slow down", details: [{ "@type": "RetryInfo", retryDelay: "17s" }] } }], 429);
    await expect(ask()).rejects.toMatchObject({ retryable: true, retryAfterMs: 17_000 });
    expect(parseRetryDelayMs("{}")).toBeUndefined();
  });
});

describe("OpenAI API", () => {
  const ask = () => chatCodex({ apiKey: "k", baseUrl: "http://x", model: "gpt-5.4", system: "s", input: [], tools: [], signal, onThinking: nothing, onText: nothing, onBlockStart: nothing, onBlockDone: nothing });

  it("asks again after a failure without a reason, not after one that will stay", async () => {
    streams([{ type: "error", message: "oops" }]);
    await expect(ask()).rejects.toMatchObject({ retryable: true });
    streams([{ type: "error", code: "invalid_prompt", message: "no" }]);
    await expect(ask()).rejects.toMatchObject({ retryable: false });
    streams([{ error: { message: "conflict" } }], 409);
    await expect(ask()).rejects.toMatchObject({ retryable: true });
  });

  it("calls a filtered reply a refusal", async () => {
    streams([{ type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "content_filter" } } }]);
    expect(await ask()).toMatchObject({ stopReason: "refusal", explanation: expect.stringContaining("content filter") });
  });
});

describe("Ollama", () => {
  const ask = (url: string) => chat({ url, model: "m", messages: [], tools: [], think: undefined, numCtx: 1024, numPredict: 10, signal, onThinking: nothing, onText: nothing, onToolCall: nothing });

  it("tells a server that isn't there from a connection that broke", async () => {
    await expect(ask("http://127.0.0.1:1")).rejects.toMatchObject({ retryable: false, message: expect.stringContaining("Is it running?") });
    const url = await serve((_req, res) => res.destroy());
    await expect(ask(url)).rejects.toMatchObject({ retryable: true });
  });

  it("reads a reply that comes in pieces, and an error's text", async () => {
    let status = 200;
    const url = await serve((req, res) => {
      req.resume();
      res.writeHead(status);
      if (status !== 200) return res.end('{"error":"model not found"}');
      res.write('{"message":{"content":"Hel');
      setTimeout(() => res.end('lo"}}\n{"done":true,"done_reason":"stop","prompt_eval_count":7,"eval_count":2}\n'), 20);
    });
    expect(await ask(url)).toMatchObject({ content: [{ type: "text", text: "Hello" }], usage: { input: 7, output: 2 } });
    status = 404;
    await expect(ask(url)).rejects.toMatchObject({ retryable: false, message: expect.stringContaining("model not found") });
  });

  it("keeps what it knows about a model when Ollama is too busy to say", async () => {
    const url = await serve((req, res) => {
      if (req.url === "/api/tags") res.end('{"models":[{"name":"known"},{"name":"new"}]}');
      else res.writeHead(500).end();
    });
    const known = new Map([["known", { name: "known", vision: true, tools: true, thinking: true }]]);
    const { models } = await discoverOllama(url, known);
    expect(models.find((m) => m.name === "known")?.thinking).toBe(true);
    expect(models.find((m) => m.name === "new")?.tools).toBe(true); // not ruled out for being slow
  });

  it("never trims a tool call away from its result", () => {
    const h: BetaMessageParam[] = [{ role: "user", content: "Please draw: a cat" }];
    for (let i = 0; i < 20; i++) {
      h.push({ role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "draw", input: { strokes: "x".repeat(2000) } }] });
      h.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "y".repeat(2000) }] });
    }
    h.push({ role: "user", content: "a message on its own" }); // two in a row, as after a reply that wasn't kept
    const win = { start: 1 };
    buildMessages("sys", [], h, win, 2048);
    expect(h[win.start]!.role).toBe("assistant");
  });
});

describe("the Google CLIs", () => {
  const run = (code: string, kind: "antigravity" | "gemini-cli" = "gemini-cli") => {
    const dir = mkdtempSync(join(tmpdir(), "easel-test-google-"));
    temps.push(dir);
    writeFileSync(join(dir, "stub.mjs"), code);
    const errors: string[] = [];
    const usage: unknown[] = [];
    const done = googleCli.runGoogleCli({
      kind, dir, model: "auto", effort: "default", prompt: "draw", systemRules: "The briefing.", mcpUrl: "http://127.0.0.1:1/mcp", mcpToken: "t", signal,
      command: { command: process.execPath, args: [join(dir, "stub.mjs")] },
      onSessionId: nothing, onThinking: nothing, onText: nothing, onToolUse: nothing, onError: (m) => errors.push(m), onUsage: (u) => usage.push(u),
    });
    return done.then((outcome) => ({ ...outcome, errors, usage, dir }));
  };
  const print = (...events: unknown[]) => events.map((e) => `console.log(${JSON.stringify(JSON.stringify(e))});`).join("\n");

  it("gives the reason a run failed once, in the CLI's own words", async () => {
    const out = await run(`${print({ type: "result", status: "error", error: { type: "Quota", message: "Quota exceeded" } })} process.stderr.write("    at google-auth-library/x.js"); process.exitCode = 1;`);
    expect(out.failure).toBe("Quota exceeded");
    expect(out.errors).toEqual([]);
  });

  it("passes on a problem it got over, and counts cached tokens once", async () => {
    const out = await run(print({ type: "error", message: "Retrying" }, { type: "message", role: "assistant", content: "On it." }, { type: "result", status: "success", stats: { input_tokens: 100, output_tokens: 4, cached: 60 } }));
    expect(out.failure).toBeUndefined();
    expect(out.errors).toEqual(["Retrying"]);
    expect(out.usage).toEqual([{ input: 40, output: 4, cacheRead: 60 }]);
    expect(readFileSync(join(out.dir, "GEMINI.md"), "utf8")).toBe("The briefing.");
  });

  it("sends people to the sign-in only when that is the trouble, and stays in one folder", async () => {
    const spy = vi.spyOn(googleCli, "runGoogleCli");
    const on = { thinking: nothing, text: nothing, toolUse: nothing, error: nothing, usage: nothing };
    const req: AgentRunRequest = { message: "draw", system: "s", tools: { url: "http://127.0.0.1:1/mcp", token: "t" }, signal };
    const failing = (failure: string) => spy.mockResolvedValueOnce({ exitCode: 1, sessionId: "s1", failure });
    const session = new GeminiCliProvider().open("gemini-cli:auto", "default");
    failing("RESOURCE_EXHAUSTED at google-auth-library/oauth2client.js");
    expect((await session.run(req, on)).error).toContain("RESOURCE_EXHAUSTED");
    failing("Please set an Auth method in your settings.json");
    expect((await session.run(req, on)).error).toMatch(/^Run 'gemini' in a terminal/);
    const [first, second] = spy.mock.calls.map(([o]) => o);
    expect(second!.dir).toBe(first!.dir); // Gemini CLI looks for the conversation per folder
    expect(second!.resumeId).toBe("s1");
    expect(existsSync(first!.dir)).toBe(true);
    failing("Error: not signed in");
    expect((await new AntigravityProvider().open("antigravity:auto", "high").run(req, on)).error).toMatch(/^Run 'agy login'/);
    for (const [o] of spy.mock.calls) removeWorkspace(o.dir);
  });
});
