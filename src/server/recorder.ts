// Records each session to sessions/<id>/ so it can be replayed as a timelapse:
//   session.json   what was asked, by whom, how it ended, and what it took
//   events.jsonl   every viewer event with its time; images are stored as files
//   files/         every image the model saw, the reference image, and layer snapshots
//   final.png      the picture as it stands, saved now and then and when the drawing ends
//
// Reading recordings back is in archive.ts.

import { appendFileSync, closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { BRUSH_GENERATION } from "../shared/generations.js";
import type { ActivityState, SessionMeta } from "../shared/protocol.js";
import { Archive, IN_PROGRESS, isBusy, type ArchiveOptions } from "./archive.js";
import type { Studio, StudioEvent } from "./studio.js";

export type { SessionMeta };

/** What is known about a drawing when its recording begins. */
export type NewSession = Pick<SessionMeta, "id" | "mode" | "prompt" | "model" | "effort" | "canvas" | "continuedFrom">;

/** How often a drawing in progress is saved, so a crash loses little of how it stood. */
const AUTOSAVE_MS = 15_000;
/** The runner has let go of the drawing, at least for now. */
const RESTING: readonly ActivityState[] = ["waiting", "stopped", "error"];

export class Recorder extends Archive {
  private meta: SessionMeta | null = null;
  private dir = "";
  private fileCount = 0;
  private stencilFiles = new Map<number, string>();
  /** runs out when the picture has gone unsaved for long enough */
  private timer: NodeJS.Timeout | null = null;
  /** counts saves of the picture, so a slow one can't overwrite a newer one */
  private saves = 0;
  private resting = false;

  private closed = false;

  constructor(
    private readonly studio: Studio,
    root: string,
    options?: ArchiveOptions,
  ) {
    super(root, options);
    studio.on((e) => this.onEvent(e));
  }

  override get current(): SessionMeta | null {
    return this.meta;
  }

  static newId(label: string): string {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    const slug = label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 40)
      .replace(/^-+|-+$/g, "");
    return slug ? `${stamp}-${slug}` : stamp;
  }

  /**
   * An id no recording has yet, with its folder made so that nobody else takes it: two drawings
   * of the same thing can begin within one second, also in two Easels.
   */
  freshId(label: string): string {
    if (this.closed) throw new Error("this easel has been cleared away");
    const id = Recorder.newId(label);
    mkdirSync(this.root, { recursive: true });
    for (let n = 1; ; n++) {
      const unique = n === 1 ? id : `${id}-${n}`;
      try {
        mkdirSync(join(this.root, unique));
        return unique;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }
  }

  /** Start recording into a new folder. Call right after studio.reset(). */
  begin(meta: NewSession): void {
    this.end();
    this.meta = {
      ...meta,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      title: null,
      statement: null,
      marks: 0,
      turns: 0,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      elapsedMs: 0,
      reference: null,
      continuedFrom: meta.continuedFrom ?? null,
      brushes: BRUSH_GENERATION,
    };
    this.dir = join(this.root, meta.id);
    this.fileCount = 0;
    this.stencilFiles.clear();
    this.settleTimer();
    this.resting = false;
    mkdirSync(join(this.dir, "files"), { recursive: true });
    writeFileSync(join(this.dir, "events.jsonl"), "");
    writeFileSync(join(this.dir, IN_PROGRESS), String(process.pid));
    this.saveMeta();
  }

  /** Finish the current recording, saving the final picture. */
  end(): void {
    if (!this.meta) return;
    this.saveFinal();
    rmSync(join(this.dir, IN_PROGRESS), { force: true });
    this.meta = null;
  }

  /** Finish, and never record again: the folder may be about to go. */
  close(): void {
    this.end();
    this.closed = true;
  }

  saveFinal(): void {
    if (!this.meta) return;
    this.saves++;
    this.settleTimer();
    try {
      writeWhole(join(this.dir, "final.png"), this.studio.view().encodeSync("png"));
    } catch (err) {
      console.error("[easel] could not save the final picture:", err);
    }
    this.meta.marks = this.studio.marks.length;
    this.saveMeta();
  }

  /** Save the picture as it stands without holding up the pen: it is encoded on another thread. */
  private async autosave(): Promise<void> {
    if (!this.meta) return;
    const { dir } = this;
    const save = ++this.saves;
    this.settleTimer();
    this.meta.marks = this.studio.marks.length;
    this.saveMeta();
    try {
      const png = await this.studio.view().encode("png");
      if (this.saves === save) writeWhole(join(dir, "final.png"), png);
    } catch (err) {
      console.error("[easel] could not save the picture so far:", err);
    }
  }

  /** The picture is being saved: nothing is waiting to be. */
  private settleTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private saveMeta(): void {
    if (!this.meta) return;
    try {
      writeWhole(join(this.dir, "session.json"), JSON.stringify(this.meta, null, 2));
    } catch (err) {
      console.error("[easel] could not save session.json:", err);
    }
  }

  private onEvent(e: StudioEvent): void {
    if (!this.meta || e.type === "reset") return;
    const t = this.studio.elapsed();
    let rec: Record<string, unknown> = e;
    try {
      if (e.type === "feed" && e.item.image?.startsWith("data:")) {
        const image = this.saveDataUrl(e.item.image);
        rec = { ...e, item: { ...e.item, image } };
        if (e.item.kind === "prompt" && !image.startsWith("data:")) {
          this.meta.reference = image;
          this.saveMeta();
        }
      } else if (e.type === "layer_snapshot") {
        rec = { ...e, png: this.saveDataUrl(e.png) };
      } else if (e.type === "stencil") {
        // the same mask may come out again later: it is one file
        const url = this.stencilFiles.get(e.id) ?? this.saveDataUrl(e.png);
        this.stencilFiles.set(e.id, url);
        rec = { ...e, png: url };
      }
      appendFileSync(join(this.dir, "events.jsonl"), JSON.stringify({ t, ...rec }) + "\n");
    } catch (err) {
      console.error("[easel] could not record an event:", err);
    }

    if (e.type !== "speed") this.meta.elapsedMs = t;
    if (e.type !== "speed" && e.type !== "pen") this.timer ??= setTimeout(() => void this.autosave(), AUTOSAVE_MS).unref();
    if (e.type === "status") {
      const { marks, turn, tokens, state } = e.status;
      Object.assign(this.meta, { marks, turns: turn, tokens });
      const rested = this.resting;
      this.resting = RESTING.includes(state);
      // MCP clients rest after every call, so for them only the clock counts
      if (this.resting && !rested && this.studio.mode === "runner") void this.autosave();
    } else if (e.type === "finished") {
      this.meta.title = e.title;
      this.meta.statement = e.statement;
      this.meta.finishedAt = new Date().toISOString();
      this.saveFinal();
    }
  }

  /** Write a data URL to files/ and return the URL the viewer can load it from. */
  private saveDataUrl(url: string): string {
    const m = /^data:image\/(\w+);base64,(.*)$/s.exec(url);
    if (!m || !this.meta) return url;
    const ext = m[1] === "jpeg" ? "jpg" : m[1];
    const name = `${String(++this.fileCount).padStart(5, "0")}.${ext}`;
    writeFileSync(join(this.dir, "files", name), Buffer.from(m[2], "base64"));
    return `/api/sessions/${encodeURIComponent(this.meta.id)}/files/${name}`;
  }
}

/**
 * Replace a file in one step: whoever reads it, and whatever goes wrong halfway, there is
 * always one whole version on disk.
 */
function writeWhole(file: string, data: string | Uint8Array): void {
  const tmp = `${file}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    const bytes = typeof data === "string" ? Buffer.from(data) : data;
    for (let at = 0; at < bytes.byteLength; ) at += writeSync(fd, bytes, at);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  for (let attempt = 1; ; attempt++) {
    try {
      return renameSync(tmp, file);
    } catch (err) {
      // on Windows, a virus scanner or a reader can hold the old file for a moment
      if (!isBusy(err) || attempt >= 8) {
        rmSync(tmp, { force: true });
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * attempt);
    }
  }
}
