// Files made from a drawing: timelapse GIFs, layered .ora files, and the requests for them.
import { createCanvas, loadImage, type Canvas } from "@napi-rs/canvas";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GifWriter } from "../src/server/gif.js";
import { startHub, type Hub } from "../src/server/http.js";
import { openRaster } from "../src/server/ora.js";
import { PenDriver } from "../src/server/pen.js";
import { readRecording, type PictureEvent } from "../src/server/playback.js";
import { Recorder } from "../src/server/recorder.js";
import { Studio } from "../src/server/studio.js";
import { renderTimelapse, timeline, timelapseProblem } from "../src/server/timelapse.js";
import { runTool } from "../src/server/tools.js";
import { crc32, zip } from "../src/server/zip.js";

/** Read a GIF the way a viewer does: every frame's picture, as 0xRRGGBB, and how long it stays up. */
function readGif(b: Buffer): { width: number; height: number; frames: { delay: number; pixels: Int32Array }[] } {
  expect(b.toString("latin1", 0, 6)).toBe("GIF89a");
  const width = b.readUInt16LE(6);
  const height = b.readUInt16LE(8);
  const screen = new Int32Array(width * height).fill(-1);
  const frames: { delay: number; pixels: Int32Array }[] = [];
  let at = 13;
  let delay = 0;
  let clear = -1;
  const blocks = () => {
    const parts: Buffer[] = [];
    for (let n = b[at++]; n; n = b[at++]) {
      parts.push(b.subarray(at, at + n));
      at += n;
    }
    return Buffer.concat(parts);
  };
  for (;;) {
    const kind = b[at++];
    if (kind === 0x3b) break;
    if (kind === 0x21) {
      const label = b[at++];
      const data = blocks();
      if (label === 0xf9) {
        delay = data.readUInt16LE(1) * 10;
        clear = data[0] & 1 ? data[3] : -1;
      }
      continue;
    }
    expect(kind).toBe(0x2c);
    const [x, y, w, h] = [0, 2, 4, 6].map((o) => b.readUInt16LE(at + o));
    const size = 2 << (b[at + 8] & 7);
    at += 9;
    const table = b.subarray(at, at + size * 3);
    at += size * 3;
    const minBits = b[at++];
    const indexes = unpack(blocks(), minBits);
    expect(indexes).toHaveLength(w * h);
    indexes.forEach((c, i) => {
      if (c !== clear) screen[(y + Math.floor(i / w)) * width + x + (i % w)] = table.readUIntBE(c * 3, 3);
    });
    frames.push({ delay, pixels: screen.slice() });
  }
  expect(at).toBe(b.length);
  return { width, height, frames };
}

function unpack(data: Buffer, minBits: number): number[] {
  const clear = 1 << minBits;
  const out: number[] = [];
  let table: number[][] = [];
  let size = 0;
  let last: number[] | null = null;
  let acc = 0;
  let bits = 0;
  for (const byte of data) {
    acc |= byte << bits;
    bits += 8;
    while (bits >= (size || minBits + 1)) {
      const n = size || minBits + 1;
      const code = acc & ((1 << n) - 1);
      acc >>>= n;
      bits -= n;
      if (code === clear) {
        table = Array.from({ length: clear + 2 }, (_, i) => [i]);
        size = minBits + 1;
        last = null;
        continue;
      }
      if (code === clear + 1) return out;
      const entry: number[] = code < table.length ? table[code] : [...last!, last![0]];
      for (const p of entry) out.push(p);
      if (last && table.length < 4096) table.push([...last, entry[0]]);
      if (table.length === 1 << size && size < 12) size++;
      last = entry;
    }
  }
  throw new Error("the picture data has no end");
}

const pixels = (c: Canvas) => c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
function furthest(shown: Int32Array, rgba: Uint8ClampedArray): number {
  let worst = 0;
  shown.forEach((c, i) => {
    worst = Math.max(worst, Math.abs((c >> 16) - rgba[i * 4]), Math.abs(((c >> 8) & 255) - rgba[i * 4 + 1]), Math.abs((c & 255) - rgba[i * 4 + 2]));
  });
  return worst;
}

describe("the GIF writer", () => {
  it("shows what it was given, repainting only what changed", () => {
    const c = createCanvas(97, 61);
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fbf8f1";
    ctx.fillRect(0, 0, 97, 61);
    const gif = new GifWriter(97, 61);
    gif.add(pixels(c), 100);
    const blank = gif.bytes;
    gif.add(pixels(c), 100); // nothing new: the first frame stays up longer
    expect(gif.frames).toBe(1);
    ctx.fillStyle = "#d23a2f";
    ctx.fillRect(10, 10, 5, 5);
    gif.add(pixels(c), 70);
    expect(gif.bytes - blank).toBeLessThan(60);
    const g = ctx.createLinearGradient(0, 0, 97, 61);
    g.addColorStop(0, "#102040");
    g.addColorStop(1, "#ffd0a0");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 97, 61);
    gif.add(pixels(c), 80, 2);
    const read = readGif(gif.finish());
    expect([read.width, read.height]).toEqual([97, 61]);
    expect(read.frames.map((f) => f.delay)).toEqual([200, 70, 80]);
    expect(read.frames[0].pixels.every((p) => p === 0xfbf8f1)).toBe(true);
    expect(read.frames[1].pixels[12 * 97 + 12]).toBe(0xd23a2f);
    expect(furthest(read.frames.at(-1)!.pixels, pixels(c))).toBeLessThanOrEqual(4);
  });

  it("packs noise and long runs alike", () => {
    // enough of both to fill the code table several times over
    const w = 300;
    const h = 200;
    const rgba = new Uint8ClampedArray(w * h * 4);
    let seed = 1;
    for (let i = 0; i < w * h; i++) {
      seed = Math.imul(seed, 1103515245) + 12345;
      const v = i % (w * 40) < w * 20 ? (seed >>> 16) & 0xff : 128;
      rgba.set([v, 255 - v, v >> 1, 255], i * 4);
    }
    const gif = new GifWriter(w, h);
    gif.add(rgba, 100, 0);
    gif.add(rgba, 100, 0);
    expect(furthest(readGif(gif.finish()).frames.at(-1)!.pixels, rgba)).toBeLessThanOrEqual(4);
  });
});

describe("timelapses", () => {
  const stroke = (id: number, t: number, ms: number): PictureEvent[] => [
    { t, type: "stroke_begin", id, style: { brush: "ink", color: "#000000", size: 4, opacity: 1, layer: "lines", seed: 1 } },
    { t, type: "pen", id, samples: Array.from({ length: ms / 10 + 1 }, (_, i) => [i, 10, 1, i * 10]) },
    { t, type: "stroke_end", id },
  ];

  it("plays strokes at the hand's pace and squeezes the thinking between them", () => {
    // drawn with an instant pen, after thinking for a minute
    const steps = timeline([...stroke(1, 1000, 400), ...stroke(2, 1001, 200), ...stroke(3, 61_000, 200)]);
    const begins = steps.filter((s) => s.event.type === "stroke_begin").map((s) => s.at);
    expect(begins).toEqual([0, 460, 910]);
    expect(steps.at(-1)!.at).toBe(1110);
    const first = steps.filter((s) => s.event.type === "pen" && s.event.id === 1);
    expect(first.length).toBeGreaterThanOrEqual(8); // it grows bit by bit
    expect(first.flatMap((s) => (s.event.type === "pen" ? s.event.samples : []))).toHaveLength(41);
  });

  it("checks what it is asked for", () => {
    expect(timelapseProblem({})).toBeNull();
    expect(timelapseProblem({ seconds: 5, width: 300 })).toBeNull();
    for (const bad of [{ seconds: 0 }, { seconds: NaN }, { seconds: 1e9 }, { width: 10 }, { width: Infinity }]) expect(timelapseProblem(bad), JSON.stringify(bad)).toMatch(/must be a number from/);
  });
});

describe("zip", () => {
  it("stores entries in order, with their checksums", () => {
    expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
    const file = zip([{ name: "mimetype", data: "image/openraster" }, { name: "data/é.txt", data: new Uint8Array([1, 2, 3]) }]);
    const entries = readZip(file);
    expect(Object.keys(entries)).toEqual(["mimetype", "data/é.txt"]);
    expect(entries.mimetype.toString()).toBe("image/openraster");
    expect([...entries["data/é.txt"]]).toEqual([1, 2, 3]);
    expect(file.toString("latin1", 30, 54)).toBe("mimetypeimage/openraster");
  });
});

/** Read a zip from its directory, checking it against each entry's own header. */
function readZip(b: Buffer): Record<string, Buffer> {
  const end = b.length - 22;
  expect(b.readUInt32LE(end)).toBe(0x06054b50);
  const out: Record<string, Buffer> = {};
  let at = b.readUInt32LE(end + 16);
  for (let i = 0; i < b.readUInt16LE(end + 10); i++) {
    expect(b.readUInt32LE(at)).toBe(0x02014b50);
    const [method, crc, size, nameLength, offset] = [b.readUInt16LE(at + 10), b.readUInt32LE(at + 16), b.readUInt32LE(at + 24), b.readUInt16LE(at + 28), b.readUInt32LE(at + 42)];
    const name = b.toString("utf8", at + 46, at + 46 + nameLength);
    expect(b.readUInt32LE(offset)).toBe(0x04034b50);
    expect(b.subarray(offset + 6, offset + 28)).toEqual(b.subarray(at + 8, at + 30));
    const data = b.subarray(offset + 30 + nameLength, offset + 30 + nameLength + size);
    expect(method).toBe(0);
    expect(crc32(data)).toBe(crc);
    out[name] = data;
    at += 46 + nameLength;
  }
  expect(at).toBe(end);
  return out;
}

describe("over HTTP", () => {
  let dir: string;
  let hub: Hub;
  let port: number;
  let studio: Studio;
  let recorder: Recorder;
  let signed: string;

  function ask(path: string, method = "GET", headers: Record<string, string> = {}): Promise<{ status: number; type: string; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
        const parts: Buffer[] = [];
        res.on("data", (c) => parts.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"]), body: Buffer.concat(parts) }));
      });
      req.on("error", reject);
      req.end();
    });
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "easel-exports-"));
    studio = new Studio({ width: 320, height: 240, paper: "#fbf8f1" }, "runner", { maxMarks: 100, maxTurns: 10 });
    studio.setSpeed(0);
    recorder = new Recorder(studio, dir);
    const env = { studio, pen: new PenDriver(studio), mode: "runner" as const, imageFormat: "png" as const, glimpses: false };
    const begin = (id: string) => {
      recorder.end();
      studio.reset({ width: 320, height: 240, paper: "#fbf8f1" }, id);
      recorder.begin({ id, mode: "runner", prompt: id, model: "fake", effort: null, canvas: studio.spec });
    };
    begin("empty");
    begin((signed = "signed"));
    await runTool("draw", { tool: "pencil", strokes: [{ points: [[20, 30], [300, 40]] }] }, env);
    await runTool("draw", { tool: "ink", strokes: [{ ellipse: { cx: 160, cy: 120, rx: 80, ry: 60 } }] }, env);
    await runTool("fill", { x: 160, y: 120, color: "sky" }, env);
    begin("live");
    await runTool("draw", { tool: "ink", strokes: [{ points: [[20, 30], [300, 40]] }] }, env);
    hub = await startHub(studio, { host: "127.0.0.1", port: 4945, viewerDir: dir, recorder, runnerChoices: () => null, onClientMessage: () => undefined });
    port = Number(new URL(hub.url).port);
  });
  afterAll(async () => {
    await hub.close();
    recorder.end();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("makes a timelapse that ends on the finished picture", async () => {
    const res = await ask(`/api/sessions/${signed}/timelapse.gif?seconds=4&width=200`);
    expect(res).toMatchObject({ status: 200, type: "image/gif" });
    const gif = readGif(res.body);
    expect([gif.width, gif.height]).toEqual([200, 150]);
    expect(gif.frames.length).toBeGreaterThan(10);
    const total = gif.frames.reduce((ms, f) => ms + f.delay, 0);
    expect(Math.abs(total - 4000)).toBeLessThan(250);
    expect(gif.frames.at(-1)!.delay).toBeGreaterThanOrEqual(1000);
    const final = await loadImage(recorder.sessionFile(signed, "final.png")!);
    const c = createCanvas(200, 150);
    const ctx = c.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(final, 0, 0, 200, 150);
    expect(furthest(gif.frames.at(-1)!.pixels, pixels(c))).toBeLessThan(40);
    expect(gif.frames[0].pixels.every((p) => p === gif.frames[0].pixels[0])).toBe(true); // from blank paper
  });

  it("makes the same timelapse once, however often it is asked for", async () => {
    const recording = (await readRecording(recorder, signed))!;
    const all = await Promise.all([1, 2, 3].map(() => ask(`/api/sessions/${signed}/timelapse.gif?seconds=3&width=160`)));
    expect(all.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(all[1].body.equals(all[0].body)).toBe(true);
    expect((await renderTimelapse(recording, { seconds: 3, width: 160 })).equals(all[0].body)).toBe(true);
    const many = await Promise.all(Array.from({ length: 12 }, (_, i) => ask(`/api/sessions/${signed}/timelapse.gif?seconds=3&width=${170 + i}`)));
    expect(many.some((r) => r.status === 503)).toBe(true);
    expect(many.every((r) => r.status === 503 || r.status === 200)).toBe(true);
  });

  it("explains requests it can't answer", async () => {
    for (const query of ["seconds=0", "seconds=1e9", "seconds=abc", "seconds=", "width=5000", "width=-1"]) expect((await ask(`/api/sessions/${signed}/timelapse.gif?${query}`)).status, query).toBe(400);
    expect(await ask("/api/sessions/empty/timelapse.gif")).toMatchObject({ status: 404 });
    for (const id of ["nope", "%2e%2e", ".trash"]) for (const what of ["timelapse.gif", "layers.ora", "final.png"]) expect((await ask(`/api/sessions/${id}/${what}`)).status, `${id} ${what}`).toBe(404);
  });

  it("exports the layers, live and recorded", async () => {
    for (const [path, id] of [["/api/canvas.ora", "live"], [`/api/sessions/${signed}/layers.ora`, signed]]) {
      const res = await ask(path);
      expect(res).toMatchObject({ status: 200, type: "image/openraster" });
      const files = readZip(res.body);
      expect(Object.keys(files)).toEqual(["mimetype", "stack.xml", "data/paper.png", "data/paint.png", "data/lines.png", "data/highlights.png", "data/sketch.png", "mergedimage.png", "Thumbnails/thumbnail.png"]);
      const layers = [...files["stack.xml"].toString().matchAll(/<layer name="(\w+)" src="([^"]+)"[^>]* opacity="([\d.]+)"/g)].map((m) => [m[1], Number(m[3])]);
      expect(layers).toEqual([["sketch", 0.6], ["highlights", 1], ["lines", 1], ["paint", 1], ["paper", 1]]);
      const merged = await loadImage(files["mergedimage.png"]);
      expect([merged.width, merged.height]).toEqual([320, 240]);
      // putting the layers back together gives the picture
      const [a, b] = [createCanvas(320, 240), createCanvas(320, 240)];
      a.getContext("2d").drawImage(merged, 0, 0);
      const ctx = b.getContext("2d");
      for (const [name, opacity] of layers.reverse()) {
        ctx.globalAlpha = opacity as number;
        ctx.drawImage(await loadImage(files[`data/${name}.png`]), 0, 0);
      }
      const [p, q] = [pixels(a), pixels(b)];
      expect(p.every((v, i) => Math.abs(v - q[i]) <= 3), id).toBe(true);
    }
  });

  it("exports a live drawing without disturbing it", async () => {
    const before = studio.view().encodeSync("png");
    await openRaster(studio);
    expect(studio.view().encodeSync("png").equals(before)).toBe(true);
  });

  it("deletes only for its own page, and never the drawing in progress", async () => {
    expect((await ask("/api/sessions/empty", "DELETE", { origin: "http://evil.example" })).status).toBe(403);
    expect((await ask("/api/sessions/empty", "DELETE", { host: `evil.example:${port}` })).status).toBe(403);
    expect((await ask("/api/sessions/live", "DELETE")).status).toBe(409);
    expect((await ask("/api/sessions/.trash", "DELETE")).status).toBe(404);
    expect((await ask("/api/sessions", "DELETE")).status).toBe(405);
    expect((await ask("/api/sessions/empty", "DELETE", { origin: `http://127.0.0.1:${port}` })).status).toBe(200);
    expect((await ask("/api/sessions/empty", "DELETE")).status).toBe(404);
    const ids = (JSON.parse((await ask("/api/sessions")).body.toString()) as { id: string }[]).map((s) => s.id);
    expect(ids.sort()).toEqual(["live", signed]);
  });
});
