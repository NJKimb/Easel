// The scrub bar: a slider you can click and drag, with a lane for each recording that shows
// what happened when. The gray silhouette is how busy the pen was; the marks under it are
// looks (amber), messages from the person (blue) and the signature (green).
//
// It works in fractions of its width (0..1); its owner turns those into times.

import { el } from "./dom.js";
import { density, type TickKind, type Timeline } from "./timeline.js";

export interface Lane {
  timeline: Timeline;
  /** how much of the bar's width this recording takes, 0..1 */
  span: number;
}

/** What the tooltip says. */
export interface Tip {
  head: string;
  text?: string;
  kind?: TickKind;
}

export interface ScrubberOptions {
  label: string;
  seek(u: number): void;
  /** the person took hold of the bar, or let go */
  grab?(): void;
  release?(): void;
  /** what was going on at `u` in a lane; `reach` is a few pixels' worth of `u` */
  describe(u: number, lane: number, reach: number): Tip;
}

const SVG = "http://www.w3.org/2000/svg";
const SLICES = 180;

export class Scrubber {
  private readonly lanes = el("div", "scrub-lanes");
  private readonly head = el("div", "scrub-head");
  private readonly tip = el("div", "scrub-tip hidden");
  private held = false;

  constructor(
    readonly el: HTMLElement,
    private readonly on: ScrubberOptions,
  ) {
    el.classList.add("scrub");
    el.tabIndex = 0;
    for (const [k, v] of Object.entries({ role: "slider", "aria-label": on.label, "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": "0" })) el.setAttribute(k, v);
    this.tip.setAttribute("aria-hidden", "true"); // the slider says the same in aria-valuetext
    el.replaceChildren(this.lanes, this.head, this.tip);
    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault(); // no text selection while dragging
      el.focus({ preventScroll: true });
      el.setPointerCapture(e.pointerId);
      this.held = true;
      el.classList.add("held");
      on.grab?.();
      on.seek(this.at(e.clientX));
    });
    el.addEventListener("pointermove", (e) => {
      if (this.held) on.seek(this.at(e.clientX));
      this.showTip(e);
    });
    const letGo = () => {
      if (!this.held) return;
      this.held = false;
      el.classList.remove("held");
      on.release?.();
    };
    el.addEventListener("pointerup", letGo);
    el.addEventListener("pointercancel", letGo);
    el.addEventListener("pointerleave", () => this.tip.classList.add("hidden"));
  }

  setLanes(lanes: Lane[]): void {
    this.lanes.replaceChildren(...lanes.map((l) => lane(l)));
  }

  /** Move the handle. `text` is the moment in words, for screen readers. */
  set(u: number, text: string): void {
    this.el.style.setProperty("--at", `${(u * 100).toFixed(3)}%`);
    this.el.setAttribute("aria-valuenow", String(Math.round(u * 100)));
    this.el.setAttribute("aria-valuetext", text);
  }

  private at(x: number): number {
    const r = this.lanes.getBoundingClientRect();
    return Math.max(0, Math.min(1, (x - r.left) / Math.max(1, r.width)));
  }

  private showTip(e: PointerEvent): void {
    const box = this.lanes.getBoundingClientRect();
    const rows = [...this.lanes.children];
    const row = rows.findIndex((r) => e.clientY < r.getBoundingClientRect().bottom);
    const u = this.at(e.clientX);
    const tip = this.on.describe(u, row < 0 ? rows.length - 1 : row, 6 / Math.max(1, box.width));
    this.tip.replaceChildren(el("b", "", tip.head), ...(tip.text ? [el("span", tip.kind ?? "", tip.text)] : []));
    this.tip.classList.remove("hidden");
    // centered on the pointer, but kept on the page
    const half = this.tip.offsetWidth / 2;
    const x = Math.max(half + 8, Math.min(window.innerWidth - half - 8, box.left + u * box.width));
    this.tip.style.left = `${x - this.el.getBoundingClientRect().left}px`;
  }
}

function lane({ timeline, span }: Lane): HTMLElement {
  const row = el("div", "lane");
  row.style.width = `${span * 100}%`;
  row.style.setProperty("--span", String(span));
  const shape = silhouette(density(timeline.steps, timeline.duration, SLICES));
  // the same silhouette twice: gray for what is to come, and in ink, cut off at the handle, for what has been
  for (const name of ["ahead", "behind"]) {
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("viewBox", `0 0 ${SLICES} 1`);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", name);
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", shape);
    path.setAttribute("fill", "currentColor");
    svg.append(path);
    row.append(svg);
  }
  for (const t of timeline.ticks) {
    const tick = el("i", `tick ${t.kind}`);
    tick.style.left = `${(t.t / Math.max(1, timeline.duration)) * 100}%`;
    row.append(tick);
  }
  return row;
}

/** The outline of the busy-ness curve, standing on the bottom edge, one unit wide per slice. */
function silhouette(heights: number[]): string {
  const y = (h: number) => (1 - h).toFixed(3);
  const top = heights.map((h, i) => `L${i} ${y(h)}L${i + 1} ${y(h)}`).join("");
  return `M0 1${top}L${heights.length} 1Z`;
}
