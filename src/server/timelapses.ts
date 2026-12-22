// Timelapses on request. Making one keeps a processor busy for a few seconds, so they are made
// one at a time, clicking twice doesn't make the same one twice, and the last few are kept.

import { statSync } from "node:fs";
import type { Archive } from "./archive.js";
import { readRecording } from "./playback.js";
import { renderTimelapse, TIMELAPSE_LIMITS, type TimelapseOptions } from "./timelapse.js";

const MAX_WAITING = 8;
const MAX_KEPT = 6;

/** Too many timelapses were asked for at once. */
export class BusyError extends Error {}

export class Timelapses {
  /** finished and still being made, oldest first */
  private readonly made = new Map<string, Promise<Buffer>>();
  private queue: Promise<unknown> = Promise.resolve();
  private waiting = 0;

  constructor(private readonly archive: Archive) {}

  get(id: string, opts: TimelapseOptions): Promise<Buffer> {
    const { seconds = TIMELAPSE_LIMITS.seconds.default, width = TIMELAPSE_LIMITS.width.default } = opts;
    const events = this.archive.sessionFile(id, "events.jsonl");
    // the size of the recording is part of the key: a drawing in progress keeps growing
    const key = [id, seconds, width, events ? statSync(events).size : 0].join("|");
    const known = this.made.get(key);
    if (known) {
      this.made.delete(key);
      this.made.set(key, known); // now the newest
      return known;
    }
    if (this.waiting >= MAX_WAITING) return Promise.reject(new BusyError("Easel is still busy with other timelapses. Try again in a moment."));
    this.waiting++;
    const job = this.queue.then(async () => {
      try {
        const recording = await readRecording(this.archive, id);
        if (!recording) throw new Error(`recording ${id} is gone`);
        return await renderTimelapse(recording, { seconds, width });
      } finally {
        this.waiting--;
      }
    });
    this.queue = job.catch(() => undefined);
    this.made.set(key, job);
    job.catch(() => this.made.delete(key)); // a failure isn't worth remembering
    while (this.made.size > MAX_KEPT + this.waiting) this.made.delete(this.made.keys().next().value!);
    return job;
  }
}
