// What the viewer's buttons do: start a drawing, nudge the artist, pause, resume, stop,
// and change the pen speed. Nothing a browser sends can draw on the canvas itself.

import { parseColor } from "../shared/color.js";
import type { ClientMsg } from "../shared/protocol.js";
import { CANVAS_PRESETS, type CanvasSpec } from "../shared/types.js";
import { Recorder } from "./recorder.js";
import type { Runner } from "./runner.js";
import type { Studio } from "./studio.js";

export interface ControlDeps {
  studio: Studio;
  recorder: Recorder;
  /** null in MCP mode, where the MCP client does the drawing */
  runner: Runner | null;
  /** the sheet a drawing gets unless the start form picks another */
  sheet: CanvasSpec;
}

export function viewerControls({ studio, recorder, runner, sheet }: ControlDeps): (msg: ClientMsg) => void {
  return (msg) => {
    switch (msg.type) {
      case "start": {
        if (!runner) {
          studio.addFeed("system", "This Easel is in MCP mode: the drawing is driven by your MCP client, not from here.");
          return;
        }
        const prompt = msg.prompt.trim();
        if (!prompt) return;
        runner.halt();
        const size = CANVAS_PRESETS[msg.canvas ?? ""] ?? sheet;
        const spec = { width: size.width, height: size.height, paper: parseColor(msg.paper ?? "") ?? sheet.paper };
        const { model, effort } = runner.resolve(msg.model, msg.effort);
        recorder.end();
        const id = Recorder.newId(prompt);
        studio.reset(spec, id);
        recorder.begin({ id, mode: studio.mode, prompt, model, effort, canvas: studio.spec });
        studio.addFeed("prompt", prompt);
        runner.begin(prompt, model, effort);
        return;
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
