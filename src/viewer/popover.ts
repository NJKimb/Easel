// Small panels that open from a button and close by themselves: with Esc, with a click
// anywhere else, or when another one opens.

export interface Popover {
  readonly open: boolean;
  toggle(open?: boolean): void;
}

let current: Popover | null = null;

/** Close whatever panel is open. True if there was one. */
export function closePopover(): boolean {
  if (!current) return false;
  current.toggle(false);
  return true;
}

export function popover(button: HTMLElement, panel: HTMLElement, on: { open?(): void; close?(): void } = {}): Popover {
  const self: Popover = {
    open: false,
    toggle(open = !self.open) {
      if (open === self.open) return;
      if (open) closePopover();
      (self as { open: boolean }).open = open;
      current = open ? self : null;
      button.setAttribute("aria-expanded", String(open));
      panel.classList.toggle("hidden", !open);
      // a panel over the sheet opens upward, and what sticks out of the stage is cut off: let it scroll instead
      const stage = open && panel.closest(".stage-area");
      if (stage) panel.style.maxHeight = `${Math.max(100, button.getBoundingClientRect().top - stage.getBoundingClientRect().top - 14)}px`;
      if (open) on.open?.();
      else {
        // the keyboard goes back to where it came from, unless it has moved on already
        if (panel.contains(document.activeElement)) button.focus({ preventScroll: true });
        on.close?.();
      }
    },
  };
  button.addEventListener("click", () => self.toggle());
  document.addEventListener("pointerdown", (e) => {
    const at = e.target as Node;
    if (self.open && !panel.contains(at) && !button.contains(at)) self.toggle(false);
  });
  return self;
}
