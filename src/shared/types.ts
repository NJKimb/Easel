// Core data types shared by the server (authoritative canvas) and the browser viewer.

/** Drawable layers, bottom to top. The paper sits beneath all of them. */
export type LayerName = "paint" | "lines" | "highlights" | "sketch";
export const LAYERS: readonly LayerName[] = ["paint", "lines", "highlights", "sketch"];

/** The sketch layer is shown faded, in the viewer and in what the model sees. */
export const SKETCH_OPACITY = 0.6;

export type BlendMode = "source-over" | "multiply" | "screen" | "lighter" | "source-atop" | "destination-out";

/** The blends a draw call may ask for, and the canvas operation each means (null: the brush's own). */
export const BLEND_OPTIONS = {
  normal: null,
  multiply: "multiply",
  screen: "screen",
  lighter: "lighter",
  /** paint only inside marks already on the layer */
  clip: "source-atop",
} as const satisfies Record<string, BlendMode | null>;
export type BlendOption = keyof typeof BLEND_OPTIONS;

export type TaperMode = "both" | "start" | "end" | "none";

export type BrushName =
  | "pencil"
  | "ink"
  | "marker"
  | "brush"
  | "watercolor"
  | "flat"
  | "charcoal"
  | "pastel"
  | "rake"
  | "spatter"
  | "smudge"
  | "eraser";
export const BRUSHES: readonly BrushName[] = [
  "pencil",
  "ink",
  "marker",
  "brush",
  "watercolor",
  "flat",
  "charcoal",
  "pastel",
  "rake",
  "spatter",
  "smudge",
  "eraser",
];

export type Pace = "slow" | "normal" | "quick";

/** Target for a stroke: one layer, or every layer at once (eraser only). */
export type StrokeTarget = LayerName | "all";

/** One point of simulated pen motion. t is milliseconds from the start of the stroke at 1x speed. */
export interface Sample {
  x: number;
  y: number;
  /** pressure, 0..1 */
  p: number;
  t: number;
}

/** Compact wire form of a sample: [x, y, pressure, t]. */
export type PackedSample = [number, number, number, number];

export interface StrokeStyle {
  brush: BrushName;
  /** #rrggbb */
  color: string;
  /** nominal diameter in px */
  size: number;
  /** 0..1, applied when the wet stroke dries onto its layer */
  opacity: number;
  layer: StrokeTarget;
  /** seeds texture so replays are identical */
  seed: number;
  /** optional override for how the dried stroke combines with its layer */
  blend?: BlendMode;
  /** the masking film laid down for this stroke (see stencil.ts): paint lands only where it is cut open */
  stencil?: number;
}

export interface StrokeMark {
  kind: "stroke";
  id: number;
  style: StrokeStyle;
  samples: Sample[];
}

export interface FillMark {
  kind: "fill";
  id: number;
  x: number;
  y: number;
  color: string;
  layer: LayerName;
  tolerance: number;
  gapClose: number;
  /** the paper it was poured on: how far a color reaches depends on what shows through */
  paper: string;
  /** 0..1 fill opacity */
  opacity?: number;
  /** optional gradient from the fill color to another, by way of others (`at` is 0..1 along it) */
  gradient?: {
    color: string;
    via?: { color: string; at: number }[];
    style: "linear" | "radial";
    from?: [number, number];
    to?: [number, number];
  };
}

export interface ClearMark {
  kind: "clear";
  id: number;
  layer: LayerName;
}

export type Mark = StrokeMark | FillMark | ClearMark;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CanvasSpec {
  width: number;
  height: number;
  paper: string;
}

export const CANVAS_PRESETS: Record<string, { width: number; height: number }> = {
  landscape: { width: 1024, height: 768 },
  portrait: { width: 768, height: 1024 },
  square: { width: 896, height: 896 },
};

export const DEFAULT_PAPER = "#fbf8f1";

export function packSample(s: Sample): PackedSample {
  return [round2(s.x), round2(s.y), round3(s.p), round2(s.t)];
}

export function unpackSample(p: PackedSample): Sample {
  return { x: p[0], y: p[1], p: p[2], t: p[3] };
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function unionRect(a: Rect | null, b: Rect | null): Rect | null {
  if (!a) return b;
  if (!b) return a;
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

/** What two rects have in common, or null if they don't meet. */
export function intersectRect(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.w, b.x + b.w) - x;
  const h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}

/**
 * Clamp a rect to a width × height surface and snap it outward to whole pixels. A negative
 * width or height counts from the other edge. Returns null if nothing is left.
 */
export function clampRect(r: Rect, width: number, height: number): Rect | null {
  const x0 = Math.max(0, Math.floor(Math.min(r.x, r.x + r.w)));
  const y0 = Math.max(0, Math.floor(Math.min(r.y, r.y + r.h)));
  const x1 = Math.min(width, Math.ceil(Math.max(r.x, r.x + r.w)));
  const y1 = Math.min(height, Math.ceil(Math.max(r.y, r.y + r.h)));
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}
