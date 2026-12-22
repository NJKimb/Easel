// The keyboard: one table of shortcuts that both the keys and the help dialog work from.
// While someone is typing, or a control wants a key for itself, the keys stay out of the way,
// and while a recording is open the playback keys belong to the player (replay.ts).

import { $, el } from "./dom.js";
import { closePopover } from "./popover.js";

export type Action =
  | "pause"
  | "stop"
  | "slower"
  | "faster"
  | "message"
  | "new"
  | "zoomIn"
  | "zoomOut"
  | "fit"
  | "follow"
  | "left"
  | "right"
  | "up"
  | "down"
  | "layers"
  | "sound"
  | "theme"
  | "drawings"
  | "help";

interface Shortcut {
  /** what KeyboardEvent.key says, letters in lower case */
  keys: string[];
  /** how the help shows them */
  show: string[];
  action: Action;
  what: string;
  /** only about the live drawing, so not while a recording is open */
  live?: boolean;
}

export const SHORTCUTS: { group: string; keys: Shortcut[] }[] = [
  {
    group: "The drawing",
    keys: [
      { keys: [" ", "p"], show: ["Space", "P"], action: "pause", what: "Pause, and go on", live: true },
      { keys: ["s"], show: ["S", "S"], action: "stop", what: "Stop (press it twice)", live: true },
      { keys: ["["], show: ["["], action: "slower", what: "Slower pen" },
      { keys: ["]"], show: ["]"], action: "faster", what: "Faster pen" },
      { keys: ["t", "/"], show: ["T", "/"], action: "message", what: "Talk to the artist", live: true },
      { keys: ["n"], show: ["N"], action: "new", what: "New drawing", live: true },
      { keys: ["r"], show: ["R"], action: "drawings", what: "Past drawings" },
    ],
  },
  {
    group: "Your view",
    keys: [
      { keys: ["+", "="], show: ["+"], action: "zoomIn", what: "Closer" },
      { keys: ["-", "_"], show: ["−"], action: "zoomOut", what: "Further away" },
      { keys: ["0"], show: ["0"], action: "fit", what: "The whole sheet" },
      { keys: ["f"], show: ["F"], action: "follow", what: "Follow the pen" },
      { keys: ["l"], show: ["L"], action: "layers", what: "Layers" },
      { keys: ["m"], show: ["M"], action: "sound", what: "Sound on or off" },
      { keys: ["d"], show: ["D"], action: "theme", what: "Light or dark" },
      { keys: ["?"], show: ["?"], action: "help", what: "This list" },
    ],
  },
];

/** Moving around by keyboard once you are close; plain arrows, so only when nothing else wants them. */
const ARROWS: Record<string, Action> = { arrowleft: "left", arrowright: "right", arrowup: "up", arrowdown: "down" };

/** Keys other modules handle, listed so the help is complete. */
const ELSEWHERE: { group: string; keys: { show: string[]; what: string }[] }[] = [
  {
    group: "In a recording",
    keys: [
      { show: ["Space"], what: "Play and pause" },
      { show: ["←", "→"], what: "One mark back or on" },
      { show: ["Shift ←", "Shift →"], what: "Five seconds back or on" },
      { show: ["Home", "End"], what: "The beginning, the end" },
    ],
  },
  {
    group: "Anywhere",
    keys: [
      { show: ["← ↑ ↓ →"], what: "Move around while zoomed in" },
      { show: ["Ctrl Enter"], what: "Start the drawing, from the start form" },
      { show: ["Esc"], what: "Close what is open" },
    ],
  },
];

/** Where the keyboard is when a key goes down. */
export interface KeyContext {
  /** Ctrl, Alt or the Windows/Command key is held */
  chord: boolean;
  /** the person is typing or choosing in a field */
  typing: boolean;
  /** what has the focus: a button is pressed by Space; a slider, or the log, also moves with the arrows */
  focus: "button" | "mover" | null;
  /** a dialog is open: "help" if it is ours */
  dialog: "help" | "other" | null;
  replaying: boolean;
}

const PLAYBACK = new Set([" ", "arrowleft", "arrowright", "arrowup", "arrowdown", "home", "end", "pageup", "pagedown"]);

/** What a key means right now, or null if it isn't ours to take. */
export function actionFor(key: string, at: KeyContext): Action | null {
  const k = key.toLowerCase();
  if (at.chord || at.typing || at.dialog === "other") return null;
  if (at.dialog === "help") return k === "?" ? "help" : null;
  if (at.replaying && PLAYBACK.has(k)) return null;
  if (at.focus === "mover" && PLAYBACK.has(k)) return null;
  if (at.focus === "button" && k === " ") return null;
  if (k in ARROWS) return ARROWS[k];
  const hit = SHORTCUTS.flatMap((g) => g.keys).find((s) => s.keys.includes(k));
  return hit && !(hit.live && at.replaying) ? hit.action : null;
}

/** Something that must be asked for twice within a moment, so one stray key can't do it. */
export class Guard {
  private until = 0;

  constructor(
    private readonly ms: number,
    /** it is armed now, or has been let go */
    private readonly show: (armed: boolean) => void,
  ) {}

  /** True if this is the second time. */
  press(now = performance.now()): boolean {
    const sure = now < this.until;
    this.until = sure ? 0 : now + this.ms;
    this.show(!sure);
    if (!sure) setTimeout(() => this.until && performance.now() >= this.until && this.reset(), this.ms + 20);
    return sure;
  }

  reset(): void {
    if (!this.until) return;
    this.until = 0;
    this.show(false);
  }
}

function context(e: KeyboardEvent, replaying: boolean): KeyContext {
  const at = e.target instanceof HTMLElement ? e.target : null;
  const field = at?.closest("textarea, select, input:not([type=checkbox], [type=button], [type=radio])");
  const open = document.querySelector("dialog[open]");
  return {
    chord: e.ctrlKey || e.metaKey || e.altKey,
    typing: Boolean(field || at?.isContentEditable),
    focus: at?.closest("input[type=radio], [role=slider], [role=log]") ? "mover" : at?.closest("button, a, input, summary") ? "button" : null,
    dialog: !open ? null : open.id === "help" ? "help" : "other",
    replaying,
  };
}

/** Listen to the keyboard. An action that returns false had nothing to do, and the key keeps its own meaning. */
export function initShortcuts(actions: Record<Exclude<Action, "help">, () => boolean | void>, replaying: () => boolean): void {
  const help = $<HTMLDialogElement>("help");
  const toggleHelp = () => (help.open ? help.close() : help.showModal());
  buildHelp();
  $("help-btn").addEventListener("click", toggleHelp);
  $("help-close").addEventListener("click", () => help.close());
  help.addEventListener("click", (e) => e.target === help && help.close());
  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented) return;
    if (e.key === "Escape" && !document.querySelector("dialog[open]") && closePopover()) return e.preventDefault();
    const action = actionFor(e.key, context(e, replaying()));
    // holding a key zooms and moves on; everything else happens once
    if (!action || (e.repeat && !["zoomIn", "zoomOut", "left", "right", "up", "down"].includes(action))) return;
    if ((action === "help" ? toggleHelp() : actions[action]()) !== false) e.preventDefault();
  });
}

function buildHelp(): void {
  $("help-list").replaceChildren(
    ...[...SHORTCUTS, ...ELSEWHERE].map(({ group, keys }) => {
      const list = el("dl");
      for (const { show, what } of keys) {
        const keysOf = el("dt");
        keysOf.append(...show.map((k) => el("kbd", "", k)));
        list.append(keysOf, el("dd", "", what));
      }
      const section = el("section");
      section.append(el("h3", "", group), list);
      return section;
    }),
  );
}
