// Two to four recordings drawn side by side, in step, under one scrub bar.
//
// "In step" gives every drawing the same share of the way through: they start and finish
// together, so you see how each artist went about it. "Same clock" runs them all at the
// hand's own speed, so a quicker one is done sooner.

import { SPEEDS, type SessionMeta } from "../shared/protocol.js";
import { $, clock, el } from "./dom.js";
import { iconButton } from "./icons.js";
import { bestColumns, count, modelName, promptKey, short, spell, titleOf, tokenTotal } from "./library.js";
import { Playback, Transport } from "./playback.js";
import { loadTimeline } from "./recordings.js";
import { describe, keyIsTaken } from "./replay.js";
import { Scrubber } from "./scrubber.js";
import { Stage } from "./stage.js";
import type { Timeline } from "./timeline.js";

export const MAX_COMPARED = 4;
/** Layer copies kept for jumping back, shared out over the drawings; each takes about 3 MB. */
const COPIES = 56;

/** What a pane needs besides its picture, in px: margins, and its two lines above and one below. */
const AROUND = { x: 40, y: 110 };

type Pairing = "step" | "clock";

const dialog = $<HTMLDialogElement>("compare");
const panes = $("compare-panes");

/** One drawing in the comparison: its stage and what is written around it. */
class Pane {
  readonly el = el("section", "pane");
  readonly playback: Playback;
  private readonly stage: Stage;
  private readonly numbers = el("p", "pane-numbers");
  private readonly title = el("p", "pane-title");
  private said = "";

  constructor(
    readonly timeline: Timeline,
    copies: number,
    samePrompt: boolean,
  ) {
    const { meta } = timeline;
    const { name, via } = modelName(meta);
    const head = el("header", "pane-head");
    const who = el("h3", "", name);
    if (via) who.title = `via ${via}`;
    if (meta.effort && meta.effort !== "default") who.append(el("span", "", meta.effort));
    head.append(who, this.numbers);
    const area = el("div", "pane-area");
    area.style.aspectRatio = `${meta.canvas.width} / ${meta.canvas.height}`;
    const frame = el("div", "stage-frame");
    const sheet = el("div", "stage");
    frame.append(sheet);
    area.append(frame);
    this.title.textContent = meta.title ?? (samePrompt ? "Not signed" : titleOf(meta));
    if (meta.statement) this.title.title = meta.statement;
    this.el.append(head, area, this.title);
    this.stage = new Stage({ area, frame, sheet });
    this.stage.margin = { top: 6, right: 14, bottom: 14, left: 14 };
    this.playback = new Playback(timeline, this.stage, { copies });
  }

  /** What had been drawn, and what it had taken, by replay time `t`. */
  tell(t: number): void {
    const { timeline } = this;
    const status = timeline.statusAt(t);
    const over = t >= timeline.duration;
    const tokens = tokenTotal(status?.tokens);
    const turns = status?.turn ?? 0;
    const said = [
      count(status?.marks ?? 0, "mark"),
      turns ? count(turns, timeline.meta.mode === "mcp" ? "call" : "turn") : "",
      tokens ? `${short(tokens)} tokens` : "",
      spell(timeline.sessionClock(t)),
    ]
      .filter(Boolean)
      .join("  ·  ");
    if (said !== this.said) this.numbers.textContent = said;
    this.said = said;
    this.title.classList.toggle("shown", over);
  }

  dispose(): void {
    this.playback.dispose();
    this.stage.dispose();
  }
}

class Comparison {
  readonly panes: Pane[];
  readonly transport: Transport;
  /** the longest of them: how long the shared clock runs */
  private readonly longest: number;
  private resume = false;

  constructor(timelines: Timeline[]) {
    const prompts = new Set(timelines.map((t) => promptKey(t.meta.prompt)));
    const same = prompts.size === 1 && !prompts.has(null);
    this.panes = timelines.map((t) => new Pane(t, Math.floor(COPIES / timelines.length), same));
    this.longest = Math.max(1, ...timelines.map((t) => t.duration));
    $("compare-title").textContent = same ? timelines[0]!.meta.prompt!.trim() : "Side by side";
    $("compare-title").classList.toggle("asked", same);
    $("compare-sub").textContent = same ? `The same prompt, ${timelines.length} times` : `${timelines.length} drawings`;
    panes.replaceChildren(...this.panes.map((p) => p.el));
    this.transport = new Transport(this.longest, {
      // every pane is asked, even if one is still loading
      show: (t) => this.panes.map((p) => p.playback.show(this.timeIn(p, t))).every(Boolean),
      speed: () => speed,
      change: () => this.refresh(),
    });
    this.layLanes();
    this.arrange();
  }

  /** In as many columns as makes the pictures largest. */
  arrange(): void {
    const columns = bestColumns(this.panes.map((p) => p.timeline.meta.canvas), panes.clientWidth, panes.clientHeight, AROUND);
    panes.style.gridTemplateColumns = `repeat(${columns}, minmax(0, 1fr))`;
  }

  /** The shared time in one drawing's own terms. */
  timeIn({ timeline }: Pane, t: number): number {
    return pairing === "step" ? (t / this.longest) * timeline.duration : Math.min(t, timeline.duration);
  }

  layLanes(): void {
    scrubber.setLanes(
      this.panes.map(({ timeline }) => ({
        timeline,
        span: pairing === "step" ? 1 : timeline.duration / this.longest,
      })),
    );
    // a model that is there twice says nothing: then the drawings' titles do
    const names = this.panes.map(({ timeline }) => modelName(timeline.meta).name);
    const labels = this.panes.map(({ timeline }, i) => (names.filter((n) => n === names[i]).length > 1 ? titleOf(timeline.meta) : names[i]));
    $("compare-names").replaceChildren(...labels.map((l) => el("span", "", l)));
  }

  refresh(): void {
    const { t, playing, duration } = this.transport;
    for (const p of this.panes) p.tell(this.timeIn(p, t));
    const over = t >= duration;
    iconButton($("compare-play"), playing ? "pause" : "play", playing ? "Pause (Space)" : over ? "Play again (Space)" : "Play (Space)");
    const now = pairing === "step" ? `${Math.round((t / duration) * 100)}%` : `${clock(t)} / ${clock(duration)}`;
    if ($("compare-time").textContent !== now) $("compare-time").textContent = now;
    scrubber.set(t / duration, now);
  }

  grab(): void {
    this.resume = this.transport.playing;
    this.transport.pause();
  }

  release(): void {
    if (this.resume && this.transport.t < this.transport.duration) this.transport.play();
    this.resume = false;
  }

  dispose(): void {
    this.transport.dispose();
    for (const p of this.panes) p.dispose();
  }
}

let current: Comparison | null = null;
let pairing: Pairing = "step";
let speed = 4;
let opening = 0;

const scrubber = new Scrubber($("compare-scrub"), {
  label: "Moment in the drawings",
  seek: (u) => current?.transport.seek(u * current.transport.duration),
  grab: () => current?.grab(),
  release: () => current?.release(),
  describe: (u, lane, reach) => {
    const pane = current?.panes[lane];
    if (!current || !pane) return { head: "" };
    const { timeline } = pane;
    const t = current.timeIn(pane, u * current.transport.duration);
    const marks = timeline.statusAt(t)?.marks ?? 0;
    return { head: `${modelName(timeline.meta).name} · ${count(marks, "mark")}`, ...describe(timeline, t, reach * timeline.duration) };
  },
});

/** Put these recordings side by side and start them. */
export async function openCompare(metas: SessionMeta[]): Promise<void> {
  const turn = ++opening;
  const chosen = metas.slice(0, MAX_COMPARED);
  current?.dispose();
  current = null;
  $("compare-title").textContent = "Getting the drawings out…";
  $("compare-title").classList.remove("asked");
  $("compare-sub").textContent = "";
  panes.replaceChildren();
  scrubber.setLanes([]);
  if (!dialog.open) dialog.showModal();
  try {
    const timelines = await Promise.all(chosen.map(loadTimeline));
    if (turn !== opening || !dialog.open) return;
    current = new Comparison(timelines);
    current.transport.seek(0);
    current.transport.play();
    $("compare-play").focus({ preventScroll: true });
  } catch (err) {
    if (turn === opening) $("compare-title").textContent = `The drawings could not be loaded. ${(err as Error).message}`;
  }
}

/** A row of buttons of which one is on. */
function choices<T>(host: HTMLElement, options: { value: T; label: string; title: string }[], chosen: () => T, choose: (v: T) => void): void {
  const mark = () =>
    [...host.children].forEach((b, i) => {
      const on = options[i]!.value === chosen();
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    });
  host.replaceChildren(
    ...options.map((o) => {
      const b = el("button", "", o.label);
      b.type = "button";
      b.title = o.title;
      b.addEventListener("click", () => {
        choose(o.value);
        mark();
      });
      return b;
    }),
  );
  mark();
}

choices<Pairing>(
  $("compare-mode"),
  [
    { value: "step", label: "In step", title: "They start and finish together" },
    { value: "clock", label: "Same clock", title: "Each at its own speed: the quicker one is done first" },
  ],
  () => pairing,
  (v) => {
    if (v === pairing) return;
    pairing = v;
    if (!current) return;
    current.layLanes();
    current.transport.seek(current.transport.t);
  },
);
choices(
  $("compare-speed"),
  SPEEDS.filter((s) => s >= 1).map((s) => ({ value: s as number, label: `${s}×`, title: `Speed ${s}×` })),
  () => speed,
  (v) => (speed = v),
);

new ResizeObserver(() => current?.arrange()).observe(panes);

iconButton($("compare-restart"), "restart", "From the start (Home)");
$("compare-restart").addEventListener("click", () => {
  current?.transport.seek(0);
  current?.transport.play();
});
$("compare-play").addEventListener("click", () => current?.transport.toggle());
$("compare-close").addEventListener("click", () => dialog.close());
dialog.addEventListener("close", () => {
  opening++;
  current?.dispose();
  current = null;
  panes.replaceChildren();
});

dialog.addEventListener("keydown", (e) => {
  if (!current || keyIsTaken(e, true)) return;
  const { transport } = current;
  const nudge = transport.duration * (e.shiftKey ? 0.05 : 0.01);
  const to: Record<string, () => void> = {
    " ": () => transport.toggle(),
    ArrowRight: () => transport.seek(transport.t + nudge),
    ArrowUp: () => transport.seek(transport.t + nudge),
    ArrowLeft: () => transport.seek(transport.t - nudge),
    ArrowDown: () => transport.seek(transport.t - nudge),
    PageUp: () => transport.seek(transport.t + transport.duration * 0.1),
    PageDown: () => transport.seek(transport.t - transport.duration * 0.1),
    Home: () => transport.seek(0),
    End: () => transport.seek(transport.duration),
  };
  const act = to[e.key];
  if (!act) return;
  e.preventDefault();
  act();
});
