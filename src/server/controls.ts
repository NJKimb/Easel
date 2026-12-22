// What the viewer's buttons do: start a drawing, nudge the artist, pause, resume, stop,
// and change the pen speed. Nothing a browser sends can draw on the canvas itself.

import { parseColor } from "../shared/color.js";
import type { ClientMsg } from "../shared/protocol.js";
import { CANVAS_PRESETS, type CanvasSpec } from "../shared/types.js";
import { Recorder } from "./recorder.js";
import type { ReferenceStore } from "./reference.js";
import type { Runner } from "./runner.js";
import type { Studio } from "./studio.js";

export interface ControlDeps {
  studio: Studio;
  recorder: Recorder;
  references?: ReferenceStore;
  /** null in MCP mode, where the MCP client does the drawing */
  runner: Runner | null;
  /** the sheet a drawing gets unless the start form picks another */
  sheet: CanvasSpec;
}

export function viewerControls({ studio, recorder, references, runner, sheet }: ControlDeps): (msg: ClientMsg) => { ok: boolean; error?: string } | void {
  return (msg) => {
    switch (msg.type) {
      case "start": {
        if (!runner) {
          studio.addFeed("system", "This Easel is in MCP mode: the drawing is driven by your MCP client, not from here.");
          return { ok: false, error: "This Easel is in MCP mode: drawings are driven by your MCP client." };
        }
        const ref = msg.referenceId ? references?.get(msg.referenceId) : undefined;
        if (msg.referenceId && !ref) {
          const error = "That reference image has expired or was cleared. Please re-attach it and try again.";
          studio.addFeed("error", error);
          return { ok: false, error };
        }
        const prompt = msg.prompt.trim() || (ref ? "Draw the reference image" : "");
        if (!prompt) return { ok: false, error: "Enter a prompt or attach a reference image." };
        runner.halt();
        const size = CANVAS_PRESETS[msg.canvas ?? ""] ?? sheet;
        const spec = { width: size.width, height: size.height, paper: parseColor(msg.paper ?? "") ?? sheet.paper };
        const { model, effort } = runner.resolve(msg.model, msg.effort);
        recorder.end();
        const id = Recorder.newId(prompt);
        studio.reset(spec, id);
        recorder.begin({ id, mode: studio.mode, prompt, model, effort, canvas: studio.spec });
        studio.addFeed("prompt", prompt, ref ? `data:${ref.image.mediaType};base64,${ref.image.data}` : undefined);
        runner.begin({ prompt, model, effort, reference: ref?.image ?? null });
        return { ok: true };
      }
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
