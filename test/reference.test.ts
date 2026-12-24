import { createCanvas } from "@napi-rs/canvas";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { viewerControls } from "../src/server/controls.js";
import { PenDriver } from "../src/server/pen.js";
import { Recorder } from "../src/server/recorder.js";
import {
  assertSafePublicUrl,
  fetchReferenceUrl,
  httpGetPinned,
  isPrivateIp,
  MAX_REF_BYTES,
  MAX_REF_EDGE,
  normalizeReferenceImage,
  readImageHeaderDimensions,
  ReferenceStore,
} from "../src/server/reference.js";
import type { DrawingRequest, Runner } from "../src/server/runner.js";
import { Studio } from "../src/server/studio.js";
import { runTool, type ToolEnv } from "../src/server/tools.js";
import { serveDesk } from "./helpers/desk.js";

function makePngBuffer(width: number, height: number, alpha = 1): Buffer {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = alpha < 1 ? `rgba(220, 80, 40, ${alpha})` : "#dc5028";
  ctx.fillRect(0, 0, width, height);
  return canvas.encodeSync("png");
}

describe("reference image helpers", () => {
  const temps: string[] = [];
  const closes: (() => Promise<void>)[] = [];

  afterEach(async () => {
    vi.unstubAllGlobals();
    while (closes.length) await closes.pop()!();
    while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
  });

  it("blocks private, loopback, link-local, CGNAT, and reserved IP addresses", () => {
    for (const ip of [
      "127.0.0.1",
      "10.0.0.1",
      "172.16.5.10",
      "192.168.1.50",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "::1",
      "::",
      "fc00::1",
      "fd12::1",
      "fe80::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:192.168.0.1",
      "64:ff9b::7f00:1",
      "::7f00:1",
      "2002:7f00:1::",
      "fec0::1",
      "198.18.0.1",
      "192.0.0.1",
      "192.88.99.1",
      "2001::1",
    ]) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
    for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]) {
      expect(isPrivateIp(ip), ip).toBe(false);
    }
  });

  it("rejects unsafe URLs before making network requests", async () => {
    await expect(assertSafePublicUrl("file:///etc/passwd")).rejects.toThrow(/http/i);
    await expect(assertSafePublicUrl("http://localhost:4777/api/canvas.png")).rejects.toThrow(/local|private/i);
    await expect(assertSafePublicUrl("http://127.0.0.1/secret.png")).rejects.toThrow(/local|private/i);
    await expect(assertSafePublicUrl("http://169.254.169.254/latest/meta-data/")).rejects.toThrow(/local|private/i);
    await expect(assertSafePublicUrl("http://[::1]/img.png")).rejects.toThrow(/local|private/i);
    await expect(assertSafePublicUrl("not a url")).rejects.toThrow(/valid/i);
  });

  it("isn't fooled about a picture's size", async () => {
    const canvas = createCanvas(3000, 2000);
    const jpeg = canvas.encodeSync("jpeg");
    expect(readImageHeaderDimensions(jpeg)).toEqual({ width: 3000, height: 2000 });
    // decoders pass over what isn't a marker and read on; these make a reader that doesn't find another size
    const small = Buffer.from("ffc0000b08000100010101110000", "hex");
    const lure = (start: string) => Buffer.concat([jpeg.subarray(0, 2), Buffer.from(start, "hex"), small, jpeg.subarray(2)]);
    for (const start of ["ff00", "ff000004ffff", "ffd8", "00", "ff01", "ffd0", "ffda", "ffe00001"]) {
      expect(readImageHeaderDimensions(lure(start)), start).toBeNull();
      await expect(normalizeReferenceImage(lure(start), "small.jpg"), start).rejects.toThrow(/image/i);
    }

    // a GIF with a screen of one pixel, and a frame that the decoder makes room for
    const gif = (w: number, h: number) => {
      const frame = Buffer.from("2c0000000000000000000202440100", "hex");
      frame.writeUInt16LE(w, 5);
      frame.writeUInt16LE(h, 7);
      return Buffer.concat([Buffer.from("47494638396101000100800000000000ffffff21f904000a000000", "hex"), frame, Buffer.from(";")]);
    };
    expect(readImageHeaderDimensions(gif(200, 100))).toEqual({ width: 200, height: 100 });
    expect((await normalizeReferenceImage(gif(200, 100), "dot.gif")).image).toMatchObject({ width: 200, height: 100 });
    await expect(normalizeReferenceImage(gif(60_000, 60_000), "dot.gif")).rejects.toThrow(/dimensions/);
  });

  it("lets only so many large pictures wait", async () => {
    const large = Buffer.concat([makePngBuffer(20, 20), Buffer.alloc(14 * 1024 * 1024)]);
    const all = [...Array.from({ length: 9 }, () => normalizeReferenceImage(large, "large.png")), normalizeReferenceImage(makePngBuffer(20, 20), "small.png")];
    const done = await Promise.allSettled(all);
    expect(done.map((r) => (r.status === "fulfilled" ? "opened" : (r.reason as Error).message.slice(0, 11)))).toEqual([...Array(7).fill("opened"), "Many images", "Many images", "opened"]);
    await expect(normalizeReferenceImage(large, "large.png")).resolves.toBeTruthy();
  });

  it("goes on to the next picture after one that can't be opened", async () => {
    const broken = makePngBuffer(320, 200).subarray(0, 60);
    const all = await Promise.allSettled([normalizeReferenceImage(broken, "broken.png"), ...[1, 2, 3].map((n) => normalizeReferenceImage(makePngBuffer(100 * n, 50), `${n}.png`))]);
    expect(all.map((r) => (r.status === "fulfilled" ? r.value.image.width : "refused"))).toEqual(["refused", 100, 200, 300]);
  });

  it("normalizes opaque images to JPEG, transparent images to PNG, downscales large images, and rejects invalid bytes", async () => {
    const opaque = await normalizeReferenceImage(makePngBuffer(320, 200, 1), "sketch.png");
    expect(opaque.image.mediaType).toBe("image/jpeg");
    expect(opaque.image.width).toBe(320);
    expect(opaque.image.height).toBe(200);
    expect(opaque.label).toBe("sketch.png");

    const transparent = await normalizeReferenceImage(makePngBuffer(120, 120, 0.5), "cutout.png");
    expect(transparent.image.mediaType).toBe("image/png");
    expect(transparent.image.width).toBe(120);
    expect(transparent.image.height).toBe(120);

    const large = await normalizeReferenceImage(makePngBuffer(2048, 1024, 1), "wide.png");
    expect(large.image.width).toBe(MAX_REF_EDGE);
    expect(large.image.height).toBe(512);

    await expect(normalizeReferenceImage(Buffer.alloc(0), "empty.png")).rejects.toThrow(/empty/i);
    await expect(normalizeReferenceImage(Buffer.from("not an image"), "bad.png")).rejects.toThrow(/image/i);

    // An SVG is a program for the decoder to run, for as long as it likes
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64"/></svg>';
    for (const text of [svg, `<?xml version="1.0"?>${svg}`, `GIF89a ${svg}`]) await expect(normalizeReferenceImage(Buffer.from(text), "drawing.png"), text).rejects.toThrow(/image/i);

    // Pre-decode header check rejects decompression bombs before calling loadImage
    const bombPng = Buffer.alloc(32);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bombPng, 0);
    bombPng.writeUInt32BE(13, 8);
    bombPng.write("IHDR", 12, "ascii");
    bombPng.writeUInt32BE(30_000, 16);
    bombPng.writeUInt32BE(30_000, 20);
    expect(readImageHeaderDimensions(bombPng)).toEqual({ width: 30_000, height: 30_000 });
    await expect(normalizeReferenceImage(bombPng, "bomb.png")).rejects.toThrow(/dimensions/i);

    // 64 MP smartphone photo (9248×6936 = 64.1M px) is allowed by MAX_PIXELS
    const phone64Mp = Buffer.alloc(32);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(phone64Mp, 0);
    phone64Mp.writeUInt32BE(13, 8);
    phone64Mp.write("IHDR", 12, "ascii");
    phone64Mp.writeUInt32BE(9248, 16);
    phone64Mp.writeUInt32BE(6936, 20);
    expect(readImageHeaderDimensions(phone64Mp)).toEqual({ width: 9248, height: 6936 });
  });

  it("httpGetPinned pins lookup to validated addresses and preserves the Host header", async () => {
    let seenHost = "";
    const server = createServer((req, res) => {
      seenHost = req.headers.host ?? "";
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("pinned-ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closes.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;

    const res = await httpGetPinned(
      {
        url: new URL(`http://fake-host.example:${port}/img.png`),
        addresses: [{ address: "127.0.0.1", family: 4 }],
      },
      AbortSignal.timeout(5000),
    );
    const chunks: Buffer[] = [];
    for await (const c of res.body) chunks.push(Buffer.from(c));
    expect(res.status).toBe(200);
    expect(seenHost).toBe(`fake-host.example:${port}`);
    expect(Buffer.concat(chunks).toString("utf8")).toBe("pinned-ok");
  });

  it("fetchReferenceUrl blocks private redirects, HTML pages, oversized streams, and timeouts", async () => {
    const pngBytes = makePngBuffer(64, 48, 1);
    const makeRes = (status: number, headers: Record<string, string>, body: Buffer) => ({
      status,
      headers,
      body: Readable.from([body]),
      destroy: () => {},
    });

    const ok = await fetchReferenceUrl("https://93.184.216.34/pic.png", 5000, async () =>
      makeRes(200, { "content-type": "image/png" }, pngBytes),
    );
    expect(ok.image.width).toBe(64);
    expect(ok.label).toBe("pic.png");

    await expect(
      fetchReferenceUrl("https://93.184.216.34/redir", 5000, async () =>
        makeRes(302, { location: "http://127.0.0.1/secret.png" }, Buffer.alloc(0)),
      ),
    ).rejects.toThrow(/local|private/i);

    await expect(
      fetchReferenceUrl("https://93.184.216.34/page", 5000, async () =>
        makeRes(200, { "content-type": "text/html; charset=utf-8" }, Buffer.from("<html></html>")),
      ),
    ).rejects.toThrow(/web page/i);

    await expect(
      fetchReferenceUrl("https://93.184.216.34/huge.png", 5000, async () => ({
        status: 200,
        headers: { "content-type": "image/png" },
        body: Readable.from([Buffer.alloc(MAX_REF_BYTES + 1)]),
        destroy: () => {},
      })),
    ).rejects.toThrow(/too large/i);

    await expect(
      fetchReferenceUrl("https://93.184.216.34/slow.png", 30, async (_target, signal) => {
        await new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("timed out")), { once: true });
        });
        throw new Error("unreachable");
      }),
    ).rejects.toThrow(/timed out/i);
  });

  it("viewerControls rejects expired reference IDs and defaults prompt when only a reference is sent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easel-ref-ctrl-"));
    temps.push(dir);
    const studio = new Studio({ width: 300, height: 200, paper: "#fbf8f1" }, "runner", { maxMarks: 50, maxTurns: 10 });
    const recorder = new Recorder(studio, dir);
    const references = new ReferenceStore();
    const beginCalls: { prompt: string; hasRef: boolean }[] = [];
    const fakeRunner = {
      halt: () => {},
      resolve: (m?: string, e?: string) => ({ model: m ?? "claude-opus-5-5", effort: e ?? "high" }),
      begin: (req: DrawingRequest) => {
        beginCalls.push({ prompt: req.prompt, hasRef: Boolean(req.reference) });
      },
      nudge: () => {},
      resume: () => {},
    } as unknown as Runner;

    const handle = viewerControls({
      studio,
      recorder,
      references,
      runner: fakeRunner,
      sheet: { width: 300, height: 200, paper: "#fbf8f1" },
    });

    // Expired reference ID reports an error without starting
    handle({ type: "start", prompt: "a cat", referenceId: "deadbeef" });
    expect(beginCalls).toHaveLength(0);
    expect(studio.feed.some((f) => f.kind === "error" && /expired/i.test(f.text))).toBe(true);

    // Valid reference with empty prompt defaults prompt and attaches image to feed
    const stored = references.put(await normalizeReferenceImage(makePngBuffer(32, 32, 1), "sketch.png"));
    handle({ type: "start", prompt: "   ", referenceId: stored.id });
    expect(beginCalls).toEqual([{ prompt: "Draw the reference image", hasRef: true }]);
    expect(studio.feed.some((f) => f.kind === "prompt" && f.text === "Draw the reference image" && Boolean(f.image))).toBe(true);
    recorder.end();
  });

  it("evicts the oldest entry when ReferenceStore reaches capacity", () => {
    const store = new ReferenceStore(2);
    const a = store.put({ image: { data: "A", mediaType: "image/png", width: 1, height: 1 }, label: "a" });
    const b = store.put({ image: { data: "B", mediaType: "image/png", width: 1, height: 1 }, label: "b" });
    const c = store.put({ image: { data: "C", mediaType: "image/png", width: 1, height: 1 }, label: "c" });

    expect(store.get(a.id)).toBeUndefined();
    expect(store.get(b.id)?.label).toBe("b");
    expect(store.get(c.id)?.label).toBe("c");
  });

  it("returns the attached reference image from look_reference", async () => {
    const studio = new Studio({ width: 300, height: 200, paper: "#fbf8f1" }, "runner", { maxMarks: 50, maxTurns: 10 });
    const pen = new PenDriver(studio);
    const env: ToolEnv = { studio, pen, mode: "runner", imageFormat: "png", glimpses: false };

    const missing = await runTool("look_reference", {}, env);
    expect(missing.isError).toBeFalsy();
    expect(missing.content.find((c) => c.type === "text")).toMatchObject({
      text: expect.stringContaining("No reference image"),
    });

    const ref = await normalizeReferenceImage(makePngBuffer(80, 60, 1), "ref.png");
    studio.setReference(ref.image);
    const plain = await runTool("look_reference", { plain: true }, env);
    expect(plain.isError).toBeFalsy();
    expect(plain.content.some((c) => c.type === "image" && c.data === ref.image.data)).toBe(true);

    // by default it is laid on the sheet, with rulers
    const fitted = await runTool("look_reference", {}, env);
    expect(fitted.isError).toBeFalsy();
    expect(fitted.content.find((c) => c.type === "image")).toMatchObject({ width: 300, height: 200 });
  });

  it("serves POST /api/reference (upload & URL) and GET /api/reference/:id", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easel-ref-test-"));
    temps.push(dir);
    const viewerDir = mkdtempSync(join(tmpdir(), "easel-ref-viewer-"));
    temps.push(viewerDir);

    const studio = new Studio({ width: 300, height: 200, paper: "#fbf8f1" }, "runner", { maxMarks: 50, maxTurns: 10 });
    const recorder = new Recorder(studio, dir);
    const references = new ReferenceStore();
    const hub = await serveDesk(studio, {
      viewerDir,
      recorder,
      references,
    });
    closes.push(() => hub.close());

    // Binary upload succeeds and is retrievable via GET
    const upload = await fetch(`${hub.url}/api/reference`, {
      method: "POST",
      headers: {
        "Content-Type": "image/png",
        "X-Reference-Name": encodeURIComponent("cat photo.png"),
      },
      body: new Uint8Array(makePngBuffer(40, 30)),
    });
    expect(upload.status).toBe(200);
    const uploaded = (await upload.json()) as { id: string; previewUrl: string; width: number; height: number; label: string };
    expect(uploaded.label).toBe("cat photo.png");
    expect(uploaded.width).toBe(40);
    expect(uploaded.height).toBe(30);

    const fetchedBack = await fetch(`${hub.url}${uploaded.previewUrl}`);
    expect(fetchedBack.status).toBe(200);
    expect(fetchedBack.headers.get("content-type")).toBe("image/jpeg");

    // Private URL rejected through HTTP endpoint
    const badUrl = await fetch(`${hub.url}/api/reference`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "http://127.0.0.1/secret.png" }),
    });
    expect(badUrl.status).toBe(400);
  });

  it("sends explicit start_reply messages over WebSocket for valid, expired-ref, and oversized prompts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easel-ws-start-"));
    temps.push(dir);
    const viewerDir = mkdtempSync(join(tmpdir(), "easel-ws-viewer-"));
    temps.push(viewerDir);
    const studio = new Studio({ width: 300, height: 200, paper: "#fbf8f1" }, "runner", { maxMarks: 50, maxTurns: 10 });
    const recorder = new Recorder(studio, dir);
    const references = new ReferenceStore();
    const fakeRunner = {
      halt: () => {},
      resolve: (m?: string, e?: string) => ({ model: m ?? "claude-opus-5-5", effort: e ?? "high" }),
      begin: () => {},
      nudge: () => {},
      resume: () => {},
    } as unknown as Runner;

    const hub = await serveDesk(studio, {
      viewerDir,
      recorder,
      references,
      onClientMessage: viewerControls({
        studio,
        recorder,
        references,
        runner: fakeRunner,
        sheet: { width: 300, height: 200, paper: "#fbf8f1" },
      }),
    });
    closes.push(() => hub.close());

    const ws = new WebSocket(`${hub.url.replace("http://", "ws://")}/ws`);
    closes.push(async () => {
      ws.close();
    });
    const replies: { type: string; requestId?: string; ok?: boolean; error?: string }[] = [];
    await new Promise<void>((resolve) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === "hello") resolve();
        if (msg.type === "start_reply") replies.push(msg);
      });
    });

    const sendAndWait = async (payload: Record<string, unknown>, count: number) => {
      ws.send(JSON.stringify(payload));
      await new Promise<void>((resolve) => {
        const check = () => (replies.length >= count ? resolve() : setTimeout(check, 10));
        check();
      });
      return replies[count - 1];
    };

    const tooLong = await sendAndWait({ type: "start", requestId: "r1", prompt: "a".repeat(4001) }, 1);
    expect(tooLong).toEqual({ type: "start_reply", requestId: "r1", ok: false, error: "Prompt is too long (maximum 4,000 characters)." });

    const expired = await sendAndWait({ type: "start", requestId: "r2", prompt: "cat", referenceId: "deadbeef" }, 2);
    expect(expired.ok).toBe(false);
    expect(expired.requestId).toBe("r2");
    expect(expired.error).toMatch(/expired/i);

    const ok = await sendAndWait({ type: "start", requestId: "r3", prompt: "cat" }, 3);
    expect(ok).toEqual({ type: "start_reply", requestId: "r3", ok: true });
    recorder.end();
  });
});
