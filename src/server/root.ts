// The Easel folder and version, and a line for the server's log.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The Easel folder: where package.json and the built viewer are. */
export const ROOT = findRoot(dirname(fileURLToPath(import.meta.url)));
export const VERSION = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;

export const log = (...a: unknown[]) => console.error("[easel]", ...a);

function findRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, "package.json"))) return dir;
    dir = dirname(dir);
  }
  return process.cwd();
}
