// A tiny 3x5 pixel font for ruler labels and headings. Drawing labels from rectangles keeps the
// rulers identical on every machine, with no font files involved.

import type { Ctx2D } from "./raster.js";

const GLYPHS: Record<string, string[]> = {
  "0": ["###", "#.#", "#.#", "#.#", "###"],
  "1": [".#.", "##.", ".#.", ".#.", "###"],
  "2": ["###", "..#", "###", "#..", "###"],
  "3": ["###", "..#", ".##", "..#", "###"],
  "4": ["#.#", "#.#", "###", "..#", "..#"],
  "5": ["###", "#..", "###", "..#", "###"],
  "6": ["###", "#..", "###", "#.#", "###"],
  "7": ["###", "..#", ".#.", ".#.", ".#."],
  "8": ["###", "#.#", "###", "#.#", "###"],
  "9": ["###", "#.#", "###", "..#", "###"],
  "-": ["...", "...", "###", "...", "..."],
  ".": ["...", "...", "...", "...", ".#."],
  // the capitals used in headings
  A: [".#.", "#.#", "###", "#.#", "#.#"],
  C: [".##", "#..", "#..", "#..", ".##"],
  E: ["###", "#..", "##.", "#..", "###"],
  F: ["###", "#..", "##.", "#..", "#.."],
  N: ["##.", "#.#", "#.#", "#.#", "#.#"],
  R: ["##.", "#.#", "##.", "#.#", "#.#"],
  S: [".##", "#..", ".#.", "..#", "##."],
  V: ["#.#", "#.#", "#.#", "#.#", ".#."],
};

export const GLYPH_W = 3;
export const GLYPH_H = 5;

/** Width in px of `text` drawn at `scale`, with one blank column between glyphs. */
export function textWidth(text: string, scale: number): number {
  return text.length ? (text.length * (GLYPH_W + 1) - 1) * scale : 0;
}

/** Draw `text` with its top-left at (x, y), on a padded light plate so it reads on any background. */
export function drawLabel(ctx: Ctx2D, text: string, x: number, y: number, scale: number, ink = "#1c2433"): void {
  const w = textWidth(text, scale);
  const h = GLYPH_H * scale;
  const pad = scale;
  ctx.save();
  ctx.globalAlpha = 0.78;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(Math.round(x - pad), Math.round(y - pad), w + pad * 2, h + pad * 2);
  ctx.restore();
  drawText(ctx, text, x, y, scale, ink);
}

/** Draw `text` with its top-left at (x, y), with nothing behind it. */
export function drawText(ctx: Ctx2D, text: string, x: number, y: number, scale: number, ink: string): void {
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.fillStyle = ink;
  let cx = x;
  for (const ch of text) {
    const g = GLYPHS[ch];
    if (g) {
      for (let row = 0; row < GLYPH_H; row++) {
        for (let col = 0; col < GLYPH_W; col++) {
          if (g[row][col] === "#") ctx.fillRect(Math.round(cx + col * scale), Math.round(y + row * scale), scale, scale);
        }
      }
    }
    cx += (GLYPH_W + 1) * scale;
  }
  ctx.restore();
}
