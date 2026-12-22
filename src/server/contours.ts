// Where the edges in a picture are. Two uses: the reference's main contours as thin lines,
// to lay over the canvas as a ghost, and finding which parts of the drawing sit in the
// wrong place, by sliding the drawing's edges over the reference's until they line up.

import type { Rect } from "../shared/types.js";
import { blurPlane, type Pixels } from "./seeing.js";

/** How sharply a picture changes at each pixel, and in which direction. A hard edge between black and white measures 80 / sigma. */
interface Edges {
  strength: Float32Array;
  dx: Float32Array;
  dy: Float32Array;
}

/** Find the changes in tone, red-to-green and yellow-to-blue, once detail smaller than `sigma` is blurred away. */
function edgesOf(px: Pixels, sigma: number): Edges {
  const { width: w, height: h, data } = px;
  const n = w * h;
  const tone = new Float32Array(n);
  const redGreen = new Float32Array(n);
  const yellowBlue = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const r = data[i * 4]! / 2.55;
    const g = data[i * 4 + 1]! / 2.55;
    const b = data[i * 4 + 2]! / 2.55;
    tone[i] = 0.3 * r + 0.59 * g + 0.11 * b;
    redGreen[i] = (r - g) * 0.6;
    yellowBlue[i] = ((r + g) / 2 - b) * 0.6;
  }
  const out: Edges = { strength: new Float32Array(n), dx: new Float32Array(n), dy: new Float32Array(n) };
  for (const plane of [tone, redGreen, yellowBlue]) {
    const p = blurPlane(plane, w, h, sigma);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      const up = y > 0 ? row - w : row;
      const down = y < h - 1 ? row + w : row;
      for (let x = 0; x < w; x++) {
        const gx = p[row + (x < w - 1 ? x + 1 : x)]! - p[row + (x > 0 ? x - 1 : x)]!;
        const gy = p[down + x]! - p[up + x]!;
        const s = Math.sqrt(gx * gx + gy * gy);
        // whichever changes most decides which way the edge runs
        if (s > out.strength[row + x]!) {
          out.strength[row + x] = s;
          out.dx[row + x] = gx;
          out.dy[row + x] = gy;
        }
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------- contours

/**
 * The main contours of a picture as thin lines (1 = on a contour). A plain picture keeps
 * every clear edge; a busy one only its strongest, so it always reads like a line drawing.
 */
export function contoursOf(px: Pixels): Uint8Array {
  const { width: w, height: h } = px;
  const edge = Math.max(w, h);
  const sigma = Math.max(1.5, edge / 400);
  const crest = crestsOf(edgesOf(px, sigma), w, h);
  const plenty = edge * 12; // more line than this and it stops being a guide
  let lines: number[][] = [];
  for (let least = 10 * (0.8 / sigma); ; least *= 1.25) {
    lines = trace(crest, w, least, least * 0.45).filter((l) => l.length >= edge / 24);
    if (lines.reduce((sum, l) => sum + l.length, 0) <= plenty) break;
  }
  const out = new Uint8Array(w * h);
  for (const line of lines) for (const i of line) out[i] = 1;
  return out;
}

/** Thin each edge to its crest: a pixel stays if it is the strongest going across the edge. */
function crestsOf(e: Edges, w: number, h: number): Float32Array {
  const crest = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const s = e.strength[i]!;
      if (s < 0.5) continue;
      const ax = Math.abs(e.dx[i]!);
      const ay = Math.abs(e.dy[i]!);
      const diagonal = Math.min(ax, ay) > 0.414 * Math.max(ax, ay);
      const step = diagonal ? (e.dx[i]! * e.dy[i]! > 0 ? w + 1 : w - 1) : ax > ay ? 1 : w;
      if (s > e.strength[i - step]! && s >= e.strength[i + step]!) crest[i] = s;
    }
  }
  return crest;
}

/** Follow crests that are `strong` somewhere and nowhere weaker than `weak`. */
function trace(crest: Float32Array, w: number, strong: number, weak: number): number[][] {
  const seen = new Uint8Array(crest.length);
  const lines: number[][] = [];
  for (let start = 0; start < crest.length; start++) {
    if (seen[start] || crest[start]! < strong) continue;
    const line = [start];
    seen[start] = 1;
    for (let k = 0; k < line.length; k++) {
      const i = line[k]!;
      for (const j of [i - w - 1, i - w, i - w + 1, i - 1, i + 1, i + w - 1, i + w, i + w + 1]) {
        if (seen[j] || crest[j]! < weak) continue; // crests never touch the border, so j is always inside
        seen[j] = 1;
        line.push(j);
      }
    }
    lines.push(line);
  }
  return lines;
}

// ------------------------------------------------------------------- misplaced shapes

export interface Shift {
  /** where the shape is in the reference, in canvas px */
  x: number;
  y: number;
  /** how far off the drawing has it: positive is too far right, or too low */
  dx: number;
  dy: number;
}

/** The edges of a picture at a coarse scale, for sliding over one another. */
interface EdgeMap {
  width: number;
  height: number;
  strength: Float32Array;
}

const FINE = 4; // canvas px per step: enough to act on
const COARSE = 8; // canvas px per step for the first, wide search
const WINDOW = 192; // side of the areas compared, in canvas px
const REACH = 96; // how far off a shape can be and still be found, in canvas px

/**
 * Parts of the drawing that fit the reference better when moved a little, clearest first.
 * `reference` and `canvas` hold the same area, one pixel per canvas px, whose top left is
 * at (`at.x`, `at.y`). While the drawing is still a sketch, its lines are held against the
 * reference's contours, since texture and shading have nothing to meet yet.
 */
export function shiftsBetween(reference: Pixels, canvas: Pixels, at: Pick<Rect, "x" | "y">, sketch = false): Shift[] {
  const { width, height } = reference;
  if (Math.min(width, height) < 48) return [];
  const lines = sketch ? contoursOf(reference) : null;
  const mapOf = (scale: number) => [lines ? lineMap(lines, width, height, scale) : edgeMap(reference, scale), edgeMap(canvas, scale)] as const;
  const coarse = mapOf(COARSE);
  const fine = mapOf(FINE);
  const w = Math.min(WINDOW, width);
  const h = Math.min(WINDOW, height);
  const votes: (Shift & { col: number; row: number; gain: number; fit: number })[] = [];
  starts(height, h).forEach((y, row) => {
    starts(width, w).forEach((x, col) => {
      const best = bestShift(coarse, fine, { x, y, w, h });
      if (best && Math.hypot(best.dx, best.dy) >= 8) votes.push({ ...middleOf(fine[0], { x, y, w, h }), ...best, col, row });
    });
  });

  // a window can be fooled by a likeness elsewhere, so it takes three neighbours that agree, or two that are very clear
  const enough = Math.min(3, starts(width, w).length * starts(height, h).length);
  const shifts: (Shift & { weight: number })[] = [];
  while (votes.length) {
    const group = [votes.shift()!];
    for (const g of group) {
      for (const v of [...votes]) {
        if (Math.abs(v.col - g.col) > 1 || Math.abs(v.row - g.row) > 1 || Math.hypot(v.dx - g.dx, v.dy - g.dy) > 12) continue;
        group.push(v);
        votes.splice(votes.indexOf(v), 1);
      }
    }
    const weight = group.reduce((sum, v) => sum + v.gain, 0);
    const clear = group.length > 1 && weight >= 1 && group.some((v) => v.fit > 0.8);
    if (!clear && (group.length < enough || weight < 0.6)) continue;
    const mean = (of: (v: Shift) => number) => group.reduce((sum, v) => sum + of(v) * v.gain, 0) / weight;
    // name the clearest window's spot, with the shift they agree on
    const { x, y } = group.reduce((p, q) => (q.gain > p.gain ? q : p));
    const dx = Math.round(mean((v) => v.dx));
    const dy = Math.round(mean((v) => v.dy));
    if (Math.max(Math.abs(dx), Math.abs(dy)) > FINE) shifts.push({ x: Math.round(at.x + x), y: Math.round(at.y + y), dx, dy, weight });
  }
  return shifts.sort((p, q) => q.weight - p.weight).map(({ x, y, dx, dy }) => ({ x, y, dx, dy }));
}

function starts(length: number, win: number): number[] {
  const out: number[] = [];
  for (let i = 0; i + win < length; i += win / 2) out.push(i);
  out.push(length - win);
  return out;
}

/** Edge strength at `scale` canvas px per step, softened so lines a step apart still meet, and capped so one hard edge doesn't drown out the rest. */
function edgeMap(px: Pixels, scale: number): EdgeMap {
  const { data, width, height } = px;
  const w = Math.floor(width / scale);
  const h = Math.floor(height / scale);
  const small = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      for (let ch = 0; ch < 3; ch++) {
        let sum = 0;
        for (let j = 0; j < scale; j++) {
          const row = (y * scale + j) * width + x * scale;
          for (let i = 0; i < scale; i++) sum += data[(row + i) * 4 + ch]!;
        }
        small[(y * w + x) * 4 + ch] = sum / (scale * scale);
      }
    }
  }
  const { strength } = edgesOf({ data: small, width: w, height: h }, 1);
  const some = strength.filter((s) => s > 1).sort();
  const cap = Math.max(4, some[Math.floor(some.length * 0.7)] ?? 0);
  return { width: w, height: h, strength: blurPlane(strength.map((s) => Math.min(s, cap)), w, h, 1) };
}

/** The same for lines that are already found (1 = on a line). */
function lineMap(lines: Uint8Array, width: number, height: number, scale: number): EdgeMap {
  const w = Math.floor(width / scale);
  const h = Math.floor(height / scale);
  const strength = new Float32Array(w * h);
  lines.forEach((on, i) => {
    const x = Math.floor((i % width) / scale);
    const y = Math.floor(i / width / scale);
    if (on && x < w && y < h) strength[y * w + x] = 10;
  });
  return { width: w, height: h, strength: blurPlane(strength, w, h, 1) };
}

/** Slide the drawing's edges under one window of the reference's: first in wide steps over the whole reach, then closely around the best. */
function bestShift(coarse: readonly [EdgeMap, EdgeMap], fine: readonly [EdgeMap, EdgeMap], win: Rect): { dx: number; dy: number; gain: number; fit: number } | null {
  // nothing drawn here yet: whatever matches is something else
  const here = fitAt(fine, win, FINE, 0, 0);
  if (here === null) return null;
  const far = REACH / COARSE;
  const tries: { dx: number; dy: number; fit: number }[] = [];
  for (let dy = -far; dy <= far; dy++) {
    for (let dx = -far; dx <= far; dx++) tries.push({ dx, dy, fit: fitAt(coarse, win, COARSE, dx, dy) ?? 0 });
  }
  const rough = smallest(tries, 0.03);
  if (rough.fit < 0.45) return null;
  // at the end of the reach the real match may lie beyond it, so there is nothing sure to say
  if (Math.max(Math.abs(rough.dx), Math.abs(rough.dy)) >= far) return null;

  const step = COARSE / FINE;
  const close: typeof tries = [];
  for (let dy = (rough.dy - 1) * step; dy <= (rough.dy + 1) * step; dy++) {
    for (let dx = (rough.dx - 1) * step; dx <= (rough.dx + 1) * step; dx++) close.push({ dx, dy, fit: fitAt(fine, win, FINE, dx, dy) ?? 0 });
  }
  const best = smallest(close, 0.01);
  const gain = best.fit - Math.max(0, here);
  if (best.fit < 0.5 || gain < 0.1) return null;
  return { dx: best.dx * FINE, dy: best.dy * FINE, gain, fit: best.fit };
}

/** Of the shifts that fit about as well as the best, the smallest: along a straight edge many do, and only that one is sure. */
function smallest(tries: readonly { dx: number; dy: number; fit: number }[], slack: number): { dx: number; dy: number; fit: number } {
  const most = tries.reduce((best, t) => Math.max(best, t.fit), -1);
  return tries.filter((t) => t.fit >= most - slack).reduce((p, q) => (Math.hypot(q.dx, q.dy) < Math.hypot(p.dx, p.dy) ? q : p));
}

/** How well the edges in a window of the reference match the drawing's, `dx`, `dy` steps over: 1 is the same, 0 is unrelated, null if either has no edges there. */
function fitAt([ref, own]: readonly [EdgeMap, EdgeMap], win: Rect, scale: number, dx: number, dy: number): number | null {
  const { width: w, height: h } = ref;
  const x0 = Math.floor(win.x / scale);
  const y0 = Math.floor(win.y / scale);
  const x1 = Math.min(w, x0 + Math.floor(win.w / scale));
  const y1 = Math.min(h, y0 + Math.floor(win.h / scale));
  let n = 0, sr = 0, so = 0, srr = 0, soo = 0, sro = 0;
  for (let y = Math.max(y0, -dy); y < y1 && y + dy < h; y++) {
    for (let x = Math.max(x0, -dx); x < x1 && x + dx < w; x++) {
      const r = ref.strength[y * w + x]!;
      const o = own.strength[(y + dy) * w + x + dx]!;
      n++;
      sr += r;
      so += o;
      srr += r * r;
      soo += o * o;
      sro += r * o;
    }
  }
  const vr = srr - (sr * sr) / n;
  const vo = soo - (so * so) / n;
  // blank or even areas have nothing to line up, and too small an overlap proves nothing;
  // a drawing may be fainter than its reference, as a pencil sketch is
  if (n < ((x1 - x0) * (y1 - y0)) / 3 || vr / n < 0.5 || vo / n < 0.2) return null;
  return (sro - (sr * so) / n) / Math.sqrt(vr * vo);
}

/** Where the reference's edges are in a window, in canvas px: that is the place to name. */
function middleOf(map: EdgeMap, win: Rect): { x: number; y: number } {
  let sum = 0, sx = 0, sy = 0;
  for (let y = Math.floor(win.y / FINE); y < Math.min(map.height, (win.y + win.h) / FINE); y++) {
    for (let x = Math.floor(win.x / FINE); x < Math.min(map.width, (win.x + win.w) / FINE); x++) {
      const s = map.strength[y * map.width + x]! ** 2;
      sum += s;
      sx += s * (x + 0.5);
      sy += s * (y + 0.5);
    }
  }
  return { x: (sx / sum) * FINE, y: (sy / sum) * FINE };
}
