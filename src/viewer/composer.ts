// Talking to the artist: the message box, and a few things people often want to say, one tap
// away. A quick message goes out at once and leaves what is in the box alone; it turns up in
// the log like any other.

import type { ActivityState, Mode } from "../shared/protocol.js";
import { $, el } from "./dom.js";

interface Quick {
  label: string;
  message: string;
}

const AT_WORK: Quick[] = [
  { label: "Proportions", message: "Step back and check the proportions before you go on." },
  { label: "More contrast", message: "Push the contrast: deeper darks, and keep the lights clean." },
  { label: "Looser", message: "Loosen up a little: fewer, bolder strokes." },
  { label: "Finish up", message: "This is looking good. Finish what you are working on, then sign it." },
];

const ASKED: Quick[] = [
  { label: "Go on", message: "Go on, you decide." },
  { label: "Finish up", message: "This is looking good. Finish what you are working on, then sign it." },
];

const AFTER: Quick[] = [
  { label: "One more pass", message: "One more pass, please: find the weakest part and make it better." },
  { label: "More contrast", message: "Push the contrast: deeper darks, and keep the lights clean." },
  { label: "More detail", message: "Add some detail where the eye goes first, and leave the rest quiet." },
];

/** What is worth offering in this state; nothing while nobody is there to read it. */
export function quickMessages(state: ActivityState, mode: Mode, started: boolean): Quick[] {
  if (!started) return [];
  switch (state) {
    case "thinking":
    case "drawing":
    case "looking":
    case "paused":
      return AT_WORK;
    case "waiting":
      return mode === "mcp" ? AT_WORK : ASKED;
    case "done":
      // the built-in runner picks the drawing up again; an MCP client is only told when it calls next
      return mode === "runner" ? AFTER : [];
    default:
      return [];
  }
}

export interface ComposerHost {
  /** false if it could not be sent */
  send(text: string): boolean;
}

export class Composer {
  private shown: Quick[] = [];
  private readonly input = $<HTMLInputElement>("nudge-text");

  constructor(private readonly host: ComposerHost) {
    $("nudge").addEventListener("submit", (e) => {
      e.preventDefault();
      const text = this.input.value.trim();
      if (text && host.send(text)) this.input.value = "";
    });
  }

  focus(): boolean {
    if (this.input.disabled || !this.input.offsetParent) return false;
    this.input.focus();
    return true;
  }

  /** Follow the drawing: who is there to talk to, and what is worth saying. */
  update(state: ActivityState, mode: Mode, started: boolean, connected: boolean): void {
    const listening = connected && (started || mode === "mcp");
    this.input.disabled = !listening;
    $<HTMLButtonElement>("nudge-send").disabled = !listening;
    this.input.placeholder = !connected
      ? "Not connected right now"
      : !listening
        ? "Start a drawing, then talk to the artist here"
        : mode === "mcp"
          ? "The artist reads this at its next step"
          : state === "done"
            ? "Ask for a change, or say thanks"
            : state === "waiting"
              ? "The artist is waiting for your answer"
              : "Say something to the artist";
    this.offer(connected ? quickMessages(state, mode, started) : []);
  }

  private offer(quick: Quick[]): void {
    if (quick === this.shown) return;
    this.shown = quick;
    const row = $("quick");
    row.classList.toggle("hidden", !quick.length);
    row.replaceChildren(
      ...quick.map(({ label, message }) => {
        const b = el("button", "chip", label);
        b.type = "button";
        b.title = `Send “${message}”`;
        b.addEventListener("click", () => {
          if (!this.host.send(message)) return;
          // a double tap should not say it twice
          b.disabled = true;
          setTimeout(() => (b.disabled = false), 2500);
        });
        return b;
      }),
    );
  }
}
