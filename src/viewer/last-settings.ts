// The settings of the last drawing, remembered on this device, and which model the start form
// should show because of them. No page here, so it can be tested on its own.

import type { RunnerChoices } from "../shared/protocol.js";
import { CANVAS_PRESETS, type CanvasSpec } from "../shared/types.js";
import { recall, remember } from "./prefs.js";

/** The settings of the last drawing started here. */
export interface Remembered {
  model: string;
  effort: string;
  canvas: string;
  paper: string;
  /** what the server offered first at the time: that changes when the person links another service */
  serverModel: string;
}

export function lastTime(): Partial<Remembered> {
  try {
    const v = JSON.parse(recall("start") ?? "{}") as unknown;
    return v && typeof v === "object" ? (v as Partial<Remembered>) : {};
  } catch {
    return {};
  }
}

/**
 * The model to show. What the person picked by hand comes first, then the last one used here
 * unless the server suggests another by now, then what the server suggests; always one that
 * is on the list.
 */
export function chooseModel(r: RunnerChoices, picked: string | null, last: Partial<Remembered>, shown: string | null): string {
  const offered = r.models.map((m) => m.id);
  const wishes = [picked, last.serverModel === r.defaultModel ? last.model : null, r.defaultModel, shown];
  return wishes.find((id): id is string => !!id && offered.includes(id)) ?? offered[0] ?? "";
}

/** The paper to show: the last one used here, otherwise the site's usual one. */
export function chooseSheet(usual: CanvasSpec | undefined, last: Partial<Remembered>): { canvas?: string; paper?: string } {
  const size = Object.keys(CANVAS_PRESETS).find((k) => CANVAS_PRESETS[k].width === usual?.width && CANVAS_PRESETS[k].height === usual?.height);
  return { canvas: last.canvas ?? size, paper: last.paper ?? usual?.paper };
}

export function rememberSettings(last: Remembered): void {
  remember("start", JSON.stringify(last));
}
