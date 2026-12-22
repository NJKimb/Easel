// Makes a timelapse video of a recording in the browser: the sheet alone, drawn again off
// screen at the speed that fits the chosen length, and filmed with MediaRecorder. Filming
// happens in real time, so a 20 s video takes 20 s.

import { LAYERS } from "../shared/types.js";
import { makeCanvas } from "./dom.js";
import { Painter, Pictures, type Layers } from "./painter.js";
import type { Timeline } from "./timeline.js";

/** What this browser can write, best first: MP4 plays nearly everywhere, WebM is the fallback. */
const FORMATS = ["video/mp4;codecs=avc1.640028", "video/mp4;codecs=avc1.42E028", "video/mp4", "video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];
const FPS = 30;
const BITRATE = 8_000_000;

/** How long the finished picture is held at the end of a video this long, in seconds. */
export const holdFor = (seconds: number) => Math.min(2.5, seconds * 0.15);

export function videoFormats(): string[] {
  return typeof MediaRecorder === "undefined" ? [] : FORMATS.filter((f) => MediaRecorder.isTypeSupported(f));
}

/** A recording as film: any moment of its timelapse, on a canvas. */
export class Film {
  private readonly pictures = new Pictures();
  private readonly painter: Painter;

  constructor(private readonly timeline: Timeline) {
    const { width, height } = timeline.meta.canvas;
    const layers = Object.fromEntries(LAYERS.map((l) => [l, makeCanvas(width, height)])) as Layers;
    this.painter = new Painter(timeline, layers, this.pictures, 0); // it only runs forward: no copies
  }

  /** The timelapse `u` (0..1) of the way through. */
  async frame(u: number, out: HTMLCanvasElement): Promise<void> {
    const { timeline, painter } = this;
    const t = timeline.filmAt(u);
    const n = timeline.opsAt(t);
    await this.pictures.load(painter.needs(n, t));
    if (this.pictures.stalled) throw new Error("Easel can't be reached, so a part of this recording is missing. Try again once it is running.");
    painter.paint(n);
    painter.compose(out, t);
  }

  dispose(): void {
    this.painter.dispose();
    this.pictures.clear();
  }
}

export interface FilmOptions {
  seconds: number;
  signal: AbortSignal;
  /** how far along, 0..1; `waiting` while the page is hidden, when browsers all but stop its clock */
  progress(done: number, waiting: boolean): void;
}

/** Film a recording. Rejects with an AbortError when cancelled. */
export async function filmTimelapse(timeline: Timeline, options: FilmOptions): Promise<{ blob: Blob; extension: "mp4" | "webm" }> {
  const formats = videoFormats();
  if (!formats.length) throw new Error("This browser can't make videos. Try the GIF instead.");
  let trouble: unknown;
  for (const type of formats) {
    try {
      const blob = await film(timeline, type, options);
      if (blob.size) return { blob, extension: type.startsWith("video/mp4") ? "mp4" : "webm" };
      trouble = new Error("The browser wrote an empty video.");
    } catch (err) {
      if (options.signal.aborted) throw err;
      trouble = err; // some browsers claim a format their encoder then refuses: try the next
    }
  }
  throw trouble;
}

async function film(timeline: Timeline, type: string, { seconds, signal, progress }: FilmOptions): Promise<Blob> {
  const { width, height } = timeline.meta.canvas;
  const canvas = makeCanvas(width, height);
  const reel = new Film(timeline);
  const drawing = (seconds - holdFor(seconds)) * 1000;
  let recorder: MediaRecorder | null = null;
  try {
    await reel.frame(0, canvas);
    const stream = canvas.captureStream(FPS);
    recorder = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: BITRATE });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => chunks.push(e.data);
    const stopped = new Promise<void>((resolve, reject) => {
      recorder!.onstop = () => resolve();
      recorder!.onerror = (e) => reject((e as unknown as { error?: Error }).error ?? new Error("The browser could not write the video."));
    });
    stopped.catch(() => {}); // it is awaited at the end; until then the loop below looks at the state
    recorder.start(1000);

    let clock = 0;
    let last = performance.now();
    while (clock < seconds * 1000) {
      signal.throwIfAborted();
      if (recorder.state === "inactive") break;
      const now = performance.now();
      if (document.hidden) {
        if (recorder.state === "recording") recorder.pause();
        progress(clock / (seconds * 1000), true);
      } else {
        if (recorder.state === "paused") recorder.resume();
        else clock += now - last;
        // drawn anew even while the finished picture is held: a canvas that doesn't change isn't filmed
        await reel.frame(Math.min(1, clock / drawing), canvas);
        progress(Math.min(1, clock / (seconds * 1000)), false);
      }
      last = now;
      await new Promise((r) => setTimeout(r, Math.max(4, 1000 / FPS - (performance.now() - now))));
    }
    if (recorder.state !== "inactive") recorder.stop();
    await stopped;
    signal.throwIfAborted();
    return new Blob(chunks, { type: type.split(";")[0] });
  } finally {
    if (recorder && recorder.state !== "inactive") recorder.stop();
    recorder?.stream.getTracks().forEach((t) => t.stop());
    reel.dispose();
  }
}
