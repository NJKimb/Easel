// The tools over MCP, two ways:
//   - stdio, in `easel mcp`, for Claude Code, Antigravity, Gemini CLI, Claude Desktop or
//     any MCP client. stdout belongs to the protocol, so everything else goes to stderr.
//   - local Streamable HTTP at /mcp, in `easel serve`, for the agent backends the runner
//     starts (the Google AI Pro CLIs). It only answers requests with the bearer token of the drawing in progress.
//
// In stdio mode there is no "start": a session begins with the client's first tool call,
// and once a piece is finished, the next tool that marks the paper starts a fresh sheet.

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CanvasSpec } from "../shared/types.js";
import { artistBriefing, CRITIC_BRIEFING, critiqueRequest } from "./prompts.js";
import type { Recorder } from "./recorder.js";
import type { Studio } from "./studio.js";
import { runTool, TOOL_BY_NAME, TOOLS, type ToolEnv, type ToolResult } from "./tools.js";

const CLIENT_NAME = "MCP client";

export interface McpHooks {
  /** before every tool call; may return a note to put in front of the result */
  beforeCall?: (tool: string) => string | null;
  /** why this connection may no longer draw (its drawing has been replaced), if so */
  refuse?: (tool: string) => string | null;
  /** a tool call begins; what it returns is called when that call is over, however it ended */
  began?: () => () => void;
  /** what the client is told about the server, in place of the artist's briefing */
  instructions?: string;
  /** the artist signed the piece */
  onFinish?: (finished: { title: string; statement: string | null }) => void;
}

/**
 * An MCP server offering Easel's tools. With `samplingCritic`, the review before signing
 * asks the client's own model (if the client allows sampling); otherwise env.critic is
 * left as it is.
 */
export function createEaselMcpServer(studio: Studio, env: ToolEnv, hooks: McpHooks, version: string, samplingCritic = true): McpServer {
  const server = new McpServer({ name: "easel", version }, { instructions: hooks.instructions ?? artistBriefing(studio.width, studio.height, "mcp", Boolean(studio.reference)) });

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
            measured: req.measured,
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
        const no = (why: string) => toMcp({ content: [{ type: "text", text: why }], isError: true });
        let refused = hooks.refuse?.(tool.name);
        if (refused) return no(refused);
        const note = hooks.beforeCall?.(tool.name) ?? null;
        const over = hooks.began?.();
        try {
          refused = hooks.refuse?.(tool.name); // this may have been one call too many
          if (refused) return no(refused);
          const r = await runTool(tool.name, args, env);
          if (r.finished) hooks.onFinish?.(r.finished);
          return toMcp(note ? { ...r, content: [{ type: "text", text: note }, ...r.content] } : r);
        } finally {
          over?.();
        }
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
    const id = recorder.freshId("mcp");
    if (fresh) {
      recorder.end();
      studio.reset(opts.sheet, id);
      studio.setStatus({ model: CLIENT_NAME, maxTurns: 0 });
    } else {
      studio.startClock();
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
    } else if (studio.activity === "done" && TOOL_BY_NAME.get(tool)?.marking) {
      begin(true);
      notes.push("Started a fresh sheet; your finished piece is saved.");
    }
    studio.setStatus({ turn: studio.status.turn + 1 });
    return notes.length ? notes.join("\n") : null;
  };
}

// ------------------------------------------------------------------- Streamable HTTP (/mcp)

export interface HttpMcpHandler {
  /** The bearer token for the sheet that is up now. It is no good for the next one. */
  token(): string;
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  close(): Promise<void>;
}

/**
 * Local-only Streamable HTTP MCP endpoint for driving Easel from an authenticated local
 * CLI (such as Google Antigravity CLI or Gemini CLI on a Google AI Pro plan).
 * Protected by a bearer token that is good for one sheet: a CLI that is slow to start or to
 * exit must not draw on the next drawing's.
 */
export function createHttpMcpHandler(studio: Studio, env: ToolEnv, version: string, hooks: McpHooks = {}): HttpMcpHandler {
  const secret = randomBytes(32);
  const tokenFor = (epoch: number) => `${epoch}-${createHmac("sha256", secret).update(String(epoch)).digest("hex")}`;
  const sessions = new Map<string, { epoch: number; server: McpServer; transport: StreamableHTTPServerTransport }>();

  /** Which sheet a request may draw on, or null if it isn't from one of our artists. */
  const sheetOf = (req: IncomingMessage): number | null => {
    const auth = /^Bearer ((\d{1,15})-[0-9a-f]+)$/.exec(req.headers.authorization ?? "");
    if (!auth) return null;
    const epoch = Number(auth[2]);
    const given = Buffer.from(auth[1]);
    const expected = Buffer.from(tokenFor(epoch));
    return given.length === expected.length && timingSafeEqual(given, expected) ? epoch : null;
  };
  const replyJson = (res: ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const epoch = sheetOf(req);
    if (epoch === null) return replyJson(res, 401, { error: "unauthorized" });

    const rawId = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(rawId) ? rawId[0] : rawId;
    if (sessionId) {
      const entry = sessions.get(sessionId);
      if (entry?.epoch !== epoch) return replyJson(res, 404, { error: "unknown mcp session" });
      await entry.transport.handleRequest(req, res);
      return;
    }
    if (req.method !== "POST") return replyJson(res, 400, { error: "missing mcp-session-id" });

    const refuse = (tool: string) => (studio.epoch === epoch ? (hooks.refuse?.(tool) ?? null) : "This drawing is over: the person watching has started another one. Stop now.");
    const server = createEaselMcpServer(studio, env, { ...hooks, refuse }, version, false);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => {
        sessions.set(sid, { epoch, server, transport });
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

  return { token: () => tokenFor(studio.epoch), handle, close };
}

function toMcp(r: ToolResult) {
  return {
    content: r.content.map((c) =>
      c.type === "text" ? { type: "text" as const, text: c.text } : { type: "image" as const, data: c.data, mimeType: c.mediaType },
    ),
    isError: r.isError ?? false,
  };
}
