// Drawing on the site with a tool of one's own: Claude Code, Codex, the Antigravity CLI
// or any MCP client connects from the user's computer with the user's connection token, and
// its model draws in the user's room. The tool runs under whatever plan it is signed in to;
// the site never sees that sign-in, and never starts anything on the user's computer.

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { parseColor } from "../../shared/color.js";
import { CANVAS_PRESETS, type CanvasSpec } from "../../shared/types.js";
import { replyJson } from "../http.js";
import { createEaselMcpServer } from "../mcp.js";
import type { PenDriver } from "../pen.js";
import { artistBriefing } from "../prompts.js";
import type { Recorder } from "../recorder.js";
import { VERSION } from "../root.js";
import type { Studio } from "../studio.js";
import type { ToolEnv } from "../tools.js";

/** Clients start a connection for every chat and don't always say goodbye. */
const MAX_CONNECTIONS = 10;
/** A drawing whose tool hasn't called for this long is taken to be left. */
const LEFT_MS = 5 * 60_000;
/** How long after its last call a drawing still takes one of the site's places. */
const BUSY_MS = 60_000;
/** Calls for one drawing, since each may write a picture to the disk. After that there are a few to sign it with. */
const MAX_CALLS = 500;
const SIGNING_CALLS = 10;
/** Connections being made at once, and the size of a request. */
const MAX_GREETINGS = 5;
const MAX_REQUEST = 512 * 1024;
/** Clients give up on a call after a while (Codex after 60 seconds), so the pen hurries before that. */
const HURRY_MS = 35_000;
const PAUSE_MS = 30_000;

const START_FIRST = "Nothing is on the easel for you yet. Call start_drawing first.";
const STOPPED = "The person watching has stopped this drawing. Stop now, and go on only if they ask you to.";
const USED_UP = `That was the last of the ${MAX_CALLS} calls a drawing may take. Call finish to sign it.`;
const REPLACED = "This drawing is over: another one was started on the site. Stop now, and call start_drawing only if the person asks you for a new drawing.";

/** What the tools call themselves when they connect. */
const NAMES: [RegExp, string][] = [
  [/^claude-code/i, "Claude Code"],
  [/^codex/i, "Codex"],
  [/antigravity|^agy/i, "Antigravity"],
  [/^gemini-cli/i, "Gemini CLI"],
];

export function clientName(given: string | undefined): string {
  const name = (given ?? "").replace(/[^\x20-\x7e]/g, "").trim().slice(0, 40);
  return NAMES.find(([pattern]) => pattern.test(name))?.[1] ?? (name || "MCP client");
}

export interface GuestDeps {
  studio: Studio;
  pen: PenDriver;
  recorder: Recorder;
  sheet: CanvasSpec;
  publicUrl: string;
  /** why no drawing can be started now, if none can */
  refusal(): string | null;
  /** why the site has no place for a drawing now, if it has none */
  full(): string | null;
  /** why nothing more of this user's can be kept, if it can't */
  noSpace(): string | null;
  /** the easel is about to be taken: whoever is winding down there lets go first */
  makeRoom(): Promise<void>;
}

interface Connection {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  /** the sheet it draws on; null until it has started one */
  epoch: number | null;
  lastUsed: number;
}

export class Guests {
  private readonly connections = new Map<string, Connection>();
  /** the sheet that was put up for a connected tool, if the last one was */
  private epoch: number | null = null;
  private lastCall = 0;
  /** when each call that is still running began */
  private readonly running = new Set<{ since: number }>();
  private hurrying: NodeJS.Timeout | null = null;
  /** the drawing has given up its place on a full site: it may still be signed, which doesn't win the place back */
  private placeless = false;
  private starting = false;
  private greeting = 0;
  /** calls for the drawing on the easel */
  private calls = 0;
  /** goes up when everybody is disconnected, so that whoever was on the way in notices */
  private round = 0;
  /** when the token was made that the connections came with */
  private since: string | null = null;

  constructor(private readonly deps: GuestDeps) {}

  /** Whether the drawing on the easel is a connected tool's. */
  onEasel(): boolean {
    return this.epoch !== null && this.epoch === this.deps.studio.epoch;
  }

  /** Whether a connected tool is drawing now. */
  atWork(now = Date.now()): boolean {
    if (this.starting) return true;
    if (!this.onEasel() || ["done", "stopped"].includes(this.deps.studio.activity)) return false;
    return this.running.size > 0 || now - this.lastCall < LEFT_MS;
  }

  /** Whether a connected tool takes one of the site's places for drawings. */
  busy(now = Date.now()): boolean {
    return this.atWork(now) && (this.starting || (!this.placeless && (this.running.size > 0 || (now - this.lastCall < BUSY_MS && this.held()))));
  }

  /** Whether a connected tool is about to get the easel. */
  isStarting(): boolean {
    return this.starting;
  }

  /** Whether a connection, other than this one, has the drawing on the easel. */
  private held(except?: Connection): boolean {
    return [...this.connections.values()].some((c) => c !== except && c.epoch === this.deps.studio.epoch);
  }

  /** Whether tools are connected with a token that is not the one made at that time. */
  outdated(since: string | null): boolean {
    return this.connections.size > 0 && this.since !== since;
  }

  /** A request of a user whose token has been checked, and when that was made. */
  async handle(req: IncomingMessage, res: ServerResponse, since: string | null): Promise<void> {
    this.since = since;
    const given = req.headers["mcp-session-id"];
    if (given) {
      const known = this.connections.get(String(given));
      // the client connects anew when it hears this
      if (!known) return replyJson(res, 404, { error: "unknown mcp session" });
      known.lastUsed = Date.now();
      return known.transport.handleRequest(req, res);
    }
    if (req.method !== "POST") return replyJson(res, 400, { error: "missing mcp-session-id" });
    if (this.greeting >= MAX_GREETINGS) return replyJson(res, 429, { error: "too many connections at once" });
    this.greeting++;
    const connection = this.connect();
    try {
      await connection.server.connect(connection.transport);
      await connection.transport.handleRequest(req, res);
    } finally {
      this.greeting--;
      // it was no greeting, or everybody was sent away meanwhile, so nothing will ever come back to it
      const id = connection.transport.sessionId;
      if (!id || !this.connections.has(id)) await connection.server.close();
    }
  }

  /** Send every tool away, and have the one that is drawing put the pen down. */
  async disconnect(): Promise<void> {
    if (this.onEasel() && !["done", "stopped"].includes(this.deps.studio.activity)) this.deps.studio.stop();
    await this.close();
  }

  async close(): Promise<void> {
    this.round++;
    if (this.hurrying) clearInterval(this.hurrying);
    this.hurrying = null;
    const all = [...this.connections.values()];
    this.connections.clear();
    await Promise.allSettled(all.map((c) => c.server.close()));
  }

  // -------------------------------------------------------------- one connection

  private connect(): Connection {
    const { studio, pen } = this.deps;
    // an env of its own: the room's would have the user's API key pay for the review. Without a
    // critic, the artist is asked to review the piece itself
    const env: ToolEnv = { studio, pen, mode: "mcp", imageFormat: "png", glimpses: true, critique: true, pauseLimitMs: PAUSE_MS, refuse: (tool) => this.noSpace(tool) };
    const { round } = this;
    const server = createEaselMcpServer(
      env,
      {
        instructions: `Easel lets you draw by hand on a sheet of paper while a person watches at ${this.deps.publicUrl}. When they ask for a drawing, call start_drawing. It puts up a fresh sheet and tells you how to draw. Then make every mark yourself with the other tools, and call finish when the picture is complete.`,
        refuse: (tool) => this.refuse(connection, tool),
        began: () => {
          studio.setStatus({ turn: studio.status.turn + 1 });
          const call = { since: Date.now() };
          if (this.placeless) studio.reviewed = true; // notes on it would ask for more drawing, so it is signed as it is
          this.began(call);
          return () => this.ended(call);
        },
      },
      VERSION,
    );
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      maxRequestBodySize: MAX_REQUEST,
      onsessioninitialized: (id) => {
        if (round !== this.round) return;
        this.connections.set(id, connection);
        this.dropOldest();
      },
      onsessionclosed: (id) => void this.connections.delete(id),
    });
    const connection: Connection = { server, transport, epoch: null, lastUsed: Date.now() };
    server.registerTool(
      "start_drawing",
      {
        title: "Start a drawing",
        description: "Put a fresh sheet on the easel for a new drawing, and get the briefing on how to draw. Call it once for each drawing the person asks for, before any other tool. An unfinished drawing of yours is kept as it is.",
        inputSchema: {
          request: z.string().min(1).max(4000).describe("what the person asked you to draw, in their words"),
          canvas: z.enum(["landscape", "portrait", "square"]).optional().describe("the shape of the sheet (default landscape)"),
          paper: z.string().max(40).optional().describe("paper color, as #rrggbb or a name such as cream"),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      async (args) => {
        const said = await this.start(connection, args);
        return { content: [{ type: "text" as const, text: said.text }], isError: !said.ok };
      },
    );
    return connection;
  }

  private dropOldest(): void {
    while (this.connections.size > MAX_CONNECTIONS) {
      const [id, oldest] = [...this.connections].reduce((a, b) => (b[1].lastUsed < a[1].lastUsed ? b : a));
      this.connections.delete(id);
      void oldest.server.close().catch(() => undefined);
    }
  }

  /** Why a connection may not touch the paper, if it may not. */
  private refuse(c: Connection, tool: string): string | null {
    const { studio } = this.deps;
    // a drawing that was left alone has given up its place, and needs one to go on; signing it takes none
    if (this.onEasel() && !studio.stopped && !this.busy() && (c.epoch === null || c.epoch === studio.epoch)) {
      const full = this.deps.full();
      if (full && tool !== "finish") return full;
      this.placeless = full !== null;
    }
    // a client that lost its connection comes back with a new one, and may go on with what nobody else holds
    if (c.epoch === null && this.onEasel() && !["done", "stopped"].includes(studio.activity) && !this.held(c)) c.epoch = studio.epoch;
    if (c.epoch === null) return START_FIRST;
    if (c.epoch !== studio.epoch) return REPLACED;
    if (studio.stopped) return STOPPED;
    const noSpace = this.noSpace(tool);
    if (noSpace) return noSpace;
    return this.calls > MAX_CALLS + (tool === "finish" ? SIGNING_CALLS : 0) ? USED_UP : null;
  }

  private noSpace(tool: string): string | null {
    const why = tool === "finish" ? null : this.deps.noSpace();
    return why && `${why} Tell the person, and call finish to sign the drawing as it is.`;
  }

  private async start(c: Connection, o: { request: string; canvas?: keyof typeof CANVAS_PRESETS; paper?: string }): Promise<{ ok: boolean; text: string }> {
    const { studio, recorder, sheet, publicUrl } = this.deps;
    const paper = o.paper === undefined ? sheet.paper : parseColor(o.paper);
    if (!paper) return { ok: false, text: `"${o.paper}" is not a paper color. Use #rrggbb or a name such as cream.` };
    if (c.epoch === studio.epoch && this.running.size) return { ok: false, text: "Another call of yours is still running. Wait for it, then call start_drawing again." };
    if (this.starting || (this.atWork() && c.epoch !== studio.epoch && (this.running.size || this.held(c)))) return { ok: false, text: "Another tool of this person is drawing right now. Let it finish, or ask them to press Stop on the site." };
    const why = this.deps.refusal();
    if (why) return { ok: false, text: why };

    this.starting = true;
    this.placeless = false;
    const { round } = this;
    try {
      await this.deps.makeRoom();
      if (round !== this.round || ![...this.connections.values()].includes(c)) return { ok: false, text: "This connection has been closed." };
      const size = CANVAS_PRESETS[o.canvas ?? "landscape"];
      const model = clientName(c.server.server.getClientVersion()?.name);
      recorder.end();
      const id = recorder.freshId(o.request);
      studio.mode = "mcp";
      studio.reset({ width: size.width, height: size.height, paper }, id);
      studio.setStatus({ model, maxTurns: 0, state: "waiting" });
      recorder.begin({ id, mode: "mcp", prompt: o.request, model, effort: null, canvas: studio.spec });
      studio.addFeed("prompt", o.request);
      this.epoch = c.epoch = studio.epoch;
      this.lastCall = Date.now();
      this.calls = 0;
    } finally {
      this.starting = false;
    }
    return { ok: true, text: `Your sheet is up, and blank. The person can watch you draw at ${publicUrl}\n\n${artistBriefing(studio.width, studio.height, "mcp")}` };
  }

  // -------------------------------------------------------------- calls that take long

  private began(call: { since: number }): void {
    this.lastCall = Date.now();
    this.calls++;
    this.running.add(call);
    this.hurrying ??= setInterval(() => this.hurry(), 1000).unref();
  }

  private ended(call: { since: number }): void {
    this.lastCall = Date.now();
    this.running.delete(call);
    this.hurry();
    if (this.running.size || !this.hurrying) return;
    clearInterval(this.hurrying);
    this.hurrying = null;
  }

  /** Finish the strokes of a long call without showing the pen move, rather than have the client give up on it. */
  private hurry(): void {
    this.deps.studio.hurry = this.onEasel() && [...this.running].some((c) => Date.now() - c.since > HURRY_MS);
  }
}
