// Records each session to sessions/<id>/ so it can be replayed as a timelapse:
//   session.json   what was asked, by whom, and how it ended
//   events.jsonl   every viewer event with its time; images are stored as files
//   files/         every image the model saw, and layer snapshots
//   final.png      the finished picture

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CanvasSpec } from "../shared/types.js";
import type { Studio, StudioEvent } from "./studio.js";

export interface SessionMeta {
  id: string;
  mode: string;
  prompt: string | null;
  model: string | null;
  effort: string | null;
  canvas: CanvasSpec;
  startedAt: string;
  finishedAt: string | null;
  title: string | null;
  statement: string | null;
  marks: number;
}

export class Recorder {
  private meta: SessionMeta | null = null;
  private dir = "";
  private fileCount = 0;

  constructor(
    private readonly studio: Studio,
    readonly root: string,
  ) {
    studio.on((e) => this.onEvent(e));
  }

  get current(): SessionMeta | null {
    return this.meta;
  }

  static newId(label: string): string {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    const slug = label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40);
    return slug ? `${stamp}-${slug}` : stamp;
  }

  /** Start recording into a new folder. Call right after studio.reset(). */
  begin(meta: Omit<SessionMeta, "startedAt" | "finishedAt" | "title" | "statement" | "marks">): void {
    this.end();
    this.meta = { ...meta, startedAt: new Date().toISOString(), finishedAt: null, title: null, statement: null, marks: 0 };
    this.dir = join(this.root, meta.id);
    this.fileCount = 0;
    mkdirSync(join(this.dir, "files"), { recursive: true });
    writeFileSync(join(this.dir, "events.jsonl"), "");
    this.saveMeta();
  }

  /** Finish the current recording, saving the final picture. */
  end(): void {
    if (!this.meta) return;
    this.saveFinal();
    this.meta = null;
  }

  saveFinal(): void {
    if (!this.meta) return;
    try {
      writeFileSync(join(this.dir, "final.png"), this.studio.view().encodeSync("png"));
      this.meta.marks = this.studio.marks.length;
      this.saveMeta();
    } catch (err) {
      console.error("[easel] could not save the final picture:", err);
    }
  }

  private saveMeta(): void {
    if (this.meta) writeFileSync(join(this.dir, "session.json"), JSON.stringify(this.meta, null, 2));
  }

  private onEvent(e: StudioEvent): void {
    if (!this.meta || e.type === "reset") return;
    let rec: Record<string, unknown> = e;
    if (e.type === "feed" && e.item.image?.startsWith("data:")) {
      rec = { ...e, item: { ...e.item, image: this.saveDataUrl(e.item.image) } };
    } else if (e.type === "layer_snapshot") {
      rec = { ...e, png: this.saveDataUrl(e.png) };
    } else if (e.type === "status") {
      this.meta.marks = e.status.marks;
    }
    if (e.type === "finished") {
      this.meta.title = e.title;
      this.meta.statement = e.statement;
      this.meta.finishedAt = new Date().toISOString();
      this.saveFinal();
    }
    try {
      appendFileSync(join(this.dir, "events.jsonl"), JSON.stringify({ t: this.studio.elapsed(), ...rec }) + "\n");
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
    writeFileSync(join(this.dir, "files", name), Buffer.from(m[2], "base64"));
    return `/api/sessions/${encodeURIComponent(this.meta.id)}/files/${name}`;
  }

  // ------------------------------------------------------------ reading back

  list(): SessionMeta[] {
    if (!existsSync(this.root)) return [];
    const out: SessionMeta[] = [];
    for (const name of readdirSync(this.root)) {
      const f = join(this.root, name, "session.json");
      if (!existsSync(f)) continue;
      try {
        out.push(JSON.parse(readFileSync(f, "utf8")));
      } catch {
        /* skip unreadable sessions */
      }
    }
    return out.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  /** Resolve a file inside a session folder, refusing anything that escapes it. */
  sessionFile(id: string, rel: string): string | null {
    if (!/^[\w.-]+$/.test(id)) return null;
    if (!/^(session\.json|events\.jsonl|final\.png|files\/[\w.-]+)$/.test(rel)) return null;
    const f = join(this.root, id, rel);
    return existsSync(f) ? f : null;
  }
}
