// Reference image ingestion, normalization, SSRF-safe URL fetching, and in-memory storage.
//
// Uploaded files and fetched URLs are decoded with @napi-rs/canvas, resized so the longest
// edge is at most MAX_REF_EDGE (without upscaling), and re-encoded as PNG (when any pixel
// is translucent) or JPEG q90 (when opaque) so every model backend accepts them reliably.

import { createCanvas, loadImage } from "@napi-rs/canvas";
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { VisionImage } from "./vision.js";

export const MAX_REF_BYTES = 15 * 1024 * 1024;
export const MAX_REF_EDGE = 1024;
export const MAX_STORED = 16;
const MAX_DIMENSION = 16384;
const MAX_REDIRECTS = 5;

export interface StoredReference {
  id: string;
  image: VisionImage;
  label: string;
  sourceUrl?: string;
}

// ------------------------------------------------------------------ SSRF protection

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return nums;
}

function isPrivateIpv4(nums: number[]): boolean {
  const [a, b] = nums;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // private 172.16.0.0/12
  if (a === 192 && b === 168) return true; // private 192.168.0.0/16
  if (a >= 224) return true; // multicast & reserved
  return false;
}

/** Return true for loopback, private, link-local, CGNAT, multicast, or unspecified IPs. */
export function isPrivateIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  const v = isIP(ip);
  if (v === 4) {
    const nums = parseIpv4(ip);
    return !nums || isPrivateIpv4(nums);
  }
  if (v === 6) {
    if (ip === "::" || ip === "::1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
    if (mapped) {
      const nums = parseIpv4(mapped[1]);
      return !nums || isPrivateIpv4(nums);
    }
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return isPrivateIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
    }
    const firstHextet = parseInt(ip.split(":")[0] || "0", 16);
    if ((firstHextet & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    if ((firstHextet & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
    if ((firstHextet & 0xff00) === 0xff00) return true; // multicast ff00::/8
    return false;
  }
  return true;
}

/** Validate that a URL is public HTTP/HTTPS and resolves only to public IP addresses. */
export async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new Error("Please enter a valid http:// or https:// image URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http:// and https:// image links are supported.");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new Error("Local or private network URLs are not allowed.");
  }
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new Error("Local or private network URLs are not allowed.");
    return url;
  }
  let records: { address: string }[];
  try {
    records = await lookup(host, { all: true });
  } catch {
    throw new Error(`Could not resolve host "${url.hostname}".`);
  }
  if (!records.length) {
    throw new Error(`Could not resolve host "${url.hostname}".`);
  }
  for (const r of records) {
    if (isPrivateIp(r.address)) {
      throw new Error("Local or private network URLs are not allowed.");
    }
  }
  return url;
}

// ------------------------------------------------------------------ image decoding & normalization

function sanitizeLabel(label: string): string {
  const clean = label.replace(/[\r\n\t]+/g, " ").trim().slice(0, 120);
  return clean || "reference image";
}

/** Decode, proportionally resize (<= MAX_REF_EDGE), and re-encode a reference image buffer. */
export async function normalizeReferenceImage(
  buf: Buffer,
  label: string,
  sourceUrl?: string,
): Promise<Omit<StoredReference, "id">> {
  if (!buf.length) throw new Error("The reference image is empty.");
  if (buf.length > MAX_REF_BYTES) {
    throw new Error(`The reference image is too large (max ${Math.round(MAX_REF_BYTES / (1024 * 1024))} MB).`);
  }
  let img;
  try {
    img = await loadImage(buf);
  } catch {
    throw new Error("Could not read that file as an image. Try a PNG, JPEG, WebP, or GIF.");
  }
  const srcW = Math.round(img.width);
  const srcH = Math.round(img.height);
  if (srcW < 1 || srcH < 1 || srcW > MAX_DIMENSION || srcH > MAX_DIMENSION) {
    throw new Error("The reference image has unsupported dimensions.");
  }

  const scale = Math.min(1, MAX_REF_EDGE / Math.max(srcW, srcH));
  const width = Math.max(1, Math.round(srcW * scale));
  const height = Math.max(1, Math.round(srcH * scale));
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0, width, height);

  const pixels = ctx.getImageData(0, 0, width, height).data;
  let hasAlpha = false;
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i] < 255) {
      hasAlpha = true;
      break;
    }
  }

  const encoded = hasAlpha ? await canvas.encode("png") : await canvas.encode("jpeg", 90);
  const mediaType = hasAlpha ? "image/png" : "image/jpeg";
  return {
    image: {
      data: encoded.toString("base64"),
      mediaType,
      width,
      height,
    },
    label: sanitizeLabel(label),
    ...(sourceUrl ? { sourceUrl } : {}),
  };
}

// ------------------------------------------------------------------ URL fetching

async function readBodyWithCap(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Buffer> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`The reference image is too large (max ${Math.round(maxBytes / (1024 * 1024))} MB).`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

/** Safely fetch a public image URL (checking redirects against SSRF rules) and normalize it. */
export async function fetchReferenceUrl(rawUrl: string, timeoutMs = 15_000): Promise<Omit<StoredReference, "id">> {
  let current = await assertSafePublicUrl(rawUrl);
  const signal = AbortSignal.timeout(timeoutMs);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res: Response;
    try {
      res = await fetch(current.href, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: {
          Accept: "image/png,image/jpeg,image/webp,image/gif,image/*;q=0.8",
          "User-Agent": "Easel/0.1 (reference image loader)",
        },
      });
    } catch (err) {
      throw new Error(`Could not download that image: ${(err as Error).message}`);
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) throw new Error("The image link redirected without a destination.");
      if (hop === MAX_REDIRECTS) throw new Error("Too many redirects while loading that image link.");
      current = await assertSafePublicUrl(new URL(loc, current).href);
      continue;
    }

    if (!res.ok) {
      throw new Error(`Could not download that image (HTTP ${res.status}).`);
    }

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/html") || contentType.includes("text/plain") || contentType.includes("application/json")) {
      throw new Error("That link returned a web page, not an image. Paste a direct link to an image file (.png, .jpg, .webp).");
    }

    const contentLength = Number(res.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_REF_BYTES) {
      throw new Error(`The reference image is too large (max ${Math.round(MAX_REF_BYTES / (1024 * 1024))} MB).`);
    }

    if (!res.body) throw new Error("The image response was empty.");
    const buf = await readBodyWithCap(res.body, MAX_REF_BYTES);
    const tail = current.pathname.split("/").pop() || current.hostname;
    return normalizeReferenceImage(buf, tail, current.href);
  }

  throw new Error("Too many redirects while loading that image link.");
}

// ------------------------------------------------------------------ in-memory store

/** FIFO-capped in-memory store for uploaded or fetched reference images awaiting drawing start. */
export class ReferenceStore {
  private readonly items = new Map<string, StoredReference>();

  constructor(private readonly max = MAX_STORED) {}

  put(entry: Omit<StoredReference, "id">): StoredReference {
    const id = randomBytes(12).toString("hex");
    const stored: StoredReference = { id, ...entry };
    this.items.set(id, stored);
    while (this.items.size > this.max) {
      const oldest = this.items.keys().next().value;
      if (oldest === undefined) break;
      this.items.delete(oldest);
    }
    return stored;
  }

  get(id: string): StoredReference | undefined {
    return this.items.get(id);
  }
}
