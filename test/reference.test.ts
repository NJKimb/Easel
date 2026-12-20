import { createCanvas } from "@napi-rs/canvas";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startHub } from "../src/server/http.js";
import { PenDriver } from "../src/server/pen.js";
import { Recorder } from "../src/server/recorder.js";
import {
  assertSafePublicUrl,
  isPrivateIp,
  MAX_REF_EDGE,
  normalizeReferenceImage,
  ReferenceStore,
} from "../src/server/reference.js";
import { Studio } from "../src/server/studio.js";
import { runTool, type ToolEnv } from "../src/server/tools.js";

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
    const found = await runTool("look_reference", {}, env);
    expect(found.isError).toBeFalsy();
    expect(found.content.some((c) => c.type === "image" && c.data === ref.image.data)).toBe(true);
  });

  it("serves POST /api/reference (upload & URL) and GET /api/reference/:id with origin checks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easel-ref-test-"));
    temps.push(dir);
    const viewerDir = mkdtempSync(join(tmpdir(), "easel-ref-viewer-"));
    temps.push(viewerDir);

    const studio = new Studio({ width: 300, height: 200, paper: "#fbf8f1" }, "runner", { maxMarks: 50, maxTurns: 10 });
    const recorder = new Recorder(studio, dir);
    const references = new ReferenceStore();
    const hub = await startHub(studio, {
      host: "127.0.0.1",
      port: 0,
      viewerDir,
      recorder,
      references,
      runnerChoices: () => null,
      onClientMessage: () => {},
    });
    closes.push(() => hub.close());

    // Foreign origin rejected
    const forbidden = await fetch(`${hub.url}/api/reference`, {
      method: "POST",
      headers: { Origin: "https://evil.example", "Content-Type": "image/png" },
      body: new Uint8Array(makePngBuffer(20, 20)),
    });
    expect(forbidden.status).toBe(403);

    // Binary upload succeeds and is retrievable via GET
    const upload = await fetch(`${hub.url}/api/reference`, {
      method: "POST",
      headers: {
        Origin: hub.url,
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

    // Mocked public URL fetch (using public IP literal to skip real DNS)
    const pngBytes = makePngBuffer(64, 48, 1);
    const realFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (target === "https://93.184.216.34/pic.png") {
          return new Response(new Uint8Array(pngBytes), { status: 200, headers: { "content-type": "image/png" } });
        }
        return realFetch(input, init);
      }),
    );

    const urlRes = await fetch(`${hub.url}/api/reference`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://93.184.216.34/pic.png" }),
    });
    expect(urlRes.status).toBe(200);
    const urlBody = (await urlRes.json()) as { width: number; height: number; label: string };
    expect(urlBody.width).toBe(64);
    expect(urlBody.height).toBe(48);
    expect(urlBody.label).toBe("pic.png");
  });
});
