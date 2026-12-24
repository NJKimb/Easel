// Drawing on a hosted Easel with a tool of one's own, over MCP with a connection token.

import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { ServerMsg } from "../src/shared/protocol.js";
import { PenDriver } from "../src/server/pen.js";
import { clientName } from "../src/server/site/guests.js";
import { startSite, type Site, type SiteOptions } from "../src/server/site/site.js";
import { Studio } from "../src/server/studio.js";
import { nearlyFill } from "./helpers/recordings.js";
import { toSamples } from "./helpers/samples.js";

let dir: string;
let site: Site;
let options: SiteOptions;
let origin: string;
const clients: Client[] = [];
const sockets: WebSocket[] = [];

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "easel-guests-"));
  for (const page of ["index.html", "login.html"]) writeFileSync(join(dir, page), "");
  const port = await freePort();
  origin = `http://localhost:${port}`;
  options = {
    host: "127.0.0.1", port, publicUrl: new URL(origin), dataDir: join(dir, "data"), viewerDir: dir, secret: Buffer.alloc(32, 7), signupCode: null,
    proxyHops: 0, maxDrawing: 8, maxRecordings: 200, maxStorageMb: 2048, checkKey: async (_p, key) => key,
  };
  site = await startSite(options);
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => undefined);
  for (const s of sockets.splice(0)) s.terminate();
  await site.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Person {
  cookie: string;
  token: string;
}

const call = (path: string, method: string, cookie = "", body?: object) =>
  fetch(origin + path, { method, headers: { origin, cookie, "content-type": "application/json" }, body: body && JSON.stringify(body) });

async function person(name: string): Promise<Person> {
  const res = await call("/auth/signup", "POST", "", { email: `${name}@example.com`, password: "a long password", code: "" });
  const cookie = res.headers.get("set-cookie")!.split(";")[0];
  return { cookie, token: await newToken(cookie) };
}

const newToken = async (cookie: string) => ((await (await call("/api/account/tools", "POST", cookie)).json()) as { token: string }).token;

async function tool(token: string, name = "claude-code"): Promise<Client> {
  const client = new Client({ name, version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(client);
  return client;
}

async function use(client: Client, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  const res = (await client.callTool({ name, arguments: args })) as { content: { type: string; text?: string }[]; isError?: boolean };
  return { text: res.content.map((c) => c.text ?? "").join("\n"), isError: res.isError ?? false };
}

async function watch(cookie: string): Promise<{ send(msg: object): void; last<T extends ServerMsg["type"]>(type: T): Promise<Extract<ServerMsg, { type: T }>>; heard: ServerMsg[] }> {
  const ws = new WebSocket(`${origin.replace("http", "ws")}/ws`, { headers: { origin, cookie } });
  sockets.push(ws);
  const heard: ServerMsg[] = [];
  ws.on("message", (raw) => heard.push(JSON.parse(String(raw))));
  await vi.waitFor(() => expect(heard.length).toBeGreaterThan(0));
  return {
    heard,
    send: (msg) => ws.send(JSON.stringify(msg)),
    last: async (type) => {
      await vi.waitFor(() => expect(heard.some((m) => m.type === type)).toBe(true));
      return heard.findLast((m) => m.type === type) as never;
    },
  };
}

const LINE = { tool: "ink", strokes: [{ points: [[100, 100], [160, 100]] }] };

describe("a user's own tool", () => {
  it("draws in its user's room, live and recorded", async () => {
    const [ann, bob] = [await person("ann"), await person("bob")];
    const [a, b] = [await watch(ann.cookie), await watch(bob.cookie)];
    const claude = await tool(ann.token);
    expect(claude.getInstructions()).toContain("start_drawing");
    expect((await claude.listTools()).tools.map((t) => t.name)).toEqual(expect.arrayContaining(["start_drawing", "draw", "look", "finish"]));

    expect(await use(claude, "draw", LINE)).toMatchObject({ isError: true, text: expect.stringContaining("start_drawing") });
    const up = await use(claude, "start_drawing", { request: "a secret line", canvas: "square", paper: "cream" });
    expect(up).toMatchObject({ isError: false, text: expect.stringContaining("896×896") });
    expect(await a.last("hello")).toMatchObject({ mode: "mcp", canvas: { width: 896 }, status: { sessionId: expect.stringContaining("a-secret-line") } });
    expect(await use(claude, "draw", LINE)).toMatchObject({ isError: false });
    expect(await a.last("stroke_end")).toBeTruthy();
    let signed = await use(claude, "finish", { title: "A line" });
    if (!signed.text.includes("saved") && !a.heard.some((m) => m.type === "finished")) signed = await use(claude, "finish", { title: "A line" });
    expect(await a.last("finished")).toMatchObject({ title: "A line" });

    const list = async (p: Person) => (await (await call("/api/sessions", "GET", p.cookie)).json()) as object[];
    expect(await list(ann)).toMatchObject([{ prompt: "a secret line", model: "Claude Code", mode: "mcp", title: "A line", marks: 1 }]);
    expect(await list(bob)).toEqual([]);
    expect(JSON.stringify(b.heard)).not.toContain("secret line");
  });

  it("needs a token that works", async () => {
    const ann = await person("ann");
    await expect(tool("easel_made-up")).rejects.toThrow();
    await expect(tool("")).rejects.toThrow();
    const post = (headers: Record<string, string>) => fetch(`${origin}/mcp`, { method: "POST", headers, body: "{}" });
    expect((await post({ cookie: ann.cookie })).status).toBe(401); // a sign-in is no token
    expect((await post({ authorization: `Bearer ${ann.token}`, origin: "https://evil.example" })).status).toBe(403);
    // and a token is no sign-in
    expect((await fetch(`${origin}/api/account`, { headers: { authorization: `Bearer ${ann.token}` } })).status).toBe(401);

    const claude = await tool(ann.token);
    const next = await newToken(ann.cookie);
    await expect(use(claude, "look")).rejects.toThrow();
    // the old connection is gone, also for whoever has the new token
    const id = (claude.transport as StreamableHTTPClientTransport).sessionId!;
    const headers = { authorization: `Bearer ${next}`, "mcp-session-id": id, "content-type": "application/json", accept: "application/json, text/event-stream" };
    expect((await fetch(`${origin}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }) })).status).toBe(404);
    await tool(next);
    expect((await call("/api/account/tools", "DELETE", ann.cookie)).status).toBe(200);
    await expect(tool(next)).rejects.toThrow();
  });

  it("can't be carried over by another user's connection", async () => {
    const [ann, bob] = [await person("ann"), await person("bob")];
    const claude = await tool(ann.token);
    const id = (claude.transport as StreamableHTTPClientTransport).sessionId!;
    const res = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${bob.token}`, "mcp-session-id": id, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
    });
    expect(res.status).toBe(404);
  });

  it("takes turns with the user's other tools and with the site", async () => {
    const ann = await person("ann");
    const [claude, codex] = [await tool(ann.token), await tool(ann.token, "codex-mcp-client")];
    await use(claude, "start_drawing", { request: "a line" });
    expect(await use(codex, "start_drawing", { request: "a dot" })).toMatchObject({ isError: true, text: expect.stringContaining("Another tool") });
    expect(await use(codex, "draw", LINE)).toMatchObject({ isError: true });

    const viewer = await watch(ann.cookie);
    viewer.send({ type: "control", action: "stop" });
    await vi.waitFor(() => expect(viewer.heard.some((m) => m.type === "status" && m.status.state === "stopped")).toBe(true));
    expect(await use(claude, "draw", LINE)).toMatchObject({ isError: true });
    expect(await use(codex, "start_drawing", { request: "a dot" })).toMatchObject({ isError: false });
    expect(await use(claude, "draw", LINE)).toMatchObject({ isError: true, text: expect.stringContaining("another one was started") });
    expect(await use(codex, "draw", LINE)).toMatchObject({ isError: false });
  });

  it("puts the pen down when its token is taken back", async () => {
    for (const [name, end] of [
      ["ann", (p: Person) => call("/api/account/tools", "DELETE", p.cookie)],
      ["bob", (p: Person) => call("/api/account/password", "POST", p.cookie, { current: "a long password", next: "a longer password" })],
      ["cy", (p: Person) => call("/api/account/delete", "POST", p.cookie, { password: "a long password" })],
    ] as const) {
      const someone = await person(name);
      const claude = await tool(someone.token);
      const viewer = await watch(someone.cookie);
      await use(claude, "start_drawing", { request: "a line" });
      const drawing = use(claude, "draw", { tool: "ink", strokes: Array.from({ length: 16 }, () => ({ points: [[10, 10], [1000, 700], [10, 700], [1000, 10]] })) }).catch(() => undefined);
      await vi.waitFor(() => expect(viewer.heard.some((m) => m.type === "stroke_begin")).toBe(true));
      const ended = await end(someone);
      expect(ended.status, name).toBe(200);
      // the password change ends the old viewer, so look with the new sign-in
      if (name === "bob") expect(await (await watch(ended.headers.get("set-cookie")!.split(";")[0])).last("hello")).toMatchObject({ status: { state: "stopped" } });
      // the other two viewers were signed out along with the tool
      if (name === "ann") await vi.waitFor(() => expect(viewer.heard.some((m) => m.type === "stroke_cancel")).toBe(true));
      const strokes = () => viewer.heard.filter((m) => m.type === "stroke_end").length;
      const then = strokes();
      await new Promise((r) => setTimeout(r, 300));
      expect(strokes(), name).toBe(then);
      await claude.close();
      await drawing;
    }
    expect(readdirSync(join(dir, "data", "users"))).toHaveLength(2); // nothing of cy
  });

  it("needs a place again to go on with a drawing it left", async () => {
    await site.close();
    site = await startSite({ ...options, maxDrawing: 1 });
    const [ann, bob] = [await person("ann"), await person("bob")];
    const first = await tool(ann.token);
    expect(await use(first, "start_drawing", { request: "a line" })).toMatchObject({ isError: false });
    const other = await tool(bob.token);
    expect(await use(other, "start_drawing", { request: "a dot" })).toMatchObject({ isError: true, text: expect.stringContaining("in use") });
    await (first.transport as StreamableHTTPClientTransport).terminateSession();
    expect(await use(other, "start_drawing", { request: "a dot" })).toMatchObject({ isError: false });
    const back = await tool(ann.token);
    expect(await use(back, "draw", LINE)).toMatchObject({ isError: true, text: expect.stringContaining("in use") });
    await (other.transport as StreamableHTTPClientTransport).terminateSession();
    expect(await use(back, "draw", LINE)).toMatchObject({ isError: false });
  });

  it("can sign a drawing it left while the site is full, but not go on with it", async () => {
    await site.close();
    site = await startSite({ ...options, maxDrawing: 1 });
    const [ann, bob] = [await person("ann"), await person("bob")];
    const first = await tool(ann.token);
    await use(first, "start_drawing", { request: "a line" });
    await use(first, "draw", LINE);
    await (first.transport as StreamableHTTPClientTransport).terminateSession();
    expect(await use(await tool(bob.token), "start_drawing", { request: "a dot" })).toMatchObject({ isError: false });
    const back = await tool(ann.token);
    expect(await use(back, "finish", {})).toMatchObject({ isError: true }); // no title: not signed, and no place won either
    expect(await use(back, "draw", LINE)).toMatchObject({ isError: true, text: expect.stringContaining("in use") });
    expect(await use(back, "finish", { title: "A line" })).toMatchObject({ isError: false, text: expect.stringContaining("Signed") });
    expect(await use(back, "draw", LINE)).toMatchObject({ isError: true });
  });

  it("starts anew after a goodbye, but doesn't touch what was signed", async () => {
    const ann = await person("ann");
    const first = await tool(ann.token);
    await use(first, "start_drawing", { request: "a line" });
    await (first.transport as StreamableHTTPClientTransport).terminateSession();
    const second = await tool(ann.token);
    expect(await use(second, "start_drawing", { request: "a dot" })).toMatchObject({ isError: false });
    await use(second, "draw", LINE);
    for (let i = 0; i < 2; i++) await use(second, "finish", { title: "Dot" });
    await (second.transport as StreamableHTTPClientTransport).terminateSession();
    expect(await use(await tool(ann.token), "draw", LINE)).toMatchObject({ isError: true, text: expect.stringContaining("start_drawing first") });
  });

  it("goes on with its drawing over a new connection", async () => {
    const ann = await person("ann");
    const first = await tool(ann.token);
    await use(first, "start_drawing", { request: "a line" });
    await (first.transport as StreamableHTTPClientTransport).terminateSession();
    expect(await use(await tool(ann.token), "draw", LINE)).toMatchObject({ isError: false });
  });

  it("hears what the user says, without waking the site's own artist", async () => {
    const real = globalThis.fetch;
    const asked: string[] = [];
    vi.stubGlobal("fetch", (url: string | URL, init?: RequestInit) => {
      if (String(url).startsWith(origin)) return real(url, init);
      asked.push(String(url));
      return Promise.resolve(new Response('{"error":{"message":"no"}}', { status: 400 }));
    });
    try {
      const ann = await person("ann");
      await call("/api/account/keys/codex", "PUT", ann.cookie, { key: "sk-very-secret-key" });
      const viewer = await watch(ann.cookie);
      viewer.send({ type: "start", prompt: "a fox", model: "codex:gpt-5" });
      await vi.waitFor(() => expect(viewer.heard.some((m) => m.type === "status" && m.status.state === "error")).toBe(true));
      const claude = await tool(ann.token);
      await use(claude, "start_drawing", { request: "a line" });
      await use(claude, "draw", LINE);
      asked.length = 0;
      viewer.send({ type: "nudge", text: "make it longer" });
      viewer.send({ type: "control", action: "stop" });
      viewer.send({ type: "control", action: "resume" });
      await vi.waitFor(async () => expect((await use(claude, "look")).isError).toBe(false));
      viewer.send({ type: "nudge", text: "and thicker" });
      await vi.waitFor(async () => expect((await use(claude, "look")).text).toContain("and thicker"));
      await use(claude, "finish", { title: "Line" }); // the review must not go to the user's API key
      await use(claude, "finish", { title: "Line" });
      expect(asked.filter((u) => u.includes("/responses"))).toEqual([]);

      // and the site can draw again afterwards
      viewer.heard.length = 0;
      viewer.send({ type: "start", prompt: "a hen", model: "codex:gpt-5" });
      expect(await viewer.last("start_reply")).toMatchObject({ ok: true });
      expect(await viewer.last("hello")).toMatchObject({ mode: "runner" });
      expect(await use(claude, "draw", LINE)).toMatchObject({ isError: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("a user whose drawings take up all their space", () => {
  it("has the tool sign the drawing, and start no other", async () => {
    await site.close();
    site = await startSite({ ...options, maxStorageMb: 1 });
    const ann = await person("ann");
    const claude = await tool(ann.token);
    nearlyFill(options.dataDir);
    expect(await use(claude, "start_drawing", { request: "a line" })).toMatchObject({ isError: false });
    expect(await use(claude, "draw", LINE)).toMatchObject({ isError: false });
    await vi.waitFor(async () => expect(await use(claude, "draw", LINE)).toMatchObject({ isError: true, text: expect.stringContaining("call finish") }), { timeout: 5000 });
    let signed = await use(claude, "finish", { title: "A line" });
    if (!signed.text.includes("saved")) signed = await use(claude, "finish", { title: "A line" });
    expect(signed.isError).toBe(false);
    expect(await use(claude, "start_drawing", { request: "another" })).toMatchObject({ isError: true, text: expect.stringContaining("1 MB") });
  });
});

describe("calls that come in together", () => {
  it("are each held to the space that is left when their turn comes", async () => {
    await site.close();
    site = await startSite({ ...options, maxStorageMb: 1 });
    const ann = await person("ann");
    const claude = await tool(ann.token);
    nearlyFill(options.dataDir);
    await use(claude, "start_drawing", { request: "lines" });
    const all = await Promise.all(Array.from({ length: 12 }, () => use(claude, "draw", LINE)));
    expect(all[0]!.isError).toBe(false);
    expect(all.at(-1)).toMatchObject({ isError: true, text: expect.stringContaining("call finish") });
  });
});

describe("small print", () => {
  it("doesn't let a slow tool undo a stop", () => {
    const studio = new Studio({ width: 200, height: 200, paper: "#ffffff" }, "runner", { maxMarks: 10, maxTurns: 10 });
    studio.setStatus({ state: "looking" });
    studio.stop();
    studio.setStatus({ state: "thinking", turn: 3 });
    studio.pause();
    expect(studio.status).toMatchObject({ state: "stopped", turn: 3 });
    studio.resume();
    expect(studio.status.state).toBe("thinking");
  });

  it("knows the tools by name, and makes a stranger's safe to show", () => {
    expect(["claude-code", "codex-mcp-client", "antigravity-cli", "gemini-cli-mcp-client", undefined, "  My\nclient "].map(clientName)).toEqual(["Claude Code", "Codex", "Antigravity", "Gemini CLI", "MCP client", "Myclient"]);
  });

  it("lets go of a paused stroke when the easel is cleared away", async () => {
    const studio = new Studio({ width: 200, height: 200, paper: "#ffffff" }, "mcp", { maxMarks: 10, maxTurns: 10 });
    const { done } = new PenDriver(studio).stroke({ brush: "ink", color: "#000000", size: 4, opacity: 1, layer: "lines" } as never, toSamples(60_000));
    setTimeout(() => studio.pause(), 50);
    setTimeout(() => studio.letGo(), 100);
    await expect(done).rejects.toThrow();
  });

  it("finishes a long stroke at once when told to hurry", async () => {
    const studio = new Studio({ width: 200, height: 200, paper: "#ffffff" }, "mcp", { maxMarks: 10, maxTurns: 10 });
    const { done } = new PenDriver(studio).stroke({ brush: "ink", color: "#000000", size: 4, opacity: 1, layer: "lines" } as never, toSamples(60_000));
    setTimeout(() => studio.pause(), 20); // a pause doesn't keep the client waiting either
    setTimeout(() => (studio.hurry = true), 50);
    const began = performance.now();
    await done;
    expect(performance.now() - began).toBeLessThan(5000);
    studio.reset(studio.spec);
    expect(studio.hurry).toBe(false);
  });
});
