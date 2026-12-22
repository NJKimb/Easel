// Masking film: a stencil says where a stroke's paint may land, the way a watercolorist
// lays frisket film over the paper and cuts out the shape to be painted.
//
//  - It is cut along the ink on the lines layer around one or more points, with the same
//    flood fill as the bucket, so small gaps in the outline are bridged. Paint already in
//    the area makes no difference: only ink is an edge.
//  - For strokes under the ink (the paint layer) it reaches a little way under the outline, so no
//    halo shows. For strokes that would land on top of the ink it stops at the ink's edge.
//  - It is cut once and kept as it was, run-length encoded, so undo and replays repeat a
//    stroke exactly even after the ink has changed.

import { beyondDoorways, computeFillAlpha, floodFill, HARD_LINE, inkWalls, scanlineFill } from "./fill.js";
import { ctxOf, type Surface, type SurfaceFactory } from "./raster.js";
import type { Rect } from "./types.js";

export interface CutInput {
  width: number;
  height: number;
  /** RGBA of the lines layer */
  lines: Uint8ClampedArray;
  /** a point in each area to cut out; the areas are joined */
  points: readonly (readonly [number, number])[];
  /** reach a little way under the ink (for paint below it) rather than stop at its edge */
  tuck: boolean;
}

export interface Cut {
  /** how much paint each pixel lets through, 0..255 */
  alpha: Uint8Array;
  area: number;
  bbox: Rect;
  /** openings in the outline that had to be bridged to close the area */
  gaps: { x: number; y: number }[];
}

export type CutProblem =
  | { reason: "off"; point: readonly [number, number] }
  /** the point is on ink; `near` is clear paper on either side of it */
  | { reason: "ink"; point: readonly [number, number]; near: [number, number][] }
  /** no ink closes off an area around the point */
  | { reason: "open"; point: readonly [number, number] };

/** Gaps up to twice this many px wide are closed as the area floods. */
const GAP = 2;
/** An opening up to twice this many px wide into another good-sized space is a gap in the outline too. */
const DOORWAY = 5;
/** A wider one is closed only if the area would otherwise take this share of the sheet, */
const WIDE_DOORWAY = 8;
const LEAK_SHARE = 0.4;
/** and if closing them leaves less than this share of it. */
const CLOSED_SHARE = 0.5;

export function cutStencil(input: CutInput): { ok: true; cut: Cut } | { ok: false; problem: CutProblem } {
  const { width: w, height: h, lines } = input;
  const n = w * h;
  const alpha = new Uint8Array(n);
  const gaps: Cut["gaps"] = [];
  for (const point of input.points) {
    const x = Math.round(point[0]);
    const y = Math.round(point[1]);
    if (x < 0 || y < 0 || x >= w || y >= h) return { ok: false, problem: { reason: "off", point } };
    const seed = y * w + x;
    if (lines[seed * 4 + 3]! > HARD_LINE) return { ok: false, problem: { reason: "ink", point, near: clearNear(lines, w, h, x, y) } };
    if (alpha[seed]) continue; // two points in the same area
    const flooded = floodFill({ width: w, height: h, reference: null, lines, x, y, tolerance: 0, gapClose: GAP });
    let mask = flooded.mask;
    const size = (m: Uint8Array) => m.reduce((sum, v) => sum + v, 0);
    let shut = shutDoorways(mask, lines, w, h, x, y, DOORWAY);
    const left = size(shut?.mask ?? mask);
    if (left > n * LEAK_SHARE) {
      const wider = shutDoorways(mask, lines, w, h, x, y, WIDE_DOORWAY);
      if (wider && size(wider.mask) < left * CLOSED_SHARE) shut = wider;
    }
    if (shut) {
      mask = shut.mask;
      gaps.push(...shut.gaps);
    }
    if (!enclosed(mask, lines, n)) return { ok: false, problem: { reason: "open", point } };
    const through = shut ? computeFillAlpha(mask, lines, w, h) : flooded.alpha;
    for (let i = 0; i < n; i++) {
      if (!mask[i]) continue;
      const a = input.tuck ? through[i]! : Math.min(through[i]!, 255 - lines[i * 4 + 3]!);
      if (a > alpha[i]!) alpha[i] = a;
    }
  }
  let area = 0;
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  for (let i = 0; i < n; i++) {
    if (!alpha[i]) continue;
    const x = i % w;
    const y = (i - x) / w;
    area++;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return { ok: true, cut: { alpha, area, bbox: { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 }, gaps } };
}

/**
 * If an area runs through an opening at most 2 × `half` px wide into another good-sized space,
 * shut it: returns the area without that space, and where the openings are. Returns null if
 * there is nothing to shut.
 */
function shutDoorways(area: Uint8Array, lines: Uint8ClampedArray, w: number, h: number, x: number, y: number, half: number): { mask: Uint8Array; gaps: Cut["gaps"] } | null {
  const others = beyondDoorways(area, inkWalls(lines, w * h), w, h, x, y, half);
  if (!others) return null;
  const mask = scanlineFill(area.map((v, i) => (v && !others[i] ? 1 : 0)), w, h, x, y);
  return { mask, gaps: openings(mask, others, lines, w, h) };
}

/** Whether the ink keeps anything out: some clear paper lies outside the area. */
function enclosed(mask: Uint8Array, lines: Uint8ClampedArray, n: number): boolean {
  let outside = 0;
  for (let i = 0; i < n; i++) if (!mask[i] && lines[i * 4 + 3]! <= HARD_LINE) outside++;
  return outside > n * 0.0005;
}

/** The nearest clear paper to a point on ink, on up to two sides of the line. */
function clearNear(lines: Uint8ClampedArray, w: number, h: number, x: number, y: number): [number, number][] {
  const clear = (px: number, py: number) => px >= 0 && py >= 0 && px < w && py < h && lines[(py * w + px) * 4 + 3]! <= 6;
  const reach: { d: number; x: number; y: number; dir: number }[] = [];
  for (let dir = 0; dir < 8; dir++) {
    const dx = Math.round(Math.cos((dir * Math.PI) / 4));
    const dy = Math.round(Math.sin((dir * Math.PI) / 4));
    for (let d = 1; d <= 60; d++) {
      if (!clear(x + dx * d, y + dy * d)) continue;
      const px = x + dx * (d + 5);
      const py = y + dy * (d + 5);
      if (clear(px, py)) reach.push({ d, x: px, y: py, dir });
      break;
    }
  }
  reach.sort((a, b) => a.d - b.d);
  const first = reach[0];
  if (!first) return [];
  const across = reach.find((r) => r.dir === (first.dir + 4) % 8);
  return [first, ...(across ? [across] : [])].map((r) => [r.x, r.y]);
}

/** Where the outline of `inner` is open toward the rest of `outer`: the middle of each opening. */
function openings(inner: Uint8Array, outer: Uint8Array, lines: Uint8ClampedArray, w: number, h: number): { x: number; y: number }[] {
  const found: { x: number; y: number; n: number }[] = [];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (!inner[i] || lines[i * 4 + 3]! > 6) continue;
      const beyond = [i - 1, i + 1, i - w, i + w].some((j) => !inner[j] && outer[j] && lines[j * 4 + 3]! <= 6);
      if (!beyond) continue;
      const near = found.find((f) => Math.hypot(f.x / f.n - x, f.y / f.n - y) < 40);
      if (near) {
        near.x += x;
        near.y += y;
        near.n++;
      } else {
        found.push({ x, y, n: 1 });
      }
    }
  }
  return found.slice(0, 3).map((f) => ({ x: Math.round(f.x / f.n), y: Math.round(f.y / f.n) }));
}

// ------------------------------------------------------------------- keeping them

/** Run-length encoded: each entry is a run's length × 256 plus its value. A shape's mask takes a few KB. */
export function packMask(alpha: Uint8Array): Uint32Array {
  const runs: number[] = [];
  for (let i = 0; i < alpha.length; ) {
    const v = alpha[i]!;
    let j = i + 1;
    while (j < alpha.length && alpha[j] === v) j++;
    runs.push((j - i) * 256 + v);
    i = j;
  }
  return Uint32Array.from(runs);
}

export function sameRuns(a: Uint32Array, b: Uint32Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** A packed mask as a full-canvas surface; only its alpha matters. */
export function maskSurface(makeSurface: SurfaceFactory, runs: Uint32Array, width: number, height: number): Surface {
  const s = makeSurface(width, height);
  const ctx = ctxOf(s);
  const img = ctx.createImageData(width, height);
  let i = 0;
  for (const run of runs) {
    const v = run & 255;
    const end = i + (run >>> 8);
    if (v) for (; i < end; i++) img.data[i * 4 + 3] = v;
    i = end;
  }
  ctx.putImageData(img, 0, 0);
  return s;
}
