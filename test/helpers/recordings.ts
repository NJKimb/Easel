import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Give the only user of a site an earlier recording that takes up all but the last few KB of 1 MB. */
export function nearlyFill(dataDir: string): void {
  const [user] = readdirSync(join(dataDir, "users"));
  const earlier = join(dataDir, "users", user, "sessions", "2026-01-01-earlier");
  mkdirSync(earlier);
  writeFileSync(join(earlier, "events.jsonl"), Buffer.alloc(1024 * 1024 - 4000));
}
