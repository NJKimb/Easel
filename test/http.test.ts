import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { Recorder } from "../src/server/recorder.js";
import { Studio } from "../src/server/studio.js";
import { serveDesk } from "./helpers/desk.js";

let dir: string;
const newStudio = () => new Studio({ width: 64, height: 64, paper: "#ffffff" }, "runner", { maxMarks: 10, maxTurns: 10 });

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "easel-http-"));
  writeFileSync(join(dir, "index.html"), "<title>Easel</title>");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("the viewer's server", () => {
  it("answers malformed addresses instead of crashing", async () => {
    const studio = newStudio();
    const desk = await serveDesk(studio, { viewerDir: dir, recorder: new Recorder(studio, join(dir, "sessions")) });
    /** A raw request, so malformed targets go out exactly as written. */
    const get = (path: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port: desk.port, path }, (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        });
        req.on("error", reject);
        req.end();
      });
    try {
      expect((await get("/%")).status).toBe(400);
      expect((await get("/%E0%A4%A")).status).toBe(400);
      expect((await get("//")).status).toBe(404);
      expect((await get("/api/sessions/%2e%2e/final.png")).status).toBe(404);
      expect(await get("/")).toEqual({ status: 200, body: "<title>Easel</title>" });
    } finally {
      await desk.close();
    }
  });

  it("greets a viewer at once, and sends the models again only when they changed", async () => {
    const studio = newStudio();
    const names = ["first"];
    let looked: () => void = () => undefined;
    const desk = await serveDesk(studio, {
      viewerDir: dir,
      recorder: new Recorder(studio, join(dir, "sessions")),
      runnerChoices: () => ({ models: names.map((id) => ({ id, label: id, provider: "codex" as const })), providers: [], defaultModel: "first", defaultEffort: "high" }),
      refreshChoices: (heard) =>
        new Promise((resolve) => {
          looked = () => {
            heard();
            resolve();
          };
        }),
    });
    const heard: { type: string; runner?: { models: { id: string }[] } }[] = [];
    const ws = new WebSocket(`${desk.url.replace("http", "ws")}/ws`);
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
      await desk.close();
    }
  });
});
