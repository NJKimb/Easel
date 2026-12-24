// Serves the viewer and pushes studio events to every open viewer over a WebSocket.
// Bound to 127.0.0.1 unless told otherwise, and then it asks for a key. The socket only accepts viewer controls
// (start, nudge, pause, speed); nothing a browser sends can draw on the canvas.

import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { isIP } from "node:net";
import { hostname } from "node:os";
import { extname, join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { ClientMsg, FeedItem, RunnerChoices, ServerMsg } from "../shared/protocol.js";
import { LAYERS, type LayerName } from "../shared/types.js";
import { isSessionId } from "./archive.js";
import type { StartResult } from "./controls.js";
import { openRaster } from "./ora.js";
import { Playback } from "./playback.js";
import type { Recorder } from "./recorder.js";
import { fetchReferenceUrl, MAX_REF_BYTES, normalizeReferenceImage, type ReferenceStore } from "./reference.js";
import { sameText } from "./same-text.js";
import type { Studio } from "./studio.js";
import { NothingDrawnError, timelapseProblem } from "./timelapse.js";
import { BusyError, Timelapses } from "./timelapses.js";

/** What a hub needs to serve one studio, on whichever server its requests come in. */
export interface DeskOptions {
  viewerDir: string;
  recorder: Recorder;
  references?: ReferenceStore;
  runnerChoices: () => RunnerChoices | null;
  /** Called when a viewer has connected, to look for new models. Calls `heard` whenever runnerChoices may have changed. */
  refreshChoices?: (heard: () => void) => Promise<void>;
  /** Optional local-only Streamable HTTP MCP handler mounted at /mcp. */
  mcpHandler?: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  onClientMessage: (msg: ClientMsg) => StartResult | Promise<StartResult> | void;
  /** The viewers belong to a user of a hosted Easel, who has an account to manage. */
  hosted?: boolean;
}

export interface HubOptions extends DeskOptions {
  host: string;
  port: number;
  /** what a browser has to bring; left out, one is made up if other computers can reach the host */
  accessKey?: string;
}

/** The part of a hub that doesn't mind which server it is on. Whoever calls it has checked where the request comes from. */
export interface Desk {
  /** Answers by itself, whatever happens. Resolves when the work for the request is over, which can be after its sender has gone. */
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** how many viewers are watching */
  viewers(): number;
  /** Look for models again, and tell the viewers if the list or a setup hint has changed. */
  refreshChoices(): void;
  close(): void;
}

export interface Hub {
  url: string;
  /** the address to open in a browser: with the access key, if there is one */
  openUrl: string;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json",
  ".png": "image/png",
  ".gif": "image/gif",
  ".ora": "image/openraster",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
};

/** How many recent look images a viewer gets when it connects (older ones are text only). */
const HELLO_IMAGES = 24;

/** How long to gather news about the models before telling the viewers. */
const CHOICES_PAUSE_MS = 250;

const LOCKED = "This Easel can be reached from other computers, so it needs its key. Open the link it printed when it started, the one with ?key= in it.";

export async function startHub(studio: Studio, opts: HubOptions): Promise<Hub> {
  const desk = createDesk(studio, opts);
  const key = opts.accessKey ?? (isLoopback(opts.host) ? null : randomBytes(24).toString("base64url"));
  // the cookie holds something made from the key, not the key: browsers send it to every port of this computer
  const pass = key && createHash("sha256").update(`easel viewer ${key}`).digest("base64url");
  /** Cookies don't mind the port, so its name says which Easel it is for. */
  const cookieName = () => `easel-access-${port}`;
  const letIn = (req: IncomingMessage) => pass === null || sameText(cookie(req, cookieName()) ?? "", pass);

  const server = createServer((req, res) => {
    const target = parseTarget(req.url);
    if (!target) return reply(res, 400, "bad request");
    if (!trustedHost(req, opts.host)) return reply(res, 403, "forbidden");
    if (req.method !== "GET" && req.method !== "HEAD" && req.url !== "/mcp" && !sameOrigin(req)) return reply(res, 403, "forbidden");
    const given = target.path === "/" ? target.query.get("key") : null;
    if (key !== null && given !== null && sameText(given, key)) {
      res.writeHead(303, { location: "/", "set-cookie": `${cookieName()}=${pass}; Path=/; HttpOnly; SameSite=Lax`, "cache-control": "no-store" });
      return void res.end();
    }
    // /mcp has a token of its own, which the CLIs that Easel starts bring along
    if (target.path !== "/mcp" && !letIn(req)) return reply(res, 401, LOCKED);
    void desk.handle(req, res);
  });
  const port = await listen(server, opts.host, opts.port);
  const name = { "0.0.0.0": "127.0.0.1", "::": "[::1]" }[opts.host] ?? (isIP(opts.host) === 6 ? `[${opts.host}]` : opts.host);
  const url = `http://${name}:${port}`;
  studio.viewerUrl = url;

  server.on("upgrade", (req, socket, head) => {
    if (req.url !== "/ws" || !trustedHost(req, opts.host) || !sameOrigin(req)) return refuseUpgrade(socket, "403 Forbidden");
    if (!letIn(req)) return refuseUpgrade(socket, "401 Unauthorized");
    desk.upgrade(req, socket, head);
  });
  return {
    url,
    openUrl: key === null ? url : `${url}/?key=${encodeURIComponent(key)}`,
    close: () =>
      new Promise((resolve) => {
        desk.close();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

export function refuseUpgrade(socket: Duplex, status: string): void {
  socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
  socket.destroy();
}

/** Serve one studio: the viewer's files, its recordings, and the WebSocket. */
export function createDesk(studio: Studio, opts: DeskOptions): Desk {
  const timelapses = new Timelapses(opts.recorder);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  const clients = new Set<WebSocket>();
  const send = (ws: WebSocket, msg: ServerMsg) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };

  /** The model list each viewer has, so it only hears of one that is different. */
  const listed = new WeakMap<WebSocket, string>();
  const sayHello = (to: Iterable<WebSocket>) => {
    const runner = opts.runnerChoices();
    const list = JSON.stringify(runner);
    const json = JSON.stringify({ ...hello(studio, runner), ...(opts.hosted ? { hosted: true } : {}) });
    for (const ws of to) {
      if (ws.readyState !== ws.OPEN) continue;
      listed.set(ws, list);
      ws.send(json);
    }
  };
  let telling: NodeJS.Timeout | null = null;
  let closed = false;
  /** Pass on a changed model list. The answers come in one by one, so wait a moment for more of them. */
  const tellChoices = () => {
    if (closed) return; // an answer that came too late
    telling ??= setTimeout(() => {
      telling = null;
      const runner = opts.runnerChoices();
      const list = JSON.stringify(runner);
      for (const ws of clients) {
        if (!runner || listed.get(ws) === list) continue;
        listed.set(ws, list);
        send(ws, { type: "choices", runner });
      }
    }, CHOICES_PAUSE_MS);
  };

  // looking for models can take seconds (CLIs have to start), so nobody waits for it
  const refreshChoices = () => {
    opts.refreshChoices?.(tellChoices).catch((err) => console.error("[easel] looking for models failed:", err));
  };

  /** Starting can take a moment (an earlier drawing is rebuilt first), and the form waits for the answer. */
  const replyToStart = async (ws: WebSocket, msg: Extract<ClientMsg, { type: "start" }>) => {
    let res: StartResult | void;
    try {
      res = await opts.onClientMessage(msg);
    } catch (err) {
      console.error("[easel] could not start a drawing:", err);
      res = { ok: false, error: `The drawing could not be started: ${(err as Error).message}` };
    }
    if (res) send(ws, { type: "start_reply", requestId: msg.requestId, ...res });
  };

  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (isClientMsg(parsed)) {
        if (parsed.type === "start") void replyToStart(ws, parsed);
        else void opts.onClientMessage(parsed);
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
    ws.on("close", () => clients.delete(ws));
    ws.on("error", () => clients.delete(ws));
    clients.add(ws); // from here on it gets every event; the hello is a snapshot of now
    sayHello([ws]);
    refreshChoices();
  });

  studio.on((e) => {
    if (!clients.size) return;
    if (e.type === "reset") return sayHello(clients);
    const json = JSON.stringify(e);
    for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(json);
  });

  return {
    handle: async (req, res) => {
      try {
        await handleHttp(req, res, studio, opts, timelapses);
      } catch (err) {
        console.error("[easel] request failed:", req.method, req.url, err);
        if (!res.headersSent) reply(res, 500, "something went wrong");
        else res.destroy();
      }
    },
    upgrade: (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req)),
    viewers: () => clients.size,
    refreshChoices,
    close: () => {
      closed = true;
      if (telling) clearTimeout(telling);
      for (const ws of clients) ws.terminate();
      wss.close();
    },
  };
}

function hello(studio: Studio, runner: RunnerChoices | null): ServerMsg {
  const layers = {} as Record<LayerName, string | null>;
  for (const l of LAYERS) layers[l] = studio.blank ? null : studio.layerDataUrl(l);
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
    stencil: studio.stencilShown(),
    speed: studio.speed,
    elapsed: studio.elapsed(),
    runner,
    viewerUrl: studio.viewerUrl,
  };
}

/** Any slower and a stroke would never end. */
const SLOWEST = 0.1;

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
        (o.referenceId === undefined || (typeof o.referenceId === "string" && o.referenceId.length <= 100 && /^[a-f0-9]+$/i.test(o.referenceId))) &&
        (o.continueFrom === undefined || (typeof o.continueFrom === "string" && isSessionId(o.continueFrom)))
      );
    case "nudge":
      return typeof o.text === "string";
    case "control":
      return o.action === "pause" || o.action === "resume" || o.action === "stop";
    case "speed":
      return typeof o.speed === "number" && (o.speed === 0 || (o.speed >= SLOWEST && o.speed <= 64));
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

/** Whether only this computer can reach a server on that host. */
export function isLoopback(host: string): boolean {
  return host.toLowerCase() === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
}

function cookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, v] = part.trim().split("=", 2);
    if (k === name) return v;
  }
  return undefined;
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
export function parseTarget(target: string | undefined): { path: string; query: URLSearchParams } | null {
  try {
    const url = new URL(`http://local${target ?? "/"}`);
    return { path: decodeURIComponent(url.pathname), query: url.searchParams };
  } catch {
    return null;
  }
}

function handleHttp(req: IncomingMessage, res: ServerResponse, studio: Studio, opts: DeskOptions, timelapses: Timelapses): void | Promise<void> {
  const target = parseTarget(req.url);
  if (!target) return reply(res, 400, "bad request");
  const { path } = target;
  if (path === "/mcp" && opts.mcpHandler) {
    void opts.mcpHandler(req, res).catch((err) => {
      console.error("[easel] /mcp error:", err);
      if (!res.headersSent) reply(res, 500, "mcp handler error");
    });
    return;
  }
  if (path === "/api/reference" && req.method === "POST") {
    if (!opts.references) return replyJson(res, 404, { error: "reference images are not enabled" });
    return handleReferenceUpload(req, res, opts.references);
  }
  const session = /^\/api\/sessions\/([^/]+)$/.exec(path);
  if (session && req.method === "DELETE") {
    return answer(res, async () => {
      const done = await opts.recorder.discard(session[1]);
      if (done.ok) replyJson(res, 200, { ok: true });
      else replyJson(res, { missing: 404, current: 409, failed: 500 }[done.reason], { error: done.error });
    });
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
  if (path === "/api/canvas.ora") {
    return answer(res, async () => {
      const { width, height, paper, layers, status } = studio;
      sendFile(res, await openRaster({ width, height, paper, layers }), `${status.sessionId ?? "easel"}.ora`);
    });
  }
  if (path === "/api/sessions") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    return void res.end(JSON.stringify(opts.recorder.list()));
  }
  const made = /^\/api\/sessions\/([^/]+)\/(timelapse\.gif|layers\.ora)$/.exec(path);
  if (made) return answer(res, () => sendMade(res, made[1], made[2], target.query, opts.recorder, timelapses));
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

/** Files made from a recording when somebody asks for them. */
async function sendMade(res: ServerResponse, id: string, what: string, query: URLSearchParams, recorder: Recorder, timelapses: Timelapses): Promise<void> {
  if (!recorder.find(id)) return reply(res, 404, "not found");
  if (what === "timelapse.gif") {
    const [seconds, width] = ["seconds", "width"].map((k) => (query.has(k) ? Number(query.get(k) || NaN) : undefined));
    const problem = timelapseProblem({ seconds, width });
    if (problem) return reply(res, 400, problem);
    return sendFile(res, await timelapses.get(id, { seconds, width }), `${id}.gif`);
  }
  const playback = await Playback.open(recorder, id);
  if (!playback) return reply(res, 404, "not found");
  await playback.toEnd();
  sendFile(res, await openRaster(playback), `${id}.ora`);
}

/** Send something Easel just made. The name is one of ours, so it needs no quoting. */
function sendFile(res: ServerResponse, data: Buffer, name: string): void {
  const type = MIME[extname(name)] ?? "application/octet-stream";
  res.writeHead(200, { "content-type": type, "content-length": data.byteLength, "content-disposition": `inline; filename="${name}"`, "cache-control": "no-store" });
  res.end(data);
}

/** Run a request that takes a while, and answer it whatever happens. */
function answer(res: ServerResponse, job: () => Promise<void>): Promise<void> {
  return job().catch((err: unknown) => {
    if (res.headersSent) return void res.destroy();
    if (err instanceof NothingDrawnError) return reply(res, 404, err.message);
    if (err instanceof BusyError) return reply(res, 503, err.message);
    console.error("[easel] request failed:", err);
    reply(res, 500, "something went wrong");
  });
}

/** Send a file. Browsers ask for it anew each time, unless the response already says otherwise. */
export function serveFile(res: ServerResponse, file: string): void {
  const type = MIME[extname(file)] ?? "application/octet-stream";
  res.writeHead(200, { "content-type": type, "content-length": statSync(file).size, "cache-control": String(res.getHeader("cache-control") ?? "no-cache") });
  const stream = createReadStream(file);
  stream.on("error", () => res.destroy()); // moved or deleted just now
  stream.pipe(res);
}

export function reply(res: ServerResponse, code: number, text: string): void {
  res.writeHead(code, { "content-type": "text/plain; charset=utf-8" });
  res.end(text);
}

export function replyJson(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

export function readRequestBody(req: IncomingMessage, maxBytes: number, tooLarge = `The reference image is too large (max ${Math.round(maxBytes / (1024 * 1024))} MB).`): Promise<Buffer> {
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
        reject(new Error(tooLarge));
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
