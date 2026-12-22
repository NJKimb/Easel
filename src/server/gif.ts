// An animated GIF writer made for drawings growing on paper. Each frame only repaints the
// pixels that changed, with 255 colors chosen for just those, so a picture built up over many
// frames can hold thousands of colors and unchanged paper never flickers.
//
// (@napi-rs/canvas has a GifEncoder, but it repaints whole frames, which makes a timelapse
// several times bigger, and it does all its work in one go at the end: seconds during which a
// live drawing would stand still.)

/** Colors are counted at 6 bits a channel; each bin remembers the exact average of what fell in it. */
const BITS = 6;
const SHIFT = 8 - BITS;
const BINS = 1 << (3 * BITS);
/** One palette entry is kept for "leave this pixel as it is". */
const MAX_COLORS = 255;
const MAX_DELAY_CS = 65535;

export class GifWriter {
  private readonly parts: Buffer[] = [];
  /** what the frames so far show, as 0xRRGGBB; -1 before the first */
  private readonly shown: Int32Array;
  private readonly indexes: Uint8Array;
  private readonly quantizer = new Quantizer();
  /** the delay field of the last frame, and its value in hundredths of a second */
  private last: { control: Buffer; delay: number } | null = null;
  frames = 0;
  bytes = 0;

  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.shown = new Int32Array(width * height).fill(-1);
    this.indexes = new Uint8Array(width * height);
    const head = Buffer.alloc(13);
    head.write("GIF89a", "latin1");
    head.writeUInt16LE(width, 6);
    head.writeUInt16LE(height, 8);
    this.push(head); // no global palette: every frame brings its own
    this.push(Buffer.from([0x21, 0xff, 11, ...Buffer.from("NETSCAPE2.0", "latin1"), 3, 1, 0, 0, 0])); // loop forever
  }

  /**
   * Add a frame from RGBA pixels. A pixel is repainted when what is shown differs from it by
   * more than `tolerance` (0–255) in some channel. If nothing needs repainting, the last
   * frame stays up longer instead.
   */
  add(rgba: Uint8ClampedArray, delayMs: number, tolerance = 5): void {
    const { width, height, shown, indexes, quantizer } = this;
    const delay = Math.max(2, Math.min(MAX_DELAY_CS, Math.round(delayMs / 10)));
    let x0 = width;
    let y0 = height;
    let x1 = -1;
    let y1 = -1;
    quantizer.clear();
    for (let y = 0, i = 0; y < height; y++) {
      for (let x = 0; x < width; x++, i++) {
        const r = rgba[i * 4];
        const g = rgba[i * 4 + 1];
        const b = rgba[i * 4 + 2];
        const s = shown[i];
        if (s >= 0 && near(r, s >> 16, tolerance) && near(g, (s >> 8) & 255, tolerance) && near(b, s & 255, tolerance)) continue;
        shown[i] = -2; // to be repainted
        quantizer.count(r, g, b);
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        y1 = y;
      }
    }
    if (x1 < 0) {
      if (this.last) {
        this.last.delay = Math.min(MAX_DELAY_CS, this.last.delay + delay);
        this.last.control.writeUInt16LE(this.last.delay, 4);
      }
      return;
    }

    const palette = quantizer.palette(MAX_COLORS);
    const keep = palette.length; // the "leave as is" color comes after the real ones
    const w = x1 - x0 + 1;
    const h = y1 - y0 + 1;
    let n = 0;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0, i = y * width + x0; x <= x1; x++, i++) {
        if (shown[i] !== -2) {
          indexes[n++] = keep;
          continue;
        }
        const c = quantizer.colorOf(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
        indexes[n++] = c;
        shown[i] = palette[c];
      }
    }

    let bits = 1;
    while (1 << bits < keep + 1) bits++;
    const control = Buffer.from([0x21, 0xf9, 4, (1 << 2) | 1, 0, 0, keep, 0]); // stays up, with see-through pixels
    control.writeUInt16LE(delay, 4);
    const place = Buffer.alloc(10);
    place[0] = 0x2c;
    [x0, y0, w, h].forEach((v, k) => place.writeUInt16LE(v, 1 + k * 2));
    place[9] = 0x80 | (bits - 1);
    const table = Buffer.alloc(3 << bits);
    palette.forEach((c, k) => table.writeUIntBE(c, k * 3, 3));
    this.push(control, place, table, lzw(indexes.subarray(0, n), Math.max(2, bits)));
    this.last = { control, delay };
    this.frames++;
  }

  finish(): Buffer {
    return Buffer.concat([...this.parts, Buffer.from([0x3b])]);
  }

  private push(...parts: Buffer[]): void {
    for (const p of parts) {
      this.parts.push(p);
      this.bytes += p.length;
    }
  }
}

const near = (a: number, b: number, tolerance: number) => a - b <= tolerance && b - a <= tolerance;

/** Counts colors, then splits them into boxes, always cutting the box whose colors are furthest from their average. */
class Quantizer {
  private readonly slot = new Int32Array(BINS).fill(-1);
  /** the bins in use, and for each its pixel count and the sum of each channel */
  private bins = new Int32Array(4096);
  private sums = new Float64Array(4096 * 4);
  private used = 0;
  private readonly box = new Uint8Array(BINS);

  clear(): void {
    for (let i = 0; i < this.used; i++) this.slot[this.bins[i]] = -1;
    this.used = 0;
  }

  count(r: number, g: number, b: number): void {
    const bin = binOf(r, g, b);
    let i = this.slot[bin];
    if (i < 0) {
      i = this.slot[bin] = this.used++;
      if (i >= this.bins.length) {
        const bins = new Int32Array(this.bins.length * 2);
        bins.set(this.bins);
        this.bins = bins;
        const sums = new Float64Array(this.sums.length * 2);
        sums.set(this.sums);
        this.sums = sums;
      }
      this.bins[i] = bin;
      this.sums.fill(0, i * 4, i * 4 + 4);
    }
    this.sums[i * 4] += r;
    this.sums[i * 4 + 1] += g;
    this.sums[i * 4 + 2] += b;
    this.sums[i * 4 + 3] += 1;
  }

  /** At most `max` colors for everything counted, as 0xRRGGBB. */
  palette(max: number): number[] {
    const { sums } = this;
    const order = Int32Array.from({ length: this.used }, (_, i) => i);
    const boxes = [measureBox(order, sums, 0, this.used)];
    while (boxes.length < max) {
      let worst = -1;
      for (let k = 0; k < boxes.length; k++) if (boxes[k].spread > 0 && (worst < 0 || boxes[k].spread > boxes[worst].spread)) worst = k;
      if (worst < 0) break;
      const { from, to, axis, cut } = boxes[worst];
      let mid = from;
      for (let i = from; i < to; i++) {
        const o = order[i] * 4;
        if (sums[o + axis] <= cut * sums[o + 3]) {
          const t = order[i];
          order[i] = order[mid];
          order[mid++] = t;
        }
      }
      if (mid === from || mid === to) {
        boxes[worst].spread = 0; // all on one side: nothing left to tell apart
        continue;
      }
      boxes[worst] = measureBox(order, sums, from, mid);
      boxes.push(measureBox(order, sums, mid, to));
    }
    return boxes.map(({ from, to, mean }, k) => {
      for (let i = from; i < to; i++) this.box[this.bins[order[i]]] = k;
      return (Math.round(mean[0]) << 16) | (Math.round(mean[1]) << 8) | Math.round(mean[2]);
    });
  }

  /** Which of the palette's colors stands for this one. */
  colorOf(r: number, g: number, b: number): number {
    return this.box[binOf(r, g, b)];
  }
}

const binOf = (r: number, g: number, b: number) => ((r >> SHIFT) << (2 * BITS)) | ((g >> SHIFT) << BITS) | (b >> SHIFT);

interface Box {
  from: number;
  to: number;
  mean: [number, number, number];
  /** summed squared distance from the mean along `axis`, the channel that varies most */
  spread: number;
  axis: number;
  cut: number;
}

function measureBox(order: Int32Array, sums: Float64Array, from: number, to: number): Box {
  const total = [0, 0, 0];
  const squares = [0, 0, 0];
  let count = 0;
  for (let i = from; i < to; i++) {
    const o = order[i] * 4;
    const n = sums[o + 3];
    count += n;
    for (let c = 0; c < 3; c++) {
      total[c] += sums[o + c];
      squares[c] += (sums[o + c] * sums[o + c]) / n;
    }
  }
  const mean = total.map((t) => t / count) as [number, number, number];
  // the eye tells greens apart best and blues worst
  const spreads = [0, 1, 2].map((c) => Math.max(0, squares[c] - total[c] * mean[c]) * [0.9, 1.2, 0.6][c]);
  const axis = spreads.indexOf(Math.max(...spreads));
  // less than a shade apart from the average: as good as one color
  return { from, to, mean, spread: to - from < 2 || spreads[axis] < 0.01 * count ? 0 : spreads[axis], axis, cut: mean[axis] };
}

const HASH_SIZE = 1 << 14;
const hashKeys = new Int32Array(HASH_SIZE);
const hashCodes = new Uint16Array(HASH_SIZE);

/** GIF's variable-length LZW, packed into blocks of at most 255 bytes. */
function lzw(pixels: Uint8Array, minBits: number): Buffer {
  const clear = 1 << minBits;
  const end = clear + 1;
  let out = Buffer.allocUnsafe(1024 + (pixels.length >> 2));
  let length = 0;
  let block = 0; // where the current block's length byte is
  const byte = (b: number) => {
    if (length + 3 > out.length) out = Buffer.concat([out], out.length * 2);
    if (length - block > 255) {
      out[block] = 255;
      block = length++;
    }
    out[length++] = b;
  };
  out[length++] = minBits;
  block = length++;

  let acc = 0;
  let accBits = 0;
  let size = minBits + 1;
  let next = end + 1;
  const emit = (code: number) => {
    acc |= code << accBits;
    accBits += size;
    while (accBits >= 8) {
      byte(acc & 255);
      acc >>>= 8;
      accBits -= 8;
    }
  };
  const restart = () => {
    emit(clear);
    hashKeys.fill(-1);
    size = minBits + 1;
    next = end + 1;
  };

  restart();
  let prefix = pixels[0];
  for (let i = 1; i < pixels.length; i++) {
    const p = pixels[i];
    const key = (prefix << 8) | p;
    let h = (Math.imul(key, 0x9e3779b1) >>> 18) & (HASH_SIZE - 1);
    while (hashKeys[h] !== -1 && hashKeys[h] !== key) h = (h + 1) & (HASH_SIZE - 1);
    if (hashKeys[h] === key) {
      prefix = hashCodes[h];
      continue;
    }
    emit(prefix);
    prefix = p;
    if (next < 4096) {
      hashKeys[h] = key;
      hashCodes[h] = next;
      if (next === 1 << size) size++;
      next++;
    } else restart();
  }
  emit(prefix);
  // the reader has one more code by now, so the end code may be a bit wider
  if (next === 1 << size && size < 12) size++;
  emit(end);
  if (accBits > 0) byte(acc & 255);
  const used = length - block - 1;
  out[block] = used;
  if (used > 0) out[length++] = 0;
  return out.subarray(0, length);
}
