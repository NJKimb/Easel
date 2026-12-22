// The sound of the pen: how motion turns into sound settings, and the textures it is made of.

import { describe, expect, it } from "vitest";
import { strokeSamples } from "../src/shared/motion.js";
import { BRUSHES, packSample, type PackedSample } from "../src/shared/types.js";
import { chime, fillTap, LOOP_RMS, motionOf, penSound, smoothPaper, speck, toothyPaper, voiceOf, volumeGain, waterDrop, type PenMotion } from "../src/viewer/pen-sound.js";

const easy: PenMotion = { speed: 1200, pressure: 0.6, size: 4, travel: 100 };
/** The mean over a stretch of paper, so its unevenness doesn't matter. */
const mean = (f: (travel: number) => number) => {
  let sum = 0;
  for (let i = 0; i < 400; i++) sum += f(i * 3.7);
  return sum / 400;
};
const loudness = (brush: string, m: Partial<PenMotion>) => mean((travel) => penSound(brush, { ...easy, ...m, travel }).level);

describe("penSound", () => {
  it("is silent while the pen rests, whatever it presses", () => {
    for (const b of BRUSHES) {
      expect(penSound(b, { ...easy, speed: 0, pressure: 1 }).level).toBe(0);
      expect(penSound(b, { ...easy, speed: NaN }).level).toBe(0);
    }
  });

  it("gets louder with speed and with pressure", () => {
    for (const b of BRUSHES) {
      const bySpeed = [60, 300, 1200, 4000].map((speed) => loudness(b, { speed }));
      const byPressure = [0.1, 0.4, 0.7, 1].map((pressure) => loudness(b, { pressure }));
      for (const row of [bySpeed, byPressure]) expect([...row].sort((x, y) => x - y)).toEqual(row);
    }
  });

  it("gets brighter as the pen speeds up, because the fibers go by faster", () => {
    const slow = penSound("pencil", { ...easy, speed: 200 });
    const fast = penSound("pencil", { ...easy, speed: 3000 });
    expect(fast.center).toBeGreaterThan(slow.center * 1.3);
    expect(fast.rate).toBeGreaterThan(slow.rate * 1.5);
  });

  it("stays within bounds at any speed, so nothing can startle", () => {
    for (const b of BRUSHES)
      for (const speed of [13, 1200, 9600, 1e7])
        for (let travel = 0; travel < 2000; travel += 37) {
          const s = penSound(b, { speed, pressure: 1, size: 240, travel });
          for (const v of [s.level, s.grit, s.body, s.squeak]) {
            expect(v).toBeGreaterThanOrEqual(0);
            expect(v).toBeLessThanOrEqual(1);
          }
          expect(s.center).toBeGreaterThan(100);
          expect(s.center).toBeLessThan(8000);
          expect(s.rate).toBeLessThanOrEqual(2);
          expect(s.drops).toBeLessThan(40);
        }
  });

  it("gives each tool its own character", () => {
    const at = (b: string) => penSound(b, easy);
    expect(at("pencil").center).toBeGreaterThan(at("charcoal").center);
    expect(at("charcoal").center).toBeGreaterThan(at("brush").center);
    expect(at("charcoal").grit).toBeGreaterThan(at("pencil").grit);
    expect(at("pencil").grit).toBeGreaterThan(at("brush").grit * 4);
    expect(at("watercolor").drops).toBeGreaterThan(0);
    expect(at("spatter").drops).toBeGreaterThan(at("watercolor").drops);
    expect(at("spatter").level).toBeLessThan(0.1);
  });

  it("lets a marker squeak now and then, not all the time", () => {
    const sings = Array.from({ length: 300 }, (_, i) => penSound("marker", { ...easy, travel: i * 11 }).squeak > 0);
    const share = sings.filter(Boolean).length / sings.length;
    expect(share).toBeGreaterThan(0.05);
    expect(share).toBeLessThan(0.6);
  });

  it("has a voice for a brush it has never heard of", () => {
    expect(voiceOf("a brush from the future")).toBe(voiceOf("pencil"));
    for (const b of BRUSHES) expect(penSound(b, easy).level).toBeGreaterThan(0);
  });
});

describe("motionOf", () => {
  const line = strokeSamples([{ x: 100, y: 100 }, { x: 500, y: 100 }, { x: 500, y: 400 }], "normal", 3).map(packSample);
  /** The stroke as it arrives: one batch per 16 ms. */
  const batches = (pace: number) => {
    const out: PackedSample[][] = [];
    for (const s of line) (out[Math.floor(s[3] / (16 * pace))] ??= []).push(s);
    return out.filter(Boolean);
  };
  const speeds = (pace: number) => {
    let last: PackedSample | null = null;
    return batches(pace).map((b) => {
      const m = motionOf(last, b, pace);
      last = b[b.length - 1];
      return m.speed;
    });
  };

  it("hears the pen slow down into a corner", () => {
    const v = speeds(1);
    const corner = line.findIndex((s) => Math.hypot(s[0] - 500, s[1] - 100) < 1);
    const at = batches(1).findIndex((b) => b.includes(line[corner]));
    expect(Math.min(...v.slice(at - 1, at + 3))).toBeLessThan(Math.max(...v) * 0.25);
  });

  it("scales with the playback speed", () => {
    expect(Math.max(...speeds(2)) / Math.max(...speeds(1))).toBeCloseTo(2, 0);
  });

  it("copes with a dot and with nothing", () => {
    expect(motionOf(null, [], 1)).toEqual({ speed: 0, pressure: 0, distance: 0 });
    expect(motionOf(null, [[5, 5, 0.5, 0]], 1)).toEqual({ speed: 0, pressure: 0.5, distance: 0 });
  });
});

describe("the textures", () => {
  const rate = 44100;
  const rms = (a: Float32Array) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);
  /** How much the signal is made of separate bursts: 3 for steady noise, more for crackle. */
  const crackle = (a: Float32Array) => a.reduce((s, v) => s + v ** 4, 0) / a.length / rms(a) ** 4;

  it("are equally loud, and toothy paper crackles where smooth paper doesn't", () => {
    const smooth = smoothPaper(rate, 2);
    const tooth = toothyPaper(rate, 2);
    expect(rms(smooth)).toBeCloseTo(LOOP_RMS, 3);
    expect(rms(tooth)).toBeCloseTo(LOOP_RMS, 3);
    expect(crackle(smooth)).toBeLessThan(3);
    expect(crackle(tooth)).toBeGreaterThan(4);
  });

  it("start and end at silence when they are played once", () => {
    for (const shot of [speck(rate), waterDrop(rate), fillTap(rate), chime(rate)]) {
      expect(Math.abs(shot[0])).toBeLessThan(0.01);
      expect(Math.abs(shot[shot.length - 1])).toBeLessThan(0.01);
      expect(Math.max(...shot.map(Math.abs))).toBeCloseTo(1, 5);
    }
  });
});

it("keeps the lower half of the volume slider quiet, and never exceeds full", () => {
  expect(volumeGain(0)).toBe(0);
  expect(volumeGain(0.5)).toBeLessThan(0.35);
  expect(volumeGain(1)).toBe(1);
  expect(volumeGain(7)).toBe(1);
});
