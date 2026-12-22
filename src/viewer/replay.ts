// Recordings: the list of past sessions, and playing one back as a timelapse.

import type { ServerMsg, SessionMeta } from "../shared/protocol.js";
import { $ } from "./dom.js";
import type { Feed } from "./feed.js";
import type { Stage } from "./stage.js";


$("sessions-btn").addEventListener("click", async () => {
  const dlg = $("sessions") as HTMLDialogElement;
  const list = $("sessions-list");
  list.innerHTML = `<div class="empty">Loading…</div>`;
  dlg.showModal();
  const sessions = (await (await fetch("/api/sessions")).json()) as SessionMeta[];
  list.replaceChildren();
  if (!sessions.length) {
    list.innerHTML = `<div class="empty">No recordings yet. Every drawing session is recorded so you can replay it here.</div>`;
    return;
  }
  for (const s of sessions) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "session";
    const img = document.createElement("img");
    img.src = `/api/sessions/${encodeURIComponent(s.id)}/final.png`;
    img.alt = "";
    img.onerror = () => (img.style.visibility = "hidden");
    const meta = document.createElement("div");
    meta.className = "meta";
    const title = document.createElement("b");
    title.textContent = s.title ?? s.prompt ?? "Untitled";
    const sub = document.createElement("span");
    sub.textContent = `${new Date(s.startedAt).toLocaleString()} · ${s.marks} marks${s.model ? ` · ${s.model}` : ""}`;
    meta.append(title, sub);
    b.append(img, meta);
    b.addEventListener("click", () => {
      dlg.close();
      void startReplay(s);
    });
    list.append(b);
  }
});

$("sessions-close").addEventListener("click", () => ($("sessions") as HTMLDialogElement).close());

/** One recorded event and when it happened, in ms from the start of the session. */
export type Recorded = ServerMsg & { t: number };

/** What a replay needs from the rest of the viewer. */
export interface ReplayHost {
  stage: Stage;
  feed: Feed;
  /** show an event, live or recorded */
  handle(msg: ServerMsg): void;
  speed(): number;
  setStatusText(text: string, state: string): void;
  /** go back to the live canvas */
  backToLive(): void;
}

let host: ReplayHost;
let replaying: Replay | null = null;

/** Whether a recording is on the stage instead of the live canvas. */
export const isReplaying = () => replaying !== null;

export function initReplays(h: ReplayHost): void {
  host = h;
}

class Replay {
  private i = 0;
  private clock = 0;
  private last = performance.now();
  private stopped = false;
  private times: number[];

  constructor(
    private events: Recorded[],
    private meta: SessionMeta,
  ) {
    // squeeze long waits (the model thinking) so the timelapse keeps moving
    this.times = [];
    let prevRaw = 0;
    let acc = 0;
    for (const e of events) {
      acc += Math.min(1500, Math.max(0, e.t - prevRaw));
      prevRaw = e.t;
      this.times.push(acc);
    }
  }

  start(): void {
    host.stage.setup(this.meta.canvas);
    host.feed.clear();
    $("titlecard").classList.add("hidden");
    $("replay-banner").classList.remove("hidden");
    $("replay-label").textContent = `Replay: ${this.meta.title ?? this.meta.prompt ?? this.meta.id}`;
    host.setStatusText("Replay", "drawing");
    if (this.meta.prompt) host.feed.add({ id: -1, kind: "prompt", text: this.meta.prompt, at: 0 });
    this.tick();
  }

  stop(): void {
    this.stopped = true;
  }

  private tick(): void {
    if (this.stopped) return;
    const now = performance.now();
    const dt = now - this.last;
    this.last = now;
    const s = host.speed() || Infinity;
    this.clock += dt * s;
    while (this.i < this.events.length && this.times[this.i] <= this.clock) {
      const e = this.events[this.i++];
      if (e.type === "status") continue;
      host.handle(e);
    }
    const total = this.times[this.times.length - 1] || 1;
    $("replay-progress").style.width = `${Math.min(100, (Math.min(this.clock, total) / total) * 100)}%`;
    if (this.i >= this.events.length) {
      host.setStatusText("Replay finished", "done");
      return;
    }
    requestAnimationFrame(() => this.tick());
  }
}

async function startReplay(meta: SessionMeta): Promise<void> {
  replaying?.stop();
  const res = await fetch(`/api/sessions/${encodeURIComponent(meta.id)}/events.jsonl`);
  const text = await res.text();
  const events = text
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Recorded);
  replaying = new Replay(events, meta);
  replaying.start();
}

$("exit-replay").addEventListener("click", () => {
  replaying?.stop();
  replaying = null;
  $("replay-banner").classList.add("hidden");
  host.backToLive();
});
