// Brush presets. Each brush is a recipe for stamping dabs along the pen's path.

import type { BlendMode, BrushName, StrokeTarget } from "./types.js";

export type BrushTip = "round" | "bristle" | "charcoal" | "rake" | "smudge";

export interface BrushPreset {
  name: BrushName;
  /** one line the model reads in the tool description */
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
}

export const BRUSH_PRESETS: Record<BrushName, BrushPreset> = {
  pencil: {
    name: "pencil",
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
  charcoal: {
    name: "charcoal",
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
