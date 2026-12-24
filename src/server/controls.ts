// What the viewer's buttons do: start a drawing (or carry on with an earlier one), nudge the
// artist, pause, resume, stop, and change the pen speed. Nothing a browser sends can draw on
// the canvas itself.

import type { Canvas } from "@napi-rs/canvas";
import { readFile } from "node:fs/promises";
import { parseColor } from "../shared/color.js";
import type { ActivityState, ClientMsg } from "../shared/protocol.js";
import { CANVAS_PRESETS, type CanvasSpec, type LayerName } from "../shared/types.js";
import { Playback } from "./playback.js";
import type { Recorder } from "./recorder.js";
import { normalizeReferenceImage, type ReferenceStore } from "./reference.js";
import type { Runner } from "./runner.js";
import type { Studio } from "./studio.js";
import type { VisionImage } from "./vision.js";

export interface ControlDeps {
  studio: Studio;
  recorder: Recorder;
  references?: ReferenceStore;
  /** null in MCP mode, where the MCP client does the drawing */
  runner: Runner | null;
  /** the sheet a drawing gets unless the start form picks another */
  sheet: CanvasSpec;
  /** why drawings can't be started from the viewer here, if they can't */
  startRefusal?: string;
}

export type StartResult = { ok: true } | { ok: false; error: string };

const EXPIRED_REFERENCE = "That reference image has expired or was cleared. Please re-attach it and try again.";
const MCP_MODE = "This Easel is in MCP mode: drawings are driven by your MCP client.";

export function viewerControls(deps: ControlDeps): (msg: ClientMsg) => StartResult | Promise<StartResult> | void {
  const { studio, recorder, references, runner, sheet } = deps;
  /** counts start requests: rebuilding an earlier drawing takes a moment, and only the last request counts */
  let starts = 0;

  const start = (msg: Extract<ClientMsg, { type: "start" }>): StartResult | Promise<StartResult> => {
    if (!runner || deps.startRefusal) {
      const error = deps.startRefusal ?? MCP_MODE;
      studio.addFeed("system", error);
      return { ok: false, error };
    }
    const ref = msg.referenceId ? references?.get(msg.referenceId) : undefined;
    if (msg.referenceId && !ref) {
      studio.addFeed("error", EXPIRED_REFERENCE);
      return { ok: false, error: EXPIRED_REFERENCE };
    }
    const prompt = msg.prompt.trim() || (ref ? "Draw the reference image" : "");
    if (!prompt) return { ok: false, error: msg.continueFrom ? "Say how to carry on with the drawing." : "Enter a prompt or attach a reference image." };
    const request = { prompt, model: msg.model, effort: msg.effort, reference: ref?.image ?? null };
    const ticket = ++starts;

    if (!msg.continueFrom) {
      const size = Object.hasOwn(CANVAS_PRESETS, msg.canvas ?? "") ? CANVAS_PRESETS[msg.canvas!] : sheet;
      const spec = { width: size.width, height: size.height, paper: parseColor(msg.paper ?? "") ?? sheet.paper };
      beginDrawing({ studio, recorder, runner }, { ...request, sheet: spec });
      return { ok: true };
    }
    return earlierDrawing({ studio, recorder, runner }, msg.continueFrom).then((earlier) => {
      if (ticket !== starts) return { ok: false, error: "Another drawing was started in the meantime." };
      if (!earlier) return { ok: false, error: "That recording can't be opened, so there is nothing to carry on with." };
      beginDrawing({ studio, recorder, runner }, { ...request, reference: request.reference ?? earlier.reference, sheet: earlier.sheet, earlier });
      return { ok: true };
    });
  };

  return (msg) => {
    switch (msg.type) {
      case "start":
        return start(msg);
      case "nudge":
        if (runner) runner.nudge(msg.text);
        else studio.nudge(msg.text);
        return;
      case "control":
        if (msg.action === "pause") studio.pause();
        else if (msg.action === "resume") {
          const wasStopped = studio.stopped;
          studio.resume();
          if (runner && wasStopped) runner.resume();
        } else {
          studio.stop();
          runner?.halt();
          recorder.saveFinal();
        }
        return;
      case "speed":
        studio.setSpeed(msg.speed);
        return;
    }
  };
}

// ---------------------------------------------------------------- starting a drawing

interface Easel {
  studio: Studio;
  recorder: Recorder;
  runner: Runner;
}

export interface DrawingStart {
  prompt: string;
  model?: string;
  effort?: string;
  reference?: VisionImage | null;
  sheet: CanvasSpec;
  /** a drawing to carry on with; it is already on the sheet when the artist starts */
  earlier?: EarlierDrawing | null;
}

/** Put up a fresh sheet, start its recording, and set the artist to work. Used by the viewer and by `easel draw`. */
export function beginDrawing({ studio, recorder, runner }: Easel, start: DrawingStart): void {
  const { prompt, reference, earlier } = start;
  runner.halt();
  const { model, effort } = runner.resolve(start.model, start.effort);
  recorder.end();
  const id = recorder.freshId(prompt);
  studio.mode = "runner";
  studio.reset(start.sheet, id);
  recorder.begin({ id, mode: studio.mode, prompt, model, effort, canvas: studio.spec, continuedFrom: earlier?.id ?? null });
  if (earlier) studio.layBase(earlier.layers);
  studio.addFeed("prompt", prompt, reference ? `data:${reference.mediaType};base64,${reference.data}` : undefined);
  if (earlier) studio.addFeed("system", `Carrying on with ${earlier.title ? `"${earlier.title}"` : "an earlier drawing"}.`);
  runner.begin({ prompt, model, effort, reference, onSheet: earlier ? { title: earlier.title, prompt: earlier.prompt } : null });
}

export interface EarlierDrawing {
  id: string;
  title: string | null;
  prompt: string | null;
  sheet: CanvasSpec;
  layers: Record<LayerName, Canvas>;
  /** what it was drawn from; the artist gets to see it again unless a new one is given */
  reference: VisionImage | null;
}

const AT_WORK: readonly ActivityState[] = ["thinking", "drawing", "looking", "paused"];

/** A recorded drawing as it was left, signed or not. Null if there is no such recording. */
export async function earlierDrawing({ studio, recorder, runner }: Easel, id: string): Promise<EarlierDrawing | null> {
  const { current } = recorder;
  if (current?.id === id) {
    // it is still on the easel: let the artist put the pen down, so nothing is missing from the recording
    if (AT_WORK.includes(studio.status.state)) studio.stop();
    runner.halt();
    await runner.settled();
  }
  const playback = await Playback.open(recorder, id);
  if (!playback) return null;
  await playback.toEnd();
  const { meta, reference } = playback.recording;
  return {
    id,
    title: meta.title,
    prompt: meta.prompt,
    sheet: { width: playback.width, height: playback.height, paper: playback.paper },
    layers: playback.layers,
    reference: reference ? await readFile(reference).then((bytes) => normalizeReferenceImage(bytes, "reference image")).then((r) => r.image, () => null) : null,
  };
}
