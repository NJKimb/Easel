// What the model sees of its canvas. All views have rulers on the edges labelled in canvas
// coordinates, so the model can read positions straight off the image:
//
//   look        - the whole canvas at 1:1 (an image pixel IS a canvas pixel)
//   closer      - a region, magnified
//   glimpse     - a small view of what the last action touched
//   preview     - planned strokes drawn as a ghost on a copy of the canvas
//
// look and closer can also be taken through a mirror, squinting, or as values (seeing.ts).
// The views of the reference and the side-by-side are in compare.ts, with the same rulers.

import { createCanvas, type Canvas } from "@napi-rs/canvas";
import { drawLabel, GLYPH_H, textWidth } from "../shared/digits.js";
import { ctxOf, surface, type Ctx2D, type Surface } from "../shared/raster.js";
import { describeTones, lookThrough, type Way } from "./seeing.js";
import { LAYERS, unionRect, type LayerName, type Rect, type Sample, type StrokeStyle } from "../shared/types.js";
import type { Studio } from "./studio.js";

export type ImageFormat = "png" | "webp" | "jpeg";

export interface VisionImage {
  /** base64, no data: prefix */
  data: string;
  mediaType: string;
  width: number;
  height: number;
}

/** The part of the canvas an image shows, at how many image pixels per canvas pixel, and whether it is flipped left-right. */
export interface Frame {
  region: Rect;
  zoom: number;
  mirrored?: boolean;
}

export interface RegionView extends Frame {
  image: VisionImage;
  /** how the tones are spread, in words, when looking at values */
  tones?: string;
}

/** Other than a plain look: guide lines, and a way of looking. */
export interface LookOptions {
  grid?: boolean;
  through?: Way;
}

const LABEL_SCALE = 2;
const TICK_STEPS = [2, 4, 8, 16, 32, 64, 128, 256, 512];

export async function look(studio: Studio, opts: LookOptions & { layers?: LayerName[] }, format: ImageFormat): Promise<RegionView> {
  const region = { x: 0, y: 0, w: studio.width, h: studio.height };
  return renderRegion(studio.view(opts.layers), region, 1, format, false, opts, () => canvasTones(studio, region, opts.layers));
}

export async function closer(studio: Studio, want: Rect, format: ImageFormat, opts: LookOptions = {}, maxEdge = 768): Promise<RegionView> {
  const region = fitRegion(want, studio.width, studio.height, 48);
  const zoom = Math.min(8, maxEdge / region.w, maxEdge / region.h);
  return renderRegion(studio.view(), region, zoom, format, zoom >= 3, opts, () => canvasTones(studio, region));
}

/** How the tones of part of the canvas are spread, in words. */
export function canvasTones(studio: Studio, region: Rect, layers?: LayerName[]): string {
  const px = ctxOf(surface(studio.view(layers))).getImageData(region.x, region.y, region.w, region.h);
  return describeTones(px, region, marksIn(studio, region, layers));
}

/** Which pixels of a region have marks on them (1) and which are bare paper (0). The faintest traces don't count. */
export function marksIn(studio: Studio, region: Rect, layers: readonly LayerName[] = LAYERS): Uint8Array {
  const mask = new Uint8Array(region.w * region.h);
  for (const l of layers) {
    const d = studio.ctx(l).getImageData(region.x, region.y, region.w, region.h).data;
    for (let i = 0; i < mask.length; i++) if (d[i * 4 + 3]! > 48) mask[i] = 1;
  }
  return mask;
}

export async function glimpse(studio: Studio, touched: Rect, format: ImageFormat): Promise<RegionView> {
  const padded = { x: touched.x - 24, y: touched.y - 24, w: touched.w + 48, h: touched.h + 48 };
  const region = fitRegion(padded, studio.width, studio.height, 96);
  const zoom = Math.min(2, 448 / region.w, 448 / region.h);
  return renderRegion(studio.view(), region, zoom, format, false);
}

/** The color planned strokes are shown in, so they stand apart from what is already drawn. */
export const GHOST = "#e0218a";

/**
 * Planned strokes drawn in GHOST on a copy of the canvas, each numbered where it starts.
 * Nothing touches the real layers. Returns null if no stroke would land on the paper.
 */
export async function preview(
  studio: Studio,
  strokes: { style: StrokeStyle; samples: Sample[] }[],
  format: ImageFormat,
): Promise<(RegionView & { touched: Rect }) | null> {
  const base = studio.view();
  const ghost = createCanvas(studio.width, studio.height);
  const wet = createCanvas(studio.width, studio.height);
  let touched: Rect | null = null;
  for (const s of strokes) {
    // a hard pen of the same width and the same kind of ends shows exactly where the stroke would go
    const { brush } = s.style;
    const style: StrokeStyle = { ...s.style, brush: brush === "flat" || brush === "spatter" ? brush : "ink", color: GHOST, opacity: 0.9, layer: "paint", blend: undefined };
    touched = unionRect(touched, studio.raster.renderStroke([ctxOf(surface(ghost))], surface(wet), style, s.samples, undefined, studio.stencilMask(style.stencil)));
  }
  if (!touched) return null;
  const ctx = ctxOf(surface(base));
  const mask = studio.stencilMask(strokes[0]?.style.stencil);
  if (mask) ctx.drawImage(maskingFilm(mask), 0, 0);
  ctx.globalAlpha = 0.85;
  ctx.drawImage(ghost, 0, 0);
  ctx.globalAlpha = 1;
  strokes.forEach((s, i) => {
    const p = s.samples[0];
    if (!p) return;
    const label = String(i + 1);
    const x = Math.max(2, Math.min(studio.width - textWidth(label, 2) - 4, Math.round(p.x) + 5));
    const y = Math.max(2, Math.min(studio.height - GLYPH_H * 2 - 4, Math.round(p.y) - 14));
    drawLabel(ctx, label, x, y, 2, GHOST);
  });
  const padded = { x: touched.x - 32, y: touched.y - 32, w: touched.w + 64, h: touched.h + 64 };
  const region = fitRegion(padded, studio.width, studio.height, 128);
  const zoom = Math.min(2, 768 / region.w, 768 / region.h);
  return { ...(await renderRegion(base, region, zoom, format, false)), touched };
}

/** What a mask covers, as a gray film: everywhere the strokes will not land. */
function maskingFilm(mask: Surface): Canvas {
  const film = createCanvas(mask.width, mask.height);
  const ctx = ctxOf(surface(film));
  ctx.fillStyle = "rgba(96, 104, 120, 0.45)";
  ctx.fillRect(0, 0, mask.width, mask.height);
  ctx.globalCompositeOperation = "destination-out";
  ctx.drawImage(mask, 0, 0);
  return film;
}

async function renderRegion(
  source: Canvas,
  region: Rect,
  zoom: number,
  format: ImageFormat,
  crisp: boolean,
  opts: LookOptions = {},
  tones?: () => string,
): Promise<RegionView> {
  const w = Math.max(1, Math.round(region.w * zoom));
  const h = Math.max(1, Math.round(region.h * zoom));
  const out = createCanvas(w, h);
  const ctx = ctxOf(surface(out));
  ctx.imageSmoothingEnabled = !crisp;
  ctx.drawImage(source, region.x, region.y, region.w, region.h, 0, 0, w, h);
  ctx.imageSmoothingEnabled = true;
  if (opts.through) filterCanvas(ctx, { x: 0, y: 0, w, h }, opts.through);
  const view = finishView(out, { region, zoom, mirrored: opts.through === "mirror" }, opts.grid);
  return {
    image: await encode(view, format),
    region,
    zoom,
    ...(opts.through === "mirror" ? { mirrored: true } : {}),
    ...(opts.through === "values" && tones ? { tones: tones() } : {}),
  };
}

/** Squint at part of an image, or turn it into values, in place. */
export function filterCanvas(ctx: Ctx2D, area: Rect, through: Way | undefined): void {
  if ((through !== "squint" && through !== "values") || area.w < 1 || area.h < 1) return;
  const px = ctx.getImageData(area.x, area.y, area.w, area.h);
  lookThrough(px, through);
  ctx.putImageData(px, area.x, area.y);
}

/** The last steps of every view: flip it if it is seen in the mirror, then add the grid and the rulers. */
export function finishView(canvas: Canvas, frame: Frame, grid = false): Canvas {
  let out = canvas;
  if (frame.mirrored) {
    out = createCanvas(canvas.width, canvas.height);
    const flip = out.getContext("2d");
    flip.setTransform(-1, 0, 0, 1, canvas.width, 0);
    flip.drawImage(canvas, 0, 0);
    flip.setTransform(1, 0, 0, 1, 0, 0);
  }
  const ctx = ctxOf(surface(out));
  if (grid) drawGrid(ctx, out.width, out.height, frame);
  drawRulers(ctx, out.width, out.height, frame);
  return out;
}

/** Clamp a requested region to the canvas, growing it to at least `min` px a side around its center. */
export function fitRegion(r: Rect, width: number, height: number, min: number): Rect {
  let w = Math.max(min, Math.min(width, Math.abs(r.w)));
  let h = Math.max(min, Math.min(height, Math.abs(r.h)));
  w = Math.min(w, width);
  h = Math.min(h, height);
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  let x = Math.round(cx - w / 2);
  let y = Math.round(cy - h / 2);
  x = Math.max(0, Math.min(width - Math.round(w), x));
  y = Math.max(0, Math.min(height - Math.round(h), y));
  return { x, y, w: Math.round(w), h: Math.round(h) };
}

/** The spacing of the small ticks and of the numbered ones, in canvas px. */
function rulerSteps(zoom: number): { tick: number; label: number } {
  const tick = TICK_STEPS.find((s) => s * zoom >= 24) ?? 512;
  return { tick, label: tick * 4 };
}

/** The image column or row (its middle) where a canvas coordinate falls. In the mirror, x runs from right to left. */
const columnOf = (f: Frame, cx: number) => (f.mirrored ? Math.round((f.region.x + f.region.w - cx) * f.zoom) - 0.5 : Math.round((cx - f.region.x) * f.zoom) + 0.5);
const rowOf = (f: Frame, cy: number) => Math.round((cy - f.region.y) * f.zoom) + 0.5;

/**
 * Ticks along all four edges and numbers along the top and left. The numbers are always
 * true canvas coordinates, also when the view is mirrored.
 */
function drawRulers(ctx: Ctx2D, imgW: number, imgH: number, frame: Frame): void {
  const { region } = frame;
  const { tick, label: labelEvery } = rulerSteps(frame.zoom);

  ctx.save();
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
  const line = (x0: number, y0: number, x1: number, y1: number) => {
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.strokeStyle = "rgba(255,255,255,0.85)";
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.strokeStyle = "rgba(28,36,51,0.9)";
    ctx.lineWidth = 1;
    ctx.stroke();
  };

  const firstX = Math.ceil(region.x / tick) * tick;
  for (let cx = firstX; cx <= region.x + region.w; cx += tick) {
    const x = columnOf(frame, cx);
    const major = cx % labelEvery === 0;
    const len = major ? 10 : 5;
    line(x, 0, x, len);
    line(x, imgH, x, imgH - len);
    if (major && x > 4 && x < imgW - 12) {
      const text = String(cx);
      const tw = textWidth(text, LABEL_SCALE);
      const lx = Math.min(imgW - tw - 3, Math.max(3, x - tw / 2));
      drawLabel(ctx, text, lx, 14, LABEL_SCALE);
    }
  }
  const firstY = Math.ceil(region.y / tick) * tick;
  for (let cy = firstY; cy <= region.y + region.h; cy += tick) {
    const y = rowOf(frame, cy);
    const major = cy % labelEvery === 0;
    const len = major ? 10 : 5;
    line(0, y, len, y);
    line(imgW, y, imgW - len, y);
    if (major && y > 26 && y < imgH - 8) {
      drawLabel(ctx, String(cy), 14, Math.round(y - (GLYPH_H * LABEL_SCALE) / 2), LABEL_SCALE);
    }
  }
  ctx.restore();
}

/** Faint guide lines at the numbered ruler marks. */
function drawGrid(ctx: Ctx2D, imgW: number, imgH: number, frame: Frame): void {
  const { region } = frame;
  const step = rulerSteps(frame.zoom).label;
  ctx.save();
  ctx.setLineDash([4, 6]);
  ctx.strokeStyle = "rgba(214, 40, 120, 0.38)";
  ctx.lineWidth = 1;
  const line = (x0: number, y0: number, x1: number, y1: number) => {
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
  };
  for (let cx = Math.floor(region.x / step) * step + step; cx < region.x + region.w; cx += step) {
    line(columnOf(frame, cx), 0, columnOf(frame, cx), imgH);
  }
  for (let cy = Math.floor(region.y / step) * step + step; cy < region.y + region.h; cy += step) {
    line(0, rowOf(frame, cy), imgW, rowOf(frame, cy));
  }
  ctx.restore();
}

export async function encode(canvas: Canvas, format: ImageFormat): Promise<VisionImage> {
  let buf: Buffer;
  let mediaType: string;
  if (format === "webp") {
    buf = await canvas.encode("webp", 92);
    mediaType = "image/webp";
  } else if (format === "jpeg") {
    buf = await canvas.encode("jpeg", 90);
    mediaType = "image/jpeg";
  } else {
    buf = await canvas.encode("png");
    mediaType = "image/png";
  }
  return { data: buf.toString("base64"), mediaType, width: canvas.width, height: canvas.height };
}

export function describeRegion(v: Frame): string {
  const r = v.region;
  return `x ${r.x}–${r.x + r.w}, y ${r.y}–${r.y + r.h} at ${short(v.zoom)}x`;
}

/** How to turn a position in an image into canvas coordinates, for models that go by pixels. */
export function describeFrame(f: Frame): string {
  const { x, y, w } = f.region;
  const z = short(f.zoom);
  const down = f.zoom === 1 ? (y ? `${y} + image_y` : "image_y") : `${y} + image_y / ${z}`;
  if (f.mirrored) {
    return `It is flipped left-right, as in a mirror: x runs from right to left. The ruler numbers are still true canvas coordinates; canvas x = ${x + w} − image_x${f.zoom === 1 ? "" : ` / ${z}`}, canvas y = ${down}.`;
  }
  return `Canvas x = ${f.zoom === 1 ? (x ? `${x} + image_x` : "image_x") : `${x} + image_x / ${z}`}, canvas y = ${down}. Ruler numbers are canvas coordinates.`;
}

const short = (z: number) => (z >= 10 ? z.toFixed(0) : z.toFixed(2).replace(/\.?0+$/, ""));
