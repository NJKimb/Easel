// The brush engine. Runs unchanged on the server (@napi-rs/canvas) and in the browser.
//
// A stroke is stamped as dabs into a "wet" buffer in its own color. When the pen lifts,
// paper grain is bitten out of the wet buffer and it "dries" onto its layer with the
// brush's opacity and blend mode. Because the whole stroke dries at once, a translucent
// stroke stays even where its own dabs overlap. The soft and dry media add up their pigment
// in a film first (see pigment.ts), which is developed into the wet buffer as it grows.

import { BRUSH_PRESETS, dabAlpha, dabDepth, dabRadius, type BrushPreset, type BrushTip } from "./brushes.js";
import { develop, developMargin, Film, Smear, softProfile, type Profile } from "./pigment.js";
import { hashUnit, noise1 } from "./rng.js";
import { hexToRgb } from "./color.js";
import { clamp, clampRect, LAYERS, SKETCH_OPACITY, type BrushName, type LayerName, type Rect, type Sample, type StrokeStyle } from "./types.js";

/** The subset of CanvasRenderingContext2D the engine uses. Both canvas backends satisfy it. */
export interface Ctx2D {
  readonly canvas: { readonly width: number; readonly height: number };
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
  ellipse(x: number, y: number, rx: number, ry: number, rotation: number, a0: number, a1: number): void;
  clip(): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  setLineDash(segments: number[]): void;
  drawImage(image: unknown, ...args: number[]): void;
  createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): {
    addColorStop(offset: number, color: string): void;
  };
  getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray; width: number; height: number };
  createImageData(w: number, h: number): { data: Uint8ClampedArray; width: number; height: number };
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
/** The most droplets one flick of the spatter brush throws. */
export const SPATTER_DROPLETS = 120;

/** Draws one stroke into the wet buffer: feed it samples as the pen moves, then call done(). */
export interface Pen {
  /** Returns the rect touched by these samples, or null. */
  add(samples: Sample[]): Rect | null;
  done(): void;
}

export class Raster {
  private sprites = new Map<string, Surface>();
  private grainTile: Surface | null = null;
  /** films waiting for their next stroke; two strokes can be wet at once (one drying while the next is drawn) */
  private films: Film[] = [];

  constructor(protected readonly makeSurface: SurfaceFactory) {}

  /** A pen for one stroke; see StrokeRenderer for what it takes. */
  pen(wet: Ctx2D, style: StrokeStyle, color?: string, smudgeSource?: Surface): Pen {
    return new StrokeRenderer(this, wet, style, color, smudgeSource);
  }

  protected grainOf(brush: BrushName): number {
    return BRUSH_PRESETS[brush].grain;
  }

  /** A clean film the size of the sheet. Give it back when the stroke is done. */
  takeFilm(width: number, height: number): Film {
    this.films = this.films.filter((f) => f.width === width && f.height === height);
    return this.films.pop() ?? new Film(width, height);
  }

  returnFilm(film: Film): void {
    film.clear();
    if (this.films.length < 2) this.films.push(film);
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

  /** The last thing to happen to wet paint in `rect`: the paper's grain bites it, and the masking film keeps it in. */
  settle(ctx: Ctx2D, rect: Rect, style: StrokeStyle, stencil?: Surface): void {
    this.applyGrain(ctx, rect, this.grainOf(style.brush));
    if (stencil) this.applyStencil(ctx, rect, stencil);
  }

  /** Take away whatever in `rect` lies under the masking film: only what the stencil's alpha lets through stays. */
  applyStencil(ctx: Ctx2D, rect: Rect, stencil: Surface): void {
    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.w, rect.h);
    ctx.clip();
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "destination-in";
    ctx.drawImage(stencil, rect.x, rect.y, rect.w, rect.h, rect.x, rect.y, rect.w, rect.h);
    ctx.restore();
  }

  /**
   * Render a whole stroke straight onto its target layers (server commit, undo replay, late join).
   * With a `stencil` (a full-canvas mask), paint lands only where the mask lets it. A smudge
   * works from `smudgeSource`, a copy of its layer; under a stencil, only from what the mask shows.
   */
  renderStroke(
    targets: Ctx2D[],
    wet: Surface,
    style: StrokeStyle,
    samples: Sample[],
    smudgeSource?: Surface,
    stencil?: Surface,
  ): Rect | null {
    if (smudgeSource && stencil) this.applyStencil(ctxOf(smudgeSource), { x: 0, y: 0, w: wet.width, h: wet.height }, stencil);
    const pen = this.pen(ctxOf(wet), style, undefined, smudgeSource);
    const rect = pen.add(samples);
    pen.done();
    return rect && this.dryWet(targets, wet, style, rect, stencil);
  }

  /** Dry what a pen has left on the wet buffer, all of it within `rect`, and leave the buffer clean. */
  dryWet(targets: Ctx2D[], wet: Surface, style: StrokeStyle, rect: Rect, stencil?: Surface): Rect | null {
    const wctx = ctxOf(wet);
    const clipped = clampRect(rect, wet.width, wet.height);
    if (!clipped) return null;
    this.settle(wctx, clipped, style, stencil);
    for (const t of targets) this.dry(t, wet, style, clipped);
    wctx.clearRect(clipped.x, clipped.y, clipped.w, clipped.h);
    return clipped;
  }
}

/** One dab to stamp: where, how big, how much paint, and which dab of the stroke it is (for repeatable texture). */
interface Dab {
  x: number;
  y: number;
  r: number;
  p: number;
  /** its share of the paint a full pass lays down */
  share: number;
  idx: number;
  seed: number;
  color: string;
}

/** A pen resting on one spot makes a dot: each sample presses down this share of a full pass. */
const REST = 1 / 6;
/** Moving off, a loaded tip leaves this much of a full pass where it touched down. */
const TOUCH = 0.18;
/** Dabs of the film media are at most this far apart, in px. */
const FILM_STEP = 7;

/** Stamps dabs for one stroke, incrementally: feed it samples as the pen moves, then call done(). */
export class StrokeRenderer implements Pen {
  private readonly preset: BrushPreset;
  private last: Sample | null = null;
  private toNext = 0;
  private dirX = 1;
  private dirY = 0;
  private hasMoved = false;
  private dabIndex = 0;
  /** how far the pen has travelled, in px */
  private travel = 0;
  /** where a flat stroke started, and which way it first went */
  private flatStart: { x: number; y: number; dirX: number; dirY: number } | null = null;
  private flatDotted = false;
  /** where the pigment of a soft or dry medium adds up */
  private film: Film | null = null;
  private profile: Profile | null = null;
  private streaks: Float32Array | null = null;
  private smear: Smear | null = null;
  private droplets = 0;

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
    if (this.preset.medium) this.film = raster.takeFilm(wet.canvas.width, wet.canvas.height);
  }

  /** The stroke is over (or dropped): hand its film back for the next one. */
  done(): void {
    if (this.film) this.raster.returnFilm(this.film);
    this.film = null;
  }

  /** Stamp dabs for new samples. Returns the rect touched by this call, or null. */
  add(samples: Sample[]): Rect | null {
    if (this.preset.tip === "flat") return this.addFlat(samples);
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    const stamp = (x: number, y: number, p: number, share?: number) => {
      const r = this.stamp(x, y, p, share);
      if (r < 0) return;
      x0 = Math.min(x0, x - r - 1);
      y0 = Math.min(y0, y - r - 1);
      x1 = Math.max(x1, x + r + 1);
      y1 = Math.max(y1, y + r + 1);
    };
    for (const s of samples) {
      if (!this.last) {
        // a film stroke waits to see which way the pen goes before it lays anything down
        if (!this.preset.medium) {
          stamp(s.x, s.y, s.p);
          this.toNext = this.spacing(s.p);
        }
        this.last = s;
        continue;
      }
      const a = this.last;
      const dx = s.x - a.x;
      const dy = s.y - a.y;
      const dist = Math.hypot(dx, dy);
      if (!this.hasMoved && dist < 1) {
        // resting where it landed: the paint soaks in and makes a dot
        stamp(a.x, a.y, s.p, REST);
        continue;
      }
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
        if (this.preset.medium && this.preset.tip !== "rake") stamp(a.x, a.y, a.p, TOUCH);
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
        const step = this.spacing(p);
        this.travel += step;
        stamp(a.x + dx * u, a.y + dy * u, p, step / (2 * dabRadius(this.preset, this.style.size, p)));
        pos += step;
      }
      this.toNext = pos - dist;
      this.last = s;
    }
    if (x0 === Infinity) return null;
    const rect = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    return this.film ? this.developInto(this.film, rect) : rect;
  }

  /** Turn the film in `rect` into wet paint. Returns the area whose look changed. */
  private developInto(film: Film, rect: Rect): Rect | null {
    const medium = this.preset.medium!;
    const m = developMargin(medium, this.style.size);
    const area = clampRect({ x: rect.x - m, y: rect.y - m, w: rect.w + 2 * m, h: rect.h + 2 * m }, film.width, film.height);
    if (!area) return null;
    const img = this.wet.createImageData(area.w, area.h);
    if (medium.kind === "smear") this.smear?.develop(film, area, img.data);
    else develop(film, area, medium, this.style.size, this.style.seed, img.data, hexToRgb(this.colorOverride ?? this.style.color));
    this.wet.putImageData(img, area.x, area.y);
    return area;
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
    const step = Math.max(0.35, 2 * dabRadius(this.preset, this.style.size, p) * this.preset.spacing);
    if (this.preset.tip === "spatter") return Math.max(2.5, step);
    if (this.preset.tip === "rake") return Math.min(1, step); // its strands are narrow, and would break up into beads
    if (this.preset.tip === "smudge") return Math.min(Math.max(3, this.style.size * 0.03), Math.max(1, step)); // it must not skip along
    return this.preset.medium ? Math.min(FILM_STEP, step) : step;
  }

  /** Stamp one dab of this brush's tip. Returns how far it reaches from (x, y), or -1 if it stamped nothing. */
  private stamp(x: number, y: number, p: number, share = this.preset.spacing): number {
    const dab: Dab = {
      x,
      y,
      r: dabRadius(this.preset, this.style.size, p),
      p,
      share,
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
    soft: (d) => this.softDab(d),
    stick: (d) => this.stickDab(d),
    wash: (d) => this.washDab(d),
    rake: (d) => this.rakeDab(d),
    spatter: (d) => this.spatterDab(d),
    smudge: (d) => this.smudgeDab(d),
  };

  /** A single soft or hard round dab, stamped on the canvas. */
  private roundDab({ x, y, r, p, share, color }: Dab): number {
    return stampRound(this.raster, this.wet, color, this.preset.hardness, x, y, r, dabAlpha(this.preset, p, share));
  }

  /** The soft round brush. The wider it is, the more gradual its edge, so broad passes melt together. */
  private softDab({ x, y, r, p, share }: Dab): number {
    const wide = clamp((this.style.size - 30) / 90, 0, 1);
    this.profile ??= softProfile(this.preset.hardness * (1 - wide));
    this.film!.press(x, y, r, dabDepth(this.preset, p) * share * (1 + 0.35 * wide), this.profile);
    return r;
  }

  /** The side of a charcoal or pastel stick: broad, with streaks that run along the stroke where the stick is uneven. */
  private stickDab({ x, y, r, p, share, seed }: Dab): number {
    this.profile ??= softProfile(this.preset.hardness);
    const bins = Math.max(6, Math.min(72, Math.round(this.style.size * 0.8)));
    this.streaks ??= new Float32Array(bins + 1);
    const along = this.travel / (18 + this.style.size * 1.2);
    const uneven = this.preset.uneven ?? 0;
    // the streaks are about 4 px wide, whatever the size of the stick
    const cell = Math.max(1.6, (4 * bins) / this.style.size);
    for (let i = 0; i <= bins; i++) {
      const across = i / cell;
      const lane = Math.floor(across);
      const u = across - lane;
      const ease = u * u * (3 - 2 * u);
      const v = noise1(along + lane * 7.3, seed + lane * 31) * (1 - ease) + noise1(along + (lane + 1) * 7.3, seed + (lane + 1) * 31) * ease;
      this.streaks[i] = Math.max(0.05, 1 + uneven * v * 1.5);
    }
    this.film!.press(x, y, r, dabDepth(this.preset, p) * share, this.profile, this.streaks, -this.dirY, this.dirX);
    return r;
  }

  /** A loaded wash brush. Each side of it wanders on its own, so the edge of the wash is never quite parallel. */
  private washDab({ x, y, r, p, share, seed }: Dab): number {
    this.profile ??= softProfile(this.preset.hardness);
    const film = this.film!;
    const depth = dabDepth(this.preset, p) * share;
    const rich = 0.4 + 0.6 * p;
    const s = this.travel / (10 + this.style.size * 0.7);
    for (const side of [-1, 1]) {
      const wander = noise1(s, seed + 40 + side);
      const reach = r * (0.8 + 0.12 * wander);
      const off = side * r * 0.16;
      film.press(x - this.dirY * off, y + this.dirX * off, reach, depth, this.profile, undefined, 0, 0, rich);
    }
    return r * 1.1;
  }

  /** Strands side by side across the stroke, each keeping its width and tone along it; a wide rake has more of them. */
  private rakeDab({ x, y, r, p, share, seed }: Dab): number {
    this.profile ??= softProfile(this.preset.hardness);
    const nx = -this.dirY;
    const ny = this.dirX;
    const count = Math.max(5, Math.min(15, Math.round(3 + this.style.size / 8)));
    const depth = 0.7 * dabDepth(this.preset, p) * share;
    let maxExtent = r;
    for (let i = 0; i < count; i++) {
      const frac = (i / (count - 1)) * 2 - 1;
      // Per-strand width and tone hashed by (seed, i) so strands stay coherent along the stroke.
      const width = 0.5 + 0.9 * hashUnit(seed, i, 17);
      const tone = 0.4 + 0.9 * hashUnit(seed, i, 29);
      const lane = (0.86 / (count - 1)) * r;
      const drift = noise1(this.travel / 60, seed + i * 13) * lane * 0.5 + (hashUnit(seed, i, 41) - 0.5) * lane * 1.3;
      // a strand runs dry in places, sooner under a light hand
      const wetness = clamp(1.25 + noise1(this.travel / 34 + i * 5.1, seed + i * 7) * (1.5 - p), 0, 1);
      const across = frac * 0.86 * r + drift;
      const sr = Math.max(0.95, lane * 0.86 * width);
      // a thin strand passes over each spot for a shorter time than the whole tip does: lay it on thicker
      this.film!.press(x + nx * across, y + ny * across, sr, depth * tone * wetness * (r / sr), this.profile);
      maxExtent = Math.max(maxExtent, Math.abs(across) + sr);
    }
    return maxExtent;
  }

  /**
   * A flick of a loaded brush: droplets thrown along the stroke, mostly near its line, mostly
   * tiny. The brush holds only so many, so a long flick runs dry.
   */
  private spatterDab({ x, y, r, p, idx, seed }: Dab): number {
    const ctx = this.wet;
    const resting = !this.hasMoved;
    // harder pressure throws more; a tap throws a small burst
    const throws = resting ? (idx ? 3 : 0) : hashUnit(seed, idx, 1) < 0.25 + 0.75 * p ? 1 : 0;
    let maxExtent = -1;
    for (let k = 0; k < throws && this.droplets < SPATTER_DROPLETS; k++) {
      const h = (n: number) => hashUnit(seed, idx * 4 + k, n);
      this.droplets++;
      const stray = h(2) < 0.08 ? 1.5 : 1;
      const out = ((h(3) + h(4) + h(5)) / 1.5 - 1) * r * stray;
      const ahead = resting ? ((h(6) + h(7) + h(8)) / 1.5 - 1) * r : (h(6) - 0.5) * r * 0.8;
      const cx = x - this.dirY * out + this.dirX * ahead;
      const cy = y + this.dirX * out + this.dirY * ahead;
      const big = Math.pow(h(9), 6);
      const dr = (0.4 + (0.6 + this.style.size * 0.014) * big + 0.5 * h(10)) * (0.8 + 0.4 * p);
      // the larger ones stretch a little the way they fly
      const stretch = dr > 1.4 ? 1 + 0.3 * h(11) : 1;
      const angle = Math.atan2(this.dirY, this.dirX) + (h(12) - 0.5) * 0.9;
      ctx.globalAlpha = dr > 1.4 ? 1 : 0.6 + 0.4 * h(13);
      ctx.fillStyle = this.colorOverride ?? this.style.color;
      ctx.beginPath();
      ctx.ellipse(cx, cy, dr * stretch, dr, angle, 0, Math.PI * 2);
      ctx.fill();
      maxExtent = Math.max(maxExtent, Math.hypot(cx - x, cy - y) + dr * stretch);
    }
    return maxExtent;
  }

  /** A fingertip that drags paint along (from the layer as it was before the stroke). */
  private smudgeDab({ x, y, r, p, share }: Dab): number {
    const src = this.smudgeSource;
    if (!src || !this.hasMoved) return -1;
    this.profile ??= softProfile(this.preset.hardness);
    this.smear ??= new Smear(ctxOf(src).getImageData(0, 0, src.width, src.height).data, src.width, src.height);
    this.smear.rub(x, y, r, 0.35 + 0.5 * p, Math.min(1, share * 2.2), this.profile, this.style.size / 2);
    this.film!.press(x, y, r, 6 * share, this.profile);
    return r;
  }
}

/** Stamp one round dab on the canvas, hard or soft. Returns how far it reaches. */
export function stampRound(raster: Raster, ctx: Ctx2D, color: string, hardness: number, x: number, y: number, r: number, alpha: number): number {
  ctx.globalAlpha = alpha;
  if (hardness >= 0.95) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  } else {
    ctx.drawImage(raster.sprite(color, hardness), x - r, y - r, r * 2, r * 2);
  }
  return r;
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
