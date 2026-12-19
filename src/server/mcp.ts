// MCP mode: the same tools over stdio, for Claude Code, Claude Desktop or any MCP client.
// stdout belongs to the protocol, so everything else goes to stderr.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { artistBriefing, CRITIC_BRIEFING, critiqueRequest } from "./prompts.js";
import type { Studio } from "./studio.js";
import { runTool, TOOLS, type ToolEnv, type ToolResult } from "./tools.js";

/** Tools that put something on the paper. After `finish`, using one turns to a fresh sheet. */
const MARKING = new Set(["draw", "fill", "undo", "clear_layer", "set_paper"]);

export async function startMcp(
  studio: Studio,
  env: ToolEnv,
  hooks: { beforeCall: (tool: string) => string | null },
  version: string,
): Promise<void> {
  const server = new McpServer({ name: "easel", version }, { instructions: artistBriefing(studio.width, studio.height, "mcp") });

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
        const note = hooks.beforeCall(tool.name);
        const r = await runTool(tool.name, args, env);
        return toMcp(note ? { ...r, content: [{ type: "text", text: note }, ...r.content] } : r);
      },
    );
  }

  await server.connect(new StdioServerTransport());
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
