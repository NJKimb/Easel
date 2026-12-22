// Brush presets. Each brush is a recipe for stamping dabs along the pen's path.

import type { Medium } from "./pigment.js";
import { BRUSHES, type BlendMode, type BrushName, type StrokeTarget } from "./types.js";

export type BrushTip = "round" | "flat" | "soft" | "stick" | "wash" | "rake" | "spatter" | "smudge";

export interface BrushPreset {
  name: BrushName;
  /** a short line for the artist's briefing */
  brief: string;
  /** one line the model reads in the draw tool's description */
  blurb: string;
  defaultSize: number;
  defaultOpacity: number;
  defaultLayer: StrokeTarget;
  /** dab spacing as a fraction of the dab diameter */
  spacing: number;
  /** 1 = hard edge, 0 = very soft */
  hardness: number;
  /** how much pressure changes dab size (0 = not at all) */
  sizeFromPressure: number;
  /** how much pressure changes dab coverage */
  alphaFromPressure: number;
  /** paper-grain texture strength, 0..1, bitten out of a stamped stroke (a medium has its own way with the paper) */
  grain: number;
  /** how the dried stroke combines with its layer */
  composite: BlendMode;
  /** dab stamp shape (defaults to "round") */
  tip?: BrushTip;
  /** lays its pigment into a film that is developed this way, instead of stamping the canvas (see pigment.ts) */
  medium?: Medium;
  /** how uneven the side of a stick is, 0..1 */
  uneven?: number;
  /** a wide tip guided without hand tremor, which would tilt its straight edges */
  steady?: boolean;
}

export const BRUSH_PRESETS: Record<BrushName, BrushPreset> = {
  pencil: {
    name: "pencil",
    brief: "grainy graphite for sketching and construction lines.",
    blurb: "graphite; light, grainy, pressure-sensitive. For sketching and construction lines.",
    defaultSize: 3,
    defaultOpacity: 0.85,
    defaultLayer: "sketch",
    spacing: 0.12,
    hardness: 0.6,
    sizeFromPressure: 0.35,
    alphaFromPressure: 0.65,
    grain: 0,
    composite: "source-over",
    tip: "stick",
    medium: { kind: "dry", fill: 1.75, soft: 1.5, dust: 0.45 },
    uneven: 0.25,
  },
  ink: {
    name: "ink",
    brief: "crisp, tapered pen for dark accents and intentional outlines.",
    blurb: "crisp ink pen; line width swells with pressure and tapers at the ends. For outlines.",
    defaultSize: 4,
    defaultOpacity: 1,
    defaultLayer: "lines",
    spacing: 0.12,
    hardness: 1,
    sizeFromPressure: 0.75,
    alphaFromPressure: 0,
    grain: 0,
    composite: "source-over",
  },
  marker: {
    name: "marker",
    brief: "translucent, overlapping passes darken (multiply) for flat color and washes.",
    blurb: "felt marker; even, translucent, and overlapping passes darken (multiply). For flat color and shading.",
    defaultSize: 14,
    defaultOpacity: 0.6,
    defaultLayer: "paint",
    spacing: 0.1,
    hardness: 0.8,
    sizeFromPressure: 0.12,
    alphaFromPressure: 0,
    grain: 0.05,
    composite: "multiply",
  },
  brush: {
    name: "brush",
    brief: "soft round paint brush with feathered edges for skies, form modeling, and painterly blending.",
    blurb: "soft round paint brush; feathered edges, covers what is under it, builds up color. For painting, skies, modeling form.",
    defaultSize: 26,
    defaultOpacity: 0.8,
    defaultLayer: "paint",
    spacing: 0.1,
    hardness: 0.3,
    sizeFromPressure: 0.5,
    alphaFromPressure: 0.45,
    grain: 0,
    composite: "source-over",
    tip: "soft",
    medium: { kind: "paint", bite: 0.12 },
  },
  flat: {
    name: "flat",
    brief:
      "flat brush with a straight, hard edge. Opaque, the same width all along, and it stops square exactly at its first and last points with no overhang. For blocks, walls, planks, windows, pixel art and anything with straight sides and square corners.",
    blurb:
      "flat, square-ended brush; opaque, hard-edged, constant width (ignores pressure and taper). Paint stops exactly at the first and last points, so one straight stroke is a clean rectangle: its length by size. One point stamps an upright square. For blocks and hard-edged shapes.",
    defaultSize: 30,
    defaultOpacity: 1,
    defaultLayer: "paint",
    spacing: 0.1,
    hardness: 1,
    sizeFromPressure: 0,
    alphaFromPressure: 0,
    grain: 0,
    composite: "source-over",
    tip: "flat",
    steady: true,
  },
  watercolor: {
    name: "watercolor",
    brief: "transparent washes with a darker rim and settling pigment; each wash deepens the ones under it. For glazes, skies, water, petals and soft shadows on light color.",
    blurb: "transparent watercolor; dries with a darker rim and fine granulation, and pressure makes it richer. One stroke is one even wash, however often it crosses itself, so zigzag to cover an area; another stroke over it glazes darker. It can't lighten paint on its own layer.",
    defaultSize: 40,
    defaultOpacity: 0.8,
    defaultLayer: "paint",
    spacing: 0.07,
    hardness: 0.4,
    sizeFromPressure: 0.4,
    alphaFromPressure: 0,
    grain: 0,
    composite: "multiply",
    tip: "wash",
    medium: { kind: "wash", body: 0.5, rim: 0.75, granulate: 0.35 },
  },
  spatter: {
    name: "spatter",
    brief: "flicks fine droplets off a loaded brush, for stars, snow, spray, sparks, gravel and loose foliage.",
    blurb: "droplets flicked off a loaded brush, at most 120 a stroke, scattered across size px around the path; press harder for more and bigger drops. The brush runs dry along the way (after about 400 px at size 80, 800 px at size 200), so cover a wide area with several strokes. For stars, snow, spray, sand, foliage.",
    defaultSize: 80,
    defaultOpacity: 0.95,
    defaultLayer: "paint",
    spacing: 0.022,
    hardness: 1,
    sizeFromPressure: 0,
    alphaFromPressure: 0,
    grain: 0,
    composite: "source-over",
    tip: "spatter",
  },
  charcoal: {
    name: "charcoal",
    brief: "rich, toothy grain that darkens with pressure for tonal shading and textured drawing.",
    blurb: "compressed charcoal; rich toothy grain, darkens with pressure. For tonal shading and textured drawing.",
    defaultSize: 10,
    defaultOpacity: 0.85,
    defaultLayer: "paint",
    spacing: 0.1,
    hardness: 0.6,
    sizeFromPressure: 0.35,
    alphaFromPressure: 0.75,
    grain: 0,
    composite: "source-over",
    tip: "stick",
    medium: { kind: "dry", fill: 1.5, soft: 0.75, dust: 0.22 },
    uneven: 0.6,
  },
  pastel: {
    name: "pastel",
    brief: "soft dry chalk that catches the paper's grain, for foliage, clouds, fur, and atmospheric texture. Scribble back and forth or dab for clumps such as bushes and clouds; a single stroke stays a streak.",
    blurb: "soft dry chalk; catches the paper's grain, fuller with pressure. For foliage, clouds, fur, and atmospheric highlights.",
    defaultSize: 18,
    defaultOpacity: 0.75,
    defaultLayer: "paint",
    spacing: 0.1,
    hardness: 0.5,
    sizeFromPressure: 0.15,
    alphaFromPressure: 0.5,
    grain: 0,
    composite: "source-over",
    tip: "stick",
    medium: { kind: "dry", fill: 1.9, soft: 1.5, dust: 0.4 },
    uneven: 0.5,
  },
  rake: {
    name: "rake",
    brief: "multi-bristle brush that lays parallel strands along the stroke direction for hair, grass, fur, and visible brushwork.",
    blurb: "multi-bristle rake brush; lays parallel hair/grass/brush-track strands along the stroke direction.",
    defaultSize: 16,
    defaultOpacity: 0.8,
    defaultLayer: "paint",
    spacing: 0.05,
    hardness: 0.3,
    sizeFromPressure: 0.4,
    alphaFromPressure: 0.4,
    grain: 0,
    composite: "source-over",
    tip: "rake",
    medium: { kind: "paint", bite: 0.2 },
  },
  smudge: {
    name: "smudge",
    brief: "blends and softens existing paint along the stroke path without adding new color.",
    blurb: "blends and softens existing paint along the stroke path without adding new color.",
    defaultSize: 24,
    defaultOpacity: 0.9,
    defaultLayer: "paint",
    spacing: 0.08,
    hardness: 0.25,
    sizeFromPressure: 0.25,
    alphaFromPressure: 0,
    grain: 0,
    composite: "source-over",
    tip: "smudge",
    medium: { kind: "smear" },
  },
  eraser: {
    name: "eraser",
    brief: "removes marks; at low opacity it only lifts some color, for soft lights.",
    blurb: "removes marks, or lifts some of the color at low opacity. Erases every layer unless you name one.",
    defaultSize: 18,
    defaultOpacity: 1,
    defaultLayer: "all",
    spacing: 0.1,
    hardness: 0.75,
    sizeFromPressure: 0.2,
    alphaFromPressure: 0,
    grain: 0,
    composite: "destination-out",
  },
};

/** Which layer each tool draws on unless told otherwise, e.g. "pencil→sketch, ink→lines, …, eraser→all layers". */
export function defaultLayerSummary(): string {
  const groups = new Map<StrokeTarget, BrushName[]>();
  for (const b of BRUSHES) {
    const layer = BRUSH_PRESETS[b].defaultLayer;
    groups.set(layer, [...(groups.get(layer) ?? []), b]);
  }
  return [...groups].map(([layer, brushes]) => `${brushes.join("/")}→${layer === "all" ? "all layers" : layer}`).join(", ");
}

export const MIN_SIZE = 1;
export const MAX_SIZE = 240;

/** Dab radius for a pressure value. */
export function dabRadius(preset: Pick<BrushPreset, "sizeFromPressure">, size: number, p: number): number {
  const k = 1 - preset.sizeFromPressure + preset.sizeFromPressure * p;
  return Math.max(0.35, (size / 2) * k);
}

/** The color that stands for a stroke in the log: its own, or eraser pink. */
export const inkColor = (style: { brush: BrushName; color: string }): string => (style.brush === "eraser" ? "#f3b7c3" : style.color);

/** The coverage a full pass aims for at this pressure, 0..1. */
const passCoverage = (preset: Pick<BrushPreset, "alphaFromPressure">, p: number): number => Math.min(1, Math.max(0.02, 1 - preset.alphaFromPressure + preset.alphaFromPressure * p));

/**
 * Per-dab coverage. Dabs overlap about 1/spacing times, so a dab's alpha is chosen so the
 * overlapped total lands near the target coverage for this pressure. `share` is the part of a
 * full pass this dab stands for.
 */
export function dabAlpha(preset: Pick<BrushPreset, "alphaFromPressure" | "spacing">, p: number, share = preset.spacing): number {
  const target = passCoverage(preset, p);
  if (target >= 0.999) return 1;
  return 1 - Math.pow(1 - target, share);
}

/** The same as optical depth, which simply adds up where dabs overlap: what a full pass lays down. */
export function dabDepth(preset: BrushPreset, p: number): number {
  return -Math.log(1 - Math.min(0.985, passCoverage(preset, p)));
}
