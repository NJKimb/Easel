// The list of recordings: what each is called, what is said about it, and searching,
// filtering and sorting them. No page here, so it can be tested on its own.

import type { SessionMeta, TokenUsage } from "../shared/protocol.js";

/** What a recording is called: its title, else what was asked for, else when it was made. */
export function titleOf(m: SessionMeta): string {
  const asked = m.prompt?.trim().split("\n")[0]?.trim();
  return m.title?.trim() || (asked ? (asked.length > 90 ? `${asked.slice(0, 88).trimEnd()}…` : asked) : "") || `Untitled, ${when(m)}`;
}

/** e.g. "12 Dec, 08:05" in the person's own language; the year only if it isn't this one. */
export function when(m: SessionMeta, now = new Date()): string {
  const d = new Date(m.startedAt);
  if (Number.isNaN(d.getTime())) return "date unknown";
  const year = d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" as const };
  return d.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", ...year });
}

/** Model ids that start with the service they run on, as in "ollama:qwen3-vl:8b". */
const SERVICES: Record<string, string> = {
  "claude-code": "Claude Code",
  "codex-cli": "Codex CLI",
  codex: "OpenAI API",
  antigravity: "Antigravity",
  "gemini-cli": "Gemini CLI",
  gemini: "Gemini API",
  ollama: "Ollama",
};

/** A model's own name, and the service it was reached through if its id says so. */
export function modelName(m: Pick<SessionMeta, "model" | "mode">): { name: string; via: string | null } {
  if (!m.model) return { name: m.mode === "mcp" ? "MCP client" : "Unknown model", via: null };
  const colon = m.model.indexOf(":");
  const via = SERVICES[m.model.slice(0, Math.max(0, colon))];
  return via ? { name: m.model.slice(colon + 1), via } : { name: m.model, via: null };
}

/** How long it took, in ms, if the recording says. */
export function tookMs(m: SessionMeta): number | null {
  if (m.elapsedMs) return m.elapsedMs;
  const ms = m.finishedAt ? Date.parse(m.finishedAt) - Date.parse(m.startedAt) : NaN;
  return ms > 0 ? ms : null;
}

/** e.g. "45 s", "11 min", "1 h 5 min". */
export function spell(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const min = Math.round(s / 60);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ""}`;
}

/** e.g. "980", "4.2k", "158k", "1.3M". */
export function short(n: number): string {
  const cut = (x: number) => (x < 10 ? x.toFixed(1).replace(/\.0$/, "") : String(Math.round(x)));
  if (n < 1000) return String(n);
  return n < 999_500 ? `${cut(n / 1000)}k` : `${cut(n / 1e6)}M`;
}

export const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** All tokens a drawing used, read and written. Null if none were counted. */
export function tokenTotal(t: TokenUsage | undefined | null): number | null {
  const n = t ? t.input + t.output + t.cacheRead + t.cacheWrite : 0;
  return n || null;
}

/** What it took to make a drawing, as short phrases; what wasn't recorded is left out. */
export function facts(m: SessionMeta): string[] {
  const took = tookMs(m);
  const tokens = tokenTotal(m.tokens);
  return [
    count(m.marks, "mark"),
    m.turns ? count(m.turns, m.mode === "mcp" ? "call" : "turn") : "",
    tokens ? `${short(tokens)} tokens` : "",
    took ? spell(took) : "",
  ].filter(Boolean);
}

/** The same request, however it was typed: "Kim  Kitsuragi." and "kim kitsuragi" match. */
export function promptKey(prompt: string | null): string | null {
  const key = (prompt ?? "").toLowerCase().replace(/[\s.,;:!?"'“”‘’]+/g, " ").trim();
  return key || null;
}

/** Recordings worth putting side by side with this one: the same prompt, something drawn, the latest four, this one first. */
export function siblings(all: readonly SessionMeta[], m: SessionMeta, max = 4): SessionMeta[] {
  const key = promptKey(m.prompt);
  if (!key) return [m];
  return [m, ...all.filter((o) => o.id !== m.id && o.marks > 0 && promptKey(o.prompt) === key)].slice(0, max);
}

export type Sort = "newest" | "oldest" | "marks";

export interface Search {
  /** every word must appear in the title, prompt, statement or model */
  query: string;
  /** a model id, or "" for all */
  model: string;
  sort: Sort;
  /** also those with nothing drawn */
  empty: boolean;
}

const plain = (s: string) => s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");

export function search(all: readonly SessionMeta[], { query, model, sort, empty }: Search): SessionMeta[] {
  const words = plain(query).split(/\s+/).filter(Boolean);
  const found = all.filter((m) => {
    if (!empty && !m.marks) return false;
    if (model && (m.model ?? "") !== model) return false;
    const text = plain([titleOf(m), m.prompt, m.statement, m.model, modelName(m).via].filter(Boolean).join(" "));
    return words.every((w) => text.includes(w));
  });
  const newest = (a: SessionMeta, b: SessionMeta) => b.startedAt.localeCompare(a.startedAt);
  return found.sort(sort === "marks" ? (a, b) => b.marks - a.marks || newest(a, b) : sort === "oldest" ? (a, b) => newest(b, a) : newest);
}

/**
 * How many columns show these pictures largest in a space of `width` × `height`, when each
 * also needs `around` px for its margins and what is written above and below it.
 */
export function bestColumns(pictures: readonly { width: number; height: number }[], width: number, height: number, around: { x: number; y: number }): number {
  let best = 1;
  let size = 0;
  for (let columns = 1; columns <= pictures.length; columns++) {
    const w = width / columns - around.x;
    const h = height / Math.ceil(pictures.length / columns) - around.y;
    // what counts is how large the pictures come out together
    const area = pictures.reduce((sum, p) => sum + p.width * p.height * Math.max(0, Math.min(w / p.width, h / p.height)) ** 2, 0);
    if (area > size * 1.02) [best, size] = [columns, area];
  }
  return best;
}

/** The models in the list, the most used first, with how many drawings each made. */
export function models(all: readonly SessionMeta[]): { id: string; count: number }[] {
  const seen = new Map<string, number>();
  for (const m of all) if (m.model) seen.set(m.model, (seen.get(m.model) ?? 0) + 1);
  return [...seen].map(([id, n]) => ({ id, count: n })).sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
}

/** A file name for something saved from a recording. */
export function fileName(m: SessionMeta, extension: string, what = ""): string {
  const slug = (m.title || m.prompt || "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .slice(0, 60)
    .replace(/^-+|-+$/g, "");
  return `${slug || m.id}${what ? `-${what}` : ""}.${extension}`;
}
