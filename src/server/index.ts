#!/usr/bin/env node
// Easel: a harness where LLMs draw by hand while you watch.
//
//   easel serve   start the viewer and the built-in Claude runner
//   easel mcp     run as an MCP server over stdio (and start the viewer)

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseColor } from "../shared/color.js";
import type { ClientMsg, Mode } from "../shared/protocol.js";
import { CANVAS_PRESETS, DEFAULT_PAPER } from "../shared/types.js";
import { ANTIGRAVITY_EFFORTS, ANTIGRAVITY_PREFIX, GEMINI_CLI_EFFORTS, GEMINI_CLI_PREFIX, isGoogleCliModel } from "./google-cli.js";
import { startHub } from "./http.js";
import { createHttpMcpHandler, isMarkingTool, startMcp } from "./mcp.js";
import { PenDriver } from "./pen.js";
import { Recorder } from "./recorder.js";
import { GEMINI_EFFORTS, GEMINI_PREFIX, isGeminiModel } from "./gemini.js";
import { isOllamaModel, OLLAMA_PREFIX, ollamaUrl } from "./ollama.js";
import { DEFAULT_EFFORT, DEFAULT_MODEL, EFFORTS, MODELS, OLLAMA_EFFORTS, Runner } from "./runner.js";
import { Studio } from "./studio.js";
import type { ToolEnv } from "./tools.js";
import type { ImageFormat } from "./vision.js";

const USAGE = `Easel: LLMs draw by hand while you watch.

Usage:
  easel serve [options]   viewer + built-in runner for Claude, Google AI Pro (CLIs), Gemini API, or Ollama models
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
                        Google AI Pro (no API key): ${ANTIGRAVITY_PREFIX}auto or ${GEMINI_CLI_PREFIX}auto
                        a Gemini API model is written ${GEMINI_PREFIX}<name>, e.g. ${GEMINI_PREFIX}gemini-4-hydrogen
                        an Ollama model is written ${OLLAMA_PREFIX}<name>, e.g. ${OLLAMA_PREFIX}qwen3-vl:8b
  --effort <level>      default effort, serve only: ${EFFORTS.join(", ")} (default ${DEFAULT_EFFORT});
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

const preset = CANVAS_PRESETS[opt.canvas!] ?? CANVAS_PRESETS.landscape;
const paper = parseColor(opt.paper!) ?? DEFAULT_PAPER;
const imageFormat = (["png", "webp", "jpeg"].includes(opt["image-format"] ?? "") ? opt["image-format"] : mode === "runner" ? "webp" : "png") as ImageFormat;
const maxTurns = positiveInt(opt["max-turns"], 160);
const studio = new Studio({ ...preset, paper }, mode, { maxMarks: positiveInt(opt["max-marks"], 1500), maxTurns });
studio.setSpeed(Math.max(0, Number(opt.speed) || 0));
const pen = new PenDriver(studio);
const recorder = new Recorder(studio, resolve(opt["sessions-dir"] ?? join(root, "sessions")));
const env: ToolEnv = { studio, pen, mode, imageFormat, glimpses: !opt["no-glimpse"], critique: !opt["no-critique"] };

const runnerCfg = {
  model: MODELS.includes(opt.model!) || isGoogleCliModel(opt.model!) || isGeminiModel(opt.model!) || isOllamaModel(opt.model!) ? opt.model! : DEFAULT_MODEL,
  effort: [...EFFORTS, ...ANTIGRAVITY_EFFORTS, ...GEMINI_CLI_EFFORTS, ...GEMINI_EFFORTS, ...OLLAMA_EFFORTS].includes(opt.effort!) ? opt.effort! : DEFAULT_EFFORT,
  maxTurns,
  liveInk: !opt["no-live-ink"],
  ollamaUrl: ollamaUrl(opt["ollama-url"] ?? process.env.OLLAMA_HOST),
  ollamaContext: Math.max(4096, positiveInt(opt["ollama-context"], 16384)),
};
const runner = mode === "runner" ? new Runner(studio, pen, env, runnerCfg) : null;
if (mode === "mcp") studio.setStatus({ model: "MCP client", maxTurns: 0 });

const viewerDir = join(root, "dist", "viewer");
if (!existsSync(join(viewerDir, "index.html"))) log("The viewer is not built yet. Run: npm run build:viewer");

const mcpHttp =
  mode === "runner"
    ? createHttpMcpHandler(studio, env, pkg.version, {
        beforeCall: () => {
          studio.setStatus({ turn: studio.status.turn + 1 });
          return null;
        },
        onFinish: () => {
          runner?.markCliFinished();
        },
      })
    : null;

const hub = await startHub(studio, {
  host: opt.host!,
  port: positiveInt(opt.port, 4777),
  viewerDir,
  recorder,
  runnerChoices: () => (runner ? runner.choices() : null),
  beforeHello: () => (runner ? runner.refreshModels() : Promise.resolve()),
  mcpHandler: mcpHttp?.handle,
  onClientMessage: handleClient,
});
if (mcpHttp) runner?.setMcpEndpoint(`${hub.url}/mcp`, mcpHttp.token);
log(`viewer: ${hub.url}`);
// in MCP mode the viewer opens when drawing actually starts, not whenever the client launches
if (opt.open && mode === "runner") openBrowser(hub.url);

if (mode === "mcp") {
  let firstCall = true;
  await startMcp(
    studio,
    env,
    {
      beforeCall: (tool) => {
        const notes: string[] = [];
        if (firstCall) {
          firstCall = false;
          if (opt.open) openBrowser(hub.url);
          notes.push(`The person is watching you draw live at ${hub.url}`);
        }
        if (!recorder.current) {
          beginMcpSession(false);
        } else if (studio.status.state === "done" && isMarkingTool(tool)) {
          beginMcpSession(true);
          notes.push("Started a fresh sheet; your finished piece is saved.");
        }
        studio.setStatus({ turn: studio.status.turn + 1 });
        return notes.length ? notes.join("\n") : null;
      },
    },
    pkg.version,
  );
  log("MCP server ready on stdio");
  process.stdin.on("close", () => void shutdown());
} else {
  log(`open ${hub.url} and give the artist something to draw`);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

// ------------------------------------------------------------------------------------

function handleClient(msg: ClientMsg): void {
  switch (msg.type) {
    case "start": {
      if (!runner) {
        studio.addFeed("system", "This Easel is in MCP mode: the drawing is driven by your MCP client, not from here.");
        return;
      }
      const prompt = msg.prompt.trim();
      if (!prompt) return;
      runner.halt();
      const size = CANVAS_PRESETS[msg.canvas ?? ""] ?? preset;
      const sheet = { ...size, paper: parseColor(msg.paper ?? "") ?? paper };
      const model =
        MODELS.includes(msg.model ?? "") || isGoogleCliModel(msg.model ?? "") || isGeminiModel(msg.model ?? "") || isOllamaModel(msg.model ?? "")
          ? msg.model!
          : runnerCfg.model;
      const effort = msg.effort ?? runnerCfg.effort; // the runner checks it against the model
      recorder.end();
      const id = Recorder.newId(prompt);
      studio.reset(sheet, id);
      recorder.begin({ id, mode, prompt, model, effort, canvas: studio.spec });
      studio.addFeed("prompt", prompt);
      runner.begin(prompt, model, effort);
      return;
    }
    case "nudge":
      if (runner) runner.nudge(msg.text);
      else studio.nudge(msg.text);
      return;
    case "control":
      if (msg.action === "pause") studio.pause();
      else if (msg.action === "resume") {
        const wasStopped = studio.stopped;
        studio.resume();
        if (runner && wasStopped) runner.resume();
      } else {
        studio.stop();
        runner?.halt();
        recorder.saveFinal();
      }
      return;
    case "speed":
      studio.setSpeed(msg.speed);
      return;
  }
}

function beginMcpSession(fresh: boolean): void {
  const id = Recorder.newId("mcp");
  if (fresh) {
    recorder.end();
    studio.reset({ ...preset, paper }, id);
    studio.setStatus({ model: "MCP client", maxTurns: 0 });
  } else {
    studio.setStatus({ sessionId: id });
  }
  recorder.begin({ id, mode, prompt: null, model: "MCP client", effort: null, canvas: studio.spec });
}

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
