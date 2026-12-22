// The replay: one recording on the big stage instead of the live canvas, with a player
// under it. The picture, the log, the counters and the title all follow the scrub bar.

import type { SessionMeta, Status } from "../shared/protocol.js";
import { $, clock } from "./dom.js";
import type { Feed } from "./feed.js";
import { iconButton } from "./icons.js";
import { count, facts, modelName, titleOf } from "./library.js";
import { Playback, Transport } from "./playback.js";
import { loadTimeline, pictureUrl } from "./recordings.js";
import { openSave } from "./save.js";
import { Scrubber, type Tip } from "./scrubber.js";
import type { Stage } from "./stage.js";
import type { TickKind, Timeline } from "./timeline.js";

/** What a replay needs from the rest of the viewer. */
export interface ReplayHost {
  stage: Stage;
  feed: Feed;
  speed(): number;
  setStatusText(text: string, state: string): void;
  /** the numbers in the header */
  showCounters(status: Status, mode: string): void;
  /** the card with the picture's title, or null to put it away */
  showTitle(title: string | null, statement?: string | null): void;
  /** go back to the live canvas */
  backToLive(): void;
  /** whether drawings can be started from here (not when an MCP client does the drawing) */
  canStart(): boolean;
  /** show the start form for carrying on with a recording */
  carryOn(meta: SessionMeta): void;
}

let host: ReplayHost;
let current: Replay | null = null;
/** counts openings, so a slow one can't replace a newer one */
let opening = 0;

/** Whether a recording is on the stage instead of the live canvas. */
export const isReplaying = () => current !== null;

/** A jump with Shift and an arrow key, and with Page Up or Down, in ms. */
const JUMP = 5000;
const BIG_JUMP = 20000;

const TICK_WORDS: Record<TickKind, string> = { look: "", message: "You said: ", finish: "Signed: " };

/** What a moment of a recording is about, for the scrub bar's tooltip: a mark on the bar near the pointer, or the note at that time. */
export function describe(timeline: Timeline, t: number, reach: number): Omit<Tip, "head"> {
  const near = timeline.ticks.filter((k) => Math.abs(k.t - t) <= reach).sort((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t))[0];
  if (near) return { text: TICK_WORDS[near.kind] + near.text, kind: near.kind };
  return { text: timeline.noteAt(t) ?? undefined };
}

class Replay {
  readonly transport: Transport;
  private readonly playback: Playback;
  /** what the page shows now, so it is only touched when something changed */
  private talk = -1;
  private status: Status | null = null;
  private finish: unknown = null;
  private second = -1;
  /** it was playing when the person took hold of the scrub bar */
  private resume = false;

  constructor(
    readonly meta: SessionMeta,
    readonly timeline: Timeline,
  ) {
    this.playback = new Playback(timeline, host.stage, { stalled: () => current?.meta === meta && this.refresh() });
    this.transport = new Transport(timeline.duration, {
      show: (t) => this.playback.show(t),
      speed: host.speed,
      change: () => this.refresh(),
    });
    $("player-title").textContent = titleOf(meta);
    $("player-total").textContent = clock(timeline.duration);
    $("player-carry").classList.toggle("hidden", !host.canStart());
    $("player").classList.remove("hidden");
    document.body.classList.add("replaying");
    host.feed.clear();
    host.showTitle(null);
    scrubber.setLanes([{ timeline, span: 1 }]);
    for (const id of ["player-play", "player-restart", "player-back", "player-forward"]) $<HTMLButtonElement>(id).disabled = !timeline.duration;
    if (!timeline.duration) {
      // the events are gone: the finished picture is all there is
      const picture = new Image();
      picture.onload = () => current?.meta === meta && host.stage.setLayerImage("paint", picture.src);
      picture.src = pictureUrl(meta);
      host.stage.penOut = false;
    }
    this.transport.seek(0);
    if (timeline.duration) this.transport.play();
  }

  /** Bring everything around the picture to the moment the player is at. */
  private refresh(): void {
    const { t, playing, duration } = this.transport;
    const { timeline, meta } = this;
    const { whole } = timeline;
    const over = t >= duration;
    iconButton($("player-play"), playing ? "pause" : "play", playing ? "Pause (Space)" : over && duration ? "Play again (Space)" : "Play (Space)");
    const status = timeline.statusAt(t);
    const marks = status?.marks ?? 0;
    scrubber.set(duration ? t / duration : 1, `${clock(t)} of ${clock(duration)}, ${count(marks, "mark")}`);
    const second = Math.floor(t / 1000);
    if (second !== this.second) $("player-now").textContent = clock(t);
    this.second = second;

    const talk = timeline.talkAt(t);
    if (talk !== this.talk) this.showLog(t);
    this.talk = talk;
    if (status && status !== this.status) host.showCounters(status, meta.mode);
    this.status = status;
    const finish = timeline.finishAt(t);
    if (finish !== this.finish) host.showTitle(finish?.title ?? null, finish?.statement);
    this.finish = finish;

    const model = modelName(meta);
    $("player-facts").textContent = duration
      ? [model.name, ...(over ? facts(whole) : [marks > whole.marks || !whole.marks ? count(marks, "mark") : `${marks.toLocaleString("en-US")} of ${count(whole.marks, "mark")}`])].join(" · ")
      : "The steps of this drawing weren't kept, only the finished picture.";
    if (this.playback.stalled) host.setStatusText("Waiting for Easel to answer…", "offline");
    else if (!duration || over) host.setStatusText(timeline.finishes.length ? "Replay finished" : "End of the recording", "done");
    else host.setStatusText(playing ? "Replay" : "Replay paused", playing ? "drawing" : "paused");
  }

  private showLog(t: number): void {
    const { timeline, meta } = this;
    const items = Array.from({ length: timeline.logAt(t) }, (_, i) => timeline.logItem(i, t));
    if (meta.prompt && !timeline.log.some((l) => l.item.kind === "prompt")) items.unshift({ id: -1, kind: "prompt", text: meta.prompt, at: 0 });
    host.feed.show(items, (item) => timeline.tintOf(item.id));
  }

  /** The person holds the scrub bar: the clock waits. */
  grab(): void {
    this.resume = this.transport.playing;
    this.transport.pause();
  }

  release(): void {
    if (this.resume && this.transport.t < this.transport.duration) this.transport.play();
    this.resume = false;
  }

  /** To the moment right after a mark, and stay there. */
  step(way: 1 | -1): void {
    this.transport.pause();
    this.transport.seek(way > 0 ? this.timeline.stepAfter(this.transport.t) : this.timeline.stepBefore(this.transport.t));
  }

  restart(): void {
    this.transport.seek(0);
    this.transport.play();
  }

  dispose(): void {
    this.transport.dispose();
    this.playback.dispose();
  }
}

const scrubber = new Scrubber($("player-scrub"), {
  label: "Moment in the drawing",
  seek: (u) => current?.transport.seek(u * current.transport.duration),
  grab: () => current?.grab(),
  release: () => current?.release(),
  describe: (u, _lane, reach) => {
    if (!current) return { head: "" };
    const { timeline, transport } = current;
    const t = u * transport.duration;
    const marks = timeline.statusAt(t)?.marks ?? 0;
    return { head: `${clock(t)} · ${count(marks, "mark")}`, ...describe(timeline, t, reach * transport.duration) };
  },
});

/** Play a recording on the big stage. */
export async function openReplay(meta: SessionMeta): Promise<void> {
  const turn = ++opening;
  const timeline = await loadTimeline(meta);
  if (turn !== opening) return;
  current?.dispose();
  // `current` is set first: whatever the new one shows must already count as a replay
  current = { dispose() {} } as Replay;
  current = new Replay(meta, timeline);
  focusPlayer();
}

/** Give the keyboard to the player. */
export const focusPlayer = () => $("player-play").focus({ preventScroll: true });

/** The recording is gone: don't go on showing it. */
export function recordingGone(id: string): void {
  if (current?.meta.id === id) closeReplay();
}

export function closeReplay(): void {
  opening++;
  if (!current) return;
  current.dispose();
  current = null;
  $("player").classList.add("hidden");
  document.body.classList.remove("replaying");
  host.showTitle(null);
  host.backToLive();
}

/** What a key does to the player, or null if it means nothing here. */
function keyAction(e: KeyboardEvent, r: Replay): (() => void) | null {
  const { transport } = r;
  const by = (ms: number) => () => transport.seek(transport.t + ms);
  switch (e.key) {
    case " ":
      return () => transport.toggle();
    case "ArrowRight":
    case "ArrowUp":
      return e.shiftKey ? by(JUMP) : () => r.step(1);
    case "ArrowLeft":
    case "ArrowDown":
      return e.shiftKey ? by(-JUMP) : () => r.step(-1);
    case "PageUp":
      return by(BIG_JUMP);
    case "PageDown":
      return by(-BIG_JUMP);
    case "Home":
      return () => transport.seek(0);
    case "End":
      return () => transport.seek(transport.duration);
    default:
      return null;
  }
}

/** the control that was last pressed with the mouse or a finger, and has had its turn */
let pressed: Element | null = null;
const CONTROL = "button, a, summary, input";
document.addEventListener("pointerdown", (e) => (pressed = (e.target as Element).closest(CONTROL)), true);
document.addEventListener("keydown", (e) => e.key === "Tab" && (pressed = null), true);

/** Whether a player should keep its hands off a key: the person is typing, a control uses that key itself, or a dialog lies over the player. */
export function keyIsTaken(e: KeyboardEvent, inDialog = false): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return true;
  const at = e.target instanceof HTMLElement ? e.target : null;
  if (at?.isContentEditable || at?.closest("textarea, select, input:not([type=button], [type=checkbox])")) return true;
  // Space presses the button the keyboard is on; one that was only clicked with the mouse has had its turn
  const control = at?.closest(CONTROL);
  if (e.key === " " && control && control !== pressed) return true;
  return !inDialog && document.querySelector("dialog[open]") !== null;
}

document.addEventListener("keydown", (e) => {
  if (!current || keyIsTaken(e)) return;
  // up, down and paging belong to whatever scrolls, unless the scrub bar has the focus
  if (["ArrowUp", "ArrowDown", "PageUp", "PageDown"].includes(e.key) && document.activeElement !== scrubber.el) return;
  const act = keyAction(e, current);
  if (!act) return;
  e.preventDefault();
  act();
});

iconButton($("player-restart"), "restart", "From the start (Home)");
iconButton($("player-back"), "back", "Back one mark (left arrow)");
iconButton($("player-forward"), "forward", "On one mark (right arrow)");
$("player-play").addEventListener("click", () => current?.transport.toggle());
$("player-restart").addEventListener("click", () => current?.restart());
$("player-back").addEventListener("click", () => current?.step(-1));
$("player-forward").addEventListener("click", () => current?.step(1));
$("exit-replay").addEventListener("click", closeReplay);
$("player-save").addEventListener("click", () => {
  if (!current) return;
  current.transport.pause();
  openSave(current.meta, current.timeline);
});
$("player-carry").addEventListener("click", () => {
  if (current) carryOn(current.meta);
});

/** Whether drawings can be carried on with from here. */
export const canCarryOn = () => host.canStart();

/** Leave the replay, if one is open, and show the start form for going on with this drawing. */
export function carryOn(meta: SessionMeta): void {
  closeReplay();
  host.carryOn(meta);
}

export function initReplays(h: ReplayHost): void {
  host = h;
}
