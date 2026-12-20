#!/usr/bin/env node
// Easel: a harness where LLMs draw by hand while you watch.
//
//   easel serve   start the viewer and the built-in runner
//   easel mcp     run as an MCP server over stdio (and start the viewer)
//
// This file reads the command line and wires the pieces together. The viewer's buttons
// are handled in controls.ts, MCP (stdio and the local /mcp endpoint) in mcp.ts, and the
// model backends in providers/.

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseColor } from "../shared/color.js";
import type { Mode } from "../shared/protocol.js";
import { CANVAS_PRESETS, DEFAULT_PAPER, type CanvasSpec } from "../shared/types.js";
import { viewerControls } from "./controls.js";
import { startHub } from "./http.js";
import { createHttpMcpHandler, startMcp, type HttpMcpHandler } from "./mcp.js";
import { PenDriver } from "./pen.js";
import {
  ANTIGRAVITY_EFFORTS,
  ANTIGRAVITY_PREFIX,
  CLAUDE_EFFORTS,
  CODEX_CLI_EFFORTS,
  CODEX_CLI_PREFIX,
  CODEX_EFFORTS,
  CODEX_PREFIX,
  DEFAULT_EFFORT,
  DEFAULT_MODEL,
  GEMINI_CLI_EFFORTS,
  GEMINI_CLI_PREFIX,
  GEMINI_EFFORTS,
  GEMINI_PREFIX,
  OLLAMA_EFFORTS,
  OLLAMA_PREFIX,
  ollamaUrl,
  Providers,
} from "./providers/index.js";
import { Recorder } from "./recorder.js";
import { ReferenceStore } from "./reference.js";
import { Runner } from "./runner.js";
import { Studio } from "./studio.js";
import type { ToolEnv } from "./tools.js";
import type { ImageFormat } from "./vision.js";

const USAGE = `Easel: LLMs draw by hand while you watch.

Usage:
  easel serve [options]   viewer + built-in runner for Claude, Codex, Google AI Pro (CLIs), Gemini API, or Ollama models
  easel mcp [options]     MCP server over stdio for Claude Code, Antigravity, Gemini CLI, Claude Desktop, etc.

Options:
  --port <n>            viewer port (default 4777; the next free port is used if taken)
  --host <addr>         interface to bind (default 127.0.0.1)
  --open                open the viewer in your browser (mcp: on the first tool call)
  --canvas <preset>     landscape (1024x768), portrait (768x1024) or square (896x896)
  --paper <color>       paper color (default ${DEFAULT_PAPER})
  --speed <x>           pen speed multiplier, 0 = instant (default 1)
  --max-marks <n>       marks allowed per session (default 1500)
  --max-turns <n>       model turns per session, serve only (default 160)
  --model <id>          default model, serve only (default ${DEFAULT_MODEL});
                        Codex CLI (ChatGPT login): ${CODEX_CLI_PREFIX}auto or ${CODEX_CLI_PREFIX}<name>
                        a Codex / OpenAI API model is written ${CODEX_PREFIX}<name>, e.g. ${CODEX_PREFIX}gpt-5.4
                        Google AI Pro (no API key): ${ANTIGRAVITY_PREFIX}auto or ${GEMINI_CLI_PREFIX}auto
                        a Gemini API model is written ${GEMINI_PREFIX}<name>, e.g. ${GEMINI_PREFIX}gemini-4-hydrogen
                        an Ollama model is written ${OLLAMA_PREFIX}<name>, e.g. ${OLLAMA_PREFIX}qwen3-vl:8b
  --effort <level>      default effort, serve only: ${CLAUDE_EFFORTS.join(", ")} (default ${DEFAULT_EFFORT});
                        for Codex CLI: ${CODEX_CLI_EFFORTS.join(", ")};
                        for Codex / OpenAI API models: ${CODEX_EFFORTS.join(", ")};
                        for Antigravity CLI: ${ANTIGRAVITY_EFFORTS.join(", ")};
                        for Gemini CLI: ${GEMINI_CLI_EFFORTS.join(", ")};
                        for Gemini API models: ${GEMINI_EFFORTS.join(", ")} (thinking);
                        for Ollama models: ${OLLAMA_EFFORTS.join(" or ")} (thinking)
  --ollama-url <url>    where Ollama listens (default $OLLAMA_HOST or http://127.0.0.1:11434)
  --ollama-context <n>  context size to ask Ollama for, in tokens (default 16384)
  --image-format <f>    png, webp or jpeg for what the model sees (serve: webp, mcp: png)
  --no-glimpse          don't attach a glimpse image to draw/fill/undo results
  --no-live-ink         wait for each draw call to finish streaming before drawing
  --no-critique         skip the review before a drawing is signed
  --sessions-dir <dir>  where recordings go (default ./sessions)
`;

const IMAGE_FORMATS: readonly ImageFormat[] = ["png", "webp", "jpeg"];

const root = findRoot(dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };

const cmd = process.argv[2];
if (cmd !== "serve" && cmd !== "mcp") {
  process.stderr.write(USAGE);
  process.exit(cmd === "--help" || cmd === "-h" || cmd === undefined ? 0 : 1);
}
const mode: Mode = cmd === "serve" ? "runner" : "mcp";

const { values: opt } = parseArgs({
  args: process.argv.slice(3),
  options: {
    port: { type: "string", default: "4777" },
    host: { type: "string", default: "127.0.0.1" },
    open: { type: "boolean", default: false },
    canvas: { type: "string", default: "landscape" },
    paper: { type: "string", default: DEFAULT_PAPER },
    speed: { type: "string", default: "1" },
    "max-marks": { type: "string", default: "1500" },
    "max-turns": { type: "string", default: "160" },
    model: { type: "string", default: DEFAULT_MODEL },
    effort: { type: "string", default: DEFAULT_EFFORT },
    "ollama-url": { type: "string" },
    "ollama-context": { type: "string", default: "16384" },
    "image-format": { type: "string" },
    "no-glimpse": { type: "boolean", default: false },
    "no-live-ink": { type: "boolean", default: false },
    "no-critique": { type: "boolean", default: false },
    "sessions-dir": { type: "string" },
  },
  strict: true,
});

const log = (...a: unknown[]) => console.error("[easel]", ...a);

// ---- the studio and what records and draws on it

const sheet: CanvasSpec = { ...(CANVAS_PRESETS[opt.canvas!] ?? CANVAS_PRESETS.landscape), paper: parseColor(opt.paper!) ?? DEFAULT_PAPER };
const imageFormat = IMAGE_FORMATS.find((f) => f === opt["image-format"]) ?? (mode === "runner" ? "webp" : "png");
const maxTurns = positiveInt(opt["max-turns"], 160);
const studio = new Studio(sheet, mode, { maxMarks: positiveInt(opt["max-marks"], 1500), maxTurns });
studio.setSpeed(Math.max(0, Number(opt.speed) || 0));
const pen = new PenDriver(studio);
const recorder = new Recorder(studio, resolve(opt["sessions-dir"] ?? join(root, "sessions")));
const references = new ReferenceStore();
const env: ToolEnv = { studio, pen, mode, imageFormat, glimpses: !opt["no-glimpse"], critique: !opt["no-critique"] };

let runner: Runner | null = null;
/** in serve mode, the local MCP endpoint agent backends (the Google AI Pro CLIs) draw through */
let mcpHttp: HttpMcpHandler | null = null;
if (mode === "runner") {
  const providers = new Providers({
    ollama: { url: ollamaUrl(opt["ollama-url"] ?? process.env.OLLAMA_HOST), context: Math.max(4096, positiveInt(opt["ollama-context"], 16384)) },
  });
  const model = providers.resolveModel(opt.model, DEFAULT_MODEL);
  runner = new Runner(studio, pen, env, providers, {
    model,
    effort: providers.resolveEffort(model, opt.effort),
    maxTurns,
    liveInk: !opt["no-live-ink"],
  });
  mcpHttp = createHttpMcpHandler(studio, env, pkg.version, {
    beforeCall: () => {
      if (studio.status.state === "waiting") {
        studio.setStatus({ state: "thinking", turn: studio.status.turn + 1 });
      } else {
        studio.setStatus({ turn: studio.status.turn + 1 });
      }
      return null;
    },
  });
}

// ---- the viewer

const viewerDir = join(root, "dist", "viewer");
if (!existsSync(join(viewerDir, "index.html"))) log("The viewer is not built yet. Run: npm run build:viewer");

const hub = await startHub(studio, {
  host: opt.host!,
  port: positiveInt(opt.port, 4777),
  viewerDir,
  recorder,
  references,
  runnerChoices: () => runner?.choices() ?? null,
  beforeHello: () => runner?.refreshModels() ?? Promise.resolve(),
  mcpHandler: mcpHttp?.handle,
  onClientMessage: viewerControls({ studio, recorder, references, runner, sheet }),
});
if (mcpHttp) runner?.setToolEndpoint({ url: `${hub.url}/mcp`, token: mcpHttp.token });
log(`viewer: ${hub.url}`);

if (mode === "mcp") {
  await startMcp(studio, env, {
    version: pkg.version,
    recorder,
    sheet,
    viewerUrl: hub.url,
    openViewer: opt.open ? () => openBrowser(hub.url) : undefined,
  });
  log("MCP server ready on stdio");
  process.stdin.on("end", () => void shutdown());
  process.stdin.on("close", () => void shutdown());
} else {
  if (opt.open) openBrowser(hub.url);
  log(`open ${hub.url} and give the artist something to draw`);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

// ------------------------------------------------------------------------------------

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  runner?.halt();
  recorder.end();
  await mcpHttp?.close().catch(() => undefined);
  await hub.close().catch(() => undefined);
  process.exit(0);
}

function openBrowser(url: string): void {
  const [bin, args] =
    process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try {
    spawn(bin, args as string[], { stdio: "ignore", detached: true }).unref();
  } catch {
    log(`could not open a browser; visit ${url}`);
  }
}

function findRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, "package.json"))) return dir;
    dir = dirname(dir);
  }
  return process.cwd();
}

function positiveInt(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}
