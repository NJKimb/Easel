// Bucket fill that behaves like an artist's "fill under the line art":
//
//  - The region is grown from the seed through pixels of similar color in the visible art.
//  - Ink on the lines layer is a wall. With gapClose = r, walls are thickened by r pixels
//    first, so a gap up to about 2r wide in an outline does not let paint leak out.
//  - Tips and corners too narrow for that are reached as well, as long as they don't lead through
//    a gap into another space.
//  - The filled region is then grown back by r + 1 pixels, constrained to similar color or
//    to the neighbourhood of lines, so the paint tucks under the outline with no halo.

import type { Rect } from "./types.js";

export interface FillInput {
  width: number;
  height: number;
  /** RGBA of the visible art the fill "sees" (paper + paint + lines), row-major; null to see nothing but the ink */
  reference: Uint8ClampedArray | null;
  /** RGBA of the lines layer; its alpha channel is the wall */
  lines: Uint8ClampedArray | null;
  x: number;
  y: number;
  /** max per-channel difference from the seed color, 0..255 */
  tolerance: number;
  /** wall thickening in px, 0..8 */
  gapClose: number;
}

export interface FillResult {
  mask: Uint8Array;
  /** Anti-aliased alpha (0..255): exact 255 on interior and line-adjacent pixels, feathered on exposed 1px fringes. */
  alpha: Uint8Array;
  area: number;
  bbox: Rect | null;
  /** why nothing was filled, if nothing was */
  reason?: string;
}

/** Ink at least this opaque is a wall. */
export const HARD_LINE = 96;
const SOFT_LINE = 6;

export function floodFill(input: FillInput): FillResult {
  const { width: w, height: h, reference: ref, lines } = input;
  const n = w * h;
  const sx = Math.round(input.x);
  const sy = Math.round(input.y);
  const empty = (reason: string): FillResult => ({ mask: new Uint8Array(n), alpha: new Uint8Array(n), area: 0, bbox: null, reason });
  if (sx < 0 || sy < 0 || sx >= w || sy >= h) return empty("the point is outside the canvas");

  const seed = sy * w + sx;
  const tol = Math.max(0, Math.min(255, input.tolerance));
  const similar = new Uint8Array(n);
  if (ref) {
    const r0 = ref[seed * 4];
    const g0 = ref[seed * 4 + 1];
    const b0 = ref[seed * 4 + 2];
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      const d = Math.max(Math.abs(ref[o] - r0), Math.abs(ref[o + 1] - g0), Math.abs(ref[o + 2] - b0));
      if (d <= tol) similar[i] = 1;
    }
  } else {
    similar.fill(1);
  }

  const hard = new Uint8Array(n);
  const soft = new Uint8Array(n);
  if (lines) {
    for (let i = 0; i < n; i++) {
      const a = lines[i * 4 + 3];
      if (a > HARD_LINE) hard[i] = 1;
      if (a > SOFT_LINE) soft[i] = 1;
    }
  }
  if (hard[seed]) return empty("the point is on a line; pick a point inside the area");

  const gap = Math.max(0, Math.min(8, Math.round(input.gapClose)));
  const walls = gap > 0 ? dilate(hard, w, h, gap) : hard;

  const open = new Uint8Array(n);
  for (let i = 0; i < n; i++) open[i] = similar[i] && !walls[i] ? 1 : 0;
  let usedGap = gap;
  if (!open[seed]) {
    // the seed is inside the thickened wall (a narrow spot): fall back to the raw lines
    for (let i = 0; i < n; i++) open[i] = similar[i] && !hard[i] ? 1 : 0;
    usedGap = 0;
  }

  const mask = scanlineFill(open, w, h, sx, sy);
  const tips = usedGap ? narrowReach(similar, hard, w, h, sx, sy, usedGap) : null;

  // tuck the paint back under the line art
  const allowed = new Uint8Array(n);
  const nearLines = dilate(soft, w, h, usedGap);
  for (let i = 0; i < n; i++) allowed[i] = similar[i] || nearLines[i] ? 1 : 0;
  growWithin(mask, allowed, w, h, usedGap + 1);
  if (tips) {
    growWithin(tips, allowed, w, h, 1);
    for (let i = 0; i < n; i++) if (tips[i]) mask[i] = 1;
  }

  let area = 0;
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (!mask[row + x]) continue;
      area++;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  const alpha = area > 0 ? computeFillAlpha(mask, lines, w, h) : new Uint8Array(n);
  return { mask, alpha, area, bbox: area ? { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 } : null };
}

/** Everything reachable from (sx, sy) without going through a gap up to 2 × `gap` px wide into another space. */
function narrowReach(similar: Uint8Array, hard: Uint8Array, w: number, h: number, sx: number, sy: number, gap: number): Uint8Array {
  const open = similar.map((v, i) => (v && !hard[i] ? 1 : 0));
  const whole = scanlineFill(open, w, h, sx, sy);
  const others = beyondDoorways(whole, hard, w, h, sx, sy, gap);
  if (!others) return whole;
  return scanlineFill(whole.map((v, i) => (v && !others[i] ? 1 : 0)), w, h, sx, sy);
}

/** Where the lines layer is a wall. */
export function inkWalls(lines: Uint8ClampedArray, n: number): Uint8Array {
  const ink = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (lines[i * 4 + 3]! > HARD_LINE) ink[i] = 1;
  return ink;
}

/** How many px of a space must lie clear of its walls for it to count as one. */
const ROOM = 60;

/**
 * The good-sized spaces that `area` only reaches through openings at most 2 × `half` px wide,
 * seen from (x, y). Returns null if there are none.
 */
export function beyondDoorways(area: Uint8Array, walls: Uint8Array, w: number, h: number, x: number, y: number, half: number): Uint8Array | null {
  const n = w * h;
  const thick = dilate(walls, w, h, half);
  const clear = area.map((v, i) => (v && !thick[i] ? 1 : 0));
  if (!clear[y * w + x]) return null; // the point itself is in a narrow spot
  const here = scanlineFill(clear, w, h, x, y);
  for (let i = 0; i < n; i++) if (here[i]) clear[i] = 0;
  const others = new Uint8Array(n);
  let found = false;
  for (let i = 0; i < n; i++) {
    if (!clear[i]) continue;
    // walk the space from here, crossing it off as we go
    const space = [i];
    clear[i] = 0;
    for (let k = 0; k < space.length; k++) {
      const j = space[k]!;
      const px = j % w;
      for (const next of [px > 0 ? j - 1 : -1, px < w - 1 ? j + 1 : -1, j - w, j + w]) {
        if (next < 0 || next >= n || !clear[next]) continue;
        clear[next] = 0;
        space.push(next);
      }
    }
    if (space.length < ROOM) continue;
    found = true;
    for (const j of space) others[j] = 1;
  }
  if (!found) return null;
  growWithin(others, area, w, h, half + 1);
  return others;
}

/**
 * Compute fill alpha (0..255) from a binary mask: interior pixels and pixels on/adjacent to
 * hard lines remain exact 255; exposed 1px outer fringe pixels are softly anti-aliased.
 */
export function computeFillAlpha(
  mask: Uint8Array,
  lines: Uint8ClampedArray | null,
  w: number,
  h: number,
): Uint8Array {
  const n = w * h;
  const alpha = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      if (!mask[i]) continue;
      // Fast interior check: all in-bounds 4-connected neighbors are inside the mask.
      const leftOut = x > 0 && !mask[i - 1];
      const rightOut = x < w - 1 && !mask[i + 1];
      const upOut = y > 0 && !mask[i - w];
      const downOut = y < h - 1 && !mask[i + w];
      if (!leftOut && !rightOut && !upOut && !downOut) {
        alpha[i] = 255;
        continue;
      }
      // Keep edges tucked under hard line art crisp and fully opaque.
      if (lines) {
        let nearHard = lines[i * 4 + 3] > HARD_LINE;
        if (!nearHard) {
          for (let dy = -1; dy <= 1 && !nearHard; dy++) {
            const yy = y + dy;
            if (yy < 0 || yy >= h) continue;
            for (let dx = -1; dx <= 1; dx++) {
              const xx = x + dx;
              if (xx < 0 || xx >= w) continue;
              if (lines[(yy * w + xx) * 4 + 3] > HARD_LINE) {
                nearHard = true;
                break;
              }
            }
          }
        }
        if (nearHard) {
          alpha[i] = 255;
          continue;
        }
      }
      // Weighted 8-neighbor coverage for exposed 1px fringes (canvas border treated as interior).
      let inside = 0;
      let total = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const wgt = dx === 0 || dy === 0 ? 2 : 1;
          total += wgt;
          if (mask[yy * w + xx]) inside += wgt;
        }
      }
      const cov = total > 0 ? inside / total : 1;
      alpha[i] = Math.round(Math.max(128, Math.min(255, 96 + cov * 170)));
    }
  }
  return alpha;
}

/** Span-based flood fill over `open` from (sx, sy). */
export function scanlineFill(open: Uint8Array, w: number, h: number, sx: number, sy: number): Uint8Array {
  const mask = new Uint8Array(w * h);
  const stack: number[] = [sx, sy];
  while (stack.length) {
    const y = stack.pop()!;
    let x = stack.pop()!;
    const row = y * w;
    if (!open[row + x] || mask[row + x]) continue;
    while (x > 0 && open[row + x - 1] && !mask[row + x - 1]) x--;
    let above = false;
    let below = false;
    for (; x < w && open[row + x] && !mask[row + x]; x++) {
      mask[row + x] = 1;
      if (y > 0) {
        const i = row - w + x;
        const go = open[i] && !mask[i];
        if (go && !above) stack.push(x, y - 1);
        above = !!go;
      }
      if (y < h - 1) {
        const i = row + w + x;
        const go = open[i] && !mask[i];
        if (go && !below) stack.push(x, y + 1);
        below = !!go;
      }
    }
  }
  return mask;
}

/** Square dilation by radius r, as two sliding-window passes. */
export function dilate(src: Uint8Array, w: number, h: number, r: number): Uint8Array {
  if (r <= 0) return src.slice();
  const tmp = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let count = 0;
    for (let x = 0; x < Math.min(r, w); x++) count += src[row + x];
    for (let x = 0; x < w; x++) {
      if (x + r < w) count += src[row + x + r];
      if (x - r - 1 >= 0) count -= src[row + x - r - 1];
      tmp[row + x] = count > 0 ? 1 : 0;
    }
  }
  const out = new Uint8Array(w * h);
  for (let x = 0; x < w; x++) {
    let count = 0;
    for (let y = 0; y < Math.min(r, h); y++) count += tmp[y * w + x];
    for (let y = 0; y < h; y++) {
      if (y + r < h) count += tmp[(y + r) * w + x];
      if (y - r - 1 >= 0) count -= tmp[(y - r - 1) * w + x];
      out[y * w + x] = count > 0 ? 1 : 0;
    }
  }
  return out;
}

/** Grow `mask` one pixel at a time (8-connected), only into `allowed` pixels. */
function growWithin(mask: Uint8Array, allowed: Uint8Array, w: number, h: number, steps: number): void {
  let frontier: number[] = [];
  for (let i = 0; i < mask.length; i++) if (mask[i]) frontier.push(i);
  for (let s = 0; s < steps && frontier.length; s++) {
    const next: number[] = [];
    for (const i of frontier) {
      const x = i % w;
      const y = (i - x) / w;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const j = yy * w + xx;
          if (!mask[j] && allowed[j]) {
            mask[j] = 1;
            next.push(j);
          }
        }
      }
    }
    frontier = next;
  }
}
