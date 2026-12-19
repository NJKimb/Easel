// The brush engine. Runs unchanged on the server (@napi-rs/canvas) and in the browser.
//
// A stroke is stamped as dabs into a "wet" buffer in its own color. When the pen lifts,
// paper grain is bitten out of the wet buffer and it "dries" onto its layer with the
// brush's opacity and blend mode. Because the whole stroke dries at once, a translucent
// stroke stays even where its own dabs overlap.

import { BRUSH_PRESETS, dabAlpha, dabRadius, type BrushPreset, type BrushTip } from "./brushes.js";
import { hashUnit } from "./rng.js";
import { hexToRgb } from "./color.js";
import { clampRect, LAYERS, SKETCH_OPACITY, type LayerName, type Rect, type Sample, type StrokeStyle } from "./types.js";

/** The subset of CanvasRenderingContext2D the engine uses. Both canvas backends satisfy it. */
export interface Ctx2D {
  globalAlpha: number;
  globalCompositeOperation: string;
  fillStyle: unknown;
  strokeStyle: unknown;
  lineWidth: number;
  lineCap: string;
  imageSmoothingEnabled: boolean;
  save(): void;
  restore(): void;
  beginPath(): void;
  closePath(): void;
  rect(x: number, y: number, w: number, h: number): void;
  arc(x: number, y: number, r: number, a0: number, a1: number): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  fill(): void;
  stroke(): void;
  clip(): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  setLineDash(segments: number[]): void;
  drawImage(image: unknown, ...args: number[]): void;
  createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): {
    addColorStop(offset: number, color: string): void;
  };
  getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray; width: number; height: number };
  putImageData(data: unknown, x: number, y: number): void;
}

export interface Surface {
  width: number;
  height: number;
  getContext(type: "2d"): unknown;
}

export type SurfaceFactory = (width: number, height: number) => Surface;

export function ctxOf(s: Surface): Ctx2D {
  return s.getContext("2d") as Ctx2D;
}

/**
 * View a backend canvas (@napi-rs/canvas or HTMLCanvasElement) as a Surface. Their own
 * getContext signatures are too specific for TypeScript to see that they fit.
 */
export function surface(canvas: object): Surface {
  return canvas as Surface;
}

const SPRITE_RADIUS = 64;
const GRAIN_TILE = 256;
/** How far pieces of a flat stroke overlap, in px, so no anti-aliased seam shows between them. */
const FLAT_OVERLAP = 1.5;
/** Flat strokes keep pointed corners up to this ratio of corner reach to half-width (3 = a 141° turn); sharper ones are cut off. */
const FLAT_MITER = 3;

export class Raster {
  private sprites = new Map<string, Surface>();
  private grainTile: Surface | null = null;
  private smudgeScratch: Surface | null = null;

  constructor(private readonly makeSurface: SurfaceFactory) {}

  /** Reusable scratch surface for smudge dabs, grown as needed. */
  smudgeBuffer(minSize: number): Surface {
    if (!this.smudgeScratch || this.smudgeScratch.width < minSize || this.smudgeScratch.height < minSize) {
      const size = Math.max(64, Math.ceil(minSize / 64) * 64);
      this.smudgeScratch = this.makeSurface(size, size);
    }
    return this.smudgeScratch;
  }

  /** A soft round dab in one color, cached per (color, hardness). */
  sprite(color: string, hardness: number): Surface {
    const key = `${color}|${hardness}`;
    let s = this.sprites.get(key);
    if (s) return s;
    const size = SPRITE_RADIUS * 2;
    s = this.makeSurface(size, size);
    const ctx = ctxOf(s);
    const g = ctx.createRadialGradient(SPRITE_RADIUS, SPRITE_RADIUS, 0, SPRITE_RADIUS, SPRITE_RADIUS, SPRITE_RADIUS);
    const rgb = hexToRgbString(color);
    const h = Math.max(0.01, Math.min(0.98, hardness));
    g.addColorStop(0, `rgba(${rgb},1)`);
    g.addColorStop(h, `rgba(${rgb},1)`);
    if (hardness < 0.95) {
      // Smooth cosine falloff eliminates Mach-band rings on soft brushes.
      const steps = 8;
      for (let i = 1; i < steps; i++) {
        const t = i / steps;
        const offset = h + (1 - h) * t;
        const alpha = 0.5 * (1 + Math.cos(Math.PI * t));
        g.addColorStop(Math.min(0.999, offset), `rgba(${rgb},${alpha.toFixed(4)})`);
      }
    }
    g.addColorStop(1, `rgba(${rgb},0)`);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    if (this.sprites.size > 64) this.sprites.clear();
    this.sprites.set(key, s);
    return s;
  }

  /** A tileable paper-tooth texture: white pixels with alpha = how much a light touch skips them. */
  grain(): Surface {
    if (this.grainTile) return this.grainTile;
    const n = GRAIN_TILE;
    const valueNoise = (x: number, y: number, sx: number, sy: number, seed: number): number => {
      const gx = n / sx;
      const gy = n / sy;
      const fx = x / sx;
      const fy = y / sy;
      const ix = Math.floor(fx);
      const iy = Math.floor(fy);
      const tx = fx - ix;
      const ty = fy - iy;
      const ux = tx * tx * (3 - 2 * tx);
      const uy = ty * ty * (3 - 2 * ty);
      const x0 = ((ix % gx) + gx) % gx;
      const x1 = (x0 + 1) % gx;
      const y0 = ((iy % gy) + gy) % gy;
      const y1 = (y0 + 1) % gy;
      const a = hashUnit(x0, y0, seed);
      const b = hashUnit(x1, y0, seed);
      const c = hashUnit(x0, y1, seed);
      const d = hashUnit(x1, y1, seed);
      return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
    };
    const raw = new Float32Array(n * n);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        // Multi-octave seamless paper texture: broad sheet undulation, horizontal fibres,
        // medium cold-press tooth, and fine speckle.
        const broad = valueNoise(x, y, 32, 32, 313);
        const fiber = valueNoise(x, y, 8, 2, 911);
        const tooth = valueNoise(x, y, 4, 4, 2027);
        const fine = hashUnit(x, y, 4243);
        raw[y * n + x] = broad * 0.22 + fiber * 0.3 + tooth * 0.24 + fine * 0.24;
      }
    }
    // Seamless wrap-around 3x3 Gaussian blur keeps tooth crisp without harsh pixel noise.
    const blurred = new Float32Array(n * n);
    for (let y = 0; y < n; y++) {
      const ym = ((y - 1 + n) % n) * n;
      const y0 = y * n;
      const yp = ((y + 1) % n) * n;
      for (let x = 0; x < n; x++) {
        const xm = (x - 1 + n) % n;
        const xp = (x + 1) % n;
        const sum =
          raw[ym + xm] + raw[ym + x] * 2 + raw[ym + xp] +
          raw[y0 + xm] * 2 + raw[y0 + x] * 4 + raw[y0 + xp] * 2 +
          raw[yp + xm] + raw[yp + x] * 2 + raw[yp + xp];
        blurred[y0 + x] = sum / 16;
      }
    }
    const tile = this.makeSurface(n, n);
    const ctx = ctxOf(tile);
    const img = ctx.getImageData(0, 0, n, n);
    for (let i = 0; i < n * n; i++) {
      // Smooth S-curve capped below 1 so dense cores retain rich pigment while tooth still reads.
      const t = Math.max(0, Math.min(1, (blurred[i] - 0.36) / 0.42));
      const v = t * t * (3 - 2 * t) * 0.85;
      img.data[i * 4] = 255;
      img.data[i * 4 + 1] = 255;
      img.data[i * 4 + 2] = 255;
      img.data[i * 4 + 3] = Math.round(v * 255);
    }
    ctx.putImageData(img, 0, 0);
    this.grainTile = tile;
    return tile;
  }

  /** Bite paper grain out of everything in `rect` (grain is anchored to canvas coordinates). */
  applyGrain(ctx: Ctx2D, rect: Rect, amount: number): void {
    if (amount <= 0) return;
    const tile = this.grain();
    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.w, rect.h);
    ctx.clip();
    ctx.globalCompositeOperation = "destination-out";
    ctx.globalAlpha = Math.max(0, Math.min(1, amount));
    const x0 = Math.floor(rect.x / GRAIN_TILE) * GRAIN_TILE;
    const y0 = Math.floor(rect.y / GRAIN_TILE) * GRAIN_TILE;
    for (let y = y0; y < rect.y + rect.h; y += GRAIN_TILE) {
      for (let x = x0; x < rect.x + rect.w; x += GRAIN_TILE) {
        ctx.drawImage(tile, x, y);
      }
    }
    ctx.restore();
  }

  /** Dry a wet stroke onto a layer. The caller clears the wet buffer once every target has it. */
  dry(layer: Ctx2D, wet: Surface, style: StrokeStyle, rect: Rect): void {
    const preset = BRUSH_PRESETS[style.brush];
    layer.save();
    layer.globalAlpha = style.opacity;
    layer.globalCompositeOperation = style.blend ?? preset.composite;
    layer.drawImage(wet, rect.x, rect.y, rect.w, rect.h, rect.x, rect.y, rect.w, rect.h);
    layer.restore();
  }

  /** Render a whole stroke straight onto its target layers (server commit, undo replay, late join). */
  renderStroke(
    targets: Ctx2D[],
    wet: Surface,
    style: StrokeStyle,
    samples: Sample[],
    smudgeSource?: Surface,
  ): Rect | null {
    const wctx = ctxOf(wet);
    const pen = new StrokeRenderer(this, wctx, style, undefined, smudgeSource);
    const rect = pen.add(samples);
    if (!rect) return null;
    const clipped = clampRect(rect, wet.width, wet.height);
    if (!clipped) return null;
    this.applyGrain(wctx, clipped, BRUSH_PRESETS[style.brush].grain);
    for (const t of targets) this.dry(t, wet, style, clipped);
    wctx.clearRect(clipped.x, clipped.y, clipped.w, clipped.h);
    return clipped;
  }
}

/** One dab to stamp: where, how big, how opaque, and which dab of the stroke it is (for repeatable texture). */
interface Dab {
  x: number;
  y: number;
  r: number;
  a: number;
  idx: number;
  seed: number;
  color: string;
}

/** Stamps dabs for one stroke, incrementally: feed it samples as the pen moves. */
export class StrokeRenderer {
  private readonly preset: BrushPreset;
  private last: Sample | null = null;
  private toNext = 0;
  private dirX = 1;
  private dirY = 0;
  private hasMoved = false;
  private dabIndex = 0;
  /** where a flat stroke started, and which way it first went */
  private flatStart: { x: number; y: number; dirX: number; dirY: number } | null = null;
  private flatDotted = false;

  constructor(
    private readonly raster: Raster,
    private readonly wet: Ctx2D,
    private readonly style: StrokeStyle,
    /** draw the dabs in this color instead (the viewer previews erasing in the paper color) */
    private readonly colorOverride?: string,
    /** optional snapshot of the layer before the stroke, sampled by the smudge brush */
    private readonly smudgeSource?: Surface,
  ) {
    this.preset = BRUSH_PRESETS[style.brush];
  }

  /** Stamp dabs for new samples. Returns the rect touched by this call, or null. */
  add(samples: Sample[]): Rect | null {
    if (this.preset.tip === "flat") return this.addFlat(samples);
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    const stamp = (x: number, y: number, p: number) => {
      const r = this.stamp(x, y, p);
      if (r < 0) return;
      x0 = Math.min(x0, x - r - 1);
      y0 = Math.min(y0, y - r - 1);
      x1 = Math.max(x1, x + r + 1);
      y1 = Math.max(y1, y + r + 1);
    };
    for (const s of samples) {
      if (!this.last) {
        stamp(s.x, s.y, s.p);
        this.last = s;
        this.toNext = this.spacing(s.p);
        continue;
      }
      const a = this.last;
      const dx = s.x - a.x;
      const dy = s.y - a.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 1e-6) {
        this.last = s;
        continue;
      }
      const ux = dx / dist;
      const uy = dy / dist;
      if (!this.hasMoved) {
        this.dirX = ux;
        this.dirY = uy;
        this.hasMoved = true;
      } else {
        const sx = this.dirX * 0.35 + ux * 0.65;
        const sy = this.dirY * 0.35 + uy * 0.65;
        const sl = Math.hypot(sx, sy);
        if (sl > 1e-6) {
          this.dirX = sx / sl;
          this.dirY = sy / sl;
        } else {
          this.dirX = ux;
          this.dirY = uy;
        }
      }
      let pos = this.toNext;
      while (pos <= dist) {
        const u = pos / dist;
        const p = a.p + (s.p - a.p) * u;
        stamp(a.x + dx * u, a.y + dy * u, p);
        pos += this.spacing(p);
      }
      this.toNext = pos - dist;
      this.last = s;
    }
    if (x0 === Infinity) return null;
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  /**
   * A flat tip held square to the stroke. It is laid down as one piece per sample instead of
   * spaced dabs, so the paint stops exactly at the first and last points.
   */
  private addFlat(samples: Sample[]): Rect | null {
    const r = dabRadius(this.preset, this.style.size, 1);
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    const ctx = this.wet;
    ctx.globalAlpha = 1;
    ctx.fillStyle = this.colorOverride ?? this.style.color;
    const piece = (pts: [number, number][]) => {
      ctx.beginPath();
      pts.forEach(([x, y], i) => {
        if (i) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
        x0 = Math.min(x0, x - 1);
        y0 = Math.min(y0, y - 1);
        x1 = Math.max(x1, x + 1);
        y1 = Math.max(y1, y + 1);
      });
      ctx.closePath();
      ctx.fill();
    };
    /** Fill the open wedge on the outside of a turn at (x, y), from direction a to direction b. */
    const corner = (x: number, y: number, ax: number, ay: number, bx: number, by: number, back: number, ahead: number) => {
      const cross = ax * by - ay * bx;
      const dot = ax * bx + ay * by;
      if (Math.abs(cross) < 1e-4) return;
      const side = cross > 0 ? r : -r;
      const pax = x + ay * side;
      const pay = y - ax * side;
      const pbx = x + by * side;
      const pby = y - bx * side;
      const pts: [number, number][] = [
        [x - ax * back, y - ay * back],
        [pax - ax * back, pay - ay * back],
        [pax, pay],
      ];
      if (Math.sqrt(2 / (1 + dot)) <= FLAT_MITER) {
        pts.push([x + ((ay + by) * side) / (1 + dot), y - ((ax + bx) * side) / (1 + dot)]);
      }
      pts.push([pbx, pby], [pbx + bx * ahead, pby + by * ahead], [x + bx * ahead, y + by * ahead]);
      piece(pts);
    };

    for (const s of samples) {
      const a = this.last;
      if (!a) {
        this.last = s;
        continue;
      }
      const dist = Math.hypot(s.x - a.x, s.y - a.y);
      if (dist < 1e-6) {
        // a pen that rests where it landed is a dot: one upright square
        if (!this.hasMoved && !this.flatDotted) {
          this.flatDotted = true;
          piece([[s.x - r, s.y - r], [s.x + r, s.y - r], [s.x + r, s.y + r], [s.x - r, s.y + r]]);
        }
        continue;
      }
      const ux = (s.x - a.x) / dist;
      const uy = (s.y - a.y) / dist;
      let back = 0;
      if (this.hasMoved) {
        const reach = Math.min(FLAT_OVERLAP, dist);
        corner(a.x, a.y, this.dirX, this.dirY, ux, uy, reach, reach);
        // on a sharp turn, reaching back would poke out past the corner
        if (this.dirX * ux + this.dirY * uy > 0.9) back = reach;
      } else {
        this.flatStart = { x: a.x, y: a.y, dirX: ux, dirY: uy };
      }
      const bx = a.x - ux * back;
      const by = a.y - uy * back;
      piece([[bx - uy * r, by + ux * r], [s.x - uy * r, s.y + ux * r], [s.x + uy * r, s.y - ux * r], [bx + uy * r, by - ux * r]]);
      this.dirX = ux;
      this.dirY = uy;
      const st = this.flatStart;
      // back where it started: the outline is closed, so that corner is a corner too
      if (this.hasMoved && st && Math.hypot(s.x - st.x, s.y - st.y) < 0.05) {
        corner(s.x, s.y, ux, uy, st.dirX, st.dirY, Math.min(FLAT_OVERLAP, dist), Math.min(FLAT_OVERLAP, dist));
      }
      this.hasMoved = true;
      this.last = s;
    }
    return x0 === Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  private spacing(p: number): number {
    return Math.max(0.35, 2 * dabRadius(this.preset, this.style.size, p) * this.preset.spacing);
  }

  /** Stamp one dab of this brush's tip. Returns how far it reaches from (x, y), or -1 if it stamped nothing. */
  private stamp(x: number, y: number, p: number): number {
    const dab: Dab = {
      x,
      y,
      r: dabRadius(this.preset, this.style.size, p),
      a: dabAlpha(this.preset, p),
      idx: this.dabIndex++,
      seed: this.style.seed,
      // eraser strokes are drawn in black on the wet buffer; only their alpha matters
      color: this.colorOverride ?? (this.style.brush === "eraser" ? "#000000" : this.style.color),
    };
    const tip = this.preset.tip ?? "round";
    const extent = tip === "flat" ? -1 : this.tips[tip](dab);
    this.wet.globalAlpha = 1;
    return extent;
  }

  /** How each tip lays down a dab. A new tip is one more entry here (and in BrushTip). Flat strokes go through addFlat. */
  private readonly tips: Record<Exclude<BrushTip, "flat">, (d: Dab) => number> = {
    round: (d) => this.roundDab(d),
    bristle: (d) => this.bristleDab(d),
    charcoal: (d) => this.charcoalDab(d),
    rake: (d) => this.rakeDab(d),
    smudge: (d) => this.smudgeDab(d),
  };

  /** A single soft or hard round dab. */
  private roundDab({ x, y, r, a, color }: Dab): number {
    const ctx = this.wet;
    ctx.globalAlpha = a;
    if (this.preset.hardness >= 0.95) {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.drawImage(this.raster.sprite(color, this.preset.hardness), x - r, y - r, r * 2, r * 2);
    }
    return r;
  }

  /** Five jittered sub-dabs spread across the stroke, like loose bristles. */
  private bristleDab({ x, y, r, a, idx, seed, color }: Dab): number {
    const ctx = this.wet;
    const sprite = this.raster.sprite(color, this.preset.hardness);
    const nx = -this.dirY;
    const ny = this.dirX;
    const count = 5;
    let maxExtent = r;
    for (let i = 0; i < count; i++) {
      const frac = (i / (count - 1)) * 2 - 1;
      const jn = (hashUnit(seed, idx, i * 3 + 1) - 0.5) * 0.42 * r;
      const jt = (hashUnit(seed, idx, i * 3 + 2) - 0.5) * 0.48 * r;
      const across = frac * 0.65 * r + jn;
      const ox = x + this.dirX * jt + nx * across;
      const oy = y + this.dirY * jt + ny * across;
      const sr = Math.max(0.5, r * (0.34 + 0.24 * hashUnit(seed, idx, i * 3 + 3)));
      ctx.globalAlpha = Math.min(1, a * (0.55 + 0.75 * hashUnit(seed, idx, i * 5 + 7)));
      ctx.drawImage(sprite, ox - sr, oy - sr, sr * 2, sr * 2);
      maxExtent = Math.max(maxExtent, Math.hypot(ox - x, oy - y) + sr);
    }
    return maxExtent;
  }

  /** A random cluster of small grainy specks. */
  private charcoalDab({ x, y, r, a, idx, seed, color }: Dab): number {
    const ctx = this.wet;
    const sprite = this.raster.sprite(color, 0.75);
    const count = 5 + Math.floor(hashUnit(seed, idx, 99) * 3);
    let maxExtent = r;
    for (let i = 0; i < count; i++) {
      const ang = hashUnit(seed, idx, i * 4 + 1) * Math.PI * 2;
      const dist = Math.sqrt(hashUnit(seed, idx, i * 4 + 2)) * r * 0.78;
      const ox = x + Math.cos(ang) * dist;
      const oy = y + Math.sin(ang) * dist;
      const sr = Math.max(0.45, r * (0.24 + 0.34 * hashUnit(seed, idx, i * 4 + 3)));
      ctx.globalAlpha = Math.min(1, a * (0.45 + 0.85 * hashUnit(seed, idx, i * 4 + 4)));
      ctx.drawImage(sprite, ox - sr, oy - sr, sr * 2, sr * 2);
      maxExtent = Math.max(maxExtent, dist + sr);
    }
    return maxExtent;
  }

  /** Five evenly spaced strands across the stroke, each keeping its width and tone along it. */
  private rakeDab({ x, y, r, a, idx, seed, color }: Dab): number {
    const ctx = this.wet;
    const sprite = this.raster.sprite(color, this.preset.hardness);
    const nx = -this.dirY;
    const ny = this.dirX;
    const count = 5;
    let maxExtent = r;
    for (let i = 0; i < count; i++) {
      const frac = (i / (count - 1)) * 2 - 1;
      // Per-bristle width/alpha hashed by (seed, i) so strands stay coherent along the stroke.
      const widthFactor = 0.78 + 0.44 * hashUnit(seed, i, 17);
      const alphaFactor = 0.65 + 0.55 * hashUnit(seed, i, 29);
      const drift = (hashUnit(seed, idx, i * 2 + 1) - 0.5) * 0.08 * r;
      const across = frac * 0.85 * r + drift;
      const ox = x + nx * across;
      const oy = y + ny * across;
      const sr = Math.max(0.4, r * 0.2 * widthFactor);
      ctx.globalAlpha = Math.min(1, a * alphaFactor);
      ctx.drawImage(sprite, ox - sr, oy - sr, sr * 2, sr * 2);
      maxExtent = Math.max(maxExtent, Math.abs(across) + sr);
    }
    return maxExtent;
  }

  /** Picks up paint from just behind the pen (from the layer as it was) and lays it down here. */
  private smudgeDab({ x, y, r, a }: Dab): number {
    if (!this.smudgeSource || !this.hasMoved) return -1;
    const ctx = this.wet;
    const src = this.smudgeSource;
    const diam = r * 2;
    const cx = x - this.dirX * 0.45 * r;
    const cy = y - this.dirY * 0.45 * r;
    const sx = cx - r;
    const sy = cy - r;
    const sx0 = Math.max(0, sx);
    const sy0 = Math.max(0, sy);
    const sx1 = Math.min(src.width, sx + diam);
    const sy1 = Math.min(src.height, sy + diam);
    if (sx1 <= sx0 || sy1 <= sy0) return -1;
    const px = Math.max(2, Math.ceil(diam));
    const scratch = this.raster.smudgeBuffer(px);
    const sctx = ctxOf(scratch);
    const scale = px / diam;
    sctx.save();
    sctx.globalAlpha = 1;
    sctx.globalCompositeOperation = "source-over";
    sctx.clearRect(0, 0, px, px);
    sctx.imageSmoothingEnabled = true;
    sctx.drawImage(src, sx0, sy0, sx1 - sx0, sy1 - sy0, (sx0 - sx) * scale, (sy0 - sy) * scale, (sx1 - sx0) * scale, (sy1 - sy0) * scale);
    sctx.globalCompositeOperation = "destination-in";
    sctx.drawImage(this.raster.sprite("#000000", this.preset.hardness), 0, 0, px, px);
    sctx.restore();
    ctx.globalAlpha = a;
    ctx.drawImage(scratch, 0, 0, px, px, x - r, y - r, diam, diam);
    return r;
  }
}

/** Layers to dry a stroke onto. */
export function strokeTargets(target: StrokeStyle["layer"]): LayerName[] {
  return target === "all" ? [...LAYERS] : [target];
}

/**
 * Paint the stack: paper, then paint, lines, and the faded sketch layer.
 * `only` restricts which layers are shown (paper is always drawn).
 */
export function composite(
  ctx: Ctx2D,
  width: number,
  height: number,
  paper: string,
  layers: Record<LayerName, Surface>,
  only?: readonly LayerName[],
): void {
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
  ctx.fillStyle = paper;
  ctx.fillRect(0, 0, width, height);
  for (const name of LAYERS) {
    if (only && !only.includes(name)) continue;
    ctx.globalAlpha = name === "sketch" ? SKETCH_OPACITY : 1;
    ctx.drawImage(layers[name], 0, 0);
  }
  ctx.restore();
}

function hexToRgbString(hex: string): string {
  const { r, g, b } = hexToRgb(hex);
  return `${r},${g},${b}`;
}
