// The first generation of brushes, kept so that old recordings replay as they were drawn.
//
// Drawings made before the brushes were reworked name no generation in their session.json.
// Their strokes only look right with the tips and numbers they were made with, so those are
// kept here as they were, and generations.ts picks them for such a recording. What has not
// changed since (sprites, paper grain, the flat brush, how paint dries) comes from raster.ts.
//
// Nothing new goes in this file: live drawing never uses it. If something it shares with
// today's brushes has to change, keep the old version of that here too; the marks these
// brushes make are pinned down in test/generations.test.ts.

import { BRUSH_PRESETS, dabAlpha, dabRadius } from "./brushes.js";
import { Raster, ctxOf, stampRound, type Ctx2D, type Pen, type Surface } from "./raster.js";
import { hashUnit } from "./rng.js";
import type { BrushName, Rect, Sample, StrokeStyle } from "./types.js";

interface FirstBrush {
  spacing: number;
  hardness: number;
  sizeFromPressure: number;
  alphaFromPressure: number;
  grain: number;
  tip: "round" | "bristle" | "charcoal" | "rake" | "smudge";
}

/** Every brush there was, except flat, which draws the same to this day. */
const FIRST_BRUSHES: Partial<Record<BrushName, FirstBrush>> = {
  pencil: { spacing: 0.18, hardness: 0.85, sizeFromPressure: 0.35, alphaFromPressure: 0.65, grain: 0.55, tip: "round" },
  ink: { ...BRUSH_PRESETS.ink, tip: "round" },
  marker: { ...BRUSH_PRESETS.marker, tip: "round" },
  brush: { spacing: 0.1, hardness: 0.3, sizeFromPressure: 0.5, alphaFromPressure: 0.45, grain: 0.18, tip: "round" },
  charcoal: { spacing: 0.14, hardness: 0.65, sizeFromPressure: 0.45, alphaFromPressure: 0.7, grain: 0.78, tip: "charcoal" },
  pastel: { spacing: 0.14, hardness: 0.5, sizeFromPressure: 0.35, alphaFromPressure: 0.55, grain: 0.45, tip: "bristle" },
  rake: { spacing: 0.15, hardness: 0.7, sizeFromPressure: 0.4, alphaFromPressure: 0.4, grain: 0.2, tip: "rake" },
  smudge: { spacing: 0.12, hardness: 0.25, sizeFromPressure: 0.25, alphaFromPressure: 0.35, grain: 0, tip: "smudge" },
  eraser: { ...BRUSH_PRESETS.eraser, tip: "round" },
};

/** The brush engine with the first generation of brushes in its hand. */
export class FirstRaster extends Raster {
  private smudgeScratch: Surface | null = null;

  override pen(wet: Ctx2D, style: StrokeStyle, color?: string, smudgeSource?: Surface): Pen {
    const brush = FIRST_BRUSHES[style.brush];
    return brush ? new FirstStroke(this, brush, wet, style, color, smudgeSource) : super.pen(wet, style, color, smudgeSource);
  }

  protected override grainOf(brush: BrushName): number {
    return FIRST_BRUSHES[brush]?.grain ?? super.grainOf(brush);
  }

  /** Reusable scratch surface for smudge dabs, grown as needed. */
  smudgeBuffer(minSize: number): Surface {
    if (!this.smudgeScratch || this.smudgeScratch.width < minSize || this.smudgeScratch.height < minSize) {
      const size = Math.max(64, Math.ceil(minSize / 64) * 64);
      this.smudgeScratch = this.makeSurface(size, size);
    }
    return this.smudgeScratch;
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

/** Stamps dabs along one stroke. */
class FirstStroke implements Pen {
  private last: Sample | null = null;
  private toNext = 0;
  private dirX = 1;
  private dirY = 0;
  private hasMoved = false;
  private dabIndex = 0;

  constructor(
    private readonly raster: FirstRaster,
    private readonly brush: FirstBrush,
    private readonly wet: Ctx2D,
    private readonly style: StrokeStyle,
    private readonly colorOverride?: string,
    private readonly smudgeSource?: Surface,
  ) {}

  done(): void {}

  add(samples: Sample[]): Rect | null {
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
        this.dirX = sl > 1e-6 ? sx / sl : ux;
        this.dirY = sl > 1e-6 ? sy / sl : uy;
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
    return x0 === Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  private spacing(p: number): number {
    return Math.max(0.35, 2 * dabRadius(this.brush, this.style.size, p) * this.brush.spacing);
  }

  /** Stamp one dab. Returns how far it reaches from (x, y), or -1 if it stamped nothing. */
  private stamp(x: number, y: number, p: number): number {
    const extent = this.tips[this.brush.tip]({
      x,
      y,
      r: dabRadius(this.brush, this.style.size, p),
      a: dabAlpha(this.brush, p),
      idx: this.dabIndex++,
      seed: this.style.seed,
      color: this.colorOverride ?? (this.style.brush === "eraser" ? "#000000" : this.style.color),
    });
    this.wet.globalAlpha = 1;
    return extent;
  }

  private readonly tips: Record<FirstBrush["tip"], (d: Dab) => number> = {
    round: ({ x, y, r, a, color }) => stampRound(this.raster, this.wet, color, this.brush.hardness, x, y, r, a),
    bristle: (d) => this.bristleDab(d),
    charcoal: (d) => this.charcoalDab(d),
    rake: (d) => this.rakeDab(d),
    smudge: (d) => this.smudgeDab(d),
  };

  /** Five jittered sub-dabs spread across the stroke, like loose bristles. */
  private bristleDab({ x, y, r, a, idx, seed, color }: Dab): number {
    const ctx = this.wet;
    const sprite = this.raster.sprite(color, this.brush.hardness);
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
    const sprite = this.raster.sprite(color, this.brush.hardness);
    const nx = -this.dirY;
    const ny = this.dirX;
    const count = 5;
    let maxExtent = r;
    for (let i = 0; i < count; i++) {
      const frac = (i / (count - 1)) * 2 - 1;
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
    const src = this.smudgeSource;
    if (!src || !this.hasMoved) return -1;
    const ctx = this.wet;
    const diam = r * 2;
    const sx = x - this.dirX * 0.45 * r - r;
    const sy = y - this.dirY * 0.45 * r - r;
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
    sctx.drawImage(this.raster.sprite("#000000", this.brush.hardness), 0, 0, px, px);
    sctx.restore();
    ctx.globalAlpha = a;
    ctx.drawImage(scratch, 0, 0, px, px, x - r, y - r, diam, diam);
    return r;
  }
}
