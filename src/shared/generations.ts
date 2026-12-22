// Which brushes a recording was drawn with. The strokes of a recording are drawn again
// whenever it is shown, so when the brushes change, its old ones have to stay around.

import { FirstRaster } from "./first-brushes.js";
import { Raster, type SurfaceFactory } from "./raster.js";

/** The generation of today's brushes. Every new recording notes it down. */
export const BRUSH_GENERATION = 2;

/** The generation a recording was drawn with. Recordings from before this was noted down have the first. */
export function brushesOf(meta: { brushes?: number }): number {
  return typeof meta.brushes === "number" ? meta.brushes : 1;
}

/** The brush engine for a generation. For one we don't know, from a later version of Easel, today's brushes come closest. */
export function rasterFor(generation: number, makeSurface: SurfaceFactory): Raster {
  return generation === 1 ? new FirstRaster(makeSurface) : new Raster(makeSurface);
}
