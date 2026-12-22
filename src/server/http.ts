// Serves the viewer and pushes studio events to every open viewer over a WebSocket.
// Bound to 127.0.0.1 unless told otherwise. The socket only accepts viewer controls
// (start, nudge, pause, speed); nothing a browser sends can draw on the canvas.

import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { hostname } from "node:os";
import { extname, join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { ClientMsg, FeedItem, RunnerChoices, ServerMsg } from "../shared/protocol.js";
import { LAYERS, type LayerName } from "../shared/types.js";
import type { Recorder } from "./recorder.js";
import { fetchReferenceUrl, MAX_REF_BYTES, normalizeReferenceImage, type ReferenceStore } from "./reference.js";
import type { Studio } from "./studio.js";

export interface HubOptions {
  host: string;
  port: number;
  viewerDir: string;
  recorder: Recorder;
  references?: ReferenceStore;
  runnerChoices: () => RunnerChoices | null;
  /** Called before a viewer gets its hello, e.g. to look for new Ollama models. */
  beforeHello?: () => Promise<void>;
  /** Optional local-only Streamable HTTP MCP handler mounted at /mcp. */
  mcpHandler?: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  onClientMessage: (msg: ClientMsg) => { ok: boolean; error?: string } | void;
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
  const server = createServer((req, res) => {
    try {
      handleHttp(req, res, studio, opts);
    } catch (err) {
      console.error("[easel] request failed:", req.method, req.url, err);
      if (!res.headersSent) reply(res, 500, "something went wrong");
      else res.destroy();
    }
  });
  const port = await listen(server, opts.host, opts.port);
  const url = `http://${opts.host === "0.0.0.0" ? "127.0.0.1" : opts.host}:${port}`;
  studio.viewerUrl = url;

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    if (req.url !== "/ws" || !trustedHost(req, opts.host) || !sameOrigin(req)) {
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
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (isClientMsg(parsed)) {
        const res = opts.onClientMessage(parsed);
        if (parsed.type === "start" && res) {
          send(ws, { type: "start_reply", requestId: parsed.requestId, ...res });
        }
        return;
      }
      if (parsed && typeof parsed === "object" && (parsed as Record<string, unknown>).type === "start") {
        const o = parsed as Record<string, unknown>;
        const requestId = isValidRequestId(o.requestId) ? o.requestId : undefined;
        const error =
          typeof o.prompt === "string" && o.prompt.length > 4000
            ? "Prompt is too long (maximum 4,000 characters)."
            : "Invalid start request.";
        send(ws, { type: "start_reply", requestId, ok: false, error });
      }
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
  const recentLookIds = studio.feed
    .filter((f) => f.image && f.kind !== "prompt")
    .slice(-HELLO_IMAGES)
    .map((f) => f.id);
  const promptImageIds = studio.feed
    .filter((f) => f.image && f.kind === "prompt")
    .map((f) => f.id);
  const withImages = new Set([...promptImageIds, ...recentLookIds]);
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

const isValidRequestId = (v: unknown): v is string =>
  typeof v === "string" && v.length <= 64 && /^[a-zA-Z0-9_-]+$/.test(v);

function isClientMsg(m: unknown): m is ClientMsg {
  if (!m || typeof m !== "object") return false;
  const o = m as Record<string, unknown>;
  switch (o.type) {
    case "start":
      return (
        typeof o.prompt === "string" &&
        o.prompt.length <= 4000 &&
        (o.requestId === undefined || isValidRequestId(o.requestId)) &&
        (["model", "effort", "canvas", "paper"] as const).every((k) => o[k] === undefined || (typeof o[k] === "string" && (o[k] as string).length <= 200)) &&
        (o.referenceId === undefined || (typeof o.referenceId === "string" && o.referenceId.length <= 100 && /^[a-f0-9]+$/i.test(o.referenceId)))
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

/**
 * Whether a request is addressed to this machine by a name that can't be someone else's: an
 * IP address, localhost, the machine's own name, or the --host Easel was given. A web page
 * can point its own domain at 127.0.0.1, but its requests then carry that domain here.
 */
function trustedHost(req: IncomingMessage, bound: string): boolean {
  const name = hostName(`http://${req.headers.host ?? ""}`);
  if (!name) return false;
  const self = hostname().toLowerCase();
  return isIP(name) !== 0 || ["localhost", bound.toLowerCase(), self, `${self}.local`].includes(name);
}

/** Whether a request comes from Easel's own page, or from something that isn't a browser page at all. */
function sameOrigin(req: IncomingMessage): boolean {
  const { origin, host } = req.headers;
  return origin === undefined || origin.toLowerCase() === `http://${host}`.toLowerCase();
}

function hostName(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase() || null;
  } catch {
    return null;
  }
}

/** The decoded path and query of a request, or null if they are malformed. */
function parseTarget(target: string | undefined): { path: string; query: URLSearchParams } | null {
  try {
    const url = new URL(`http://local${target ?? "/"}`);
    return { path: decodeURIComponent(url.pathname), query: url.searchParams };
  } catch {
    return null;
  }
}

function handleHttp(req: IncomingMessage, res: ServerResponse, studio: Studio, opts: HubOptions): void {
  const target = parseTarget(req.url);
  if (!target) return reply(res, 400, "bad request");
  if (!trustedHost(req, opts.host)) return reply(res, 403, "forbidden");
  const { path } = target;
  if (path === "/mcp" && opts.mcpHandler) {
    void opts.mcpHandler(req, res).catch((err) => {
      console.error("[easel] /mcp error:", err);
      if (!res.headersSent) reply(res, 500, "mcp handler error");
    });
    return;
  }
  if (path === "/api/reference" && req.method === "POST") {
    if (!sameOrigin(req)) return reply(res, 403, "forbidden");
    if (!opts.references) return replyJson(res, 404, { error: "reference images are not enabled" });
    void handleReferenceUpload(req, res, opts.references);
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") return reply(res, 405, "method not allowed");

  const refMatch = /^\/api\/reference\/([a-f0-9]+)$/i.exec(path);
  if (refMatch) {
    const ref = opts.references?.get(refMatch[1]);
    if (!ref) return reply(res, 404, "not found");
    const buf = Buffer.from(ref.image.data, "base64");
    res.writeHead(200, { "content-type": ref.image.mediaType, "content-length": buf.byteLength, "cache-control": "no-store" });
    return void res.end(buf);
  }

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

function replyJson(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        done = true;
        req.resume();
        reject(new Error(`The reference image is too large (max ${Math.round(maxBytes / (1024 * 1024))} MB).`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks, total));
    });
    req.on("error", (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

async function handleReferenceUpload(req: IncomingMessage, res: ServerResponse, store: ReferenceStore): Promise<void> {
  try {
    const buf = await readRequestBody(req, MAX_REF_BYTES);
    const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
    let entry;
    if (contentType.includes("application/json")) {
      let body: { url?: unknown };
      try {
        body = JSON.parse(buf.toString("utf8")) as { url?: unknown };
      } catch {
        return replyJson(res, 400, { error: "Invalid JSON request body." });
      }
      if (typeof body?.url !== "string" || !body.url.trim()) {
        return replyJson(res, 400, { error: "Please provide an image URL." });
      }
      entry = await fetchReferenceUrl(body.url);
    } else {
      const rawName = Array.isArray(req.headers["x-reference-name"]) ? req.headers["x-reference-name"][0] : req.headers["x-reference-name"];
      let label = "uploaded image";
      if (rawName) {
        try {
          label = decodeURIComponent(rawName);
        } catch {
          label = rawName;
        }
      }
      entry = await normalizeReferenceImage(buf, label);
    }
    const stored = store.put(entry);
    replyJson(res, 200, {
      id: stored.id,
      previewUrl: `/api/reference/${stored.id}`,
      width: stored.image.width,
      height: stored.image.height,
      mediaType: stored.image.mediaType,
      label: stored.label,
    });
  } catch (err) {
    replyJson(res, 400, { error: (err as Error).message || "Could not load reference image." });
  }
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
        const addr = server.address();
        resolve(typeof addr === "object" && addr ? addr.port : p);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(p, host);
    };
    tryPort(port);
  });
}
