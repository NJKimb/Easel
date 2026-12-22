// The MCP server as a client such as Claude Code runs it: a process of its own, over stdio.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SessionMeta } from "../src/shared/protocol.js";
import { TOOLS } from "../src/server/tools.js";

const IDLE_MS = 1500;

describe("easel mcp", () => {
  const dir = mkdtempSync(join(tmpdir(), "easel-mcp-"));
  const client = new Client({ name: "test", version: "1" });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args });
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    return (res.content as { type: string; text?: string }[]).map((c) => c.text ?? `[${c.type}]`).join("\n");
  };
  const recordings = () =>
    readdirSync(dir)
      .sort()
      .map((id) => {
        const lines = readFileSync(join(dir, id, "events.jsonl"), "utf8").trim().split("\n");
        return { meta: JSON.parse(readFileSync(join(dir, id, "session.json"), "utf8")) as SessionMeta, events: lines.map((l) => JSON.parse(l) as { t: number; type: string }) };
      });

  const strokes = (events: { type: string }[]) => events.filter((e) => e.type === "stroke_end").length;

  beforeAll(async () => {
    const args = ["--import", "tsx", "src/server/index.ts", "mcp", "--port", "4990", "--speed", "0", "--no-critique", "--sessions-dir", dir];
    await client.connect(new StdioClientTransport({ command: process.execPath, args, stderr: "ignore" }));
  });
  afterAll(async () => {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("offers every tool, and records nothing until one is used", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(TOOLS.map((t) => t.name).sort());
    await new Promise((r) => setTimeout(r, IDLE_MS)); // the client sits idle, as it does for hours in real life
    expect(readdirSync(dir)).toEqual([]);
  });

  it("starts the recording's clock at the first call, not when the client launched", async () => {
    await call("draw", { tool: "ink", strokes: [{ points: [[100, 100], [300, 200]] }] });
    const [{ events, meta }] = recordings();
    expect(events[0].t).toBeLessThan(IDLE_MS / 2);
    expect(meta.mode).toBe("mcp");
    expect(strokes(events)).toBe(1);
  });

  it("signs a piece, and turns to a fresh sheet for the next one", async () => {
    await call("finish", { title: "One line" });
    expect(await call("draw", { tool: "pencil", strokes: [{ points: [[50, 50]] }] })).toMatch(/fresh sheet/);
    const [first, second] = recordings();
    expect(first.meta).toMatchObject({ title: "One line", marks: 1 });
    expect(second.meta.title).toBeNull();
    expect(strokes(second.events)).toBe(1);
  });
});
