import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { isLoopback, startHub, type Hub, type HubOptions } from "../src/server/http.js";
import { Recorder } from "../src/server/recorder.js";
import { Studio } from "../src/server/studio.js";

let dir: string;
let hub: Hub;
let port: number;

/** A raw request, so malformed targets and foreign headers go out exactly as written. */
function get(path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

function socket(headers: Record<string, string> = {}): Promise<"open" | "refused"> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    ws.on("open", () => {
      ws.close();
      resolve("open");
    });
    ws.on("error", () => resolve("refused"));
  });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "easel-http-"));
  writeFileSync(join(dir, "index.html"), "<title>Easel</title>");
  const studio = new Studio({ width: 64, height: 64, paper: "#ffffff" }, "runner", { maxMarks: 10, maxTurns: 10 });
  hub = await startHub(studio, {
    host: "127.0.0.1",
    port: 4850,
    viewerDir: dir,
    recorder: new Recorder(studio, join(dir, "sessions")),
    runnerChoices: () => null,
    onClientMessage: () => undefined,
  });
  port = Number(new URL(hub.url).port);
});

afterAll(async () => {
  await hub.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("the viewer's server", () => {
  it("puts an IPv6 address in brackets", async (ctx) => {
    const studio = new Studio({ width: 64, height: 64, paper: "#ffffff" }, "runner", { maxMarks: 10, maxTurns: 10 });
    const six = await startHub(studio, { host: "::1", port: 4870, viewerDir: dir, recorder: new Recorder(studio, join(dir, "sessions")), runnerChoices: () => null, onClientMessage: () => undefined }).catch(() => null);
    if (!six) return ctx.skip(); // this computer has no IPv6
    try {
      expect(six.url).toMatch(/^http:\/\/\[::1\]:\d+$/);
      expect((await fetch(`${six.url}/`)).status).toBe(200);
    } finally {
      await six.close();
    }
  });

  it("answers malformed addresses instead of crashing", async () => {
    expect((await get("/%")).status).toBe(400);
    expect((await get("/%E0%A4%A")).status).toBe(400);
    expect((await get("//")).status).toBe(404);
    expect((await get("/api/sessions/%2e%2e/final.png")).status).toBe(404);
    expect(await get("/")).toEqual({ status: 200, body: "<title>Easel</title>" });
  });

  it("refuses requests addressed to somebody else's domain", async () => {
    expect((await get("/api/sessions", { host: `evil.example:${port}` })).status).toBe(403);
    expect((await get("/api/sessions", { host: `localhost:${port}` })).status).toBe(200);
    expect((await get("/api/sessions", { host: `192.168.1.20:${port}` })).status).toBe(200);
  });

  it("opens the socket only for its own page", async () => {
    expect(await socket()).toBe("open");
    expect(await socket({ origin: `http://127.0.0.1:${port}` })).toBe("open");
    expect(await socket({ origin: "http://evil.example" })).toBe("refused");
    expect(await socket({ origin: `http://evil.example:${port}`, host: `evil.example:${port}` })).toBe("refused");
    // a phone on the same network, with --host 0.0.0.0
    expect(await socket({ origin: `http://192.168.1.20:${port}`, host: `192.168.1.20:${port}` })).toBe("open");
  });

  it("greets a viewer at once, and sends the models again only when they changed", async () => {
    const studio = new Studio({ width: 64, height: 64, paper: "#ffffff" }, "runner", { maxMarks: 10, maxTurns: 10 });
    const names = ["first"];
    let looked: () => void = () => undefined;
    const quick = await startHub(studio, {
      host: "127.0.0.1",
      port: 4860,
      viewerDir: dir,
      recorder: new Recorder(studio, join(dir, "sessions")),
      runnerChoices: () => ({ models: names.map((id) => ({ id, label: id, provider: "ollama" as const })), providers: [], defaultModel: "first", defaultEffort: "off" }),
      refreshChoices: (heard) =>
        new Promise((resolve) => {
          looked = () => {
            heard();
            resolve();
          };
        }),
      onClientMessage: () => undefined,
    });
    const heard: { type: string; runner?: { models: { id: string }[] } }[] = [];
    const ws = new WebSocket(`${quick.url.replace("http", "ws")}/ws`);
    ws.on("message", (raw) => heard.push(JSON.parse(String(raw))));
    const until = async (n: number) => {
      for (let i = 0; heard.length < n && i < 200; i++) await new Promise((r) => setTimeout(r, 10));
    };
    try {
      await until(1); // nobody has finished looking yet
      expect(heard.map((m) => m.type)).toEqual(["hello"]);
      looked();
      await new Promise((r) => setTimeout(r, 350));
      expect(heard).toHaveLength(1); // nothing new
      names.push("second");
      looked();
      await until(2);
      expect(heard[1]).toMatchObject({ type: "choices", runner: { models: [{ id: "first" }, { id: "second" }] } });
    } finally {
      ws.close();
      await quick.close();
    }
  });
});

describe("a viewer that other computers can reach", () => {
  const studio = () => new Studio({ width: 64, height: 64, paper: "#ffffff" }, "runner", { maxMarks: 10, maxTurns: 10 });
  const open = async (over: Partial<HubOptions> = {}) => {
    const s = studio();
    const hub = await startHub(s, {
      host: "0.0.0.0", port: 4890, viewerDir: dir, recorder: new Recorder(s, join(dir, "sessions")), runnerChoices: () => null, onClientMessage: () => undefined,
      mcpHandler: async (_req, res) => void res.writeHead(418).end(), ...over,
    });
    return { hub, s, ws: `${hub.url.replace("http", "ws")}/ws` };
  };
  const connect = (url: string, headers = {}) =>
    new Promise<string>((resolve) => {
      const ws = new WebSocket(url, { headers });
      ws.on("open", () => (ws.close(), resolve("open")));
      ws.on("error", (err) => resolve(err.message));
    });

  it("asks for the key in the link", async () => {
    const { hub, s, ws } = await open();
    try {
      expect(hub.openUrl).toMatch(/\/\?key=[\w-]{32}$/);
      expect(hub.url + s.viewerUrl).not.toContain("key="); // these go to the models
      for (const path of ["/", "/index.html", "/api/sessions", "/api/canvas.png", "/?key=", "/?key=guess", "/api/sessions?key=guess"]) expect((await fetch(hub.url + path)).status, path).toBe(401);
      expect((await fetch(`${hub.url}/api/reference`, { method: "POST" })).status).toBe(401);
      expect(await connect(ws)).toContain("401");
      expect((await fetch(`${hub.url}/mcp`, { method: "POST" })).status).toBe(418); // it checks a token of its own

      const res = await fetch(hub.openUrl, { redirect: "manual" });
      expect([res.status, res.headers.get("location")]).toEqual([303, "/"]);
      const given = res.headers.get("set-cookie")!;
      expect(given).toMatch(/; HttpOnly; SameSite=Lax$/);
      expect(given).not.toContain(new URL(hub.openUrl).searchParams.get("key"));
      const cookie = `other=1; ${given.split(";")[0]}`;
      expect((await fetch(`${hub.url}/api/sessions`, { headers: { cookie } })).status).toBe(200);
      expect(await connect(ws, { cookie })).toBe("open");
      expect(await connect(ws, { cookie, origin: "https://evil.example" })).toContain("403");
    } finally {
      await hub.close();
    }
  });

  it("takes a key of the person's own", async () => {
    const { hub } = await open({ port: 4910, accessKey: "correct horse & battery" });
    try {
      expect((await fetch(hub.openUrl, { redirect: "manual" })).status).toBe(303);
      expect((await fetch(`${hub.url}/?key=correct`, { redirect: "manual" })).status).toBe(401);
    } finally {
      await hub.close();
    }
  });

  it("knows which hosts are this computer only", () => {
    for (const h of ["127.0.0.1", "127.9.9.9", "localhost", "::1"]) expect(isLoopback(h), h).toBe(true);
    for (const h of ["0.0.0.0", "::", "192.168.1.5", "127.evil.example", "my-pc", ""]) expect(isLoopback(h), h).toBe(false);
  });
});
