// MCP mode: the same tools over stdio (for Claude Code, Antigravity, Gemini CLI, etc.)
// or over local Streamable HTTP (for built-in Google AI Pro CLI runners in `easel serve`).
// In stdio mode, stdout belongs to the protocol, so everything else goes to stderr.

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { artistBriefing, CRITIC_BRIEFING, critiqueRequest } from "./prompts.js";
import type { Studio } from "./studio.js";
import { runTool, TOOLS, type ToolEnv, type ToolResult } from "./tools.js";

/** Tools that put something on the paper. After `finish`, using one turns to a fresh sheet. */
const MARKING = new Set(["draw", "fill", "undo", "clear_layer", "set_paper"]);

export interface McpHooks {
  beforeCall?: (tool: string) => string | null;
  onFinish?: (finished: { title: string; statement: string | null }) => void;
}

export function createEaselMcpServer(studio: Studio, env: ToolEnv, hooks: McpHooks, version: string, enableSamplingCritic = true): McpServer {
  const server = new McpServer({ name: "easel", version }, { instructions: artistBriefing(studio.width, studio.height, "mcp") });

  if (enableSamplingCritic) {
    // the review before signing: ask the client's own model, if the client allows sampling;
    // otherwise the finish tool asks the artist to review the piece itself
    env.critic = async (req) => {
      if (!server.server.getClientCapabilities()?.sampling) return null;
      const res = await server.server.createMessage(
        {
          systemPrompt: CRITIC_BRIEFING,
          maxTokens: 2000,
          messages: [
            { role: "user", content: { type: "image", data: req.image.data, mimeType: req.image.mediaType } },
            { role: "user", content: { type: "text", text: critiqueRequest({ title: req.title, statement: req.statement, width: studio.width, height: studio.height }) } },
          ],
        },
        { timeout: 180_000 },
      );
      const parts = (Array.isArray(res.content) ? res.content : [res.content]) as { type: string; text?: string }[];
      return parts.flatMap((p) => (p.type === "text" && p.text ? [p.text] : [])).join("\n").trim() || null;
    };
  }

  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      { title: tool.title, description: tool.description, inputSchema: tool.schema.shape },
      async (args: unknown) => {
        const note = hooks.beforeCall?.(tool.name) ?? null;
        const r = await runTool(tool.name, args, env);
        if (r.finished) hooks.onFinish?.(r.finished);
        return toMcp(note ? { ...r, content: [{ type: "text", text: note }, ...r.content] } : r);
      },
    );
  }

  return server;
}

export async function startMcp(
  studio: Studio,
  env: ToolEnv,
  hooks: { beforeCall: (tool: string) => string | null },
  version: string,
): Promise<void> {
  const server = createEaselMcpServer(studio, env, hooks, version, true);
  await server.connect(new StdioServerTransport());
}

export interface HttpMcpHandler {
  token: string;
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  close(): Promise<void>;
}

/**
 * Local-only Streamable HTTP MCP endpoint for driving Easel from an authenticated local
 * CLI (such as Google Antigravity CLI or Gemini CLI on a Google AI Pro plan).
 * Protected by a per-process random bearer token.
 */
export function createHttpMcpHandler(studio: Studio, env: ToolEnv, version: string, hooks: McpHooks = {}): HttpMcpHandler {
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  const sessions = new Map<string, { server: McpServer; transport: StreamableHTTPServerTransport }>();

  const authorized = (req: IncomingMessage): boolean => {
    const auth = req.headers.authorization;
    if (typeof auth !== "string") return false;
    const given = Buffer.from(auth);
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!authorized(req)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }

    const rawId = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(rawId) ? rawId[0] : rawId;

    if (sessionId) {
      const entry = sessions.get(sessionId);
      if (!entry) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unknown mcp session" }));
        return;
      }
      await entry.transport.handleRequest(req, res);
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "missing mcp-session-id" }));
      return;
    }

    const server = createEaselMcpServer(studio, env, hooks, version, false);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => {
        sessions.set(sid, { server, transport });
      },
      onsessionclosed: (sid) => {
        sessions.delete(sid);
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    await server.connect(transport);
    await transport.handleRequest(req, res);
  };

  const close = async (): Promise<void> => {
    const all = [...sessions.values()];
    sessions.clear();
    await Promise.allSettled(all.map(({ transport, server }) => transport.close().finally(() => server.close())));
  };

  return { token, handle, close };
}

export function isMarkingTool(name: string): boolean {
  return MARKING.has(name);
}

function toMcp(r: ToolResult) {
  return {
    content: r.content.map((c) =>
      c.type === "text" ? { type: "text" as const, text: c.text } : { type: "image" as const, data: c.data, mimeType: c.mediaType },
    ),
    isError: r.isError ?? false,
  };
}
