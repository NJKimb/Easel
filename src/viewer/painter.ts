// Brings a set of layers to any moment of a recording, forward or back. It starts from the
// quickest place (what is there now, a kept copy, a stored picture) and repeats the strokes
// from there with the brushes that drew them, so a moment looks the same however it was reached.

import { brushesOf } from "../shared/generations.js";
import { composite, ctxOf, surface, type Raster, type Surface } from "../shared/raster.js";
import { LAYERS, unpackSample, type LayerName } from "../shared/types.js";
import { makeCanvas } from "./dom.js";
import { Keyframes } from "./keyframes.js";
import { rasterOf } from "./stage.js";
import type { Timeline, WetStroke } from "./timeline.js";

export type Layers = Record<LayerName, HTMLCanvasElement>;

/** Pictures stored with a recording (layers after a fill or undo, stencils), decoded and ready. Only the latest few are kept. */
export class Pictures {
  private readonly ready = new Map<string, ImageBitmap>();
  private readonly missing = new Set<string>();
  private readonly loads = new Map<string, Promise<void>>();

  /** the server can't be reached: what isn't here yet has to wait */
  stalled = false;

  /** `told` is called whenever `stalled` changes. */
  constructor(
    private readonly max = 8,
    private readonly told?: () => void,
  ) {}

  /** A picture, null if the recording doesn't have it, or undefined if it isn't loaded. */
  get(url: string): ImageBitmap | null | undefined {
    return this.missing.has(url) ? null : this.ready.get(url);
  }

  /**
   * Load whichever of these aren't ready. Never throws. What the recording doesn't have is
   * missing from then on; what the server couldn't send just now stays unloaded: ask again.
   */
  async load(urls: readonly string[]): Promise<void> {
    await Promise.all(
      urls.map((url) => {
        const have = this.ready.get(url);
        if (have) {
          // used again: it is the newest now
          this.ready.delete(url);
          this.ready.set(url, have);
          return;
        }
        if (this.missing.has(url)) return;
        let load = this.loads.get(url);
        if (!load) this.loads.set(url, (load = this.fetch(url).finally(() => this.loads.delete(url))));
        return load;
      }),
    );
    for (const [url, picture] of this.ready) {
      if (this.ready.size <= this.max) break;
      if (urls.includes(url)) continue;
      this.ready.delete(url);
      picture.close();
    }
  }

  private async fetch(url: string): Promise<void> {
    let picture: Blob;
    try {
      const res = await fetch(url);
      if (res.status >= 500) throw new Error(`${res.status}`);
      if (!res.ok) return void this.missing.add(url);
      picture = await res.blob();
    } catch {
      this.stall(true);
      await new Promise((r) => setTimeout(r, 1000)); // so that asking again and again isn't a storm
      return;
    }
    this.stall(false);
    try {
      this.ready.set(url, await createImageBitmap(picture));
    } catch {
      this.missing.add(url); // it isn't a picture
    }
  }

  private stall(on: boolean): void {
    if (this.stalled === on) return;
    this.stalled = on;
    this.told?.();
  }

  clear(): void {
    for (const p of this.ready.values()) p.close();
    this.ready.clear();
  }
}

/** How much rendering lies between two kept copies, on the scale of Op.cost (about ms). */
const KEYFRAME_GAP = 10;

export class Painter {
  readonly keyframes: Keyframes;
  /** how many ops each layer has on it */
  private readonly here = Object.fromEntries(LAYERS.map((l) => [l, 0])) as Record<LayerName, number>;
  private readonly kept = Object.fromEntries(LAYERS.map((l) => [l, new Map()])) as Record<LayerName, Map<number, HTMLCanvasElement>>;
  private readonly raster: Raster;
  private readonly wet: HTMLCanvasElement;
  private readonly smudge: HTMLCanvasElement;
  private readonly width: number;
  private readonly height: number;

  /** `layers` must be blank to begin with, and nobody else may draw on them. `copies` bounds the memory: each is one layer. */
  constructor(
    private readonly timeline: Timeline,
    private readonly layers: Layers,
    private readonly pictures: Pictures,
    copies: number,
  ) {
    ({ width: this.width, height: this.height } = timeline.meta.canvas);
    this.keyframes = new Keyframes(timeline.ops, KEYFRAME_GAP, copies);
    this.raster = rasterOf(brushesOf(timeline.meta));
    this.wet = makeCanvas(this.width, this.height);
    this.smudge = makeCanvas(this.width, this.height);
  }

  private start(l: LayerName, n: number) {
    return this.keyframes.start(l, n, this.here[l], this.kept[l].keys());
  }

  /** The stored pictures that paint(n) would use, and compose(…, t) as well if there is a `t`. */
  needs(n: number, t?: number): string[] {
    const { ops, stencils } = this.timeline;
    const urls = new Set<string>();
    const wet = t === undefined ? null : this.timeline.wetAt(t);
    const mask = stencils.get(wet?.stroke.style.stencil ?? -1);
    if (mask) urls.add(mask);
    for (const l of LAYERS) {
      for (let i = this.start(l, n).from; i < n; i++) {
        const op = ops[i]!;
        if (!op.layers.includes(l)) continue;
        const url = op.kind === "picture" ? op.url : stencils.get(op.stroke.style.stencil ?? -1);
        if (url) urls.add(url);
      }
    }
    return [...urls];
  }

  /**
   * Put the first `n` ops on the layers, and nothing else. The pictures it needs must be
   * loaded. Works for about `budget` ms at most: false means there is more to do, so call
   * again (with any `n`; what has been done isn't lost).
   */
  paint(n: number, budget = Infinity): boolean {
    const { ops } = this.timeline;
    const from = {} as Record<LayerName, number>;
    for (const l of LAYERS) {
      const s = this.start(l, n);
      from[l] = s.from;
      if (s.kind === "here") continue;
      const ctx = this.ctx(l);
      ctx.clearRect(0, 0, this.width, this.height);
      if (s.kind === "copy") ctx.drawImage(this.kept[l].get(s.from)!, 0, 0);
      this.here[l] = s.from;
    }
    const until = performance.now() + budget;
    for (let i = Math.min(...LAYERS.map((l) => from[l])); i < n; i++) {
      const op = ops[i]!;
      const targets = op.layers.filter((l) => i >= from[l]);
      if (!targets.length) continue;
      if (op.kind === "stroke") this.dry(op.stroke, targets);
      else this.replace(i, op.url, targets);
      for (const l of LAYERS) if (i >= from[l]) this.here[l] = i + 1;
      for (const l of targets) if (this.keyframes.wants(l, i + 1) && !this.kept[l].has(i + 1)) this.kept[l].set(i + 1, copyOf(this.layers[l]));
      if (performance.now() > until && i + 1 < n) return false;
    }
    for (const l of LAYERS) this.here[l] = n;
    return true;
  }

  private ctx(l: LayerName) {
    return ctxOf(surface(this.layers[l]));
  }

  private dry(stroke: WetStroke, targets: readonly LayerName[], samples = stroke.samples): void {
    const { style } = stroke;
    const mask = this.pictures.get(this.timeline.stencils.get(style.stencil ?? -1) ?? "");
    if (style.stencil !== undefined && !mask) return; // its mask is lost: better no mark than one that spills
    let source: Surface | undefined;
    if (style.brush === "smudge" && style.layer !== "all") {
      source = surface(this.smudge);
      const ctx = ctxOf(source);
      ctx.clearRect(0, 0, this.width, this.height);
      ctx.drawImage(this.layers[style.layer], 0, 0);
    }
    this.raster.renderStroke(targets.map((l) => this.ctx(l)), surface(this.wet), style, samples.map(unpackSample), source, mask ? surface(mask) : undefined);
  }

  /** A fill, an undo or a cleared layer: recorded as a picture of the whole layer. */
  private replace(i: number, url: string, targets: readonly LayerName[]): void {
    const picture = this.pictures.get(url);
    if (!picture) return this.keyframes.lose(i);
    for (const l of targets) {
      const ctx = this.ctx(l);
      ctx.clearRect(0, 0, this.width, this.height);
      ctx.drawImage(picture, 0, 0);
    }
  }

  /**
   * The whole sheet at replay time `t`, unfinished stroke included, on one canvas. For
   * pictures that aren't on a stage, such as the frames of a video. paint() must have
   * brought the layers to `t`.
   */
  compose(out: HTMLCanvasElement, t: number): void {
    const wet = this.timeline.wetAt(t);
    const before = new Map<LayerName, HTMLCanvasElement>();
    if (wet?.count) {
      // dry the unfinished stroke for this one frame, then put its layers back
      const names = LAYERS.filter((l) => wet.stroke.style.layer === "all" || wet.stroke.style.layer === l);
      for (const l of names) before.set(l, copyOf(this.layers[l]));
      this.dry(wet.stroke, names, wet.stroke.samples.slice(0, wet.count));
    }
    composite(ctxOf(surface(out)), this.width, this.height, this.timeline.paperAt(t), this.layers as Record<LayerName, object> as Record<LayerName, Surface>);
    for (const [l, copy] of before) {
      const ctx = this.ctx(l);
      ctx.clearRect(0, 0, this.width, this.height);
      ctx.drawImage(copy, 0, 0);
    }
  }

  /** Let go of the kept copies. */
  dispose(): void {
    for (const l of LAYERS) this.kept[l].clear();
  }
}

function copyOf(c: HTMLCanvasElement): HTMLCanvasElement {
  const copy = makeCanvas(c.width, c.height);
  copy.getContext("2d")!.drawImage(c, 0, 0);
  return copy;
}
