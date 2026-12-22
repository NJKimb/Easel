// Tool input schemas and the gesture limits that keep drawing hand-made.

import { z } from "zod";
import { parseColor } from "../shared/color.js";
import { BRUSH_PRESETS, defaultLayerSummary, MAX_SIZE, MIN_SIZE } from "../shared/brushes.js";
import { arcWaypoints, ellipseWaypoints, strokeSamples, type Waypoint } from "../shared/motion.js";
import { hash3 } from "../shared/rng.js";
import { flattenPath } from "../shared/svgpath.js";
import {
  BLEND_OPTIONS,
  BRUSHES,
  LAYERS,
  type BlendMode,
  type BlendOption,
  type BrushName,
  type LayerName,
  type Pace,
  type Sample,
  type StrokeTarget,
  type TaperMode,
} from "../shared/types.js";
import { FITS } from "./reference-sheet.js";
import { WAYS } from "./seeing.js";

export const LIMITS = {
  strokesPerCall: 16,
  pointsPerStroke: 48,
  /** strokes may run off the paper a little, as a real hand would */
  margin: 32,
  maxShapeRadius: 2000,
};

const num = z.number().finite();
const layerEnum = z.enum(LAYERS as [LayerName, ...LayerName[]]);
const TARGETS: readonly StrokeTarget[] = [...LAYERS, "all"];
const targetEnum = z.enum(TARGETS as [StrokeTarget, ...StrokeTarget[]]);
const blendEnum = z.enum(Object.keys(BLEND_OPTIONS) as [BlendOption, ...BlendOption[]]);

const point = z
  .array(num, { error: "each point is itself a list [x, y], so points looks like [[120, 340], [400, 300]]" })
  .min(2)
  .max(3)
  .describe("[x, y] or [x, y, pressure] with pressure 0–1");

/** A flat [x1, y1, x2, y2, …] list, as small models sometimes write, is read as pairs. */
const pairUp = (v: unknown) =>
  Array.isArray(v) && v.length >= 2 && v.length % 2 === 0 && v.every((n) => typeof n === "number")
    ? Array.from({ length: v.length / 2 }, (_, i) => [v[2 * i], v[2 * i + 1]])
    : v;

const ellipse = z
  .object({
    cx: num,
    cy: num,
    rx: num.positive(),
    ry: num.positive(),
    rotation: num.optional().describe("degrees, clockwise"),
    direction: z.enum(["cw", "ccw"]).optional(),
  })
  .describe("one hand-drawn loop around (cx, cy)");

const arc = z
  .object({
    cx: num,
    cy: num,
    r: num.positive(),
    ry: num.positive().optional().describe("vertical radius for an elliptical arc; defaults to r"),
    from: num.describe("start angle in degrees: 0 = right, 90 = down, 180 = left, 270 = up"),
    to: num.describe("end angle in degrees; the arc sweeps from `from` to `to`, so to < from sweeps the other way"),
    rotation: num.optional(),
  })
  .describe("part of a circle or ellipse in one motion");

/** [[x, y], …] is read as [x, y, …]. */
const flatten = (v: unknown) => (Array.isArray(v) && v.every((p) => Array.isArray(p)) ? v.flat() : v);

/** One or more points as [x, y, x, y, …], each in an area to stay inside of. */
export const insideSchema = z.preprocess(
  flatten,
  z
    .array(num)
    .min(2)
    .max(16)
    .refine((v) => v.length % 2 === 0, { error: "give x and y for each point: [x, y], or [x1, y1, x2, y2] for two areas" }),
);

/** [x1, y1, x2, y2, …] as [[x1, y1], [x2, y2], …]. */
export const pairs = (flat: readonly number[]): [number, number][] => Array.from({ length: flat.length / 2 }, (_, i) => [flat[2 * i]!, flat[2 * i + 1]!]);

export const strokeSchema = z
  .object({
    points: z
      .preprocess(pairUp, z.array(point).min(1).max(LIMITS.pointsPerStroke))
      .optional()
      .describe(`1–${LIMITS.pointsPerStroke} waypoints the pen passes through, in order: [[x, y], [x, y], …]`),
    ellipse: ellipse.optional(),
    arc: arc.optional(),
    path: z
      .string()
      .max(2000)
      .optional()
      .describe(
        `SVG path data for one gesture: a single subpath with M, L, H, V, C, S, Q, T, A, Z (absolute or relative), at most ${LIMITS.pointsPerStroke} segments, e.g. "M 300 400 C 340 300, 460 300, 500 400"`,
      ),
    pace: z.enum(["slow", "normal", "quick"]).optional().describe("slow = careful and steady; quick = a loose flick. Default normal."),
    taper: z.enum(["both", "start", "end", "none"]).optional().describe("pressure taper at ends: both (default; none with ruler, or where a stroke crosses the sheet's edge), start, end, or none (uniform line)"),
    ruler: z
      .boolean()
      .optional()
      .describe("draw along a ruler or template: no tremor, even weight. points are joined by straight segments; ellipse, arc and path are exact. For buildings, horizons, lettering, wheels"),
  })
  .describe("one pen-down gesture: exactly one of points, ellipse, arc or path");

export const drawSchema = z.object({
  tool: z.enum(BRUSHES as [BrushName, ...BrushName[]]),
  color: z.string().optional().describe("#rrggbb, #rgb, or a palette name; default black"),
  size: num.min(MIN_SIZE).max(MAX_SIZE).optional().describe("nib diameter in px; each tool has a sensible default"),
  opacity: num.min(0.05).max(1).optional(),
  blend: blendEnum.optional().describe("how strokes combine with the target layer: normal (tool default), multiply (shadows), screen/lighter (glow), clip (source-atop: paint only inside existing marks on that layer)"),
  layer: targetEnum.optional().describe(`defaults by tool: ${defaultLayerSummary()}`),
  inside: insideSchema
    .optional()
    .describe("mask: paint lands only inside the area closed off by ink on the lines layer around this point [x, y], so you can shade boldly without spilling. More points ([x1, y1, x2, y2]) join areas"),
  note: z.string().max(240).optional().describe("a few words for the person watching, e.g. 'outlining the roof'"),
  strokes: z.array(strokeSchema).min(1).max(LIMITS.strokesPerCall).describe(`1–${LIMITS.strokesPerCall} strokes, drawn in order. Put this field last.`),
});
export type DrawInput = z.infer<typeof drawSchema>;

export const fillSchema = z.object({
  x: num,
  y: num,
  color: z.string(),
  layer: layerEnum.optional().describe("default paint"),
  opacity: num.min(0.05).max(1).optional().describe("fill opacity 0.05–1; default 1"),
  gradient: z
    .object({
      to_color: z.string(),
      via: z
        .array(z.string())
        .min(1)
        .max(4)
        .optional()
        .describe('colors to pass through on the way, evenly spaced, or placed like "#f6c9a0 70%"'),
      style: z.enum(["linear", "radial"]).optional().describe("linear (default) or radial"),
      from: z.array(num).length(2).optional().describe("start [x, y] in canvas px"),
      to: z.array(num).length(2).optional().describe("end [x, y] in canvas px (or outer edge for radial)"),
    })
    .optional()
    .describe("optional gradient fill from color to to_color"),
  tolerance: num.min(0).max(128).optional().describe("how different a color can be and still count as the same area, 0–128; default 32. 128 = any color: only ink stops the fill, so use it for a shape drawn over paint"),
  gap_close: num.min(0).max(8).optional().describe("ignore gaps in ink outlines up to about twice this many px wide; default 2"),
  note: z.string().max(240).optional(),
});

const region = z.object({ x: num, y: num, width: num.positive(), height: num.positive() });
const grid = z.boolean().optional().describe("overlay faint guide lines at the numbered ruler marks");
const way = z.enum(WAYS).optional();
const through = way.describe("another way of looking, as in look");
const throughInFull = way.describe(
  'another way of looking: "mirror" flips it left-right, which shows up lopsided shapes and leaning verticals; "squint" blurs it so only the big shapes read; "values" turns it to six grays and tells you how the tones are spread',
);
const fit = z.enum(FITS).optional().describe('how the reference lies on your sheet: "whole" (default) shows all of it, centered; "fill" enlarges it to cover the sheet and crops the overhang. Remembered until you change it');

export const lookSchema = z.object({
  grid,
  through: throughInFull,
  layers: z.array(layerEnum).min(1).optional().describe("show only these layers (on the paper)"),
});

export const lookReferenceSchema = z.object({
  region: region.optional().describe("lean in on this part, in canvas px; default the whole sheet"),
  grid,
  through,
  fit,
  plain: z.boolean().optional().describe("just the picture as it was given to you, at its own size and without rulers"),
});

export const lookCloserSchema = z.object({
  x: num,
  y: num,
  width: num.positive(),
  height: num.positive(),
  grid,
  through,
});

export const compareSchema = z.object({
  region: region.optional().describe("compare only this part, in canvas px; default the whole sheet"),
  overlay: z.boolean().optional().describe("instead of side by side, show your canvas with the reference's main contours over it as magenta lines"),
  grid,
  through,
  fit,
});

export const measureSchema = z.object({
  region: region.optional().describe("the area to measure, in canvas px; default the whole canvas"),
  layer: targetEnum.optional().describe("whose marks to measure; default all layers"),
  row: num.optional().describe("also list where the horizontal line at this y crosses marks"),
  column: num.optional().describe("also list where the vertical line at this x crosses marks"),
});
export type MeasureInput = z.infer<typeof measureSchema>;

export const sampleColorSchema = z.object({
  x: num,
  y: num,
  from: z.enum(["canvas", "reference"]).optional().describe("whose color to read; default your canvas"),
});
export const undoSchema = z.object({ count: z.number().int().min(1).max(10).optional() });
export const clearLayerSchema = z.object({ layer: layerEnum });
export const setPaperSchema = z.object({ color: z.string() });
export const finishSchema = z.object({
  title: z.string().min(1).max(120),
  statement: z.string().max(800).optional().describe("a sentence or two about the piece"),
});

/** Turn zod issues into one readable line per problem. */
export function describeIssues(err: z.ZodError): string {
  return err.issues
    .map((i) => {
      const parts: string[] = [];
      for (let k = 0; k < i.path.length; k++) {
        const p = i.path[k];
        const next = i.path[k + 1];
        if (p === "strokes" && typeof next === "number") {
          parts.push(`stroke #${next + 1}`);
          k++;
        } else if (p === "points" && typeof next === "number") {
          parts.push(`point ${next + 1}`);
          k++;
        } else {
          parts.push(typeof p === "number" ? `[${p}]` : String(p));
        }
      }
      return `${parts.join(" › ") || "input"}: ${i.message}`;
    })
    .join("\n");
}

export interface PlannedStroke {
  waypoints: Waypoint[];
  pace: Pace;
  taper: TaperMode;
}

/** A draw call's brush settings with the tool's defaults applied: a StrokeStyle without its seed. */
export interface DrawStyle {
  brush: BrushName;
  color: string;
  size: number;
  opacity: number;
  layer: StrokeTarget;
  blend?: BlendMode;
}

export const badColor = (label: string, value: string) => `${label} "${value}" is not #rrggbb, #rgb or a palette name`;

/** Resolve brush settings, applying the tool's defaults. */
export function resolveStyle(input: Pick<DrawInput, "tool" | "color" | "size" | "opacity" | "layer" | "blend">): { ok: true; style: DrawStyle } | { ok: false; error: string } {
  const preset = BRUSH_PRESETS[input.tool];
  let color = "#1b1b1f";
  if (input.color !== undefined) {
    const c = parseColor(input.color);
    if (!c) return { ok: false, error: badColor("color", input.color) };
    color = c;
  }
  const layer = input.layer ?? preset.defaultLayer;
  if (layer === "all" && input.tool !== "eraser") return { ok: false, error: `layer "all" is only for the eraser` };
  const blend = input.blend && input.tool !== "eraser" ? BLEND_OPTIONS[input.blend] : null; // an eraser only takes away
  return {
    ok: true,
    style: {
      brush: input.tool,
      color,
      size: input.size ?? preset.defaultSize,
      opacity: input.opacity ?? preset.defaultOpacity,
      layer,
      ...(blend ? { blend } : {}),
    },
  };
}

/** Check one stroke against the canvas and turn it into waypoints. `seed` shapes ellipse/arc imperfection. */
export function planStroke(
  s: DrawInput["strokes"][number],
  index: number,
  width: number,
  height: number,
  seed: number,
): { ok: true; stroke: PlannedStroke } | { ok: false; error: string } {
  const label = `stroke #${index + 1}`;
  const given = [s.points, s.ellipse, s.arc, s.path].filter((v) => v !== undefined).length;
  if (given !== 1) return { ok: false, error: `${label}: give exactly one of points, ellipse, arc or path` };
  const steady = s.ruler ?? false;
  const m = LIMITS.margin;
  const inBounds = (x: number, y: number) => x >= -m && y >= -m && x <= width + m && y <= height + m;
  let waypoints: Waypoint[];
  if (s.points) {
    waypoints = [];
    for (let i = 0; i < s.points.length; i++) {
      const [x, y, p] = s.points[i];
      if (!inBounds(x, y)) return { ok: false, error: `${label}: point ${i + 1} (${x}, ${y}) is off the canvas (0–${width}, 0–${height})` };
      if (p !== undefined && (p < 0 || p > 1)) return { ok: false, error: `${label}: point ${i + 1} has pressure ${p}; use 0–1` };
      waypoints.push({ x, y, p, corner: steady }); // a ruler draws straight from point to point
    }
  } else if (s.ellipse) {
    const e = s.ellipse;
    if (e.rx > LIMITS.maxShapeRadius || e.ry > LIMITS.maxShapeRadius) return { ok: false, error: `${label}: ellipse is too large` };
    if (!inBounds(e.cx, e.cy)) return { ok: false, error: `${label}: ellipse center is off the canvas` };
    waypoints = ellipseWaypoints(e, seed, steady);
  } else if (s.path !== undefined) {
    const parsed = flattenPath(s.path, LIMITS.pointsPerStroke);
    if (!parsed.ok) return { ok: false, error: `${label}: ${parsed.error}` };
    const off = parsed.points.find((p) => !inBounds(p.x, p.y));
    if (off) return { ok: false, error: `${label}: the path goes off the canvas near (${Math.round(off.x)}, ${Math.round(off.y)}); the canvas is 0–${width} by 0–${height}` };
    waypoints = parsed.points.map((p) => ({ x: p.x, y: p.y, corner: p.corner }));
  } else {
    const a = s.arc!;
    if (a.r > LIMITS.maxShapeRadius || (a.ry ?? 0) > LIMITS.maxShapeRadius) return { ok: false, error: `${label}: arc is too large` };
    if (!inBounds(a.cx, a.cy)) return { ok: false, error: `${label}: arc center is off the canvas` };
    if (Math.abs(a.to - a.from) > 720) return { ok: false, error: `${label}: an arc can sweep at most 720 degrees` };
    waypoints = arcWaypoints(a, seed, steady);
  }
  return { ok: true, stroke: { waypoints, pace: (s.pace ?? "normal") as Pace, taper: s.taper ?? (steady ? "none" : taperOnSheet(waypoints, width, height)) } };
}

/** A stroke that comes in over the edge of the sheet is in full swing by then, and one that leaves over it doesn't let up first. */
function taperOnSheet(path: readonly Waypoint[], width: number, height: number): TaperMode {
  const [start, end] = [path[0], path[path.length - 1]].map((p) => p.x > 0 && p.y > 0 && p.x < width && p.y < height);
  return start ? (end ? "both" : "start") : end ? "end" : "none";
}

/** The seed for the hand's wobble in a drawn stroke. Live ink and the draw tool must agree on it. */
export const strokeSeed = (markId: number) => hash3(markId, 0x5eed);
/** The seed for the nth stroke of a preview. */
export const previewSeed = (index: number) => hash3(index + 1, 0x9e77);

/** Check one stroke and simulate the hand moving through it with this brush. */
export function planGesture(
  s: DrawInput["strokes"][number],
  index: number,
  width: number,
  height: number,
  seed: number,
  brush: { brush: BrushName; size: number },
): { ok: true; samples: Sample[] } | { ok: false; error: string } {
  const p = planStroke(s, index, width, height, seed);
  if (!p.ok) return p;
  const steady = s.ruler || BRUSH_PRESETS[brush.brush].steady;
  return { ok: true, samples: strokeSamples(p.stroke.waypoints, p.stroke.pace, seed, p.stroke.taper, steady, brush.size) };
}

/** The line the person watching sees when strokes start, e.g. "roof line  (ink · 4px · 3 strokes)". */
export function drawNote(note: string | undefined, style: DrawStyle, detail: string): string {
  const what = `${style.brush} · ${style.size}px · ${detail}`;
  return note?.trim() ? `${note.trim()}  (${what})` : what;
}

/** JSON Schema for a zod schema, for tool definitions sent to the API. */
export function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const js = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  delete js.$schema;
  return js;
}
