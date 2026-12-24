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
/** Past the limit there is still room for the last words of a drawing. After that nothing more is written down. */
const LAST_WORDS_BYTES = 4 * 1024 * 1024;
/** How long to go by the last count of what is on the disk, when nothing is known to have changed. */
const RECOUNT_MS = 5000;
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

  /** bytes in events.jsonl and files/, and in final.png */
  private written = 0;
  private pictureBytes = 0;
  private toldFull = false;
  /** what the other recordings take, and when that was counted */
  private others = 0;
  private countedAt = -Infinity;

  constructor(
    private readonly studio: Studio,
    root: string,
    options?: ArchiveOptions,
    private readonly on: {
      /** the recordings have reached the limit in the options; called once for each drawing */
      full?: () => void;
      /** the drawing on the easel is to be deleted: take it down, and end() its recording. False if it has to stay. */
      takeDown?: () => Promise<boolean>;
    } = {},
  ) {
    super(root, options);
    studio.on((e) => this.onEvent(e));
  }

  override get current(): SessionMeta | null {
    return this.meta;
  }

  /** Whether the recordings have reached the limit. Looks again at what is on the disk: some may have been deleted. */
  isFull(): boolean {
    const { maxBytes } = this.options;
    if (maxBytes === undefined) return false;
    // while one is being recorded the others don't grow
    if (!this.meta || this.usedBytes() >= maxBytes) this.count();
    const full = this.usedBytes() >= maxBytes;
    if (!full) this.toldFull = false;
    return full;
  }

  /** Count what the others take. They don't grow, so a recent count will do. */
  private count(): void {
    if (this.options.maxBytes === undefined || performance.now() - this.countedAt < RECOUNT_MS) return;
    this.others = this.storedBytes();
    this.countedAt = performance.now();
  }

  override async discard(id: string): ReturnType<Archive["discard"]> {
    if (id === this.meta?.id) await this.on.takeDown?.();
    const done = await super.discard(id);
    this.countedAt = -Infinity;
    if (this.meta) this.count();
    return done;
  }

  private usedBytes(): number {
    return this.others + (this.meta ? this.written + this.pictureBytes : 0);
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
   * of the same thing can begin within one second.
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
    this.written = this.pictureBytes = 0;
    this.toldFull = false;
    this.countedAt = -Infinity;
    this.count();
    this.fileCount = 0;
    this.stencilFiles.clear();
    this.settleTimer();
    this.resting = false;
    mkdirSync(join(this.dir, "files"), { recursive: true });
    writeFileSync(join(this.dir, "events.jsonl"), "");
    writeFileSync(join(this.dir, IN_PROGRESS), "");
    this.saveMeta();
  }

  /** Finish the current recording, saving the final picture. */
  end(): void {
    if (!this.meta) return;
    // without a session.json that says how large it is, the mark stays, and it gets measured
    if (this.saveFinal()) rmSync(join(this.dir, IN_PROGRESS), { force: true });
    this.meta = null;
    this.countedAt = -Infinity;
  }

  /** Finish, and never record again: the folder may be about to go. */
  close(): void {
    this.end();
    this.closed = true;
  }

  /** Save the picture and session.json as they stand. False if session.json could not be written. */
  saveFinal(): boolean {
    if (!this.meta) return false;
    this.saves++;
    this.settleTimer();
    try {
      this.savePicture(this.dir, this.studio.view().encodeSync("png"));
    } catch (err) {
      console.error("[easel] could not save the final picture:", err);
    }
    this.meta.marks = this.studio.marks.length;
    return this.saveMeta();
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
      if (this.saves === save) this.savePicture(dir, png);
    } catch (err) {
      console.error("[easel] could not save the picture so far:", err);
    }
  }

  private savePicture(dir: string, png: Uint8Array): void {
    writeWhole(join(dir, "final.png"), png);
    this.pictureBytes = png.byteLength;
  }

  /** The picture is being saved: nothing is waiting to be. */
  private settleTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private saveMeta(): boolean {
    if (!this.meta) return false;
    this.meta.bytes = this.written + this.pictureBytes;
    try {
      writeWhole(join(this.dir, "session.json"), JSON.stringify(this.meta, null, 2));
      return true;
    } catch (err) {
      console.error("[easel] could not save session.json:", err);
      return false;
    }
  }

  private onEvent(e: StudioEvent): void {
    if (!this.meta || e.type === "reset") return;
    const t = this.studio.elapsed();
    const { maxBytes = Infinity } = this.options;
    if (this.usedBytes() < maxBytes + LAST_WORDS_BYTES) this.write(e, t);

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
    if (!this.toldFull && this.usedBytes() >= maxBytes) {
      this.toldFull = true;
      // not from in here: whoever hears of it stops the drawing, which is an event too
      const { meta } = this;
      setImmediate(() => {
        if (this.meta === meta && this.isFull()) this.on.full?.();
      });
    }
  }

  /** Add an event to events.jsonl, with the images in it as files of their own. */
  private write(e: StudioEvent, t: number): void {
    let rec: Record<string, unknown> = e;
    try {
      if (e.type === "feed" && e.item.image?.startsWith("data:")) {
        const image = this.saveDataUrl(e.item.image);
        rec = { ...e, item: { ...e.item, image } };
        if (this.meta && e.item.kind === "prompt" && !image.startsWith("data:")) {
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
      const line = Buffer.from(JSON.stringify({ t, ...rec }) + "\n");
      appendFileSync(join(this.dir, "events.jsonl"), line);
      this.written += line.byteLength;
    } catch (err) {
      console.error("[easel] could not record an event:", err);
    }
  }

  /** Write a data URL to files/ and return the URL the viewer can load it from. */
  private saveDataUrl(url: string): string {
    const m = /^data:image\/(\w+);base64,(.*)$/s.exec(url);
    if (!m || !this.meta) return url;
    const ext = m[1] === "jpeg" ? "jpg" : m[1];
    const name = `${String(++this.fileCount).padStart(5, "0")}.${ext}`;
    const bytes = Buffer.from(m[2], "base64");
    writeFileSync(join(this.dir, "files", name), bytes);
    this.written += bytes.byteLength;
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
