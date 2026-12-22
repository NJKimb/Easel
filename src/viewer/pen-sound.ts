// What a pen on paper sounds like, as plain numbers: no audio API here, so it can be tested.
//
// A pencil's sound is friction. The point keeps catching on the paper's fibers and letting
// go, hundreds of times a second, and each slip is a tiny burst of noise. Two things follow
// from that, and they make a pencil sound like a pencil rather than like hiss:
//  - the faster the point travels, the faster the fibers go by, so a quick line is louder
//    and brighter, and the sound falls away wherever the pen slows into a corner;
//  - the slips are uneven. A hard point on toothy paper crackles, a wet brush glides.
// So the paper is a strip of texture that plays as fast as the pen moves (`rate`), through a
// filter that stands for the tool (`center`, `width`), over the low knock of the board below.

import { BRUSH_PRESETS } from "../shared/brushes.js";
import { noise1, Rng } from "../shared/rng.js";
import type { PackedSample } from "../shared/types.js";

/** How the pen moves right now, as seen on screen. */
export interface PenMotion {
  /** canvas px per second, playback speed included */
  speed: number;
  /** 0..1 */
  pressure: number;
  /** the tip's width in canvas px */
  size: number;
  /** how far this stroke has come, in px: the paper is uneven, and the same stroke sounds the same twice */
  travel: number;
}

/** Settings for the sound of this moment. */
export interface PenSound {
  /** 0..1, how loud the tool rubs */
  level: number;
  /** Hz, the brightest part of the rubbing */
  center: number;
  /** filter Q: small is broad and airy, large is narrow */
  width: number;
  /** how fast the paper's texture goes by, 1 at an easy pace */
  rate: number;
  /** 0..1, smooth gliding to crackling grit */
  grit: number;
  /** 0..1, the board under the paper */
  body: number;
  /** 0..1, a felt tip or a rubber catching and singing */
  squeak: number;
  squeakHz: number;
  /** small separate sounds per second: drops flicked onto the paper, water in the brush */
  drops: number;
}

/** The character of one tool. */
interface Voice {
  loud: number;
  /** Hz, where it is brightest when slow and when fast */
  band: [number, number];
  width: number;
  grit: number;
  body: number;
  squeak?: number;
  squeakHz?: number;
  /** drops per second at full tilt, and what they are: dry specks or water */
  drops?: number;
  wet?: boolean;
  /** how firmly it lands on the paper, 0..1 */
  touch: number;
}

const VOICES: Record<string, Voice> = {
  pencil: { loud: 0.8, band: [1500, 3500], width: 0.6, grit: 0.55, body: 0.16, touch: 0.5 },
  ink: { loud: 0.5, band: [2300, 4700], width: 0.8, grit: 0.3, body: 0.07, touch: 0.4 },
  marker: { loud: 0.62, band: [700, 1700], width: 0.5, grit: 0.1, body: 0.2, squeak: 0.5, squeakHz: 1750, touch: 0.55 },
  brush: { loud: 0.55, band: [420, 1250], width: 0.45, grit: 0.05, body: 0.1, touch: 0.12 },
  flat: { loud: 0.62, band: [520, 1500], width: 0.45, grit: 0.12, body: 0.14, touch: 0.2 },
  charcoal: { loud: 0.95, band: [1000, 2500], width: 0.4, grit: 0.85, body: 0.4, touch: 0.6 },
  pastel: { loud: 0.75, band: [1100, 2900], width: 0.42, grit: 0.62, body: 0.25, touch: 0.4 },
  crayon: { loud: 0.7, band: [800, 2100], width: 0.5, grit: 0.45, body: 0.3, squeak: 0.08, squeakHz: 1100, touch: 0.5 },
  rake: { loud: 0.65, band: [1300, 3400], width: 0.5, grit: 0.38, body: 0.12, touch: 0.25 },
  smudge: { loud: 0.45, band: [260, 760], width: 0.5, grit: 0.08, body: 0.35, touch: 0.1 },
  eraser: { loud: 0.7, band: [380, 1100], width: 0.6, grit: 0.35, body: 0.5, squeak: 0.12, squeakHz: 640, touch: 0.45 },
  watercolor: { loud: 0.45, band: [340, 950], width: 0.5, grit: 0.03, body: 0.05, drops: 7, wet: true, touch: 0.1 },
  spatter: { loud: 0.05, band: [1500, 3600], width: 0.5, grit: 0.3, body: 0.02, drops: 34, touch: 0 },
};

/** A tool without a voice of its own borrows the one that works most like it. */
const BY_TIP: Record<string, string> = { flat: "flat", bristle: "pastel", charcoal: "charcoal", rake: "rake", smudge: "smudge" };

export function voiceOf(brush: string): Voice {
  const preset = (BRUSH_PRESETS as Record<string, { tip?: string; grain: number; hardness: number } | undefined>)[brush];
  return VOICES[brush] ?? VOICES[BY_TIP[preset?.tip ?? ""] ?? (preset && preset.hardness < 0.6 ? "brush" : "pencil")];
}

/** An easy drawing pace, canvas px per second. */
const PACE = 1200;
/** Slower than this the point is resting, not rubbing. */
const REST = 12;

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

export const SILENT: PenSound = { level: 0, center: 1000, width: 0.5, rate: 0.3, grit: 0, body: 0, squeak: 0, squeakHz: 1000, drops: 0 };

/** The sound of a tool moving like this. Everything stays within bounds however fast the pen goes. */
export function penSound(brush: string, m: PenMotion): PenSound {
  const voice = voiceOf(brush);
  if (!(m.speed > REST)) return { ...SILENT, center: voice.band[0], width: voice.width, grit: voice.grit };
  const v = (m.speed - REST) / PACE;
  const press = clamp01(m.pressure);
  const swift = v / (v + 0.9); // 0 at rest, about half at an easy pace, never quite 1
  const wide = clamp01(Math.log2(Math.max(1, m.size) / 4) / 6);
  // paper and hand are never quite even
  const uneven = 1 + 0.22 * noise1(m.travel / 26, 7) + 0.12 * noise1(m.travel / 7, 11);
  const push = 0.22 + 0.78 * Math.pow(press, 0.8);
  const level = clamp01(voice.loud * (1 - Math.exp(-1.25 * Math.pow(v, 0.85))) * push * (0.9 + 0.25 * wide) * uneven);
  // felt sings only now and then, when it is pressed and neither crawling nor racing
  const mood = clamp01((noise1(m.travel / 75, 23) - 0.22) * 2.4);
  const squeak = (voice.squeak ?? 0) * mood * press * clamp01(v * 2.5) * (1 - 0.6 * swift);
  return {
    level,
    center: (voice.band[0] + (voice.band[1] - voice.band[0]) * swift) * (1 - 0.3 * wide),
    width: voice.width,
    rate: 0.3 + 1.7 * swift,
    grit: clamp01(voice.grit * (1.15 - 0.3 * swift)),
    body: voice.body * (0.6 + 0.4 * press),
    squeak: clamp01(squeak),
    squeakHz: (voice.squeakHz ?? 1000) * (0.82 + 0.5 * swift + 0.07 * noise1(m.travel / 18, 31)),
    drops: (voice.drops ?? 0) * (0.3 + 0.7 * swift) * (0.4 + 0.6 * press),
  };
}

/** Distance, speed and mean pressure over a batch of samples, with playback at `pace` × real speed. */
export function motionOf(before: PackedSample | null, batch: readonly PackedSample[], pace: number): { speed: number; pressure: number; distance: number } {
  let distance = 0;
  let pressure = 0;
  let prev = before;
  for (const s of batch) {
    if (prev) distance += Math.hypot(s[0] - prev[0], s[1] - prev[1]);
    pressure += s[2];
    prev = s;
  }
  const first = before ?? batch[0];
  const ms = batch.length ? batch[batch.length - 1][3] - first[3] : 0;
  return { speed: ms > 0 ? (distance / ms) * 1000 * pace : 0, pressure: batch.length ? pressure / batch.length : 0, distance };
}

/** What the volume slider (0..1) means as a gain. Ears hear in ratios, so the lower half stays usefully quiet. */
export const volumeGain = (v: number): number => Math.pow(clamp01(v), 1.7);

// ---------------------------------------------------------------- the sounds themselves

/** Scale a sound to a loudness (RMS). */
function level(a: Float32Array<ArrayBuffer>, rms: number): Float32Array<ArrayBuffer> {
  let sum = 0;
  for (const v of a) sum += v * v;
  const k = rms / (Math.sqrt(sum / a.length) || 1);
  for (let i = 0; i < a.length; i++) a[i] *= k;
  return a;
}

/** Loops are this loud, one-shots peak at 1. */
export const LOOP_RMS = 0.2;

/** Smooth paper: even noise, a loop without a seam. */
export function smoothPaper(sampleRate: number, seconds: number, seed = 1): Float32Array<ArrayBuffer> {
  const rng = new Rng(seed);
  const out = new Float32Array(Math.round(sampleRate * seconds));
  for (let i = 0; i < out.length; i++) out[i] = rng.next() * 2 - 1;
  return level(out, LOOP_RMS);
}

/**
 * Toothy paper: a point catching and slipping. Each slip is a burst of noise that starts at
 * once and dies within a few ms; most are faint, a few stand out. Bursts that run past the
 * end carry on at the beginning, so the loop has no seam.
 */
export function toothyPaper(sampleRate: number, seconds: number, seed = 2): Float32Array<ArrayBuffer> {
  const rng = new Rng(seed);
  const n = Math.round(sampleRate * seconds);
  const out = new Float32Array(n);
  const slips = Math.round(seconds * 650);
  for (let k = 0; k < slips; k++) {
    const at = Math.floor(rng.next() * n);
    const strength = Math.min(3, Math.exp(rng.gauss() * 0.6));
    const fade = sampleRate * rng.range(0.0008, 0.0045);
    const length = Math.min(n, Math.round(fade * 6));
    for (let i = 0; i < length; i++) out[(at + i) % n] += strength * Math.exp(-i / fade) * (rng.next() * 2 - 1);
  }
  return level(out, LOOP_RMS);
}

function oneShot(sampleRate: number, seconds: number, f: (t: number) => number): Float32Array<ArrayBuffer> {
  const out = new Float32Array(Math.round(sampleRate * seconds));
  let peak = 0;
  for (let i = 0; i < out.length; i++) {
    const t = i / sampleRate;
    // in within half a ms and out over the last tenth, so nothing clicks but the sound itself
    const edge = Math.min(1, t / 0.0005) * Math.min(1, (seconds - t) / (seconds * 0.1));
    out[i] = f(t) * edge;
    peak = Math.max(peak, Math.abs(out[i]));
  }
  for (let i = 0; i < out.length; i++) out[i] /= peak || 1;
  return out;
}

/** A tip landing on the paper, or a dry speck of paint. */
export function speck(sampleRate: number, seed = 3): Float32Array<ArrayBuffer> {
  const rng = new Rng(seed);
  return oneShot(sampleRate, 0.03, (t) => (rng.next() * 2 - 1) * Math.exp(-t / 0.0028) + 0.35 * Math.sin(2 * Math.PI * 210 * t) * Math.exp(-t / 0.007));
}

/** A drop of water: a bubble that rings and rises as it closes. */
export function waterDrop(sampleRate: number): Float32Array<ArrayBuffer> {
  return oneShot(sampleRate, 0.09, (t) => Math.sin(2 * Math.PI * (620 * t + 2600 * t * t)) * Math.exp(-t / 0.016));
}

/** The tap of a fill: a knuckle's knock on the board, and paint spreading after it. */
export function fillTap(sampleRate: number, seed = 5): Float32Array<ArrayBuffer> {
  const rng = new Rng(seed);
  let soft = 0;
  return oneShot(sampleRate, 0.4, (t) => {
    soft += (rng.next() * 2 - 1 - soft) * 0.09;
    const knock = Math.sin(2 * Math.PI * (118 * t + 2.1 * (1 - Math.exp(-t / 0.02)))) * Math.exp(-t / 0.045);
    return knock + soft * 0.55 * Math.min(1, t / 0.03) * Math.exp(-t / 0.11);
  });
}

/** A small bell for a finished drawing: two soft notes, a fifth apart. */
export function chime(sampleRate: number): Float32Array<ArrayBuffer> {
  const note = (t: number, hz: number) =>
    t <= 0 ? 0 : Math.min(1, t / 0.006) * (Math.sin(2 * Math.PI * hz * t) * Math.exp(-t / 0.55) + 0.28 * Math.sin(2 * Math.PI * hz * 2.76 * t) * Math.exp(-t / 0.16) + 0.1 * Math.sin(2 * Math.PI * hz * 5.4 * t) * Math.exp(-t / 0.05));
  return oneShot(sampleRate, 2.4, (t) => note(t, 523.25) + 0.85 * note(t - 0.19, 783.99));
}
