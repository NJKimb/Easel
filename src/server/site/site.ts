// Easel as a website: people sign in, link API keys of their own, and each draws in a room of
// their own (rooms.ts). This is the front door. It looks at where every request comes from and
// who sent it before anything else gets to see it.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import type { AccountInfo } from "../../shared/account.js";
import { parseTarget, readRequestBody, refuseUpgrade, reply, replyJson, serveFile } from "../http.js";
import { LINKABLE, type Linkable, type Providers } from "../providers/index.js";
import { AccountError, Accounts, EMAIL_LENGTH, SESSION_DAYS, type User } from "./accounts.js";
import { Limiter, network } from "./limits.js";
import { checkKey, SERVICES } from "./links.js";
import { Rooms } from "./rooms.js";
import { Vault } from "./vault.js";
import { sameText } from "../same-text.js";

export interface SiteOptions {
  host: string;
  port: number;
  /** the address people type, such as https://easel.example.com */
  publicUrl: URL;
  dataDir: string;
  viewerDir: string;
  secret: Buffer;
  /** what new users must know to sign up; null lets anybody in */
  signupCode: string | null;
  /** how many proxies in front add an address to X-Forwarded-For; 0 if visitors connect directly */
  proxyHops: number;
  maxDrawing: number;
  maxRecordings: number;
  maxStorageMb: number;
  /** stand-ins for tests */
  providers?: (user: User) => Providers;
  checkKey?: typeof checkKey;
}

export interface Site {
  /** where it listens, which is not the public address when there is a proxy */
  url: string;
  close(): Promise<void>;
}

const MAX_BODY = 8 * 1024;
const TIDY_MS = 60_000;
/** How long a viewer may stay open after its sign-in was ended by `easel reset-password`. */
const HANG_UP_MS = 5000;
const WINDOW_MS = 15 * 60_000;
/** Tries at a password or a sign-up in that time: for one address on one account, for one address, and for one account. */
const TRIES = { pair: 10, address: 40, account: 100 };
/** Keys a user may have checked in that time. */
const KEY_CHECKS = 20;
/** Requests from a user's own tools in that time. */
const TOOL_REQUESTS = 3000;
/** Viewers a user may have open. */
const VIEWERS = 10;
/** Pictures and files that take work to make or take in: for a user in that time, and at once. */
const HEAVY = { path: /^\/api\/(reference|canvas\.(png|ora)|sessions\/[^/]+\/(timelapse\.gif|layers\.ora))$/, tries: 100, atOnce: 3 };
/** What people may load before they sign in. */
const PUBLIC_FILES = ["/login.js", "/styles.css"];

/** Where the accounts are in a data folder. */
export const accountsFile = (dataDir: string) => join(dataDir, "easel.db");

export async function startSite(opts: SiteOptions): Promise<Site> {
  mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 });
  const accounts = new Accounts(accountsFile(opts.dataDir), new Vault(opts.secret));
  const rooms = new Rooms(accounts, {
    viewerDir: opts.viewerDir,
    usersDir: join(opts.dataDir, "users"),
    publicUrl: opts.publicUrl.origin,
    maxDrawing: opts.maxDrawing,
    maxRecordings: opts.maxRecordings,
    maxStorageMb: opts.maxStorageMb,
    providers: opts.providers,
  });
  const limiter = new Limiter(WINDOW_MS);
  const headers = securityHeaders(opts);
  const secure = opts.publicUrl.protocol === "https:";
  // a __Host- cookie can only be set by this very host over https, not by a neighbouring subdomain
  const cookieName = secure ? "__Host-easel" : "easel";
  /** the open viewers of each sign-in, so that signing out closes them */
  const sockets = new Map<string, Set<Duplex>>();
  /** how many heavy things are being made for each user */
  const making = new Map<string, number>();

  const cookie = (token: string, seconds: number) => `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${secure ? "; Secure" : ""}`;
  const tokenOf = (req: IncomingMessage): string | null => {
    for (const part of (req.headers.cookie ?? "").split(";")) {
      const [name, value] = part.trim().split("=", 2);
      if (name === cookieName && value) return value;
    }
    return null;
  };
  const signIn = (res: ServerResponse, user: User) => {
    res.setHeader("set-cookie", cookie(accounts.openSession(user.id), SESSION_DAYS * 86_400));
    replyJson(res, 200, { ok: true });
  };

  /** Close the viewers of sign-ins that are over, however they ended. */
  const hangUp = () => {
    for (const [token, open] of sockets) if (!accounts.whoIs(token)) for (const s of open) s.destroy();
  };

  const visitor = (req: IncomingMessage): string => {
    // only the entries our own proxies added can be believed; anything before them the visitor made up
    const forwarded = opts.proxyHops ? String(req.headers["x-forwarded-for"] ?? "").split(",").at(-opts.proxyHops)?.trim() : "";
    return network(forwarded || req.socket.remoteAddress || "?");
  };
  /** Count a try at an account's password. Throws when there have been too many. */
  const countTry = (req: IncomingMessage, account: string) => {
    const from = visitor(req);
    // in this order, and no further than the first no: whoever is out of tries must not use up the account's as well
    const ok = limiter.allow(`address ${from}`, TRIES.address) && limiter.allow(`pair ${from} ${account}`, TRIES.pair) && limiter.allow(`account ${account}`, TRIES.account);
    if (!ok) throw new Refusal(429, "Too many tries. Wait a quarter of an hour and try again.");
  };
  const forgive = (req: IncomingMessage, account: string) => limiter.forget(`pair ${visitor(req)} ${account}`);

  // -------------------------------------------------------------- signing in and up

  const signedOut = async (req: IncomingMessage, res: ServerResponse, path: string): Promise<void> => {
    if (req.method === "POST" && (path === "/auth/login" || path === "/auth/signup")) {
      const body = await jsonBody(req);
      const [email, password] = [text(body, "email"), text(body, "password")];
      const account = email.trim().toLowerCase();
      if (account.length > EMAIL_LENGTH) throw new Refusal(400, "Enter a valid email address.");
      countTry(req, account);
      if (path === "/auth/signup") {
        if (opts.signupCode !== null && !sameText(text(body, "code").trim(), opts.signupCode)) throw new Refusal(403, "That invite code is not right.");
        return signIn(res, await accounts.signUp(email, password));
      }
      const user = await accounts.check(email, password);
      if (!user) throw new Refusal(401, "That email and password don't match an account.");
      forgive(req, account);
      return signIn(res, user);
    }
    if (path === "/auth/options" && req.method === "GET") return replyJson(res, 200, { needsCode: opts.signupCode !== null });
    if (path === "/" && (req.method === "GET" || req.method === "HEAD")) return serveFile(res, join(opts.viewerDir, "login.html"));
    replyJson(res, 401, { error: "Sign in first." });
  };

  // -------------------------------------------------------------- the account

  const account = async (req: IncomingMessage, res: ServerResponse, path: string, user: User): Promise<void> => {
    const { method } = req;
    if (path === "/api/account" && method === "GET") {
      const links = new Map(accounts.links(user.id).map((l) => [l.provider, l]));
      const info: AccountInfo = {
        email: user.email,
        mcpUrl: `${origin}/mcp`,
        toolsSince: accounts.toolTokenSince(user.id),
        services: LINKABLE.map((id) => ({ id, label: SERVICES[id].label, keysPage: SERVICES[id].keysPage, ending: links.get(id)?.ending ?? null, linkedAt: links.get(id)?.linkedAt ?? null })),
      };
      return replyJson(res, 200, info);
    }
    const linked = /^\/api\/account\/keys\/([a-z]+)$/.exec(path);
    const provider = LINKABLE.find((p) => p === linked?.[1]);
    if (provider && method === "PUT") {
      if (!limiter.allow(`keys ${user.id}`, KEY_CHECKS)) throw new Refusal(429, "Too many keys in a short time. Wait a quarter of an hour and try again.");
      const key = await (opts.checkKey ?? checkKey)(provider, text(await jsonBody(req), "key"));
      accounts.link(user.id, provider, key);
      rooms.peek(user.id)?.desk.refreshChoices();
      return replyJson(res, 200, { ok: true });
    }
    if (provider && method === "DELETE") {
      accounts.unlink(user.id, provider);
      rooms.peek(user.id)?.desk.refreshChoices();
      return replyJson(res, 200, { ok: true });
    }
    if (path === "/api/account/tools" && (method === "POST" || method === "DELETE")) {
      const token = method === "POST" ? accounts.newToolToken(user.id) : null;
      if (!token) accounts.dropToolToken(user.id);
      await rooms.peek(user.id)?.guests.disconnect(); // whatever is connected used the old one
      return replyJson(res, 200, token ? { token } : { ok: true });
    }
    /** Changing the password and deleting the account ask for the password again. */
    const confirm = async (password: string) => {
      countTry(req, user.email);
      if (!(await accounts.check(user.email, password))) throw new Refusal(403, "That is not your current password.");
      forgive(req, user.email);
    };
    if (path === "/api/account/password" && method === "POST") {
      const body = await jsonBody(req);
      await confirm(text(body, "current"));
      await accounts.setPassword(user.id, text(body, "next"));
      await rooms.peek(user.id)?.guests.disconnect();
      hangUp();
      return signIn(res, user); // everybody is signed out, but whoever changed it may stay
    }
    if (path === "/api/account/delete" && method === "POST") {
      await confirm(text(await jsonBody(req), "password"));
      accounts.remove(user.id);
      hangUp();
      await rooms.erase(user.id);
      res.setHeader("set-cookie", cookie("", 0));
      return replyJson(res, 200, { ok: true });
    }
    replyJson(res, 404, { error: "There is no such thing here." });
  };

  // -------------------------------------------------------------- the users' own tools

  /** Requests of Claude Code, Codex and the like. They come with a token and never with a cookie. */
  const tools = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // a browser says where a request comes from, and no page has any business here
    if (req.headers.origin !== undefined && req.headers.origin !== origin) return replyJson(res, 403, { error: "forbidden" });
    const token = /^Bearer (\S{1,200})$/i.exec(req.headers.authorization ?? "")?.[1];
    const user = token ? accounts.whoseTool(token) : null;
    if (!user) return replyJson(res, 401, { error: `This connection token is missing or no longer works. Make a new one at ${origin} under Account.` });
    if (!limiter.allow(`tools ${user.id}`, TOOL_REQUESTS)) return replyJson(res, 429, { error: "Too many requests. Wait a quarter of an hour." });
    await rooms.for(user).guests.handle(req, res, accounts.toolTokenSince(user.id));
  };

  // -------------------------------------------------------------- the front door

  const host = opts.publicUrl.host.toLowerCase();
  const { origin } = opts.publicUrl;
  const ours = (req: IncomingMessage) => req.headers.host?.toLowerCase() === host;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = parseTarget(req.url)?.path;
    if (path === undefined) return reply(res, 400, "bad request");
    if (path === "/healthz") return reply(res, 200, "ok"); // the hosting service asks by its own name
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    if (!ours(req)) return reply(res, 403, "forbidden");
    if (path === "/mcp") return tools(req, res);
    // another site can make a browser send a request here with its cookie, but not with our origin
    if (req.method !== "GET" && req.method !== "HEAD" && req.headers.origin !== origin) return replyJson(res, 403, { error: "forbidden" });
    if (PUBLIC_FILES.includes(path) && req.method === "GET") return serveFile(res, join(opts.viewerDir, path));

    // what follows depends on who asks, and is for them alone
    res.setHeader("vary", "cookie");
    res.setHeader("cache-control", "private, no-store");
    const token = tokenOf(req);
    if (path === "/auth/logout" && req.method === "POST") {
      if (token && accounts.whoIs(token)) {
        accounts.closeSession(token);
        for (const s of sockets.get(token) ?? []) s.destroy();
      }
      res.setHeader("set-cookie", cookie("", 0));
      return replyJson(res, 200, { ok: true });
    }
    const user = token ? accounts.whoIs(token) : null;
    if (!user || path.startsWith("/auth/")) return signedOut(req, res, path);
    if (path === "/api/account" || path.startsWith("/api/account/")) return account(req, res, path, user);
    if (HEAVY.path.test(path)) {
      const now = making.get(user.id) ?? 0;
      if (now >= HEAVY.atOnce || !limiter.allow(`heavy ${user.id}`, HEAVY.tries)) throw new Refusal(429, "That was a lot at once. Try again in a while.");
      making.set(user.id, now + 1);
      // until the work is done: whoever hangs up doesn't stop it
      return rooms.for(user).desk.handle(req, res).finally(() => {
        const left = making.get(user.id)! - 1;
        if (left) making.set(user.id, left);
        else making.delete(user.id);
      });
    }
    await rooms.for(user).desk.handle(req, res);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (res.headersSent) return void res.destroy();
      if (err instanceof Refusal) return replyJson(res, err.status, { error: err.message });
      if (err instanceof AccountError) return replyJson(res, 400, { error: err.message });
      console.error("[easel] request failed:", req.method, parseTarget(req.url)?.path, err);
      replyJson(res, 500, { error: "Something went wrong. Try again in a moment." });
    });
  });
  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (req.url !== "/ws" || !ours(req) || req.headers.origin !== origin) return refuseUpgrade(socket, "403 Forbidden");
    const token = tokenOf(req);
    const user = token ? accounts.whoIs(token) : null;
    if (!token || !user) return refuseUpgrade(socket, "401 Unauthorized");
    const { desk } = rooms.for(user);
    if (desk.viewers() >= VIEWERS) return refuseUpgrade(socket, "429 Too Many Requests");
    const open = sockets.get(token) ?? new Set();
    sockets.set(token, open.add(socket));
    socket.on("close", () => {
      open.delete(socket);
      if (!open.size && sockets.get(token) === open) sockets.delete(token);
    });
    desk.upgrade(req, socket, head);
  };
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    // nothing catches what is thrown here, and it would take everybody's drawings down
    try {
      upgrade(req, socket, head);
    } catch (err) {
      console.error("[easel] opening a viewer failed:", err);
      refuseUpgrade(socket, "500 Internal Server Error");
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => {
      server.off("error", reject);
      resolve();
    });
  }).catch((err: unknown) => {
    accounts.close();
    throw err;
  });
  // sign-ins also end without this server hearing of it: they run out, or `easel reset-password` ends them
  const every = (ms: number, job: () => void) =>
    setInterval(() => {
      try {
        job();
      } catch (err) {
        console.error("[easel] tidying up failed:", err);
      }
    }, ms).unref();
  const chores = [every(HANG_UP_MS, () => (hangUp(), rooms.checkGuests())), every(TIDY_MS, () => rooms.tidy())];

  const bound = server.address();
  return {
    url: `http://${opts.host}:${typeof bound === "object" && bound ? bound.port : opts.port}`,
    close: async () => {
      chores.forEach(clearInterval);
      const closed = new Promise<void>((r) => server.close(() => r()));
      await rooms.close();
      server.closeAllConnections();
      await closed;
      accounts.close();
    },
  };
}

/** A request that is turned down, with the reason for the person. */
class Refusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function jsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  try {
    const body: unknown = JSON.parse((await readRequestBody(req, MAX_BODY, "too large")).toString("utf8"));
    if (body && typeof body === "object") return body as Record<string, unknown>;
  } catch {
    /* said below */
  }
  throw new Refusal(400, "That request could not be read.");
}

function text(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (typeof value !== "string") throw new Refusal(400, `"${name}" is missing.`);
  return value;
}

/** Headers for every answer. The pages may only run their own scripts and talk to this site. */
function securityHeaders({ viewerDir, publicUrl }: SiteOptions): Record<string, string> {
  const inline = new Set<string>();
  for (const page of ["index.html", "login.html"]) {
    const file = join(viewerDir, page);
    if (!existsSync(file)) continue;
    for (const [, script] of readFileSync(file, "utf8").matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      // browsers read line ends as \n, whatever the file has
      inline.add(`'sha256-${createHash("sha256").update(script.replace(/\r\n?/g, "\n")).digest("base64")}'`);
    }
  }
  const socket = `${publicUrl.protocol === "https:" ? "wss" : "ws"}://${publicUrl.host}`;
  return {
    "content-security-policy": [
      "default-src 'none'",
      `script-src 'self' ${[...inline].join(" ")}`.trim(),
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "media-src 'self' data: blob:",
      `connect-src 'self' data: blob: ${socket}`,
      "form-action 'self'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
    ].join("; "),
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
    "cross-origin-opener-policy": "same-origin",
    ...(publicUrl.protocol === "https:" ? { "strict-transport-security": "max-age=31536000" } : {}),
  };
}
