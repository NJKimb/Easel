// OpenRaster (.ora) files: the picture with its real layers, for Krita, GIMP or MyPaint.
// An .ora is a zip holding one PNG per layer, stack.xml saying how they stack, and a flat
// copy of the picture. See https://www.openraster.org.

import { createCanvas, type Canvas } from "@napi-rs/canvas";
import { composite, ctxOf, surface, type Surface } from "../shared/raster.js";
import { LAYERS, SKETCH_OPACITY, type LayerName } from "../shared/types.js";
import { zip } from "./zip.js";

const THUMBNAIL_EDGE = 256;

export interface LayeredPicture {
  width: number;
  height: number;
  paper: string;
  layers: Record<LayerName, Canvas>;
}

export async function openRaster({ width, height, paper, layers }: LayeredPicture): Promise<Buffer> {
  // take copies first: the PNGs are made on other threads, and a live drawing goes on meanwhile
  const sheets = LAYERS.map((name) => ({ name, opacity: name === "sketch" ? SKETCH_OPACITY : 1, canvas: copyOf(layers[name]) }));
  const ground = createCanvas(width, height);
  const ctx = ground.getContext("2d");
  ctx.fillStyle = paper;
  ctx.fillRect(0, 0, width, height);
  const merged = createCanvas(width, height);
  composite(ctxOf(surface(merged)), width, height, paper, layers as Record<LayerName, object> as Record<LayerName, Surface>);
  const scale = Math.min(1, THUMBNAIL_EDGE / Math.max(width, height));
  const thumbnail = createCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
  const tctx = thumbnail.getContext("2d");
  tctx.imageSmoothingQuality = "high";
  tctx.drawImage(merged, 0, 0, thumbnail.width, thumbnail.height);

  const stack = [{ name: "paper", opacity: 1, canvas: ground }, ...sheets]; // bottom to top
  const pngs = await Promise.all([...stack.map((l) => l.canvas), merged, thumbnail].map((c) => c.encode("png")));
  const xml = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<image version="0.0.3" w="${width}" h="${height}" xres="72" yres="72">`,
    `  <stack>`,
    // the file lists them from the top down
    ...stack.map((l) => `    <layer name="${l.name}" src="data/${l.name}.png" x="0" y="0" opacity="${l.opacity}" visibility="visible" composite-op="svg:src-over"/>`).reverse(),
    `  </stack>`,
    `</image>`,
    ``,
  ].join("\n");

  return zip([
    { name: "mimetype", data: "image/openraster" }, // must come first, uncompressed
    { name: "stack.xml", data: xml },
    ...stack.map((l, i) => ({ name: `data/${l.name}.png`, data: pngs[i] })),
    { name: "mergedimage.png", data: pngs[stack.length] },
    { name: "Thumbnails/thumbnail.png", data: pngs[stack.length + 1] },
  ]);
}

function copyOf(canvas: Canvas): Canvas {
  const copy = createCanvas(canvas.width, canvas.height);
  copy.getContext("2d").drawImage(canvas, 0, 0);
  return copy;
}
