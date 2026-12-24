// The tools, defined once and served to both the runner and MCP clients.

import type { z } from "zod";
import { BRUSH_PRESETS, inkColor } from "../shared/brushes.js";
import { nearestName, parseColor, PALETTE } from "../shared/color.js";
import type { Mode } from "../shared/protocol.js";
import type { CutProblem } from "../shared/stencil.js";
import { BRUSHES, clamp, intersectRect, unionRect, type FillMark, type Rect, type Sample, type StrokeStyle, type StrokeTarget } from "../shared/types.js";
import { bothTones, describeDifferences, overlayContours, sideBySide, viewReference } from "./compare.js";
import { measure } from "./measure.js";
import type { PenDriver, QueuedStroke } from "./pen.js";
import { describeFit, referenceColor, referenceSheet } from "./reference-sheet.js";
import type { Way } from "./seeing.js";
import { PROBE_REACH, StoppedError, type StencilCut, type StrokeEnds, type Studio } from "./studio.js";
import {
  badColor,
  clearLayerSchema,
  compareSchema,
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
  pairs,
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
import { canvasTones, closer, describeFrame, describeRegion, glimpse, look, preview, type ImageFormat, type LookOptions, type RegionView, type VisionImage } from "./vision.js";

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
  /** JSON of the points the strokes stay inside of, and the mask cut for them */
  inside?: string;
  mask?: Promise<StencilCut>;
}

export interface ToolEnv {
  studio: Studio;
  pen: PenDriver;
  mode: Mode;
  imageFormat: ImageFormat;
  glimpses: boolean;
  /** how long a call of an MCP client waits while the person has paused the drawing (default a minute) */
  pauseLimitMs?: number;
  claimLiveInk?: (callId: string) => LiveInkClaim | null;
  /** how many of a draw call's strokes live ink has already put among the marks */
  liveMarks?: (callId: string) => number;
  /** review the drawing once before it is signed */
  critique?: boolean;
  /** why a call may not go ahead, asked when its turn has come: calls that came in together wait for each other */
  refuse?: (tool: string) => string | null;
  /** a reviewer with fresh eyes; returns its notes, or null if none is available */
  critic?: (req: CritiqueRequest) => Promise<string | null>;
}

export interface CritiqueRequest {
  title: string;
  statement: string | null;
  image: VisionImage;
  /** the reference as it lies on the sheet, with the same rulers as `image` */
  reference?: VisionImage;
  /** what can be measured rather than judged by eye: the spread of tones, and the biggest differences from the reference */
  measured: string;
}

interface ToolDef {
  name: string;
  title: string;
  description: string;
  schema: z.ZodObject;
  /** it changes the paper */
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
    description: `Pick up one tool and make 1–${LIMITS.strokesPerCall} strokes with it. Each stroke is a single pen-down gesture: "points" (1–${LIMITS.pointsPerStroke} waypoints [x, y] or [x, y, pressure]), an "ellipse" {cx, cy, rx, ry, rotation?}, an "arc" {cx, cy, r, from, to} in degrees (0 = right, 90 = down), or a "path" (SVG path data with one M, for precise curves). Optional "taper" controls end tapering (both, start, end, none); "ruler": true makes a stroke perfectly straight or round. Optional "inside" [x, y] masks everything outside the inked area around that point. Optional "blend" overrides how strokes combine with the target layer (normal, multiply, screen, lighter, clip). Layers from bottom to top: paint, lines, highlights, sketch. The pen moves in real time while the person watches; this returns when the strokes are done, with where each one started and ended and a glimpse of the area.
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
      "Tap the bucket at (x, y): floods the connected area of similar color, bounded by the ink on the lines layer, with flat color or an optional gradient (linear or radial, through up to six colors). Supports optional opacity (0.05–1). The color tucks under the outlines and small gaps in them are bridged. Paints on the paint layer by default.",
    schema: fillSchema,
    marking: true,
    marks: () => 1,
    run: runFill,
  },
  {
    name: "look",
    title: "Look at the canvas",
    description:
      "Step back and look at the whole sheet. The image is exactly canvas-sized, so its pixel coordinates are canvas coordinates. Rulers on the edges are numbered every 128 px with ticks every 32. Optionally overlay a grid, view only some layers, or look another way: in the mirror, squinting, or at the values only.",
    schema: lookSchema,
    run: async (input: z.infer<typeof lookSchema>, env) => {
      const st = env.studio;
      st.setStatus({ state: "looking" });
      const v = await onThisSheet(st, look(st, input, env.imageFormat));
      const only = input.layers ? ` Showing only: ${input.layers.join(", ")}.` : "";
      st.addFeed("look", `Stepped back to look at the whole canvas${lookedHow(input)}.${only}`, dataUrl(v.image));
      const where = v.mirrored ? `at 1:1. ${describeFrame(v)}` : "at 1:1: image pixels are canvas pixels.";
      return {
        content: [
          text(
            `The whole canvas${lookedHow(input)}, ${st.width}×${st.height} px ${where}${only}${v.tones ? `\nTones: ${v.tones}\n` : " "}Pen is resting at (${Math.round(st.pen.x)}, ${Math.round(st.pen.y)}).`,
          ),
          image(v.image),
        ],
      };
    },
  },
  {
    name: "look_closer",
    title: "Look closer",
    description:
      "Lean in on a region (x, y, width, height in canvas px). Returns it magnified up to 8x; the rulers stay labelled in canvas coordinates. Takes the same grid and ways of looking as look.",
    schema: lookCloserSchema,
    run: async (input: z.infer<typeof lookCloserSchema>, env) => {
      const st = env.studio;
      st.setStatus({ state: "looking" });
      const v = await onThisSheet(st, closer(st, { x: input.x, y: input.y, w: input.width, h: input.height }, env.imageFormat, input));
      st.addFeed("look", `Leaned in on ${describeRegion(v)}${lookedHow(input)}.`, dataUrl(v.image));
      return {
        content: [text(`Region ${describeRegion(v)}${lookedHow(input)}. ${describeFrame(v)}${v.tones ? `\nTones: ${v.tones}` : ""}`), image(v.image)],
      };
    },
  },
  {
    name: "look_reference",
    title: "Look at reference image",
    description:
      "Look at the reference image attached to this drawing, if there is one, fitted onto your sheet: the rulers are canvas coordinates, so where you see something is where it belongs on the canvas. Lean in on a region, overlay a grid, or look in the mirror, squinting, or at the values only. plain: true shows it as it was given to you.",
    schema: lookReferenceSchema,
    run: async (input: z.infer<typeof lookReferenceSchema>, env) => {
      const st = env.studio;
      if (!st.reference) return { content: [text(`${NO_REFERENCE} Work from the request and what you know.`)] };
      st.setStatus({ state: "looking" });
      if (input.plain) {
        st.addFeed("look", "Looked at the reference.", dataUrl(st.reference));
        return { content: [text(`Reference image (${st.reference.width}×${st.reference.height} px), as it was given to you. Its pixels are not canvas coordinates.`), image(st.reference)] };
      }
      const ref = (await onThisSheet(st, referenceSheet(st, input.fit)))!;
      const v = await onThisSheet(st, viewReference(ref, rectOf(input.region), env.imageFormat, input));
      st.addFeed("look", `Studied the reference${input.region ? `, ${describeRegion(v)}` : ""}${lookedHow(input)}.`, dataUrl(v.image));
      return {
        content: [
          text(`The reference as it lies on your sheet, ${describeRegion(v)}${lookedHow(input)}. ${describeFit(ref)} ${describeFrame(v)} Where you see something here is where it belongs on your canvas.${v.tones ? `\nTones: ${v.tones}` : ""}`),
          image(v.image),
        ],
      };
    },
  },
  {
    name: "compare",
    title: "Compare with the reference",
    description:
      "Hold your canvas up against the reference: both side by side at the same scale with the same rulers, or with overlay: true the reference's main contours in magenta over your canvas. Comes with a list of the biggest differences: where you are too light, too dark or off in color (with the reference's color there), which shapes sit in the wrong place, and what isn't painted yet. Nothing is drawn. Takes a region, a grid and the same ways of looking as look.",
    schema: compareSchema,
    run: runCompare,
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
      const res = measure(st, {
        region: rectOf(input.region),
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
    description: 'Read the color of the picture at a point (as you see it, all layers on the paper). from: "reference" reads the reference image instead, at the place that lies there on your sheet.',
    schema: sampleColorSchema,
    run: async (input: z.infer<typeof sampleColorSchema>, env) => {
      const st = env.studio;
      const x = clamp(Math.round(input.x), 0, st.width - 1);
      const y = clamp(Math.round(input.y), 0, st.height - 1);
      const own = named(st.sampleColor(x, y));
      if (input.from !== "reference") return { content: [text(`Color at (${x}, ${y}) is ${own}.`)] };
      const ref = await onThisSheet(st, referenceSheet(st));
      if (!ref) return { content: [text(`${NO_REFERENCE} Your canvas at (${x}, ${y}) is ${own}.`)] };
      const hex = referenceColor(ref, x, y);
      if (!hex) return { content: [text(`(${x}, ${y}) is outside the reference picture. ${describeFit(ref)}`)] };
      return { content: [text(`The reference at (${x}, ${y}) is ${named(hex)}; your canvas there is ${own}.`)] };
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

/** Wait for something about the sheet that is up now. Throws if there is another one by then: it is no news to that. */
async function onThisSheet<T>(st: Studio, job: Promise<T>): Promise<T> {
  const { epoch } = st;
  const result = await job;
  if (st.epoch !== epoch) throw new StoppedError();
  return result;
}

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
      const ok = await st.waitWhilePaused(env.mode === "mcp" ? (env.pauseLimitMs ?? 60_000) : Infinity);
      if (!ok) {
        return withFooter({ content: [text("The person watching has paused you. Wait a little, then call look to continue.")] }, env);
      }
      const no = env.refuse?.(name);
      if (no) return withFooter(fail(no), env);
      const want = (def.marks?.(parsed.data) ?? 0) - ((callId && env.liveMarks?.(callId)) || 0);
      if (want > 0 && st.marks.length + want > st.limits.maxMarks) {
        return withFooter(fail(`That would pass the limit of ${st.limits.maxMarks} marks for this session. Wrap up and call finish.`), env);
      }
      const result = await onThisSheet(st, def.run(parsed.data, env, callId));
      if (result.isError) {
        const first = result.content.find((c) => c.type === "text");
        reportRejected(env, name, first?.type === "text" ? first.text : "rejected", rawInput);
      }
      if (st.activity === "drawing" || st.activity === "looking") {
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
  // the runner answers what is said while the piece is being signed itself, as nobody reads this result any more
  const nudges = result.finished && env.mode === "runner" ? [] : st.takeNudges();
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
  let mask: Promise<StencilCut> | undefined;
  const claim = callId ? env.claimLiveInk?.(callId) : null;
  if (claim) {
    const sameStyle = JSON.stringify(claim.style) === JSON.stringify(style);
    const sameMask = claim.inside === (input.inside && JSON.stringify(input.inside));
    const sameStrokes = claim.inputs.length <= input.strokes.length && claim.inputs.every((s, i) => s === JSON.stringify(input.strokes[i]));
    if (sameStyle && sameMask && sameStrokes) {
      reused = claim.queued;
      mask = claim.mask;
    } else {
      // the call ended up different from what streamed in: take those strokes back
      await onThisSheet(st, Promise.allSettled(claim.queued.map((q) => q.done)));
      st.removeMarks(new Set(claim.queued.map((q) => q.id)));
    }
  }

  // check every remaining stroke before drawing any of them
  const planned: { id: number; seed: number; samples: Sample[] }[] = [];
  for (let i = reused.length; i < input.strokes.length; i++) {
    const id = st.allocId();
    const seed = strokeSeed(id);
    const p = planGesture(input.strokes[i], i, st.width, st.height, seed, style);
    if (!p.ok) {
      if (!reused.length) return fail(p.error);
      await onThisSheet(st, Promise.allSettled(reused.map((q) => q.done)));
      const live = mask && (await onThisSheet(st, mask));
      if (live && !live.ok) return fail(describeProblem(live.problem)); // so those never landed either
      return fail(`Strokes 1–${reused.length} were drawn as you wrote them, but the rest were not: ${p.error}`);
    }
    planned.push({ id, seed, samples: p.samples });
  }

  if (input.inside) mask ??= env.pen.cutMask(pairs(input.inside), style.layer);
  const cut = mask && (await onThisSheet(st, mask));
  if (cut && !cut.ok) return fail(describeProblem(cut.problem));

  st.setStatus({ state: "drawing" });
  if (!reused.length) {
    const n = input.strokes.length;
    st.addFeed("note", drawNote(input.note, style, `${n} stroke${n > 1 ? "s" : ""}`), undefined, inkColor(style));
  }
  const queued = [...reused];
  for (const p of planned) queued.push(env.pen.stroke({ ...style, seed: p.seed }, p.samples, p.id, mask));
  const results = await Promise.all(queued.map((q) => q.done));

  let area: Rect | null = null;
  for (const r of results) area = unionRect(area, r.rect);
  if (area && cut) area = intersectRect(area, cut.bbox);
  const where = area
    ? ` They span x ${Math.round(area.x)}–${Math.round(area.x + area.w)}, y ${Math.round(area.y)}–${Math.round(area.y + area.h)}.`
    : cut
      ? " Nothing landed on the paper: the strokes all ran outside the masked area."
      : " Nothing landed on the paper.";
  const layerText = style.layer === "all" ? "all layers" : `the ${style.layer} layer`;
  const out: ToolContent[] = [
    text(
      `Drew ${results.length} stroke${results.length > 1 ? "s" : ""} with the ${style.brush} (${style.size}px, ${style.color}, opacity ${style.opacity}) on ${layerText}.${where} The pen is resting at (${Math.round(st.pen.x)}, ${Math.round(st.pen.y)}).`,
    ),
  ];
  if (cut) out.push(text(describeMask(cut, input.inside!, st, false)));
  // where droplets fly, or what a mask cuts off, says nothing about gaps in an outline
  const loose = !!cut || style.brush === "spatter";
  out.push(...describeEnds(results.map((r) => r.ends), style.size, style.layer, false, loose));
  if (style.brush === "spatter") {
    const dry = results.flatMap((r, i) => (ranDry(r, style.size, st) ? [`#${i + 1}`] : []));
    if (dry.length) out.push(text(`The brush ran dry before the end of ${dry.join(", ")}: no droplets landed there. Add strokes where they are missing.`));
  }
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

/** Whether a flick of spatter gave out well before its path ended (on the sheet). */
function ranDry({ rect, ends }: { rect: Rect | null; ends: StrokeEnds | null }, size: number, st: Studio): boolean {
  if (!rect || !ends) return false;
  const x = Math.max(0, Math.min(st.width, ends.end.x));
  const y = Math.max(0, Math.min(st.height, ends.end.y));
  return Math.hypot(Math.max(rect.x - x, 0, x - rect.x - rect.w), Math.max(rect.y - y, 0, y - rect.y - rect.h)) > size * 0.75;
}

/** Why there is no area to stay inside of, and what to do about it. */
function describeProblem(p: CutProblem): string {
  const at = `(${Math.round(p.point[0])}, ${Math.round(p.point[1])})`;
  const drawn = "Nothing was drawn.";
  if (p.reason === "off") return `inside ${at} is off the canvas. ${drawn}`;
  if (p.reason === "ink") {
    const near = p.near.map(([x, y]) => `(${x}, ${y})`).join(" on one side or ");
    return `inside ${at} is on an ink line, so it is unclear which side of it you mean. Pick a point in the open area${near ? `, e.g. ${near}` : ""}. ${drawn}`;
  }
  return `inside ${at}: no ink on the lines layer closes off an area around that point, so there is nothing to stay inside of. Outline the shape on lines first (thin ink, in the shape's own color if no outline should show) or close its gaps, or leave out inside. ${drawn}`;
}

/** The area a mask leaves open, and whether it looks like the one that was meant. */
function describeMask(cut: Extract<StencilCut, { ok: true }>, inside: number[], st: Studio, planned: boolean): string {
  const { bbox: b, area, gaps } = cut;
  const pct = (area / (st.width * st.height)) * 100;
  const points = pairs(inside)
    .map(([x, y]) => `(${Math.round(x)}, ${Math.round(y)})`)
    .join(" and ");
  let s = `${planned ? "They would stay" : "Paint stayed"} inside the inked area around ${points}: ${area} px (${pct.toFixed(1)}% of the canvas), x ${b.x}–${b.x + b.w}, y ${b.y}–${b.y + b.h}.`;
  if (gaps.length) s += ` Its outline is open near ${gaps.map((g) => `(${g.x}, ${g.y})`).join(" and ")}; the mask closes that gap (to go beyond it, give a point there too).`;
  if (pct > 40) s += ` That is right for a background; if you meant a smaller shape, the mask leaked through a gap in its outline: ${planned ? "" : "undo, "}close it${planned ? " first" : " and try again"}.`;
  return s;
}

/** Where strokes start and end, and (unless they are `loose`) which ends stopped just short of other ink. */
function describeEnds(ends: (StrokeEnds | null)[], size: number, layer: StrokeTarget, planned: boolean, loose = false): ToolContent[] {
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
    if (e.closed || loose) return;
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
    const p = planGesture(input.strokes[i], i, st.width, st.height, seed, style);
    if (!p.ok) return fail(p.error);
    strokes.push({ style: { ...style, seed }, samples: p.samples });
  }
  const cut = input.inside && st.cutStencil(pairs(input.inside), style.layer);
  if (cut && !cut.ok) return fail(describeProblem(cut.problem));
  if (cut) for (const s of strokes) s.style.stencil = cut.id;
  st.setStatus({ state: "looking" });
  const v = await onThisSheet(st, preview(st, strokes, env.imageFormat));
  const n = strokes.length;
  const what = `${n} stroke${n > 1 ? "s" : ""}`;
  if (!v) return { content: [text(`Preview: none of those ${what} would land on the paper.`)] };
  const note = input.note?.trim() ? `: ${input.note.trim()}` : "";
  st.addFeed("look", `Previewed ${what} without drawing${note}.`, dataUrl(v.image));
  const t = cut ? intersectRect(v.touched, cut.bbox) : v.touched;
  const reach = t
    ? `They would span x ${Math.round(t.x)}–${Math.round(t.x + t.w)}, y ${Math.round(t.y)}–${Math.round(t.y + t.h)}.`
    : "None of it would land on the paper: the strokes all run outside the masked area.";
  return {
    content: [
      text(
        `Preview only, nothing was drawn. In magenta: ${what} as the ${style.brush} (${style.size}px) would make them, each numbered where it starts. ${reach} The image shows ${describeRegion(v)}.`,
      ),
      ...describeEnds(
        strokes.map((s) => st.probeEnds(s.style, s.samples)),
        style.size,
        style.layer,
        true,
        !!cut || style.brush === "spatter",
      ),
      ...(cut ? [text(`${describeMask(cut, input.inside!, st, true)} What the mask covers is grayed out.`)] : []),
      image(v.image),
      text("To make them, call draw with the same strokes (adjusted if needed). The hand varies a little each time."),
    ],
  };
}

// ------------------------------------------------------------------- compare

const NO_REFERENCE = "No reference image was provided for this drawing.";

async function runCompare(input: z.infer<typeof compareSchema>, env: ToolEnv): Promise<ToolResult> {
  const st = env.studio;
  if (!st.reference) return { content: [text(`${NO_REFERENCE} There is nothing to compare with: judge your work with look and measure.`)] };
  await env.pen.idle();
  const ref = (await onThisSheet(st, referenceSheet(st, input.fit)))!;
  st.setStatus({ state: "looking" });
  const want = rectOf(input.region);
  const how = lookedHow(input);
  let v: RegionView;
  let intro: string;
  if (input.overlay) {
    v = await onThisSheet(st, overlayContours(st, ref, want, env.imageFormat, input));
    intro = `Your canvas, ${describeRegion(v)}${how}, with the reference's main contours over it in magenta (only in this image, not on the paper). Where your edge and the magenta line part, that is how far off it is. ${describeFrame(v)}`;
  } else {
    const pair = await onThisSheet(st, sideBySide(st, ref, want, env.imageFormat, input));
    v = pair;
    intro = `${pair.layout === "beside" ? "The reference on the left, your canvas on the right" : "The reference on top, your canvas below it"}, both ${describeRegion(v)}${how}. The rulers on both are the same true canvas coordinates${v.mirrored ? ", with x running from right to left" : ""}.`;
  }
  const area = want ? `, ${describeRegion(v)}` : "";
  st.addFeed("look", `${input.overlay ? "Laid the reference's contours over the canvas" : "Compared the canvas with the reference"}${area}${how}.`, dataUrl(v.image));
  const tones = input.through === "values" ? `\n${bothTones(st, ref, v.region)}` : "";
  return { content: [text(`${intro} ${describeFit(ref)}${tones}\n\n${describeDifferences(st, ref, v.region)}`), image(v.image)] };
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
  const { image: img } = await look(st, {}, env.imageFormat);
  const against = await reviewReference(env);
  const measured = [`Tones: ${canvasTones(st, { x: 0, y: 0, w: st.width, h: st.height })}`, against?.differences].filter(Boolean).join("\n");
  st.checkCurrent(epoch);
  let notes: string | null = null;
  if (env.critic) {
    st.addFeed("system", "Asking a reviewer to look before the piece is signed…");
    notes = await env.critic({ title, statement, image: img, reference: against?.fitted, measured }).catch((err: unknown) => {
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
          `Before you sign "${title}", a reviewer looked at the drawing with fresh eyes:\n\n${notes}\n\nFix what you agree with (${against ? "compare, " : ""}look_closer and measure help), then call finish again. If you are satisfied as it is, call finish again now.`,
        ),
        image(img),
      ],
    };
  }
  st.addFeed("system", "Taking one more careful look before signing.");
  return {
    content: [
      text(
        `Before you sign "${title}", review it once with fresh eyes. Here is the whole canvas. Compare it with what you set out to draw and name the most important problems to yourself: proportions, placement, missing parts, outlines left open, color that leaked or missed. Fix what is worth fixing (${against ? "compare, " : ""}look_closer and measure help), then call finish again. If nothing needs fixing, call finish again now.\n\n${measured}`,
      ),
      image(img),
      ...(against ? [text("The reference as it lies on your sheet, with the same rulers:"), image(against.fitted)] : []),
    ],
  };
}

/** The reference and how the drawing differs from it, for the review. A reference that can't be read is no reason to hold up signing. */
async function reviewReference(env: ToolEnv): Promise<{ fitted: VisionImage; differences: string } | null> {
  const st = env.studio;
  try {
    const ref = await referenceSheet(st);
    if (!ref) return null;
    const v = await viewReference(ref, undefined, env.imageFormat);
    return { fitted: v.image, differences: `${describeFit(ref)}\n${describeDifferences(st, ref, v.region)}` };
  } catch (err) {
    console.error("[easel] could not compare with the reference:", err);
    return null;
  }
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
    const stops = input.gradient.via ?? [];
    const via = stops.flatMap((s, i) => {
      const [, name, at] = /^(.*?)(?:\s+(\d+(?:\.\d+)?)%)?$/.exec(s.trim())!;
      const c = parseColor(name!);
      return c ? [{ color: c, at: at === undefined ? (i + 1) / (stops.length + 1) : Math.min(1, Number(at) / 100) }] : [];
    });
    if (via.length < stops.length) return fail(`gradient via: use colors like "#f6c9a0" or "#f6c9a0 70%"`);
    gradient = {
      color: toColor,
      ...(via.length ? { via } : {}),
      style: input.gradient.style ?? "linear",
      ...(input.gradient.from ? { from: input.gradient.from as [number, number] } : {}),
      ...(input.gradient.to ? { to: input.gradient.to as [number, number] } : {}),
    };
  }
  const x = Math.round(input.x);
  const y = Math.round(input.y);
  if (x < 0 || y < 0 || x >= st.width || y >= st.height) return fail(`(${x}, ${y}) is off the canvas (0–${st.width - 1}, 0–${st.height - 1})`);
  st.setStatus({ state: "drawing" });
  st.addFeed("note", `${input.note?.trim() ? input.note.trim() + "  " : ""}(fill ${color}${gradient ? ` → ${gradient.color}` : ""} at ${x}, ${y})`, undefined, color);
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
  // a shape inked over paint: the colors that were already there cut the fill short
  const part = res.area / (res.shape || res.area);
  const short = !warn && part < 0.9 && res.shape! < st.width * st.height * 0.4 ? ` That is ${(part * 100).toFixed(0)}% of the inked shape around it: other colors in there stopped the fill. To cover the whole shape, fill with tolerance 128.` : "";
  const out: ToolContent[] = [text(`Filled ${res.area} px (${pct.toFixed(1)}% of the canvas) with ${color}${gradient ? ` → ${gradient.color} (${gradient.style} gradient)` : ""} on the ${res.mark.layer} layer.${warn}${short}`)];
  if (res.rect) await addGlimpse(out, env, res.rect);
  return { content: out };
}

// ------------------------------------------------------------------- helpers

const rectOf = (r: { x: number; y: number; width: number; height: number } | undefined): Rect | undefined => r && { x: r.x, y: r.y, w: r.width, h: r.height };

const WAY_WORDS: Record<Way, string> = { mirror: " in the mirror", squint: ", squinting", values: " in values only" };
/** How a look was taken, to put after what was looked at. */
const lookedHow = (o: LookOptions) => `${o.through ? WAY_WORDS[o.through] : ""}${o.grid ? " (with grid)" : ""}`;

const named = (hex: string) => {
  const name = nearestName(hex);
  return `${hex}${name ? ` (close to ${name})` : ""}`;
};

async function addGlimpse(out: ToolContent[], env: ToolEnv, area: Rect): Promise<void> {
  if (!env.glimpses) return;
  const v: RegionView = await glimpse(env.studio, area, env.imageFormat);
  out.push(text(`Glimpse of ${describeRegion(v)}:`));
  out.push(image(v.image));
}
