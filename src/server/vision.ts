// What the model sees. Three views, all with rulers on the edges labelled in canvas
// coordinates, so the model can read positions straight off the image:
//
//   look        - the whole canvas at 1:1 (an image pixel IS a canvas pixel)
//   closer      - a region, magnified
//   glimpse     - a small view of what the last action touched
//   preview     - planned strokes drawn as a ghost on a copy of the canvas

import { createCanvas, type Canvas } from "@napi-rs/canvas";
import { drawLabel, GLYPH_H, textWidth } from "../shared/digits.js";
import { ctxOf, type Ctx2D, type Surface } from "../shared/raster.js";
import { unionRect, type LayerName, type Rect, type Sample, type StrokeStyle } from "../shared/types.js";
import type { Studio } from "./studio.js";

export type ImageFormat = "png" | "webp" | "jpeg";

export interface VisionImage {
  /** base64, no data: prefix */
  data: string;
  mediaType: string;
  width: number;
  height: number;
}

export interface RegionView {
  image: VisionImage;
  region: Rect;
  zoom: number;
}

const LABEL_SCALE = 2;
const TICK_STEPS = [2, 4, 8, 16, 32, 64, 128, 256, 512];

export async function look(studio: Studio, opts: { grid?: boolean; layers?: LayerName[] }, format: ImageFormat): Promise<VisionImage> {
  const view = studio.view(opts.layers);
  const ctx = ctxOf(view as unknown as Surface);
  const region = { x: 0, y: 0, w: studio.width, h: studio.height };
  if (opts.grid) drawGrid(ctx, region, 1, 128);
  drawRulers(ctx, studio.width, studio.height, region, 1);
  return encode(view, format);
}

export async function closer(studio: Studio, want: Rect, format: ImageFormat, maxEdge = 768): Promise<RegionView> {
  const region = fitRegion(want, studio.width, studio.height, 48);
  const zoom = Math.min(8, maxEdge / region.w, maxEdge / region.h);
  return renderRegion(studio.view(), region, zoom, format, zoom >= 3);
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
    // a hard pen of the same width shows exactly where the stroke would go
    const style: StrokeStyle = { ...s.style, brush: "ink", color: GHOST, opacity: 0.9, layer: "paint" };
    touched = unionRect(touched, studio.raster.renderStroke([ctxOf(ghost as unknown as Surface)], wet as unknown as Surface, style, s.samples));
  }
  if (!touched) return null;
  const ctx = ctxOf(base as unknown as Surface);
  ctx.globalAlpha = 0.85;
  ctx.drawImage(ghost as unknown as Surface, 0, 0);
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

async function renderRegion(source: Canvas, region: Rect, zoom: number, format: ImageFormat, crisp: boolean): Promise<RegionView> {
  const w = Math.max(1, Math.round(region.w * zoom));
  const h = Math.max(1, Math.round(region.h * zoom));
  const out = createCanvas(w, h);
  const ctx = ctxOf(out as unknown as Surface);
  ctx.imageSmoothingEnabled = !crisp;
  ctx.drawImage(source as unknown as Surface, region.x, region.y, region.w, region.h, 0, 0, w, h);
  ctx.imageSmoothingEnabled = true;
  drawRulers(ctx, w, h, region, zoom);
  return { image: await encode(out, format), region, zoom };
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

/**
 * Ticks along all four edges and numbers along the top and left. `region` is the part of
 * the canvas the image shows and `zoom` the image pixels per canvas pixel.
 */
function drawRulers(ctx: Ctx2D, imgW: number, imgH: number, region: Rect, zoom: number): void {
  const tick = TICK_STEPS.find((s) => s * zoom >= 24) ?? 512;
  const labelEvery = tick * 4;
  const toX = (cx: number) => (cx - region.x) * zoom;
  const toY = (cy: number) => (cy - region.y) * zoom;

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
    const x = Math.round(toX(cx)) + 0.5;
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
    const y = Math.round(toY(cy)) + 0.5;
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

function drawGrid(ctx: Ctx2D, region: Rect, zoom: number, step: number): void {
  ctx.save();
  ctx.setLineDash([4, 6]);
  ctx.strokeStyle = "rgba(214, 40, 120, 0.38)";
  ctx.lineWidth = 1;
  for (let cx = Math.ceil(region.x / step) * step; cx < region.x + region.w; cx += step) {
    if (cx === 0) continue;
    const x = Math.round((cx - region.x) * zoom) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, region.h * zoom);
    ctx.stroke();
  }
  for (let cy = Math.ceil(region.y / step) * step; cy < region.y + region.h; cy += step) {
    if (cy === 0) continue;
    const y = Math.round((cy - region.y) * zoom) + 0.5;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(region.w * zoom, y);
    ctx.stroke();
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

export function describeRegion(v: RegionView): string {
  const r = v.region;
  const z = v.zoom >= 10 ? v.zoom.toFixed(0) : v.zoom.toFixed(2).replace(/\.?0+$/, "");
  return `x ${r.x}–${r.x + r.w}, y ${r.y}–${r.y + r.h} at ${z}x`;
}
