// The pen heard on paper, made on the spot with WebAudio from the same pen samples that draw
// the line, live or in a replay. What each tool sounds like is decided in pen-sound.ts; here
// it is played. Off until asked for, and silent whenever nobody is watching.

import type { PackedSample } from "../shared/types.js";
import { chime, fillTap, LOOP_RMS, motionOf, penSound, SILENT, smoothPaper, speck, toothyPaper, voiceOf, volumeGain, waterDrop, type PenSound } from "./pen-sound.js";
import { recall, remember } from "./prefs.js";
import type { Stage } from "./stage.js";

/** Seconds in which the sound follows the pen: quick enough for corners, slow enough not to click. */
const FOLLOW = 0.014;
/** With no word from the pen for this long, it is standing still. */
const HOLD = 0.08;
/** The rubbing of a tool at full level, before the volume. */
const RUB = 1.15;

/** One pen's worth of sound in an audio context. Takes explicit times, so it can also be rendered offline and measured. */
export class PenVoice {
  private readonly smooth: AudioBufferSourceNode;
  private readonly tooth: AudioBufferSourceNode;
  private readonly smoothGain: GainNode;
  private readonly toothGain: GainNode;
  private readonly tool: BiquadFilterNode;
  /** paper soaks up the highest highs; without this it would hiss */
  private readonly soak: BiquadFilterNode;
  private readonly body: GainNode;
  private readonly rub: GainNode;
  private readonly singer: OscillatorNode;
  private readonly singing: GainNode;
  private readonly pan: StereoPannerNode;
  private readonly shots: Record<"speck" | "drop" | "tap", AudioBuffer>;
  /** when the next drop is due, counted in drops */
  private due = 1;
  private lastAt = 0;
  private dropNo = 0;

  constructor(
    private readonly ac: BaseAudioContext,
    out: AudioNode,
  ) {
    const { sampleRate } = ac;
    const gain = (value: number, to: AudioNode) => {
      const g = ac.createGain();
      g.gain.value = value;
      g.connect(to);
      return g;
    };
    const loop = (data: Float32Array<ArrayBuffer>, to: AudioNode) => {
      const src = ac.createBufferSource();
      src.buffer = this.buffer(data);
      src.loop = true;
      src.connect(to);
      src.start();
      return src;
    };
    this.pan = ac.createStereoPanner();
    this.pan.connect(out);
    // a hint of the room, so the pen is on a desk and not inside your head
    const room = ac.createConvolver();
    room.buffer = this.buffer(roomEcho(sampleRate));
    const wet = gain(0.22, out);
    room.connect(wet);
    this.pan.connect(room);

    this.rub = gain(0, this.pan);
    this.tool = ac.createBiquadFilter();
    this.tool.type = "bandpass";
    this.soak = ac.createBiquadFilter();
    this.soak.type = "lowpass";
    this.soak.Q.value = 0.5;
    this.tool.connect(this.soak).connect(this.rub);
    this.body = gain(0, this.rub);
    const board = ac.createBiquadFilter();
    board.type = "lowpass";
    board.frequency.value = 230;
    board.Q.value = 2;
    board.connect(this.body);
    this.smoothGain = gain(0, this.tool);
    this.toothGain = gain(0, this.tool);
    this.smooth = loop(smoothPaper(sampleRate, 2.3), this.smoothGain);
    this.tooth = loop(toothyPaper(sampleRate, 3.1), this.toothGain);
    this.tooth.connect(board);

    this.singing = gain(0, this.pan);
    const reed = ac.createBiquadFilter();
    reed.type = "bandpass";
    reed.frequency.value = 2200;
    reed.Q.value = 0.7;
    reed.connect(this.singing);
    this.singer = ac.createOscillator();
    this.singer.type = "sawtooth";
    this.singer.connect(reed);
    this.singer.start();
    this.shots = { speck: this.buffer(speck(sampleRate)), drop: this.buffer(waterDrop(sampleRate)), tap: this.buffer(fillTap(sampleRate)) };
  }

  /** Sound like this from `at` on, fading by itself if nothing more is heard from the pen. */
  play(s: PenSound, at: number, wet = false): void {
    const { ac } = this;
    const to = (p: AudioParam, value: number, tau = FOLLOW) => {
      p.cancelScheduledValues(at);
      p.setTargetAtTime(value, at, tau);
    };
    to(this.tool.frequency, Math.min(s.center, ac.sampleRate * 0.45), 0.02);
    to(this.tool.Q, s.width);
    to(this.soak.frequency, Math.min(s.center * 1.9, ac.sampleRate * 0.45), 0.02);
    // slower than the loops were made for, the texture is duller and grainier, as it should be
    to(this.smooth.playbackRate, 0.55 + 0.45 * s.rate, 0.02);
    to(this.tooth.playbackRate, s.rate, 0.02);
    to(this.smoothGain.gain, 1 - 0.75 * s.grit);
    to(this.toothGain.gain, 1.25 * s.grit);
    to(this.body.gain, s.body * 2.2);
    to(this.rub.gain, s.level * RUB);
    this.rub.gain.setTargetAtTime(0, at + HOLD, 0.03);
    to(this.singer.frequency, s.squeakHz, 0.025);
    to(this.singing.gain, s.squeak * s.level * 0.16, 0.03);
    this.singing.gain.setTargetAtTime(0, at + HOLD, 0.02);
    this.drip(s.drops, at, wet);
  }

  /** The pen has left the paper. */
  lift(at: number): void {
    for (const p of [this.rub.gain, this.singing.gain]) {
      p.cancelScheduledValues(at);
      p.setTargetAtTime(0, at, 0.012);
    }
  }

  /** Where on the sheet the pen is, -1 (left) to 1 (right). */
  place(x: number, at: number): void {
    this.pan.pan.cancelScheduledValues(at);
    this.pan.pan.setTargetAtTime(Math.max(-1, Math.min(1, x)) * 0.4, at, 0.05);
  }

  /** The tip lands on the paper. */
  touch(firmness: number, at: number): void {
    if (firmness > 0) this.shoot("speck", at, 0.07 * firmness, 0.8 + 0.3 * this.chance());
  }

  /** Paint is tipped into a shape. */
  tap(at: number): void {
    this.shoot("tap", at, 0.3, 0.94 + 0.12 * this.chance());
  }

  /** Drops fall at `perSecond` on average, unevenly, between the last call and this one. */
  private drip(perSecond: number, at: number, wet: boolean): void {
    const dt = Math.max(0, Math.min(0.05, at - this.lastAt));
    this.lastAt = at;
    this.due -= perSecond * dt;
    while (this.due <= 0) {
      this.due += -Math.log(1 - 0.98 * this.chance());
      const u = this.chance();
      if (wet) this.shoot("drop", at + this.chance() * 0.016, 0.012 + 0.03 * u * u, 0.7 + 0.9 * this.chance());
      else this.shoot("speck", at + this.chance() * 0.016, 0.03 + 0.11 * u * u, 0.6 + 1.1 * this.chance());
    }
  }

  private shoot(what: keyof PenVoice["shots"], at: number, loudness: number, rate: number): void {
    const src = this.ac.createBufferSource();
    src.buffer = this.shots[what];
    src.playbackRate.value = rate;
    const g = this.ac.createGain();
    g.gain.value = loudness;
    src.connect(g).connect(this.pan);
    src.onended = () => g.disconnect();
    src.start(at);
  }

  /** The next of a fixed run of chances in 0..1. */
  private chance(): number {
    this.dropNo = (this.dropNo + 0.618034) % 1;
    const s = Math.sin((this.dropNo + 1) * 7919.31) * 43758.5453;
    return s - Math.floor(s);
  }

  private buffer(data: Float32Array<ArrayBuffer>): AudioBuffer {
    const b = this.ac.createBuffer(1, data.length, this.ac.sampleRate);
    b.copyToChannel(data, 0);
    return b;
  }
}

/** The first moments of a small room: noise that dies within a tenth of a second. */
function roomEcho(sampleRate: number): Float32Array<ArrayBuffer> {
  const out = smoothPaper(sampleRate, 0.11, 9);
  for (let i = 0; i < out.length; i++) out[i] *= Math.exp(-i / (sampleRate * 0.022)) * Math.min(1, i / (sampleRate * 0.004)) * (0.35 / LOOP_RMS) * 0.1;
  return out;
}

export interface Desk {
  voice: PenVoice;
  /** the volume; starts at 0 */
  master: GainNode;
  /** the last thing before the speakers */
  limiter: DynamicsCompressorNode;
}

/** A voice, its volume, and a limiter that sees to it that nothing ever comes out loud. */
export function setUpDesk(ac: BaseAudioContext): Desk {
  const limiter = ac.createDynamicsCompressor();
  limiter.threshold.value = -18;
  limiter.knee.value = 10;
  limiter.ratio.value = 14;
  limiter.attack.value = 0.002;
  limiter.release.value = 0.12;
  limiter.connect(ac.destination);
  const master = ac.createGain();
  master.gain.value = 0;
  master.connect(limiter);
  return { voice: new PenVoice(ac, master), master, limiter };
}

/** More of a stroke than this arriving at once, in ms, is a jump in a recording and not a hand at work. */
const LEAP = 160;

/** Turns what the pen does into sound on a voice. Used by the page, and by the offline check. */
export class PenListener {
  private brush = "pencil";
  private size = 3;
  private last: PackedSample | null = null;
  private travel = 0;
  /** when the latest strokes began, to notice a recording being skipped through */
  private begun: number[] = [];

  constructor(private readonly voice: PenVoice) {}

  /** `pace` is how fast it plays: 1 is real time, 0 instant. */
  begin(style: { brush: string; size: number }, at: number, pace: number): void {
    this.begun = [...this.begun.filter((t) => at - t < 0.25), at];
    this.brush = style.brush;
    this.size = style.size;
    this.last = null;
    this.travel = 0;
    if (this.listening(pace)) this.voice.touch(voiceOf(this.brush).touch, at);
  }

  /** `width` is the sheet's: the pen is heard from where it is. */
  move(samples: readonly PackedSample[], at: number, pace: number, width: number): void {
    const end = samples[samples.length - 1];
    if (!end) return;
    const leap = pace > 0 && (end[3] - (this.last ?? samples[0])[3]) / pace > LEAP;
    const m = motionOf(this.last, samples, pace);
    this.last = end;
    this.travel += m.distance;
    this.voice.place((end[0] / width) * 2 - 1, at);
    this.voice.play(this.listening(pace) && !leap ? penSound(this.brush, { ...m, size: this.size, travel: this.travel }) : SILENT, at, voiceOf(this.brush).wet);
  }

  lift(at: number): void {
    this.last = null;
    this.voice.lift(at);
  }

  tap(x: number, at: number, pace: number, width: number): void {
    this.voice.place((x / width) * 2 - 1, at);
    if (pace > 0) this.voice.tap(at);
  }

  /** At instant speed, or when strokes fly by faster than anyone draws, there is nothing to hear. */
  private listening(pace: number): boolean {
    return pace > 0 && this.begun.length < 8;
  }
}

/** The sound of the page: a switch, a volume, and an audio context that only runs when it is wanted. */
export class Sound {
  on = recall("sound") === "on";
  volume = Math.max(0, Math.min(1, Number(recall("volume") ?? 0.5) || 0));
  private ac: AudioContext | null = null;
  private desk: Desk | null = null;
  private listener: PenListener | null = null;
  /** browsers only allow sound after the person has touched the page */
  private touched = false;
  private ringing = false;

  constructor(private readonly changed: () => void) {
    const touch = () => {
      if (this.touched) return;
      this.touched = true;
      if (this.on) this.start();
    };
    for (const type of ["pointerup", "keydown"] as const) addEventListener(type, touch, { capture: true });
    document.addEventListener("visibilitychange", () => this.settle());
  }

  set(on: boolean): void {
    this.on = on;
    remember("sound", on ? "on" : null);
    if (on) this.start();
    else this.settle();
    this.changed();
  }

  setVolume(v: number): void {
    this.volume = Math.max(0, Math.min(1, v));
    remember("volume", String(this.volume));
    this.settle();
    this.changed();
  }

  /** Listen to the pen on a stage. */
  attach(stage: Stage, pace: () => number): void {
    const hear = (f: (l: PenListener, at: number) => void) => {
      if (this.on && this.listener && this.ac?.state === "running" && !document.hidden) f(this.listener, this.ac.currentTime);
    };
    stage.ear = {
      begin: (style) => hear((l, at) => l.begin(style, at, pace())),
      move: (samples) => hear((l, at) => l.move(samples, at, pace(), stage.spec.width)),
      lift: () => hear((l, at) => l.lift(at)),
      tap: (x) => hear((l, at) => l.tap(x, at, pace(), stage.spec.width)),
    };
  }

  /** A small bell, for a drawing that finished while the person was elsewhere. */
  async ring(): Promise<void> {
    if (!this.touched) return;
    this.open();
    const ac = this.ac!;
    this.ringing = true;
    await ac.resume();
    const src = ac.createBufferSource();
    const data = chime(ac.sampleRate);
    src.buffer = ac.createBuffer(1, data.length, ac.sampleRate);
    src.buffer.copyToChannel(data, 0);
    const g = ac.createGain();
    g.gain.value = 0.16 * Math.max(0.35, volumeGain(this.volume) * 2);
    src.connect(g).connect(this.desk!.limiter);
    src.onended = () => {
      g.disconnect();
      this.ringing = false;
      this.settle();
    };
    src.start();
  }

  private open(): void {
    if (this.ac) return;
    this.ac = new AudioContext({ latencyHint: "interactive" });
    this.desk = setUpDesk(this.ac);
    this.listener = new PenListener(this.desk.voice);
  }

  private start(): void {
    if (!this.touched) return;
    this.open();
    this.settle();
  }

  /** Bring the volume to where it should be, gently, and let the audio rest when it isn't needed. */
  private settle(): void {
    const { ac } = this;
    if (!ac || !this.desk) return;
    const { gain } = this.desk.master;
    const audible = this.on && !document.hidden;
    gain.cancelScheduledValues(ac.currentTime);
    gain.setTargetAtTime(audible ? volumeGain(this.volume) : 0, ac.currentTime, audible ? 0.12 : 0.03);
    if (audible) void ac.resume();
    else setTimeout(() => (!this.on || document.hidden) && ac.state === "running" && !this.ringing && void ac.suspend(), 250);
  }
}
