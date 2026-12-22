// A recording, made ready for playing: what changed on the sheet and when, what the log
// said, where the pen was. Any moment can be looked up directly, so the player can jump
// both ways. Nothing here touches the page; playback.ts puts a moment on a stage.

import { BRUSH_PRESETS, inkColor } from "../shared/brushes.js";
import type { FeedItem, ServerMsg, SessionMeta, Status } from "../shared/protocol.js";
import { strokeTargets } from "../shared/raster.js";
import type { LayerName, PackedSample, Rect, StrokeStyle } from "../shared/types.js";

/** One recorded event and when it happened, in ms from the start of the session. */
export type Recorded = ServerMsg & { t: number };

/** How a recording's long waits are cut down, in ms. */
export interface Pace {
  /** the longest wait between two events */
  gap: number;
  /** the longest stretch in which the pen does nothing, however much is said meanwhile */
  quiet: number;
  /** the least time from one mark to the next, so a drawing made at instant speed still shows mark by mark */
  mark: number;
}

/** For watching: the hand moves as it did, thinking is cut short. */
export const REPLAY_PACE: Pace = { gap: 1500, quiet: 4000, mark: 30 };
/** For a timelapse video: next to nothing but the hand. */
export const FILM_PACE: Pace = { gap: 60, quiet: 200, mark: 30 };

/** One stroke, from pen down to pen up. Until it dries it shows as wet ink. */
export interface WetStroke {
  id: number;
  style: StrokeStyle;
  /** pen down */
  t: number;
  /** dried, or taken back; the end of the recording if it was never finished */
  until: number;
  samples: PackedSample[];
  /** how many samples had arrived by when */
  beats: { t: number; count: number }[];
}

/** Something that changed the layers for good. */
export type Op = { t: number; layers: LayerName[]; cost: number } & ({ kind: "stroke"; stroke: WetStroke } | { kind: "picture"; url: string });

/** A place the player can step to: right after a mark, or after an undo. */
export interface Step {
  t: number;
  /** how many ops are on the sheet after it */
  ops: number;
}

interface LogEntry {
  t: number;
  item: FeedItem;
  /** text that streamed in later: how long the text was by when */
  grown: { t: number; length: number }[];
  /** the ink of the first stroke under this note */
  tint?: string;
}

/** What a moment on the scrub bar can be about. */
export type TickKind = "look" | "message" | "finish";
export interface Tick {
  t: number;
  kind: TickKind;
  text: string;
}

/** How many entries of a list sorted by time have happened by `t`. */
export function countUntil(list: readonly { t: number }[], t: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]!.t <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const last = <T extends { t: number }>(list: readonly T[], t: number): T | null => list[countUntil(list, t) - 1] ?? null;

/** Read events.jsonl. A line cut short by a crash is skipped, not fatal. */
export function parseEvents(text: string): Recorded[] {
  const out: Recorded[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as Recorded;
      if (e && typeof e.type === "string" && Number.isFinite(e.t)) out.push(e);
    } catch {
      /* half a line: the server was stopped while writing it */
    }
  }
  return out;
}

const HAND = new Set<ServerMsg["type"]>(["stroke_begin", "pen", "stroke_end", "stroke_cancel", "fill_tap", "layer_snapshot"]);

/** Whether an event finishes a mark (or an undo). The pictures of one fill or undo come in a row and count once. */
function endsMark(events: readonly Recorded[], i: number): boolean {
  const e = events[i]!;
  if (e.type === "stroke_end" || e.type === "fill_tap") return true;
  const before = events[i - 1]?.type;
  return e.type === "layer_snapshot" && before !== "layer_snapshot" && before !== "fill_tap";
}

/** When each event happens on the clock of `pace`, from 0, never going back. */
export function squeeze(events: readonly Recorded[], pace: Pace): number[] {
  // it starts with the first event, whenever that was
  const waits = events.map((e, i) => (i ? Math.min(pace.gap, Math.max(0, e.t - events[i - 1]!.t)) : 0));
  // a stretch without the hand moving, up to and including the wait for its next move
  let from = 0;
  let sum = 0;
  events.forEach((e, i) => {
    sum += waits[i]!;
    if (!HAND.has(e.type) && i < events.length - 1) return;
    if (sum > pace.quiet) for (let k = from; k <= i; k++) waits[k]! *= pace.quiet / sum;
    from = i + 1;
    sum = 0;
  });
  let clock = 0;
  let lastMark = -Infinity;
  return waits.map((w, i) => {
    clock += w;
    if (endsMark(events, i)) {
      clock = Math.max(clock, lastMark + pace.mark);
      lastMark = clock;
    }
    return clock;
  });
}

/**
 * About how long a stroke takes to render, in ms on an ordinary laptop. Only used to decide
 * where keyframes are worth their memory, so near enough is good enough: hard tips are cheap
 * stamps, the soft and dry media add up pigment for every pixel under every dab.
 */
export function strokeCost(style: StrokeStyle, samples: readonly PackedSample[]): number {
  let travel = 0;
  for (let i = 1; i < samples.length; i++) travel += Math.hypot(samples[i]![0] - samples[i - 1]![0], samples[i]![1] - samples[i - 1]![1]);
  const preset = BRUSH_PRESETS[style.brush];
  const step = Math.max(0.35, style.size * (preset?.spacing ?? 0.1));
  if (preset?.medium) {
    const pixels = (travel / Math.min(7, step) + 1) * 0.8 * style.size ** 2;
    return 0.3 + pixels / 400_000 + (travel * style.size) / 100_000;
  }
  return 0.1 + (preset?.tip === "flat" ? samples.length : travel / step) / 1500;
}

/** Decoding a stored picture of a layer, on the same scale. */
const PICTURE_COST = 6;

export class Timeline {
  /** how long the replay runs, in ms */
  readonly duration: number;
  readonly ops: Op[] = [];
  readonly strokes: WetStroke[] = [];
  readonly steps: Step[] = [];
  readonly log: LogEntry[] = [];
  /** every time the log changed */
  private readonly talk: { t: number }[] = [];
  private readonly said = new Map<number, LogEntry>();
  readonly ticks: Tick[] = [];
  readonly fills: { t: number; x: number; y: number; color: string; rect: Rect | null }[] = [];
  readonly finishes: { t: number; title: string; statement: string | null }[] = [];
  /** stencils by id: where their picture is */
  readonly stencils = new Map<number, string>();
  private readonly pens: { t: number; x: number; y: number; down: boolean }[] = [];
  private readonly papers: { t: number; color: string }[] = [];
  private readonly statuses: { t: number; status: Status }[] = [];
  /** every event on the session's own clock, the replay's and the timelapse's */
  private readonly raw: number[];
  private readonly times: number[];
  private readonly film: number[];

  constructor(
    readonly meta: SessionMeta,
    events: readonly Recorded[],
  ) {
    this.times = squeeze(events, REPLAY_PACE);
    this.film = squeeze(events, FILM_PACE);
    this.raw = events.map((e) => e.t);
    this.duration = this.times[this.times.length - 1] ?? 0;
    let open: WetStroke | null = null;
    let group = 0; // when the current run of layer pictures began
    const close = (t: number) => {
      if (open) open.until = t;
      open = null;
    };
    let note: LogEntry | null = null;
    const tint = (color: string) => {
      if (note && !note.tint) note.tint = color;
    };
    events.forEach((e, i) => {
      const t = this.times[i]!;
      switch (e.type) {
        case "stroke_begin":
          close(t);
          open = { id: e.id, style: e.style, t, until: this.duration, samples: [], beats: [] };
          this.strokes.push(open);
          tint(inkColor(e.style));
          break;
        case "pen":
          this.pens.push({ t, x: e.x, y: e.y, down: e.down });
          if (open && e.id === open.id && e.samples?.length) {
            for (const s of e.samples) open.samples.push(s);
            open.beats.push({ t, count: open.samples.length });
          }
          break;
        case "stroke_end":
          if (!open || open.id !== e.id) break;
          this.ops.push({ kind: "stroke", t, stroke: open, layers: strokeTargets(open.style.layer), cost: strokeCost(open.style, open.samples) });
          this.steps.push({ t, ops: this.ops.length });
          close(t);
          break;
        case "stroke_cancel":
          if ((open as WetStroke | null)?.id === e.id) close(t);
          break;
        case "fill_tap":
          this.fills.push({ t, x: e.x, y: e.y, color: e.color, rect: e.rect });
          tint(e.color);
          break;
        case "layer_snapshot":
          // the pictures of one fill or undo appear together
          if (endsMark(events, i)) group = t;
          else if (events[i - 1]?.type === "fill_tap") group = this.times[i - 1]!;
          this.ops.push({ kind: "picture", t: group, url: e.png, layers: [e.layer], cost: PICTURE_COST });
          if (this.steps[this.steps.length - 1]?.t === group && !endsMark(events, i)) this.steps[this.steps.length - 1]!.ops = this.ops.length;
          else this.steps.push({ t: group, ops: this.ops.length });
          break;
        case "stencil":
          // the same mask can be laid down again: one copy of its picture is enough
          if (!this.stencils.has(e.id)) this.stencils.set(e.id, e.png);
          break;
        case "paper":
          this.papers.push({ t, color: e.color });
          break;
        case "feed": {
          const entry: LogEntry = { t, item: { ...e.item }, grown: [{ t, length: e.item.text.length }] };
          this.log.push(entry);
          this.said.set(e.item.id, entry);
          this.talk.push({ t });
          if (e.item.kind === "note") note = entry;
          if (e.item.kind === "look") this.ticks.push({ t, kind: "look", text: e.item.text });
          if (e.item.kind === "nudge") this.ticks.push({ t, kind: "message", text: e.item.text });
          break;
        }
        case "feed_append": {
          const entry = this.said.get(e.id);
          if (!entry) break;
          entry.item.text += e.text;
          entry.grown.push({ t, length: entry.item.text.length });
          this.talk.push({ t });
          break;
        }
        case "status":
          this.statuses.push({ t, status: e.status });
          break;
        case "finished":
          this.finishes.push({ t, title: e.title, statement: e.statement });
          this.ticks.push({ t, kind: "finish", text: e.title });
          break;
      }
    });
  }

  /** How many ops are on the sheet at `t`. */
  opsAt(t: number): number {
    return countUntil(this.ops, t);
  }

  /** The stroke whose ink is still wet at `t`, and how many of its samples have been drawn. */
  wetAt(t: number): { stroke: WetStroke; count: number } | null {
    const s = last(this.strokes, t);
    if (!s || t >= s.until) return null;
    return { stroke: s, count: last(s.beats, t)?.count ?? 0 };
  }

  paperAt(t: number): string {
    return last(this.papers, t)?.color ?? this.meta.canvas.paper;
  }

  /** Where the pen is and what it holds. Before its first move it rests in the corner. */
  penAt(t: number): { x: number; y: number; down: boolean; style: StrokeStyle | null } {
    const { width, height } = this.meta.canvas;
    const p = last(this.pens, t) ?? { x: Math.round(width * 0.92), y: Math.round(height * 0.92), down: false };
    return { x: p.x, y: p.y, down: p.down, style: last(this.strokes, t)?.style ?? null };
  }

  /** Whether the pen is in the artist's hand: not before its first move, nor once the drawing is signed. */
  penOutAt(t: number): boolean {
    const moved = last(this.pens, t);
    return moved !== null && (last(this.finishes, t)?.t ?? -1) < moved.t;
  }

  /** The fills poured after `from`, up to `to`. */
  fillsBetween(from: number, to: number) {
    return this.fills.slice(countUntil(this.fills, from), countUntil(this.fills, to));
  }

  statusAt(t: number): Status | null {
    return last(this.statuses, t)?.status ?? null;
  }

  /** What is known of the drawing as a whole. The list of recordings may say less, or less exactly, than the events do. */
  get whole(): SessionMeta {
    const end = this.statuses[this.statuses.length - 1]?.status;
    if (!end) return this.meta;
    const elapsedMs = this.meta.elapsedMs ?? (this.meta.finishedAt ? undefined : this.raw[this.raw.length - 1]);
    return { ...this.meta, marks: end.marks, turns: end.turn, tokens: end.tokens, ...(elapsedMs ? { elapsedMs } : {}) };
  }

  finishAt(t: number): { title: string; statement: string | null } | null {
    return last(this.finishes, t);
  }

  /** How often the log had changed by `t`: as long as this stays the same, so does the log. */
  talkAt(t: number): number {
    return countUntil(this.talk, t);
  }

  /** How many lines the log has at `t`. */
  logAt(t: number): number {
    return countUntil(this.log, t);
  }

  /** A line of the log as it read at `t` (thinking streams in word by word). */
  logItem(i: number, t: number): FeedItem {
    const { item, grown } = this.log[i]!;
    const length = last(grown, t)?.length ?? 0;
    return length === item.text.length ? item : { ...item, text: item.text.slice(0, length) };
  }

  /** The ink color of a note: that of the first stroke or fill made under it. */
  tintOf(id: number): string | undefined {
    return this.said.get(id)?.tint;
  }

  /** The note the artist was working under at `t`. */
  noteAt(t: number): string | null {
    for (let i = this.logAt(t) - 1; i >= 0; i--) if (this.log[i]!.item.kind === "note") return this.log[i]!.item.text;
    return null;
  }

  /** The time of the next step after `t`, or the end. */
  stepAfter(t: number): number {
    return this.steps[countUntil(this.steps, t)]?.t ?? this.duration;
  }

  /** The time of the last step before `t`, or the start. */
  stepBefore(t: number): number {
    let i = countUntil(this.steps, t) - 1;
    if (i >= 0 && this.steps[i]!.t >= t) i--;
    return this.steps[i]?.t ?? 0;
  }

  /** What the session's own clock said at replay time `t`, in ms. */
  sessionClock(t: number): number {
    return translate(this.times, this.raw, t);
  }

  /** The replay time a timelapse shows when it is `u` (0..1) of the way through. */
  filmAt(u: number): number {
    return translate(this.film, this.times, u * (this.film[this.film.length - 1] ?? 0));
  }
}

/** Read a time off one clock and give it on another; both list the same events. */
function translate(from: readonly number[], to: readonly number[], t: number): number {
  let lo = 0;
  let hi = from.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (from[mid]! <= t) lo = mid + 1;
    else hi = mid;
  }
  if (!from.length) return 0;
  if (lo === 0) return from[0]! > 0 ? (to[0]! * Math.max(0, t)) / from[0]! : 0;
  if (lo === from.length) return to[lo - 1]!;
  const share = (t - from[lo - 1]!) / (from[lo]! - from[lo - 1]!);
  return to[lo - 1]! + (to[lo]! - to[lo - 1]!) * share;
}

/**
 * How busy the pen was along the bar: marks per slice of time, 0..1, a little smoothed.
 * The root keeps a slow passage visible next to a flurry.
 */
export function density(steps: readonly Step[], duration: number, slices: number): number[] {
  const counts = new Array<number>(slices).fill(0);
  if (duration <= 0) return counts;
  for (const s of steps) counts[Math.min(slices - 1, Math.floor((s.t / duration) * slices))]!++;
  const smooth = counts.map((c, i) => (c * 2 + (counts[i - 1] ?? 0) + (counts[i + 1] ?? 0)) / 4);
  const top = Math.max(...smooth);
  return top > 0 ? smooth.map((c) => Math.sqrt(c / top)) : smooth;
}
