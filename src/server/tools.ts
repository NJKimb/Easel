// The tools, defined once and served to both the built-in Claude runner and MCP clients.

import type { z } from "zod";
import { BRUSH_PRESETS } from "../shared/brushes.js";
import { nearestName, parseColor, PALETTE } from "../shared/color.js";
import type { Mode } from "../shared/protocol.js";
import { BRUSHES, clamp, unionRect, type FillMark, type Rect, type Sample, type StrokeStyle, type StrokeTarget } from "../shared/types.js";
import { measure } from "./measure.js";
import type { PenDriver, QueuedStroke } from "./pen.js";
import { PROBE_REACH, StoppedError, type StrokeEnds, type Studio } from "./studio.js";
import {
  badColor,
  clearLayerSchema,
  describeIssues,
  drawNote,
  drawSchema,
  fillSchema,
  finishSchema,
  LIMITS,
  lookCloserSchema,
  lookReferenceSchema,
  lookSchema,
  measureSchema,
  planGesture,
  previewSeed,
  resolveStyle,
  sampleColorSchema,
  setPaperSchema,
  strokeSeed,
  undoSchema,
  type DrawInput,
  type DrawStyle,
  type MeasureInput,
} from "./validate.js";
import { closer, describeRegion, glimpse, look, preview, type ImageFormat, type RegionView, type VisionImage } from "./vision.js";

export type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mediaType: string; width?: number; height?: number };

export interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
  finished?: { title: string; statement: string | null };
}

/** Strokes that live ink already put on the pen while the model was still writing the call. */
export interface LiveInkClaim {
  style: DrawStyle;
  /** JSON of each stroke input that was queued, in order */
  inputs: string[];
  queued: QueuedStroke[];
}

export interface ToolEnv {
  studio: Studio;
  pen: PenDriver;
  mode: Mode;
  imageFormat: ImageFormat;
  glimpses: boolean;
  claimLiveInk?: (callId: string) => LiveInkClaim | null;
  /** review the drawing once before it is signed */
  critique?: boolean;
  /** a reviewer with fresh eyes; returns its notes, or null if none is available */
  critic?: (req: CritiqueRequest) => Promise<string | null>;
}

export interface CritiqueRequest {
  title: string;
  statement: string | null;
  image: VisionImage;
  reference?: VisionImage;
}

interface ToolDef {
  name: string;
  title: string;
  description: string;
  schema: z.ZodObject;
  /** it changes the paper (in MCP mode, using it after finish starts a fresh sheet) */
  marking?: true;
  /** marks it adds to the canvas count against the budget */
  marks?: (input: any) => number;
  run(input: any, env: ToolEnv, callId?: string): Promise<ToolResult>;
}

const text = (t: string): ToolContent => ({ type: "text", text: t });
const image = (v: VisionImage): ToolContent => ({ type: "image", data: v.data, mediaType: v.mediaType, width: v.width, height: v.height });
const dataUrl = (v: VisionImage) => `data:${v.mediaType};base64,${v.data}`;
const fail = (msg: string): ToolResult => ({ content: [text(msg)], isError: true });

const brushLines = BRUSHES.map((b) => `- ${b}: ${BRUSH_PRESETS[b].blurb} Default size ${BRUSH_PRESETS[b].defaultSize}.`).join("\n");

export const TOOLS: ToolDef[] = [
  {
    name: "draw",
    title: "Draw strokes",
    description: `Pick up one tool and make 1–${LIMITS.strokesPerCall} strokes with it. Each stroke is a single pen-down gesture: "points" (1–${LIMITS.pointsPerStroke} waypoints [x, y] or [x, y, pressure]), an "ellipse" {cx, cy, rx, ry, rotation?}, an "arc" {cx, cy, r, from, to} in degrees (0 = right, 90 = down), or a "path" (SVG path data with one M, for precise curves). Optional "taper" controls end tapering (both, start, end, none). Optional "blend" overrides how strokes combine with the target layer (normal, multiply, screen, lighter, clip). Layers from bottom to top: paint, lines, highlights, sketch. The pen moves in real time while the person watches; this returns when the strokes are done, with where each one started and ended and a glimpse of the area.
Tools:
${brushLines}
Colors: #rrggbb, or one of: ${Object.keys(PALETTE).join(", ")}.
Write "strokes" last.
Example, a roof line, a sun and a hill: {"tool": "ink", "note": "roof, sun and hill", "strokes": [{"points": [[300, 300], [500, 150], [700, 300]]}, {"ellipse": {"cx": 850, "cy": 140, "rx": 60, "ry": 60}}, {"path": "M 40 620 C 200 520, 380 520, 560 620"}]}`,
    schema: drawSchema,
    marking: true,
    marks: (input: DrawInput) => input.strokes?.length ?? 0,
    run: runDraw,
  },
  {
    name: "fill",
    title: "Fill an area",
    description:
      "Tap the bucket at (x, y): floods the connected area of similar color, bounded by the ink on the lines layer, with flat color or an optional two-color gradient (linear or radial). Supports optional opacity (0.05–1). The color tucks under the outlines and small gaps in them are bridged. Paints on the paint layer by default.",
    schema: fillSchema,
    marking: true,
    marks: () => 1,
    run: runFill,
  },
  {
    name: "look",
    title: "Look at the canvas",
    description:
      "Step back and look at the whole sheet. The image is exactly canvas-sized, so its pixel coordinates are canvas coordinates. Rulers on the edges are numbered every 128 px with ticks every 32. Optionally overlay a grid, or view only some layers.",
    schema: lookSchema,
    run: async (input: z.infer<typeof lookSchema>, env) => {
      const st = env.studio;
      st.setStatus({ state: "looking" });
      const img = await look(st, input, env.imageFormat);
      const only = input.layers ? ` Showing only: ${input.layers.join(", ")}.` : "";
      st.addFeed("look", `Stepped back to look at the whole canvas${input.grid ? " (with grid)" : ""}.${only}`, dataUrl(img));
      return {
        content: [
          text(`The whole canvas, ${st.width}×${st.height} px at 1:1: image pixels are canvas pixels.${only} Pen is resting at (${Math.round(st.pen.x)}, ${Math.round(st.pen.y)}).`),
          image(img),
        ],
      };
    },
  },
  {
    name: "look_closer",
    title: "Look closer",
    description:
      "Lean in on a region (x, y, width, height in canvas px). Returns it magnified up to 8x; the rulers stay labelled in canvas coordinates.",
    schema: lookCloserSchema,
    run: async (input: z.infer<typeof lookCloserSchema>, env) => {
      const st = env.studio;
      st.setStatus({ state: "looking" });
      const v = await closer(st, { x: input.x, y: input.y, w: input.width, h: input.height }, env.imageFormat);
      st.addFeed("look", `Leaned in on ${describeRegion(v)}.`, dataUrl(v.image));
      const r = v.region;
      return {
        content: [
          text(
            `Region ${describeRegion(v)}. Canvas x = ${r.x} + image_x / ${round(v.zoom)}, canvas y = ${r.y} + image_y / ${round(v.zoom)}. Ruler numbers are canvas coordinates.`,
          ),
          image(v.image),
        ],
      };
    },
  },
  {
    name: "look_reference",
    title: "Look at reference image",
    description: "View the reference image attached to this drawing, if one was provided.",
    schema: lookReferenceSchema,
    run: async (_input: z.infer<typeof lookReferenceSchema>, env) => {
      const ref = env.studio.reference;
      if (!ref) return { content: [text("No reference image was provided for this drawing.")] };
      return {
        content: [
          text(`Reference image (${ref.width}×${ref.height} px).`),
          image(ref),
        ],
      };
    },
  },
  {
    name: "measure",
    title: "Measure",
    description:
      "Exact numbers instead of estimates. Reports where the marks in a region are (default the whole canvas), the separate shapes they form with each one's bounds, center, size and color, and, if you give a row (y) or column (x), every place that line crosses marks. Use it to check proportions, alignment, symmetry and gaps.",
    schema: measureSchema,
    run: async (input: MeasureInput, env) => {
      const st = env.studio;
      await env.pen.idle();
      const r = input.region;
      const res = measure(st, {
        region: r ? { x: r.x, y: r.y, w: r.width, h: r.height } : undefined,
        layer: input.layer,
        row: input.row,
        column: input.column,
      });
      st.addFeed("look", res.summary);
      return { content: [text(res.text)] };
    },
  },
  {
    name: "preview",
    title: "Preview strokes",
    description:
      "Try strokes without drawing them: takes the same input as draw and shows them as a magenta ghost on a copy of the canvas, numbered where each starts, with where each would start and end. Nothing is drawn and no marks are used. Call draw with the same strokes to make them for real.",
    schema: drawSchema,
    run: runPreview,
  },
  {
    name: "sample_color",
    title: "Eyedropper",
    description: "Read the color of the picture at a point (as you see it, all layers on the paper).",
    schema: sampleColorSchema,
    run: async (input: z.infer<typeof sampleColorSchema>, env) => {
      const st = env.studio;
      const x = clamp(Math.round(input.x), 0, st.width - 1);
      const y = clamp(Math.round(input.y), 0, st.height - 1);
      const hex = st.sampleColor(x, y);
      const name = nearestName(hex);
      return { content: [text(`Color at (${x}, ${y}) is ${hex}${name ? ` (close to ${name})` : ""}.`)] };
    },
  },
  {
    name: "undo",
    title: "Undo",
    description: "Take back your most recent marks (each stroke, fill or clear counts as one). Default 1, at most 10 per call.",
    schema: undoSchema,
    marking: true,
    run: async (input: z.infer<typeof undoSchema>, env) => {
      const st = env.studio;
      await env.pen.idle();
      const removed = st.undo(input.count ?? 1);
      if (!removed.length) return { content: [text("There is nothing to undo.")] };
      const area = st.markBounds(removed);
      st.addFeed("system", `Undid ${removed.length} mark${removed.length > 1 ? "s" : ""}.`);
      const out: ToolContent[] = [text(`Undid ${removed.length} mark${removed.length > 1 ? "s" : ""}. ${st.marks.length} marks remain.`)];
      if (area) await addGlimpse(out, env, area);
      return { content: out };
    },
  },
  {
    name: "clear_layer",
    title: "Clear a layer",
    description: 'Wipe one layer clean, e.g. clear "sketch" to remove construction lines after inking. Can be undone.',
    schema: clearLayerSchema,
    marking: true,
    marks: () => 1,
    run: async (input: z.infer<typeof clearLayerSchema>, env) => {
      await env.pen.idle();
      env.studio.clearLayer(input.layer);
      env.studio.addFeed("system", `Cleared the ${input.layer} layer.`);
      return { content: [text(`The ${input.layer} layer is now empty.`)] };
    },
  },
  {
    name: "set_paper",
    title: "Choose paper",
    description: "Set the paper color under all layers (default warm white).",
    schema: setPaperSchema,
    marking: true,
    run: async (input: z.infer<typeof setPaperSchema>, env) => {
      const c = parseColor(input.color);
      if (!c) return fail(badColor("color", input.color));
      env.studio.setPaper(c);
      env.studio.addFeed("system", `Switched to ${c} paper.`);
      return { content: [text(`The paper is now ${c}.`)] };
    },
  },
  {
    name: "finish",
    title: "Finish",
    description:
      "Sign the piece when the drawing is complete. The first time, you may get review notes back instead: fix what is worth fixing, then call finish again.",
    schema: finishSchema,
    run: async (input: z.infer<typeof finishSchema>, env) => {
      await env.pen.idle();
      const st = env.studio;
      const statement = input.statement?.trim() || null;
      const review = await reviewBeforeSigning(input.title, statement, env);
      if (review) return review;
      st.addFeed("finish", statement ? `${input.title}\n${statement}` : input.title);
      st.setStatus({ state: "done", title: input.title });
      st.emit({ type: "finished", title: input.title, statement });
      return { content: [text(`Signed "${input.title}". The drawing is saved.`)], finished: { title: input.title, statement } };
    },
  },
];

export const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/** Validate and run one tool call, serialized with every other call, and add the footer. */
export async function runTool(name: string, rawInput: unknown, env: ToolEnv, callId?: string): Promise<ToolResult> {
  const def = TOOL_BY_NAME.get(name);
  if (!def) return fail(`There is no tool called "${name}".`);
  const parsed = def.schema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    const why = describeIssues(parsed.error);
    reportRejected(env, name, why, rawInput);
    return withFooter(fail(`Invalid input for ${name}:\n${why}`), env);
  }

  const st = env.studio;
  const { epoch } = st;
  const run = st.exclusive(async () => {
    try {
      const ok = await st.waitWhilePaused(env.mode === "mcp" ? 60_000 : Infinity);
      if (!ok) {
        return withFooter({ content: [text("The person watching has paused you. Wait a little, then call look to continue.")] }, env);
      }
      const want = def.marks?.(parsed.data) ?? 0;
      if (want && st.marks.length + want > st.limits.maxMarks) {
        return withFooter(fail(`That would pass the limit of ${st.limits.maxMarks} marks for this session. Wrap up and call finish.`), env);
      }
      const result = await def.run(parsed.data, env, callId);
      if (result.isError) {
        const first = result.content.find((c) => c.type === "text");
        reportRejected(env, name, first?.type === "text" ? first.text : "rejected", rawInput);
      }
      if (st.status.state === "drawing" || st.status.state === "looking") {
        st.setStatus({ state: env.mode === "runner" ? "thinking" : "waiting" });
      }
      return withFooter(result, env);
    } catch (err) {
      if (st.epoch !== epoch) throw new StoppedError();
      if (err instanceof StoppedError) return fail(err.message + " Stop drawing now.");
      console.error(`[easel] tool ${name} failed:`, err);
      return withFooter(fail(`The ${name} tool failed: ${(err as Error).message}`), env);
    }
  });
  return run.catch((err: unknown) => {
    if (err instanceof StoppedError && st.epoch !== epoch) return fail("This drawing is over: the person watching has started another one. Stop drawing now.");
    throw err;
  });
}

/** Tell the person watching (and the server log) that a tool call was turned down, and why. */
function reportRejected(env: ToolEnv, name: string, why: string, input: unknown): void {
  const short = why.length > 240 ? `${why.slice(0, 237)}…` : why;
  env.studio.addFeed("error", `${name} was turned down: ${short}`);
  let raw = "";
  try {
    raw = JSON.stringify(input) ?? "";
  } catch {}
  console.error(`[easel] ${name} rejected: ${why.replace(/\n/g, " | ")} | input: ${raw.length > 600 ? raw.slice(0, 600) + "…" : raw}`);
}

function withFooter(result: ToolResult, env: ToolEnv): ToolResult {
  const st = env.studio;
  const lines: string[] = [];
  const turns = env.mode === "runner" ? `, turn ${st.status.turn} of ${st.limits.maxTurns}` : "";
  lines.push(`[budget: ${st.marks.length} of ${st.limits.maxMarks} marks used${turns}]`);
  const nudges = st.takeNudges();
  for (const n of nudges) lines.push(`Message from the person watching: ${n}`);
  return { ...result, content: [...result.content, text(lines.join("\n"))] };
}

// ------------------------------------------------------------------- draw

async function runDraw(input: DrawInput, env: ToolEnv, callId?: string): Promise<ToolResult> {
  const st = env.studio;
  const resolved = resolveStyle(input);
  if (!resolved.ok) return fail(resolved.error);
  const style = resolved.style;

  // strokes live ink already put on the pen
  let reused: QueuedStroke[] = [];
  const claim = callId ? env.claimLiveInk?.(callId) : null;
  if (claim) {
    const sameStyle = JSON.stringify(claim.style) === JSON.stringify(style);
    const sameStrokes = claim.inputs.length <= input.strokes.length && claim.inputs.every((s, i) => s === JSON.stringify(input.strokes[i]));
    if (sameStyle && sameStrokes) {
      reused = claim.queued;
    } else {
      // the call ended up different from what streamed in: take those strokes back
      await Promise.allSettled(claim.queued.map((q) => q.done));
      st.removeMarks(new Set(claim.queued.map((q) => q.id)));
    }
  }

  // check every remaining stroke before drawing any of them
  const planned: { id: number; seed: number; samples: Sample[] }[] = [];
  for (let i = reused.length; i < input.strokes.length; i++) {
    const id = st.allocId();
    const seed = strokeSeed(id);
    const p = planGesture(input.strokes[i], i, st.width, st.height, seed, style.brush);
    if (!p.ok) {
      if (!reused.length) return fail(p.error);
      await Promise.allSettled(reused.map((q) => q.done));
      return fail(`Strokes 1–${reused.length} were drawn as you wrote them, but the rest were not: ${p.error}`);
    }
    planned.push({ id, seed, samples: p.samples });
  }

  st.setStatus({ state: "drawing" });
  if (!reused.length) {
    const n = input.strokes.length;
    st.addFeed("note", drawNote(input.note, style, `${n} stroke${n > 1 ? "s" : ""}`));
  }
  const queued = [...reused];
  for (const p of planned) queued.push(env.pen.stroke({ ...style, seed: p.seed }, p.samples, p.id));
  const results = await Promise.all(queued.map((q) => q.done));

  let area: Rect | null = null;
  for (const r of results) area = unionRect(area, r.rect);
  const where = area
    ? ` They span x ${Math.round(area.x)}–${Math.round(area.x + area.w)}, y ${Math.round(area.y)}–${Math.round(area.y + area.h)}.`
    : " Nothing landed on the paper.";
  const layerText = style.layer === "all" ? "all layers" : `the ${style.layer} layer`;
  const out: ToolContent[] = [
    text(
      `Drew ${results.length} stroke${results.length > 1 ? "s" : ""} with the ${style.brush} (${style.size}px, ${style.color}, opacity ${style.opacity}) on ${layerText}.${where} The pen is resting at (${Math.round(st.pen.x)}, ${Math.round(st.pen.y)}).`,
    ),
  ];
  out.push(...describeEnds(results.map((r) => r.ends), style.size, style.layer, false));
  if (input.strokes.every((s) => s.points?.length === 1)) {
    out.push(
      text(
        `${results.length > 1 ? "Each stroke was" : "That stroke was"} a single point, so it made a dot. To draw a line, give a stroke two or more points, e.g. "points": [[100, 200], [300, 200]].`,
      ),
    );
  }
  if (area) await addGlimpse(out, env, area);
  return { content: out };
}

/** Where strokes start and end, and which ends stopped just short of other ink. */
function describeEnds(ends: (StrokeEnds | null)[], size: number, layer: StrokeTarget, planned: boolean): ToolContent[] {
  const list: string[] = [];
  const misses: string[] = [];
  const touching = size / 2 + 1.5;
  ends.forEach((e, i) => {
    if (!e) return;
    const n = `#${i + 1}`;
    const { start: a, end: b } = e;
    if (e.closed) list.push(`${n} a closed loop from (${a.x}, ${a.y})`);
    else if (a.x === b.x && a.y === b.y) list.push(`${n} a dot at (${a.x}, ${a.y})`);
    else list.push(`${n} (${a.x}, ${a.y})→(${b.x}, ${b.y})`);
    if (e.closed) return;
    for (const [which, p] of [
      ["start", a],
      ["end", b],
    ] as const) {
      if (p.ink && p.ink.d > touching && p.ink.d <= PROBE_REACH) {
        misses.push(`${n}'s ${which} ${planned ? "would stop" : "stopped"} ${Math.round(p.ink.d)} px from ink at (${p.ink.x}, ${p.ink.y})`);
      }
      if (a.x === b.x && a.y === b.y) break;
    }
  });
  const out: ToolContent[] = [];
  if (list.length) out.push(text(`Stroke ends: ${list.join("; ")}.`));
  if (misses.length) {
    const why = layer === "lines" ? " If an outline should be closed (for a fill), close the gap." : "";
    out.push(text(`Near misses, not touching: ${misses.join("; ")}.${why}`));
  }
  return out;
}

// ------------------------------------------------------------------- preview

async function runPreview(input: DrawInput, env: ToolEnv): Promise<ToolResult> {
  const st = env.studio;
  const resolved = resolveStyle(input);
  if (!resolved.ok) return fail(resolved.error);
  const style = resolved.style;
  await env.pen.idle();
  const strokes: { style: StrokeStyle; samples: Sample[] }[] = [];
  for (let i = 0; i < input.strokes.length; i++) {
    const seed = previewSeed(i);
    const p = planGesture(input.strokes[i], i, st.width, st.height, seed, style.brush);
    if (!p.ok) return fail(p.error);
    strokes.push({ style: { ...style, seed }, samples: p.samples });
  }
  st.setStatus({ state: "looking" });
  const v = await preview(st, strokes, env.imageFormat);
  const n = strokes.length;
  const what = `${n} stroke${n > 1 ? "s" : ""}`;
  if (!v) return { content: [text(`Preview: none of those ${what} would land on the paper.`)] };
  const note = input.note?.trim() ? `: ${input.note.trim()}` : "";
  st.addFeed("look", `Previewed ${what} without drawing${note}.`, dataUrl(v.image));
  const t = v.touched;
  return {
    content: [
      text(
        `Preview only, nothing was drawn. In magenta: ${what} as the ${style.brush} (${style.size}px) would make them, each numbered where it starts. They would span x ${Math.round(t.x)}–${Math.round(t.x + t.w)}, y ${Math.round(t.y)}–${Math.round(t.y + t.h)}. The image shows ${describeRegion(v)}.`,
      ),
      ...describeEnds(
        strokes.map((s) => st.probeEnds(s.style, s.samples)),
        style.size,
        style.layer,
        true,
      ),
      image(v.image),
      text("To make them, call draw with the same strokes (adjusted if needed). The hand varies a little each time."),
    ],
  };
}

// ------------------------------------------------------------------- review

/** Once per drawing, before it is signed: notes from a reviewer, or a careful look of its own. */
async function reviewBeforeSigning(title: string, statement: string | null, env: ToolEnv): Promise<ToolResult | null> {
  const st = env.studio;
  if (!env.critique || st.reviewed) return null;
  if (env.mode === "runner" && st.status.turn >= st.limits.maxTurns - 1) return null; // no turns left to act on it
  const { epoch } = st;
  st.reviewed = true;
  st.setStatus({ state: "looking" });
  const img = await look(st, {}, env.imageFormat);
  let notes: string | null = null;
  if (env.critic) {
    st.addFeed("system", "Asking a reviewer to look before the piece is signed…");
    notes = await env.critic({ title, statement, image: img, reference: st.reference ?? undefined }).catch((err: unknown) => {
      if (err instanceof StoppedError) throw err;
      st.checkCurrent(epoch);
      console.error("[easel] review failed:", err);
      return null;
    });
    st.checkCurrent(epoch);
    notes = notes?.trim() || null;
  }
  if (notes) {
    st.addFeed("review", notes);
    return {
      content: [
        text(
          `Before you sign "${title}", a reviewer looked at the drawing with fresh eyes:\n\n${notes}\n\nFix what you agree with (look_closer and measure help), then call finish again. If you are satisfied as it is, call finish again now.`,
        ),
        image(img),
      ],
    };
  }
  st.addFeed("system", "Taking one more careful look before signing.");
  return {
    content: [
      text(
        `Before you sign "${title}", review it once with fresh eyes. Here is the whole canvas. Compare it with what you set out to draw and name the most important problems to yourself: proportions, placement, missing parts, outlines left open, color that leaked or missed. Fix what is worth fixing (look_closer and measure help), then call finish again. If nothing needs fixing, call finish again now.`,
      ),
      image(img),
    ],
  };
}

// ------------------------------------------------------------------- fill

async function runFill(input: z.infer<typeof fillSchema>, env: ToolEnv): Promise<ToolResult> {
  const st = env.studio;
  const color = parseColor(input.color);
  if (!color) return fail(badColor("color", input.color));
  let gradient: FillMark["gradient"];
  if (input.gradient) {
    const toColor = parseColor(input.gradient.to_color);
    if (!toColor) return fail(badColor("gradient to_color", input.gradient.to_color));
    gradient = {
      color: toColor,
      style: input.gradient.style ?? "linear",
      ...(input.gradient.from ? { from: input.gradient.from as [number, number] } : {}),
      ...(input.gradient.to ? { to: input.gradient.to as [number, number] } : {}),
    };
  }
  const x = Math.round(input.x);
  const y = Math.round(input.y);
  if (x < 0 || y < 0 || x >= st.width || y >= st.height) return fail(`(${x}, ${y}) is off the canvas (0–${st.width - 1}, 0–${st.height - 1})`);
  st.setStatus({ state: "drawing" });
  st.addFeed("note", `${input.note?.trim() ? input.note.trim() + "  " : ""}(fill ${color}${gradient ? ` → ${gradient.color}` : ""} at ${x}, ${y})`);
  await env.pen.tap(x, y, color);
  const res = st.fill({
    x,
    y,
    color,
    layer: input.layer ?? "paint",
    tolerance: input.tolerance ?? 32,
    gapClose: input.gap_close ?? 2,
    ...(input.opacity !== undefined ? { opacity: input.opacity } : {}),
    ...(gradient ? { gradient } : {}),
  });
  if (!res.mark) return { content: [text(`Nothing was filled: ${res.reason}.`)] };
  const pct = (res.area / (st.width * st.height)) * 100;
  const warn = pct > 40 ? ` That is ${pct.toFixed(0)}% of the canvas: if you meant a smaller area, the color probably leaked through a gap; undo and close it, or raise gap_close.` : "";
  const out: ToolContent[] = [text(`Filled ${res.area} px (${pct.toFixed(1)}% of the canvas) with ${color}${gradient ? ` → ${gradient.color} (${gradient.style} gradient)` : ""} on the ${res.mark.layer} layer.${warn}`)];
  if (res.rect) await addGlimpse(out, env, res.rect);
  return { content: out };
}

// ------------------------------------------------------------------- helpers

async function addGlimpse(out: ToolContent[], env: ToolEnv, area: Rect): Promise<void> {
  if (!env.glimpses) return;
  const v: RegionView = await glimpse(env.studio, area, env.imageFormat);
  out.push(text(`Glimpse of ${describeRegion(v)}:`));
  out.push(image(v.image));
}

function round(n: number): string {
  return n.toFixed(2).replace(/\.?0+$/, "");
}
