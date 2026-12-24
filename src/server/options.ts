// The command line: what each command takes, and turning it into checked settings. Anything
// Easel can't make sense of is a UsageError with one line saying what is wrong, never a
// guess: a script that misspells an option should find out before the drawing, not after.

import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { parseColor } from "../shared/color.js";
import type { Mode } from "../shared/protocol.js";
import { CANVAS_PRESETS, DEFAULT_PAPER, type CanvasSpec } from "../shared/types.js";
import { ROOT, type AppOptions } from "./app.js";
import {
  ANTIGRAVITY_EFFORTS,
  ANTIGRAVITY_PREFIX,
  CLAUDE_CODE_EFFORTS,
  CLAUDE_CODE_PREFIX,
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
  type Providers,
} from "./providers/index.js";
import type { ImageFormat } from "./vision.js";

/** Something on the command line Easel can't use. The message is one line, for the person who typed it. */
export class UsageError extends Error {}

export const USAGE = `Easel: LLMs draw by hand while you watch.

Usage:
  easel serve [options]               viewer + built-in runner for Claude, Claude Code, Codex, Google AI Pro (CLIs), Gemini API, or Ollama models
  easel mcp [options]                 MCP server over stdio for Claude Code, Antigravity, Gemini CLI, Claude Desktop, etc.
  easel draw "<prompt>" [options]     draw without the viewer, with one model or several in turn (for scripts)
  easel sessions [options]            list the recordings
  easel timelapse <id|latest> [options]   save a recording as an animated GIF
  easel site [options]                host Easel as a website with accounts (see docs/hosting.md)
  easel reset-password <email> [--data-dir <dir>]   give a user of the website a new password

Options for serve, mcp and draw:
  --port <n>            viewer port (default 4777; the next free port is used if taken)
  --host <addr>         interface to bind (default 127.0.0.1). With any other, the viewer opens only with
                        the link Easel prints, or with the key in $EASEL_ACCESS_KEY (16 characters or more)
  --open                open the viewer in your browser (mcp: on the first tool call)
  --canvas <preset>     landscape (1024x768), portrait (768x1024) or square (896x896)
  --paper <color>       paper color (default ${DEFAULT_PAPER})
  --speed <x>           pen speed multiplier, 0 = instant (default 1; draw: 0)
  --max-marks <n>       marks allowed per drawing (default 1500)
  --image-format <f>    png, webp or jpeg for what the model sees (mcp: png, otherwise webp)
  --no-glimpse          don't attach a glimpse image to draw/fill/undo results
  --no-critique         skip the review before a drawing is signed
  --sessions-dir <dir>  where recordings go (default: sessions/ in the Easel folder)

The model, for serve and draw:
  --model <id>          default model (default ${DEFAULT_MODEL});
                        Claude Code (your Claude plan): ${CLAUDE_CODE_PREFIX}auto or ${CLAUDE_CODE_PREFIX}<name>, e.g. ${CLAUDE_CODE_PREFIX}opus
                        Codex CLI (ChatGPT login): ${CODEX_CLI_PREFIX}auto or ${CODEX_CLI_PREFIX}<name>
                        a Codex / OpenAI API model is written ${CODEX_PREFIX}<name>, e.g. ${CODEX_PREFIX}gpt-5.4
                        Google AI Pro (no API key): ${ANTIGRAVITY_PREFIX}auto or ${GEMINI_CLI_PREFIX}auto
                        a Gemini API model is written ${GEMINI_PREFIX}<name>, e.g. ${GEMINI_PREFIX}gemini-4-hydrogen
                        an Ollama model is written ${OLLAMA_PREFIX}<name>, e.g. ${OLLAMA_PREFIX}qwen3-vl:8b
  --effort <level>      default effort: ${CLAUDE_EFFORTS.join(", ")} (default ${DEFAULT_EFFORT});
                        for Claude Code: ${CLAUDE_CODE_EFFORTS.join(", ")};
                        for Codex CLI: ${CODEX_CLI_EFFORTS.join(", ")};
                        for Codex / OpenAI API models: ${CODEX_EFFORTS.join(", ")};
                        for Antigravity CLI: ${ANTIGRAVITY_EFFORTS.join(", ")};
                        for Gemini CLI: ${GEMINI_CLI_EFFORTS.join(", ")};
                        for Gemini API models: ${GEMINI_EFFORTS.join(", ")} (thinking);
                        for Ollama models: ${OLLAMA_EFFORTS.join(" or ")} (thinking)
  --max-turns <n>       model turns per drawing (default 160)
  --ollama-url <url>    where Ollama listens (default $OLLAMA_HOST or http://127.0.0.1:11434)
  --ollama-context <n>  context size to ask Ollama for, in tokens (default 16384)
  --no-live-ink         wait for each draw call to finish streaming before drawing

draw also takes:
  --model <id>          repeat it to give several models the same prompt, one after another
  --reference <image>   a picture to draw from: a file, or an http(s) link
  --out <dir>           also save each picture there as <model>.png
  --json                print the results as JSON instead of a table
  --watch               open the live viewer while it draws
  The exit code is 0 when every drawing was signed, 1 when one wasn't, 2 for a mistake on the command line.

sessions takes --json and --sessions-dir. timelapse takes --sessions-dir and:
  --out <file.gif>      where to save it (default: <id>.gif in the current folder)
  --seconds <n>         how long it runs, 3 to 60 (default 12)
  --width <px>          how wide it is, 160 to 1024 (default 640)

site takes these, and needs EASEL_SECRET_KEY in the environment:
  --public-url <url>    the address people type (default $EASEL_PUBLIC_URL, or http://localhost:<port>)
  --port <n>            port to listen on (default $PORT or 4777)
  --host <addr>         interface to bind (default 127.0.0.1; use 0.0.0.0 in a container)
  --data-dir <dir>      where accounts and drawings go (default $EASEL_DATA_DIR, or data/ in the Easel folder)
  --open-signup         let anybody sign up; otherwise EASEL_SIGNUP_CODE holds the invite code
                        they need (or set EASEL_OPEN_SIGNUP=1)
  --proxy-hops <n>      proxies in front that add an address to X-Forwarded-For (default $EASEL_PROXY_HOPS, or 0)
  --max-drawing <n>     drawings in the making at once, over all users (default 8)
  --max-recordings <n>  drawings a user can keep (default 200)
  --max-storage <MB>    disk space for the drawings of one user (default 2048)
`;

// ---------------------------------------------------------------------- the settings

export interface ServeCommand {
  command: "serve" | "mcp";
  app: AppOptions;
  open: boolean;
}

export interface DrawCommand {
  command: "draw";
  app: AppOptions;
  prompt: string;
  /** one drawing each, in this order; undefined stands for the default model */
  models: (string | undefined)[];
  effort?: string;
  reference?: string;
  out?: string;
  json: boolean;
  watch: boolean;
}

export interface SessionsCommand {
  command: "sessions";
  sessionsDir: string;
  json: boolean;
}

export interface TimelapseCommand {
  command: "timelapse";
  sessionsDir: string;
  id: string;
  out?: string;
  seconds?: number;
  width?: number;
}

export interface SiteCommand {
  command: "site";
  host: string;
  port: number;
  publicUrl: URL;
  dataDir: string;
  openSignup: boolean;
  proxyHops: number;
  maxDrawing: number;
  maxRecordings: number;
  maxStorageMb: number;
}

export interface ResetPasswordCommand {
  command: "reset-password";
  email: string;
  dataDir: string;
}

export type Command = { command: "help" } | ServeCommand | DrawCommand | SessionsCommand | TimelapseCommand | SiteCommand | ResetPasswordCommand;

const IMAGE_FORMATS: readonly ImageFormat[] = ["png", "webp", "jpeg"];
const COMMANDS = ["serve", "mcp", "draw", "sessions", "timelapse", "site", "reset-password"];

type Specs = NonNullable<ParseArgsConfig["options"]>;

const SHEET_OPTIONS = {
  port: { type: "string" },
  host: { type: "string" },
  canvas: { type: "string" },
  paper: { type: "string" },
  speed: { type: "string" },
  "max-marks": { type: "string" },
  "image-format": { type: "string" },
  "no-glimpse": { type: "boolean" },
  "no-critique": { type: "boolean" },
  "sessions-dir": { type: "string" },
} satisfies Specs;

const MODEL_OPTIONS = {
  model: { type: "string", multiple: true },
  effort: { type: "string" },
  "max-turns": { type: "string" },
  "ollama-url": { type: "string" },
  "ollama-context": { type: "string" },
  "no-live-ink": { type: "boolean" },
} satisfies Specs;

/** Read the arguments after "easel". Throws a UsageError for anything it can't use. */
export function parseCommand(argv: readonly string[]): Command {
  const [name, ...args] = argv;
  if (name === undefined || name === "help" || name === "--help" || name === "-h") return { command: "help" };
  if (!COMMANDS.includes(name)) throw new UsageError(`there is no "${name}" command; use ${list(COMMANDS)}`);
  if (args.includes("--help") || args.includes("-h")) return { command: "help" };

  switch (name) {
    case "serve":
    case "mcp": {
      // `mcp` has always accepted the model options, and MCP clients keep their command lines for years
      const { values } = read(args, { ...SHEET_OPTIONS, ...MODEL_OPTIONS, open: { type: "boolean" } });
      const models = values.model ?? [];
      if (models.length > 1) throw new UsageError("--model can be given once here; `easel draw` takes several");
      return { command: name, app: appOptions(name === "serve" ? "runner" : "mcp", { ...values, model: models[0] }, 1), open: values.open ?? false };
    }
    case "draw": {
      const { values, positionals } = read(
        args,
        {
          ...SHEET_OPTIONS,
          ...MODEL_OPTIONS,
          reference: { type: "string" },
          out: { type: "string" },
          json: { type: "boolean" },
          watch: { type: "boolean" },
          open: { type: "boolean" },
        },
        true,
      );
      if (positionals.length > 1) throw new UsageError(`draw takes one prompt; put it in quotes (got ${positionals.length} words or phrases)`);
      const prompt = positionals[0]?.trim() || (values.reference ? "Draw the reference image" : "");
      if (!prompt) throw new UsageError('say what to draw, e.g. easel draw "a lighthouse at dusk"');
      if (prompt.length > 4000) throw new UsageError("the prompt is too long (maximum 4,000 characters)");
      const models = values.model ?? [];
      if (models.some((m) => !m.trim())) throw new UsageError("--model needs a model id");
      return {
        command: "draw",
        app: appOptions("runner", { ...values, model: undefined }, 0),
        prompt,
        models: models.length ? models : [undefined],
        effort: values.effort,
        reference: values.reference,
        out: values.out === undefined ? undefined : resolve(values.out),
        json: values.json ?? false,
        watch: (values.watch || values.open) ?? false,
      };
    }
    case "site": {
      const { values: v } = read(args, {
        host: { type: "string" },
        port: { type: "string" },
        "public-url": { type: "string" },
        "data-dir": { type: "string" },
        "open-signup": { type: "boolean" },
        "proxy-hops": { type: "string" },
        "max-drawing": { type: "string" },
        "max-recordings": { type: "string" },
        "max-storage": { type: "string" },
      });
      const port = integer("--port", v.port ?? (process.env.PORT || undefined), 4777, 1, 65535);
      return {
        command: "site",
        host: v.host?.trim() || "127.0.0.1",
        port,
        publicUrl: publicUrl(v["public-url"] ?? (process.env.EASEL_PUBLIC_URL || `http://localhost:${port}`)),
        dataDir: dataDir(v["data-dir"]),
        openSignup: v["open-signup"] ?? process.env.EASEL_OPEN_SIGNUP === "1",
        proxyHops: integer("--proxy-hops", v["proxy-hops"] ?? (process.env.EASEL_PROXY_HOPS || undefined), 0, 0, 10),
        maxDrawing: integer("--max-drawing", v["max-drawing"], 8, 1, 1000),
        maxRecordings: integer("--max-recordings", v["max-recordings"], 200, 1, 100_000),
        maxStorageMb: integer("--max-storage", v["max-storage"], 2048, 10, 10_000_000),
      };
    }
    case "reset-password": {
      const { values, positionals } = read(args, { "data-dir": { type: "string" } }, true);
      if (positionals.length !== 1) throw new UsageError("reset-password takes one email address");
      return { command: "reset-password", email: positionals[0], dataDir: dataDir(values["data-dir"]) };
    }
    case "sessions": {
      const { values } = read(args, { json: { type: "boolean" }, "sessions-dir": { type: "string" } });
      return { command: "sessions", json: values.json ?? false, sessionsDir: sessionsDir(values["sessions-dir"]) };
    }
    default: {
      const { values, positionals } = read(
        args,
        { out: { type: "string" }, seconds: { type: "string" }, width: { type: "string" }, "sessions-dir": { type: "string" } },
        true,
      );
      if (positionals.length !== 1) throw new UsageError("timelapse takes one recording: its id (see `easel sessions`), or latest");
      return {
        command: "timelapse",
        id: positionals[0],
        sessionsDir: sessionsDir(values["sessions-dir"]),
        out: values.out === undefined ? undefined : resolve(values.out),
        seconds: values.seconds === undefined ? undefined : number("--seconds", values.seconds),
        width: values.width === undefined ? undefined : number("--width", values.width),
      };
    }
  }
}

/** Check models and an effort against the backends. Call after refreshing them, so newly found models count. */
export function checkModels(providers: Providers, models: readonly (string | undefined)[], effort: string | undefined): void {
  for (const m of models) {
    if (m !== undefined && !providers.for(m)) throw new UsageError(`no backend serves a model called "${m}"; run \`easel --help\` for how each kind is written`);
  }
  const efforts = [...new Set(providers.list.flatMap((p) => [...p.efforts]))];
  if (effort !== undefined && !efforts.includes(effort)) throw new UsageError(`--effort "${effort}" is not a level any model takes; use one of ${efforts.join(", ")}`);
}

// ---------------------------------------------------------------------- checking values

/** parseArgs, with its complaints turned into one line. */
function read<T extends Specs>(args: readonly string[], options: T, allowPositionals = false) {
  try {
    return parseArgs({ args: [...args], options, strict: true, allowPositionals });
  } catch (err) {
    if (!String((err as NodeJS.ErrnoException).code).startsWith("ERR_PARSE_ARGS")) throw err;
    const ambiguous = /'(--?[\w-]+)[^']*' argument is ambiguous/.exec((err as Error).message);
    if (ambiguous) throw new UsageError(`${ambiguous[1]} needs a value; if it starts with a dash, write ${ambiguous[1]}=<value>`);
    // Node adds advice about "--" after the first sentence, which is enough
    const [first] = (err as Error).message.split(/\n|\. |\.$/);
    throw new UsageError(first.charAt(0).toLowerCase() + first.slice(1));
  }
}

type SheetValues = { [K in keyof typeof SHEET_OPTIONS]?: (typeof SHEET_OPTIONS)[K]["type"] extends "boolean" ? boolean : string };
type ModelValues = {
  model?: string;
  effort?: string;
  "max-turns"?: string;
  "ollama-url"?: string;
  "ollama-context"?: string;
  "no-live-ink"?: boolean;
};

function appOptions(mode: Mode, v: SheetValues & ModelValues, defaultSpeed: number): AppOptions {
  const preset = v.canvas === undefined ? CANVAS_PRESETS.landscape : Object.hasOwn(CANVAS_PRESETS, v.canvas) ? CANVAS_PRESETS[v.canvas] : null;
  if (!preset) throw new UsageError(`--canvas "${v.canvas}" is not a canvas Easel has; use ${list(Object.keys(CANVAS_PRESETS))}`);
  const paper = v.paper === undefined ? DEFAULT_PAPER : parseColor(v.paper);
  if (!paper) throw new UsageError(`--paper "${v.paper}" is not a color; use #rrggbb or a name such as cream`);
  const sheet: CanvasSpec = { ...preset, paper };
  const format = v["image-format"];
  const imageFormat = IMAGE_FORMATS.find((f) => f === format);
  if (format !== undefined && !imageFormat) throw new UsageError(`--image-format "${format}" is not one of ${list(IMAGE_FORMATS)}`);
  return {
    mode,
    host: v.host?.trim() || "127.0.0.1",
    port: integer("--port", v.port, 4777, 1, 65535),
    accessKey: accessKey(process.env.EASEL_ACCESS_KEY),
    sheet,
    speed: v.speed === undefined ? defaultSpeed : number("--speed", v.speed, 0, 64),
    maxMarks: integer("--max-marks", v["max-marks"], 1500, 1, 100_000),
    maxTurns: integer("--max-turns", v["max-turns"], 160, 1, 10_000),
    sessionsDir: sessionsDir(v["sessions-dir"]),
    imageFormat,
    glimpses: !v["no-glimpse"],
    liveInk: !v["no-live-ink"],
    critique: !v["no-critique"],
    model: v.model,
    effort: v.effort,
    backends: {
      ollama: {
        url: ollamaAddress(v["ollama-url"]),
        context: integer("--ollama-context", v["ollama-context"], 16384, 4096, 10_000_000),
      },
    },
  };
}

function accessKey(given: string | undefined): string | undefined {
  const key = given?.trim();
  if (!key) return undefined;
  if (key.length < 16) throw new UsageError("EASEL_ACCESS_KEY is too easy to guess; use 16 characters or more");
  return key;
}

function ollamaAddress(given: string | undefined): string {
  if (given !== undefined && !/^(https?:\/\/)?[^\s/]+/i.test(given)) throw new UsageError(`--ollama-url "${given}" is not an address`);
  return ollamaUrl(given ?? process.env.OLLAMA_HOST);
}

function sessionsDir(given: string | undefined): string {
  const dir = resolve(given ?? join(ROOT, "sessions"));
  if (statSync(dir, { throwIfNoEntry: false })?.isDirectory() === false) throw new UsageError(`--sessions-dir "${given}" is a file, not a folder`);
  return dir;
}

function dataDir(given: string | undefined): string {
  if (given !== undefined && !given.trim()) throw new UsageError("--data-dir needs a folder");
  const dir = resolve(given ?? (process.env.EASEL_DATA_DIR || join(ROOT, "data")));
  if (statSync(dir, { throwIfNoEntry: false })?.isDirectory() === false) throw new UsageError(`the data folder "${dir}" is a file, not a folder`);
  return dir;
}

/** The website's own address. Passwords and API keys go over it, so it must be https unless it is this computer. */
function publicUrl(given: string): URL {
  const url = URL.canParse(given) ? new URL(given) : null;
  if (!url || !/^https?:$/.test(url.protocol) || url.pathname !== "/" || url.search || url.hash || url.username || url.password) throw new UsageError(`--public-url "${given}" is not a web address such as https://easel.example.com`);
  if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new UsageError(`--public-url must begin with https://, because people send passwords and API keys to it`);
  return url;
}

/** A number within bounds, or a UsageError naming the option. */
export function number(option: string, given: string, min = -Infinity, max = Infinity): number {
  const n = given.trim() === "" ? NaN : Number(given);
  if (!Number.isFinite(n)) throw new UsageError(`${option} "${given}" is not a number`);
  if (n < min || n > max) throw new UsageError(`${option} ${given} is out of range; use ${range(min, max)}`);
  return n;
}

function integer(option: string, given: string | undefined, fallback: number, min: number, max: number): number {
  if (given === undefined) return fallback;
  const n = number(option, given, min, max);
  if (!Number.isInteger(n)) throw new UsageError(`${option} ${given} is not a whole number`);
  return n;
}

const range = (min: number, max: number) => `${min.toLocaleString("en")} to ${max.toLocaleString("en")}`;

/** "a, b or c" */
function list(items: readonly string[]): string {
  return items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
}
