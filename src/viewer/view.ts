// A closer look at the sheet: zooming, panning and following the pen. Only the person's view
// moves; the drawing never knows. The arithmetic comes first, as plain functions. The class
// below turns wheels, fingers and buttons into views, and Stage puts them on screen.

import type { Stage } from "./stage.js";

/** Where the sheet sits in its area: a point (x, y) on the sheet shows at (x·scale + view.x, y·scale + view.y). */
export interface View {
  scale: number;
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

/** Room left free around the sheet, in screen px. */
export interface Pad {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface Point {
  x: number;
  y: number;
}

/** The closest look: one canvas pixel over this many screen pixels. */
export const MAX_SCALE = 6;
/** A small sheet on a big screen isn't blown up further than this to fill it. */
const MAX_FIT = 1.6;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** The whole sheet, as large as fits, in the middle of what the padding leaves. */
export function fitView(area: Size, sheet: Size, pad: Pad): View {
  const w = Math.max(40, area.width - pad.left - pad.right);
  const h = Math.max(40, area.height - pad.top - pad.bottom);
  const scale = Math.min(w / sheet.width, h / sheet.height, MAX_FIT);
  // whole pixels, so the sheet's edges and its 1:1 pixels stay crisp
  return { scale, x: Math.round(pad.left + (w - sheet.width * scale) / 2), y: Math.round(pad.top + (h - sheet.height * scale) / 2) };
}

/** Keep the sheet on the desk: centered along a side it doesn't fill, and never pulled away from an edge it does. */
export function clampView(v: View, area: Size, sheet: Size, pad: Pad): View {
  const axis = (at: number, room: number, before: number, after: number, length: number) => {
    const free = room - before - after - length;
    return free >= 0 ? before + free / 2 : clamp(at, before + free, before);
  };
  return {
    scale: v.scale,
    x: axis(v.x, area.width, pad.left, pad.right, sheet.width * v.scale),
    y: axis(v.y, area.height, pad.top, pad.bottom, sheet.height * v.scale),
  };
}

/** The same view at another scale, with whatever is under `p` (in the area) staying under it. */
export function zoomAt(v: View, scale: number, p: Point): View {
  const k = scale / v.scale;
  return { scale, x: p.x - (p.x - v.x) * k, y: p.y - (p.y - v.y) * k };
}

/** The same look in an area that changed size: what was in the middle stays in the middle. */
export function recenter(v: View, before: Size, after: Size): View {
  return { ...v, x: v.x + (after.width - before.width) / 2, y: v.y + (after.height - before.height) / 2 };
}

/** How much one wheel event zooms. Pinches on a trackpad arrive as small wheel steps with Ctrl held. */
export function wheelFactor(e: { deltaY: number; deltaMode: number; ctrlKey: boolean }): number {
  const px = e.deltaY * (e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? 400 : 1);
  return Math.exp(-clamp(px, -240, 240) * (e.ctrlKey ? 0.01 : 0.0018));
}

/** The middle of the area, as a share of it, in which the pen may roam before the view moves. */
const CALM = 0.44;

/**
 * One step of following the pen: the view glides, like a camera on a well-damped arm, until
 * the pen is back in the calm middle. `vel` is the view's speed in px/s and carries over
 * from step to step; the further the pen gets away, the more eagerly the view goes after it.
 */
export function followStep(v: View, vel: Point, pen: Point, area: Size, sheet: Size, pad: Pad, dt: number): { view: View; vel: Point } {
  const axis = (at: number, speed: number, penAt: number, room: number) => {
    const slack = (room * CALM) / 2;
    const off = penAt - room / 2;
    const excess = off - clamp(off, -slack, slack);
    const eager = 4.5 + 5.5 * Math.min(1, Math.abs(excess) / (room / 2));
    // a critically damped spring, solved exactly, so it is stable at any frame rate
    const push = (speed + eager * excess) * dt;
    const decay = Math.exp(-eager * dt);
    return { at: at - excess + (excess + push) * decay, speed: (speed - eager * push) * decay };
  };
  const x = axis(v.x, vel.x, pen.x * v.scale + v.x, area.width);
  const y = axis(v.y, vel.y, pen.y * v.scale + v.y, area.height);
  const view = clampView({ scale: v.scale, x: x.at, y: y.at }, area, sheet, pad);
  // against an edge of the sheet the view has stopped, so it has no speed left to spend
  return { view, vel: { x: view.x === x.at ? x.speed : 0, y: view.y === y.at ? y.speed : 0 } };
}

// ---------------------------------------------------------------- hands on

/** Seconds in which a zoom covers most of the way. */
const GLIDE = 0.06;

/** Lets a person zoom and pan one stage. */
export class Viewport {
  following = false;
  private goal: { scale: number; at: Point } | null = null;
  private vel: Point = { x: 0, y: 0 };
  private fingers = new Map<number, Point>();
  private frame = 0;
  private last = 0;
  private readonly calm = matchMedia("(prefers-reduced-motion: reduce)");

  constructor(
    private readonly stage: Stage,
    /** something the controls show has changed: the scale, or whether the view follows the pen */
    private readonly changed: () => void,
  ) {
    const { area } = stage;
    area.style.touchAction = "none";
    area.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
    area.addEventListener("pointerdown", (e) => this.onDown(e));
    area.addEventListener("pointermove", (e) => this.onMove(e));
    for (const type of ["pointerup", "pointercancel"] as const) area.addEventListener(type, (e) => this.onUp(e));
    area.addEventListener("dblclick", (e) => {
      if (!this.onSheet(e)) return;
      if (this.stage.fitted) this.zoomTo(Math.max(2, this.stage.view.scale * 2.5), this.at(e));
      else this.fit();
    });
    stage.onview = () => {
      if (stage.fitted) this.following = false;
      area.classList.toggle("zoomed", !stage.fitted);
      this.changed();
    };
  }

  /** Zoom by a factor about a point of the area, or about its middle. */
  zoomBy(factor: number, at?: Point): void {
    this.zoomTo((this.goal?.scale ?? this.stage.view.scale) * factor, at);
  }

  /** Back to the whole sheet. */
  fit(): void {
    this.zoomTo(0);
  }

  /** Slide the view by hand. False if the whole sheet is in view already. */
  slide(dx: number, dy: number): boolean {
    if (this.stage.fitted) return false;
    this.pan(dx, dy);
    this.changed();
    return true;
  }

  /** Keep the pen in view while zoomed in. Turned on at a distance, it steps closer first. */
  follow(on: boolean): void {
    this.following = on;
    this.vel = { x: 0, y: 0 };
    if (on && this.stage.fitted) {
      const { view, pen } = this.stage;
      this.zoomTo(Math.max(1.5, view.scale * 2.2), { x: pen.x * view.scale + view.x, y: pen.y * view.scale + view.y });
    }
    this.changed();
    this.run();
  }

  private zoomTo(scale: number, at?: Point): void {
    const { area, fitScale } = this.stage;
    this.goal = { scale: clamp(scale, fitScale, Math.max(MAX_SCALE, fitScale)), at: at ?? { x: area.clientWidth / 2, y: area.clientHeight / 2 } };
    this.run();
  }

  private run(): void {
    if (this.frame) return;
    this.last = performance.now();
    this.frame = requestAnimationFrame((now) => this.tick(now));
  }

  private tick(now: number): void {
    this.frame = 0;
    const dt = clamp((now - this.last) / 1000, 0.001, 0.05);
    this.last = now;
    const { stage, goal } = this;
    if (goal) {
      const from = stage.view.scale;
      const left = Math.log(goal.scale / from);
      const done = this.calm.matches || Math.abs(left) < 0.002;
      stage.look(zoomAt(stage.view, done ? goal.scale : from * Math.exp(left * (1 - Math.exp(-dt / GLIDE))), goal.at));
      if (done) this.goal = null;
    }
    if (this.following && !stage.fitted) {
      const { spec, area, pad, pen } = stage;
      const step = followStep(stage.view, this.vel, pen, { width: area.clientWidth, height: area.clientHeight }, spec, pad, dt);
      this.vel = step.vel;
      stage.look(step.view);
    }
    if (this.goal || this.following) this.frame = requestAnimationFrame((t) => this.tick(t));
  }

  /** Whether an event is about the sheet or the desk, and not a button lying on them. */
  private onSheet(e: Event): boolean {
    const t = e.target as Node;
    return t === this.stage.area || this.stage.frame.contains(t);
  }

  /** Where an event happened, in the area. */
  private at(e: MouseEvent): Point {
    const box = this.stage.area.getBoundingClientRect();
    return { x: e.clientX - box.left, y: e.clientY - box.top };
  }

  private onWheel(e: WheelEvent): void {
    if (!this.onSheet(e)) return;
    e.preventDefault();
    // sideways on a trackpad or a tilting wheel: slide along
    if (!e.ctrlKey && Math.abs(e.deltaX) > Math.abs(e.deltaY)) return this.pan(-e.deltaX, 0);
    this.zoomBy(wheelFactor(e), this.at(e));
  }

  private onDown(e: PointerEvent): void {
    if ((e.pointerType === "mouse" && e.button !== 0) || !this.onSheet(e) || this.fingers.size === 2) return;
    this.fingers.set(e.pointerId, this.at(e));
    this.goal = null;
    if (!this.stage.fitted || this.fingers.size === 2) {
      for (const id of this.fingers.keys()) this.stage.area.setPointerCapture(id);
      this.stage.area.classList.add("grabbing");
    }
  }

  private onMove(e: PointerEvent): void {
    const from = this.fingers.get(e.pointerId);
    if (!from) return;
    if (!e.buttons) return this.onUp(e); // it was let go where we couldn't see it
    const to = this.at(e);
    this.fingers.set(e.pointerId, to);
    const other = [...this.fingers].find(([id]) => id !== e.pointerId)?.[1];
    if (!other) return this.pan(to.x - from.x, to.y - from.y);
    // two fingers: the sheet sticks to both
    const spread = (a: Point) => Math.max(8, Math.hypot(a.x - other.x, a.y - other.y));
    const mid = (a: Point): Point => ({ x: (a.x + other.x) / 2, y: (a.y + other.y) / 2 });
    const { stage } = this;
    const scale = clamp((stage.view.scale * spread(to)) / spread(from), stage.fitScale, MAX_SCALE);
    const v = zoomAt(stage.view, scale, mid(from));
    stage.look({ scale, x: v.x + mid(to).x - mid(from).x, y: v.y + mid(to).y - mid(from).y });
  }

  private onUp(e: PointerEvent): void {
    this.fingers.delete(e.pointerId);
    if (!this.fingers.size) this.stage.area.classList.remove("grabbing");
  }

  /** Slide the view. Doing it by hand means looking elsewhere, so the view stops following the pen. */
  private pan(dx: number, dy: number): void {
    const { stage } = this;
    if (stage.fitted || (!dx && !dy)) return;
    this.following = false;
    stage.look({ ...stage.view, x: stage.view.x + dx, y: stage.view.y + dy });
  }
}
