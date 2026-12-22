// Plays a recording back on the server. The strokes in events.jsonl go through the same
// generation of brushes that drew them, and undo, fills and cleared layers come from the layer snapshots, so
// a drawing can be rebuilt as it stood at any moment. Carrying on with an earlier drawing,
// timelapses and layered exports all start here.
//
// A recording may have been cut short by a crash or edited by hand, so nothing in it is
// trusted: lines that don't make sense are skipped and counted, and images are only read from
// the recording's own files/ folder.

import { createCanvas, loadImage, type Canvas } from "@napi-rs/canvas";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { parseColor } from "../shared/color.js";
import { brushesOf, rasterFor } from "../shared/generations.js";
import type { ServerMsg, SessionMeta } from "../shared/protocol.js";
import { composite, ctxOf, strokeTargets, surface, type Raster, type Surface } from "../shared/raster.js";
import {
  BLEND_OPTIONS,
  BRUSHES,
  LAYERS,
  unpackSample,
  type BlendMode,
  type LayerName,
  type PackedSample,
  type Sample,
  type StrokeStyle,
} from "../shared/types.js";
import type { Archive } from "./archive.js";
import { readImageHeaderDimensions } from "./reference.js";

/** The events that change the picture, with their time in ms from the start of the session. */
export type PictureEvent = { t: number } & (
  | Extract<ServerMsg, { type: "stroke_begin" | "stroke_end" | "stroke_cancel" | "layer_snapshot" | "stencil" | "paper" }>
  | { type: "pen"; id: number; samples: PackedSample[] }
);

export interface Recording {
  meta: SessionMeta;
  events: PictureEvent[];
  /** lines that could not be read */
  skipped: number;
  /** the reference image's file, if the drawing had one */
  reference: string | null;
  /** where an image an event names is on disk, or null if it isn't one of this recording's own files */
  fileFor(url: string): string | null;
}

const MAX_EDGE = 4096;
const MAX_BRUSH = 1000;

/** Read a recording's events. Returns null if there is no such recording. */
export async function readRecording(archive: Archive, id: string): Promise<Recording | null> {
  const meta = archive.find(id);
  if (!meta) return null;
  const { width, height } = meta.canvas;
  if (!isSize(width) || !isSize(height)) return null;
  const fileFor = (url: string): string | null => {
    const name = /\/files\/([^/]+)$/.exec(url)?.[1];
    return name ? archive.sessionFile(id, `files/${name}`) : null;
  };
  const events: PictureEvent[] = [];
  let skipped = 0;
  let reference = meta.reference ? fileFor(meta.reference) : null;
  const file = archive.sessionFile(id, "events.jsonl");
  if (file) {
    let t = 0;
    for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
      if (!line) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        skipped++;
        continue;
      }
      const e = checkEvent(raw, width, height);
      if (e === "broken") skipped++;
      else if (e) events.push({ ...e, t: (t = Math.max(t, e.t)) });
      else reference ??= promptImage(raw, fileFor);
    }
  }
  return { meta, events, skipped, reference, fileFor };
}

const isSize = (n: unknown) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= MAX_EDGE;
const isNumber = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** The reference image shown with the prompt, in recordings whose session.json doesn't name it. */
function promptImage(raw: unknown, fileFor: (url: string) => string | null): string | null {
  const { type, item } = (raw ?? {}) as { type?: unknown; item?: { kind?: unknown; image?: unknown } };
  return type === "feed" && item?.kind === "prompt" && typeof item.image === "string" ? fileFor(item.image) : null;
}

/** An event that changes the picture, null for any other kind, or "broken" for one that makes no sense. */
function checkEvent(raw: unknown, width: number, height: number): PictureEvent | null | "broken" {
  if (!raw || typeof raw !== "object") return "broken";
  const o = raw as Record<string, unknown>;
  const t = isNumber(o.t) ? o.t : 0;
  switch (o.type) {
    case "stroke_begin": {
      const style = checkStyle(o.style);
      return isNumber(o.id) && style ? { t, type: "stroke_begin", id: o.id, style } : "broken";
    }
    case "pen": {
      if (o.samples === undefined) return null; // the pen moving over the paper
      if (!isNumber(o.id) || !Array.isArray(o.samples)) return "broken";
      const near = (v: number, edge: number) => v > -edge - MAX_BRUSH && v < 2 * edge + MAX_BRUSH;
      const samples = (o.samples as unknown[]).filter(
        (s): s is PackedSample => Array.isArray(s) && s.length >= 4 && s.slice(0, 4).every(isNumber) && near(s[0], width) && near(s[1], height),
      );
      return samples.length ? { t, type: "pen", id: o.id, samples } : "broken";
    }
    case "stroke_end":
    case "stroke_cancel":
      return isNumber(o.id) ? { t, type: o.type, id: o.id } : "broken";
    case "layer_snapshot":
      return LAYERS.includes(o.layer as LayerName) && typeof o.png === "string" ? { t, type: "layer_snapshot", layer: o.layer as LayerName, png: o.png } : "broken";
    case "stencil":
      return isNumber(o.id) && typeof o.png === "string" ? { t, type: "stencil", id: o.id, png: o.png } : "broken";
    case "paper": {
      const color = typeof o.color === "string" ? parseColor(o.color) : null;
      return color ? { t, type: "paper", color } : "broken";
    }
    default:
      return typeof o.type === "string" ? null : "broken";
  }
}

const BLENDS: readonly (BlendMode | null)[] = [...Object.values(BLEND_OPTIONS), "source-over", "destination-out"];

function checkStyle(raw: unknown): StrokeStyle | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as StrokeStyle;
  const color = typeof s.color === "string" ? parseColor(s.color) : null;
  if (!color || !BRUSHES.includes(s.brush) || !(s.layer === "all" || LAYERS.includes(s.layer))) return null;
  if (!isNumber(s.size) || s.size <= 0 || s.size > MAX_BRUSH || !isNumber(s.opacity) || !isNumber(s.seed)) return null;
  return {
    ...s,
    color,
    opacity: Math.max(0, Math.min(1, s.opacity)),
    blend: BLENDS.includes(s.blend ?? null) ? s.blend : undefined,
    stencil: isNumber(s.stencil) ? s.stencil : undefined,
  };
}

/** Gives other work, such as a live drawing's pen, a turn whenever we have been busy for a while. */
export class Breather {
  private since = performance.now();

  constructor(private readonly busyMs = 8) {}

  async breathe(): Promise<void> {
    if (performance.now() - this.since < this.busyMs) return;
    await new Promise((r) => setImmediate(r));
    this.since = performance.now();
  }
}

export class Playback {
  readonly width: number;
  readonly height: number;
  paper = "";
  layers!: Record<LayerName, Canvas>;
  /** how many events are on the sheet */
  position = 0;
  /** events that could not be shown, e.g. because their image is missing */
  problems = 0;
  private readonly raster: Raster;
  private readonly wet: Canvas;
  private readonly smudgeSource: Canvas;
  private active: { id: number; style: StrokeStyle; samples: Sample[] } | null = null;
  /** the masking film on the paper; null if its image could not be read */
  private stencil: { id: number; mask: Canvas | null } | null = null;

  constructor(readonly recording: Recording) {
    this.width = recording.meta.canvas.width;
    this.height = recording.meta.canvas.height;
    this.raster = rasterFor(brushesOf(recording.meta), (w, h) => surface(createCanvas(w, h)));
    this.wet = this.canvas();
    this.smudgeSource = this.canvas();
    this.rewind();
  }

  static async open(archive: Archive, id: string): Promise<Playback | null> {
    const recording = await readRecording(archive, id);
    return recording && new Playback(recording);
  }

  /** Back to the blank sheet. */
  rewind(): void {
    this.paper = parseColor(this.recording.meta.canvas.paper) ?? "#ffffff";
    this.layers = Object.fromEntries(LAYERS.map((l) => [l, this.canvas()])) as Record<LayerName, Canvas>;
    this.position = 0;
    this.problems = 0;
    this.active = null;
    this.stencil = null;
  }

  /** The drawing as it stood once the first `count` events had happened. */
  async to(count: number): Promise<void> {
    if (count < this.position) this.rewind();
    const { events } = this.recording;
    const breather = new Breather();
    while (this.position < Math.min(count, events.length)) {
      await this.apply(events[this.position++]);
      await breather.breathe();
    }
  }

  /** The drawing as it stood `ms` after the session began. */
  toTime(ms: number): Promise<void> {
    const { events } = this.recording;
    const next = events.findIndex((e) => e.t > ms);
    return this.to(next < 0 ? events.length : next);
  }

  toEnd(): Promise<void> {
    return this.to(this.recording.events.length);
  }

  /** Put one event on the sheet. */
  async apply(e: PictureEvent): Promise<void> {
    switch (e.type) {
      case "stroke_begin":
        // there is one hand: if the last stroke's end is missing from the recording, it ended before this one began
        if (this.active) this.dry();
        this.active = { id: e.id, style: e.style, samples: [] };
        break;
      case "pen":
        if (this.active?.id === e.id) for (const s of e.samples) this.active.samples.push(unpackSample(s));
        break;
      case "stroke_end":
        if (this.active?.id === e.id) this.dry();
        break;
      case "stroke_cancel":
        if (this.active?.id === e.id) this.active = null;
        break;
      case "paper":
        this.paper = e.color;
        break;
      case "layer_snapshot": {
        const image = await this.image(e.png);
        if (image) this.layers[e.layer] = image;
        break;
      }
      case "stencil":
        this.stencil = { id: e.id, mask: await this.image(e.png) };
        break;
    }
  }

  /** The visible picture, including the part of a stroke that is still being drawn. */
  view(): Canvas {
    const layers = { ...this.layers };
    const a = this.active;
    if (a?.samples.length) {
      for (const l of strokeTargets(a.style.layer)) {
        layers[l] = this.canvas();
        layers[l].getContext("2d").drawImage(this.layers[l], 0, 0);
      }
      this.render(a.style, a.samples, layers);
    }
    const c = this.canvas();
    composite(ctxOf(surface(c)), this.width, this.height, this.paper, layers as Record<LayerName, object> as Record<LayerName, Surface>);
    return c;
  }

  private canvas(): Canvas {
    return createCanvas(this.width, this.height);
  }

  /** Dry the finished stroke onto its layers. */
  private dry(): void {
    const a = this.active!;
    this.active = null;
    if (a.samples.length && !this.render(a.style, a.samples, this.layers)) this.problems++;
  }

  /** Draw a stroke on `layers`, as Studio does. Returns false if its stencil is missing: it would spill over. */
  private render(style: StrokeStyle, samples: Sample[], layers: Record<LayerName, Canvas>): boolean {
    let mask: Surface | undefined;
    if (style.stencil !== undefined) {
      if (this.stencil?.id !== style.stencil || !this.stencil.mask) return false;
      mask = surface(this.stencil.mask);
    }
    let source: Surface | undefined;
    if (style.brush === "smudge" && style.layer !== "all") {
      source = surface(this.smudgeSource);
      const ctx = ctxOf(source);
      ctx.clearRect(0, 0, this.width, this.height);
      ctx.drawImage(layers[style.layer], 0, 0);
    }
    const targets = strokeTargets(style.layer).map((l) => ctxOf(surface(layers[l])));
    this.raster.renderStroke(targets, surface(this.wet), style, samples, source, mask);
    return true;
  }

  /** A full-sheet image an event refers to, on a canvas of its own. */
  private async image(url: string): Promise<Canvas | null> {
    try {
      const inline = /^data:image\/\w+;base64,(.*)$/s.exec(url);
      const file = inline ? null : this.recording.fileFor(url);
      if (!inline && !file) throw new Error("no such file");
      const bytes = inline ? Buffer.from(inline[1], "base64") : await readFile(file!);
      const size = readImageHeaderDimensions(bytes);
      if (!size || size.width > MAX_EDGE || size.height > MAX_EDGE) throw new Error("not an image Easel made");
      const image = await loadImage(bytes);
      const c = this.canvas();
      c.getContext("2d").drawImage(image, 0, 0);
      return c;
    } catch {
      this.problems++;
      return null;
    }
  }
}
