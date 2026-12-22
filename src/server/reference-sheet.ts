// The reference, laid on the sheet. A photo rarely has the size or the shape of the paper,
// so before the artist can carry a position over it has to be fitted: this file decides
// where each part of the reference belongs on the canvas, and every tool that reads the
// reference (look_reference, compare, sample_color) goes through that one mapping.
//
// By default the whole reference is on the sheet, as large as it goes, centered, and never
// stretched. What the paper has to spare is outside the picture and is shown hatched. The
// artist can choose "fill" instead: enlarged to cover the sheet, with the overhang cropped.

import { createCanvas, loadImage, type Canvas } from "@napi-rs/canvas";
import { rgbToHex } from "../shared/color.js";
import { ctxOf, surface, type Ctx2D } from "../shared/raster.js";
import { clampRect, type Rect } from "../shared/types.js";
import { span, type Pixels } from "./seeing.js";
import type { Studio } from "./studio.js";
import type { VisionImage } from "./vision.js";

export const FITS = ["whole", "fill"] as const;
export type ReferenceFit = (typeof FITS)[number];

export interface ReferenceSheet {
  picture: Canvas;
  fit: ReferenceFit;
  /** where the reference lies, in canvas px; when filling, it sticks out past the sheet */
  placed: Rect;
  /** the part of the sheet it covers */
  covers: Rect;
  /** shows through where the reference is transparent */
  paper: string;
  width: number;
  height: number;
}

/** Decoding takes a moment, so each reference is decoded once and kept for as long as it is in use. */
const decoded = new WeakMap<VisionImage, Promise<Canvas>>();

function decode(ref: VisionImage): Promise<Canvas> {
  let picture = decoded.get(ref);
  if (!picture) {
    picture = loadImage(Buffer.from(ref.data, "base64")).then(
      (img) => {
        const canvas = createCanvas(Math.max(1, img.width), Math.max(1, img.height));
        canvas.getContext("2d").drawImage(img, 0, 0);
        return canvas;
      },
      () => {
        decoded.delete(ref);
        throw new Error("the reference image could not be read");
      },
    );
    decoded.set(ref, picture);
  }
  return picture;
}

/** The studio's reference laid on its sheet, or null if this drawing has none. A given `fit` is remembered. */
export async function referenceSheet(st: Studio, fit?: ReferenceFit): Promise<ReferenceSheet | null> {
  const ref = st.reference;
  if (!ref) return null;
  if (fit) st.referenceFit = fit;
  const { width, height, paper, referenceFit } = st;
  const picture = await decode(ref);
  const placed = place(picture.width, picture.height, width, height, referenceFit);
  return { picture, fit: referenceFit, placed, covers: clampRect(placed, width, height)!, paper, width, height };
}

/** Center a picture on the sheet at the largest size that shows all of it, or the smallest that covers the sheet. */
export function place(picW: number, picH: number, width: number, height: number, fit: ReferenceFit): Rect {
  const scale = fit === "fill" ? Math.max(width / picW, height / picH) : Math.min(width / picW, height / picH);
  const w = Math.max(1, Math.round(picW * scale));
  const h = Math.max(1, Math.round(picH * scale));
  return { x: Math.round((width - w) / 2), y: Math.round((height - h) / 2), w, h };
}

/** Where the picture lies in an image of `region` at `zoom`, in image px; null if the region misses it. */
export function pictureArea(ref: ReferenceSheet, region: Rect, zoom: number): Rect | null {
  const x0 = Math.max(region.x, ref.covers.x);
  const y0 = Math.max(region.y, ref.covers.y);
  const x1 = Math.min(region.x + region.w, ref.covers.x + ref.covers.w);
  const y1 = Math.min(region.y + region.h, ref.covers.y + ref.covers.h);
  if (x1 <= x0 || y1 <= y0) return null;
  const left = Math.round((x0 - region.x) * zoom);
  const top = Math.round((y0 - region.y) * zoom);
  return { x: left, y: top, w: Math.max(1, Math.round((x1 - region.x) * zoom) - left), h: Math.max(1, Math.round((y1 - region.y) * zoom) - top) };
}

/** Draw the reference as it lies on `region` of the sheet, at `zoom`, from its own full-size pixels. */
export function drawReference(ctx: Ctx2D, ref: ReferenceSheet, region: Rect, zoom: number): void {
  const area = pictureArea(ref, region, zoom);
  if (!area) return;
  const { placed } = ref;
  ctx.save();
  ctx.beginPath();
  ctx.rect(area.x, area.y, area.w, area.h);
  ctx.clip();
  ctx.fillStyle = ref.paper;
  ctx.fillRect(area.x, area.y, area.w, area.h);
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(ref.picture, (placed.x - region.x) * zoom, (placed.y - region.y) * zoom, placed.w * zoom, placed.h * zoom);
  ctx.restore();
}

/** Hatch whatever is outside the picture, so spare paper is never mistaken for part of it. */
export function hatchOutside(ctx: Ctx2D, imgW: number, imgH: number, area: Rect | null): void {
  const a = area ?? { x: 0, y: 0, w: 0, h: 0 };
  const strips = [
    { x: 0, y: 0, w: imgW, h: a.y },
    { x: 0, y: a.y, w: a.x, h: a.h },
    { x: a.x + a.w, y: a.y, w: imgW - a.x - a.w, h: a.h },
    { x: 0, y: a.y + a.h, w: imgW, h: imgH - a.y - a.h },
  ];
  for (const s of strips) {
    if (s.w <= 0 || s.h <= 0) continue;
    ctx.save();
    ctx.beginPath();
    ctx.rect(s.x, s.y, s.w, s.h);
    ctx.clip();
    ctx.fillStyle = "#e4e4e8";
    ctx.fillRect(s.x, s.y, s.w, s.h);
    ctx.strokeStyle = "#c3c3cb";
    ctx.lineWidth = 2;
    for (let d = Math.floor((s.x - s.y - s.h) / 14) * 14; d < s.x + s.w - s.y; d += 14) {
      ctx.beginPath();
      ctx.moveTo(s.y + d, s.y);
      ctx.lineTo(s.y + s.h + d, s.y + s.h);
      ctx.stroke();
    }
    ctx.restore();
  }
}

/** The reference's pixels over part of the sheet it covers, one per canvas px. */
export function referencePixels(ref: ReferenceSheet, region: Rect): Pixels {
  const canvas = createCanvas(region.w, region.h);
  const ctx = ctxOf(surface(canvas));
  drawReference(ctx, ref, region, 1);
  return ctx.getImageData(0, 0, region.w, region.h);
}

/** The reference's color at a canvas position, over a few px so one noisy pixel can't mislead; null outside the picture. */
export function referenceColor(ref: ReferenceSheet, x: number, y: number): string | null {
  const { covers } = ref;
  if (x < covers.x || y < covers.y || x >= covers.x + covers.w || y >= covers.y + covers.h) return null;
  const { data } = referencePixels(ref, clampRect({ x: x - 2, y: y - 2, w: 5, h: 5 }, ref.width, ref.height)!);
  const sum = [0, 0, 0];
  let n = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue; // past the picture's edge
    n++;
    for (let ch = 0; ch < 3; ch++) sum[ch]! += data[i + ch]!;
  }
  return n ? rgbToHex(sum[0]! / n, sum[1]! / n, sum[2]! / n) : null;
}

/** Say how the reference lies on the sheet, so positions read off it can be trusted. */
export function describeFit(ref: ReferenceSheet): string {
  const { placed, covers, width, height } = ref;
  if (ref.fit === "fill") {
    const sides = placed.w - width;
    const ends = placed.h - height;
    const cut = sides > 1 ? ` About ${Math.round(sides / 2)} px is cropped off its left and right.` : ends > 1 ? ` About ${Math.round(ends / 2)} px is cropped off its top and bottom.` : "";
    return `The reference is enlarged to cover the whole sheet.${cut}`;
  }
  if (covers.w >= width - 1 && covers.h >= height - 1) return "The reference covers the whole sheet.";
  const bands = covers.w < width - 1 ? "at the sides" : "above and below";
  return `The whole reference is fitted on the sheet, centered: it covers ${span(covers)}, and the hatched bands ${bands} are outside the picture (fit: "fill" enlarges it to cover the sheet instead).`;
}
