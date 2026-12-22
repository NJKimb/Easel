// Drawing from a reference: the views and the words that turn "it looks a bit off" into
// something the artist can act on.
//
//   viewReference   - the reference as it lies on the sheet, with the canvas's own rulers
//   sideBySide      - the same area of reference and canvas, next to each other at one scale
//   overlayContours - the reference's main contours as a ghost over the canvas
//   describeDifferences - where the two differ most, in words, coordinates and colors
//
// All of it is for the eye. The contours are drawn on a copy of the canvas and nothing here
// can put a mark on the paper: carrying it over is still the artist's hand.

import { createCanvas, type Canvas } from "@napi-rs/canvas";
import { hexToRgb } from "../shared/color.js";
import { drawText, GLYPH_H, textWidth } from "../shared/digits.js";
import { ctxOf, surface } from "../shared/raster.js";
import { clampRect, type Rect } from "../shared/types.js";
import { contoursOf, shiftsBetween, type Shift } from "./contours.js";
import { drawReference, hatchOutside, pictureArea, referencePixels, type ReferenceSheet } from "./reference-sheet.js";
import { areaOf, cellsOf, colorOf, describeTones, groupCells, labDistance, percent, placeOf, shareOf, span, toLab, type Cells, type Lab } from "./seeing.js";
import type { Studio } from "./studio.js";
import { canvasTones, encode, filterCanvas, finishView, fitRegion, GHOST, marksIn, type Frame, type ImageFormat, type LookOptions, type RegionView } from "./vision.js";

/** An image of two views stays within these, so models see it at full size like every other look. */
const PAIR_EDGE = 1568;
const PAIR_AREA = 1_150_000;
const PANEL_EDGE = 768;
const GAP = 16;
const HEADING = 28;

const whole = (ref: ReferenceSheet): Rect => ({ x: 0, y: 0, w: ref.width, h: ref.height });
const areaIn = (ref: ReferenceSheet, want: Rect | undefined, min: number) => (want ? fitRegion(want, ref.width, ref.height, min) : whole(ref));

// ------------------------------------------------------------------- views

/** The reference fitted on the sheet, or a magnified region of it, with rulers in canvas coordinates. */
export async function viewReference(ref: ReferenceSheet, want: Rect | undefined, format: ImageFormat, opts: LookOptions = {}): Promise<RegionView> {
  const region = areaIn(ref, want, 48);
  const zoom = want ? Math.min(8, PANEL_EDGE / region.w, PANEL_EDGE / region.h) : 1;
  const frame: Frame = { region, zoom, mirrored: opts.through === "mirror" };
  const image = await encode(referencePanel(ref, frame, opts), format);
  return { ...frame, image, ...(opts.through === "values" ? { tones: referenceTones(ref, region) } : {}) };
}

export interface PairView extends RegionView {
  /** where the reference and the canvas are in the image */
  layout: "beside" | "stacked";
}

/** The reference and the canvas over the same area, at the same scale, each with its own heading and rulers. */
export async function sideBySide(st: Studio, ref: ReferenceSheet, want: Rect | undefined, format: ImageFormat, opts: LookOptions = {}): Promise<PairView> {
  const region = areaIn(ref, want, 96);
  const beside = pairZoom(region, 2, 1);
  const stacked = pairZoom(region, 1, 2);
  // side by side unless the area is so wide that stacking shows it much larger
  const layout = stacked > beside * 1.4 ? "stacked" : "beside";
  const zoom = layout === "beside" ? beside : stacked;
  const frame: Frame = { region, zoom, mirrored: opts.through === "mirror" };
  const panels = [
    { heading: "REFERENCE", color: "#1f5fae", view: referencePanel(ref, frame, opts) },
    { heading: "CANVAS", color: "#1c2433", view: canvasPanel(st, frame, opts) },
  ];
  const { width: w, height: h } = panels[0]!.view;
  const out = layout === "beside" ? createCanvas(w * 2 + GAP, h + HEADING) : createCanvas(w, (h + HEADING) * 2 + GAP);
  const ctx = ctxOf(surface(out));
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, out.width, out.height);
  panels.forEach((p, i) => {
    const x = layout === "beside" ? i * (w + GAP) : 0;
    const y = layout === "beside" ? 0 : i * (h + HEADING + GAP);
    ctx.fillStyle = p.color;
    ctx.fillRect(x, y, w, HEADING);
    const scale = Math.max(1, Math.min(4, Math.floor((w - 8) / textWidth(p.heading, 1))));
    drawText(ctx, p.heading, x + 8, y + Math.round((HEADING - GLYPH_H * scale) / 2), scale, "#ffffff");
    ctx.drawImage(p.view, x, y + HEADING);
  });
  return { ...frame, layout, image: await encode(out, format) };
}

function pairZoom(region: Rect, across: number, down: number): number {
  const wide = (PAIR_EDGE - GAP * (across - 1)) / (region.w * across);
  const high = (PAIR_EDGE - GAP * (down - 1) - HEADING * down) / (region.h * down);
  const area = Math.sqrt(PAIR_AREA / (region.w * region.h * 2));
  return Math.min(8, wide, high, area);
}

/** The canvas with the reference's main contours over it, as a ghost. */
export async function overlayContours(st: Studio, ref: ReferenceSheet, want: Rect | undefined, format: ImageFormat, opts: LookOptions = {}): Promise<RegionView> {
  const region = areaIn(ref, want, 48);
  const zoom = want ? Math.min(8, PANEL_EDGE / region.w, PANEL_EDGE / region.h) : 1;
  const frame: Frame = { region, zoom, mirrored: opts.through === "mirror" };
  const out = plainCanvas(st, frame);
  const ctx = ctxOf(surface(out));
  filterCanvas(ctx, { x: 0, y: 0, w: out.width, h: out.height }, opts.through);
  const area = pictureArea(ref, region, zoom);
  if (area) {
    const under = ctxOf(surface(createCanvas(out.width, out.height)));
    drawReference(under, ref, region, zoom);
    ctx.drawImage(ghostOf(contoursOf(under.getImageData(area.x, area.y, area.w, area.h)), area.w, area.h), area.x, area.y);
  }
  return { ...frame, image: await encode(finishView(out, frame, opts.grid), format) };
}

/** Contour pixels as a 2 px ghost line with a light rim, so it shows on dark and light paint alike. */
function ghostOf(contours: Uint8Array, w: number, h: number): Canvas {
  const canvas = createCanvas(w, h);
  const ctx = ctxOf(surface(canvas));
  const img = ctx.getImageData(0, 0, w, h);
  const { data } = img;
  const { r, g, b } = hexToRgb(GHOST);
  const dab = (i: number, from: number, to: number, color: readonly [number, number, number, number]) => {
    const x = i % w;
    const y = (i - x) / w;
    for (let j = Math.max(0, y + from); j <= Math.min(h - 1, y + to); j++) {
      for (let k = Math.max(0, x + from); k <= Math.min(w - 1, x + to); k++) data.set(color, (j * w + k) * 4);
    }
  };
  contours.forEach((on, i) => on && dab(i, -1, 2, [255, 255, 255, 150]));
  contours.forEach((on, i) => on && dab(i, 0, 1, [r, g, b, 255]));
  ctx.putImageData(img, 0, 0);
  return canvas;
}

function plainCanvas(st: Studio, { region, zoom }: Frame): Canvas {
  const out = createCanvas(Math.max(1, Math.round(region.w * zoom)), Math.max(1, Math.round(region.h * zoom)));
  ctxOf(surface(out)).drawImage(st.view(), region.x, region.y, region.w, region.h, 0, 0, out.width, out.height);
  return out;
}

function canvasPanel(st: Studio, frame: Frame, opts: LookOptions): Canvas {
  const out = plainCanvas(st, frame);
  filterCanvas(ctxOf(surface(out)), { x: 0, y: 0, w: out.width, h: out.height }, opts.through);
  return finishView(out, frame, opts.grid);
}

function referencePanel(ref: ReferenceSheet, frame: Frame, opts: LookOptions): Canvas {
  const { region, zoom } = frame;
  const out = createCanvas(Math.max(1, Math.round(region.w * zoom)), Math.max(1, Math.round(region.h * zoom)));
  const ctx = ctxOf(surface(out));
  const area = pictureArea(ref, region, zoom);
  drawReference(ctx, ref, region, zoom);
  if (area) filterCanvas(ctx, area, opts.through);
  hatchOutside(ctx, out.width, out.height, area);
  return finishView(out, frame, opts.grid);
}

/** The part of a region that the reference covers. */
function shared(ref: ReferenceSheet, region: Rect): Rect | null {
  const { covers } = ref;
  const x0 = Math.max(region.x, covers.x);
  const y0 = Math.max(region.y, covers.y);
  const w = Math.min(region.x + region.w, covers.x + covers.w) - x0;
  const h = Math.min(region.y + region.h, covers.y + covers.h) - y0;
  return w > 0 && h > 0 ? { x: x0, y: y0, w, h } : null;
}

export function referenceTones(ref: ReferenceSheet, region: Rect): string {
  const area = shared(ref, region);
  return area ? describeTones(referencePixels(ref, area), area) : "This area is outside the reference picture.";
}

/** The tones of both, so the two spreads can be told apart at a glance. */
export function bothTones(st: Studio, ref: ReferenceSheet, region: Rect): string {
  return `Tones of the reference: ${referenceTones(ref, region)}\nTones of your canvas: ${canvasTones(st, shared(ref, region) ?? region)}`;
}

// ------------------------------------------------------------------- differences in words

const PLAIN = 12; // a color difference below this is close enough for a painting
const LISTED = 8;
const LISTED_BARE = 5;

/**
 * Where the canvas is furthest from the reference: areas that are too light, too dark or
 * the wrong color, shapes that sit in the wrong place, and what isn't painted yet.
 */
export function describeDifferences(st: Studio, ref: ReferenceSheet, region: Rect): string {
  const area = shared(ref, region);
  if (!area) return "This area is outside the reference picture, so there is nothing to compare it with.";
  const refPx = referencePixels(ref, area);
  const ownPx = ctxOf(surface(st.view())).getImageData(area.x, area.y, area.w, area.h);
  const want = cellsOf(refPx, area, 64);
  const have = cellsOf(ownPx, area, 64);
  // pencil construction lines cross an area without covering it, so it takes a fair share of marks to count as painted
  const painted = shareOf(have, marksIn(st, area));
  const isPainted = (i: number) => painted[i]! >= 0.4;
  const { r, g, b } = hexToRgb(st.paper);
  const paper = toLab(r, g, b);
  const total = area.w * area.h;
  const what = area.w >= ref.covers.w && area.h >= ref.covers.h ? "the picture" : "this area";
  const lines: string[] = [];

  const gap = want.lab.map((w, i) => minus(have.lab[i]!, w));
  const off = gap.map((d) => Math.hypot(d.L, d.a, d.b));
  const paintedCells = [...off.keys()].filter(isPainted);
  const paintedArea = areaOf(want, paintedCells);
  // Where the canvas is wrong over more than a shape's shift would explain, something is missing or
  // was painted over, and edges there can only have met those of something else.
  const wrong = groupCells(want, (i) => isPainted(i) && off[i]! >= PLAIN);
  const missing = (s: Shift) => wrong.some((cells) => thickness(want, cells) > Math.max(Math.hypot(s.dx, s.dy), want.size * 1.5) && touches(want, cells, s));
  const shifts = misplaced(st, ref, area, paintedArea < total * 0.25).filter((s) => !missing(s));

  if (paintedArea < total * 0.1) {
    lines.push(paintedArea ? `Only ${percent(paintedArea / total)} of ${what} is painted, too little to compare colors by.` : `Nothing is painted in ${what} yet.`);
    if (!shifts.length && st.marks.length) lines.push("No shape is clearly out of place, but faint or sparse lines can hide one: overlay: true shows where the contours belong.");
  } else {
    const close = areaOf(want, paintedCells.filter((i) => off[i]! < PLAIN)) / paintedArea;
    const lean = paintedCells.reduce((sum, i) => sum + gap[i]!.L * want.area[i]!, 0) / paintedArea;
    const overall = Math.abs(lean) >= 5 ? ` Taken together, what you have painted is ${toneWords(lean)}.` : "";
    lines.push(`${percent(paintedArea / total)} of ${what} is painted, and ${percent(close)} of that is close to the reference in color.${overall}`);

    const areas = groupCells(want, (i) => isPainted(i) && off[i]! >= PLAIN, [want.lab, gap])
      .map((cells) => ({ cells, size: areaOf(want, cells), ref: colorOf(want, cells), own: colorOf(have, cells) }))
      .map((d) => ({ ...d, weight: d.size * labDistance(d.ref.lab, d.own.lab) }))
      .sort((p, q) => q.weight - p.weight);
    // a thin strip beside a misplaced shape is that same mistake again, and the shapes below say it better
    const explained = (cells: number[]) => shifts.some((s) => thickness(want, cells) < Math.max(Math.hypot(s.dx, s.dy), want.size * 1.5) && near(want, cells, s));
    const real = areas.filter((d) => d.cells.length >= 4 && d.size >= total * 0.003 && !explained(d.cells));
    if (real.length) {
      lines.push("Biggest differences in tone and color, largest first (tones run from 0 black to 100 white):");
      real.slice(0, LISTED).forEach((d, i) => {
        lines.push(`${i + 1}. ${placeText(want, d.cells)}, ${percent(d.size / total)} of ${what}: ${colorWords(d.ref.lab, d.own.lab)}. Reference ${d.ref.hex}, canvas ${d.own.hex}.`);
      });
      if (real.length > LISTED) lines.push(`…and ${real.length - LISTED} smaller areas.`);
    } else if (areas.some((d) => explained(d.cells))) lines.push("What is off in tone or color comes from the shapes below that are out of place.");
    else lines.push("No sizeable painted area is far off in tone or color.");
  }

  if (shifts.length) lines.push(`Shapes that seem out of place, clearest first (overlay: true shows them): ${gatherShifts(shifts).slice(0, 6).join("; ")}.`);

  const bare = groupCells(want, (i) => !isPainted(i) && labDistance(want.lab[i]!, paper) >= PLAIN, [want.lab]);
  const bareArea = bare.reduce((sum, cells) => sum + areaOf(want, cells), 0);
  if (bareArea >= total * 0.005) {
    const listed = bare.filter((cells) => cells.length >= 4).slice(0, LISTED_BARE);
    const list = listed.map((cells) => `${placeText(want, cells)}, reference ${colorOf(want, cells).hex}`).join("; ");
    lines.push(`Not painted yet (bare paper where the reference has color): ${percent(bareArea / total)} of ${what}${list ? `. Largest: ${list}` : ""}.`);
  }
  return lines.join("\n");
}

/** Shapes out of place in an area. Telling takes some surroundings, so a small area is judged with those around it. */
function misplaced(st: Studio, ref: ReferenceSheet, area: Rect, sketch: boolean): Shift[] {
  const { covers } = ref;
  const w = Math.min(covers.w, Math.max(area.w, 400));
  const h = Math.min(covers.h, Math.max(area.h, 400));
  const x = Math.max(covers.x, Math.min(covers.x + covers.w - w, Math.round(area.x + (area.w - w) / 2)));
  const y = Math.max(covers.y, Math.min(covers.y + covers.h - h, Math.round(area.y + (area.h - h) / 2)));
  const own = ctxOf(surface(st.view())).getImageData(x, y, w, h);
  return shiftsBetween(referencePixels(ref, { x, y, w, h }), own, { x, y }, sketch).filter((s) => s.x >= area.x && s.y >= area.y && s.x < area.x + area.w && s.y < area.y + area.h);
}

const minus = (p: Lab, q: Lab): Lab => ({ L: p.L - q.L, a: p.a - q.a, b: p.b - q.b });

function placeText(cells: Cells, group: readonly number[]): string {
  const at = placeOf(cells, group);
  return `around (${at.x}, ${at.y}), ${span(at.bounds)}`;
}

const toneWords = (d: number) => `too ${d > 0 ? "light" : "dark"} by ${Math.round(Math.abs(d))}`;

/** What is wrong with a color, as a painter would say it: its tone, then its hue or strength. */
function colorWords(ref: Lab, own: Lab): string {
  const d = minus(own, ref);
  const words: string[] = [];
  if (Math.abs(d.L) >= 5) words.push(toneWords(d.L));
  const color = Math.hypot(d.a, d.b);
  if (color >= 9 || !words.length) words.push(hueWords(ref, own));
  return (color > Math.abs(d.L) ? words.reverse() : words).join(" and ");
}

function hueWords(ref: Lab, own: Lab): string {
  const strong = Math.hypot(ref.a, ref.b);
  const has = Math.hypot(own.a, own.b);
  const turn = strong && has ? Math.acos(Math.max(-1, Math.min(1, (ref.a * own.a + ref.b * own.b) / (strong * has)))) : 0;
  if (strong < 8 && has > strong) return "too strong a color (it should be nearly gray)";
  if (turn < 0.45 && has >= 8) return has > strong ? "too strong a color" : "too dull";
  // the way to go, in the terms of a color wheel: toward red or green, and toward yellow or blue
  const a = ref.a - own.a;
  const b = ref.b - own.b;
  const ways = [
    { size: Math.abs(a), word: a > 0 ? "red" : "green" },
    { size: Math.abs(b), word: b > 0 ? "yellow" : "blue" },
  ].sort((p, q) => q.size - p.size);
  const second = ways[1]!.size > ways[0]!.size * 0.5 ? ` and ${ways[1]!.word}` : "";
  return `${has < 8 ? "too gray" : "the wrong hue"} (it needs more ${ways[0]!.word}${second})`;
}

/** About how thick an area is, in canvas px: small for a strip or a crescent, however long it is. */
function thickness(cells: Cells, group: readonly number[]): number {
  const own = new Set(group);
  let outline = 0;
  for (const i of group) for (const j of [i - 1, i + 1, i - cells.cols, i + cells.cols]) if (!own.has(j)) outline++;
  return ((2 * group.length) / outline) * cells.size;
}

/** Whether a spot lies in an area, or right beside it. */
const touches = (cells: Cells, group: readonly number[], s: Shift) => {
  const x = (s.x - cells.region.x) / cells.size;
  const y = (s.y - cells.region.y) / cells.size;
  return group.some((i) => Math.hypot((i % cells.cols) + 0.5 - x, Math.floor(i / cells.cols) + 0.5 - y) < 2);
};

const near = (cells: Cells, group: readonly number[], s: Shift) => {
  const { bounds: b } = placeOf(cells, group);
  const dx = Math.max(b.x - s.x, 0, s.x - b.x - b.w);
  const dy = Math.max(b.y - s.y, 0, s.y - b.y - b.h);
  return Math.hypot(dx, dy) < 160;
};

/** Put shapes that are off by the same amount together, since they are often one and the same. */
function gatherShifts(shifts: readonly Shift[]): string[] {
  const left = [...shifts];
  const out: string[] = [];
  while (left.length) {
    const s = left.shift()!;
    const same = left.filter((o) => Math.hypot(o.dx - s.dx, o.dy - s.dy) <= 12);
    for (const o of same) left.splice(left.indexOf(o), 1);
    const places = [s, ...same].slice(0, 4).map((o) => `(${o.x}, ${o.y})`);
    out.push(`what belongs around ${places.join(", ")} is about ${shiftWords(s)}`);
  }
  return out;
}

/** Shifts are found to within a few px, so 4 px one way beside a larger one the other way isn't worth saying. */
function shiftWords({ dx, dy }: Shift): string {
  const parts = [
    Math.abs(dx) > 4 ? `${Math.abs(dx)} px too far ${dx > 0 ? "right" : "left"}` : "",
    Math.abs(dy) > 4 ? `${Math.abs(dy)} px too ${dy > 0 ? "low" : "high"}` : "",
  ].filter(Boolean);
  return parts.join(" and ");
}
