// A recording as an animated GIF: the whole drawing in a few seconds, ending on the finished
// picture.
//
// The strokes set the pace, not the recorded clock: each one takes as long as the hand needed
// at normal speed, and the pauses between them, mostly the model thinking, shrink to a beat.
// So a drawing made with the pen at "instant" plays just as smoothly as one watched live.

import { createCanvas } from "@napi-rs/canvas";
import type { PackedSample } from "../shared/types.js";
import { GifWriter } from "./gif.js";
import { Breather, Playback, type PictureEvent, type Recording } from "./playback.js";

export const TIMELAPSE_LIMITS = {
  seconds: { min: 3, max: 60, default: 12 },
  width: { min: 160, max: 1024, default: 640 },
} as const;

export interface TimelapseOptions {
  seconds?: number;
  /** px; a sheet narrower than this keeps its own size */
  width?: number;
}

/** Thrown when there is nothing to show; the message is for the person who asked. */
export class NothingDrawnError extends Error {}

/** What is wrong with these options, or null if they are fine. */
export function timelapseProblem(opts: TimelapseOptions): string | null {
  for (const key of ["seconds", "width"] as const) {
    const v = opts[key];
    const { min, max } = TIMELAPSE_LIMITS[key];
    if (v !== undefined && !(v >= min && v <= max)) return `${key} must be a number from ${min} to ${max}`;
  }
  return null;
}

const FRAME_MS = 80;
const MAX_FRAMES = 360;
/** The pause before a stroke, however long the model thought about it. */
const PAUSE_MS = { min: 60, max: 250 };
/** Longer stretches of one stroke are shown a piece at a time. */
const PIECE_MS = 40;
/** Past this many bytes a frame, on average, only changes that show more clearly are repainted. */
const FRAME_BUDGET = 64 * 1024;

export async function renderTimelapse(recording: Recording, opts: TimelapseOptions = {}): Promise<Buffer> {
  const problem = timelapseProblem(opts);
  if (problem) throw new RangeError(problem);
  const steps = timeline(recording.events);
  if (!steps.length) throw new NothingDrawnError("There is nothing to show: no marks were made in that recording.");

  const seconds = opts.seconds ?? TIMELAPSE_LIMITS.seconds.default;
  const hold = Math.min(3, seconds / 4) * 1000;
  const moving = seconds * 1000 - hold;
  const frames = Math.max(1, Math.min(MAX_FRAMES, Math.round(moving / FRAME_MS)));
  const total = steps[steps.length - 1].at;

  const play = new Playback(recording);
  const width = Math.round(Math.min(play.width, opts.width ?? TIMELAPSE_LIMITS.width.default));
  const height = Math.max(1, Math.round((width * play.height) / play.width));
  const gif = new GifWriter(width, height);
  const breather = new Breather();
  const small = createCanvas(width, height).getContext("2d");
  small.imageSmoothingQuality = "high";
  const shoot = async (delay: number, tolerance: number) => {
    const picture = play.view();
    await breather.breathe();
    small.drawImage(picture, 0, 0, width, height);
    const { data } = small.getImageData(0, 0, width, height);
    await breather.breathe();
    gif.add(data, delay, tolerance);
    await breather.breathe();
  };

  let next = 0;
  for (let frame = 0; frame <= frames; frame++) {
    const now = frame === frames ? Infinity : (total * frame) / frames;
    while (next < steps.length && steps[next].at <= now) {
      await play.apply(steps[next++].event);
      await breather.breathe();
    }
    const heavy = gif.bytes / (frame + 1) / FRAME_BUDGET;
    if (frame < frames) await shoot(moving / frames, heavy > 2 ? 20 : heavy > 1 ? 12 : 6);
  }
  // the finished picture, touched up once so it is as close to the original as a GIF gets
  await shoot(FRAME_MS, 4);
  await shoot(hold, 2);
  return gif.finish();
}

interface Step {
  /** ms from the start of the timelapse, before it is fitted to the length asked for */
  at: number;
  event: PictureEvent;
}

/** When each event is shown, at the hand's own pace. */
export function timeline(events: readonly PictureEvent[]): Step[] {
  const steps: Step[] = [];
  let clock = 0;
  let before = 0;
  let strokeStart = 0;
  for (const event of events) {
    const gap = Math.min(PAUSE_MS.max, event.t - before);
    before = event.t;
    if (event.type === "pen") {
      for (const samples of pieces(event.samples)) {
        clock = Math.max(clock, strokeStart + samples[samples.length - 1][3]);
        steps.push({ at: clock, event: { ...event, samples } });
      }
      continue;
    }
    if (event.type === "stroke_begin") {
      clock += steps.length ? Math.max(PAUSE_MS.min, gap) : 0;
      strokeStart = clock;
    } else if (event.type !== "stroke_end" && steps.length) {
      clock += gap;
    }
    steps.push({ at: clock, event });
  }
  return steps;
}

/** With an instant pen a whole stroke arrives at once; cut it up so it can be seen growing. */
function* pieces(samples: PackedSample[]): Generator<PackedSample[]> {
  let from = 0;
  for (let i = 0; i < samples.length; i++) {
    if (i + 1 < samples.length && samples[i][3] - samples[from][3] < PIECE_MS) continue;
    yield samples.slice(from, i + 1);
    from = i + 1;
  }
}
