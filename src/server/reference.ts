// Reference image ingestion, normalization, SSRF-safe URL fetching, and in-memory storage.
//
// Uploaded files and fetched URLs have their dimensions checked from headers before
// decoding with @napi-rs/canvas, are resized so the longest edge is at most MAX_REF_EDGE
// (without upscaling), and are re-encoded as PNG (when any pixel is translucent) or JPEG
// q90 (when opaque) so every model backend accepts them reliably.

import { createCanvas, loadImage, type Image } from "@napi-rs/canvas";
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import type { VisionImage } from "./vision.js";

export const MAX_REF_BYTES = 15 * 1024 * 1024;
export const MAX_REF_EDGE = 1024;
export const MAX_STORED = 16;
const MAX_DIMENSION = 16384;
const MAX_PIXELS = 68_000_000;
const MAX_REDIRECTS = 5;

export interface StoredReference {
  id: string;
  image: VisionImage;
  label: string;
  sourceUrl?: string;
}

export interface PinnedAddress {
  address: string;
  family: 4 | 6;
}

export interface PinnedTarget {
  url: URL;
  addresses: PinnedAddress[];
}

export interface PinnedResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: AsyncIterable<Buffer | Uint8Array>;
  destroy(): void;
}

export type PinnedRequester = (target: PinnedTarget, signal: AbortSignal) => Promise<PinnedResponse>;

// ------------------------------------------------------------------ SSRF protection

const BLOCKED_V4 = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local
  ["172.16.0.0", 12],
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16],
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved
] as const) {
  BLOCKED_V4.addSubnet(net, prefix, "ipv4");
}

const BLOCKED_V6 = new BlockList();
for (const [net, prefix] of [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["::", 96], // IPv4-compatible IPv6
  ["64:ff9b::", 96], // NAT64 well-known prefix
  ["64:ff9b:1::", 48], // NAT64 local-use prefix
  ["100::", 64], // discard-only
  ["2001::", 32], // Teredo
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4
  ["fc00::", 7], // ULA
  ["fe80::", 10], // link-local
  ["fec0::", 10], // deprecated site-local
  ["ff00::", 8], // multicast
] as const) {
  BLOCKED_V6.addSubnet(net, prefix, "ipv6");
}

/** Return true for loopback, private, link-local, CGNAT, NAT64, 6to4, multicast, or reserved IPs. */
export function isPrivateIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  const v = isIP(ip);
  if (v === 4) {
    return BLOCKED_V4.check(ip, "ipv4");
  }
  if (v === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
    if (mapped) return BLOCKED_V4.check(mapped[1], "ipv4");
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return BLOCKED_V4.check(ipv4, "ipv4");
    }
    return BLOCKED_V6.check(ip, "ipv6");
  }
  return true;
}

/** Validate that a URL is public HTTP/HTTPS and return its pinned resolved IP. */
export async function assertSafePublicUrl(rawUrl: string): Promise<PinnedTarget> {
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
  const literalFamily = isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    if (isPrivateIp(host)) throw new Error("Local or private network URLs are not allowed.");
    return { url, addresses: [{ address: host, family: literalFamily }] };
  }
  let records: { address: string; family: number }[];
  try {
    records = await lookup(host, { all: true });
  } catch {
    throw new Error(`Could not resolve host "${url.hostname}".`);
  }
  if (!records.length) {
    throw new Error(`Could not resolve host "${url.hostname}".`);
  }
  const addresses: PinnedAddress[] = [];
  for (const r of records) {
    if (isPrivateIp(r.address)) {
      throw new Error("Local or private network URLs are not allowed.");
    }
    addresses.push({ address: r.address, family: r.family === 6 ? 6 : 4 });
  }
  return { url, addresses };
}

// ------------------------------------------------------------------ image header dimensions & normalization

/** Read image pixel dimensions directly from PNG, GIF, WebP, or JPEG headers before full decode. */
export function readImageHeaderDimensions(buf: Buffer): { width: number; height: number } | null {
  // PNG
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a &&
    buf.toString("ascii", 12, 16) === "IHDR"
  ) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }

  // GIF
  if (buf.length >= 10) {
    const sig = buf.toString("ascii", 0, 6);
    if (sig === "GIF87a" || sig === "GIF89a") {
      return gifDimensions(buf);
    }
  }

  // WebP
  if (buf.length >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X") {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { width, height };
    }
    if (chunk === "VP8L" && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
    }
    if (chunk === "VP8 " && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
  }

  // JPEG
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    // Anything odd before the size is refused, not passed over: the decoder might read on from
    // another place, and find another size there.
    let offset = 2;
    while (offset + 1 < buf.length && buf[offset] === 0xff) {
      while (offset < buf.length && buf[offset] === 0xff) offset++; // padding
      const marker = buf[offset++];
      // from 0xc0 on they come with a length, but for restarts, a second start, the end and the picture itself
      if (marker === undefined || marker < 0xc0 || (marker >= 0xd0 && marker <= 0xda)) return null;
      if (offset + 1 >= buf.length) return null;
      const len = buf.readUInt16BE(offset);
      if (len < 2 || offset + len > buf.length) return null;
      const isSof = marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) return len < 8 ? null : { height: buf.readUInt16BE(offset + 3), width: buf.readUInt16BE(offset + 5) };
      offset += len;
    }
  }

  return null;
}

/**
 * The size a GIF is opened at. A frame may be larger than the screen the file announces, and the
 * decoder then makes room for it, so what counts is the largest of them all.
 */
function gifDimensions(buf: Buffer): { width: number; height: number } | null {
  let width = buf.readUInt16LE(6);
  let height = buf.readUInt16LE(8);
  const table = (flags: number) => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  let frames = 0;
  let at = 13 + table(buf[10] ?? 0);
  while (at < buf.length) {
    const block = buf[at];
    if (block === 0x2c && at + 10 <= buf.length) {
      width = Math.max(width, buf.readUInt16LE(at + 1) + buf.readUInt16LE(at + 5));
      height = Math.max(height, buf.readUInt16LE(at + 3) + buf.readUInt16LE(at + 7));
      frames++;
      at += 10 + table(buf[at + 9]) + 1; // the 1 says how the pixels are packed
    } else if (block === 0x21) at += 2;
    else break; // the end, or nothing a GIF should have
    while (at < buf.length && buf[at] !== 0) at += buf[at] + 1;
    at++;
  }
  return frames ? { width, height } : null;
}

function sanitizeLabel(label: string): string {
  const clean = label.replace(/[\r\n\t]+/g, " ").trim().slice(0, 120);
  return clean || "reference image";
}

const NOT_AN_IMAGE = "Could not read that file as an image. Try a PNG, JPEG, WebP, or GIF.";

/** The smallest GIF there is, to put in the place of a picture that is done with. */
const NOTHING = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

/** Let go of a decoded picture now. The garbage collector only sees a small object, and may take its time over 270 MB. */
function release(img: Image): Promise<void> {
  return new Promise((resolve) => {
    img.onload = img.onerror = () => resolve();
    img.src = NOTHING;
  });
}

let decoding: Promise<unknown> = Promise.resolve();
/** the bytes of the pictures in line */
let waiting = 0;
const MAX_WAITING = 100 * 1024 * 1024;
/** Smaller ones always get in line: among them are Easel's own, from drawings that are carried on with. */
const SMALL = 1024 * 1024;

/** Open pictures one at a time, whoever they come from: a large one takes some 270 MB while it is open. */
function oneAtATime<T>(bytes: number, job: () => Promise<T>): Promise<T> {
  if (bytes > SMALL && waiting + bytes > MAX_WAITING) throw new Error("Many images are being opened right now. Try again in a moment.");
  waiting += bytes;
  const done = decoding.then(job).finally(() => void (waiting -= bytes));
  decoding = done.catch(() => undefined);
  return done;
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
  // Only these four kinds get as far as the decoder. It also knows others, and an SVG among them can
  // hold drawing work without end, which would hold up everybody.
  const headerDims = readImageHeaderDimensions(buf);
  if (!headerDims) throw new Error(NOT_AN_IMAGE);
  if (!isSupportedSize(headerDims.width, headerDims.height)) throw new Error("The reference image has unsupported dimensions.");
  return oneAtATime(buf.length, async () => {
    const img = await loadImage(buf).catch(() => {
      throw new Error(NOT_AN_IMAGE);
    });
    try {
      return await redraw(img, label, sourceUrl);
    } finally {
      await release(img);
    }
  });
}

const isSupportedSize = (width: number, height: number) => width >= 1 && height >= 1 && width <= MAX_DIMENSION && height <= MAX_DIMENSION && width * height <= MAX_PIXELS;

/** A decoded picture at the size and in the format every backend takes. */
async function redraw(img: Image, label: string, sourceUrl: string | undefined): Promise<Omit<StoredReference, "id">> {
  const srcW = Math.round(img.width);
  const srcH = Math.round(img.height);
  if (!isSupportedSize(srcW, srcH)) throw new Error("The reference image has unsupported dimensions.");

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

// ------------------------------------------------------------------ pinned URL fetching

export function httpGetPinned(target: PinnedTarget, signal: AbortSignal): Promise<PinnedResponse> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Request aborted"));
      return;
    }
    const isHttps = target.url.protocol === "https:";
    const host = target.url.hostname.replace(/^\[|\]$/g, "");
    const requestFn = isHttps ? httpsRequest : httpRequest;
    const first = target.addresses[0];

    const req = requestFn(
      {
        protocol: target.url.protocol,
        hostname: host,
        port: target.url.port ? Number(target.url.port) : isHttps ? 443 : 80,
        path: `${target.url.pathname}${target.url.search}`,
        method: "GET",
        ...({ autoSelectFamily: true } as object),
        headers: {
          Host: target.url.host,
          Accept: "image/png,image/jpeg,image/webp,image/gif,image/*;q=0.8",
          "User-Agent": "Easel/0.1 (reference image loader)",
        },
        ...(isHttps && !isIP(host) ? { servername: host } : {}),
        lookup: (_hostname, options, callback) => {
          if (typeof options === "object" && options?.all) {
            (callback as (err: NodeJS.ErrnoException | null, addresses: PinnedAddress[]) => void)(null, target.addresses);
          } else {
            (callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(null, first.address, first.family);
          }
        },
      },
      (res) => {
        res.on("end", () => signal.removeEventListener("abort", onAbort));
        res.on("close", () => signal.removeEventListener("abort", onAbort));
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: res,
          destroy: () => {
            res.destroy();
            req.destroy();
          },
        });
      },
    );

    const onAbort = () => {
      const err = signal.reason instanceof Error ? signal.reason : new Error("Request timed out");
      req.destroy(err);
    };
    signal.addEventListener("abort", onAbort, { once: true });

    req.on("error", (err) => {
      signal.removeEventListener("abort", onAbort);
      reject(err);
    });
    req.end();
  });
}

async function readBodyWithCap(res: PinnedResponse, maxBytes: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      res.destroy();
      throw new Error(`The reference image is too large (max ${Math.round(maxBytes / (1024 * 1024))} MB).`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

/** Safely fetch a public image URL (pinning every DNS lookup to prevent rebinding) and normalize it. */
export async function fetchReferenceUrl(
  rawUrl: string,
  timeoutMs = 15_000,
  requester: PinnedRequester = httpGetPinned,
): Promise<Omit<StoredReference, "id">> {
  let current = await assertSafePublicUrl(rawUrl);
  const signal = AbortSignal.timeout(timeoutMs);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res: PinnedResponse;
    try {
      res = await requester(current, signal);
    } catch (err) {
      throw new Error(`Could not download that image: ${(err as Error).message}`);
    }

    if (res.status >= 300 && res.status < 400) {
      res.destroy();
      const rawLoc = res.headers.location;
      const loc = Array.isArray(rawLoc) ? rawLoc[0] : rawLoc;
      if (!loc) throw new Error("The image link redirected without a destination.");
      if (hop === MAX_REDIRECTS) throw new Error("Too many redirects while loading that image link.");
      current = await assertSafePublicUrl(new URL(loc, current.url).href);
      continue;
    }

    if (res.status < 200 || res.status >= 300) {
      res.destroy();
      throw new Error(`Could not download that image (HTTP ${res.status}).`);
    }

    const rawCt = res.headers["content-type"];
    const contentType = (Array.isArray(rawCt) ? rawCt[0] : rawCt ?? "").toLowerCase();
    if (contentType.includes("text/html") || contentType.includes("text/plain") || contentType.includes("application/json")) {
      res.destroy();
      throw new Error("That link returned a web page, not an image. Paste a direct link to an image file (.png, .jpg, .webp).");
    }

    const rawLen = res.headers["content-length"];
    const contentLength = Number((Array.isArray(rawLen) ? rawLen[0] : rawLen) ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_REF_BYTES) {
      res.destroy();
      throw new Error(`The reference image is too large (max ${Math.round(MAX_REF_BYTES / (1024 * 1024))} MB).`);
    }

    let buf: Buffer;
    try {
      buf = await readBodyWithCap(res, MAX_REF_BYTES);
    } catch (err) {
      if ((err as Error).message.includes("too large")) throw err;
      throw new Error(`Could not download that image: ${(err as Error).message}`);
    }
    const tail = current.url.pathname.split("/").pop() || current.url.hostname;
    return normalizeReferenceImage(buf, tail, current.url.href);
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
