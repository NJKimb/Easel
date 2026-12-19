// Launches Easel's built MCP server relative to this plugin directory so
// Antigravity can start it regardless of working directory or checkout path.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const entry = new URL("../../../dist/server/index.js", import.meta.url);
if (!existsSync(entry)) {
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  process.stderr.write(`[easel] Built server not found at ${fileURLToPath(entry)}. Run "npm run build" in ${root}\n`);
  process.exit(1);
}

await import(entry.href);
