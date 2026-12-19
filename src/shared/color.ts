// Color parsing: #rgb, #rrggbb, or a name from a small artist's palette.

export interface RGB {
  r: number;
  g: number;
  b: number;
}

export const PALETTE: Record<string, string> = {
  black: "#1b1b1f",
  charcoal: "#3a3a40",
  graphite: "#55565c",
  gray: "#8a8a90",
  silver: "#c4c4c8",
  white: "#ffffff",
  cream: "#f6efd9",
  red: "#d23a2f",
  crimson: "#9e1b32",
  vermilion: "#e0522a",
  orange: "#ef8a25",
  ochre: "#c98d26",
  yellow: "#f3cf3a",
  lemon: "#f7e66b",
  olive: "#7a7a2e",
  green: "#3f9a49",
  sap: "#55762f",
  forest: "#24583a",
  teal: "#25867f",
  cyan: "#47b7d6",
  sky: "#8cc7ea",
  blue: "#2f61c0",
  ultramarine: "#2a3c9b",
  navy: "#1d2a57",
  violet: "#6a46a8",
  purple: "#86398f",
  magenta: "#c23b8b",
  pink: "#f19bb5",
  peach: "#f6c3a0",
  skin: "#e8b896",
  tan: "#c9a27a",
  brown: "#7b4a2a",
  umber: "#5a3a22",
  sienna: "#a0522d",
};

export function parseColor(input: string): string | null {
  const s = input.trim().toLowerCase();
  if (PALETTE[s]) return PALETTE[s];
  const m3 = /^#?([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(s);
  if (m3) return `#${m3[1]}${m3[1]}${m3[2]}${m3[2]}${m3[3]}${m3[3]}`;
  const m6 = /^#?([0-9a-f]{6})$/.exec(s);
  if (m6) return `#${m6[1]}`;
  return null;
}

export function hexToRgb(hex: string): RGB {
  const n = parseInt(hex.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

export function rgbToHex(r: number, g: number, b: number): string {
  const h = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}

/** The palette name whose color is closest to hex, if it is very close. */
export function nearestName(hex: string): string | null {
  const c = hexToRgb(hex);
  let best: string | null = null;
  let bestD = Infinity;
  for (const [name, value] of Object.entries(PALETTE)) {
    const p = hexToRgb(value);
    const d = (p.r - c.r) ** 2 + (p.g - c.g) ** 2 + (p.b - c.b) ** 2;
    if (d < bestD) {
      bestD = d;
      best = name;
    }
  }
  return bestD <= 300 ? best : null;
}
