// The stage: the sheet of paper on screen. It renders strokes with the same brush engine
// the server uses, from the same pen samples, as they stream in, and shows the pen moving.
// A page can hold several (the live canvas, and one per recording when comparing).

import { BRUSH_PRESETS } from "../shared/brushes.js";
import { BRUSH_GENERATION, rasterFor } from "../shared/generations.js";
import type { PenState, ServerMsg } from "../shared/protocol.js";
import { ctxOf, strokeTargets, surface, type Ctx2D, type Pen, type Raster, type Surface } from "../shared/raster.js";
import {
  clampRect,
  LAYERS,
  SKETCH_OPACITY,
  unpackSample,
  type BlendMode,
  type CanvasSpec,
  type LayerName,
  type PackedSample,
  type Rect,
  type Sample,
  type StrokeStyle,
  unionRect,
} from "../shared/types.js";
import { makeCanvas } from "./dom.js";
import { drawPen } from "./pen-cursor.js";
import { clampView, fitView, recenter, type Pad, type Size, type View } from "./view.js";

const rasters = new Map<number, Raster>();
/** The brush engine for a generation of brushes. Everyone shares one of each, so its grain and sprites are made once. */
export function rasterOf(generation: number): Raster {
  let raster = rasters.get(generation);
  if (!raster) rasters.set(generation, (raster = rasterFor(generation, (w, h) => surface(makeCanvas(w, h)))));
  return raster;
}
const ctx = (c: HTMLCanvasElement): Ctx2D => ctxOf(surface(c));

/** How the wet stroke is previewed over its layer while it is still being drawn. */
const CSS_BLEND: Record<BlendMode, string> = {
  "source-over": "normal",
  multiply: "multiply",
  screen: "screen",
  lighter: "plus-lighter",
  // these depend on what is already on the layer; the stroke shows as is until it dries
  "source-atop": "normal",
  "destination-out": "normal",
};


const Z: Record<LayerName, number> = { paint: 1, lines: 3, highlights: 5, sketch: 7 };

/** The elements a stage lives in: the space it may fill, the frame around the sheet, and the sheet itself. */
export interface StageHost {
  area: HTMLElement;
  frame: HTMLElement;
  sheet: HTMLElement;
}

/** Someone who listens to the pen, live or in a replay: the sound of it on paper. */
export interface PenEar {
  begin(style: StrokeStyle): void;
  move(samples: readonly PackedSample[]): void;
  lift(): void;
  /** paint was poured in at x */
  tap(x: number): void;
}

/** The stroke being drawn. Under a mask that is still loading it has no pen yet: its samples wait. */
interface ActiveStroke {
  id: number;
  style: StrokeStyle;
  samples: Sample[];
  pen: Pen | null;
  mask?: Surface;
  /** what of the wet canvas it has touched */
  rect: Rect | null;
  /** whether every earlier change was on the layers when it began */
  clean: boolean;
}

/** A mask the server sent (see "stencil" in protocol.ts). Only the last few are kept decoded: each is as big as the sheet. */
interface Stencil {
  url: string;
  mask: Surface | null;
  loading: Promise<Surface | null> | null;
}
const DECODED_STENCILS = 3;

export class Stage {
  spec: CanvasSpec = { width: 1024, height: 768, paper: "#fbf8f1" };
  layers = {} as Record<LayerName, HTMLCanvasElement>;
  /** Each layer lies in a group of its own, where a wet stroke blends with that layer and nothing below it, as it does when it dries. */
  private groups = {} as Record<LayerName, HTMLElement>;
  wetRaw = makeCanvas(1, 1);
  wetShow = makeCanvas(1, 1);
  overlay = makeCanvas(1, 1);
  dryScratch = makeCanvas(1, 1);
  smudgeSource = makeCanvas(1, 1);
  private dryingSmudge: HTMLCanvasElement | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  /** how many layer changes are still in the queue */
  private waiting = 0;
  private readonly el: HTMLElement;
  readonly frame: HTMLElement;
  readonly area: HTMLElement;
  private readonly resizes: ResizeObserver;
  private frameId = 0;

  /** where the sheet sits in its area right now */
  view: View = { scale: 1, x: 0, y: 0 };
  /** whether the whole sheet is in view; if so it stays that way when the area changes size */
  fitted = true;
  /** the scale at which the whole sheet fits */
  fitScale = 1;
  /** room to keep around the whole sheet; by default it follows from the size of the area */
  margin: Pad | null = null;
  ear: PenEar | null = null;
  /** called whenever the view has moved */
  onview: (() => void) | null = null;
  private areaSize: Size = { width: 0, height: 0 };
  /** layers the person has put aside; the drawing itself keeps them */
  readonly hidden = new Set<LayerName>();

  active: ActiveStroke | null = null;
  private raster = rasterOf(BRUSH_GENERATION);
  private stencils = new Map<number, Stencil>();
  pen: PenState = { x: 0, y: 0, down: false, brush: "pencil", color: "#1b1b1f", size: 3 };
  /** whether the pen is lying on the sheet: not before a drawing is on it, nor once it is finished */
  penOut = false;
  private penAlpha = 0;
  /** the way the pen last moved, in radians */
  private heading = 0;
  private overlayKey = "";
  private ripples: { x: number; y: number; color: string; t0: number; r: number }[] = [];

  constructor(host: StageHost) {
    this.el = host.sheet;
    this.frame = host.frame;
    this.area = host.area;
    // the stage places the sheet itself, and draws the pen over the whole area at the screen's own resolution
    if (getComputedStyle(this.area).position === "static") this.area.style.position = "relative";
    Object.assign(this.frame.style, { position: "absolute", left: "0", top: "0" });
    Object.assign(this.overlay.style, { position: "absolute", left: "0", top: "0", width: "100%", height: "100%", pointerEvents: "none", zIndex: "2" });
    this.area.append(this.overlay);
    this.resizes = new ResizeObserver(() => this.fit());
    this.resizes.observe(this.area);
    this.frameId = requestAnimationFrame(() => this.drawOverlay());
  }

  /** Stop following the page. The stage can't be used afterwards. */
  dispose(): void {
    this.resizes.disconnect();
    cancelAnimationFrame(this.frameId);
    this.overlay.remove();
  }

  /** Show an event's effect on the canvas. Events about anything else are ignored. */
  apply(msg: ServerMsg): void {
    switch (msg.type) {
      case "stencil":
        if (this.stencils.get(msg.id)?.url !== msg.png) this.stencils.set(msg.id, { url: msg.png, mask: null, loading: null });
        void this.loadStencil(msg.id);
        break;
      case "stroke_begin":
        this.penOut = true;
        this.begin(msg.id, msg.style);
        break;
      case "pen":
        this.penOut = true;
        this.pen = { ...this.pen, x: msg.x, y: msg.y, down: msg.down };
        if (msg.id !== undefined && msg.samples) this.addSamples(msg.id, msg.samples);
        break;
      case "stroke_end":
        this.end(msg.id);
        break;
      case "stroke_cancel":
        this.cancel(msg.id);
        break;
      case "layer_snapshot":
        this.setLayerImage(msg.layer, msg.png);
        break;
      case "fill_tap":
        this.ripple(msg.x, msg.y, msg.color, msg.rect);
        break;
      case "paper":
        this.setPaper(msg.color);
        break;
      case "finished":
        this.penOut = false; // put down, so nothing lies on the picture
        break;
    }
  }

  /** Resolves once every layer change so far is on the canvas. */
  ready(): Promise<unknown> {
    return this.queue;
  }

  /** Lay out a new sheet. A recording is drawn with its own generation of brushes. */
  setup(spec: CanvasSpec, brushes = BRUSH_GENERATION): void {
    this.raster = rasterOf(brushes);
    if (spec.width !== this.spec.width || spec.height !== this.spec.height) this.fitted = true;
    this.spec = spec;
    this.el.replaceChildren();
    this.el.style.width = `${spec.width}px`;
    this.el.style.height = `${spec.height}px`;
    this.el.style.background = spec.paper;
    this.layers = {} as Record<LayerName, HTMLCanvasElement>;
    this.groups = {} as Record<LayerName, HTMLElement>;
    for (const l of LAYERS) {
      const group = document.createElement("div");
      Object.assign(group.style, { position: "absolute", inset: "0", isolation: "isolate", zIndex: String(Z[l]), opacity: l === "sketch" ? String(SKETCH_OPACITY) : "" });
      group.hidden = this.hidden.has(l);
      group.append((this.layers[l] = makeCanvas(spec.width, spec.height)));
      this.groups[l] = group;
      this.el.append(group);
    }
    this.wetRaw = makeCanvas(spec.width, spec.height);
    this.dryScratch = makeCanvas(spec.width, spec.height);
    this.smudgeSource = makeCanvas(spec.width, spec.height);
    this.dryingSmudge = null;
    this.wetShow = makeCanvas(spec.width, spec.height);
    this.el.append(this.wetShow);
    this.active?.pen?.done();
    this.active = null;
    this.stencils.clear();
    this.ripples = [];
    this.queue = Promise.resolve();
    this.waiting = 0;
    this.fit();
  }

  setPaper(color: string): void {
    this.spec = { ...this.spec, paper: color };
    this.el.style.background = color;
  }

  /** Room around the sheet: what was asked for, or a little of the area's own size. */
  get pad(): Pad {
    if (this.margin) return this.margin;
    const p = Math.min(22, Math.round(Math.min(this.area.clientWidth, this.area.clientHeight) * 0.05));
    return { top: p, right: p, bottom: p, left: p };
  }

  /** Lay the sheet out again after its area, or the sheet itself, changed size. A closer look stays where it was. */
  fit(): void {
    const area = { width: this.area.clientWidth, height: this.area.clientHeight };
    const whole = fitView(area, this.spec, this.pad);
    this.fitScale = whole.scale;
    const moved = this.fitted ? whole : recenter(this.view, this.areaSize, area);
    this.areaSize = area;
    this.look(moved);
  }

  /** Show the sheet from here. Zoomed all the way out, the whole sheet is fitted into its area. */
  look(v: View): void {
    this.fitted = v.scale <= this.fitScale * 1.001;
    this.view = this.fitted ? fitView(this.areaSize, this.spec, this.pad) : clampView(v, this.areaSize, this.spec, this.pad);
    const { scale, x, y } = this.view;
    this.frame.style.width = `${this.spec.width * scale}px`;
    this.frame.style.height = `${this.spec.height * scale}px`;
    this.frame.style.transform = `translate(${x}px, ${y}px)`;
    this.el.style.transform = `scale(${scale})`;
    this.onview?.();
  }

  /** Show or put aside a layer, for the person watching only. */
  showLayer(layer: LayerName, on: boolean): void {
    if (on) this.hidden.delete(layer);
    else this.hidden.add(layer);
    this.groups[layer].hidden = !on;
  }

  /** Layer changes happen strictly in arrival order, even when an image must decode first. */
  private enqueue(job: () => Promise<void> | void): void {
    const { layers } = this;
    // once setup() has laid out a new sheet, what was waiting for the old one is dropped
    this.waiting++;
    this.queue = this.queue
      .then(() => (this.layers === layers ? job() : undefined))
      .catch((err) => console.error(err))
      .then(() => {
        if (this.layers === layers) this.waiting--;
      });
  }

  setLayerImage(layer: LayerName, url: string | null): void {
    this.enqueue(async () => {
      const c = ctx(this.layers[layer]);
      if (!url) {
        c.clearRect(0, 0, this.spec.width, this.spec.height);
        return;
      }
      const img = new Image();
      img.src = url;
      await img.decode();
      c.clearRect(0, 0, this.spec.width, this.spec.height);
      c.drawImage(img, 0, 0);
    });
  }

  /** The mask with this id, ready to use, or null if it never came or can't be read. */
  private loadStencil(id: number): Promise<Surface | null> {
    const s = this.stencils.get(id);
    if (!s) return Promise.resolve(null);
    this.stencils.delete(id);
    this.stencils.set(id, s); // the most recently used last
    s.loading ??= (async () => {
      const img = new Image();
      img.src = s.url;
      await img.decode();
      const c = makeCanvas(this.spec.width, this.spec.height);
      ctx(c).drawImage(img, 0, 0);
      return (s.mask = surface(c));
    })().catch((err: unknown) => {
      console.error("a mask could not be read:", err);
      return null;
    });
    for (const old of [...this.stencils.values()].slice(0, -DECODED_STENCILS)) old.mask = old.loading = null;
    return s.loading;
  }

  begin(id: number, style: StrokeStyle): void {
    this.active?.pen?.done();
    ctx(this.wetRaw).clearRect(0, 0, this.spec.width, this.spec.height);
    ctx(this.wetShow).clearRect(0, 0, this.spec.width, this.spec.height);
    const eraser = style.brush === "eraser";
    const s = this.wetShow.style;
    const all = style.layer === "all";
    s.zIndex = all ? "9" : "";
    (all ? this.el : this.groups[style.layer as LayerName]).append(this.wetShow);
    s.opacity = String(style.opacity * (eraser ? 0.92 : 1));
    s.mixBlendMode = CSS_BLEND[style.blend ?? BRUSH_PRESETS[style.brush].composite];
    const a: ActiveStroke = { id, style, samples: [], pen: null, rect: null, clean: false };
    this.active = a;
    const mask = style.stencil === undefined ? undefined : this.stencils.get(style.stencil)?.mask;
    if (mask !== null) this.wetPen(a, mask);
    else {
      void this.loadStencil(style.stencil!).then((loaded) => {
        if (this.active === a && loaded) this.wetPen(a, loaded);
      });
    }
    this.pen = { ...this.pen, brush: style.brush, color: style.color, size: style.size, down: true };
    this.ear?.begin(style);
  }

  /** Put the pen of a stroke on the paper, and draw what it has done so far. */
  private wetPen(a: ActiveStroke, mask: Surface | undefined): void {
    const { style } = a;
    a.mask = mask;
    a.clean = this.waiting === 0;
    let source: Surface | undefined;
    if (style.brush === "smudge") {
      source = this.copyForSmudge(style, this.smudgeSource);
      if (mask) this.raster.applyStencil(ctxOf(source), { x: 0, y: 0, w: this.spec.width, h: this.spec.height }, mask);
    }
    a.pen = this.raster.pen(ctx(this.wetRaw), style, style.brush === "eraser" ? this.spec.paper : undefined, source);
    const rect = a.pen.add(a.samples);
    if (rect) this.refreshWet(rect, a);
  }

  /** A smudge dries from a copy of its own: the next one may have begun on the other. */
  private drySmudge(): HTMLCanvasElement {
    return (this.dryingSmudge ??= makeCanvas(this.spec.width, this.spec.height));
  }

  /** The layer a smudge rubs, as it is now. */
  private copyForSmudge(style: StrokeStyle, into: HTMLCanvasElement): Surface {
    const c = ctx(into);
    c.clearRect(0, 0, this.spec.width, this.spec.height);
    c.drawImage(this.layers[style.layer === "all" ? "paint" : style.layer], 0, 0);
    return surface(into);
  }

  addSamples(id: number, packed: PackedSample[]): void {
    const a = this.active;
    if (!a || a.id !== id) return;
    this.ear?.move(packed);
    const samples = packed.map(unpackSample);
    const from = a.samples.at(-1) ?? samples[0];
    const to = samples.at(-1);
    if (from && to && Math.hypot(to.x - from.x, to.y - from.y) > 0.5) this.heading = Math.atan2(to.y - from.y, to.x - from.x);
    a.samples.push(...samples);
    const rect = a.pen?.add(samples);
    if (rect) this.refreshWet(rect, a);
  }

  /** Copy the wet stroke into the visible wet canvas for `rect`, as grain and mask will leave it. */
  private refreshWet(r: Rect, a: ActiveStroke): void {
    a.rect = unionRect(a.rect, r);
    const c = clampRect(r, this.spec.width, this.spec.height);
    if (!c) return;
    const show = ctx(this.wetShow);
    show.clearRect(c.x, c.y, c.w, c.h);
    show.drawImage(this.wetRaw, c.x, c.y, c.w, c.h, c.x, c.y, c.w, c.h);
    this.raster.settle(show, c, a.style, a.mask);
  }

  end(id: number): void {
    const a = this.active;
    if (!a || a.id !== id) return;
    this.ear?.lift();
    this.active = null;
    a.pen?.done();
    const { style, samples } = a;
    this.pen = { ...this.pen, down: false };
    if (a.pen && a.clean && !this.waiting) {
      // nothing else is on its way to the layers: dry what is on the wet canvas, which saves drawing a long stroke again
      if (a.rect) this.raster.dryWet(strokeTargets(style.layer).map((l) => ctx(this.layers[l])), surface(this.wetRaw), style, a.rect, a.mask);
      ctx(this.wetShow).clearRect(0, 0, this.spec.width, this.spec.height);
      return;
    }
    // hold on to the mask now: the ones after it may push it out before its turn comes
    const mask = style.stencil === undefined ? null : (a.mask ?? this.loadStencil(style.stencil));
    this.enqueue(async () => {
      const stencil = mask instanceof Promise ? await mask : mask;
      if (style.stencil !== undefined && !stencil) return; // its mask is lost: better no mark than one that spills
      const targets = strokeTargets(style.layer).map((l) => ctx(this.layers[l]));
      const source = style.brush === "smudge" ? this.copyForSmudge(style, this.drySmudge()) : undefined;
      this.raster.renderStroke(targets, surface(this.dryScratch), style, samples, source, stencil ?? undefined);
    });
    // the dry job runs in a microtask, before the next frame paints
    this.enqueue(() => {
      if (this.active) return;
      ctx(this.wetRaw).clearRect(0, 0, this.spec.width, this.spec.height);
      ctx(this.wetShow).clearRect(0, 0, this.spec.width, this.spec.height);
    });
  }

  cancel(id: number): void {
    if (this.active?.id !== id) return;
    this.ear?.lift();
    this.active.pen?.done();
    this.active = null;
    ctx(this.wetRaw).clearRect(0, 0, this.spec.width, this.spec.height);
    ctx(this.wetShow).clearRect(0, 0, this.spec.width, this.spec.height);
    this.pen = { ...this.pen, down: false };
  }

  ripple(x: number, y: number, color: string, rect: Rect | null): void {
    this.ear?.tap(x);
    const r = rect ? Math.hypot(rect.w, rect.h) / 2 : 60;
    this.ripples.push({ x, y, color, t0: performance.now(), r: Math.min(220, Math.max(30, r)) });
  }

  /** The pen and the fill ripples, redrawn whenever something about them changed. */
  private drawOverlay(): void {
    this.frameId = requestAnimationFrame(() => this.drawOverlay());
    const now = performance.now();
    this.ripples = this.ripples.filter((rp) => now - rp.t0 < 700);
    const alpha = this.penOut ? 1 : 0;
    this.penAlpha += Math.abs(alpha - this.penAlpha) < 0.02 ? alpha - this.penAlpha : (alpha - this.penAlpha) * 0.15;
    const { scale, x, y } = this.view;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(this.areaSize.width * dpr);
    const h = Math.round(this.areaSize.height * dpr);
    const p = this.pen;
    const key = [scale, x, y, w, h, this.penAlpha, p.x, p.y, p.down, p.brush, p.color, p.size].join();
    if (key === this.overlayKey && !this.ripples.length) return;
    this.overlayKey = this.ripples.length ? "" : key;
    if (this.overlay.width !== w || this.overlay.height !== h) Object.assign(this.overlay, { width: w, height: h });
    const c = this.overlay.getContext("2d")!;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, this.areaSize.width, this.areaSize.height);
    for (const rp of this.ripples) {
      const u = (now - rp.t0) / 700;
      c.save();
      c.globalAlpha = 0.6 * (1 - u);
      c.strokeStyle = rp.color;
      c.lineWidth = 3;
      c.beginPath();
      c.arc(rp.x * scale + x, rp.y * scale + y, 6 + rp.r * scale * u, 0, Math.PI * 2);
      c.stroke();
      c.restore();
    }
    if (this.penAlpha <= 0) return;
    c.globalAlpha = this.penAlpha;
    drawPen(c, p, p.x * scale + x, p.y * scale + y, scale, this.heading);
    c.globalAlpha = 1;
  }
}
