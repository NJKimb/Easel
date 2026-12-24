// The tools over MCP, for the users' own Claude Code, Codex and the like (site/guests.ts).

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runTool, TOOLS, type ToolEnv, type ToolResult } from "./tools.js";

export interface McpHooks {
  /** what the client is told about the server */
  instructions: string;
  /** why this connection may not call this tool now, if so */
  refuse: (tool: string) => string | null;
  /** a tool call begins; what it returns is called when that call is over, however it ended */
  began: () => () => void;
}

/** An MCP server offering Easel's tools. */
export function createEaselMcpServer(env: ToolEnv, hooks: McpHooks, version: string): McpServer {
  const server = new McpServer({ name: "easel", version }, { instructions: hooks.instructions });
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
        let refused = hooks.refuse(tool.name);
        if (refused) return no(refused);
        const over = hooks.began();
        try {
          refused = hooks.refuse(tool.name); // this may have been one call too many
          if (refused) return no(refused);
          return toMcp(await runTool(tool.name, args, env));
        } finally {
          over();
        }
      },
    );
  }
  return server;
}

function toMcp(r: ToolResult) {
  return {
    content: r.content.map((c) =>
      c.type === "text" ? { type: "text" as const, text: c.text } : { type: "image" as const, data: c.data, mimeType: c.mediaType },
    ),
    isError: r.isError ?? false,
  };
}
