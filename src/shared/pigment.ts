// Pigment: how the soft and dry media settle on paper, worked out in plain numbers.
//
// Hard-edged tools (ink, marker, flat) are stamped straight onto the canvas. The others lay
// pigment into a film: a grid that adds up how much paint each pixel has received. That
// keeps a wide soft stroke perfectly smooth where stacked canvas stamps would leave rings and
// ribs, and it lets the paper and the water have their say when the film is developed into
// pixels: chalk and charcoal catch on the tooth, a wash dries with a darker rim.
//
// It is all arithmetic seeded by the stroke, so the server and every browser agree.

import { hashUnit } from "./rng.js";
import type { Rect } from "./types.js";

/** Side of the repeating paper textures, in px. */
export const PAPER_TILE = 256;
const MASK = PAPER_TILE - 1;

/** Entries in a tip's profile table. */
const STEPS = 512;

/** How a tip's pressure falls off from its center (0) to its rim (1), as a table over the squared distance. */
export type Profile = Float32Array;

export function makeProfile(falloff: (t: number) => number): Profile {
  const table = new Float32Array(STEPS + 2);
  for (let i = 0; i <= STEPS; i++) table[i] = Math.max(0, falloff(Math.sqrt(i / STEPS)));
  table[STEPS + 1] = 0;
  return table;
}

/** Full strength out to `core`, then a cosine down to nothing at the rim. */
export const softProfile = (core: number): Profile => makeProfile((t) => (t <= core ? 1 : 0.5 * (1 + Math.cos((Math.PI * (t - core)) / (1 - core)))));

/** Where a stroke's pigment adds up before it is developed into pixels. */
export class Film {
  /** how much pigment, as optical depth: coverage is 1 - exp(-depth) */
  readonly depth: Float32Array;
  /** the same, weighted by how rich the paint was (washes only) */
  readonly rich: Float32Array;
  private x0 = Infinity;
  private y0 = Infinity;
  private x1 = -1;
  private y1 = -1;

  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.depth = new Float32Array(width * height);
    this.rich = new Float32Array(width * height);
  }

  /** Press a round tip onto the film. `streaks`, if given, varies the pigment across the stroke (nx, ny is its normal). */
  press(x: number, y: number, r: number, amount: number, profile: Profile, streaks?: Float32Array, nx = 0, ny = 0, richness = 0): void {
    const { width, height, depth, rich } = this;
    // a tip thinner than a pixel still leaves a trace, a fainter one
    if (r < 1) {
      amount *= r;
      r = 1;
    }
    const r2 = r * r;
    const ya = Math.max(0, Math.ceil(y - r - 0.5));
    const yb = Math.min(height - 1, Math.floor(y + r - 0.5));
    const scale = STEPS / r2;
    const bins = streaks ? streaks.length - 1 : 0;
    const across = bins / (2 * r);
    for (let py = ya; py <= yb; py++) {
      const dy = py + 0.5 - y;
      const dy2 = dy * dy;
      const half = Math.sqrt(Math.max(0, r2 - dy2));
      const xa = Math.max(0, Math.ceil(x - half - 0.5));
      const xb = Math.min(width - 1, Math.floor(x + half - 0.5));
      if (xb < xa) continue;
      if (xa < this.x0) this.x0 = xa;
      if (xb > this.x1) this.x1 = xb;
      let i = py * width + xa;
      for (let px = xa; px <= xb; px++, i++) {
        const dx = px + 0.5 - x;
        let a = amount * profile[((dx * dx + dy2) * scale) | 0]!;
        if (streaks) a *= streaks[((dx * nx + dy * ny + r) * across) | 0]!;
        depth[i]! += a;
        if (richness) rich[i]! += a * richness;
      }
    }
    if (ya < this.y0) this.y0 = ya;
    if (yb > this.y1) this.y1 = yb;
  }

  /** Wipe it for the next stroke. */
  clear(): void {
    for (let y = this.y0; y <= this.y1; y++) {
      const from = y * this.width + this.x0;
      const to = y * this.width + this.x1 + 1;
      this.depth.fill(0, from, to);
      this.rich.fill(0, from, to);
    }
    this.x0 = this.y0 = Infinity;
    this.x1 = this.y1 = -1;
  }
}

/** A fingertip dragged through paint: it picks some up, carries it along and leaves it further on. */
export class Smear {
  /** the layer as the finger leaves it: premultiplied RGBA, 0..255 */
  private readonly work: Float32Array;
  private carry: Float32Array | null = null;
  private reach = 0;

  constructor(
    source: Uint8ClampedArray,
    private readonly width: number,
    private readonly height: number,
  ) {
    this.work = new Float32Array(source.length);
    for (let i = 0; i < source.length; i += 4) {
      const a = source[i + 3]!;
      if (!a) continue;
      this.work[i] = (source[i]! * a) / 255;
      this.work[i + 1] = (source[i + 1]! * a) / 255;
      this.work[i + 2] = (source[i + 2]! * a) / 255;
      this.work[i + 3] = a;
    }
  }

  /** Rub at (x, y): `hold` is how firmly the finger presses its paint in, `pick` how much of it is swapped for fresh. */
  rub(x: number, y: number, r: number, hold: number, pick: number, profile: Profile, maxRadius: number): void {
    const { width, height, work } = this;
    const cx = Math.round(x - 0.5);
    const cy = Math.round(y - 0.5);
    const first = !this.carry;
    if (!this.carry) {
      this.reach = Math.ceil(maxRadius);
      this.carry = new Float32Array((2 * this.reach + 1) ** 2 * 4);
    }
    const { carry, reach } = this;
    const side = 2 * reach + 1;
    const scale = STEPS / (r * r);
    for (let dy = -reach; dy <= reach; dy++) {
      const py = cy + dy;
      if (py < 0 || py >= height) continue;
      for (let dx = -reach; dx <= reach; dx++) {
        const px = cx + dx;
        const d2 = dx * dx + dy * dy;
        if (px < 0 || px >= width || d2 > reach * reach) continue;
        const i = (py * width + px) * 4;
        const c = ((dy + reach) * side + dx + reach) * 4;
        const press = d2 * scale < STEPS ? hold * profile[(d2 * scale) | 0]! : 0;
        for (let k = 0; k < 4; k++) {
          const under = work[i + k]!;
          const held = first ? under : carry[c + k]!;
          work[i + k] = under + (held - under) * press;
          carry[c + k] = held + (under - held) * pick;
        }
      }
    }
  }

  /** The rubbed paint in `rect`, as strong as the finger's passes there add up to. */
  develop(film: Film, rect: Rect, out: Uint8ClampedArray): void {
    const { work, width } = this;
    for (let y = rect.y, o = 0; y < rect.y + rect.h; y++) {
      for (let x = rect.x, i = y * width + x; x < rect.x + rect.w; x++, i++, o += 4) {
        const a = work[i * 4 + 3]!;
        const d = film.depth[i]!;
        if (d <= 0.002 || a < 0.5) continue;
        out[o] = (work[i * 4]! * 255) / a;
        out[o + 1] = (work[i * 4 + 1]! * 255) / a;
        out[o + 2] = (work[i * 4 + 2]! * 255) / a;
        out[o + 3] = a * (1 - Math.exp(-d));
      }
    }
  }
}

// ------------------------------------------------------------------- the paper

/** Smooth noise that repeats every PAPER_TILE px, on a lattice of `cell` px. */
function tileNoise(cell: number, seed: number): Float32Array {
  const n = PAPER_TILE;
  const g = n / cell;
  const out = new Float32Array(n * n);
  for (let y = 0; y < n; y++) {
    const fy = y / cell;
    const iy = Math.floor(fy);
    const ty = fy - iy;
    const uy = ty * ty * (3 - 2 * ty);
    for (let x = 0; x < n; x++) {
      const fx = x / cell;
      const ix = Math.floor(fx);
      const tx = fx - ix;
      const ux = tx * tx * (3 - 2 * tx);
      const a = hashUnit(ix, iy, seed);
      const b = hashUnit((ix + 1) % g, iy, seed);
      const c = hashUnit(ix, (iy + 1) % g, seed);
      const d = hashUnit((ix + 1) % g, (iy + 1) % g, seed);
      out[y * n + x] = a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
    }
  }
  return out;
}

/** Replace each value by its rank, 0..1, so a threshold t lets through exactly that share of the paper. */
function rank(values: Float32Array): Float32Array {
  const order = Array.from(values, (_, i) => i).sort((a, b) => values[a]! - values[b]! || a - b);
  const out = new Float32Array(values.length);
  order.forEach((i, k) => (out[i] = (k + 0.5) / values.length));
  return out;
}

const mix = (parts: [number, Float32Array][]): Float32Array => {
  const out = new Float32Array(PAPER_TILE * PAPER_TILE);
  for (const [w, t] of parts) for (let i = 0; i < out.length; i++) out[i]! += w * t[i]!;
  return out;
};

/** A small round blur over a repeating tile, so its grains have no corners. */
function soften(t: Float32Array): Float32Array {
  const n = PAPER_TILE;
  const at = (x: number, y: number) => t[(y & MASK) * n + (x & MASK)]!;
  const out = new Float32Array(n * n);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const near = at(x - 1, y) + at(x + 1, y) + at(x, y - 1) + at(x, y + 1);
      const far = at(x - 1, y - 1) + at(x + 1, y - 1) + at(x - 1, y + 1) + at(x + 1, y + 1);
      out[y * n + x] = (4 * at(x, y) + 2 * near + far) / 16;
    }
  }
  return out;
}

let tooth: Float32Array | null = null;
let creepy: Float32Array | null = null;
let flow: Float32Array | null = null;
let speck: Float32Array | null = null;

/** The paper's tooth: 0 on the peaks that catch chalk first, 1 in the deepest pits. */
export const paperTooth = (): Float32Array =>
  (tooth ??= rank(soften(mix([[0.1, tileNoise(16, 71)], [0.2, tileNoise(4, 72)], [0.5, tileNoise(2, 73)], [0.85, tileNoise(1, 74)]]))));

/** Slow drifts, for the way a wash pools and creeps: 0..1. */
const washFlow = (): Float32Array => (flow ??= rank(mix([[0.5, tileNoise(64, 81)], [0.3, tileNoise(32, 82)], [0.2, tileNoise(16, 83)], [0.1, tileNoise(8, 84)]])));

/** Where the edge of a wash creeps out or holds back: 0..1. */
const washCreep = (): Float32Array => (creepy ??= rank(mix([[0.45, tileNoise(32, 86)], [0.35, tileNoise(16, 87)], [0.12, tileNoise(8, 88)]])));

/** White noise, 0..1, to round pixels off without contour lines. */
const speckle = (): Float32Array => (speck ??= tileNoise(1, 91));

// ------------------------------------------------------------------- developing the film

/** How a medium turns its film into pixels. */
export type Medium =
  /** paint: smooth, with a light bite of the paper */
  | { kind: "paint"; bite: number }
  /** dry sticks: pigment catches on the tooth first and fills it in under pressure; `soft` blurs the grain, `dust` settles in the pits */
  | { kind: "dry"; fill: number; soft: number; dust: number }
  /** existing paint, rubbed along (see Smear) */
  | { kind: "smear" }
  /** a transparent wash that dries with a darker rim */
  | { kind: "wash"; body: number; rim: number; granulate: number };

/** How far beyond fresh paint a medium's look can change, in px. */
export const developMargin = (m: Medium, size: number): number => (m.kind === "wash" ? 2 * rimWidth(size) + 2 : 0);

const rimWidth = (size: number): number => Math.max(1, Math.min(7, Math.round(0.6 + size * 0.045)));

const smooth = (t: number): number => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

/** Write the alpha (0..255) of every pixel of `rect` into `out`, a 4-channel image already in the paint's color. */
export function develop(film: Film, rect: Rect, medium: Exclude<Medium, { kind: "smear" }>, size: number, seed: number, out: Uint8ClampedArray, rgb: { r: number; g: number; b: number }): void {
  const grit = speckle();
  const put = (o: number, x: number, y: number, a: number) => {
    const v = Math.floor(a * 255 + grit[(y & MASK) * PAPER_TILE + (x & MASK)]!);
    if (v <= 0) return;
    out[o] = rgb.r;
    out[o + 1] = rgb.g;
    out[o + 2] = rgb.b;
    out[o + 3] = v;
  };
  if (medium.kind === "wash") return developWash(film, rect, medium, size, seed, put);
  const { width, depth } = film;
  const pits = paperTooth();
  // the same hand presses a fine point deeper into the tooth than a broad side
  const fill = medium.kind === "dry" ? medium.fill * (1 + 4 / (size + 4)) : 1;
  for (let y = rect.y, o = 0; y < rect.y + rect.h; y++) {
    const row = (y & MASK) * PAPER_TILE;
    for (let x = rect.x, i = y * width + x; x < rect.x + rect.w; x++, i++, o += 4) {
      const d = depth[i]!;
      if (d <= 0.002) continue;
      const cover = 1 - Math.exp(-d);
      const pit = pits[row + (x & MASK)]!;
      if (medium.kind === "paint") put(o, x, y, cover * (1 - medium.bite * pit));
      else put(o, x, y, cover * medium.dust + (1 - medium.dust) * smooth((cover * fill - pit) / medium.soft));
    }
  }
}

function developWash(film: Film, rect: Rect, m: Extract<Medium, { kind: "wash" }>, size: number, seed: number, put: (o: number, x: number, y: number, a: number) => void): void {
  const { width, height, depth, rich } = film;
  const pits = paperTooth();
  const drift = washFlow();
  const creep = washCreep();
  const reach = rimWidth(size);
  const pad = 2 * reach;
  // every stroke pools in its own way: shift the drifts by its seed
  const sx = Math.floor(hashUnit(seed, 5) * PAPER_TILE);
  const sy = Math.floor(hashUnit(seed, 6) * PAPER_TILE);
  const w = rect.w + 2 * pad;
  const h = rect.h + 2 * pad;
  const cover = new Float32Array(w * h);
  const wander = Math.min(0.3, 0.12 + size * 0.0012);
  for (let j = 0, k = 0; j < h; j++) {
    const y = Math.max(0, Math.min(height - 1, rect.y - pad + j));
    const row = (y & MASK) * PAPER_TILE;
    const crow = ((y + sy) & MASK) * PAPER_TILE;
    for (let i = 0; i < w; i++, k++) {
      const x = Math.max(0, Math.min(width - 1, rect.x - pad + i));
      const d = depth[y * width + x]!;
      if (d <= 0.01) continue;
      // the wet edge creeps along the tooth and the drifts instead of following the brush exactly
      const c = 1 - Math.exp(-d) + wander * (creep[crow + ((x + sx) & MASK)]! - 0.5) + 0.03 * (pits[row + (x & MASK)]! - 0.5);
      cover[k] = smooth((c - 0.42) / 0.16);
    }
  }
  const inner = blur(blur(cover, w, h, reach), w, h, reach);
  for (let y = rect.y, o = 0; y < rect.y + rect.h; y++) {
    const row = (y & MASK) * PAPER_TILE;
    const drow = ((y + sy) & MASK) * PAPER_TILE;
    let k = (y - rect.y + pad) * w + pad;
    for (let x = rect.x; x < rect.x + rect.w; x++, k++, o += 4) {
      const c = cover[k]!;
      if (c <= 0) continue;
      const i = y * width + x;
      const strength = rich[i]! / depth[i]!;
      const rim = Math.min(1, Math.max(0, 1 - inner[k]!) * 1.9);
      const pool = 0.78 + 0.44 * drift[drow + ((x + sx) & MASK)]!;
      const grain = 1 + m.granulate * (pits[row + (x & MASK)]! - 0.5);
      put(o, x, y, Math.min(1, c * strength * (m.body * pool + m.rim * rim * rim) * grain));
    }
  }
}

/** A box blur of radius r, both ways, that treats the edges as going on. */
function blur(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const k = 1 / (2 * r + 1);
  const tmp = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = src[row]! * (r + 1);
    for (let x = 1; x <= r; x++) sum += src[row + Math.min(w - 1, x)]!;
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum * k;
      sum += src[row + Math.min(w - 1, x + r + 1)]! - src[row + Math.max(0, x - r)]!;
    }
  }
  const out = new Float32Array(w * h);
  const sums = new Float64Array(w);
  for (let x = 0; x < w; x++) {
    sums[x] = tmp[x]! * (r + 1);
    for (let y = 1; y <= r; y++) sums[x]! += tmp[Math.min(h - 1, y) * w + x]!;
  }
  for (let y = 0; y < h; y++) {
    const add = Math.min(h - 1, y + r + 1) * w;
    const drop = Math.max(0, y - r) * w;
    for (let x = 0; x < w; x++) {
      out[y * w + x] = sums[x]! * k;
      sums[x]! += tmp[add + x]! - tmp[drop + x]!;
    }
  }
  return out;
}
