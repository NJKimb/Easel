import { describe, expect, it } from "vitest";
import type { SessionMeta } from "../src/shared/protocol.js";
import { bestColumns, facts, fileName, modelName, models, promptKey, search, short, siblings, spell, titleOf, tokenTotal, tookMs, type Search } from "../src/viewer/library.js";

let day = 1;
const made = (over: Partial<SessionMeta> = {}): SessionMeta => ({
  id: `s${day}`, mode: "runner", prompt: null, model: null, effort: null, canvas: { width: 1024, height: 768, paper: "#fbf8f1" },
  startedAt: `2026-12-${String(day++).padStart(2, "0")}T10:00:00.000Z`, finishedAt: null, title: null, statement: null, marks: 10, ...over,
});
const everything: Search = { query: "", model: "", sort: "newest", empty: false };

describe("what a recording is called", () => {
  it("prefers its title, then the first line asked for, then when it was made", () => {
    expect(titleOf(made({ title: "Dusk", prompt: "a hill" }))).toBe("Dusk");
    expect(titleOf(made({ prompt: "  a hill\nwith a tree" }))).toBe("a hill");
    expect(titleOf(made({ mode: "mcp" }))).toMatch(/^Untitled, .*\d/);
    expect(titleOf(made({ prompt: "x".repeat(200) }))).toHaveLength(89);
    expect(titleOf(made({ startedAt: "?" }))).toBe("Untitled, date unknown");
  });

  it("takes the service out of a model's id", () => {
    expect(modelName(made({ model: "codex:gpt-5.4" }))).toEqual({ name: "gpt-5.4", via: "OpenAI API" });
    expect(modelName(made({ model: "gemini:gemini-4-neon" }))).toEqual({ name: "gemini-4-neon", via: "Gemini API" });
    expect(modelName(made({ model: "claude-opus-5" }))).toEqual({ name: "claude-opus-5", via: null });
    expect(modelName(made({ model: "some:model" }))).toEqual({ name: "some:model", via: null });
    expect(modelName(made({ mode: "mcp" })).name).toBe("MCP client");
  });

  it("makes file names any system takes", () => {
    expect(fileName(made({ title: 'Café / "Noir": 2?' }), "png")).toBe("cafe-noir-2.png");
    expect(fileName(made({ title: "夕暮れ" }), "gif", "20s")).toBe("夕暮れ-20s.gif");
    expect(fileName(made({ id: "20261212-mcp", title: "???" }), "ora")).toBe("20261212-mcp.ora");
  });
});

describe("the figures", () => {
  it("leaves out what wasn't recorded", () => {
    expect(facts(made({ marks: 1 }))).toEqual(["1 mark"]);
    const full = made({ marks: 1204, turns: 9, tokens: { input: 1000, output: 3000, cacheRead: 150_000, cacheWrite: 4000 }, elapsedMs: 662_000 });
    expect(facts(full)).toEqual(["1,204 marks", "9 turns", "158k tokens", "11 min"]);
    expect(facts({ ...full, mode: "mcp" })[1]).toBe("9 calls");
    expect(tokenTotal({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })).toBeNull();
  });

  it("works out the time from the dates when it has to, but never a negative one", () => {
    const m = made({ startedAt: "2026-12-12T10:00:00Z" });
    expect(tookMs({ ...m, finishedAt: "2026-12-12T10:02:00Z" })).toBe(120_000);
    expect(tookMs({ ...m, finishedAt: "2026-12-12T09:00:00Z" })).toBeNull();
    expect(tookMs(m)).toBeNull();
  });

  it("writes times and large numbers short", () => {
    expect([45_000, 59_700, 660_000, 3_600_000, 3_900_000].map(spell)).toEqual(["45 s", "1 min", "11 min", "1 h", "1 h 5 min"]);
    expect([980, 1000, 4180, 158_300, 999_600, 1_340_000].map(short)).toEqual(["980", "1k", "4.2k", "158k", "1M", "1.3M"]);
  });
});

describe("finding recordings", () => {
  const kim = made({ prompt: "Kim Kitsuragi", model: "claude-opus-5", marks: 40 });
  const cafe = made({ prompt: "a café at night", model: "gemini:gemini-4-neon", marks: 300 });
  const blank = made({ prompt: "kim, again", model: "claude-opus-5", marks: 0 });
  const mcp = made({ mode: "mcp", title: "Harbour", statement: "Boats at rest", marks: 120 });
  const all = [kim, cafe, blank, mcp];
  const ids = (s: Partial<Search>) => search(all, { ...everything, ...s }).map((m) => m.id);

  it("hides those with nothing drawn until asked", () => {
    expect(ids({})).toEqual([mcp.id, cafe.id, kim.id]);
    expect(ids({ empty: true })).toHaveLength(4);
  });

  it("matches every word, in any order and without accents", () => {
    expect(ids({ query: "NIGHT cafe" })).toEqual([cafe.id]);
    expect(ids({ query: "gemini api" })).toEqual([cafe.id]);
    expect(ids({ query: "boats" })).toEqual([mcp.id]);
    expect(ids({ query: "kim night" })).toEqual([]);
  });

  it("filters by model and sorts without changing the list it was given", () => {
    expect(ids({ model: "claude-opus-5", empty: true })).toEqual([blank.id, kim.id]);
    expect(ids({ sort: "marks" })).toEqual([cafe.id, mcp.id, kim.id]);
    expect(ids({ sort: "oldest" })).toEqual([kim.id, cafe.id, mcp.id]);
    expect(all[0]).toBe(kim);
    expect(models(all)).toEqual([{ id: "claude-opus-5", count: 2 }, { id: "gemini:gemini-4-neon", count: 1 }]);
  });

  it("finds others with the same prompt, however it was typed", () => {
    expect(promptKey(" Kim  Kitsuragi. ")).toBe(promptKey("kim kitsuragi"));
    const again = Array.from({ length: 6 }, () => made({ prompt: "kim kitsuragi." }));
    const found = siblings([...again, blank, cafe], kim);
    expect(found).toEqual([kim, ...again.slice(0, 3)]);
    expect(siblings(all, mcp)).toEqual([mcp]);
  });
});

describe("laying out a comparison", () => {
  const wide = { width: 1024, height: 768 };
  const around = { x: 20, y: 80 };
  it("chooses the columns that show the pictures largest", () => {
    expect(bestColumns([wide, wide], 1400, 760, around)).toBe(2);
    expect(bestColumns([wide, wide, wide, wide], 1400, 900, around)).toBe(2);
    expect(bestColumns([wide, wide], 390, 800, around)).toBe(1);
    expect(bestColumns([wide], 1400, 760, around)).toBe(1);
  });
});
