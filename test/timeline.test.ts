import { describe, expect, it } from "vitest";
import type { ServerMsg, SessionMeta, Status } from "../src/shared/protocol.js";
import type { StrokeStyle } from "../src/shared/types.js";
import { countUntil, density, FILM_PACE, parseEvents, REPLAY_PACE, squeeze, Timeline, type Recorded } from "../src/viewer/timeline.js";

const meta: SessionMeta = {
  id: "s", mode: "runner", prompt: "a tree", model: "m", effort: null, canvas: { width: 200, height: 100, paper: "#ffffff" },
  startedAt: "2026-12-22T10:00:00.000Z", finishedAt: null, title: null, statement: null, marks: 0,
};
const ink: StrokeStyle = { brush: "ink", color: "#112233", size: 4, opacity: 1, layer: "lines", seed: 1 };
const at = (t: number, e: ServerMsg): Recorded => ({ t, ...e });
const note = (t: number, id: number, text: string) => at(t, { type: "feed", item: { id, kind: "note", text, at: t } });
/** A stroke of two samples: pen down at `t`, up 40 ms later. */
const stroke = (t: number, id: number, style = ink): Recorded[] => [
  at(t, { type: "stroke_begin", id, style }),
  at(t + 10, { type: "pen", x: 10, y: 10, down: true, id, samples: [[10, 10, 1, 0]] }),
  at(t + 30, { type: "pen", x: 60, y: 10, down: true, id, samples: [[60, 10, 1, 20]] }),
  at(t + 40, { type: "stroke_end", id }),
];

describe("parseEvents", () => {
  it("skips a line cut short by a crash, and blank ones", () => {
    const events = parseEvents('{"t":0,"type":"paper","color":"#fff"}\n\n{"t":5,"type":"stroke_end","id":1}\n{"t":9,"type":"pe');
    expect(events.map((e) => e.type)).toEqual(["paper", "stroke_end"]);
  });
});

describe("squeezing the clock", () => {
  it("cuts long waits short and leaves the hand's own pace alone", () => {
    const events = [note(500, 1, "go"), ...stroke(60_500, 1), ...stroke(61_000, 2)];
    const times = squeeze(events, REPLAY_PACE);
    expect(times[0]).toBe(0);
    expect(times[1]).toBe(REPLAY_PACE.gap);
    expect(times[4]! - times[1]!).toBe(40);
    expect(times[5]! - times[4]!).toBe(460);
  });

  it("caps a long stretch of streamed thinking as a whole", () => {
    const thinking = Array.from({ length: 200 }, (_, i) => at(i * 400, { type: "feed_append", id: 1, text: "hm " }));
    const events = [...thinking, ...stroke(80_000, 1)];
    const times = squeeze(events, REPLAY_PACE);
    expect(times[200]).toBeCloseTo(REPLAY_PACE.quiet);
    expect(squeeze(events, FILM_PACE)[200]).toBeCloseTo(FILM_PACE.quiet);
  });

  it("never runs backwards, and gives every mark its moment even at instant speed", () => {
    const events = [...stroke(10, 1), ...stroke(5, 2)].map((e) => ({ ...e, t: e.type === "stroke_end" ? 3 : 10 }));
    const times = squeeze(events, REPLAY_PACE);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(times[7]! - times[3]!).toBeGreaterThanOrEqual(REPLAY_PACE.mark);
  });
});

describe("Timeline", () => {
  it("knows what is dry, what is wet and where the pen is at any moment", () => {
    const tl = new Timeline(meta, [note(0, 1, "trunk"), ...stroke(100, 1), ...stroke(300, 2)]);
    expect(tl.opsAt(139)).toBe(0);
    expect(tl.wetAt(120)).toMatchObject({ stroke: { id: 1 }, count: 1 });
    expect(tl.wetAt(135)).toMatchObject({ count: 2 });
    expect(tl.opsAt(140)).toBe(1);
    expect(tl.wetAt(140)).toBeNull();
    expect(tl.penAt(50)).toMatchObject({ down: false, style: null });
    expect(tl.penOutAt(50)).toBe(false);
    expect(tl.penAt(130)).toMatchObject({ x: 60, down: true, style: ink });
    expect(tl.steps.map((s) => s.t)).toEqual([140, 340]);
    expect([tl.stepAfter(0), tl.stepAfter(140), tl.stepAfter(340)]).toEqual([140, 340, 340]);
    expect([tl.stepBefore(340), tl.stepBefore(200), tl.stepBefore(140)]).toEqual([140, 140, 0]);
  });

  it("shows a cancelled stroke only while it lasted, and an unfinished one until the end", () => {
    const [begin, first] = stroke(100, 1);
    const tl = new Timeline(meta, [note(0, 1, "x"), begin!, first!, at(150, { type: "stroke_cancel", id: 1 }), ...stroke(200, 2).slice(0, 3)]);
    expect(tl.ops).toHaveLength(0);
    expect(tl.wetAt(149)?.stroke.id).toBe(1);
    expect(tl.wetAt(150)).toBeNull();
    expect(tl.wetAt(229)?.stroke.id).toBe(2);
    expect(tl.wetAt(tl.duration)).toBeNull();
  });

  it("takes the pictures of an undo as one step, and those of a fill together with its tap", () => {
    const png = (t: number, layer: "paint" | "lines", url: string) => at(t, { type: "layer_snapshot", layer, png: url });
    const tl = new Timeline(meta, [
      ...stroke(0, 1),
      at(200, { type: "fill_tap", x: 5, y: 5, color: "#ff0000", rect: null }),
      png(215, "paint", "fill"),
      note(900, 1, "undo"),
      png(1000, "paint", "a"),
      png(1020, "lines", "b"),
    ]);
    expect(tl.steps.map((s) => s.ops)).toEqual([1, 2, 4]);
    expect(tl.opsAt(200)).toBe(2);
    expect(tl.opsAt(tl.steps[2]!.t)).toBe(4);
    expect(tl.fillsBetween(100, 300)).toHaveLength(1);
  });

  it("lets the log read as it did, word by word, and jumps to a note's ink", () => {
    const tl = new Timeline(meta, [
      at(0, { type: "feed", item: { id: 1, kind: "thinking", text: "A", at: 0 } }),
      at(100, { type: "feed_append", id: 1, text: " tree" }),
      at(200, { type: "feed_append", id: 1, text: " it is" }),
      note(300, 2, "trunk"),
      ...stroke(400, 1),
    ]);
    expect(tl.logItem(0, 0).text).toBe("A");
    expect(tl.logItem(0, 150).text).toBe("A tree");
    expect(tl.logItem(0, 9999).text).toBe("A tree it is");
    expect([tl.logAt(250), tl.logAt(300)]).toEqual([1, 2]);
    expect(tl.talkAt(150)).toBe(2);
    expect(tl.tintOf(2)).toBe(ink.color);
    expect([tl.noteAt(299), tl.noteAt(420)]).toEqual([null, "trunk"]);
  });

  it("reads the time off the session's clock and the timelapse's", () => {
    const tl = new Timeline(meta, [note(1000, 1, "a"), ...stroke(61_000, 1)]);
    expect(tl.sessionClock(0)).toBe(1000);
    expect(tl.sessionClock(tl.duration)).toBe(61_040);
    expect([tl.filmAt(0), tl.filmAt(1)]).toEqual([0, tl.duration]);
    // the wait takes most of the replay, but little of the timelapse
    expect(tl.filmAt(0.65)).toBeGreaterThan(REPLAY_PACE.gap);
  });

  it("takes the figures from the events, which know more than an old list of recordings", () => {
    const tokens = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };
    const status = { state: "drawing", turn: 7, maxTurns: 0, marks: 12, maxMarks: 100, tokens, model: "m", sessionId: "s", speed: 1 } as unknown as Status;
    expect(new Timeline(meta, [note(0, 1, "a"), at(5000, { type: "status", status })]).whole).toMatchObject({ prompt: "a tree", marks: 12, turns: 7, tokens, elapsedMs: 5000 });
    expect(new Timeline({ ...meta, marks: 3 }, []).whole.marks).toBe(3);
  });

  it("copes with a recording in which nothing happened", () => {
    const tl = new Timeline(meta, []);
    expect(tl.duration).toBe(0);
    expect([tl.opsAt(0), tl.wetAt(0), tl.statusAt(0), tl.stepAfter(0), tl.stepBefore(0), tl.filmAt(0.5), tl.sessionClock(0)]).toEqual([0, null, null, 0, 0, 0, 0]);
    expect(tl.paperAt(0)).toBe("#ffffff");
  });

  it("follows the paper and lists what the scrub bar marks", () => {
    const tl = new Timeline(meta, [
      note(0, 1, "x"),
      at(100, { type: "paper", color: "#000000" }),
      at(200, { type: "feed", item: { id: 2, kind: "look", text: "Looked", at: 200 } }),
      at(300, { type: "feed", item: { id: 3, kind: "nudge", text: "darker", at: 300 } }),
      at(400, { type: "finished", title: "Night", statement: null }),
    ]);
    expect([tl.paperAt(99), tl.paperAt(100)]).toEqual(["#ffffff", "#000000"]);
    expect(tl.ticks.map((k) => [k.kind, k.text])).toEqual([["look", "Looked"], ["message", "darker"], ["finish", "Night"]]);
    expect([tl.finishAt(399), tl.finishAt(400)?.title]).toEqual([null, "Night"]);
  });
});

describe("the density track", () => {
  it("is highest where the pen was busiest and empty where it rested", () => {
    const steps = [...Array.from({ length: 20 }, (_, i) => ({ t: 100 + i, ops: i })), { t: 900, ops: 20 }];
    const d = density(steps, 1000, 10);
    expect(d).toHaveLength(10);
    expect(Math.max(...d)).toBe(1);
    expect(d[1]).toBe(1);
    expect(d[5]).toBe(0);
    expect(d[9]).toBeGreaterThan(0);
    expect(density([], 0, 4)).toEqual([0, 0, 0, 0]);
  });
});

it("countUntil finds how many entries have happened, ties included", () => {
  const list = [0, 5, 5, 9].map((t) => ({ t }));
  expect([-1, 0, 5, 8, 9].map((t) => countUntil(list, t))).toEqual([0, 1, 3, 3, 4]);
});
