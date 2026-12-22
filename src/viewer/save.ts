// The "Save" dialog of a recording: a timelapse as a video or a GIF, the finished picture,
// and the layers for a paint program.

import type { SessionMeta } from "../shared/protocol.js";
import { $, el } from "./dom.js";
import { fileName, titleOf } from "./library.js";
import { downloadBlob, gifUrl, layersUrl, loadTimeline, pictureUrl, problem } from "./recordings.js";
import type { Timeline } from "./timeline.js";
import { filmTimelapse, videoFormats } from "./video.js";

const LENGTHS = [10, 20, 30];
/** GIFs grow quickly with size; this is large enough to see the strokes. */
const GIF_WIDTH = 640;

const dialog = $<HTMLDialogElement>("save");
const lengths = $("save-length");
const videoButton = $<HTMLButtonElement>("save-video");
const gifButton = $<HTMLButtonElement>("save-gif");
const layersButton = $<HTMLButtonElement>("save-layers");
const working = $("save-working");
const bar = $<HTMLProgressElement>("save-progress");
const message = $("save-message");

let meta: SessionMeta | null = null;
let timeline: Timeline | null = null;
let seconds = 20;
/** what is being made right now, if anything */
let job: AbortController | null = null;

/** Open the dialog. A timeline that is loaded already saves loading it again. */
export function openSave(m: SessionMeta, loaded: Timeline | null = null): void {
  job?.abort();
  meta = m;
  timeline = loaded;
  $("save-name").textContent = titleOf(m);
  const picture = $<HTMLAnchorElement>("save-picture");
  picture.href = pictureUrl(m);
  picture.download = fileName(m, "png");
  say("");
  videoButton.disabled = !videoFormats().length;
  videoButton.title = videoButton.disabled ? "This browser can't make videos" : "";
  dialog.showModal();
}

function say(text: string, wrong = false): void {
  message.textContent = text;
  message.classList.toggle("wrong", wrong);
}

/** Run one job at a time, with its progress and a way out. */
async function make(what: string, work: (signal: AbortSignal, progress: (text: string, done?: number) => void) => Promise<string>): Promise<void> {
  if (job) return;
  const mine = (job = new AbortController());
  const buttons = [videoButton, gifButton, layersButton];
  const were = buttons.map((b) => b.disabled);
  for (const b of buttons) b.disabled = true;
  bar.removeAttribute("value");
  working.classList.remove("hidden");
  say(what);
  try {
    const done = await work(mine.signal, (text, share) => {
      if (mine.signal.aborted) return;
      if (share !== undefined) bar.value = share;
      if (message.textContent !== text) say(text);
    });
    if (!mine.signal.aborted) say(done);
  } catch (err) {
    if (mine.signal.aborted) say("Cancelled.");
    else say((err as Error).message || "That didn't work.", true);
  } finally {
    job = null;
    working.classList.add("hidden");
    buttons.forEach((b, i) => (b.disabled = were[i]!));
  }
}

const size = (blob: Blob) => (blob.size < 1e6 ? `${Math.max(1, Math.round(blob.size / 1e3))} KB` : `${(blob.size / 1e6).toFixed(1)} MB`);

/** Download a file the server has to make first. */
async function fetchFile(url: string, name: string, signal: AbortSignal): Promise<string> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(await problem(res));
  const blob = await res.blob();
  signal.throwIfAborted();
  downloadBlob(blob, name);
  return `Saved ${name} (${size(blob)}).`;
}

videoButton.addEventListener("click", () => {
  const m = meta;
  if (!m) return;
  void make("Getting ready…", async (signal, progress) => {
    const t = timeline ?? (await loadTimeline(m));
    signal.throwIfAborted(); // by now this may be about another drawing
    timeline = t;
    if (!t.ops.length) throw new Error("Nothing was drawn in this recording, so there is nothing to film.");
    const { blob, extension } = await filmTimelapse(t, {
      seconds,
      signal,
      progress: (done, waiting) =>
        progress(
          waiting ? "Waiting: filming goes on when this tab is in front again." : `Filming, ${Math.floor(done * seconds)} of ${seconds} s. Keep this tab in front.`,
          done,
        ),
    });
    const name = fileName(m, extension, "timelapse");
    downloadBlob(blob, name);
    return `Saved ${name} (${size(blob)}).`;
  });
});

gifButton.addEventListener("click", () => {
  const m = meta;
  if (m) void make("Making the GIF. This can take a little while…", (signal) => fetchFile(gifUrl(m, seconds, GIF_WIDTH), fileName(m, "gif", "timelapse"), signal));
});

layersButton.addEventListener("click", () => {
  const m = meta;
  if (m) void make("Putting the layers together…", (signal) => fetchFile(layersUrl(m), fileName(m, "ora"), signal));
});

$("save-cancel").addEventListener("click", () => job?.abort());
$("save-close").addEventListener("click", () => dialog.close());
// closing by any way (Esc too) stops what is being made
dialog.addEventListener("close", () => job?.abort());

lengths.replaceChildren(
  ...LENGTHS.map((s) => {
    const b = el("button", s === seconds ? "on" : "", `${s} s`);
    b.type = "button";
    b.setAttribute("aria-pressed", String(s === seconds));
    b.addEventListener("click", () => {
      seconds = s;
      for (const o of lengths.querySelectorAll("button")) {
        o.classList.toggle("on", o === b);
        o.setAttribute("aria-pressed", String(o === b));
      }
    });
    return b;
  }),
);
