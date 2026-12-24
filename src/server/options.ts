// The command line: what each command takes, and turning it into checked settings. Anything
// Easel can't make sense of is a UsageError with one line saying what is wrong, never a guess.

import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { ROOT } from "./root.js";

/** Something on the command line Easel can't use. The message is one line, for the person who typed it. */
export class UsageError extends Error {}

export const USAGE = `Easel: a website where LLMs draw by hand while you watch. See docs/hosting.md.

Usage:
  easel site [options]                              host the website
  easel reset-password <email> [--data-dir <dir>]   give a user a new password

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

export type Command = { command: "help" } | SiteCommand | ResetPasswordCommand;

/** Read the arguments after "easel". Throws a UsageError for anything it can't use. */
export function parseCommand(argv: readonly string[]): Command {
  const [name, ...args] = argv;
  if (name === undefined || name === "help" || name === "--help" || name === "-h") return { command: "help" };
  if (name !== "site" && name !== "reset-password") throw new UsageError(`there is no "${name}" command; use site or reset-password`);
  if (args.includes("--help") || args.includes("-h")) return { command: "help" };

  if (name === "reset-password") {
    const { values, positionals } = read(args, { "data-dir": { type: "string" } }, true);
    if (positionals.length !== 1) throw new UsageError("reset-password takes one email address");
    return { command: "reset-password", email: positionals[0], dataDir: dataDir(values["data-dir"]) };
  }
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

// ---------------------------------------------------------------------- checking values

/** parseArgs, with its complaints turned into one line. */
function read<T extends NonNullable<ParseArgsConfig["options"]>>(args: readonly string[], options: T, allowPositionals = false) {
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

/** A whole number within bounds, or a UsageError naming the option. */
function integer(option: string, given: string | undefined, fallback: number, min: number, max: number): number {
  if (given === undefined) return fallback;
  const n = given.trim() === "" ? NaN : Number(given);
  if (!Number.isFinite(n)) throw new UsageError(`${option} "${given}" is not a number`);
  if (n < min || n > max) throw new UsageError(`${option} ${given} is out of range; use ${min.toLocaleString("en")} to ${max.toLocaleString("en")}`);
  if (!Number.isInteger(n)) throw new UsageError(`${option} ${given} is not a whole number`);
  return n;
}
