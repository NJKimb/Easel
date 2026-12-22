// The player's icons, drawn on a 20×20 grid in the color of the text around them.

const SHAPES = {
  play: "M6.5 4.2v11.6a.7.7 0 0 0 1.06.6l9.4-5.8a.7.7 0 0 0 0-1.2l-9.4-5.8a.7.7 0 0 0-1.06.6z",
  pause: "M5.5 4h3.2v12H5.5zM11.3 4h3.2v12h-3.2z",
  back: "M14.6 4.9v10.2a.6.6 0 0 1-.94.5L6.6 10.5a.6.6 0 0 1 0-1l7.06-5.1a.6.6 0 0 1 .94.5zM4 4.4h1.7v11.2H4z",
  forward: "M5.4 4.9v10.2a.6.6 0 0 0 .94.5l7.06-5.1a.6.6 0 0 0 0-1L6.34 4.4a.6.6 0 0 0-.94.5zM14.3 4.4H16v11.2h-1.7z",
  restart: "M10 3.6a6.4 6.4 0 1 1-6.2 4.8l1.7.44A4.65 4.65 0 1 0 10 5.35c-.95 0-1.83.29-2.57.78l1.5 1.5-4.7.9.9-4.7L6.17 4.9A6.35 6.35 0 0 1 10 3.6z",
} as const;

export type IconName = keyof typeof SHAPES;

export function icon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("icon");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", SHAPES[name]);
  path.setAttribute("fill", "currentColor");
  svg.append(path);
  return svg;
}

/** Give a button an icon and a name (its tooltip, and what a screen reader says). */
export function iconButton(button: HTMLElement, name: IconName, label: string): void {
  if (button.dataset.icon === name) return;
  button.dataset.icon = name;
  button.replaceChildren(icon(name));
  button.title = label;
  button.setAttribute("aria-label", label.replace(/ \(.*\)$/, ""));
}
