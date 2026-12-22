// Day and night. The page follows the system until the person picks the other one; picking
// the one the system has anyway goes back to following it. The colors are in css/base.css,
// and index.html applies a remembered choice before anything is painted.

import { recall, remember } from "./prefs.js";

export type Theme = "light" | "dark";

/** What to remember after a click: the theme now wanted, or null to follow the system again. */
export function nextChoice(shown: Theme, system: Theme): Theme | null {
  const wanted = shown === "dark" ? "light" : "dark";
  return wanted === system ? null : wanted;
}

const night = () => matchMedia("(prefers-color-scheme: dark)");
const system = (): Theme => (night().matches ? "dark" : "light");

function chosen(): Theme | null {
  const t = recall("theme");
  return t === "light" || t === "dark" ? t : null;
}

export const shownTheme = (): Theme => chosen() ?? system();

export function toggleTheme(): void {
  remember("theme", nextChoice(shownTheme(), system()));
  apply();
}

let button: HTMLButtonElement | null = null;

function apply(): void {
  const choice = chosen();
  if (choice) document.documentElement.dataset.theme = choice;
  else delete document.documentElement.dataset.theme;
  if (!button) return;
  const dark = shownTheme() === "dark";
  button.title = `${dark ? "Turn the lights on" : "Turn the lights down"} (D)`;
  button.setAttribute("aria-label", dark ? "Light mode" : "Dark mode");
  button.querySelector("use")?.setAttribute("href", dark ? "#i-sun" : "#i-moon");
}

export function initTheme(toggle: HTMLButtonElement): void {
  button = toggle;
  toggle.addEventListener("click", toggleTheme);
  night().addEventListener("change", apply);
  // another tab may have changed it
  addEventListener("storage", apply);
  apply();
}
