// The Hand: turns a few waypoints into the motion of a real pen.
//
//  1. Waypoints are split into "movements" wherever the path turns sharply. A person
//     drawing a corner stops and changes direction; a person drawing a curve does not.
//  2. Each movement is a centripetal Catmull-Rom spline through its waypoints, so the
//     line passes through every point the model gave, without loops or overshoot.
//  3. Each movement is timed with a minimum-jerk profile: the pen accelerates smoothly,
//     peaks mid-movement and decelerates into the next corner.
//  4. A seeded, slow wobble perpendicular to the path stands in for hand tremor.
//  5. Pressure ramps in, tapers out, lightens at speed and swells a little as the hand
//     leans into the line, unless the model gave it.
//
// A steady stroke is drawn along a ruler or a template: the same motion, without the tremor,
// the drift or the swell.

import { Rng, wobble } from "./rng.js";
import type { Pace, Sample, TaperMode } from "./types.js";

export interface Waypoint {
  x: number;
  y: number;
  /** optional pressure 0..1 */
  p?: number;
  /** the pen stops and turns here, however gentle the turn (SVG path corners) */
  corner?: boolean;
}

export interface EllipseGesture {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  /** degrees, clockwise on screen */
  rotation?: number;
  direction?: "cw" | "ccw";
}

export interface ArcGesture {
  cx: number;
  cy: number;
  r: number;
  ry?: number;
  /** degrees: 0 = right, 90 = down, 180 = left, 270 = up */
  from: number;
  to: number;
  rotation?: number;
}

/** Average pen speed while drawing, px per second at 1x. */
export const PACE_SPEED: Record<Pace, number> = { slow: 600, normal: 1200, quick: 2000 };
const TREMOR_AMP: Record<Pace, number> = { slow: 0.22, normal: 0.38, quick: 0.6 };
/** Pen-up travel speed between strokes, px per second at 1x. */
export const HOVER_SPEED = 2600;

const CORNER_DEGREES = 55;
const SAMPLE_STEP = 1.25;
const CORNER_DWELL_MS = 28;
const MIN_MOVEMENT_MS = 70;

interface PathPoint {
  x: number;
  y: number;
  /** interpolated waypoint pressure, if any */
  wp?: number;
  /** arc length within its movement */
  s: number;
}

/**
 * `steady` is a line along a ruler or template (and for tips whose straight edges a tremor would
 * tilt). `size` is the width of the tip: a broad one needs a longer run to taper.
 */
export function strokeSamples(input: Waypoint[], pace: Pace, seed: number, taper: TaperMode = "both", steady = false, size = 0): Sample[] {
  const pts = dedupe(input);
  if (pts.length === 0) return [];
  if (pts.length === 1) return dot(pts[0], seed, steady);

  const explicitPressure = pts.some((p) => p.p !== undefined);
  if (explicitPressure) fillPressure(pts);

  const movements = splitAtCorners(pts);
  const speed = PACE_SPEED[pace];
  const out: Sample[] = [];
  let clock = 0;

  movements.forEach((run, mi) => {
    const path = splinePath(run);
    const length = path[path.length - 1].s;
    const duration = Math.max(MIN_MOVEMENT_MS, (length / speed) * 1000);
    if (mi > 0) clock += CORNER_DWELL_MS;
    path.forEach((pt, i) => {
      if (mi > 0 && i === 0) return; // the corner point already ended the previous movement
      const tau = minJerkInverse(length > 0 ? pt.s / length : 1);
      out.push({ x: pt.x, y: pt.y, p: pt.wp ?? 0, t: clock + tau * duration });
    });
    clock += duration;
  });

  if (!steady) applyTremor(out, TREMOR_AMP[pace], seed);
  if (explicitPressure) {
    for (const s of out) s.p = clamp(s.p, 0.03, 1);
  } else {
    applyNaturalPressure(out, speed, seed, taper, steady, size);
  }
  return out;
}

/** Duration of a stroke at 1x, in ms. */
export function strokeDuration(samples: Sample[]): number {
  return samples.length ? samples[samples.length - 1].t : 0;
}

/** How long the pen takes to hover from a to b at 1x, in ms. */
export function hoverDuration(ax: number, ay: number, bx: number, by: number): number {
  const d = Math.hypot(bx - ax, by - ay);
  if (d < 0.5) return 0;
  return Math.max(90, (d / HOVER_SPEED) * 1000);
}

/** Pen position while hovering, at time t of a hover that lasts `duration`. */
export function hoverPosition(ax: number, ay: number, bx: number, by: number, t: number, duration: number) {
  const u = duration <= 0 ? 1 : minJerk(clamp(t / duration, 0, 1));
  return { x: ax + (bx - ax) * u, y: ay + (by - ay) * u };
}

// ---------------------------------------------------------------- shape gestures

/**
 * A hand-drawn ellipse: one continuous loop that starts near the top-left and slightly overshoots
 * its start. Drawn along a template (`steady`), it is exact and ends where it began.
 */
export function ellipseWaypoints(g: EllipseGesture, seed: number, steady = false): Waypoint[] {
  const rng = new Rng(seed ^ 0x2c1b3c6d);
  const rx = Math.max(1, g.rx);
  const ry = Math.max(1, g.ry);
  const perimeter = Math.PI * (3 * (rx + ry) - Math.sqrt((3 * rx + ry) * (rx + 3 * ry)));
  const n = steady ? clamp(Math.ceil(perimeter / 8), 32, 240) : clamp(Math.ceil(perimeter / 20), 14, 72);
  const dir = g.direction === "cw" ? 1 : -1;
  const start = deg(rng.range(-160, -100));
  const sweep = deg(360 + (steady ? 0 : rng.range(5, 14)));
  const rot = deg(g.rotation ?? 0);
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  const pts: Waypoint[] = [];
  for (let i = 0; i <= n; i++) {
    const u = i / n;
    const a = start + dir * sweep * u;
    // the radius drifts a little, most noticeably where the loop closes
    const drift = steady ? 1 : 1 + 0.012 * wobble(u * 3.2, seed) + 0.018 * u * u * (rng.next() - 0.5);
    const ex = Math.cos(a) * rx * drift;
    const ey = Math.sin(a) * ry * drift;
    pts.push({ x: g.cx + ex * cos - ey * sin, y: g.cy + ex * sin + ey * cos });
  }
  return pts;
}

/** A hand-drawn arc from `from` to `to` degrees (0 = right, 90 = down), the short or long way as given. */
export function arcWaypoints(g: ArcGesture, seed: number, steady = false): Waypoint[] {
  const rx = Math.max(1, g.r);
  const ry = Math.max(1, g.ry ?? g.r);
  const sweepDeg = g.to - g.from;
  const approxLen = (Math.abs(sweepDeg) / 360) * Math.PI * (rx + ry);
  const n = steady ? clamp(Math.ceil(approxLen / 8), 8, 240) : clamp(Math.ceil(approxLen / 20), 3, 64);
  const rot = deg(g.rotation ?? 0);
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  const pts: Waypoint[] = [];
  for (let i = 0; i <= n; i++) {
    const u = i / n;
    const a = deg(g.from + sweepDeg * u);
    const drift = steady ? 1 : 1 + 0.01 * wobble(u * 2.5, seed);
    const ex = Math.cos(a) * rx * drift;
    const ey = Math.sin(a) * ry * drift;
    pts.push({ x: g.cx + ex * cos - ey * sin, y: g.cy + ex * sin + ey * cos });
  }
  return pts;
}

// ---------------------------------------------------------------- internals

function dedupe(input: Waypoint[]): Waypoint[] {
  const out: Waypoint[] = [];
  for (const p of input) {
    const last = out[out.length - 1];
    if (last && Math.hypot(p.x - last.x, p.y - last.y) < 0.3) {
      if (p.p !== undefined) last.p = p.p;
      if (p.corner) last.corner = true;
      continue;
    }
    out.push({ x: p.x, y: p.y, p: p.p, corner: p.corner });
  }
  return out;
}

/** Waypoints without a pressure take the nearest given values, interpolated by index. */
function fillPressure(pts: Waypoint[]): void {
  const known = pts.map((p, i) => (p.p !== undefined ? i : -1)).filter((i) => i >= 0);
  for (let i = 0; i < pts.length; i++) {
    if (pts[i].p !== undefined) continue;
    const before = known.filter((k) => k < i).pop();
    const after = known.find((k) => k > i);
    if (before === undefined) pts[i].p = pts[after!].p;
    else if (after === undefined) pts[i].p = pts[before].p;
    else {
      const u = (i - before) / (after - before);
      pts[i].p = pts[before].p! + (pts[after].p! - pts[before].p!) * u;
    }
  }
}

function dot(p: Waypoint, seed: number, steady: boolean): Sample[] {
  const rng = new Rng(seed);
  const out: Sample[] = [];
  const steps = 6;
  for (let i = 0; i <= steps; i++) {
    const u = i / steps;
    const a = rng.range(0, Math.PI * 2);
    const r = steady ? 0 : 0.35 * Math.sin(u * Math.PI);
    const pressure = p.p ?? 0.55 + 0.35 * Math.sin(u * Math.PI);
    out.push({ x: p.x + Math.cos(a) * r, y: p.y + Math.sin(a) * r, p: pressure, t: u * 60 });
  }
  return out;
}

function splitAtCorners(pts: Waypoint[]): Waypoint[][] {
  const runs: Waypoint[][] = [];
  let current: Waypoint[] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    current.push(pts[i]);
    if (i < pts.length - 1 && (pts[i].corner || turnDegrees(pts[i - 1], pts[i], pts[i + 1]) > CORNER_DEGREES)) {
      runs.push(current);
      current = [pts[i]];
    }
  }
  runs.push(current);
  return runs;
}

function turnDegrees(a: Waypoint, b: Waypoint, c: Waypoint): number {
  const a1 = Math.atan2(b.y - a.y, b.x - a.x);
  const a2 = Math.atan2(c.y - b.y, c.x - b.x);
  let d = Math.abs(a2 - a1);
  if (d > Math.PI) d = 2 * Math.PI - d;
  return (d * 180) / Math.PI;
}

/** Centripetal Catmull-Rom through the run, resampled to even arc-length steps with every waypoint kept. */
function splinePath(run: Waypoint[]): PathPoint[] {
  const n = run.length;
  const P = (i: number): Waypoint => {
    if (i < 0) return { x: 2 * run[0].x - run[1].x, y: 2 * run[0].y - run[1].y };
    if (i >= n) return { x: 2 * run[n - 1].x - run[n - 2].x, y: 2 * run[n - 1].y - run[n - 2].y };
    return run[i];
  };

  const out: PathPoint[] = [{ x: run[0].x, y: run[0].y, wp: run[0].p, s: 0 }];
  let sTotal = 0;

  for (let i = 0; i < n - 1; i++) {
    const p0 = P(i - 1);
    const p1 = P(i);
    const p2 = P(i + 1);
    const p3 = P(i + 2);
    // fine polyline of this segment
    const chord = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const fineSteps = Math.max(6, Math.ceil(chord / 0.5));
    const fine: { x: number; y: number; d: number }[] = [{ x: p1.x, y: p1.y, d: 0 }];
    let d = 0;
    for (let k = 1; k <= fineSteps; k++) {
      const q = catmullRom(p0, p1, p2, p3, k / fineSteps);
      const prev = fine[fine.length - 1];
      d += Math.hypot(q.x - prev.x, q.y - prev.y);
      fine.push({ x: q.x, y: q.y, d });
    }
    fine[fine.length - 1].x = p2.x;
    fine[fine.length - 1].y = p2.y;
    // even resampling; the segment's end (the next waypoint) is always included
    const segLen = d;
    const steps = Math.max(1, Math.ceil(segLen / SAMPLE_STEP));
    let j = 0;
    for (let k = 1; k <= steps; k++) {
      const target = (segLen * k) / steps;
      while (j < fine.length - 2 && fine[j + 1].d < target) j++;
      const a = fine[j];
      const b = fine[j + 1];
      const u = b.d > a.d ? (target - a.d) / (b.d - a.d) : 1;
      const x = k === steps ? p2.x : a.x + (b.x - a.x) * u;
      const y = k === steps ? p2.y : a.y + (b.y - a.y) * u;
      let wp: number | undefined;
      if (p1.p !== undefined && p2.p !== undefined) wp = p1.p + (p2.p - p1.p) * (k / steps);
      out.push({ x, y, wp, s: sTotal + target });
    }
    sTotal += segLen;
  }
  return out;
}

/** Barry–Goldman evaluation of a centripetal (alpha = 0.5) Catmull-Rom segment between p1 and p2. */
function catmullRom(p0: Waypoint, p1: Waypoint, p2: Waypoint, p3: Waypoint, u: number) {
  const knot = (a: Waypoint, b: Waypoint) => Math.max(1e-4, Math.pow(Math.hypot(b.x - a.x, b.y - a.y), 0.5));
  const t0 = 0;
  const t1 = t0 + knot(p0, p1);
  const t2 = t1 + knot(p1, p2);
  const t3 = t2 + knot(p2, p3);
  const t = t1 + (t2 - t1) * u;
  const lerp = (a: Waypoint, b: Waypoint, ta: number, tb: number) => {
    const w = (t - ta) / (tb - ta);
    return { x: a.x + (b.x - a.x) * w, y: a.y + (b.y - a.y) * w };
  };
  const a1 = lerp(p0, p1, t0, t1);
  const a2 = lerp(p1, p2, t1, t2);
  const a3 = lerp(p2, p3, t2, t3);
  const b1 = lerp(a1, a2, t0, t2);
  const b2 = lerp(a2, a3, t1, t3);
  return lerp(b1, b2, t1, t2);
}

/** Minimum-jerk position profile: fraction of the distance covered at fraction tau of the time. */
function minJerk(tau: number): number {
  return tau * tau * tau * (10 + tau * (-15 + 6 * tau));
}

/** Time fraction at which the pen has covered fraction f of a movement. */
function minJerkInverse(f: number): number {
  if (f <= 0) return 0;
  if (f >= 1) return 1;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (minJerk(mid) < f) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

function applyTremor(samples: Sample[], amp: number, seed: number): void {
  if (samples.length < 3) return;
  const cum: number[] = [0];
  for (let i = 1; i < samples.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(samples[i].x - samples[i - 1].x, samples[i].y - samples[i - 1].y));
  }
  const total = cum[cum.length - 1];
  const base = samples.map((s) => ({ x: s.x, y: s.y }));
  for (let i = 0; i < samples.length; i++) {
    const a = base[Math.max(0, i - 1)];
    const b = base[Math.min(samples.length - 1, i + 1)];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 1e-6) continue;
    const nx = -(b.y - a.y) / len;
    const ny = (b.x - a.x) / len;
    const fade = smoothstep(Math.min(cum[i], total - cum[i]) / 4);
    const off = amp * wobble(cum[i] / 38, seed) * fade;
    samples[i].x += nx * off;
    samples[i].y += ny * off;
  }
}

function applyNaturalPressure(samples: Sample[], paceSpeed: number, seed: number, taper: TaperMode, steady: boolean, size: number): void {
  const cum: number[] = [0];
  for (let i = 1; i < samples.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(samples[i].x - samples[i - 1].x, samples[i].y - samples[i - 1].y));
  }
  const total = cum[cum.length - 1];
  const rampIn = Math.max(2, Math.min(total * 0.14, 20), Math.min(total * 0.3, size * 0.9));
  const rampOut = Math.max(2, Math.min(total * 0.2, 32), Math.min(total * 0.4, size * 1.2));
  const taperStart = taper === "both" || taper === "start";
  const taperEnd = taper === "both" || taper === "end";
  for (let i = 0; i < samples.length; i++) {
    const a = samples[Math.max(0, i - 1)];
    const b = samples[Math.min(samples.length - 1, i + 1)];
    const dt = b.t - a.t;
    const v = dt > 0 ? (Math.hypot(b.x - a.x, b.y - a.y) / dt) * 1000 : 0;
    const fin = taperStart ? 0.32 + 0.68 * smoothstep(cum[i] / rampIn) : 1;
    const fout = taperEnd ? 0.18 + 0.82 * smoothstep((total - cum[i]) / rampOut) : 1;
    if (steady) {
      samples[i].p = clamp(0.85 * fin * fout, 0.05, 1);
      continue;
    }
    const fspeed = 1 - 0.22 * clamp(v / (2 * paceSpeed), 0, 1);
    // the hand leans in and lets up over the length of a line, and pulls harder than it pushes
    const swell = taper === "none" ? 0 : 0.1 * wobble(cum[i] / 90, seed ^ 0x3c6ef372) + 0.05 * (Math.hypot(b.x - a.x, b.y - a.y) > 0 ? (b.y - a.y) / Math.hypot(b.x - a.x, b.y - a.y) : 0);
    const p = 0.92 * fin * fout * fspeed * (1 + swell) + 0.04 * wobble(cum[i] / 25, seed ^ 0x6a09e667);
    samples[i].p = clamp(p, 0.05, 1);
  }
}

function smoothstep(x: number): number {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function deg(d: number): number {
  return (d * Math.PI) / 180;
}
