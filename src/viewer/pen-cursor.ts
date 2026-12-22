// The pen you see moving over the sheet. Each tool looks a little like itself: a yellow
// pencil, a brush with its ferrule, a stick of charcoal. The tip marks the exact spot, and a
// tip too wide to be drawn as one is an outline, so what is being painted stays in view.

import { BRUSH_PRESETS } from "../shared/brushes.js";
import type { PenState } from "../shared/protocol.js";

/** How a tool looks from the side: its barrel, and what holds the tip. */
interface Look {
  /** barrel color and width */
  barrel: string;
  width: number;
  length: number;
  /** the piece between barrel and tip: wood, a ferrule, a collar */
  collar?: string;
  /** how far the point tapers, in px; 0 for a blunt stick that is its own tip */
  taper: number;
}

const STICK: Omit<Look, "barrel"> = { width: 9, length: 34, taper: 0 };
const BRUSH: Look = { barrel: "#8a4b2d", width: 6, length: 58, collar: "#c9c5bc", taper: 13 };

const LOOKS: Record<string, Look> = {
  pencil: { barrel: "#d9a02f", width: 7, length: 52, collar: "#e6cba0", taper: 12 },
  ink: { barrel: "#232936", width: 7, length: 52, collar: "#c8a75a", taper: 13 },
  marker: { barrel: "#eceae4", width: 11, length: 46, collar: "#3a3f4a", taper: 8 },
  charcoal: { ...STICK, barrel: "#2b2a2c", width: 8 },
  pastel: { ...STICK, barrel: "" },
  crayon: { ...STICK, barrel: "" },
  eraser: { ...STICK, barrel: "#f0b3c0", width: 12, length: 28 },
  smudge: { barrel: "#efe6d6", width: 9, length: 44, collar: "#d8c9ae", taper: 14 },
};

/** Tips wider than this on screen are drawn as an outline. */
const RING_FROM = 7;

/**
 * Draw the pen at (x, y) in screen px. `scale` turns canvas px into screen px, `heading` is
 * the way it last moved, in radians.
 */
export function drawPen(c: CanvasRenderingContext2D, pen: PenState, x: number, y: number, scale: number, heading: number): void {
  const tip = (pen.size / 2) * scale;
  const eraser = pen.brush === "eraser";
  const look = LOOKS[pen.brush] ?? BRUSH;
  const color = eraser ? "#f0b3c0" : pen.color;
  const lift = pen.down ? 0 : 6;
  c.save();
  if (tip > RING_FROM) drawTipOutline(c, pen, x, y, tip, heading);

  // leaning up and to the right, the way a right hand holds it, with a shadow when it hovers
  c.lineCap = "butt";
  c.lineJoin = "round";
  if (!pen.down) {
    c.fillStyle = "rgba(0,0,0,0.16)";
    c.beginPath();
    c.ellipse(x + 3, y + 3, 5, 3, 0, 0, Math.PI * 2);
    c.fill();
  }
  c.translate(x + lift, y - lift);
  c.rotate(Math.PI / 4);
  // from here on the tip is at (0, 0) and the barrel goes up along -y
  const half = look.width / 2;
  const neck = look.taper;
  const shape = new Path2D();
  shape.moveTo(-half, -neck);
  shape.lineTo(-half, -neck - look.length + 3);
  shape.quadraticCurveTo(-half, -neck - look.length, -half + 3, -neck - look.length);
  shape.lineTo(half - 3, -neck - look.length);
  shape.quadraticCurveTo(half, -neck - look.length, half, -neck - look.length + 3);
  shape.lineTo(half, -neck);
  const point = new Path2D();
  if (neck) {
    point.moveTo(-half, -neck);
    point.lineTo(0, 0);
    point.lineTo(half, -neck);
    point.closePath();
  }
  // a light edge keeps it readable on dark paint, a dark one on white paper
  c.strokeStyle = "rgba(255,255,255,0.85)";
  c.lineWidth = 3.5;
  c.stroke(shape);
  if (neck) c.stroke(point);
  c.strokeStyle = "rgba(20,24,32,0.6)";
  c.lineWidth = 1.5;
  c.stroke(shape);
  if (neck) c.stroke(point);
  c.fillStyle = look.barrel || color;
  c.fill(shape);
  c.fillStyle = "rgba(255,255,255,0.22)";
  c.fillRect(-half + 1.2, -neck - look.length + 2, half * 0.55, look.length - 3);
  if (neck) {
    c.fillStyle = look.collar ?? look.barrel;
    c.fill(point);
    c.save();
    c.clip(point);
    c.fillStyle = color;
    c.fillRect(-half, -neck * 0.52, look.width, neck);
    c.restore();
  }
  c.restore();
}

/** The real width of a wide tip: a ring, or for the flat brush the edge it lays down. */
function drawTipOutline(c: CanvasRenderingContext2D, pen: PenState, x: number, y: number, tip: number, heading: number): void {
  const outline = new Path2D();
  if (BRUSH_PRESETS[pen.brush]?.tip === "flat") {
    const across = heading + Math.PI / 2;
    const dx = Math.cos(across) * tip;
    const dy = Math.sin(across) * tip;
    outline.moveTo(x - dx, y - dy);
    outline.lineTo(x + dx, y + dy);
  } else {
    outline.ellipse(x, y, tip, tip, 0, 0, Math.PI * 2);
  }
  const alpha = c.globalAlpha;
  c.globalAlpha = alpha * (pen.down ? 1 : 0.6);
  c.strokeStyle = "rgba(255,255,255,0.8)";
  c.lineWidth = 3.5;
  c.stroke(outline);
  c.strokeStyle = "rgba(20,24,32,0.7)";
  c.lineWidth = 1.25;
  c.stroke(outline);
  c.globalAlpha = alpha;
}
