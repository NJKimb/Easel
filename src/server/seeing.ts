// Ways of looking. Trained artists don't trust a plain look at their own work: they flip it
// in a mirror to catch lopsided faces and leaning verticals, squint so only the big shapes
// are left, and check it in black and white to see whether the lights and darks carry it.
// This file has the image work behind those, and the color measurements the comparison with
// a reference is built on. It only ever changes copies: nothing here can mark the paper.

import { rgbToHex } from "../shared/color.js";
import type { Rect } from "../shared/types.js";

export const WAYS = ["mirror", "squint", "values"] as const;
export type Way = (typeof WAYS)[number];

/** Pixels as getImageData gives them. Take the fields out once before a loop: the canvas library works them out anew on every read. */
export interface Pixels {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** A color by how it looks: L is its tone (0 black to 100 white), a runs green to red and b blue to yellow (CIE Lab). */
export interface Lab {
  L: number;
  a: number;
  b: number;
}

// ------------------------------------------------------------------- color

const LINEAR = Float32Array.from({ length: 256 }, (_, i) => {
  const v = i / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
});
const linear = (v: number) => LINEAR[Math.max(0, Math.min(255, Math.round(v)))]!;
const labCurve = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);

export function toLab(r: number, g: number, b: number): Lab {
  const lr = linear(r);
  const lg = linear(g);
  const lb = linear(b);
  const x = labCurve((0.4124 * lr + 0.3576 * lg + 0.1805 * lb) / 0.9505);
  const y = labCurve(0.2126 * lr + 0.7152 * lg + 0.0722 * lb);
  const z = labCurve((0.0193 * lr + 0.1192 * lg + 0.9505 * lb) / 1.089);
  return { L: 116 * y - 16, a: 500 * (x - y), b: 200 * (y - z) };
}

/** The tone of each of 4096 even steps of light, so finding the tone of a million pixels stays quick. */
const TONES = Float32Array.from({ length: 4097 }, (_, i) => 116 * labCurve(i / 4096) - 16);
const toneOf = (r: number, g: number, b: number) => TONES[Math.round((0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)) * 4096)]!;

/** The gray (0–255) that looks as light as tone L. */
function grayOf(L: number): number {
  const f = (L + 16) / 116;
  const y = f > 0.2069 ? f ** 3 : (f - 16 / 116) / 7.787;
  return Math.round(255 * (y <= 0.0031308 ? y * 12.92 : 1.055 * y ** (1 / 2.4) - 0.055));
}

/** How different two colors look; around 2 is just noticeable, 10 is plainly different. */
export const labDistance = (p: Lab, q: Lab) => Math.hypot(p.L - q.L, p.a - q.a, p.b - q.b);

// ------------------------------------------------------------------- blur

/** Blur one channel: three box blurs each way, which comes out close to a Gaussian. */
export function blurPlane(plane: Float32Array, width: number, height: number, sigma: number): Float32Array {
  const radius = Math.round((Math.sqrt(4 * sigma * sigma + 1) - 1) / 2);
  if (radius < 1) return plane;
  let from = plane;
  let to = new Float32Array(plane.length);
  for (let pass = 0; pass < 3; pass++) {
    boxBlur(from, to, width, height, 1, width, radius);
    const spare = from === plane ? new Float32Array(plane.length) : from;
    boxBlur(to, spare, height, width, width, 1, radius);
    from = spare;
  }
  return from;
}

/** One running average along `count` lines of `length` pixels; the edge pixel stands in for what lies beyond it. */
function boxBlur(src: Float32Array, out: Float32Array, length: number, count: number, step: number, lineStep: number, radius: number): void {
  const span = radius * 2 + 1;
  for (let line = 0; line < count; line++) {
    const start = line * lineStep;
    let sum = 0;
    for (let i = -radius; i <= radius; i++) sum += src[start + Math.max(0, Math.min(length - 1, i)) * step]!;
    for (let i = 0; i < length; i++) {
      out[start + i * step] = sum / span;
      const enters = i + radius + 1;
      const leaves = i - radius;
      sum += src[start + (enters < length ? enters : length - 1) * step]! - src[start + (leaves > 0 ? leaves : 0) * step]!;
    }
  }
}

function blurPixels(px: Pixels, sigma: number): void {
  const { data, width, height } = px;
  const n = width * height;
  const plane = new Float32Array(n);
  for (let ch = 0; ch < 3; ch++) {
    for (let i = 0; i < n; i++) plane[i] = data[i * 4 + ch]!;
    const soft = blurPlane(plane, width, height, sigma);
    for (let i = 0; i < n; i++) data[i * 4 + ch] = soft[i]!;
  }
}

// ------------------------------------------------------------------- squint and values

/** Tones are shown in this many grays: two darks, two middles and two lights. */
const STEPS = 6;
const stepOf = (L: number) => Math.max(0, Math.min(STEPS - 1, Math.floor((L / 100) * STEPS)));
const STEP_GRAYS = Array.from({ length: STEPS }, (_, i) => grayOf(4 + (i / (STEPS - 1)) * 92));

/** Look at these pixels squinting, or as grays only. (The mirror is a flip, done when the view is put together.) */
export function lookThrough(px: Pixels, way: Way | undefined): void {
  const edge = Math.max(px.width, px.height);
  if (way === "squint") blurPixels(px, Math.max(2, edge / 80));
  if (way !== "values") return;
  blurPixels(px, edge / 700); // so paper grain doesn't break the steps up into speckle
  const { data } = px;
  for (let i = 0; i < data.length; i += 4) {
    data[i] = data[i + 1] = data[i + 2] = STEP_GRAYS[stepOf(toneOf(data[i]!, data[i + 1]!, data[i + 2]!))]!;
  }
}

// ------------------------------------------------------------------- cells

/** An area averaged into square cells: coarse enough to judge masses, fine enough to place them. */
export interface Cells {
  cols: number;
  rows: number;
  /** cell side, in canvas px */
  size: number;
  /** the part of the canvas they cover */
  region: Rect;
  lab: Lab[];
  /** average color of each cell: r, g, b, r, g, b, … */
  rgb: Float32Array;
  /** canvas px in each cell (those on the right and bottom edges may be cut off) */
  area: Float32Array;
}

/** Average an area into about `across` cells along its longer side. `px` holds exactly that area, one pixel per canvas px. */
export function cellsOf(px: Pixels, region: Rect, across: number): Cells {
  const { data, width } = px;
  const size = Math.max(2, Math.round(Math.max(region.w, region.h) / across));
  const cols = Math.ceil(region.w / size);
  const rows = Math.ceil(region.h / size);
  const rgb = new Float32Array(cols * rows * 3);
  const area = new Float32Array(cols * rows);
  for (let y = 0; y < region.h; y++) {
    const row = Math.floor(y / size) * cols;
    for (let x = 0; x < region.w; x++) {
      const cell = row + Math.floor(x / size);
      const p = (y * width + x) * 4;
      rgb[cell * 3]! += data[p]!;
      rgb[cell * 3 + 1]! += data[p + 1]!;
      rgb[cell * 3 + 2]! += data[p + 2]!;
      area[cell]!++;
    }
  }
  const lab: Lab[] = [];
  for (let i = 0; i < area.length; i++) {
    for (let ch = 0; ch < 3; ch++) rgb[i * 3 + ch]! /= area[i]!;
    lab.push(toLab(rgb[i * 3]!, rgb[i * 3 + 1]!, rgb[i * 3 + 2]!));
  }
  return { cols, rows, size, region, lab, rgb, area };
}

/** The share of each cell's pixels that are set in a mask covering the same area. */
export function shareOf(cells: Cells, mask: Uint8Array): Float32Array {
  const out = new Float32Array(cells.area.length);
  const { region, size, cols } = cells;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    const x = i % region.w;
    out[Math.floor((i - x) / region.w / size) * cols + Math.floor(x / size)]!++;
  }
  return out.map((n, i) => n / cells.area[i]!);
}

/**
 * Gather touching cells into masses, biggest first. With `alike` (one or more readings per
 * cell), a mass only takes in cells whose readings stay within `within` of its average, so
 * a picture falls apart into areas of one color instead of running together.
 */
export function groupCells(cells: Cells, include: (i: number) => boolean, alike: readonly (readonly Lab[])[] = [], within = 16): number[][] {
  const { cols, rows } = cells;
  const taken = new Uint8Array(cols * rows);
  const around = (i: number) => {
    const x = i % cols;
    return [x > 0 ? i - 1 : -1, x < cols - 1 ? i + 1 : -1, i - cols, i + cols].filter((j) => j >= 0 && j < taken.length && include(j));
  };
  let starts = Array.from(taken.keys()).filter(include);
  if (alike.length) {
    // begin in the middle of even areas, not on the edge between two
    const uneven = new Map(starts.map((i) => [i, Math.max(0, ...around(i).flatMap((j) => alike.map((a) => labDistance(a[i]!, a[j]!))))]));
    starts = starts.sort((i, j) => uneven.get(i)! - uneven.get(j)!);
  }
  const groups: number[][] = [];
  for (const start of starts) {
    if (taken[start]) continue;
    taken[start] = 1;
    const group = [start];
    const sums = alike.map((a) => ({ ...a[start]! }));
    for (let k = 0; k < group.length; k++) {
      for (const j of around(group[k]!)) {
        const n = group.length;
        if (taken[j] || !alike.every((a, m) => labDistance(a[j]!, { L: sums[m]!.L / n, a: sums[m]!.a / n, b: sums[m]!.b / n }) < within)) continue;
        taken[j] = 1;
        group.push(j);
        alike.forEach((a, m) => {
          sums[m]!.L += a[j]!.L;
          sums[m]!.a += a[j]!.a;
          sums[m]!.b += a[j]!.b;
        });
      }
    }
    groups.push(group);
  }
  return groups.sort((p, q) => areaOf(cells, q) - areaOf(cells, p));
}

export const areaOf = (cells: Cells, group: readonly number[]) => group.reduce((sum, i) => sum + cells.area[i]!, 0);

/** Where a mass of cells is: its bounds, and a point inside it as near its middle as possible. */
export function placeOf(cells: Cells, group: readonly number[]): { bounds: Rect; x: number; y: number } {
  const { cols, size, region } = cells;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, sx = 0, sy = 0;
  for (const i of group) {
    const x = i % cols;
    const y = (i - x) / cols;
    sx += x;
    sy += y;
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
  }
  const mx = sx / group.length;
  const my = sy / group.length;
  const off = (i: number) => (i % cols - mx) ** 2 + (Math.floor(i / cols) - my) ** 2;
  const near = group.reduce((best, i) => (off(i) < off(best) ? i : best));
  const px = near % cols;
  const py = Math.floor(near / cols);
  const right = Math.min(region.w, (x1 + 1) * size);
  const bottom = Math.min(region.h, (y1 + 1) * size);
  return {
    bounds: { x: region.x + x0 * size, y: region.y + y0 * size, w: right - x0 * size, h: bottom - y0 * size },
    x: region.x + Math.min(region.w - 1, Math.round((px + 0.5) * size)),
    y: region.y + Math.min(region.h - 1, Math.round((py + 0.5) * size)),
  };
}

/** The color of a mass of cells. Those on its edge are mixed with whatever lies beside it, so the odd ones out don't count. */
export function colorOf(cells: Cells, group: readonly number[]): { hex: string; lab: Lab } {
  const mean = (some: readonly number[]) => {
    const total = areaOf(cells, some);
    return [0, 1, 2].map((ch) => some.reduce((sum, i) => sum + cells.rgb[i * 3 + ch]! * cells.area[i]!, 0) / total) as [number, number, number];
  };
  const about = toLab(...mean(group));
  const typical = [...group].sort((i, j) => labDistance(cells.lab[i]!, about) - labDistance(cells.lab[j]!, about)).slice(0, Math.ceil(group.length * 0.75));
  const color = mean(typical);
  return { hex: rgbToHex(...color), lab: toLab(...color) };
}

export const span = (r: Rect) => `x ${r.x}–${r.x + r.w}, y ${r.y}–${r.y + r.h}`;

/** A share as a percentage that never rounds a little something down to nothing. */
export const percent = (share: number) => (share > 0 && share < 0.01 ? "under 1%" : `${Math.round(share * 100)}%`);

// ------------------------------------------------------------------- tones in words

/**
 * How the tones of an area are spread and where its lightest and darkest masses lie, so
 * "it's all middle gray" is a fact and not a feeling. `marked` (the same area, 1 where there
 * are marks) keeps bare paper from passing for a painted light.
 */
export function describeTones(px: Pixels, region: Rect, marked?: Uint8Array): string {
  const cells = cellsOf(px, region, 96);
  const share = marked ? shareOf(cells, marked) : null;
  const painted = (i: number) => !share || share[i]! > 0.1;
  const solid = (i: number) => !share || share[i]! > 0.75; // cells half on bare paper say nothing about the paint
  const all = region.w * region.h;
  const third = [0, 0, 0];
  const steps = new Array<number>(STEPS).fill(0);
  const loose = new Array<number>(STEPS).fill(0);
  let bare = 0;
  cells.lab.forEach((c, i) => {
    const step = stepOf(c.L);
    third[Math.floor(step / 2)]! += cells.area[i]!;
    if (!painted(i)) bare += cells.area[i]!;
    else (solid(i) ? steps : loose)[step]! += cells.area[i]!;
  });
  const [dark, middle, light] = third as [number, number, number];
  const paper = bare ? ` (bare paper is ${percent(bare / all)} of the area)` : "";
  const lines = [`${percent(light / all)} light, ${percent(middle / all)} middle, ${percent(dark / all)} dark${paper}.`];
  if (bare >= all) return lines[0]!;

  // loose hatching never covers a cell: then every cell with marks has to do
  const sum = (of: number[]) => of.reduce((p, q) => p + q, 0);
  const counts = sum(steps) >= sum(loose) ? solid : painted;
  if (counts === painted) loose.forEach((n, i) => (steps[i]! += n));

  // the outermost gray that covers more than a few specks, and its biggest mass
  const enough = Math.max(1, sum(steps) * 0.01);
  const darkest = steps.findIndex((n) => n >= enough);
  const lightest = steps.findLastIndex((n) => n >= enough);
  const mass = (step: number) => {
    const group = groupCells(cells, (i) => counts(i) && stepOf(cells.lab[i]!.L) === step)[0]!;
    const at = placeOf(cells, group);
    return `around (${at.x}, ${at.y}), ${span(at.bounds)}, tone ${Math.round(colorOf(cells, group).lab.L)}`;
  };
  const what = marked ? "painted " : "";
  if (darkest === lightest) {
    lines.push(`Everything ${what || "in it "}sits in one step of ${STEPS}: there is no contrast to read shapes by.`);
    return lines.join(" ");
  }
  lines.push(`Darkest mass ${mass(darkest)}; lightest ${what}mass ${mass(lightest)} (0 is black, 100 white).`);
  if (darkest >= 2) lines.push("There are no real darks.");
  if (lightest <= 3) lines.push(`There are no ${what}lights.`);
  if (lightest - darkest === 1) lines.push("The tones are close together, so it will read flat.");
  return lines.join(" ");
}
