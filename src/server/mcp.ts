// MCP mode: the same tools over stdio, for Claude Code, Claude Desktop or any MCP client.
// stdout belongs to the protocol, so everything else goes to stderr.
//
// There is no "start" here: a session begins with the client's first tool call, and once
// a piece is finished, the next tool that marks the paper starts a fresh sheet.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CanvasSpec } from "../shared/types.js";
import { artistBriefing, CRITIC_BRIEFING, critiqueRequest } from "./prompts.js";
import { Recorder } from "./recorder.js";
import type { Studio } from "./studio.js";
import { runTool, TOOL_BY_NAME, TOOLS, type ToolEnv, type ToolResult } from "./tools.js";

const CLIENT_NAME = "MCP client";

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
  const server = new McpServer({ name: "easel", version: opts.version }, { instructions: artistBriefing(studio.width, studio.height, "mcp") });
  const beforeCall = sessionKeeper(studio, opts);
  studio.setStatus({ model: CLIENT_NAME, maxTurns: 0 });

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

  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      { title: tool.title, description: tool.description, inputSchema: tool.schema.shape },
      async (args: unknown) => {
        const note = beforeCall(tool.name);
        const r = await runTool(tool.name, args, env);
        return toMcp(note ? { ...r, content: [{ type: "text", text: note }, ...r.content] } : r);
      },
    );
  }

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

function toMcp(r: ToolResult) {
  return {
    content: r.content.map((c) =>
      c.type === "text" ? { type: "text" as const, text: c.text } : { type: "image" as const, data: c.data, mimeType: c.mediaType },
    ),
    isError: r.isError ?? false,
  };
}
