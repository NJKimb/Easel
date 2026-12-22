// The studio log: what the artist thinks, says, looks at and does, as it happens.

import type { FeedItem } from "../shared/protocol.js";
import { clock, openLightbox } from "./dom.js";

export class Feed {
  private items = new Map<number, HTMLElement>();
  private lastNote: HTMLElement | null = null;

  constructor(private readonly el: HTMLElement) {}

  clear(): void {
    this.el.replaceChildren();
    this.items.clear();
    this.lastNote = null;
  }

  add(item: FeedItem): void {
    const stick = this.atBottom();
    const el = document.createElement("div");
    el.className = `item ${item.kind}`;
    const time = document.createElement("span");
    time.className = "time";
    time.textContent = clock(item.at);
    el.append(time);
    const label = { prompt: "Prompt", thinking: "Thinking", review: "Reviewer's notes" }[item.kind as string];
    if (label) {
      const l = document.createElement("div");
      l.className = "label";
      l.textContent = label;
      el.append(l);
    }
    const text = document.createElement("div");
    text.className = "text";
    text.textContent = item.text;
    el.append(text);
    if (item.kind === "thinking") el.addEventListener("click", () => el.classList.toggle("open"));
    if (item.kind === "note") this.lastNote = el;
    if (item.image) {
      const img = document.createElement("img");
      img.src = item.image;
      img.alt = item.text;
      img.loading = "lazy";
      img.addEventListener("click", () => openLightbox(item.image!, item.text));
      el.append(img);
    }
    this.el.append(el);
    this.items.set(item.id, el);
    if (stick) this.scrollDown();
  }

  append(id: number, more: string): void {
    const el = this.items.get(id);
    const text = el?.querySelector(".text");
    if (!text) return;
    const stick = this.atBottom();
    text.textContent += more;
    if (stick) this.scrollDown();
  }

  /** Color the latest note with the ink its strokes use. */
  tintNote(color: string): void {
    if (this.lastNote && !this.lastNote.style.getPropertyValue("--note-color")) this.lastNote.style.setProperty("--note-color", color);
  }

  private atBottom(): boolean {
    return this.el.scrollHeight - this.el.scrollTop - this.el.clientHeight < 60;
  }

  private scrollDown(): void {
    requestAnimationFrame(() => (this.el.scrollTop = this.el.scrollHeight));
  }
}
