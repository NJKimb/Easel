// The studio log: what the artist thinks, says, looks at and does, as it happens. It keeps to
// the newest line unless you scroll up to read; then it stays put and counts what you missed.

import type { FeedItem } from "../shared/protocol.js";
import { $, clock, el, openLightbox } from "./dom.js";

const LABELS: Partial<Record<FeedItem["kind"], string>> = { prompt: "Prompt", thinking: "Thinking", review: "Reviewer's notes" };

/** How a drawing was signed: its title, and below it what the artist says about it. */
function signature(text: string): HTMLElement {
  const box = el("div", "text");
  const [title, ...rest] = text.split("\n");
  box.append(el("span", "title", title));
  if (rest.length) box.append("\n", el("span", "statement", rest.join("\n")));
  return box;
}

export class Feed {
  private items = new Map<number, HTMLElement>();
  /** many lines are going in at once: scrolling waits until they all are */
  private bulk = false;
  /** the thought that is still being written; it shows its end, not its beginning */
  private live: HTMLElement | null = null;
  /** follow the newest line */
  private stick = true;
  private missed = 0;
  /** where the log was scrolled to when we last looked */
  private top = 0;
  private readonly sizes: ResizeObserver;

  constructor(private readonly el: HTMLElement) {
    // only scrolling up means reading back: lines that came in since the last scroll also leave the end out of sight
    el.addEventListener("scroll", () => {
      if (this.atBottom()) this.stick = true;
      else if (el.scrollTop < this.top - 1) this.stick = false;
      this.top = el.scrollTop;
      if (this.stick) this.missed = 0;
      this.showMissed();
    });
    $("unread").addEventListener("click", () => {
      this.stick = true;
      this.missed = 0;
      el.scrollTo({ top: el.scrollHeight, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      this.showMissed();
    });
    // pictures that load late, and a panel that changes size, must not leave the end out of sight
    this.sizes = new ResizeObserver(() => this.stick && this.scrollDown());
    this.sizes.observe(el);
  }

  clear(): void {
    this.el.replaceChildren();
    this.items.clear();
    this.live = null;
    this.stick = true;
    this.missed = 0;
    this.showMissed();
  }

  /**
   * Make the log read exactly like this, in one go: what a replay does at every step and
   * jump. `tint` gives the color of a note that doesn't say it itself, once its first stroke is known.
   */
  show(items: FeedItem[], tint: (item: FeedItem) => string | undefined): void {
    const had = [...this.items.keys()];
    let same = 0;
    while (same < items.length && had[same] === items[same]!.id) same++;
    if (same < had.length) this.stick = true;
    for (const id of had.slice(same)) {
      this.items.get(id)!.remove();
      this.items.delete(id);
    }
    this.bulk = true;
    const grown: HTMLElement[] = [];
    items.forEach((item, i) => {
      if (i >= same) this.add(item);
      const el = this.items.get(item.id)!;
      const text = el.querySelector(".text");
      if (text && text.textContent !== item.text) {
        text.textContent = item.text;
        if (item.kind === "thinking") grown.push(el);
      }
      const color = tint(item);
      if (color) el.style.setProperty("--note-color", color);
    });
    this.bulk = false;
    this.settle();
    if (grown.length) this.fold(grown);
    if (this.stick) this.scrollDown();
  }

  add(item: FeedItem): void {
    this.settle();
    const box = el("div", `item ${item.kind}`);
    box.append(el("span", "time", clock(item.at)));
    const label = LABELS[item.kind];
    if (label) box.append(el("div", "label", label));
    box.append(item.kind === "finish" ? signature(item.text) : el("div", "text", item.text));
    if (item.kind === "thinking") {
      this.live = box;
      box.classList.add("live");
      box.append(this.foldButton(box));
    }
    if (item.tint) box.style.setProperty("--note-color", item.tint);
    if (item.image) box.append(this.picture(item.image, item.text));
    this.el.append(box);
    this.items.set(item.id, box);
    if (this.bulk) return;
    if (this.stick) this.scrollDown();
    else if (item.kind !== "thinking") {
      this.missed++;
      this.showMissed();
    }
  }

  append(id: number, more: string): void {
    const text = this.items.get(id)?.querySelector(".text");
    if (!text) return;
    text.append(more);
    const box = this.items.get(id)!;
    if (box !== this.live && box.classList.contains("thinking")) this.fold([box]);
    if (this.stick) this.scrollDown();
  }

  /** Whatever was being written is complete: a long thought folds to its first lines. */
  settle(): void {
    const box = this.live;
    if (!box) return;
    this.live = null;
    box.classList.remove("live");
    this.fold([box]);
  }

  /** Only a thought with more to it than its first lines gets a button. It is measured once it is laid out. */
  private fold(thoughts: readonly HTMLElement[]): void {
    requestAnimationFrame(() => {
      for (const box of thoughts) {
        const text = box.querySelector(".text")!;
        if (!box.classList.contains("open")) box.classList.toggle("long", text.scrollHeight > text.clientHeight + 2);
      }
      if (this.stick) this.scrollDown();
    });
  }

  private foldButton(box: HTMLElement): HTMLButtonElement {
    const b = el("button", "link more", "Read on");
    b.type = "button";
    b.setAttribute("aria-expanded", "false");
    b.addEventListener("click", () => {
      const open = box.classList.toggle("open");
      b.textContent = open ? "Fold" : "Read on";
      b.setAttribute("aria-expanded", String(open));
      if (!open) box.scrollIntoView({ block: "nearest" });
    });
    return b;
  }

  private picture(src: string, caption: string): HTMLButtonElement {
    const b = el("button", "picture");
    b.type = "button";
    b.title = "Look at it closely";
    const img = el("img");
    img.src = src;
    img.alt = caption;
    img.loading = "lazy";
    img.addEventListener("load", () => this.stick && this.scrollDown());
    b.append(img);
    b.addEventListener("click", () => openLightbox(src, caption));
    return b;
  }

  private showMissed(): void {
    const button = $("unread");
    button.classList.toggle("hidden", this.stick || !this.missed);
    $("unread-text").textContent = this.missed === 1 ? "1 new line below" : `${this.missed} new lines below`;
  }

  private atBottom(): boolean {
    return this.el.scrollHeight - this.el.scrollTop - this.el.clientHeight < 60;
  }

  private scrollDown(): void {
    // a thought that folded may have moved the log up by itself
    this.top = this.el.scrollTop;
    requestAnimationFrame(() => {
      if (!this.stick) return;
      this.el.scrollTop = this.el.scrollHeight;
      this.top = this.el.scrollTop;
    });
  }
}
