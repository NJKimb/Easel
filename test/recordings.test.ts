// Recordings: what is kept, playing one back on the server, and carrying on with one.
import { createCanvas, type Canvas } from "@napi-rs/canvas";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Archive, IN_PROGRESS } from "../src/server/archive.js";
import { beginDrawing, earlierDrawing, viewerControls } from "../src/server/controls.js";
import { PenDriver } from "../src/server/pen.js";
import { Playback, readRecording } from "../src/server/playback.js";
import { Recorder } from "../src/server/recorder.js";
import type { DrawingRequest, Runner } from "../src/server/runner.js";
import { Studio } from "../src/server/studio.js";
import { runTool, type ToolEnv } from "../src/server/tools.js";
import { BRUSHES, LAYERS } from "../src/shared/types.js";

const sheet = { width: 320, height: 240, paper: "#fbf8f1" };
const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

function easel() {
  const dir = mkdtempSync(join(tmpdir(), "easel-rec-"));
  temps.push(dir);
  const studio = new Studio(sheet, "runner", { maxMarks: 500, maxTurns: 50 });
  studio.setSpeed(0);
  const pen = new PenDriver(studio);
  const recorder = new Recorder(studio, dir);
  const env: ToolEnv = { studio, pen, mode: "runner", imageFormat: "png", glimpses: false };
  /** what the runner was asked to do */
  const asked: DrawingRequest[] = [];
  const runner = {
    halt: () => {},
    settled: async () => {},
    resolve: (model?: string, effort?: string) => ({ model: model ?? "fake", effort: effort ?? "high" }),
    begin: (req: DrawingRequest) => {
      asked.push(req);
      studio.setReference(req.reference ?? null);
      studio.setStatus({ state: "thinking" });
    },
  } as unknown as Runner;
  const tool = async (name: string, input: unknown = {}) => {
    const r = await runTool(name, input, env);
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
  };
  const begin = (prompt: string) => beginDrawing({ studio, recorder, runner }, { prompt, sheet });
  return { dir, studio, pen, recorder, env, runner, asked, tool, begin };
}

/** The most any channel of any pixel differs. Recorded samples are rounded, so edges may be a shade off. */
function difference(a: Canvas, b: Canvas): number {
  const [p, q] = [a, b].map((c) => c.getContext("2d").getImageData(0, 0, c.width, c.height).data);
  let worst = 0;
  for (let i = 0; i < p.length; i++) worst = Math.max(worst, Math.abs(p[i] - q[i]));
  return worst;
}

const line = (y: number, tool = "ink", more: object = {}) => ({ tool, strokes: [{ points: [[20, y], [160, y + 14], [300, y]] }], ...more });

describe("playing a recording back", () => {
  it("rebuilds a drawing that used the whole kit", async () => {
    const { studio, recorder, tool, begin } = easel();
    begin("everything");
    await tool("draw", { tool: "ink", strokes: [{ points: [[40, 40], [280, 40], [280, 200], [40, 200], [40, 40]] }] });
    await tool("fill", { x: 150, y: 120, color: "ochre" });
    for (const [i, brush] of BRUSHES.filter((b) => b !== "eraser").entries()) await tool("draw", line(20 + i * 20, brush, { color: "teal" }));
    await tool("draw", line(120, "brush", { color: "crimson", size: 90, inside: [150, 120] }));
    await tool("set_paper", { color: "sky" });
    await tool("draw", line(60, "charcoal"));
    await tool("undo", { count: 1 });
    await tool("draw", line(150, "eraser", { size: 30 }));
    await tool("draw", line(170, "smudge", { size: 24 }));
    await tool("clear_layer", { layer: "sketch" });
    await tool("finish", { title: "Everything" });

    const playback = (await Playback.open(new Archive(recorder.root), recorder.current!.id))!;
    await playback.toEnd();
    expect(playback.recording.events.some((e) => e.type === "stencil")).toBe(true);
    expect([playback.problems, playback.recording.skipped]).toEqual([0, 0]);
    expect(playback.paper).toBe(studio.paper);
    expect(difference(playback.view(), studio.view())).toBeLessThan(40);
    for (const l of LAYERS) expect(difference(playback.layers[l], studio.layers[l]), l).toBeLessThan(130); // see-through edge pixels are touchy
  });

  it("goes to any moment, forwards and back", async () => {
    const { studio, recorder, tool, begin } = easel();
    begin("steps");
    const seen: Canvas[] = [];
    const counts: number[] = [];
    const archive = new Archive(recorder.root);
    for (const y of [50, 100, 150]) {
      await tool("draw", line(y));
      seen.push(studio.view());
      counts.push((await readRecording(archive, recorder.current!.id))!.events.length);
    }
    const playback = (await Playback.open(archive, recorder.current!.id))!;
    for (const i of [2, 0, 1]) {
      await playback.to(counts[i]);
      expect(difference(playback.view(), seen[i])).toBeLessThan(40);
    }
    await playback.toTime(-1);
    expect(playback.position).toBe(0);
    await playback.toTime(Infinity);
    expect(difference(playback.view(), seen[2])).toBeLessThan(40);
  });

  it("shows the part of a stroke that is still being drawn", async () => {
    const { recorder, tool, begin } = easel();
    begin("half");
    await tool("draw", line(100));
    const playback = (await Playback.open(recorder, recorder.current!.id))!;
    const blank = playback.view();
    await playback.to(playback.recording.events.findIndex((e) => e.type === "stroke_end"));
    expect(difference(playback.view(), blank)).toBeGreaterThan(100);
    expect(difference(playback.layers.lines, createCanvas(320, 240))).toBe(0); // still wet
  });

  it("survives a recording cut short or scribbled over", async () => {
    const { studio, recorder, tool, begin, dir } = easel();
    begin("broken");
    await tool("draw", line(50));
    const { id } = recorder.current!;
    const before = studio.view();
    recorder.end();
    const events = join(dir, id, "events.jsonl");
    appendFileSync(
      events,
      [
        "not json",
        "null",
        "[]",
        '{"t":1}',
        '{"t":9,"type":"stroke_begin","id":7,"style":{"brush":"laser","color":"#000000","size":4,"opacity":1,"layer":"paint","seed":1}}',
        '{"t":9,"type":"stroke_begin","id":7,"style":{"brush":"ink","color":"#000000","size":1e9,"opacity":1,"layer":"paint","seed":1}}',
        '{"t":9,"type":"layer_snapshot","layer":"paint","png":"/api/sessions/x/files/gone.png"}',
        '{"t":9,"type":"layer_snapshot","layer":"paint","png":"/api/sessions/x/files/../../secret.png"}',
        '{"t":9,"type":"layer_snapshot","layer":"paint","png":"file:///C:/secret.png"}',
        '{"t":9,"type":"stroke_begin","id":8,"style":{"brush":"ink","color":"#000000","size":4,"opacity":1,"layer":"lines","seed":1}}',
        '{"t":9,"type":"pen","id":8,"x":1,"y":1,"down":true,"samples":[[10,10,1,0],[1e12,10,1,5],["x"],null]}',
        '{"t":9,"type":"stroke_e', // the crash
      ].join("\n"),
    );
    const playback = (await Playback.open(recorder, id))!;
    await playback.toEnd();
    expect(playback.recording.skipped).toBe(7);
    expect(playback.problems).toBe(3);
    const undone = playback.recording.events.at(-1)!;
    expect(undone.type === "pen" && undone.samples).toEqual([[10, 10, 1, 0]]);
    // the last stroke never ended, so it isn't on its layer
    const c = createCanvas(320, 240);
    c.getContext("2d").drawImage(playback.layers.lines, 0, 0);
    expect(difference(c, studio.layers.lines)).toBeLessThan(130);
    expect(before.width).toBe(playback.width);
  });

  it("reads images only from its own folder, even when the recording was renamed", async () => {
    const { recorder, tool, begin, dir } = easel();
    begin("mine");
    await tool("draw", { tool: "ink", strokes: [{ ellipse: { cx: 160, cy: 120, rx: 60, ry: 60 } }] });
    await tool("fill", { x: 160, y: 120, color: "red" });
    const { id } = recorder.current!;
    recorder.end();
    const copy = join(dir, "renamed");
    mkdirSync(join(copy, "files"), { recursive: true });
    for (const f of ["session.json", "events.jsonl"]) writeFileSync(join(copy, f), readFileSync(join(dir, id, f)));
    for (const f of readdirSync(join(dir, id, "files"))) writeFileSync(join(copy, "files", f), readFileSync(join(dir, id, "files", f)));
    rmSync(join(dir, id), { recursive: true });
    const playback = (await Playback.open(recorder, "renamed"))!;
    await playback.toEnd();
    expect(playback.problems).toBe(0);
    expect([...playback.view().getContext("2d").getImageData(160, 120, 1, 1).data.slice(0, 3)]).toEqual([0xd2, 0x3a, 0x2f]);
  });
});

describe("carrying on with an earlier drawing", () => {
  it("starts from its layers, and undo stops there", async () => {
    const { studio, recorder, runner, asked, tool, begin } = easel();
    begin("first");
    await tool("draw", line(60));
    await tool("draw", line(90, "pencil"));
    await tool("set_paper", { color: "navy" });
    const old = studio.view();
    const { id } = recorder.current!; // never signed

    const control = viewerControls({ studio, recorder, runner, sheet: { width: 100, height: 100, paper: "#ffffff" } });
    expect(await control({ type: "start", prompt: "add a moon", continueFrom: id })).toEqual({ ok: true });
    expect(asked.at(-1)).toMatchObject({ prompt: "add a moon", onSheet: { title: null, prompt: "first" } });
    const next = recorder.current!;
    expect(next).toMatchObject({ continuedFrom: id, canvas: { width: 320, height: 240, paper: studio.paper } });
    expect(next.id).not.toBe(id);
    expect(studio.marks).toHaveLength(0);
    expect(studio.blank).toBe(false);
    expect(difference(studio.view(), old)).toBeLessThan(40);

    const start = studio.view();
    await tool("draw", line(150, "brush", { color: "yellow", size: 40 }));
    await tool("clear_layer", { layer: "lines" });
    expect(difference(studio.view(), start)).toBeGreaterThan(100);
    await tool("undo", { count: 10 });
    expect(difference(studio.view(), start)).toBeLessThanOrEqual(1);

    await tool("draw", line(180, "marker", { color: "pink" }));
    const playback = (await Playback.open(recorder, next.id))!;
    await playback.to(4); // the four layers come first
    expect(difference(playback.view(), start)).toBeLessThanOrEqual(1);
    await playback.toEnd();
    expect(difference(playback.view(), studio.view())).toBeLessThan(40);

    studio.reset(sheet);
    expect(studio.blank).toBe(true);
  });

  it("keeps the reference image it was drawn from", async () => {
    const { studio, recorder, runner, asked, tool } = easel();
    const png = createCanvas(30, 20);
    png.getContext("2d").fillRect(0, 0, 30, 20);
    const reference = { data: png.encodeSync("png").toString("base64"), mediaType: "image/png", width: 30, height: 20 };
    beginDrawing({ studio, recorder, runner }, { prompt: "the photo", sheet, reference });
    const { id, reference: url } = recorder.current!;
    expect(url).toMatch(new RegExp(`^/api/sessions/${id}/files/\\d+\\.png$`));
    expect(existsSync(recorder.sessionFile(id, `files/${url!.split("/").pop()}`)!)).toBe(true);
    await tool("draw", line(60));
    expect((await earlierDrawing({ studio, recorder, runner }, id))!.reference).toMatchObject({ width: 30, height: 20 });
    const control = viewerControls({ studio, recorder, runner, sheet });
    await control({ type: "start", prompt: "more", continueFrom: id });
    expect(asked.at(-1)!.reference).toMatchObject({ width: 30, height: 20 });
  });

  it("only counts the last of several starts, and says what is wrong", async () => {
    const { studio, recorder, runner, asked, tool, begin } = easel();
    begin("first");
    await tool("draw", line(60));
    const { id } = recorder.current!;
    recorder.end();
    const control = viewerControls({ studio, recorder, runner, sheet });
    const count = asked.length;
    const slow = control({ type: "start", prompt: "one", continueFrom: id });
    expect(control({ type: "start", prompt: "two" })).toEqual({ ok: true });
    expect(await slow).toMatchObject({ ok: false });
    expect(asked.slice(count).map((r) => r.prompt)).toEqual(["two"]);
    expect(await control({ type: "start", prompt: "x", continueFrom: "nothing-like-it" })).toMatchObject({ ok: false });
    expect(await control({ type: "start", prompt: " ", continueFrom: id })).toMatchObject({ ok: false });
    expect(recorder.current!.prompt).toBe("two");
  });
});

describe("what a recording keeps", () => {
  it("records turns, tokens and time, and is whole at every moment", async () => {
    const { studio, recorder, tool, begin, dir } = easel();
    begin("Kept!");
    const { id } = recorder.current!;
    const read = () => JSON.parse(readFileSync(join(dir, id, "session.json"), "utf8"));
    expect(read()).toMatchObject({ id, prompt: "Kept!", marks: 0, turns: 0, finishedAt: null, reference: null, continuedFrom: null });
    studio.setStatus({ turn: 3 });
    studio.addTokens({ input: 100, output: 20 });
    await tool("draw", line(60));
    expect(recorder.list()[0]).toMatchObject({ id, marks: 1, turns: 3 }); // the one in progress, up to the minute
    await tool("finish", { title: "Kept", statement: "Well." });
    expect(read()).toMatchObject({ marks: 1, turns: 3, tokens: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 }, title: "Kept", statement: "Well." });
    expect(read().elapsedMs).toBeGreaterThanOrEqual(0);
    recorder.end();
    expect(readdirSync(join(dir, id)).sort()).toEqual(["events.jsonl", "files", "final.png", "session.json"]);
  });

  it("saves the picture when the artist lets go of an unsigned drawing", async () => {
    const { studio, recorder, tool, begin, dir } = easel();
    begin("unsigned");
    await tool("draw", line(60));
    studio.setStatus({ state: "error" });
    const file = join(dir, recorder.current!.id, "final.png");
    for (let i = 0; i < 200 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 10));
    expect(existsSync(file)).toBe(true);
    expect(new Archive(dir).list()[0]).toMatchObject({ marks: 1 });
  });

  it("saves the last marks too, though nothing happens after them", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { recorder, tool, begin, dir } = easel();
      begin("quiet");
      const { id } = recorder.current!;
      const marks = () => JSON.parse(readFileSync(join(dir, id, "session.json"), "utf8")).marks;
      await tool("draw", line(60));
      await vi.advanceTimersByTimeAsync(14_000);
      expect(marks()).toBe(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(marks()).toBe(1);
      expect(vi.getTimerCount()).toBe(0); // and rests until something happens again
    } finally {
      vi.useRealTimers();
    }
  });

  it("never gives two recorders the same folder for the same thing in the same second", () => {
    const { recorder, studio, dir } = easel();
    const other = new Recorder(studio, dir);
    const ids = [recorder, other, recorder, other].map((r) => r.freshId("same"));
    expect(new Set(ids).size).toBe(4);
  });

  it("gives drawings begun in the same second folders of their own", () => {
    const { recorder, begin } = easel();
    const ids = ["same", "same", "same"].map((p) => (begin(p), recorder.current!.id));
    expect(new Set(ids).size).toBe(3);
    expect(Recorder.newId("  Ça va? A very long prompt that goes on and on, far past the limit")).toMatch(/^\d{8}-\d{6}-[a-z0-9]+(-[a-z0-9]+)*$/);
  });
});

describe("a limit on what the recordings take up", () => {
  const MB = 1024 * 1024;
  const size = (dir: string): number => readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? size(join(dir, e.name)) : statSync(join(dir, e.name)).size), 0);

  it("knows what they take, also of one that doesn't say", async () => {
    const { dir, recorder, tool, begin } = easel();
    begin("first");
    await tool("draw", line(60));
    await tool("look");
    const first = recorder.current!.id;
    recorder.end();
    begin("second");
    await tool("draw", line(90));
    expect(recorder.storedBytes() / size(join(dir, first))).toBeCloseTo(1, 1);
    recorder.end();
    const said = recorder.storedBytes();
    expect(said / size(dir)).toBeCloseTo(1, 1);
    // one from before Easel wrote it down
    const file = join(dir, first, "session.json");
    const { bytes, ...old } = JSON.parse(readFileSync(file, "utf8"));
    expect(bytes).toBeGreaterThan(0);
    writeFileSync(file, JSON.stringify(old));
    expect(new Archive(dir).storedBytes() / said).toBeCloseTo(1, 1);
    rmSync(join(dir, first), { recursive: true });
    expect(new Archive(dir).storedBytes()).toBeLessThan(said);
  });

  it("says so again when a drawing that got room reaches it once more", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easel-rec-"));
    temps.push(dir);
    const studio = new Studio(sheet, "runner", { maxMarks: 500, maxTurns: 50 });
    const full = vi.fn();
    const recorder = new Recorder(studio, dir, { maxBytes: 4 * MB }, { full });
    const draw = async (label: string, mb: number) => {
      if (label) recorder.begin({ id: recorder.freshId(label), mode: "runner", prompt: label, model: null, effort: null, canvas: studio.spec });
      for (let i = 0; i < mb; i++) studio.addFeed("note", "x".repeat(MB));
      await new Promise((r) => setImmediate(r));
      return recorder.current!.id;
    };
    const old = await draw("old", 2);
    await draw("new", 2);
    expect(full).toHaveBeenCalledTimes(1);
    expect(await recorder.discard(old)).toEqual({ ok: true });
    expect(recorder.isFull()).toBe(false); // Resume asks this
    await draw("", 1);
    expect(full).toHaveBeenCalledTimes(1);
    await draw("", 1);
    expect(full).toHaveBeenCalledTimes(2);
    recorder.end();
  });

  it("measures one whose last save failed", async () => {
    const { dir, recorder, tool, begin } = easel();
    begin("first");
    await tool("draw", line(60));
    const { id } = recorder.current!;
    // a folder in the way of the new session.json
    mkdirSync(join(dir, id, "session.json.tmp"));
    const complaint = vi.spyOn(console, "error").mockImplementation(() => undefined);
    recorder.end();
    expect(complaint).toHaveBeenCalled();
    complaint.mockRestore();
    expect(recorder.storedBytes() / size(join(dir, id))).toBeCloseTo(1, 1);
    expect(await recorder.discard(id)).toEqual({ ok: true });
  });

  it("says once that they have reached it, and soon writes nothing more", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easel-rec-"));
    temps.push(dir);
    const studio = new Studio(sheet, "mcp", { maxMarks: 500, maxTurns: 50 });
    const full = vi.fn();
    const recorder = new Recorder(studio, dir, { maxBytes: 2 * MB }, { full });
    const begin = () => recorder.begin({ id: recorder.freshId("big"), mode: "mcp", prompt: "big", model: null, effort: null, canvas: studio.spec });
    const write = async () => {
      studio.addFeed("note", "x".repeat(MB));
      await new Promise((r) => setImmediate(r));
    };
    begin();
    await write();
    expect([recorder.isFull(), full.mock.calls.length]).toEqual([false, 0]);
    for (let i = 0; i < 12; i++) await write();
    expect([recorder.isFull(), full.mock.calls.length]).toEqual([true, 1]);
    const first = recorder.current!.id;
    recorder.end();
    expect(size(dir)).toBeLessThan(8 * MB);
    expect(recorder.isFull()).toBe(true);

    // what is deleted makes room again
    begin();
    await recorder.discard(first);
    await write();
    expect([recorder.isFull(), full.mock.calls.length]).toEqual([false, 1]);
    recorder.end();
  });
});

describe("the archive", () => {
  const meta = (id: string, startedAt: string, more: object = {}) => JSON.stringify({ id, mode: "runner", prompt: id, model: null, effort: null, canvas: sheet, startedAt, finishedAt: null, title: null, statement: null, marks: 0, ...more });
  function archive(sessions: Record<string, string>) {
    const dir = mkdtempSync(join(tmpdir(), "easel-arc-"));
    temps.push(dir);
    for (const [id, json] of Object.entries(sessions)) {
      mkdirSync(join(dir, id));
      writeFileSync(join(dir, id, "session.json"), json);
    }
    return { dir, archive: new Archive(dir) };
  }

  it("lists newest first and passes over what it can't read", () => {
    const { dir, archive: a } = archive({
      old: meta("old", "2026-01-01T00:00:00.000Z"),
      moved: meta("another-id", "2026-03-01T00:00:00.000Z"),
      cut: '{"id": "cut", "star',
      odd: '{"id": "odd"}',
      ".trash": meta(".trash", "2026-09-01T00:00:00.000Z"),
    });
    writeFileSync(join(dir, "note.txt"), "hello");
    expect(a.list().map((m) => m.id)).toEqual(["moved", "old"]);
    writeFileSync(join(dir, "old", "session.json"), meta("old", "2026-04-01T00:00:00.000Z", { title: "Changed" }));
    expect(a.list().map((m) => m.title ?? m.id)).toEqual(["Changed", "moved"]);
    expect(new Archive(join(dir, "nowhere")).list()).toEqual([]);
  });

  it("finds only a recording's own files", () => {
    const { dir, archive: a } = archive({ one: meta("one", "2026-01-01T00:00:00.000Z") });
    writeFileSync(join(dir, "session.json"), "{}");
    mkdirSync(join(dir, "one", "files"));
    expect(a.sessionFile("one", "session.json")).toBeTruthy();
    for (const [id, rel] of [["..", "session.json"], [".", "session.json"], ["one", "files/.."], ["one", "files/../session.json"], ["one", "../session.json"], ["one", "session.json.tmp"], ["one/..", "session.json"], ["", "session.json"]]) {
      expect(a.sessionFile(id, rel), `${id} ${rel}`).toBeNull();
    }
    expect(a.find("..")).toBeNull();
  });

  it("erases a drawing that was cut short when the site went down", async () => {
    const { dir, archive: a } = archive({ crashed: meta("crashed", "2026-01-02T00:00:00.000Z") });
    writeFileSync(join(dir, "crashed", IN_PROGRESS), String(process.ppid)); // from before the marker was empty: a number another program has by now
    expect(await a.discard("crashed")).toEqual({ ok: true });
    expect(a.list()).toEqual([]);
  });

  it("erases a recording, but not the one on the easel", async () => {
    const { recorder, begin, dir } = easel();
    begin("one");
    const first = recorder.current!.id;
    begin("two");
    expect(await recorder.discard(recorder.current!.id)).toMatchObject({ ok: false, reason: "current" });
    for (const id of ["..", ".trash", `${first}.`, first.toUpperCase(), "nope"]) expect(await recorder.discard(id), id).toMatchObject({ ok: false, reason: "missing" });
    expect(await recorder.discard(first)).toEqual({ ok: true });
    expect([existsSync(join(dir, first)), readdirSync(join(dir, ".trash"))]).toEqual([false, []]);
    expect(recorder.list().map((m) => m.prompt)).toEqual(["two"]);
  });
});
