// SVG path data → waypoints for one pen-down gesture.
//
// Models have read far more SVG than any drawing interface, so letting a stroke be
// written as a path ("M 100 200 C 150 100, 250 100, 300 200") plays to what they know.
// One path is still one stroke: a single subpath, played by the hand in real time.
//
// Supported: M L H V C S Q T A Z, absolute and relative, with implicit repeats.
// Curves are flattened into waypoints a few pixels apart; the motion model then draws
// a smooth line through them. Where two segments meet at an angle, the waypoint is
// marked as a corner, so straight segments stay straight and corners stay sharp, as the
// path says, rather than being smoothed the way loose waypoints are.

export interface PathPoint {
  x: number;
  y: number;
  /** two segments meet here at an angle */
  corner?: boolean;
}

export type PathResult = { ok: true; points: PathPoint[]; segments: number } | { ok: false; error: string };

/** Roughly how far apart flattened curve points are, in px. */
const STEP = 8;
/** Segments that meet at more than this turn make a corner. */
const JOIN_DEGREES = 20;
const MAX_POINTS = 2400;

const ARGS: Record<string, number> = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 };
const NUMBER = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;

export function flattenPath(d: string, maxSegments: number): PathResult {
  const src = d.trim();
  let pos = 0;
  const skip = () => {
    while (pos < src.length && /[\s,]/.test(src[pos]!)) pos++;
  };
  const readNumber = (): number | null => {
    skip();
    NUMBER.lastIndex = pos;
    const m = NUMBER.exec(src);
    if (!m) return null;
    pos = NUMBER.lastIndex;
    return Number(m[0]);
  };
  const readFlag = (): number | null => {
    skip();
    const c = src[pos];
    if (c !== "0" && c !== "1") return null;
    pos++;
    return c === "1" ? 1 : 0;
  };

  const points: PathPoint[] = [];
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;
  let lastCtrl: PathPoint | null = null; // reflected by S and T
  let lastCmd = "";
  let segments = 0;
  let begun = false;
  const joins: number[] = []; // index of each segment's end point

  const add = (px: number, py: number) => {
    const prev = points[points.length - 1];
    if (prev && Math.hypot(px - prev.x, py - prev.y) < 0.5) return;
    points.push({ x: px, y: py });
  };

  skip();
  if (!/^[Mm]/.test(src.slice(pos))) return { ok: false, error: `a path must start with M (move to the starting point), e.g. "M 100 200 L 300 200"` };

  while (true) {
    skip();
    if (pos >= src.length) break;
    let cmd = src[pos]!;
    if (/[A-Za-z]/.test(cmd)) {
      pos++;
      if (!(cmd.toLowerCase() in ARGS)) return { ok: false, error: `"${cmd}" is not a path command; use M, L, H, V, C, S, Q, T, A or Z` };
    } else {
      // numbers without a letter repeat the last command (after M, they mean L)
      if (!lastCmd || lastCmd.toLowerCase() === "z") return { ok: false, error: `unexpected "${src.slice(pos, pos + 12)}" in the path` };
      cmd = lastCmd === "M" ? "L" : lastCmd === "m" ? "l" : lastCmd;
    }
    const rel = cmd === cmd.toLowerCase();
    const c = cmd.toLowerCase();

    if (c === "z") {
      if (!begun) return { ok: false, error: "Z needs something to close" };
      flattenLine(add, x, y, startX, startY);
      x = startX;
      y = startY;
      lastCtrl = null;
      lastCmd = cmd;
      segments++;
      joins.push(points.length - 1);
      continue;
    }

    const args: number[] = [];
    for (let i = 0; i < ARGS[c]!; i++) {
      const v = c === "a" && (i === 3 || i === 4) ? readFlag() : readNumber();
      if (v === null) {
        const what = c === "a" && (i === 3 || i === 4) ? "a flag (0 or 1)" : "a number";
        return { ok: false, error: `${cmd} expects ${ARGS[c]} values; value ${i + 1} is not ${what}` };
      }
      args.push(v);
    }

    if (c === "m") {
      if (begun) return { ok: false, error: "one stroke is one pen-down gesture, so a path can have only one M: start a new stroke instead" };
      x = rel ? x + args[0]! : args[0]!;
      y = rel ? y + args[1]! : args[1]!;
      startX = x;
      startY = y;
      add(x, y);
      lastCtrl = null;
      lastCmd = cmd;
      continue;
    }

    begun = true;
    segments++;
    if (segments > maxSegments) return { ok: false, error: `a path stroke can have at most ${maxSegments} segments; split it into more strokes` };
    const ox = rel ? x : 0;
    const oy = rel ? y : 0;
    let ctrl: PathPoint | null = null;

    switch (c) {
      case "l":
        flattenLine(add, x, y, ox + args[0]!, oy + args[1]!);
        x = ox + args[0]!;
        y = oy + args[1]!;
        break;
      case "h":
        flattenLine(add, x, y, ox + args[0]!, y);
        x = ox + args[0]!;
        break;
      case "v":
        flattenLine(add, x, y, x, oy + args[0]!);
        y = oy + args[0]!;
        break;
      case "c":
      case "s": {
        let c1: PathPoint;
        let rest: number[];
        if (c === "c") {
          c1 = { x: ox + args[0]!, y: oy + args[1]! };
          rest = args.slice(2);
        } else {
          const prevCubic = /[cs]/i.test(lastCmd) && lastCtrl;
          c1 = prevCubic ? { x: 2 * x - lastCtrl!.x, y: 2 * y - lastCtrl!.y } : { x, y };
          rest = args;
        }
        const c2 = { x: ox + rest[0]!, y: oy + rest[1]! };
        const end = { x: ox + rest[2]!, y: oy + rest[3]! };
        flattenCubic(add, { x, y }, c1, c2, end);
        ctrl = c2;
        x = end.x;
        y = end.y;
        break;
      }
      case "q":
      case "t": {
        let q: PathPoint;
        let end: PathPoint;
        if (c === "q") {
          q = { x: ox + args[0]!, y: oy + args[1]! };
          end = { x: ox + args[2]!, y: oy + args[3]! };
        } else {
          const prevQuad = /[qt]/i.test(lastCmd) && lastCtrl;
          q = prevQuad ? { x: 2 * x - lastCtrl!.x, y: 2 * y - lastCtrl!.y } : { x, y };
          end = { x: ox + args[0]!, y: oy + args[1]! };
        }
        // a quadratic is a cubic with both handles two thirds of the way to its control point
        const c1 = { x: x + (2 / 3) * (q.x - x), y: y + (2 / 3) * (q.y - y) };
        const c2 = { x: end.x + (2 / 3) * (q.x - end.x), y: end.y + (2 / 3) * (q.y - end.y) };
        flattenCubic(add, { x, y }, c1, c2, end);
        ctrl = q;
        x = end.x;
        y = end.y;
        break;
      }
      case "a": {
        const [rx, ry, rot, large, sweep, ex, ey] = args as [number, number, number, number, number, number, number];
        const end = { x: ox + ex, y: oy + ey };
        flattenArc(add, { x, y }, end, rx, ry, rot, large === 1, sweep === 1);
        x = end.x;
        y = end.y;
        break;
      }
    }
    lastCtrl = ctrl;
    lastCmd = cmd;
    joins.push(points.length - 1);
    if (points.length > MAX_POINTS) return { ok: false, error: "that path is too long for one stroke; split it into several" };
  }

  if (!begun) return { ok: false, error: `a path needs at least one drawing command after M, e.g. "M 100 200 L 300 200"` };
  for (const p of points) if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return { ok: false, error: "the path has a value that is not a finite number" };
  for (const j of joins) {
    if (j <= 0 || j >= points.length - 1) continue;
    const a = points[j - 1]!;
    const b = points[j]!;
    const c = points[j + 1]!;
    let turn = Math.abs(Math.atan2(c.y - b.y, c.x - b.x) - Math.atan2(b.y - a.y, b.x - a.x));
    if (turn > Math.PI) turn = 2 * Math.PI - turn;
    if ((turn * 180) / Math.PI > JOIN_DEGREES) b.corner = true;
  }
  return { ok: true, points, segments };
}

type Add = (x: number, y: number) => void;

function flattenLine(add: Add, _x0: number, _y0: number, x1: number, y1: number): void {
  // straight runs only need their end; the hand keeps a corner sharp where it turns
  add(x1, y1);
}

function flattenCubic(add: Add, p0: PathPoint, p1: PathPoint, p2: PathPoint, p3: PathPoint): void {
  const hull = Math.hypot(p1.x - p0.x, p1.y - p0.y) + Math.hypot(p2.x - p1.x, p2.y - p1.y) + Math.hypot(p3.x - p2.x, p3.y - p2.y);
  const n = Math.max(2, Math.min(96, Math.ceil(hull / STEP)));
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    const u = 1 - t;
    const a = u * u * u;
    const b = 3 * u * u * t;
    const c = 3 * u * t * t;
    const d = t * t * t;
    add(a * p0.x + b * p1.x + c * p2.x + d * p3.x, a * p0.y + b * p1.y + c * p2.y + d * p3.y);
  }
}

/** SVG's endpoint arc, converted to a center and sweep, then walked in small steps. */
function flattenArc(add: Add, p0: PathPoint, p1: PathPoint, rxIn: number, ryIn: number, rotDeg: number, large: boolean, sweep: boolean): void {
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (rx < 1e-6 || ry < 1e-6 || (p0.x === p1.x && p0.y === p1.y)) {
    add(p1.x, p1.y);
    return;
  }
  const phi = (rotDeg * Math.PI) / 180;
  const cos = Math.cos(phi);
  const sin = Math.sin(phi);
  // move to a frame centered between the endpoints, aligned with the ellipse
  const hx = (p0.x - p1.x) / 2;
  const hy = (p0.y - p1.y) / 2;
  const x1 = cos * hx + sin * hy;
  const y1 = -sin * hx + cos * hy;
  // radii too small to reach: grow them just enough
  const reach = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
  if (reach > 1) {
    rx *= Math.sqrt(reach);
    ry *= Math.sqrt(reach);
  }
  const num = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1;
  const den = rx * rx * y1 * y1 + ry * ry * x1 * x1;
  const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, num / den));
  const cx1 = (k * rx * y1) / ry;
  const cy1 = (-k * ry * x1) / rx;
  const cx = cos * cx1 - sin * cy1 + (p0.x + p1.x) / 2;
  const cy = sin * cx1 + cos * cy1 + (p0.y + p1.y) / 2;
  const angle = (ux: number, uy: number, vx: number, vy: number) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const t0 = angle(1, 0, (x1 - cx1) / rx, (y1 - cy1) / ry);
  let dt = angle((x1 - cx1) / rx, (y1 - cy1) / ry, (-x1 - cx1) / rx, (-y1 - cy1) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  if (sweep && dt < 0) dt += 2 * Math.PI;
  const n = Math.max(2, Math.min(180, Math.ceil(Math.max((Math.abs(dt) * Math.max(rx, ry)) / STEP, Math.abs(dt) / (Math.PI / 18)))));
  for (let i = 1; i < n; i++) {
    const t = t0 + (dt * i) / n;
    add(cx + rx * Math.cos(t) * cos - ry * Math.sin(t) * sin, cy + rx * Math.cos(t) * sin + ry * Math.sin(t) * cos);
  }
  add(p1.x, p1.y); // land exactly on the endpoint
}
