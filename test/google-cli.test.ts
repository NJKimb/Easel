import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ANTIGRAVITY_MODELS,
  antigravityName,
  geminiCliName,
  isAntigravityModel,
  isGeminiCliModel,
  isGoogleCliModel,
  parseAgyModels,
  parseCliStreamLine,
  runGoogleCli,
  writeAntigravityWorkspace,
  writeGeminiCliWorkspace,
} from "../src/server/providers/google-cli-api.js";
import { toolSpecs } from "../src/server/providers/common.js";
import { createHttpMcpHandler } from "../src/server/mcp.js";
import { PenDriver } from "../src/server/pen.js";
import { Studio } from "../src/server/studio.js";
import { runTool, type ToolEnv } from "../src/server/tools.js";

function parseSseOrJson(body: string, contentType: string | null): unknown {
  if (contentType?.includes("text/event-stream")) {
    const dataLines = body
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .filter(Boolean);
    return JSON.parse(dataLines[dataLines.length - 1]!);
  }
  return JSON.parse(body);
}

describe("google-cli helpers", () => {
  const temps: string[] = [];
  afterEach(() => {
    while (temps.length) {
      rmSync(temps.pop()!, { recursive: true, force: true });
    }
  });

  it("identifies antigravity and gemini-cli model prefixes", () => {
    expect(isAntigravityModel("antigravity:gemini-4-neon")).toBe(true);
    expect(antigravityName("antigravity:gemini-4-neon")).toBe("gemini-4-neon");
    expect(isGeminiCliModel("gemini-cli:auto")).toBe(true);
    expect(geminiCliName("gemini-cli:auto")).toBe("auto");
    expect(isGoogleCliModel("antigravity:auto")).toBe(true);
    expect(isGoogleCliModel("gemini-cli:gemini-2.5-pro")).toBe(true);
    expect(isGoogleCliModel("gemini:gemini-4-hydrogen")).toBe(false);
    expect(isGoogleCliModel("claude-opus-5-5")).toBe(false);
  });

  it("parses agy models output and falls back when empty", () => {
    const parsed = parseAgyModels(`
Available models:
  gemini-4-neon       Gemini Neon
  gemini-4-hydrogen   Gemini Hydrogen
  gemini-4-neon       duplicate
  claude-sonnet-5-5   Claude Sonnet 5.5
`);
    expect(parsed).toEqual(["auto", "gemini-4-neon", "gemini-4-hydrogen", "claude-sonnet-5-5"]);
    expect(parseAgyModels("Error: Please sign in")).toEqual(ANTIGRAVITY_MODELS);
  });

  it("parses stream-json events from Antigravity CLI and Gemini CLI", () => {
    expect(parseCliStreamLine('{"type":"init","session_id":"sess-1","model":"auto"}')).toEqual({
      sessionId: "sess-1",
    });
    expect(parseCliStreamLine('{"type":"init","conversation_id":"conv-2"}')).toEqual({
      sessionId: "conv-2",
    });
    expect(parseCliStreamLine('{"type":"thinking","delta":"Planning stroke"}')).toEqual({
      thinking: "Planning stroke",
    });
    expect(parseCliStreamLine('{"type":"message","role":"assistant","content":"Drawing the sky"}')).toEqual({
      text: "Drawing the sky",
    });
    expect(
      parseCliStreamLine(
        '{"type":"assistant","message":{"content":[{"type":"thinking","text":"Look first"},{"type":"text","text":"Checking"}]}}',
      ),
    ).toEqual({
      thinking: "Look first",
      text: "Checking",
    });
    expect(parseCliStreamLine('{"type":"tool_use","tool_name":"draw","parameters":{}}')).toEqual({
      toolUse: "draw",
    });
    expect(parseCliStreamLine('{"type":"error","message":"boom"}')).toEqual({
      error: "boom",
    });
    expect(
      parseCliStreamLine('{"type":"result","stats":{"input_tokens":100,"output_tokens":40,"cached_tokens":10}}'),
    ).toEqual({
      usage: { input: 90, output: 40, cacheRead: 10 }, // Google counts cached tokens as input too
    });
    expect(
      parseCliStreamLine('{"event":"result","result":{"usage":{"prompt_tokens":150,"completion_tokens":45}}}'),
    ).toEqual({
      usage: { input: 150, output: 45, cacheRead: 0 },
    });
    expect(parseCliStreamLine('{"event":"thinking","text":"Considering lighting"}')).toEqual({
      thinking: "Considering lighting",
    });
    expect(parseCliStreamLine('{"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}')).toEqual({
      text: "hi",
    });
    expect(parseCliStreamLine("not json")).toBeNull();
  });

  it("writes isolated workspace MCP configs with bearer auth headers", () => {
    const agyDir = mkdtempSync(join(tmpdir(), "easel-test-agy-"));
    const gemDir = mkdtempSync(join(tmpdir(), "easel-test-gem-"));
    temps.push(agyDir, gemDir);

    writeAntigravityWorkspace(agyDir, { mcpUrl: "http://127.0.0.1:4777/mcp", mcpToken: "tok-agy", rules: "Use easel only." });
    expect(existsSync(join(agyDir, ".agents", "plugins", "easel", "plugin.json"))).toBe(true);
    const agyCfg = JSON.parse(readFileSync(join(agyDir, ".agents", "plugins", "easel", "mcp_config.json"), "utf8"));
    expect(agyCfg.mcpServers.easel).toEqual({
      url: "http://127.0.0.1:4777/mcp",
      headers: { Authorization: "Bearer tok-agy" },
    });
    expect(readFileSync(join(agyDir, ".agents", "plugins", "easel", "rules", "AGENTS.md"), "utf8")).toBe("Use easel only.");
    // agy's model would look this up in a file, which it isn't allowed to read
    const guide = readFileSync(join(agyDir, ".agents", "plugins", "easel", "rules", "tools.md"), "utf8");
    for (const { name, description } of toolSpecs()) expect(guide).toContain(`## ${name}\n\n${description}`);
    expect(guide).toContain('"strokes"');
    expect(Buffer.byteLength(guide)).toBeLessThan(24_000); // agy cuts off longer ones

    writeGeminiCliWorkspace(gemDir, { mcpUrl: "http://127.0.0.1:4777/mcp", mcpToken: "tok-gem" });
    const gemCfg = JSON.parse(readFileSync(join(gemDir, ".gemini", "settings.json"), "utf8"));
    expect(gemCfg.mcpServers.easel).toEqual({
      httpUrl: "http://127.0.0.1:4777/mcp",
      headers: { Authorization: "Bearer tok-gem" },
      trust: true,
    });
    expect(gemCfg.tools.exclude).toContain("run_shell_command");
    expect(gemCfg.tools.exclude).toContain("write_file");
  });
});

describe("what a Google CLI may do", () => {
  it("has agy draw and nothing else, without skipping permissions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easel-test-agy-"));
    writeFileSync(join(dir, "stub.mjs"), `import { writeFileSync } from "node:fs"; writeFileSync("seen.json", JSON.stringify({ argv: process.argv.slice(2), env: process.env }));`);
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-not-for-google");
    vi.stubEnv("GEMINI_API_KEY", "for-google");
    const nothing = () => undefined;
    try {
      await runGoogleCli({
        kind: "antigravity", dir, model: "auto", effort: "high", prompt: "draw", systemRules: "Draw.", mcpUrl: "http://127.0.0.1:1/mcp", mcpToken: "t",
        signal: new AbortController().signal, command: { command: process.execPath, args: [join(dir, "stub.mjs")] },
        onSessionId: nothing, onThinking: nothing, onText: nothing, onToolUse: nothing, onError: nothing, onUsage: nothing,
      });
    } finally {
      vi.unstubAllEnvs();
    }
    const seen = readFileSync(join(dir, "seen.json"), "utf8");
    rmSync(dir, { recursive: true, force: true });
    const { argv, env } = JSON.parse(seen) as { argv: string[]; env: Record<string, string> };
    expect(argv.join(" ")).not.toMatch(/dangerously|skip-permissions/);
    const { permissions } = JSON.parse(argv[argv.indexOf("--settings") + 1]);
    expect(permissions.allow).toEqual(["mcp(easel_easel/*)"]);
    expect(permissions.deny).toEqual(expect.arrayContaining(["command(*)", "read_file(*)", "write_file(*)"]));
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBe("for-google");
    expect(env.PATH ?? env.Path).toBeTruthy();
  });
});

describe("Streamable HTTP MCP endpoint", () => {
  let server: Server | null = null;
  let mcpClose: (() => Promise<void>) | null = null;

  afterEach(async () => {
    await mcpClose?.();
    mcpClose = null;
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it("enforces bearer auth, initializes a session, lists tools, and runs sample_color and draw", async () => {
    const studio = new Studio({ width: 300, height: 200, paper: "#fbf8f1" }, "runner", { maxMarks: 50, maxTurns: 10 });
    studio.setSpeed(0);
    const pen = new PenDriver(studio);
    const env: ToolEnv = { studio, pen, mode: "runner", imageFormat: "png", glimpses: false };
    const handler = createHttpMcpHandler(studio, env, "0.1.0");
    mcpClose = () => handler.close();

    server = createServer((req, res) => {
      void handler.handle(req, res);
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;

    // Missing auth -> 401
    const unauth = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(unauth.status).toBe(401);

    // Wrong auth -> 401
    const wrongAuth = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer wrong-token",
      },
      body: "{}",
    });
    expect(wrongAuth.status).toBe(401);

    const authHeaders = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${handler.token()}`,
    };

    // Initialize MCP session
    const initRes = await fetch(url, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();
    const initJson = parseSseOrJson(await initRes.text(), initRes.headers.get("content-type")) as {
      result: { serverInfo: { name: string } };
    };
    expect(initJson.result.serverInfo.name).toBe("easel");

    const sessionHeaders = { ...authHeaders, "mcp-session-id": sessionId! };

    // List tools
    const listRes = await fetch(url, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listJson = parseSseOrJson(await listRes.text(), listRes.headers.get("content-type")) as {
      result: { tools: { name: string }[] };
    };
    const toolNames = listJson.result.tools.map((t) => t.name);
    expect(toolNames).toContain("draw");
    expect(toolNames).toContain("sample_color");

    // Call sample_color
    const sampleRes = await fetch(url, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "sample_color", arguments: { x: 10, y: 10 } },
      }),
    });
    expect(sampleRes.status).toBe(200);
    const sampleJson = parseSseOrJson(await sampleRes.text(), sampleRes.headers.get("content-type")) as {
      result: { content: { type: string; text?: string }[] };
    };
    expect(sampleJson.result.content.map((c) => c.text ?? "").join("\n")).toContain("#fbf8f1");

    // Call draw
    const drawRes = await fetch(url, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "draw",
          arguments: {
            tool: "ink",
            color: "#d23a2f",
            size: 6,
            strokes: [{ points: [[20, 100], [200, 100]] }],
          },
        },
      }),
    });
    expect(drawRes.status).toBe(200);
    const drawJson = parseSseOrJson(await drawRes.text(), drawRes.headers.get("content-type")) as {
      result: { content: { type: string; text?: string }[]; isError?: boolean };
    };
    expect(drawJson.result.isError).toBeFalsy();
    expect(studio.marks).toHaveLength(1);
    expect(studio.sampleColor(110, 100)).toMatch(/^#d[0-9a-f]{5}$/);

    // the next drawing: this token was only good for the last one, on an open connection or a new one
    studio.reset({ width: 300, height: 200, paper: "#fbf8f1" });
    const post = (headers: Record<string, string>, method: string, params: object) =>
      fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 5, method, params }) });
    const hello = { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } };
    const drawCall = { name: "draw", arguments: { tool: "ink", strokes: [{ points: [[20, 100], [200, 100]] }] } };
    const again = await post(authHeaders, "initialize", hello);
    for (const id of [sessionId!, again.headers.get("mcp-session-id")!]) {
      const late = await post({ ...authHeaders, "mcp-session-id": id }, "tools/call", drawCall);
      expect(await late.text()).toContain("This drawing is over");
    }
    expect(studio.marks).toHaveLength(0);
    const fresh = await post({ ...authHeaders, authorization: `Bearer ${handler.token()}` }, "initialize", hello);
    expect(fresh.status).toBe(200);
    // and nobody can make a token for another sheet out of theirs
    expect((await post({ ...authHeaders, authorization: `Bearer ${handler.token().replace(/^\d+/, "99")}` }, "initialize", hello)).status).toBe(401);
  });

  it("keeps runner status in thinking after look/draw and restores it across pause/resume", async () => {
    const studio = new Studio({ width: 300, height: 200, paper: "#fbf8f1" }, "runner", { maxMarks: 50, maxTurns: 10 });
    studio.setSpeed(0);
    const pen = new PenDriver(studio);
    const env: ToolEnv = { studio, pen, mode: "runner", imageFormat: "png", glimpses: false };

    await runTool("look", {}, env);
    expect(studio.status.state).toBe("thinking");

    await runTool("draw", { tool: "ink", strokes: [{ points: [[20, 40], [100, 40]] }] }, env);
    expect(studio.status.state).toBe("thinking");

    studio.pause();
    expect(studio.status.state).toBe("paused");
    studio.resume();
    expect(studio.status.state).toBe("thinking");
  });
});
