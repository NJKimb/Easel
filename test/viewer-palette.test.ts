// The viewer's palette (src/viewer/css/base.css): every text color must stay readable on
// every surface it can land on, by day and by night, and no other stylesheet may hold a
// color of its own (it would not follow the theme).

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = join(import.meta.dirname, "..", "src", "viewer", "css");
const base = readFileSync(join(css, "base.css"), "utf8");

type Rgba = [number, number, number, number];

function parseHex(hex: string): Rgba {
  const h = hex.slice(1);
  const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
  return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1];
}

const palette = new Map<string, { day: Rgba; night: Rgba }>();
for (const m of base.matchAll(/--([\w-]+): light-dark\((#[0-9a-f]+), (#[0-9a-f]+)\)/g)) {
  palette.set(m[1], { day: parseHex(m[2]), night: parseHex(m[3]) });
}

const over = (top: Rgba, under: Rgba): Rgba => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1) as Rgba;

function luminance(c: Rgba): number {
  const [r, g, b] = c.slice(0, 3).map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast of text on a surface, both possibly see-through, over the panel. */
function contrast(text: string, surface: string, when: "day" | "night"): number {
  const get = (name: string) => {
    const c = palette.get(name);
    if (!c) throw new Error(`no --${name} in base.css`);
    return c[when];
  };
  const back = over(get(surface), get("panel"));
  const [a, b] = [luminance(over(get(text), back)), luminance(back)].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}

const SURFACES = ["bg", "desk", "desk-lit", "panel", "card", "field", "float", "tint", "tint-soft", "tint-hover"];

describe.each(["day", "night"] as const)("the palette by %s", (when) => {
  const pairs = [
    ...["ink", "muted", "faint", "blue", "green", "accent", "red"].flatMap((t) => SURFACES.map((s) => [t, s])),
    ["red", "red-tint"],
    ["faint", "red-tint"],
    ["violet", "violet-tint"],
    ["ink", "violet-tint"],
    ["faint", "violet-tint"],
    ["on-solid", "solid"],
    ["on-solid", "solid-hover"],
    ["on-bubble", "bubble"],
    ["on-bubble-muted", "bubble"],
  ];
  it("keeps text at 4.5:1 or better everywhere", () => {
    const weak = pairs.map(([t, s]) => [`${t} on ${s}`, contrast(t, s, when)] as const).filter(([, c]) => c < 4.5);
    expect(weak.map(([k, c]) => `${k}: ${c.toFixed(2)}`)).toEqual([]);
  });

  it("keeps icons, dots and the focus ring at 3:1 or better", () => {
    // by day amber is only ever a dot, with its meaning in words beside it
    const icons = when === "day" ? ["focus"] : ["focus", "amber"];
    const weak = icons.flatMap((t) => SURFACES.map((s) => [`${t} on ${s}`, contrast(t, s, when)] as const)).filter(([, c]) => c < 3);
    expect(weak.map(([k, c]) => `${k}: ${c.toFixed(2)}`)).toEqual([]);
  });
});

it("is the only place colors are written down", () => {
  const strays: string[] = [];
  for (const file of readdirSync(css)) {
    const text = readFileSync(join(css, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    text.split("\n").forEach((line, i) => {
      if (/light-dark\(/.test(line)) return;
      if (/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i.test(line) && !/^\s*#[\w-]+[^;]*[{,]\s*$/.test(line)) strays.push(`${file}:${i + 1} ${line.trim()}`);
    });
  }
  expect(strays).toEqual([]);
});
