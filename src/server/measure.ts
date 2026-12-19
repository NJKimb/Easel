// The measuring tool: exact numbers about what is on the paper.
//
// Reading positions off an image is the weakest part of drawing by eye, so the artist
// can ask instead: where the marks in a region are, which separate shapes they form
// (with size, center and color), and where a horizontal or vertical line crosses them.

import { nearestName, rgbToHex } from "../shared/color.js";
import { LAYERS, type LayerName, type Rect } from "../shared/types.js";
import type { Studio } from "./studio.js";

export interface MeasureRequest {
  region?: Rect;
  layer?: LayerName | "all";
  row?: number;
  column?: number;
}

export interface MeasureResult {
  text: string;
  /** a one-line version for the studio log */
  summary: string;
}

const ALPHA = 48; // a pixel counts as marked above this alpha
const SPECK = 16; // shapes smaller than this many px are only counted
const LIST = 10; // shapes listed by name
const RUNS = 24; // crossings listed per line

export function measure(st: Studio, req: MeasureRequest): MeasureResult {
  const layers: LayerName[] = !req.layer || req.layer === "all" ? [...LAYERS] : [req.layer];
  const layerText = layers.length === LAYERS.length ? "all layers" : `the ${layers[0]} layer`;
  const r = clampRect(req.region ?? { x: 0, y: 0, w: st.width, h: st.height }, st.width, st.height);
  const lines: string[] = [];
  let summary: string;

  if (!r) {
    lines.push(`That region is off the canvas (0–${st.width}, 0–${st.height}).`);
    summary = "Measured nothing: the region was off the canvas.";
  } else {
    const mask = maskOf(st, layers, r);
    const view = viewData(st, r);
    const shapes = components(mask, r, view);
    const where = `x ${r.x}–${r.x + r.w}, y ${r.y}–${r.y + r.h}`;
    if (!shapes.all.length) {
      lines.push(`No marks on ${layerText} in ${where}.`);
      summary = `Measured ${layerText} in ${where}: empty.`;
    } else {
      const b = shapes.bounds!;
      lines.push(`Marks on ${layerText} in ${where} span x ${b.x0}–${b.x1 + 1}, y ${b.y0}–${b.y1 + 1} (${b.x1 + 1 - b.x0}×${b.y1 + 1 - b.y0} px).`);
      const big = shapes.all.filter((s) => s.area >= SPECK);
      const specks = shapes.all.length - big.length;
      if (big.length) {
        lines.push(big.length > 1 ? `${big.length} separate shapes, largest first:` : "1 shape:");
        big.slice(0, LIST).forEach((s, i) => {
          const name = nearestName(s.color);
          lines.push(
            `#${i + 1} x ${s.x0}–${s.x1 + 1}, y ${s.y0}–${s.y1 + 1} (${s.x1 + 1 - s.x0}×${s.y1 + 1 - s.y0}), center (${Math.round(s.cx)}, ${Math.round(s.cy)}), ${s.area} px, ${s.color}${name ? ` (${name})` : ""}`,
          );
        });
        if (big.length > LIST) lines.push(`…and ${big.length - LIST} smaller shapes.`);
      }
      if (specks) lines.push(`Plus ${specks} speck${specks > 1 ? "s" : ""} under ${SPECK} px.`);
      summary = `Measured ${layerText} in ${where}: ${big.length} shape${big.length === 1 ? "" : "s"}.`;
    }
  }

  if (req.row !== undefined) lines.push(crossings(st, layers, "row", req.row));
  if (req.column !== undefined) lines.push(crossings(st, layers, "column", req.column));
  lines.push("Shapes are groups of touching marked pixels; an outline and the color inside it count as one shape when they touch.");
  return { text: lines.join("\n"), summary };
}

function clampRect(r: Rect, width: number, height: number): Rect | null {
  const x0 = Math.max(0, Math.floor(Math.min(r.x, r.x + r.w)));
  const y0 = Math.max(0, Math.floor(Math.min(r.y, r.y + r.h)));
  const x1 = Math.min(width, Math.ceil(Math.max(r.x, r.x + r.w)));
  const y1 = Math.min(height, Math.ceil(Math.max(r.y, r.y + r.h)));
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

function maskOf(st: Studio, layers: LayerName[], r: Rect): Uint8Array {
  const mask = new Uint8Array(r.w * r.h);
  for (const l of layers) {
    const d = st.ctx(l).getImageData(r.x, r.y, r.w, r.h).data;
    for (let i = 0; i < mask.length; i++) if (d[i * 4 + 3]! > ALPHA) mask[i] = 1;
  }
  return mask;
}

function viewData(st: Studio, r: Rect): Uint8ClampedArray {
  const view = st.view();
  return (view.getContext("2d").getImageData(r.x, r.y, r.w, r.h).data as unknown) as Uint8ClampedArray;
}

interface Shape {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  area: number;
  cx: number;
  cy: number;
  color: string;
}

/** Group touching marked pixels (8-connected) into shapes. */
function components(mask: Uint8Array, r: Rect, view: Uint8ClampedArray): { all: Shape[]; bounds: { x0: number; y0: number; x1: number; y1: number } | null } {
  const seen = new Uint8Array(mask.length);
  const stack = new Int32Array(mask.length);
  const all: Shape[] = [];
  let bounds: { x0: number; y0: number; x1: number; y1: number } | null = null;
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || seen[start]) continue;
    let top = 0;
    stack[top++] = start;
    seen[start] = 1;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    let area = 0, sx = 0, sy = 0, sr = 0, sg = 0, sb = 0;
    while (top) {
      const i = stack[--top]!;
      const px = i % r.w;
      const py = (i - px) / r.w;
      area++;
      sx += px;
      sy += py;
      sr += view[i * 4]!;
      sg += view[i * 4 + 1]!;
      sb += view[i * 4 + 2]!;
      if (px < x0) x0 = px;
      if (px > x1) x1 = px;
      if (py < y0) y0 = py;
      if (py > y1) y1 = py;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = py + dy;
        if (ny < 0 || ny >= r.h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = px + dx;
          if (nx < 0 || nx >= r.w) continue;
          const j = ny * r.w + nx;
          if (mask[j] && !seen[j]) {
            seen[j] = 1;
            stack[top++] = j;
          }
        }
      }
    }
    const s: Shape = {
      x0: x0 + r.x,
      y0: y0 + r.y,
      x1: x1 + r.x,
      y1: y1 + r.y,
      area,
      cx: sx / area + r.x + 0.5,
      cy: sy / area + r.y + 0.5,
      color: rgbToHex(Math.round(sr / area), Math.round(sg / area), Math.round(sb / area)),
    };
    all.push(s);
    bounds = bounds
      ? { x0: Math.min(bounds.x0, s.x0), y0: Math.min(bounds.y0, s.y0), x1: Math.max(bounds.x1, s.x1), y1: Math.max(bounds.y1, s.y1) }
      : { x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1 };
  }
  all.sort((a, b) => b.area - a.area);
  return { all, bounds };
}

/** Where a full-width row (or full-height column) of the canvas crosses marks. */
function crossings(st: Studio, layers: LayerName[], axis: "row" | "column", at: number): string {
  const pos = Math.round(at);
  const len = axis === "row" ? st.width : st.height;
  const name = axis === "row" ? `y = ${pos}` : `x = ${pos}`;
  if (pos < 0 || pos >= (axis === "row" ? st.height : st.width)) return `The line at ${name} is off the canvas.`;
  const r = axis === "row" ? { x: 0, y: pos, w: st.width, h: 1 } : { x: pos, y: 0, w: 1, h: st.height };
  const mask = maskOf(st, layers, r);
  const view = viewData(st, r);
  const runs: string[] = [];
  let count = 0;
  for (let i = 0; i < len; i++) {
    if (!mask[i]) continue;
    let j = i;
    while (j + 1 < len && mask[j + 1]) j++;
    count++;
    if (runs.length < RUNS) {
      const m = (i + j) >> 1;
      const hex = rgbToHex(view[m * 4]!, view[m * 4 + 1]!, view[m * 4 + 2]!);
      runs.push(`${i === j ? i : `${i}–${j + 1}`} (${hex})`);
    }
    i = j;
  }
  const axisName = axis === "row" ? "x" : "y";
  if (!count) return `Along ${name}: no marks.`;
  return `Along ${name}, marks at ${axisName} ${runs.join(", ")}${count > RUNS ? `, and ${count - RUNS} more` : ""}.`;
}
