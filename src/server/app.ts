// A whole Easel, wired together: the studio and its pen, the recorder, the model runner, and
// the hub that serves the viewer and the local /mcp endpoint. `easel serve`, `easel mcp` and
// `easel draw` all start from here; the viewer's buttons are handled in controls.ts, MCP in
// mcp.ts, and the model backends in providers/.

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Mode } from "../shared/protocol.js";
import type { CanvasSpec } from "../shared/types.js";
import { viewerControls } from "./controls.js";
import { isLoopback, startHub, type Hub } from "./http.js";
import { createHttpMcpHandler, startMcp } from "./mcp.js";
import { PenDriver } from "./pen.js";
import { DEFAULT_EFFORT, DEFAULT_MODEL, Providers, type ProviderOptions } from "./providers/index.js";
import { Recorder } from "./recorder.js";
import { ReferenceStore } from "./reference.js";
import { Runner } from "./runner.js";
import { Studio } from "./studio.js";
import type { ToolEnv } from "./tools.js";
import type { ImageFormat } from "./vision.js";

/** The Easel folder: where package.json, the built viewer and the recordings are. */
export const ROOT = findRoot(dirname(fileURLToPath(import.meta.url)));
export const VERSION = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;

/** How long to give a halted model or CLI to let go before leaving anyway. */
const GOODBYE_MS = 3000;

export interface AppOptions {
  mode: Mode;
  host: string;
  port: number;
  /** what a browser has to bring to see the viewer; left out, one is made up when `host` is not this computer only */
  accessKey?: string;
  sheet: CanvasSpec;
  /** pen speed multiplier; 0 is instant */
  speed: number;
  maxMarks: number;
  maxTurns: number;
  sessionsDir: string;
  /** what the model sees; left out, webp for the runner and png over MCP */
  imageFormat?: ImageFormat;
  glimpses: boolean;
  liveInk: boolean;
  critique: boolean;
  /** the model and effort a drawing gets unless it asks for others */
  model?: string;
  effort?: string;
  backends: ProviderOptions;
  /** the model backends, if they are already set up (or stand-ins, in tests) */
  providers?: Providers;
  /** why the viewer's start form can't start a drawing here, if it can't */
  startRefusal?: string;
}

export interface App {
  readonly studio: Studio;
  readonly recorder: Recorder;
  readonly references: ReferenceStore;
  readonly env: ToolEnv;
  /** null in MCP mode, where the MCP client does the drawing */
  readonly runner: Runner | null;
  readonly url: string;
  /** the address to open in a browser: with the access key, if there is one */
  readonly openUrl: string;
  /** Stop drawing, save the recording, and let go of the port. */
  close(): Promise<void>;
}

export const log = (...a: unknown[]) => console.error("[easel]", ...a);

/** Start a studio with its hub. In MCP mode, follow with serveStdio() once it is up. */
export async function startApp(opts: AppOptions): Promise<App> {
  const { mode, sheet, maxTurns } = opts;
  const studio = new Studio(sheet, mode, { maxMarks: opts.maxMarks, maxTurns });
  studio.setSpeed(opts.speed);
  const pen = new PenDriver(studio);
  const recorder = new Recorder(studio, opts.sessionsDir);
  const references = new ReferenceStore();
  const imageFormat = opts.imageFormat ?? (mode === "runner" ? "webp" : "png");
  const env: ToolEnv = { studio, pen, mode, imageFormat, glimpses: opts.glimpses, critique: opts.critique };

  const providers = mode === "runner" ? (opts.providers ?? new Providers(opts.backends)) : null;
  let runner: Runner | null = null;
  if (providers) {
    const initial = providers.normalize(opts.model, opts.effort, DEFAULT_MODEL, DEFAULT_EFFORT);
    runner = new Runner(studio, pen, env, providers, { model: initial.model, effort: initial.effort, maxTurns, liveInk: opts.liveInk });
  }
  // the local MCP endpoint that agent backends (such as Claude Code) draw through
  const mcpHttp = runner
    ? createHttpMcpHandler(studio, env, VERSION, {
        beforeCall: () => runner.agentCalls(),
        refuse: () => runner.refusal(),
      })
    : null;

  const hub: Hub = await startHub(studio, {
    host: opts.host,
    port: opts.port,
    accessKey: opts.accessKey,
    viewerDir: join(ROOT, "dist", "viewer"),
    recorder,
    references,
    runnerChoices: () => runner && { ...runner.choices(), sheet },
    refreshChoices: async (heard) => runner?.refreshModels(heard),
    mcpHandler: mcpHttp?.handle,
    onClientMessage: viewerControls({ studio, recorder, references, runner, sheet, startRefusal: opts.startRefusal }),
  });
  if (mcpHttp) runner?.setToolEndpoint(() => ({ url: `${hub.url}/mcp`, token: mcpHttp.token() }));

  return {
    studio,
    recorder,
    references,
    env,
    runner,
    url: hub.url,
    openUrl: hub.openUrl,
    close: async () => {
      runner?.halt();
      recorder.end();
      // a CLI that is drawing needs a moment to be told to stop, or it would be left running
      if (runner) await Promise.race([runner.settled(), new Promise((r) => setTimeout(r, GOODBYE_MS).unref())]);
      await mcpHttp?.close().catch(() => undefined);
      await hub.close().catch(() => undefined);
    },
  };
}

/** Offer the tools to an MCP client over stdio. Each new sheet it starts looks like `sheet`. */
export function serveStdio(app: App, sheet: CanvasSpec, openViewer?: () => void): Promise<void> {
  return startMcp(app.studio, app.env, { version: VERSION, recorder: app.recorder, sheet, viewerUrl: app.openUrl, openViewer });
}

/** Say how other computers get in, when they can, and what that means. */
export function explainAccess({ host }: AppOptions, app: App): void {
  if (isLoopback(host)) return;
  log("Other computers on your network can reach this Easel, but only with the key in that link. Put this computer's name or address in place of the one in the link.");
  if (app.runner) log("Whoever has the link can start drawings on your accounts, and it travels unencrypted, so use it only on a network you trust.");
}

/** Say so when the viewer hasn't been built: everything works but the page to watch on. */
export function checkViewerBuilt(): void {
  if (!existsSync(join(ROOT, "dist", "viewer", "index.html"))) log("The viewer is not built yet. Run: npm run build:viewer");
}

export function openBrowser(url: string): void {
  const [bin, args] =
    process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  const failed = () => log(`could not open a browser; visit ${url}`);
  try {
    const child = spawn(bin as string, args as string[], { stdio: "ignore", detached: true });
    child.on("error", failed);
    child.unref();
  } catch {
    failed();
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
