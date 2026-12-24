// Easel as a website: the front door, accounts and linked keys, and that no user gets at
// another's room.

import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { ServerMsg } from "../src/shared/protocol.js";
import { nearlyFill } from "./helpers/recordings.js";
import { parseCommand, UsageError } from "../src/server/options.js";
import { CodexProvider } from "../src/server/providers/codex.js";
import { ClaudeProvider } from "../src/server/providers/claude.js";
import { GeminiProvider } from "../src/server/providers/gemini.js";
import { Accounts } from "../src/server/site/accounts.js";
import { Limiter, network } from "../src/server/site/limits.js";
import { checkKey } from "../src/server/site/links.js";
import { startSite, type Site, type SiteOptions } from "../src/server/site/site.js";
import { parseSecret, Vault } from "../src/server/site/vault.js";

const secret = Buffer.alloc(32, 7);
const PASSWORD = "a long password";
const HOST = "easel.example";
const ORIGIN = `https://${HOST}`;

let dir: string;
let viewerDir: string;
let site: Site;

interface Answer {
  status: number;
  body: string;
  cookie: string | null;
  headers: Record<string, string | string[] | undefined>;
}

/** A request the way the proxy in front passes it on. */
function ask(method: string, path: string, o: { cookie?: string; body?: object; headers?: Record<string, string> } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: HOST, ...(method === "GET" ? {} : { origin: ORIGIN }), ...(o.cookie ? { cookie: o.cookie } : {}), ...o.headers };
    const req = request(site.url + path, { method, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body, cookie: res.headers["set-cookie"]?.[0].split(";")[0] ?? null, headers: res.headers }));
    });
    req.on("error", reject);
    req.end(o.body ? JSON.stringify(o.body) : undefined);
  });
}

async function signUp(email: string): Promise<string> {
  const res = await ask("POST", "/auth/signup", { body: { email, password: PASSWORD, code: "come in" } });
  expect(res.status, res.body).toBe(200);
  return res.cookie!;
}

/** A viewer's socket, with everything it hears. */
async function watch(cookie: string, origin = ORIGIN): Promise<{ ws: WebSocket; heard: ServerMsg[]; closed: Promise<void>; until: (type: ServerMsg["type"]) => Promise<ServerMsg> } | number> {
  const ws = new WebSocket(`${site.url.replace("http", "ws")}/ws`, { headers: { host: HOST, origin, cookie } });
  const heard: ServerMsg[] = [];
  ws.on("message", (raw) => heard.push(JSON.parse(String(raw))));
  const closed = new Promise<void>((r) => ws.on("close", () => r()));
  const refused = await new Promise<number | null>((resolve) => {
    ws.on("open", () => resolve(null));
    ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
    ws.on("error", () => resolve(-1));
  });
  if (refused !== null) return refused;
  const until = async (type: ServerMsg["type"]) => {
    await vi.waitFor(() => expect(heard.some((m) => m.type === type)).toBe(true), { timeout: 5000 });
    return heard.findLast((m) => m.type === type)!;
  };
  return { ws, heard, closed, until };
}

/** A model that thinks until it is stopped. */
const thinking = (_url: string, init?: RequestInit) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("stopped", "AbortError"))));

/** A user with a linked key, watching. */
async function artist(name: string) {
  const cookie = await signUp(`${name}@example.com`);
  await ask("PUT", "/api/account/keys/codex", { cookie, body: { key: "sk-very-secret-key-WXYZ" } });
  const v = await watch(cookie);
  if (typeof v === "number") throw new Error("refused");
  const send = (msg: object) => v.ws.send(JSON.stringify(msg));
  const draw = async () => {
    send({ type: "start", prompt: "a fox", model: "codex:gpt-5" });
    return v.until("start_reply");
  };
  return { ...v, cookie, send, draw };
}

async function start(over: Partial<SiteOptions> = {}): Promise<Site> {
  return startSite({
    host: "127.0.0.1", port: 0, publicUrl: new URL(ORIGIN), dataDir: join(dir, "data"), viewerDir, secret, signupCode: "come in",
    proxyHops: 0, maxDrawing: 8, maxRecordings: 200, maxStorageMb: 2048, checkKey: async (_p, key) => key, ...over,
  });
}

beforeAll(() => {
  viewerDir = mkdtempSync(join(tmpdir(), "easel-viewer-"));
  writeFileSync(join(viewerDir, "index.html"), "<title>The studio</title><script>let a = 1;</script>");
  writeFileSync(join(viewerDir, "login.html"), "<title>The door</title>");
  writeFileSync(join(viewerDir, "login.js"), "");
  writeFileSync(join(viewerDir, "app.js"), "");
});
afterAll(() => rmSync(viewerDir, { recursive: true, force: true }));

describe("the website", () => {
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "easel-site-"));
    // no test may reach a real service
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 503 }));
    site = await start();
  });
  afterEach(async () => {
    await site.close();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  it("shows strangers the door and nothing else", async () => {
    expect((await ask("GET", "/")).body).toContain("The door");
    expect((await ask("GET", "/login.js")).status).toBe(200);
    for (const path of ["/app.js", "/index.html", "/api/sessions", "/api/canvas.png", "/api/account", "/mcp", "/auth/nothing"]) expect((await ask("GET", path)).status, path).toBe(401);
    expect(await watch("")).toBe(401);
    expect(await watch("__Host-easel=made-up")).toBe(401);
  });

  it("lets people in with the invite code, and back in with their password", async () => {
    expect((await ask("POST", "/auth/signup", { body: { email: "ann@example.com", password: PASSWORD, code: "guess" } })).status).toBe(403);
    expect((await ask("POST", "/auth/signup", { body: { email: "ann@example.com", password: "short", code: "come in" } })).status).toBe(400);
    const cookie = await signUp("Ann@Example.com ");
    expect((await ask("GET", "/", { cookie })).body).toContain("The studio");
    expect((await ask("POST", "/auth/signup", { body: { email: "ann@example.com", password: PASSWORD, code: "come in" } })).body).toContain("already an account");
    expect((await ask("POST", "/auth/login", { body: { email: "ann@example.com", password: "a wrong password" } })).status).toBe(401);
    expect((await ask("POST", "/auth/login", { body: { email: "bob@example.com", password: PASSWORD } })).status).toBe(401);
    const back = await ask("POST", "/auth/login", { body: { email: "ANN@example.com", password: PASSWORD } });
    expect(back.status).toBe(200);
    expect(back.headers["set-cookie"]![0]).toMatch(/^__Host-easel=[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
  });

  it("only listens to its own pages", async () => {
    const cookie = await signUp("ann@example.com");
    const elsewhere = { origin: "https://evil.example" };
    expect((await ask("POST", "/auth/logout", { cookie, headers: elsewhere })).status).toBe(403);
    expect((await ask("PUT", "/api/account/keys/claude", { cookie, body: { key: "x" }, headers: elsewhere })).status).toBe(403);
    expect((await ask("DELETE", "/api/sessions/fox", { cookie, headers: elsewhere })).status).toBe(403);
    expect((await ask("GET", "/", { cookie, headers: { host: "evil.example" } })).status).toBe(403);
    expect(await watch(cookie, "https://evil.example")).toBe(403);
    expect((await ask("GET", "/healthz", { headers: { host: "10.0.0.8" } })).status).toBe(200);
    expect((await ask("GET", "/", { cookie })).headers["content-security-policy"]).toMatch(/script-src 'self' 'sha256-/);
  });

  it("counts guesses by the address our proxy saw, not one the visitor made up", async () => {
    await site.close();
    site = await start({ proxyHops: 1 });
    const guess = async (seen: string, i: number) =>
      (await ask("POST", "/auth/login", { body: { email: "ann@example.com", password: PASSWORD }, headers: { "x-forwarded-for": `10.9.9.${i}, ${seen}` } })).status;
    let last = 0;
    for (let i = 0; i < 11; i++) last = await guess("203.0.113.5", i);
    expect(last).toBe(429);
    expect(await guess("203.0.113.6", 0)).toBe(401);
  });

  it("stops somebody who keeps guessing", async () => {
    await signUp("ann@example.com");
    const guess = async (password: string) => (await ask("POST", "/auth/login", { body: { email: "ann@example.com", password } })).status;
    const answers: number[] = [];
    for (let i = 0; i < 11; i++) answers.push(await guess(`wrong password ${i}`));
    expect(answers[0]).toBe(401);
    expect(answers.at(-1)).toBe(429);
    expect(await guess(PASSWORD)).toBe(429); // the right one doesn't get through either, or guessing would still pay
  });

  it("keeps a linked key sealed, and shows only its end", async () => {
    const cookie = await signUp("ann@example.com");
    const key = "sk-ant-api03-very-secret-WXYZ";
    expect((await ask("PUT", "/api/account/keys/claude", { cookie, body: { key } })).status).toBe(200);
    expect((await ask("PUT", "/api/account/keys/ollama", { cookie, body: { key } })).status).toBe(404);
    const { body } = await ask("GET", "/api/account", { cookie });
    expect(body).not.toContain("secret");
    expect(JSON.parse(body)).toMatchObject({ email: "ann@example.com", services: [{ id: "claude", ending: "WXYZ" }, { id: "codex", ending: null }, { id: "gemini", ending: null }] });
    for (const f of readdirSync(join(dir, "data")).filter((f) => f.startsWith("easel.db"))) expect(readFileSync(join(dir, "data", f)).includes("very-secret"), f).toBe(false);
  });

  it("offers a user the models of the services they linked, and only their own", async () => {
    const [ann, bob] = [await signUp("ann@example.com"), await signUp("bob@example.com")];
    const [a, b] = [await watch(ann), await watch(bob)];
    if (typeof a === "number" || typeof b === "number") throw new Error("refused");
    const hint = (m: ServerMsg) => ("runner" in m && m.runner ? m.runner.providers.find((p) => p.id === "claude")?.setupHint : "?");
    const hello = await a.until("hello");
    expect(hint(hello)).toContain("#account");
    if (hello.type === "hello") expect(hello.runner.providers.map((p) => p.id)).toEqual(["claude", "codex", "gemini"]);

    await ask("PUT", "/api/account/keys/claude", { cookie: ann, body: { key: "sk-ant-api03-very-secret-WXYZ" } });
    const choices = await a.until("choices");
    expect(hint(choices)).toBeUndefined();
    expect(choices).toMatchObject({ runner: { defaultModel: "claude-opus-5-6" } });
    b.ws.send(JSON.stringify({ type: "start", prompt: "a fox", model: "claude-opus-5-6" }));
    expect(await b.until("start_reply")).toMatchObject({ ok: false, error: expect.stringContaining("no API key linked") });
    for (const v of [a, b]) v.ws.close();
  });

  it("keeps users out of each other's rooms", async () => {
    const [ann, bob] = [await signUp("ann@example.com"), await signUp("bob@example.com")];
    const [a, b] = [await watch(ann), await watch(bob)];
    if (typeof a === "number" || typeof b === "number") throw new Error("refused");
    await ask("PUT", "/api/account/keys/codex", { cookie: ann, body: { key: "sk-very-secret-key-WXYZ" } });
    a.ws.send(JSON.stringify({ type: "start", prompt: "a secret fox", model: "codex:gpt-5" }));
    expect(await a.until("start_reply")).toMatchObject({ ok: true });
    const mine = JSON.parse((await ask("GET", "/api/sessions", { cookie: ann })).body) as { id: string }[];
    expect(mine).toHaveLength(1);
    expect(JSON.parse((await ask("GET", "/api/sessions", { cookie: bob })).body)).toEqual([]);
    for (const file of ["session.json", "events.jsonl", "final.png", "timelapse.gif"]) expect((await ask("GET", `/api/sessions/${mine[0].id}/${file}`, { cookie: bob })).status, file).toBe(404);
    expect((await ask("DELETE", `/api/sessions/${mine[0].id}`, { cookie: bob })).status).toBe(404);
    expect(JSON.stringify(b.heard)).not.toContain("secret fox");
    for (const v of [a, b]) v.ws.close();
  });

  it("closes a user's viewers when they sign out", async () => {
    const cookie = await signUp("ann@example.com");
    const v = await watch(cookie);
    if (typeof v === "number") throw new Error("refused");
    expect((await ask("POST", "/auth/logout", { cookie })).status).toBe(200);
    await v.closed;
    expect((await ask("GET", "/api/account", { cookie })).status).toBe(401);
  });

  it("changes a password, signing out every other browser", async () => {
    const cookie = await signUp("ann@example.com");
    const other = (await ask("POST", "/auth/login", { body: { email: "ann@example.com", password: PASSWORD } })).cookie!;
    const change = (current: string, next: string) => ask("POST", "/api/account/password", { cookie, body: { current, next } });
    expect((await change("not my password", "a longer password")).status).toBe(403);
    expect((await change(PASSWORD, "short")).status).toBe(400);
    const done = await change(PASSWORD, "a longer password");
    expect(done.status).toBe(200);
    expect((await ask("GET", "/api/account", { cookie: other })).status).toBe(401);
    expect((await ask("GET", "/api/account", { cookie: done.cookie! })).status).toBe(200);
  });

  it("erases everything of a user who leaves", async () => {
    const [ann, bob] = [await signUp("ann@example.com"), await signUp("bob@example.com")];
    for (const cookie of [ann, bob]) await ask("GET", "/api/sessions", { cookie });
    expect(readdirSync(join(dir, "data", "users"))).toHaveLength(2);
    expect((await ask("POST", "/api/account/delete", { cookie: ann, body: { password: "not my password" } })).status).toBe(403);
    expect((await ask("POST", "/api/account/delete", { cookie: ann, body: { password: PASSWORD } })).status).toBe(200);
    expect(readdirSync(join(dir, "data", "users"))).toHaveLength(1);
    expect((await ask("GET", "/api/account", { cookie: ann })).status).toBe(401);
    expect((await ask("GET", "/api/account", { cookie: bob })).status).toBe(200);
  });

  it("remembers everybody after a restart, but not with another secret", async () => {
    const cookie = await signUp("ann@example.com");
    await ask("PUT", "/api/account/keys/claude", { cookie, body: { key: "sk-ant-api03-very-secret-WXYZ" } });
    await site.close();
    await expect(start({ secret: Buffer.alloc(32, 8) })).rejects.toThrow(/EASEL_SECRET_KEY/);
    site = await start();
    expect((await ask("GET", "/api/account", { cookie })).body).toContain("WXYZ");
  });

  it("has only so many drawings in the making at once", async () => {
    await site.close();
    site = await start({ maxDrawing: 1 });
    vi.stubGlobal("fetch", thinking);
    const [ann, bob] = [await artist("ann"), await artist("bob")];
    expect(await ann.draw()).toMatchObject({ ok: true });
    expect(await bob.draw()).toMatchObject({ ok: false, error: expect.stringContaining("in use") });

    // stopping gives the place up, and carrying on needs one again
    const states = () => ann.heard.flatMap((m) => (m.type === "status" ? [m.status.state] : []));
    ann.send({ type: "control", action: "stop" });
    await vi.waitFor(() => expect(states().at(-1)).toBe("stopped"));
    bob.heard.length = 0;
    await vi.waitFor(async () => expect(await bob.draw()).toMatchObject({ ok: true }));
    ann.send({ type: "control", action: "resume" });
    await vi.waitFor(() => expect(ann.heard.some((m) => m.type === "feed" && m.item.text.includes("in use"))).toBe(true));
    expect(states().at(-1)).toBe("stopped");
  });

  it("keeps only so much of a user's drawings", async () => {
    await site.close();
    site = await start({ maxStorageMb: 1 });
    vi.stubGlobal("fetch", thinking);
    const ann = await artist("ann");
    nearlyFill(join(dir, "data"));
    const bob = await artist("bob");
    expect(await ann.draw()).toMatchObject({ ok: true });
    const said = (who: typeof ann) => JSON.stringify(who.heard.filter((m) => m.type === "feed"));
    for (let i = 0; i < 8; i++) ann.send({ type: "nudge", text: "more red ".repeat(100) });
    await vi.waitFor(() => expect(said(ann)).toContain("Delete some under Drawings"), { timeout: 5000 });
    await vi.waitFor(() => expect(ann.heard.findLast((m) => m.type === "status")).toMatchObject({ status: { state: "stopped" } }));
    ann.heard.length = 0;
    expect(await ann.draw()).toMatchObject({ ok: false, error: expect.stringContaining("1 MB") });
    ann.send({ type: "control", action: "resume" });
    await vi.waitFor(() => expect(said(ann)).toContain("Delete some under Drawings"));
    expect(await bob.draw()).toMatchObject({ ok: true }); // it is each user's own
  });

  it("lets a user delete the drawing on the easel once it has stopped", async () => {
    vi.stubGlobal("fetch", thinking);
    const ann = await artist("ann");
    expect(await ann.draw()).toMatchObject({ ok: true });
    const list = async () => JSON.parse((await ask("GET", "/api/sessions", { cookie: ann.cookie })).body) as { id: string }[];
    const [{ id }] = await list();
    const remove = () => ask("DELETE", `/api/sessions/${id}`, { cookie: ann.cookie });
    expect(await remove()).toMatchObject({ status: 409, body: expect.stringContaining("Press Stop") });
    ann.send({ type: "control", action: "stop" });
    await vi.waitFor(() => expect(ann.heard.findLast((m) => m.type === "status")).toMatchObject({ status: { state: "stopped" } }));
    ann.heard.length = 0;
    expect((await remove()).status).toBe(200);
    expect(await list()).toEqual([]);
    expect(await ann.until("hello")).toMatchObject({ status: { state: "idle", sessionId: null }, feed: [] });
    // nobody is there any more to carry on with it
    ann.send({ type: "control", action: "resume" });
    ann.send({ type: "nudge", text: "go on" });
    await ann.until("feed");
    expect(ann.heard.filter((m) => m.type === "status")).toEqual([]);
    expect(await ann.draw()).toMatchObject({ ok: true });
    expect(await list()).toHaveLength(1);
  });

  it("doesn't mix up deleting a drawing with starting the next", async () => {
    vi.stubGlobal("fetch", thinking);
    const ann = await artist("ann");
    await ann.draw();
    const list = async () => JSON.parse((await ask("GET", "/api/sessions", { cookie: ann.cookie })).body) as { id: string }[];
    const [{ id }] = await list();
    ann.send({ type: "control", action: "stop" });
    await vi.waitFor(() => expect(ann.heard.findLast((m) => m.type === "status")).toMatchObject({ status: { state: "stopped" } }));
    ann.heard.length = 0;
    const [gone] = await Promise.all([ask("DELETE", `/api/sessions/${id}`, { cookie: ann.cookie }), ann.draw()]);
    expect([200, 409]).toContain(gone.status);
    // whichever came first, the new drawing is being made, and Stop and Resume still reach its artist
    const last = () => ann.heard.findLast((m) => m.type === "status")!;
    const current = (await list())[0]!.id;
    expect(current).not.toBe(id);
    for (const [action, state] of [["stop", "stopped"], ["resume", "thinking"]] as const) {
      ann.send({ type: "control", action });
      await vi.waitFor(() => expect(last()).toMatchObject({ status: { state, sessionId: current } }));
    }
    expect((await ask("DELETE", `/api/sessions/${current}`, { cookie: ann.cookie })).status).toBe(409);
  });

  it("lets go of a paused drawing when its user leaves, and leaves nothing behind", async () => {
    vi.stubGlobal("fetch", thinking);
    const ann = await artist("ann");
    expect(await ann.draw()).toMatchObject({ ok: true });
    ann.send({ type: "control", action: "pause" });
    await vi.waitFor(() => expect(ann.heard.some((m) => m.type === "status" && m.status.state === "paused")).toBe(true));
    const before = Date.now();
    expect((await ask("POST", "/api/account/delete", { cookie: ann.cookie, body: { password: PASSWORD } })).status).toBe(200);
    expect(Date.now() - before).toBeLessThan(2500); // it did not have to be waited out
    await ann.closed;
    await new Promise((r) => setTimeout(r, 100));
    expect(readdirSync(join(dir, "data", "users"))).toEqual([]);
  });

  it("takes only so much from one viewer", async () => {
    vi.stubGlobal("fetch", thinking);
    const ann = await artist("ann");
    await ann.draw();
    for (let i = 0; i < 40; i++) ann.send({ type: "nudge", text: `more red ${i}` });
    ann.send({ type: "speed", speed: 1e-12 });
    ann.send({ type: "speed", speed: 2 });
    await vi.waitFor(() => expect(ann.heard.some((m) => m.type === "speed")).toBe(true));
    expect(ann.heard.filter((m) => m.type === "speed")).toMatchObject([{ speed: 2 }]);
    expect(ann.heard.filter((m) => m.type === "feed" && m.item.text.includes("more red"))).toHaveLength(20);
    const more = await Promise.all(Array.from({ length: 11 }, () => watch(ann.cookie)));
    expect(more.filter((v) => v === 429).length).toBeGreaterThan(0);
    for (const v of more) if (typeof v !== "number") v.ws.close();
  });

  it("stops using a key once it is unlinked", async () => {
    const ann = await artist("ann");
    expect((await ask("DELETE", "/api/account/keys/codex", { cookie: ann.cookie })).status).toBe(200);
    expect(await ann.draw()).toMatchObject({ ok: false, error: expect.stringContaining("no API key linked") });
  });

  it("keeps what is private out of the browser's store, and the database to itself", async () => {
    const cookie = await signUp("ann@example.com");
    for (const c of [undefined, cookie]) expect((await ask("GET", "/", { cookie: c })).headers).toMatchObject({ vary: "cookie", "cache-control": "private, no-store" });
    for (const f of readdirSync(join(dir, "data")).filter((f) => f.startsWith("easel.db"))) if (process.platform !== "win32") expect(statSync(join(dir, "data", f)).mode & 0o077, f).toBe(0);
  });

  it("does not let one address lock somebody else out", async () => {
    await site.close();
    site = await start({ proxyHops: 1 });
    await signUp("ann@example.com");
    const login = async (from: string, password: string) => (await ask("POST", "/auth/login", { body: { email: "ann@example.com", password }, headers: { "x-forwarded-for": from } })).status;
    for (let i = 0; i < 110; i++) await login("2001:db8::" + (i + 1).toString(16), "a wrong password");
    expect(await login("2001:db8::ffff", PASSWORD)).toBe(429); // the same network
    expect(await login("203.0.113.6", PASSWORD)).toBe(200);
    expect((await ask("POST", "/auth/login", { body: { email: "a".repeat(5000), password: PASSWORD } })).status).toBe(400);
  });
});

describe("the vault", () => {
  const vault = new Vault(secret);
  it("opens what it sealed, for the same user and service only", () => {
    const sealed = vault.seal("sk-1", "ann:claude");
    expect(vault.open(sealed, "ann:claude")).toBe("sk-1");
    expect(vault.seal("sk-1", "ann:claude").equals(sealed)).toBe(false);
    expect(() => vault.open(sealed, "bob:claude")).toThrow();
    expect(() => new Vault(Buffer.alloc(32, 8)).open(sealed, "ann:claude")).toThrow();
    sealed[sealed.length - 1] ^= 1;
    expect(() => vault.open(sealed, "ann:claude")).toThrow();
  });
  it("takes its secret as hex or base64, and nothing shorter", () => {
    expect(parseSecret(secret.toString("hex"))).toEqual(secret);
    expect(parseSecret(` ${secret.toString("base64")}\n`)).toEqual(secret);
    for (const bad of ["", "hunter2", "ab".repeat(16)]) expect(parseSecret(bad)).toBeNull();
  });
});

describe("accounts", () => {
  it("ends a sign-in after its time", async () => {
    const accounts = new Accounts(":memory:", new Vault(secret));
    const user = await accounts.signUp("ann@example.com", PASSWORD);
    const token = accounts.openSession(user.id, 0);
    expect(accounts.whoIs(token, 29 * 86_400_000)).toEqual(user);
    expect(accounts.whoIs(token, 31 * 86_400_000)).toBeNull();
    accounts.close();
  });
  it("counts tries within a window", () => {
    const l = new Limiter(1000);
    expect([l.allow("a", 2, 0), l.allow("a", 2, 1), l.allow("a", 2, 2), l.allow("b", 2, 2), l.allow("a", 2, 1001)]).toEqual([true, true, false, true, true]);
  });
});

describe("what a visitor is counted under", () => {
  it("is the network for IPv6, and the address for IPv4", () => {
    expect(["2001:db8:0:1::5", "2001:0db8::9", "2001:db8::1:2:3:4:5", "::1", "fe80::1%eth0"].map(network)).toEqual(["2001:db8:0:1::/64", "2001:db8:0:0::/64", "2001:db8:0:1::/64", "0:0:0:0::/64", "fe80:0:0:0::/64"]);
    expect(["203.0.113.5", "::ffff:203.0.113.5", "?"].map(network)).toEqual(["203.0.113.5", "203.0.113.5", "?"]);
  });
});

describe("checking a key", () => {
  const answering = (status: number) => vi.fn(async () => new Response("", { status })) as unknown as typeof fetch;
  it("keeps a good one, trimmed", async () => {
    expect(await checkKey("claude", " sk-ant-api03-0123456789\n", answering(200))).toBe("sk-ant-api03-0123456789");
    expect(await checkKey("codex", "sk-proj-0123456789", answering(403))).toBe("sk-proj-0123456789"); // may draw, may not list
  });
  it("turns away what can't work, without asking when it can tell", async () => {
    const ask = answering(200);
    // the sign-in of a Claude plan: not ours to hold
    await expect(checkKey("claude", "sk-ant-oat01-0123456789", ask)).rejects.toThrow(/not an API key/);
    await expect(checkKey("codex", "sk-ant-api03-0123456789", ask)).rejects.toThrow(/Anthropic/);
    await expect(checkKey("gemini", "two words that are long", ask)).rejects.toThrow(/doesn't look like/);
    expect(ask).not.toHaveBeenCalled();
    await expect(checkKey("claude", "sk-ant-api03-0123456789", answering(401))).rejects.toThrow(/did not accept/);
    await expect(checkKey("gemini", "AIza0123456789abcdef", answering(400))).rejects.toThrow(/did not accept/);
    await expect(checkKey("codex", "sk-proj-0123456789", answering(500))).rejects.toThrow(/could not check/);
    await expect(checkKey("codex", "sk-proj-0123456789", answering(429))).rejects.toThrow(/could not check/);
  });
});

describe("providers with a user's key", () => {
  const req = { system: "", messages: [{ role: "user" as const, content: "hi" }], signal: new AbortController().signal };
  const on = { thinking() {}, text() {}, blockStart() {}, blockDone() {}, inputSnapshot() {}, note() {} };
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("never fall back on the server's own", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "servers");
    vi.stubEnv("OPENAI_API_KEY", "servers");
    vi.stubEnv("GEMINI_API_KEY", "servers");
    const called = vi.fn();
    vi.stubGlobal("fetch", called);
    const none = { key: () => null, hint: "link one", missing: "no key" };
    for (const [p, model] of [[new ClaudeProvider(none), "claude-opus-5-6"], [new CodexProvider(none), "codex:gpt-5"], [new GeminiProvider(none), "gemini:gemini-2.5-pro"]] as const) {
      expect(p.info().setupHint).toBe("link one");
      const s = p.open(model, "high");
      await expect(s.turn(req, on), model).rejects.toThrow("no key");
    }
    expect(called).not.toHaveBeenCalled();
  });

  it("send it to the service itself, in a header, and don't repeat what a refusal says", async () => {
    for (const name of ["ANTHROPIC_BASE_URL", "OPENAI_BASE_URL"]) vi.stubEnv(name, "https://elsewhere.example");
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      asked.push(String(url instanceof Request ? url.url : url));
      return new Response(JSON.stringify({ error: { message: "bad key sk-the-key", details: [{ reason: "API_KEY_INVALID" }] } }), { status: asked.at(-1)!.includes("google") ? 400 : 401 });
    });
    const mine = { key: () => "sk-the-key", hint: "", missing: "link another key" };
    for (const [p, model] of [[new ClaudeProvider(mine), "claude-opus-5-6"], [new CodexProvider(mine), "codex:gpt-5"], [new GeminiProvider(mine), "gemini:gemini-2.5-pro"]] as const) {
      const s = p.open(model, "high");
      await expect(s.turn(req, on), model).rejects.toThrow(/^link another key$/);
    }
    expect(new Set(asked.map((url) => new URL(url).host))).toEqual(new Set(["api.anthropic.com", "api.openai.com", "generativelanguage.googleapis.com"]));
    expect(asked.join()).not.toContain("sk-the-key");
  });

  it("look again when the key changes during a look", async () => {
    const keys: string[] = [];
    let answer = () => {};
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      keys.push(new Headers(init.headers).get("authorization") ?? "");
      return new Promise((resolve) => (answer = () => resolve(new Response("{}", { status: 401 }))));
    });
    let key = "one";
    const p = new CodexProvider({ key: () => key, hint: "", missing: "" });
    const first = p.refresh();
    key = "two";
    const second = p.refresh();
    answer();
    await vi.waitFor(() => expect(keys).toEqual(["Bearer one", "Bearer two"]));
    answer();
    await Promise.all([first, second]);
  });

  it("use a key that was linked during the drawing, and look at its models again", async () => {
    const keys: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      keys.push(new Headers(init.headers).get("authorization") ?? "");
      return new Response("{}", { status: 401 });
    });
    let key = "one";
    const p = new CodexProvider({ key: () => key, hint: "", missing: "" });
    const s = p.open("codex:gpt-5", "high");
    await p.refresh();
    await p.refresh(); // just looked
    key = "two";
    await p.refresh();
    await s.turn(req, on).catch(() => undefined);
    expect(keys).toEqual(["Bearer one", "Bearer two", "Bearer two"]);
  });
});

describe("the site command", () => {
  it("wants an address that is safe to send passwords to", () => {
    expect(parseCommand(["site", "--public-url", "https://easel.example.com"])).toMatchObject({ command: "site", openSignup: false, publicUrl: new URL("https://easel.example.com") });
    expect(parseCommand(["site", "--port", "5000", "--public-url", "http://localhost:5000"])).toMatchObject({ port: 5000 });
    expect(parseCommand(["site", "--max-storage", "500"])).toMatchObject({ maxStorageMb: 500 });
    expect(() => parseCommand(["site", "--max-storage", "0"])).toThrow(/max-storage/);
    for (const bad of ["http://easel.example.com", "easel.example.com", "https://example.com/easel"]) expect(() => parseCommand(["site", "--public-url", bad]), bad).toThrow(/public-url/);
  });

  it.each([
    [["paint"], /there is no "paint" command/],
    [["serve"], /there is no "serve" command; use site or reset-password/],
    [["site", "--nope"], /unknown option '--nope'/],
    [["site", "--port"], /'--port <value>' argument missing/],
    [["site", "--port", "70000"], /--port 70000 is out of range; use 1 to 65,535/],
    [["site", "--port", "-1"], /--port needs a value; if it starts with a dash, write --port=<value>/],
    [["site", "--max-drawing", "many"], /--max-drawing "many" is not a number/],
    [["site", "--max-drawing", "1.5"], /--max-drawing 1.5 is not a whole number/],
    [["reset-password"], /takes one email address/],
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

  it("says in one line what keeps it from starting", async () => {
    const own = mkdtempSync(join(tmpdir(), "easel-start-"));
    const start = (args: string[], env: Record<string, string> = {}) =>
      new Promise<{ code: number | null; err: string }>((done) => {
        const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("EASEL_") && k !== "PORT"));
        const child = spawn(process.execPath, ["--no-warnings", "--import", "tsx", "src/server/index.ts", ...args], { env: { ...clean, ...env }, stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        child.stderr.on("data", (d) => (err += d));
        child.on("close", (code) => done({ code, err }));
      });
    const ready = { EASEL_SECRET_KEY: secret.toString("hex"), EASEL_SIGNUP_CODE: "come in" };
    const at = ["--data-dir", join(own, "data")];
    const all = await Promise.all([
      start(["site", ...at]),
      start(["site", ...at], { EASEL_SIGNUP_CODE: "come in" }),
      start(["site", "--host", "192.0.2.1", ...at], ready),
      start(["reset-password", "ann@example.com", "--data-dir", join(own, "nothing")], ready),
    ]).finally(() => rmSync(own, { recursive: true, force: true }));
    for (const { code, err } of all) {
      expect(err.split("\n").filter((l) => l && !l.startsWith("[easel] ")), err).toEqual([expect.stringMatching(/^easel: \S/)]);
      expect(code).toBe(2);
    }
    expect(all.map(({ err }) => /EASEL_SIGNUP_CODE|EASEL_SECRET_KEY|EADDRNOTAVAIL|no accounts/.exec(err)?.[0])).toEqual(["EASEL_SIGNUP_CODE", "EASEL_SECRET_KEY", "EADDRNOTAVAIL", "no accounts"]);
  });
});
