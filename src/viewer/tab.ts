// The browser tab: its title and icon say how the drawing is going, and when it is finished
// while you are elsewhere, a small bell or a notification can call you back.

import type { ActivityState, Mode } from "../shared/protocol.js";
import { recall, remember } from "./prefs.js";

/** How the drawing is going, as far as the tab is concerned. */
export type TabState = ActivityState | "connecting" | "offline" | "replay";

const BUSY: readonly TabState[] = ["thinking", "drawing", "looking"];

/** The tab's title. The states of a working artist change by the second, so they all read "Drawing…". */
export function tabTitle(state: TabState, title: string | null, mode: Mode): string {
  const what = ((): string | null => {
    if (BUSY.includes(state)) return "Drawing…";
    switch (state) {
      case "done":
      case "replay":
        return title ?? (state === "done" ? "Finished" : "Replay");
      case "waiting":
        // an MCP client takes its time between two calls: it is still at work
        return mode === "mcp" ? "Drawing…" : "Waiting for you";
      case "paused":
        return "Paused";
      case "stopped":
        return "Stopped";
      case "error":
        return "Something went wrong";
      case "offline":
        return "Not connected";
      default:
        return null;
    }
  })();
  return what ? `${what} · Easel` : "Easel";
}

/** The color of the bead on the tab icon's easel; these sit on the browser's own chrome, light or dark. */
const BEADS: Partial<Record<TabState, string>> = {
  thinking: "#e0673a",
  drawing: "#e0673a",
  looking: "#e0673a",
  waiting: "#d99a22",
  paused: "#d99a22",
  done: "#46a35a",
  stopped: "#d0453b",
  error: "#d0453b",
  offline: "#9a9489",
};

/** The easel of the logo on a sheet of paper, with a bead that shows the state. */
export function tabIcon(state: TabState): string {
  const bead = BEADS[state];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect x="1" y="1" width="30" height="30" rx="7" fill="#fffdf8" stroke="#cfc5b2"/><path d="M8 25 15.5 7 23 25M11.4 18h8.2" fill="none" stroke="#1d2430" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>${
    bead ? `<circle cx="24" cy="8" r="6.4" fill="${bead}" stroke="#fffdf8" stroke-width="2"/>` : '<circle cx="15.5" cy="7" r="2.4" fill="#c0532b"/>'
  }</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

let shown = "";

export function showTab(state: TabState, title: string | null, mode: Mode): void {
  const text = tabTitle(state, title, mode);
  if (document.title !== text) document.title = text;
  const icon = tabIcon(state);
  if (icon === shown) return;
  shown = icon;
  document.querySelector<HTMLLinkElement>("#favicon")!.href = icon;
}

/** Calls you back to the tab, in the ways you chose. */
export class TabNews {
  bell = recall("bell") === "on";
  notify = recall("notify") === "on" && "Notification" in window && Notification.permission === "granted";

  constructor(private readonly ring: () => void) {}

  setBell(on: boolean): void {
    this.bell = on;
    remember("bell", on ? "on" : null);
  }

  /** Turn notifications on or off. Returns what the person should know if it didn't work. */
  async setNotify(on: boolean): Promise<string> {
    this.notify = false;
    let problem = "";
    if (on) {
      if (!("Notification" in window)) problem = "This browser can't show notifications.";
      else if ((await Notification.requestPermission()) !== "granted") problem = "Your browser blocks notifications from Easel. You can allow them in its site settings.";
      else this.notify = true;
    }
    remember("notify", this.notify ? "on" : null);
    return problem;
  }

  /** Something worth coming back for. Nothing happens while the tab is in front. */
  tell(headline: string, detail: string): void {
    if (!document.hidden) return;
    if (this.bell) this.ring();
    if (!this.notify) return;
    try {
      const n = new Notification(headline, { body: detail, tag: "easel", icon: tabIcon("done"), silent: this.bell });
      n.onclick = () => {
        window.focus();
        n.close();
      };
    } catch {
      /* some phones only allow notifications from a service worker */
    }
  }
}
