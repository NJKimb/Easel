// The PenDriver plays strokes on a real clock. The pen hovers to where the next stroke
// starts, touches down, and streams its samples to viewers as the clock reaches them.
// Only when the pen lifts is the stroke dried onto the official canvas.

import { hoverDuration, hoverPosition, strokeDuration } from "../shared/motion.js";
import { packSample, round2, unpackSample, type PackedSample, type Rect, type Sample, type StrokeMark, type StrokeStyle, type StrokeTarget } from "../shared/types.js";
import { StoppedError, type StencilCut, type StrokeEnds, type Studio } from "./studio.js";

const FRAME_MS = 16;

export interface StrokeDone {
  mark: StrokeMark;
  rect: Rect | null;
  /** where it started and ended, probed against the layer just before it dried */
  ends: StrokeEnds | null;
}

export interface QueuedStroke {
  id: number;
  done: Promise<StrokeDone>;
}

export class PenDriver {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly studio: Studio) {}

  /**
   * Queue one stroke. Strokes play strictly in the order they are queued. With a `mask` (from
   * cutMask, queued before it) the stroke stays inside; if there turns out to be no such area, it isn't drawn.
   */
  stroke(style: StrokeStyle, samples: Sample[], id = this.studio.allocId(), mask?: Promise<StencilCut>): QueuedStroke {
    // draw from exactly the numbers that viewers and the recording get, so that everyone ends up with the same marks
    const mark: StrokeMark = { kind: "stroke", id, style, samples: samples.map((s) => unpackSample(packSample(s))) };
    const done = this.enqueue(async () => {
      const cut = await mask;
      if (cut && !cut.ok) throw new Error("there is no closed area for this stroke to stay inside of");
      if (cut) mark.style = { ...style, stencil: cut.id };
      return this.play(mark);
    });
    return { id, done };
  }

  /** Cut a mask along the ink around `points` once everything queued so far has dried: that ink may still be on its way. */
  cutMask(points: readonly (readonly [number, number])[], layer: StrokeTarget): Promise<StencilCut> {
    return this.enqueue(async () => this.studio.cutStencil(points, layer));
  }

  /** Hover to a point and tap it (used before a fill). */
  tap(x: number, y: number, color: string): Promise<void> {
    return this.enqueue(async () => {
      await this.hover(x, y);
      const st = this.studio;
      st.pen = { ...st.pen, x, y, down: true, color };
      st.emit({ type: "pen", x, y, down: true });
      await this.animate(110, () => {});
      st.pen = { ...st.pen, down: false };
      st.emit({ type: "pen", x, y, down: false });
    });
  }

  /** Resolves once everything queued so far has played. */
  idle(): Promise<void> {
    return this.enqueue(async () => {});
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const { epoch } = this.studio;
    const start = () => {
      // what was queued for an earlier sheet never lands on this one
      if (this.studio.epoch !== epoch) throw new StoppedError();
      return job();
    };
    const run = this.queue.then(start, start);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async play(mark: StrokeMark): Promise<StrokeDone> {
    const st = this.studio;
    const { epoch } = st;
    const samples = mark.samples;
    if (!samples.length) return { mark, rect: null, ends: null };
    await this.hover(samples[0].x, samples[0].y);

    const { brush, color, size } = mark.style;
    if (mark.style.stencil !== undefined) st.showStencil(mark.style.stencil);
    st.pen = { x: samples[0].x, y: samples[0].y, down: true, brush, color, size };
    st.active = { id: mark.id, style: mark.style, samples: [] };
    st.emit({ type: "stroke_begin", id: mark.id, style: mark.style });

    let next = 0;
    const flush = (t: number) => {
      const batch: PackedSample[] = [];
      while (next < samples.length && samples[next].t <= t) batch.push(packSample(samples[next++]));
      if (!batch.length) return;
      const last = batch[batch.length - 1];
      st.active?.samples.push(...batch);
      st.pen = { ...st.pen, x: last[0], y: last[1] };
      st.emit({ type: "pen", id: mark.id, x: last[0], y: last[1], down: true, samples: batch });
    };

    try {
      await this.animate(strokeDuration(samples), flush);
    } catch (err) {
      if (st.epoch !== epoch) throw err; // a new sheet is already on the easel: leave it alone
      st.active = null;
      st.pen = { ...st.pen, down: false };
      st.emit({ type: "stroke_cancel", id: mark.id });
      throw err;
    }
    flush(Infinity);

    const ends = st.probeEnds(mark.style, samples);
    const rect = st.commitStroke(mark);
    st.active = null;
    st.pen = { ...st.pen, down: false };
    st.emit({ type: "stroke_end", id: mark.id });
    return { mark, rect, ends };
  }

  private async hover(x: number, y: number): Promise<void> {
    const st = this.studio;
    const ax = st.pen.x;
    const ay = st.pen.y;
    const dur = hoverDuration(ax, ay, x, y);
    if (dur > 0) {
      await this.animate(dur, (t) => {
        const p = hoverPosition(ax, ay, x, y, t, dur);
        st.pen = { ...st.pen, x: p.x, y: p.y, down: false };
        st.emit({ type: "pen", x: round2(p.x), y: round2(p.y), down: false });
      });
    }
    st.pen = { ...st.pen, x, y, down: false };
  }

  /**
   * Advance a virtual clock from 0 to `duration` ms, calling onFrame as it goes. The clock
   * runs at the viewer's chosen speed (0 = instant), freezes while paused, and throws if
   * the session is stopped or a new sheet replaces this one.
   */
  private async animate(duration: number, onFrame: (t: number) => void): Promise<void> {
    const st = this.studio;
    const { epoch } = st;
    st.checkCurrent(epoch);
    let virtual = 0;
    let last = performance.now();
    while (virtual < duration) {
      if ((st.speed === 0 || st.hurry) && !st.paused) {
        await new Promise((r) => setImmediate(r));
        st.checkCurrent(epoch);
        virtual = duration;
        onFrame(duration);
        break;
      }
      await new Promise((r) => setTimeout(r, FRAME_MS));
      st.checkCurrent(epoch);
      const now = performance.now();
      const dt = now - last;
      last = now;
      if (st.paused) continue;
      virtual = Math.min(duration, virtual + dt * st.speed);
      onFrame(virtual);
    }
  }
}
