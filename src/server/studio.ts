// The studio holds the official canvas: the layers on @napi-rs/canvas, the log of every
// mark, undo checkpoints, the pen's position, the live feed, the person's nudges, and
// pause/stop state. Viewers and the recorder subscribe to its events.

import { createCanvas, type Canvas } from "@napi-rs/canvas";
import { floodFill } from "../shared/fill.js";
import { hexToRgb, rgbToHex } from "../shared/color.js";
import type { FeedItem, FeedKind, Mode, PenState, ServerMsg, Status, TokenUsage } from "../shared/protocol.js";
import { composite, ctxOf, Raster, strokeTargets, surface, type Ctx2D, type Surface } from "../shared/raster.js";
import {
  LAYERS,
  type CanvasSpec,
  type FillMark,
  type LayerName,
  type Mark,
  type PackedSample,
  type Rect,
  type StrokeMark,
  type StrokeStyle,
  unionRect,
} from "../shared/types.js";
import type { VisionImage } from "./vision.js";

export class StoppedError extends Error {
  constructor() {
    super("The session was stopped by the person watching.");
  }
}

export type StudioEvent = ServerMsg | { type: "reset" };

/** One end of a stroke, and the nearest ink that was already on its layer. */
export interface EndProbe {
  x: number;
  y: number;
  ink: { x: number; y: number; d: number } | null;
}

export interface StrokeEnds {
  start: EndProbe;
  end: EndProbe;
  /** the stroke came back to where it started */
  closed: boolean;
}

/** How far around a stroke's end to look for ink, in px. */
export const PROBE_REACH = 24;
const PROBE_ALPHA = 64;

const CHECKPOINT_EVERY = 25;
const MAX_CHECKPOINTS = 8;
const FEED_LIMIT = 500;

interface Checkpoint {
  count: number;
  layers: Record<LayerName, ReturnType<Ctx2D["getImageData"]>>;
}

export interface StudioLimits {
  maxMarks: number;
  maxTurns: number;
}

export class Studio {
  readonly raster = new Raster((w, h) => surface(createCanvas(w, h)));
  width = 0;
  height = 0;
  paper = "#ffffff";
  layers!: Record<LayerName, Canvas>;
  private wet!: Canvas;
  private smudgeSrc!: Canvas;

  marks: Mark[] = [];
  /** whether this drawing has had its review before signing */
  reviewed = false;
  /** optional reference image supplied when starting the drawing */
  reference: VisionImage | null = null;
  readonly bounds = new Map<number, Rect>();
  private checkpoints: Checkpoint[] = [];
  private nextId = 1;

  pen: PenState = { x: 0, y: 0, down: false, brush: "pencil", color: "#1b1b1f", size: 3 };
  active: { id: number; style: StrokeStyle; samples: PackedSample[] } | null = null;
  feed: FeedItem[] = [];
  private nextFeedId = 1;
  startedAt = Date.now();
  /** counts the sheets of paper: work begun on an earlier sheet must not touch this one */
  epoch = 0;

  status: Status;
  speed = 1;
  paused = false;
  stopped = false;
  private pausedFrom: Status["state"] | null = null;
  nudges: string[] = [];
  viewerUrl = "";

  private listeners = new Set<(e: StudioEvent) => void>();
  private resumeWaiters = new Set<() => void>();
  private lock: Promise<unknown> = Promise.resolve();

  constructor(
    spec: CanvasSpec,
    readonly mode: Mode,
    public limits: StudioLimits,
  ) {
    this.status = {
      state: "idle",
      turn: 0,
      maxTurns: limits.maxTurns,
      marks: 0,
      maxMarks: limits.maxMarks,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      model: null,
      sessionId: null,
      title: null,
    };
    this.reset(spec);
  }

  // ------------------------------------------------------------ lifecycle & events

  reset(spec: CanvasSpec, sessionId: string | null = null): void {
    this.epoch++;
    this.width = spec.width;
    this.height = spec.height;
    this.paper = spec.paper;
    this.layers = Object.fromEntries(LAYERS.map((l) => [l, createCanvas(spec.width, spec.height)])) as Record<LayerName, Canvas>;
    this.wet = createCanvas(spec.width, spec.height);
    this.smudgeSrc = createCanvas(spec.width, spec.height);
    this.marks = [];
    this.reviewed = false;
    this.reference = null;
    this.bounds.clear();
    this.checkpoints = [];
    this.nextId = 1;
    this.pen = { x: Math.round(spec.width * 0.92), y: Math.round(spec.height * 0.92), down: false, brush: "pencil", color: "#1b1b1f", size: 3 };
    this.active = null;
    this.feed = [];
    this.startedAt = Date.now();
    this.paused = false;
    this.stopped = false;
    this.pausedFrom = null;
    this.nudges = [];
    this.wakeWaiters(); // whoever waited on the old sheet's pause finds out it is gone
    this.status = {
      ...this.status,
      state: "idle",
      turn: 0,
      marks: 0,
      maxTurns: this.limits.maxTurns,
      maxMarks: this.limits.maxMarks,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      sessionId,
      title: null,
    };
    this.emit({ type: "reset" });
  }

  get spec(): CanvasSpec {
    return { width: this.width, height: this.height, paper: this.paper };
  }

  on(fn: (e: StudioEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(e: StudioEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(e);
      } catch (err) {
        console.error("[easel] listener failed:", err);
      }
    }
  }

  elapsed(): number {
    return Date.now() - this.startedAt;
  }

  addFeed(kind: FeedKind, text: string, image?: string): number {
    const item: FeedItem = { id: this.nextFeedId++, kind, text, image, at: this.elapsed() };
    this.feed.push(item);
    if (this.feed.length > FEED_LIMIT) this.feed.splice(0, this.feed.length - FEED_LIMIT);
    this.emit({ type: "feed", item });
    return item.id;
  }

  appendFeed(id: number, text: string): void {
    const item = this.feed.find((f) => f.id === id);
    if (item) item.text += text;
    this.emit({ type: "feed_append", id, text });
  }

  setStatus(patch: Partial<Status>): void {
    this.status = { ...this.status, ...patch, marks: this.marks.length };
    this.emit({ type: "status", status: this.status });
  }

  addTokens(u: Partial<TokenUsage>): void {
    const t = this.status.tokens;
    this.setStatus({
      tokens: {
        input: t.input + (u.input ?? 0),
        output: t.output + (u.output ?? 0),
        cacheRead: t.cacheRead + (u.cacheRead ?? 0),
        cacheWrite: t.cacheWrite + (u.cacheWrite ?? 0),
      },
    });
  }

  setSpeed(speed: number): void {
    this.speed = speed;
    this.emit({ type: "speed", speed });
  }

  // ------------------------------------------------------------ control

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.pausedFrom = this.status.state;
    this.addFeed("system", "Paused by the person watching.");
    this.setStatus({ state: "paused" });
  }

  resume(): void {
    if (!this.paused && !this.stopped) return;
    const wasStopped = this.stopped;
    const next: Status["state"] = wasStopped
      ? this.mode === "runner"
        ? "thinking"
        : "waiting"
      : this.pausedFrom && this.pausedFrom !== "paused"
        ? this.pausedFrom
        : this.mode === "runner"
          ? "thinking"
          : "waiting";
    this.paused = false;
    this.stopped = false;
    this.pausedFrom = null;
    this.wakeWaiters();
    this.addFeed("system", wasStopped ? "Drawing allowed again." : "Resumed.");
    this.setStatus({ state: next });
  }

  stop(): void {
    this.stopped = true;
    this.paused = false;
    this.wakeWaiters();
    this.addFeed("system", "Stopped by the person watching.");
    this.setStatus({ state: "stopped" });
  }

  /** Let everything waiting in waitWhilePaused look at the state again. */
  private wakeWaiters(): void {
    for (const w of this.resumeWaiters) w();
    this.resumeWaiters.clear();
  }

  /** Throws if the person stopped the drawing, or if the sheet of that epoch has been replaced. */
  checkCurrent(epoch: number): void {
    if (this.stopped || this.epoch !== epoch) throw new StoppedError();
  }

  /** Wait until not paused. Returns false if `limitMs` passed first. Throws if stopped, or if a new sheet replaced this one. */
  async waitWhilePaused(limitMs = Infinity): Promise<boolean> {
    const epoch = this.epoch;
    this.checkCurrent(epoch);
    if (!this.paused) return true;
    const ok = await new Promise<boolean>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.resumeWaiters.add(done);
      if (Number.isFinite(limitMs)) {
        timer = setTimeout(() => {
          this.resumeWaiters.delete(done);
          resolve(false);
        }, limitMs);
      }
    });
    this.checkCurrent(epoch);
    return ok;
  }

  nudge(text: string): void {
    const clean = text.trim().slice(0, 2000);
    if (!clean) return;
    this.nudges.push(clean);
    this.addFeed("nudge", clean);
  }

  takeNudges(): string[] {
    const n = this.nudges;
    this.nudges = [];
    return n;
  }

  /** Run tool work one call at a time: there is only one hand. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const epoch = this.epoch;
    const job = () => {
      if (this.epoch !== epoch) throw new StoppedError();
      return fn();
    };
    const run = this.lock.then(job, job);
    this.lock = run.catch(() => undefined);
    return run;
  }

  // ------------------------------------------------------------ marks

  allocId(): number {
    return this.nextId++;
  }

  ctx(layer: LayerName): Ctx2D {
    return ctxOf(surface(this.layers[layer]));
  }

  /** Where a stroke starts and ends, and how close each end comes to ink already on its layer. */
  probeEnds(style: StrokeStyle, samples: readonly { x: number; y: number }[]): StrokeEnds | null {
    if (!samples.length || style.layer === "all") return null;
    const ctx = this.ctx(style.layer);
    const probe = (p: { x: number; y: number }): EndProbe => {
      const x0 = Math.max(0, Math.floor(p.x - PROBE_REACH));
      const y0 = Math.max(0, Math.floor(p.y - PROBE_REACH));
      const x1 = Math.min(this.width, Math.ceil(p.x + PROBE_REACH) + 1);
      const y1 = Math.min(this.height, Math.ceil(p.y + PROBE_REACH) + 1);
      const at = { x: Math.round(p.x), y: Math.round(p.y), ink: null as EndProbe["ink"] };
      if (x1 <= x0 || y1 <= y0) return at;
      const d = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
      let best = PROBE_REACH * PROBE_REACH + 1;
      for (let j = 0; j < y1 - y0; j++) {
        for (let i = 0; i < x1 - x0; i++) {
          if (d[(j * (x1 - x0) + i) * 4 + 3]! <= PROBE_ALPHA) continue;
          const dx = x0 + i + 0.5 - p.x;
          const dy = y0 + j + 0.5 - p.y;
          const d2 = dx * dx + dy * dy;
          if (d2 < best) {
            best = d2;
            at.ink = { x: x0 + i, y: y0 + j, d: Math.sqrt(d2) };
          }
        }
      }
      return at;
    };
    const first = samples[0]!;
    const last = samples[samples.length - 1]!;
    let travel = 0;
    for (let i = 1; i < samples.length; i++) travel += Math.hypot(samples[i]!.x - samples[i - 1]!.x, samples[i]!.y - samples[i - 1]!.y);
    const near = Math.max(3, style.size);
    // a loop whose end comes back to, or a little past, where it started (hand-drawn loops overshoot)
    const reach = (p: { x: number; y: number }, from: number, to: number) => {
      let best = Infinity;
      for (let i = Math.max(0, from); i < Math.min(samples.length, to); i++) best = Math.min(best, Math.hypot(samples[i]!.x - p.x, samples[i]!.y - p.y));
      return best;
    };
    const quarter = Math.ceil(samples.length / 4);
    const closed =
      travel > near * 6 &&
      (Math.hypot(first.x - last.x, first.y - last.y) <= near || reach(last, 0, quarter) <= near * 1.5 || reach(first, samples.length - quarter, samples.length) <= near * 1.5);
    return { start: probe(first), end: probe(last), closed };
  }

  /** Dry a finished stroke onto its layers and log it. */
  commitStroke(mark: StrokeMark): Rect | null {
    const rect = this.renderStroke(mark);
    if (rect) this.bounds.set(mark.id, rect);
    this.pushMark(mark);
    return rect;
  }

  private renderStroke(mark: StrokeMark): Rect | null {
    const targets = strokeTargets(mark.style.layer).map((l) => this.ctx(l));
    let smudgeSource: Surface | undefined;
    if (mark.style.brush === "smudge" && mark.style.layer !== "all") {
      smudgeSource = surface(this.smudgeSrc);
      const sctx = ctxOf(smudgeSource);
      sctx.clearRect(0, 0, this.width, this.height);
      sctx.drawImage(this.layers[mark.style.layer], 0, 0);
    }
    return this.raster.renderStroke(targets, surface(this.wet), mark.style, mark.samples, smudgeSource);
  }

  fill(args: Omit<FillMark, "kind" | "id">): { mark: FillMark | null; area: number; rect: Rect | null; reason?: string } {
    const mark: FillMark = { kind: "fill", id: this.allocId(), ...args };
    const res = this.applyFill(mark);
    if (!res.area) return { mark: null, area: 0, rect: null, reason: res.reason };
    if (res.rect) this.bounds.set(mark.id, res.rect);
    this.pushMark(mark);
    this.emit({ type: "fill_tap", x: mark.x, y: mark.y, color: mark.color, rect: res.rect });
    this.emitLayer(mark.layer);
    return { mark, area: res.area, rect: res.rect };
  }

  private applyFill(mark: FillMark): { area: number; rect: Rect | null; reason?: string } {
    const { width: w, height: h } = this;
    const reference = ctxOf(surface(this.view(["paint", "lines"]))).getImageData(0, 0, w, h).data;
    const lines = this.ctx("lines").getImageData(0, 0, w, h).data;
    const r = floodFill({ width: w, height: h, reference, lines, x: mark.x, y: mark.y, tolerance: mark.tolerance, gapClose: mark.gapClose });
    if (!r.area || !r.bbox) return { area: 0, rect: null, reason: r.reason ?? "nothing to fill there" };
    const box = r.bbox;
    const tmp = createCanvas(box.w, box.h);
    const tctx = ctxOf(surface(tmp));
    const alpha = r.alpha;
    if (mark.gradient) {
      const rawCtx = tmp.getContext("2d");
      let grad: CanvasGradient;
      if (mark.gradient.style === "radial") {
        const from = mark.gradient.from ?? [box.x + box.w / 2, box.y + box.h / 2];
        const to = mark.gradient.to ?? [box.x + box.w, box.y + box.h];
        const fx = from[0] - box.x;
        const fy = from[1] - box.y;
        const radius = Math.max(1, Math.hypot(to[0] - from[0], to[1] - from[1]));
        grad = rawCtx.createRadialGradient(fx, fy, 0, fx, fy, radius);
      } else {
        const from = mark.gradient.from ?? [box.x, box.y];
        const to = mark.gradient.to ?? [box.x, box.y + box.h];
        grad = rawCtx.createLinearGradient(from[0] - box.x, from[1] - box.y, to[0] - box.x, to[1] - box.y);
      }
      grad.addColorStop(0, mark.color);
      grad.addColorStop(1, mark.gradient.color);
      rawCtx.fillStyle = grad;
      rawCtx.fillRect(0, 0, box.w, box.h);
      const img = tctx.getImageData(0, 0, box.w, box.h);
      for (let y = 0; y < box.h; y++) {
        for (let x = 0; x < box.w; x++) {
          const idx = (box.y + y) * w + box.x + x;
          img.data[(y * box.w + x) * 4 + 3] = alpha[idx]!;
        }
      }
      tctx.putImageData(img, 0, 0);
    } else {
      const { r: cr, g: cg, b: cb } = hexToRgb(mark.color);
      const img = tctx.getImageData(0, 0, box.w, box.h);
      for (let y = 0; y < box.h; y++) {
        for (let x = 0; x < box.w; x++) {
          const idx = (box.y + y) * w + box.x + x;
          const a = alpha[idx]!;
          if (!a) continue;
          const o = (y * box.w + x) * 4;
          img.data[o] = cr;
          img.data[o + 1] = cg;
          img.data[o + 2] = cb;
          img.data[o + 3] = a;
        }
      }
      tctx.putImageData(img, 0, 0);
    }
    const ctx = this.ctx(mark.layer);
    ctx.save();
    ctx.globalAlpha = mark.opacity ?? 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.drawImage(tmp, box.x, box.y);
    ctx.restore();
    return { area: r.area, rect: box };
  }

  clearLayer(layer: LayerName): void {
    const mark: Mark = { kind: "clear", id: this.allocId(), layer };
    this.applyClear(layer);
    this.pushMark(mark);
    this.emitLayer(layer);
  }

  private applyClear(layer: LayerName): void {
    this.ctx(layer).clearRect(0, 0, this.width, this.height);
  }

  setPaper(color: string): void {
    this.paper = color;
    this.emit({ type: "paper", color });
  }

  setReference(reference: VisionImage | null): void {
    this.reference = reference;
  }

  private pushMark(mark: Mark): void {
    this.marks.push(mark);
    if (this.marks.length % CHECKPOINT_EVERY === 0) this.saveCheckpoint();
    this.setStatus({});
  }

  private saveCheckpoint(): void {
    const layers = {} as Checkpoint["layers"];
    for (const l of LAYERS) layers[l] = this.ctx(l).getImageData(0, 0, this.width, this.height);
    this.checkpoints.push({ count: this.marks.length, layers });
    if (this.checkpoints.length > MAX_CHECKPOINTS) this.checkpoints.shift();
  }

  /** Take back the last `count` marks. Returns what was removed, oldest first. */
  undo(count: number): Mark[] {
    const n = Math.max(0, Math.min(count, this.marks.length));
    if (!n) return [];
    const removed = this.marks.slice(this.marks.length - n);
    this.rebuild(this.marks.slice(0, this.marks.length - n));
    return removed;
  }

  /** Remove specific marks (rolling back strokes drawn from a turn that did not complete). */
  removeMarks(ids: Set<number>): Mark[] {
    if (!ids.size) return [];
    const removed = this.marks.filter((m) => ids.has(m.id));
    if (!removed.length) return [];
    this.rebuild(this.marks.filter((m) => !ids.has(m.id)));
    return removed;
  }

  /** Restore the newest checkpoint that is still a prefix of `keep`, then replay the rest. */
  private rebuild(keep: Mark[]): void {
    let prefix = 0;
    while (prefix < keep.length && prefix < this.marks.length && keep[prefix] === this.marks[prefix]) prefix++;
    this.checkpoints = this.checkpoints.filter((c) => c.count <= prefix);
    const cp = this.checkpoints[this.checkpoints.length - 1];
    for (const l of LAYERS) {
      const ctx = this.ctx(l);
      ctx.clearRect(0, 0, this.width, this.height);
      if (cp) ctx.putImageData(cp.layers[l], 0, 0);
    }
    const from = cp ? cp.count : 0;
    this.marks = keep.slice(0, from);
    for (const mark of keep.slice(from)) {
      if (mark.kind === "stroke") this.renderStroke(mark);
      else if (mark.kind === "fill") this.applyFill(mark);
      else this.applyClear(mark.layer);
      this.marks.push(mark);
      if (this.marks.length % CHECKPOINT_EVERY === 0) this.saveCheckpoint();
    }
    for (const id of [...this.bounds.keys()]) if (!keep.some((m) => m.id === id)) this.bounds.delete(id);
    for (const l of LAYERS) this.emitLayer(l);
    this.setStatus({});
  }

  // ------------------------------------------------------------ reading the canvas

  /** The visible picture (paper + layers), optionally only some layers. */
  view(only?: readonly LayerName[]): Canvas {
    const c = createCanvas(this.width, this.height);
    composite(ctxOf(surface(c)), this.width, this.height, this.paper, this.layers as Record<LayerName, object> as Record<LayerName, Surface>, only);
    return c;
  }

  sampleColor(x: number, y: number): string {
    const ctx = ctxOf(surface(this.view()));
    const d = ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data;
    return rgbToHex(d[0], d[1], d[2]);
  }

  layerDataUrl(layer: LayerName): string {
    return "data:image/png;base64," + this.layers[layer].encodeSync("png").toString("base64");
  }

  emitLayer(layer: LayerName): void {
    if (!this.listeners.size) return;
    this.emit({ type: "layer_snapshot", layer, png: this.layerDataUrl(layer) });
  }

  markBounds(marks: Mark[]): Rect | null {
    let out: Rect | null = null;
    for (const m of marks) out = unionRect(out, this.bounds.get(m.id) ?? (m.kind === "clear" ? { x: 0, y: 0, w: this.width, h: this.height } : null));
    return out;
  }
}
