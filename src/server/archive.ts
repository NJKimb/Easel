// The recordings on disk: listing them, finding their files, and moving one to the trash. The
// recorder adds to it; the viewer's gallery and the command line read from it.
//
// Deleted recordings go to sessions/.trash/, not away, except on a hosted Easel.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { SessionMeta } from "../shared/protocol.js";

const TRASH = ".trash";
/** In a recording's folder while it is being written: the process that writes it. Several Easels can share the recordings. */
export const IN_PROGRESS = "in-progress";
/** A folder name Easel could have made: no path separators, no dot at either end (so not "..", nor .trash). */
const SESSION_ID = /^[\w-](?:[\w.-]{0,198}[\w-])?$/;
const SESSION_FILE = /^(?:session\.json|events\.jsonl|final\.png|files\/[\w-][\w.-]*)$/;

export const isSessionId = (id: string) => SESSION_ID.test(id);

export interface ArchiveOptions {
  /** false erases a deleted recording instead of keeping it in .trash, where its owner couldn't get at it */
  keepTrash?: boolean;
  /** how many bytes all the recordings together may take; left out, there is no limit */
  maxBytes?: number;
}

export class Archive {
  /** session.json files already read, and the file time and size they were read at */
  private readonly known = new Map<string, { stamp: string; meta: SessionMeta | null }>();
  /** sizes that had to be measured: of recordings that don't say, or that were cut short */
  private readonly measured = new Map<string, number>();

  constructor(
    readonly root: string,
    protected readonly options: ArchiveOptions = {},
  ) {}

  /** The recording being written right now, if any. */
  get current(): SessionMeta | null {
    return null;
  }

  /** Every recording, newest first. Only files that changed since the last call are read again. */
  list(): SessionMeta[] {
    if (!existsSync(this.root)) return [];
    const out: SessionMeta[] = [];
    const seen = new Set<string>();
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      const id = entry.name;
      if (!isSessionId(id)) continue; // .trash, and whatever else isn't ours
      seen.add(id);
      const meta = this.readMeta(id);
      if (meta) out.push(meta);
    }
    for (const id of this.known.keys()) if (!seen.has(id)) this.known.delete(id);
    return out.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
  }

  /** What the recordings take on the disk, in bytes, leaving out the one that is being written. */
  storedBytes(): number {
    if (!existsSync(this.root)) return 0;
    let total = 0;
    const seen = new Set<string>();
    for (const id of readdirSync(this.root)) {
      if (!isSessionId(id) || id === this.current?.id) continue;
      seen.add(id);
      // one that wasn't ended properly has grown since it was last saved
      const said = existsSync(join(this.root, id, IN_PROGRESS)) ? undefined : this.readMeta(id)?.bytes;
      if (typeof said === "number") {
        total += said;
        continue;
      }
      let size = this.measured.get(id);
      if (size === undefined) this.measured.set(id, (size = folderBytes(join(this.root, id))));
      total += size;
    }
    for (const id of this.measured.keys()) if (!seen.has(id)) this.measured.delete(id);
    return total;
  }

  /** One recording's session.json, or null if there is no such recording. */
  find(id: string): SessionMeta | null {
    return isSessionId(id) ? this.readMeta(id) : null;
  }

  private readMeta(id: string): SessionMeta | null {
    if (this.current?.id === id) return { ...this.current }; // the file is only written now and then
    const file = join(this.root, id, "session.json");
    let stamp: string;
    try {
      const st = statSync(file);
      stamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      return null; // not a recording
    }
    const known = this.known.get(id);
    if (known?.stamp === stamp) return known.meta;
    let meta: SessionMeta | null = null;
    try {
      meta = checkMeta(id, JSON.parse(readFileSync(file, "utf8")));
    } catch {
      /* skip unreadable sessions */
    }
    this.known.set(id, { stamp, meta });
    return meta;
  }

  /** Resolve a file inside a session folder, refusing anything that escapes it. */
  sessionFile(id: string, rel: string): string | null {
    if (!isSessionId(id) || !SESSION_FILE.test(rel)) return null;
    const f = join(this.root, id, rel);
    return existsSync(f) ? f : null;
  }

  /** Whether a process that is still running has this recording open. */
  private inProgress(id: string): boolean {
    try {
      const pid = Number(readFileSync(join(this.root, id, IN_PROGRESS), "utf8"));
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
      process.kill(pid, 0); // only asks whether it is there
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "EPERM"; // it is there, and somebody else's
    }
  }

  /** Erase what is in .trash, along with anything that could not be erased before. */
  private async emptyTrash(trash: string): Promise<void> {
    for (const name of readdirSync(trash)) {
      await retrying(() => rm(join(trash, name), { recursive: true, force: true })).catch((err: unknown) => console.error("[easel] could not erase a recording yet:", err));
    }
  }

  /** Move a recording to .trash. The one on the easel can't go: it is still being written. */
  async discard(id: string): Promise<{ ok: true } | { ok: false; reason: "missing" | "current" | "failed"; error: string }> {
    // match the folder's exact name: Windows would also open it under other spellings
    if (!isSessionId(id) || !existsSync(this.root) || !readdirSync(this.root).includes(id)) return { ok: false, reason: "missing", error: "There is no such recording." };
    if (id === this.current?.id) return { ok: false, reason: "current", error: "That drawing is still on the easel. Start another one first, then delete it." };
    if (this.inProgress(id)) return { ok: false, reason: "current", error: "Another Easel is still working on that drawing. Stop it there first, then delete it." };
    const trash = join(this.root, TRASH);
    try {
      mkdirSync(trash, { recursive: true });
      let to = join(trash, id);
      for (let n = 2; existsSync(to); n++) to = join(trash, `${id}-${n}`);
      // Windows won't move a folder while one of its files is still being sent to a viewer
      await retrying(() => rename(join(this.root, id), to));
      this.known.delete(id);
      if (this.options.keepTrash === false) await this.emptyTrash(trash);
      return { ok: true };
    } catch (err) {
      console.error("[easel] could not move a recording to .trash:", err);
      return { ok: false, reason: "failed", error: `Could not move it to the trash: ${(err as Error).message}` };
    }
  }
}

/** The files in a folder and the folders in it. */
function folderBytes(dir: string): number {
  let total = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      total += entry.isDirectory() ? folderBytes(path) : statSync(path).size;
    }
  } catch {
    /* it is being deleted */
  }
  return total;
}

/** A session.json as the rest of Easel expects it, or null if it isn't one. The folder's name is the id. */
function checkMeta(id: string, raw: unknown): SessionMeta | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as SessionMeta;
  const { canvas } = m;
  if (typeof m.startedAt !== "string" || !canvas || !(canvas.width > 0) || !(canvas.height > 0) || typeof canvas.paper !== "string") return null;
  return { ...m, id };
}

const BUSY = ["EPERM", "EACCES", "EBUSY"];
/** On Windows, a virus scanner or a reader can hold a file for a moment. */
export const isBusy = (err: unknown) => BUSY.includes((err as NodeJS.ErrnoException).code ?? "");

async function retrying<T>(job: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await job();
    } catch (err) {
      if (!isBusy(err) || attempt >= 8) throw err;
      await new Promise((r) => setTimeout(r, 40 * attempt));
    }
  }
}
