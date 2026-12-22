// Plays a recording on a stage: any moment of a timeline, reached quickly from any other.
// The replay runs one of these, and comparing drawings runs several in step. The clock
// that moves them is a Transport.

import { brushesOf } from "../shared/generations.js";
import { Painter, Pictures } from "./painter.js";
import type { Stage } from "./stage.js";
import type { Timeline, WetStroke } from "./timeline.js";

/** Longest the page is held up by one step of a long jump, in ms. */
const SLICE = 30;
/** How many stored pictures to have ready ahead of the pen. */
const AHEAD = 3;

export interface PlaybackOptions {
  /** how many layer copies may be kept for jumping back; each takes about 3 MB */
  copies?: number;
  /** called when the server can't be reached for a picture, and again when it can */
  stalled?: () => void;
}

export class Playback {
  private readonly pictures: Pictures;
  private readonly painter: Painter;
  /** the stroke on the stage that hasn't dried, and how many of its samples are drawn */
  private wet: { stroke: WetStroke; count: number } | null = null;
  private wanted = 0;
  private shown = -1;
  private working: Promise<void> | null = null;
  private ended = false;

  constructor(
    readonly timeline: Timeline,
    readonly stage: Stage,
    { copies = 40, stalled }: PlaybackOptions = {},
  ) {
    this.pictures = new Pictures(undefined, stalled);
    stage.setup(timeline.meta.canvas, brushesOf(timeline.meta));
    this.painter = new Painter(timeline, stage.layers, this.pictures, copies);
  }

  /** Whether it waits for a picture that the server can't send right now. */
  get stalled(): boolean {
    return this.pictures.stalled;
  }

  /**
   * Show the drawing as it was at replay time `t`. True if it is on the stage now. False if
   * something must load first or the way there is long: it will appear by itself, or call
   * again; the latest `t` wins.
   */
  show(t: number): boolean {
    this.wanted = t;
    if (this.ended || this.working) return false;
    if (this.step()) return true;
    if (!this.working) this.working = this.catchUp().finally(() => (this.working = null));
    return false;
  }

  /** Like show(), and resolves once the stage is there (or at whatever later call asked for). */
  async seek(t: number): Promise<void> {
    this.show(t);
    while (this.working) await this.working;
  }

  private async catchUp(): Promise<void> {
    while (!this.ended && this.shown !== this.wanted) {
      await this.pictures.load(this.painter.needs(this.timeline.opsAt(this.wanted)));
      if (this.ended || this.step()) return;
      await new Promise((r) => setTimeout(r)); // let the page breathe, and a newer wish come in
    }
  }

  /** As far as it can be done right now. */
  private step(): boolean {
    const { timeline, stage, painter } = this;
    const t = this.wanted;
    if (t === this.shown) return true;
    const n = timeline.opsAt(t);
    if (painter.needs(n).some((url) => this.pictures.get(url) === undefined)) return false;
    const wet = timeline.wetAt(t);
    if (this.wet && (this.wet.stroke !== wet?.stroke || wet.count < this.wet.count)) this.lift();
    if (!painter.paint(n, SLICE)) return false;
    const paper = timeline.paperAt(t);
    if (paper !== stage.spec.paper) stage.setPaper(paper);
    if (wet) this.pour(wet);
    this.movePen(t);
    if (t > this.shown && t - this.shown < 400) this.ripple(this.shown, t);
    this.shown = t;
    this.prepare(n);
    return true;
  }

  /** Wet ink, stroke by stroke, exactly as in the live view. */
  private pour(wet: { stroke: WetStroke; count: number }): void {
    const { stage } = this;
    const { stroke, count } = wet;
    if (!this.wet) {
      const stencil = stroke.style.stencil;
      const png = stencil === undefined ? undefined : this.timeline.stencils.get(stencil);
      if (stencil !== undefined && png) stage.apply({ type: "stencil", id: stencil, png });
      stage.begin(stroke.id, stroke.style);
      this.wet = { stroke, count: 0 };
    }
    if (count > this.wet.count) stage.addSamples(stroke.id, stroke.samples.slice(this.wet.count, count));
    this.wet.count = count;
  }

  /** The wet stroke has dried (the painter has it) or was taken back. */
  private lift(): void {
    if (this.wet) this.stage.cancel(this.wet.stroke.id);
    this.wet = null;
  }

  private movePen(t: number): void {
    const { stage, timeline } = this;
    const { x, y, down, style } = timeline.penAt(t);
    stage.pen = { ...stage.pen, x, y, down, ...(style ? { brush: style.brush, color: style.color, size: style.size } : {}) };
    stage.penOut = timeline.penOutAt(t);
  }

  /** The rings where paint was poured since the last frame. */
  private ripple(from: number, to: number): void {
    for (const f of this.timeline.fillsBetween(from, to)) this.stage.ripple(f.x, f.y, f.color, f.rect);
  }

  /** Have the next stored pictures decoded before the pen gets to them. */
  private prepare(n: number): void {
    const { ops } = this.timeline;
    const urls: string[] = [];
    for (let i = n; i < ops.length && i < n + 60 && urls.length < AHEAD; i++) {
      const op = ops[i]!;
      if (op.kind === "picture" && this.pictures.get(op.url) === undefined) urls.push(op.url);
    }
    if (urls.length) void this.pictures.load(urls);
  }

  dispose(): void {
    this.ended = true;
    this.lift();
    this.painter.dispose();
    this.pictures.clear();
  }
}

/** The clock of a player: play, pause, and where it is. */
export class Transport {
  /** replay time, in ms */
  t = 0;
  playing = false;
  private frame = 0;
  private last = 0;
  /** still waiting for the stage to show `t` */
  private behind = false;

  constructor(
    readonly duration: number,
    private readonly on: {
      /** put `t` on the stage; false if it isn't there yet */
      show(t: number): boolean;
      speed(): number;
      /** the time or the state changed */
      change(): void;
    },
  ) {}

  /** Start the clock; from the beginning if it had run out. */
  play(): void {
    if (this.playing) return;
    if (this.t >= this.duration) this.t = 0;
    this.playing = true;
    this.last = performance.now();
    this.run();
    this.on.change();
  }

  pause(): void {
    if (!this.playing) return;
    this.playing = false;
    this.on.change();
  }

  toggle(): void {
    if (this.playing) this.pause();
    else this.play();
  }

  seek(t: number): void {
    this.t = Math.max(0, Math.min(this.duration, t));
    if (this.t >= this.duration) this.playing = false;
    this.behind = !this.on.show(this.t);
    this.run();
    this.on.change();
  }

  dispose(): void {
    this.playing = false;
    cancelAnimationFrame(this.frame);
    this.frame = -1;
  }

  /** Keep a frame coming for as long as there is anything to do. */
  private run(): void {
    if (this.frame === 0) this.frame = requestAnimationFrame(() => this.tick());
  }

  private tick(): void {
    this.frame = 0;
    const now = performance.now();
    // after a hidden tab or a stall, go on from where it was rather than leap ahead
    const passed = Math.min(100, now - this.last);
    this.last = now;
    if (this.playing && !this.behind && passed > 0) {
      this.t = Math.min(this.duration, this.t + passed * (this.on.speed() || Infinity));
    }
    this.behind = !this.on.show(this.t);
    if (this.playing && !this.behind && this.t >= this.duration) this.playing = false;
    if (this.playing || this.behind) this.run();
    this.on.change();
  }
}
