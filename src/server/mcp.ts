// The tools over MCP, two ways:
//   - stdio, in `easel mcp`, for Claude Code, Antigravity, Gemini CLI, Claude Desktop or
//     any MCP client. stdout belongs to the protocol, so everything else goes to stderr.
//   - local Streamable HTTP at /mcp, in `easel serve`, for the agent backends the runner
//     starts (the Google AI Pro CLIs). It only answers requests with its bearer token.
//
// In stdio mode there is no "start": a session begins with the client's first tool call,
// and once a piece is finished, the next tool that marks the paper starts a fresh sheet.

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CanvasSpec } from "../shared/types.js";
import { artistBriefing, CRITIC_BRIEFING, critiqueRequest } from "./prompts.js";
import { Recorder } from "./recorder.js";
import type { Studio } from "./studio.js";
import { runTool, TOOL_BY_NAME, TOOLS, type ToolEnv, type ToolResult } from "./tools.js";

const CLIENT_NAME = "MCP client";

export interface McpHooks {
  /** before every tool call; may return a note to put in front of the result */
  beforeCall?: (tool: string) => string | null;
  /** why this connection may no longer draw (its drawing has been replaced), if so */
  refuse?: () => string | null;
  /** the artist signed the piece */
  onFinish?: (finished: { title: string; statement: string | null }) => void;
}

/**
 * An MCP server offering Easel's tools. With `samplingCritic`, the review before signing
 * asks the client's own model (if the client allows sampling); otherwise env.critic is
 * left as it is.
 */
export function createEaselMcpServer(studio: Studio, env: ToolEnv, hooks: McpHooks, version: string, samplingCritic = true): McpServer {
  const server = new McpServer({ name: "easel", version }, { instructions: artistBriefing(studio.width, studio.height, "mcp") });

  if (samplingCritic) {
    // without sampling, the finish tool asks the artist to review the piece itself
    env.critic = async (req) => {
      if (!server.server.getClientCapabilities()?.sampling) return null;
      const messages: { role: "user"; content: { type: "image"; data: string; mimeType: string } | { type: "text"; text: string } }[] = [];
      if (req.reference) {
        messages.push({ role: "user", content: { type: "image", data: req.reference.data, mimeType: req.reference.mediaType } });
      }
      messages.push({ role: "user", content: { type: "image", data: req.image.data, mimeType: req.image.mediaType } });
      messages.push({
        role: "user",
        content: {
          type: "text",
          text: critiqueRequest({
            title: req.title,
            statement: req.statement,
            width: studio.width,
            height: studio.height,
            hasReference: Boolean(req.reference),
          }),
        },
      });
      const res = await server.server.createMessage(
        {
          systemPrompt: CRITIC_BRIEFING,
          maxTokens: 2000,
          messages,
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
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.schema.shape,
        annotations: { readOnlyHint: !tool.marking, destructiveHint: false, openWorldHint: false },
      },
      async (args: unknown) => {
        const refused = hooks.refuse?.();
        if (refused) return toMcp({ content: [{ type: "text", text: refused }], isError: true });
        const note = hooks.beforeCall?.(tool.name) ?? null;
        const r = await runTool(tool.name, args, env);
        if (r.finished) hooks.onFinish?.(r.finished);
        return toMcp(note ? { ...r, content: [{ type: "text", text: note }, ...r.content] } : r);
      },
    );
  }
  return server;
}

// ------------------------------------------------------------------- stdio (easel mcp)

export interface McpOptions {
  version: string;
  recorder: Recorder;
  /** the sheet each new session starts on */
  sheet: CanvasSpec;
  viewerUrl: string;
  /** opens the viewer; called on the first tool call, not when the client launches */
  openViewer?: () => void;
}

export async function startMcp(studio: Studio, env: ToolEnv, opts: McpOptions): Promise<void> {
  studio.setStatus({ model: CLIENT_NAME, maxTurns: 0 });
  const server = createEaselMcpServer(studio, env, { beforeCall: sessionKeeper(studio, opts) }, opts.version);
  await server.connect(new StdioServerTransport());
}

/**
 * Before every tool call: start recording on the first one, and turn to a fresh sheet when
 * a finished piece is drawn on again. Returns a note for the artist, if there is one.
 */
function sessionKeeper(studio: Studio, opts: McpOptions): (tool: string) => string | null {
  const { recorder } = opts;
  let firstCall = true;
  const begin = (fresh: boolean) => {
    const id = Recorder.newId("mcp");
    if (fresh) {
      recorder.end();
      studio.reset(opts.sheet, id);
      studio.setStatus({ model: CLIENT_NAME, maxTurns: 0 });
    } else {
      studio.setStatus({ sessionId: id });
    }
    recorder.begin({ id, mode: studio.mode, prompt: null, model: CLIENT_NAME, effort: null, canvas: studio.spec });
  };

  return (tool) => {
    const notes: string[] = [];
    if (firstCall) {
      firstCall = false;
      opts.openViewer?.();
      notes.push(`The person is watching you draw live at ${opts.viewerUrl}`);
    }
    if (!recorder.current) {
      begin(false);
    } else if (studio.status.state === "done" && TOOL_BY_NAME.get(tool)?.marking) {
      begin(true);
      notes.push("Started a fresh sheet; your finished piece is saved.");
    }
    studio.setStatus({ turn: studio.status.turn + 1 });
    return notes.length ? notes.join("\n") : null;
  };
}

// ------------------------------------------------------------------- Streamable HTTP (/mcp)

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
  const replyJson = (res: ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!authorized(req)) return replyJson(res, 401, { error: "unauthorized" });

    const rawId = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(rawId) ? rawId[0] : rawId;
    if (sessionId) {
      const entry = sessions.get(sessionId);
      if (!entry) return replyJson(res, 404, { error: "unknown mcp session" });
      await entry.transport.handleRequest(req, res);
      return;
    }
    if (req.method !== "POST") return replyJson(res, 400, { error: "missing mcp-session-id" });

    // a CLI that is slow to exit must not draw on the next drawing's sheet
    const { epoch } = studio;
    const refuse = () => (studio.epoch === epoch ? null : "This drawing is over: the person watching has started another one. Stop now.");
    const server = createEaselMcpServer(studio, env, { ...hooks, refuse }, version, false);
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

function toMcp(r: ToolResult) {
  return {
    content: r.content.map((c) =>
      c.type === "text" ? { type: "text" as const, text: c.text } : { type: "image" as const, data: c.data, mimeType: c.mediaType },
    ),
    isError: r.isError ?? false,
  };
}
