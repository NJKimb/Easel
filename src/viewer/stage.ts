// The stage: the sheet of paper on screen. It renders strokes with the same brush engine
// the server uses, from the same pen samples, as they stream in, and shows the pen moving.
// A page can hold several (the live canvas, and one per recording when comparing).

import { BRUSH_PRESETS } from "../shared/brushes.js";
import type { PenState, ServerMsg } from "../shared/protocol.js";
import { ctxOf, Raster, StrokeRenderer, strokeTargets, surface, type Ctx2D, type Surface } from "../shared/raster.js";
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
} from "../shared/types.js";
import { makeCanvas } from "./dom.js";

const raster = new Raster((w, h) => surface(makeCanvas(w, h)));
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

export class Stage {
  spec: CanvasSpec = { width: 1024, height: 768, paper: "#fbf8f1" };
  layers = {} as Record<LayerName, HTMLCanvasElement>;
  wetRaw = makeCanvas(1, 1);
  wetShow = makeCanvas(1, 1);
  overlay = makeCanvas(1, 1);
  dryScratch = makeCanvas(1, 1);
  smudgeSource = makeCanvas(1, 1);
  private queue: Promise<unknown> = Promise.resolve();
  private readonly el: HTMLElement;
  private readonly frame: HTMLElement;
  private readonly area: HTMLElement;
  private readonly resizes: ResizeObserver;
  private frameId = 0;
  scale = 1;

  active: { id: number; style: StrokeStyle; samples: Sample[]; pen: StrokeRenderer; smudgeSource?: Surface } | null = null;
  pen: PenState = { x: 0, y: 0, down: false, brush: "pencil", color: "#1b1b1f", size: 3 };
  private ripples: { x: number; y: number; color: string; t0: number; r: number }[] = [];

  constructor(host: StageHost) {
    this.el = host.sheet;
    this.frame = host.frame;
    this.area = host.area;
    this.resizes = new ResizeObserver(() => this.fit());
    this.resizes.observe(this.area);
    this.frameId = requestAnimationFrame(() => this.drawOverlay());
  }

  /** Stop following the page. The stage can't be used afterwards. */
  dispose(): void {
    this.resizes.disconnect();
    cancelAnimationFrame(this.frameId);
  }

  /** Show an event's effect on the canvas. Events about anything else are ignored. */
  apply(msg: ServerMsg): void {
    switch (msg.type) {
      case "stroke_begin":
        this.begin(msg.id, msg.style);
        break;
      case "pen":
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
    }
  }

  /** Resolves once every layer change so far is on the canvas. */
  ready(): Promise<unknown> {
    return this.queue;
  }

  setup(spec: CanvasSpec): void {
    this.spec = spec;
    this.el.replaceChildren();
    this.el.style.width = `${spec.width}px`;
    this.el.style.height = `${spec.height}px`;
    this.el.style.background = spec.paper;
    this.layers = {} as Record<LayerName, HTMLCanvasElement>;
    for (const l of LAYERS) {
      const c = makeCanvas(spec.width, spec.height);
      c.style.zIndex = String(Z[l]);
      if (l === "sketch") c.style.opacity = String(SKETCH_OPACITY);
      this.layers[l] = c;
      this.el.append(c);
    }
    this.wetRaw = makeCanvas(spec.width, spec.height);
    this.dryScratch = makeCanvas(spec.width, spec.height);
    this.smudgeSource = makeCanvas(spec.width, spec.height);
    this.wetShow = makeCanvas(spec.width, spec.height);
    this.overlay = makeCanvas(spec.width, spec.height);
    this.overlay.style.zIndex = "10";
    this.el.append(this.wetShow, this.overlay);
    this.active = null;
    this.ripples = [];
    this.queue = Promise.resolve();
    this.fit();
  }

  setPaper(color: string): void {
    this.spec = { ...this.spec, paper: color };
    this.el.style.background = color;
  }

  fit(): void {
    const pad = 44;
    const w = Math.max(100, this.area.clientWidth - pad);
    const h = Math.max(100, this.area.clientHeight - pad);
    this.scale = Math.min(w / this.spec.width, h / this.spec.height, 1.6);
    this.el.style.transform = `scale(${this.scale})`;
    this.frame.style.width = `${Math.round(this.spec.width * this.scale)}px`;
    this.frame.style.height = `${Math.round(this.spec.height * this.scale)}px`;
  }

  /** Layer changes happen strictly in arrival order, even when an image must decode first. */
  private enqueue(job: () => Promise<void> | void): void {
    const { layers } = this;
    // once setup() has laid out a new sheet, what was waiting for the old one is dropped
    this.queue = this.queue.then(() => (this.layers === layers ? job() : undefined)).catch((err) => console.error(err));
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

  begin(id: number, style: StrokeStyle): void {
    const wc = ctx(this.wetRaw);
    wc.clearRect(0, 0, this.spec.width, this.spec.height);
    ctx(this.wetShow).clearRect(0, 0, this.spec.width, this.spec.height);
    const eraser = style.brush === "eraser";
    const s = this.wetShow.style;
    const z = style.layer === "all" ? 9 : Z[style.layer] + 1;
    s.zIndex = String(z);
    s.opacity = String(eraser ? 0.92 : style.opacity * (style.layer === "sketch" ? SKETCH_OPACITY : 1));
    s.mixBlendMode = CSS_BLEND[style.blend ?? BRUSH_PRESETS[style.brush].composite];
    let smudgeSource: Surface | undefined;
    if (style.brush === "smudge") {
      const targetLayer = style.layer === "all" ? "paint" : style.layer;
      const sc = ctx(this.smudgeSource);
      sc.clearRect(0, 0, this.spec.width, this.spec.height);
      sc.drawImage(this.layers[targetLayer], 0, 0);
      smudgeSource = surface(this.smudgeSource);
    }
    this.active = {
      id,
      style,
      samples: [],
      pen: new StrokeRenderer(raster, wc, style, eraser ? this.spec.paper : undefined, smudgeSource),
      smudgeSource,
    };
    this.pen = { ...this.pen, brush: style.brush, color: style.color, size: style.size, down: true };
  }

  addSamples(id: number, packed: PackedSample[]): void {
    const a = this.active;
    if (!a || a.id !== id) return;
    const samples = packed.map(unpackSample);
    a.samples.push(...samples);
    const rect = a.pen.add(samples);
    if (rect) this.refreshWet(rect, a.style);
  }

  /** Copy the wet stroke into the visible wet canvas for `rect`, biting grain out of it. */
  private refreshWet(r: Rect, style: StrokeStyle): void {
    const c = clampRect(r, this.spec.width, this.spec.height);
    if (!c) return;
    const show = ctx(this.wetShow);
    show.clearRect(c.x, c.y, c.w, c.h);
    show.drawImage(this.wetRaw, c.x, c.y, c.w, c.h, c.x, c.y, c.w, c.h);
    if (style.brush !== "eraser" && style.brush !== "smudge") raster.applyGrain(show, c, BRUSH_PRESETS[style.brush].grain);
  }

  end(id: number): void {
    const a = this.active;
    if (!a || a.id !== id) return;
    this.active = null;
    const { style, samples, smudgeSource } = a;
    this.enqueue(() => {
      const targets = strokeTargets(style.layer).map((l) => ctx(this.layers[l]));
      raster.renderStroke(targets, surface(this.dryScratch), style, samples, smudgeSource);
    });
    // the dry job runs in a microtask, before the next frame paints
    this.enqueue(() => {
      if (this.active) return;
      ctx(this.wetRaw).clearRect(0, 0, this.spec.width, this.spec.height);
      ctx(this.wetShow).clearRect(0, 0, this.spec.width, this.spec.height);
    });
    this.pen = { ...this.pen, down: false };
  }

  cancel(id: number): void {
    if (this.active?.id !== id) return;
    this.active = null;
    ctx(this.wetRaw).clearRect(0, 0, this.spec.width, this.spec.height);
    ctx(this.wetShow).clearRect(0, 0, this.spec.width, this.spec.height);
    this.pen = { ...this.pen, down: false };
  }

  ripple(x: number, y: number, color: string, rect: Rect | null): void {
    const r = rect ? Math.hypot(rect.w, rect.h) / 2 : 60;
    this.ripples.push({ x, y, color, t0: performance.now(), r: Math.min(220, Math.max(30, r)) });
  }

  /** The pen cursor and fill ripples, redrawn every frame. */
  private drawOverlay(): void {
    this.frameId = requestAnimationFrame(() => this.drawOverlay());
    const c = ctx(this.overlay);
    c.clearRect(0, 0, this.spec.width, this.spec.height);
    const now = performance.now();
    this.ripples = this.ripples.filter((rp) => now - rp.t0 < 700);
    for (const rp of this.ripples) {
      const u = (now - rp.t0) / 700;
      c.save();
      c.globalAlpha = 0.6 * (1 - u);
      c.strokeStyle = rp.color;
      c.lineWidth = 3;
      c.beginPath();
      c.arc(rp.x, rp.y, 6 + rp.r * u, 0, Math.PI * 2);
      c.stroke();
      c.restore();
    }
    drawPen(c, this.pen, 1 / this.scale);
  }

  /** A composite of what is on screen, for download in replays. */
  snapshot(): HTMLCanvasElement {
    const out = makeCanvas(this.spec.width, this.spec.height);
    const c = ctx(out);
    c.fillStyle = this.spec.paper;
    c.fillRect(0, 0, this.spec.width, this.spec.height);
    for (const l of LAYERS) {
      c.globalAlpha = l === "sketch" ? SKETCH_OPACITY : 1;
      c.drawImage(this.layers[l], 0, 0);
    }
    return out;
  }
}

/** A stylus: the tip sits at the pen position, the barrel leans up and to the right. */
function drawPen(c: Ctx2D, pen: PenState, px: number): void {
  const lift = pen.down ? 0 : 7 * px;
  const tipX = pen.x;
  const tipY = pen.y;
  const r = Math.max(2.2 * px, (pen.size / 2) * 0.9);
  c.save();
  if (!pen.down) {
    // shadow on the paper while hovering
    c.globalAlpha = 0.18;
    c.fillStyle = "#000";
    c.beginPath();
    c.arc(tipX + 2 * px, tipY + 2 * px, 3.5 * px, 0, Math.PI * 2);
    c.fill();
    c.globalAlpha = 1;
  }
  const bx = tipX + lift;
  const by = tipY - lift;
  // barrel
  const len = 46 * px;
  const ang = -Math.PI / 4;
  const ex = bx + Math.cos(ang) * len;
  const ey = by + Math.sin(ang) * len;
  c.lineCap = "round";
  c.strokeStyle = "rgba(255,255,255,0.9)";
  c.lineWidth = 9 * px;
  c.beginPath();
  c.moveTo(bx + Math.cos(ang) * 8 * px, by + Math.sin(ang) * 8 * px);
  c.lineTo(ex, ey);
  c.stroke();
  c.strokeStyle = "#2a2f3a";
  c.lineWidth = 6 * px;
  c.beginPath();
  c.moveTo(bx + Math.cos(ang) * 8 * px, by + Math.sin(ang) * 8 * px);
  c.lineTo(ex, ey);
  c.stroke();
  // nib
  c.fillStyle = pen.brush === "eraser" ? "#f3b7c3" : pen.color;
  c.strokeStyle = "#fff";
  c.lineWidth = 1.5 * px;
  c.beginPath();
  c.arc(bx, by, Math.max(r, 3 * px), 0, Math.PI * 2);
  c.fill();
  c.stroke();
  c.strokeStyle = "rgba(20,24,32,0.75)";
  c.lineWidth = 1 * px;
  c.beginPath();
  c.arc(bx, by, Math.max(r, 3 * px) + 1.5 * px, 0, Math.PI * 2);
  c.stroke();
  c.restore();
}
