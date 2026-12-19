// Serves the viewer and pushes studio events to every open viewer over a WebSocket.
// Bound to 127.0.0.1. The socket only accepts viewer controls (start, nudge, pause,
// speed); nothing a browser sends can draw on the canvas.

import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { ClientMsg, FeedItem, RunnerChoices, ServerMsg } from "../shared/protocol.js";
import { LAYERS, type LayerName } from "../shared/types.js";
import type { Recorder } from "./recorder.js";
import type { Studio } from "./studio.js";

export interface HubOptions {
  host: string;
  port: number;
  viewerDir: string;
  recorder: Recorder;
  runnerChoices: () => RunnerChoices | null;
  /** Called before a viewer gets its hello, e.g. to look for new Ollama models. */
  beforeHello?: () => Promise<void>;
  /** Optional local-only Streamable HTTP MCP handler mounted at /mcp. */
  mcpHandler?: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  onClientMessage: (msg: ClientMsg) => void;
}

export interface Hub {
  url: string;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json",
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
};

/** How many recent look images a viewer gets when it connects (older ones are text only). */
const HELLO_IMAGES = 24;

export async function startHub(studio: Studio, opts: HubOptions): Promise<Hub> {
  const server = createServer((req, res) => handleHttp(req, res, studio, opts));
  const port = await listen(server, opts.host, opts.port);
  const url = `http://${opts.host === "0.0.0.0" ? "127.0.0.1" : opts.host}:${port}`;
  studio.viewerUrl = url;

  const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://${opts.host}:${port}`]);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    const origin = req.headers.origin;
    if (req.url !== "/ws" || (origin && !allowedOrigins.has(origin))) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  const clients = new Set<WebSocket>();
  const send = (ws: WebSocket, msg: ServerMsg) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };

  wss.on("connection", async (ws) => {
    // listen first: a message sent while the model list is refreshed must not be lost
    let closed = false;
    ws.on("message", (raw) => {
      let msg: ClientMsg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (isClientMsg(msg)) opts.onClientMessage(msg);
    });
    ws.on("close", () => {
      closed = true;
      clients.delete(ws);
    });
    ws.on("error", () => clients.delete(ws));
    await opts.beforeHello?.().catch(() => {});
    if (closed || ws.readyState !== ws.OPEN) return;
    clients.add(ws); // from here on it gets every event; the hello is a snapshot of now
    send(ws, hello(studio, opts.runnerChoices()));
  });

  studio.on((e) => {
    if (!clients.size) return;
    const msg = e.type === "reset" ? hello(studio, opts.runnerChoices()) : e;
    const json = JSON.stringify(msg);
    for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(json);
  });

  return {
    url,
    close: () =>
      new Promise((resolve) => {
        for (const ws of clients) ws.terminate();
        wss.close();
        server.close(() => resolve());
      }),
  };
}

function hello(studio: Studio, runner: RunnerChoices | null): ServerMsg {
  const layers = {} as Record<LayerName, string | null>;
  for (const l of LAYERS) layers[l] = studio.marks.length ? studio.layerDataUrl(l) : null;
  const withImages = new Set(
    studio.feed
      .filter((f) => f.image)
      .slice(-HELLO_IMAGES)
      .map((f) => f.id),
  );
  const feed: FeedItem[] = studio.feed.map((f) => (f.image && !withImages.has(f.id) ? { ...f, image: undefined } : f));
  return {
    type: "hello",
    mode: studio.mode,
    canvas: studio.spec,
    layers,
    pen: studio.pen,
    status: studio.status,
    feed,
    active: studio.active,
    speed: studio.speed,
    runner,
    viewerUrl: studio.viewerUrl,
  };
}

function isClientMsg(m: unknown): m is ClientMsg {
  if (!m || typeof m !== "object") return false;
  const o = m as Record<string, unknown>;
  switch (o.type) {
    case "start":
      return (
        typeof o.prompt === "string" &&
        o.prompt.length <= 4000 &&
        (["model", "effort", "canvas", "paper"] as const).every((k) => o[k] === undefined || (typeof o[k] === "string" && (o[k] as string).length <= 200))
      );
    case "nudge":
      return typeof o.text === "string";
    case "control":
      return o.action === "pause" || o.action === "resume" || o.action === "stop";
    case "speed":
      return typeof o.speed === "number" && o.speed >= 0 && o.speed <= 64;
    default:
      return false;
  }
}

function handleHttp(req: IncomingMessage, res: ServerResponse, studio: Studio, opts: HubOptions): void {
  const url = new URL(req.url ?? "/", "http://local");
  const path = decodeURIComponent(url.pathname);
  if (path === "/mcp" && opts.mcpHandler) {
    void opts.mcpHandler(req, res).catch((err) => {
      console.error("[easel] /mcp error:", err);
      if (!res.headersSent) reply(res, 500, "mcp handler error");
    });
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") return reply(res, 405, "method not allowed");

  if (path === "/api/canvas.png") {
    const png = studio.view().encodeSync("png");
    res.writeHead(200, { "content-type": "image/png", "content-disposition": 'inline; filename="easel.png"', "cache-control": "no-store" });
    return void res.end(png);
  }
  if (path === "/api/sessions") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    return void res.end(JSON.stringify(opts.recorder.list()));
  }
  const m = /^\/api\/sessions\/([^/]+)\/(.+)$/.exec(path);
  if (m) {
    const file = opts.recorder.sessionFile(m[1], m[2]);
    if (!file) return reply(res, 404, "not found");
    return serveFile(res, file);
  }

  const name = path === "/" ? "index.html" : path.slice(1);
  if (!/^[\w.-]+$/.test(name)) return reply(res, 404, "not found");
  const file = join(opts.viewerDir, name);
  if (!existsSync(file)) {
    if (name === "index.html") return reply(res, 500, "The viewer is not built. Run: npm run build:viewer");
    return reply(res, 404, "not found");
  }
  serveFile(res, file);
}

function serveFile(res: ServerResponse, file: string): void {
  const type = MIME[extname(file)] ?? "application/octet-stream";
  res.writeHead(200, { "content-type": type, "content-length": statSync(file).size, "cache-control": "no-cache" });
  createReadStream(file).pipe(res);
}

function reply(res: ServerResponse, code: number, text: string): void {
  res.writeHead(code, { "content-type": "text/plain; charset=utf-8" });
  res.end(text);
}

/** Listen on `port`, or the next free port above it. */
function listen(server: Server, host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    const tryPort = (p: number) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.off("listening", onListening);
        if (err.code === "EADDRINUSE" && attempt++ < 20) tryPort(p + 1);
        else reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve(p);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(p, host);
    };
    tryPort(port);
  });
}
