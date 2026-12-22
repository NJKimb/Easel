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
  /** what the server offered first at the time: if that has changed, someone chose it on purpose */
  serverModel: string;
  /** and the paper it was started with, for the same reason */
  serverSheet?: string;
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
 * unless Easel was started with another in mind, then what the server suggests; always one
 * that is on the list and can draw.
 */
export function chooseModel(r: RunnerChoices, picked: string | null, last: Partial<Remembered>, shown: string | null): string {
  const usable = r.models.filter((m) => m.usable !== false).map((m) => m.id);
  const wishes = [picked, last.serverModel === r.defaultModel ? last.model : null, r.defaultModel, shown];
  return wishes.find((id): id is string => !!id && usable.includes(id)) ?? usable[0] ?? "";
}

/** A sheet in one word, to compare. */
export const sheetKey = (s: CanvasSpec | undefined): string => (s ? `${s.width}x${s.height} ${s.paper.toLowerCase()}` : "");

/** The paper to show: the last one used here, unless Easel was started with another in mind. */
export function chooseSheet(sheet: CanvasSpec | undefined, last: Partial<Remembered>): { canvas?: string; paper?: string } {
  const asLast = !sheet || last.serverSheet === sheetKey(sheet);
  const size = Object.keys(CANVAS_PRESETS).find((k) => CANVAS_PRESETS[k].width === sheet?.width && CANVAS_PRESETS[k].height === sheet?.height);
  return { canvas: (asLast ? last.canvas : null) ?? size, paper: (asLast ? last.paper : null) ?? sheet?.paper };
}

export function rememberSettings(last: Remembered): void {
  remember("start", JSON.stringify(last));
}
