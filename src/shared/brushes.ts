// Brush presets. Each brush is a recipe for stamping dabs along the pen's path.

import { BRUSHES, type BlendMode, type BrushName, type StrokeTarget } from "./types.js";

export type BrushTip = "round" | "flat" | "bristle" | "charcoal" | "rake" | "smudge";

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
  /** paper-grain texture strength, 0..1 */
  grain: number;
  /** how the dried stroke combines with its layer */
  composite: BlendMode;
  /** dab stamp shape (defaults to "round") */
  tip?: BrushTip;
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
    spacing: 0.18,
    hardness: 0.85,
    sizeFromPressure: 0.35,
    alphaFromPressure: 0.65,
    grain: 0.55,
    composite: "source-over",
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
    blurb: "soft round paint brush; feathered edges, builds up color. For painting, skies, blending.",
    defaultSize: 26,
    defaultOpacity: 0.8,
    defaultLayer: "paint",
    spacing: 0.1,
    hardness: 0.3,
    sizeFromPressure: 0.5,
    alphaFromPressure: 0.45,
    grain: 0.18,
    composite: "source-over",
    tip: "round",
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
  charcoal: {
    name: "charcoal",
    brief: "rich, toothy grain that darkens with pressure for tonal shading and textured drawing.",
    blurb: "compressed charcoal; rich toothy grain, darkens with pressure. For tonal shading and textured drawing.",
    defaultSize: 10,
    defaultOpacity: 0.85,
    defaultLayer: "paint",
    spacing: 0.14,
    hardness: 0.65,
    sizeFromPressure: 0.45,
    alphaFromPressure: 0.7,
    grain: 0.78,
    composite: "source-over",
    tip: "charcoal",
  },
  pastel: {
    name: "pastel",
    brief: "soft dry chalk/bristle stroke for foliage, clouds, fur, and atmospheric texture.",
    blurb: "soft dry pastel/chalk; broken textured stroke for foliage, clouds, fur, and atmospheric highlights.",
    defaultSize: 18,
    defaultOpacity: 0.75,
    defaultLayer: "paint",
    spacing: 0.14,
    hardness: 0.5,
    sizeFromPressure: 0.35,
    alphaFromPressure: 0.55,
    grain: 0.45,
    composite: "source-over",
    tip: "bristle",
  },
  rake: {
    name: "rake",
    brief: "multi-bristle brush that lays parallel strands along the stroke direction for hair, grass, fur, and visible brushwork.",
    blurb: "multi-bristle rake brush; lays parallel hair/grass/brush-track strands along the stroke direction.",
    defaultSize: 16,
    defaultOpacity: 0.8,
    defaultLayer: "paint",
    spacing: 0.15,
    hardness: 0.7,
    sizeFromPressure: 0.4,
    alphaFromPressure: 0.4,
    grain: 0.2,
    composite: "source-over",
    tip: "rake",
  },
  smudge: {
    name: "smudge",
    brief: "blends and softens existing paint along the stroke path without adding new color.",
    blurb: "blends and softens existing paint along the stroke path without adding new color.",
    defaultSize: 24,
    defaultOpacity: 0.65,
    defaultLayer: "paint",
    spacing: 0.12,
    hardness: 0.25,
    sizeFromPressure: 0.25,
    alphaFromPressure: 0.35,
    grain: 0,
    composite: "source-over",
    tip: "smudge",
  },
  eraser: {
    name: "eraser",
    brief: "removes marks.",
    blurb: "removes marks. Erases every layer unless you name one.",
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
export function dabRadius(preset: BrushPreset, size: number, p: number): number {
  const k = 1 - preset.sizeFromPressure + preset.sizeFromPressure * p;
  return Math.max(0.35, (size / 2) * k);
}

/**
 * Per-dab coverage. Dabs overlap about 1/spacing times, so a dab's alpha is chosen so the
 * overlapped total lands near the target coverage for this pressure.
 */
export function dabAlpha(preset: BrushPreset, p: number): number {
  const target = Math.min(1, Math.max(0.02, 1 - preset.alphaFromPressure + preset.alphaFromPressure * p));
  if (target >= 0.999) return 1;
  return 1 - Math.pow(1 - target, preset.spacing);
}
