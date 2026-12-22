// The room around the drawing: what the keys, the browser tab, the start form and the little
// bar on the desk decide, without a page.

import { describe, expect, it, vi } from "vitest";
import type { RunnerChoices } from "../src/shared/protocol.js";
import { LAYERS } from "../src/shared/types.js";
import { quickMessages } from "../src/viewer/composer.js";
import { chooseModel, chooseSheet, sheetKey } from "../src/viewer/last-settings.js";
import { actionFor, Guard, SHORTCUTS, type KeyContext } from "../src/viewer/shortcuts.js";
import { CARRY_ON, IDEAS, PAPERS, paperName, pick } from "../src/viewer/suggestions.js";
import { tabIcon, tabTitle } from "../src/viewer/tab.js";
import { nextChoice } from "../src/viewer/theme.js";
import { hiddenNote } from "../src/viewer/viewbar.js";

const free: KeyContext = { chord: false, typing: false, focus: null, dialog: null, replaying: false };

describe("shortcuts", () => {
  it("does what the help says", () => {
    for (const { keys, action } of SHORTCUTS.flatMap((g) => g.keys)) for (const key of keys) expect(actionFor(key, free)).toBe(action);
    expect(actionFor("P", free)).toBe("pause");
    expect(actionFor("x", free)).toBeNull();
  });

  it("gives every key one meaning", () => {
    const keys = SHORTCUTS.flatMap((g) => g.keys.flatMap((k) => k.keys));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("stays out of the way while typing, with Ctrl held, and under a dialog", () => {
    for (const key of [" ", "s", "m", "+", "?", "ArrowLeft"]) {
      expect(actionFor(key, { ...free, typing: true })).toBeNull();
      expect(actionFor(key, { ...free, chord: true })).toBeNull();
      expect(actionFor(key, { ...free, dialog: "other" })).toBeNull();
    }
    expect(actionFor("?", { ...free, dialog: "help" })).toBe("help");
    expect(actionFor("s", { ...free, dialog: "help" })).toBeNull();
  });

  it("leaves Space to a focused button, and the arrows to the log and sliders", () => {
    expect(actionFor(" ", { ...free, focus: "button" })).toBeNull();
    expect(actionFor("p", { ...free, focus: "button" })).toBe("pause");
    expect(actionFor("ArrowUp", { ...free, focus: "mover" })).toBeNull();
    expect(actionFor("ArrowUp", free)).toBe("up");
  });

  it("leaves playback to the player while a recording is open", () => {
    const replaying = { ...free, replaying: true };
    for (const key of [" ", "ArrowLeft", "ArrowRight", "Home", "End", "p", "s", "t", "n"]) expect(actionFor(key, replaying)).toBeNull();
    expect(actionFor("+", replaying)).toBe("zoomIn");
    expect(actionFor("m", replaying)).toBe("sound");
    expect(actionFor("]", replaying)).toBe("faster");
  });
});

describe("the guard on Stop", () => {
  it("wants a second press soon after the first", () => {
    vi.useFakeTimers();
    const shown: boolean[] = [];
    const guard = new Guard(1000, (armed) => shown.push(armed));
    expect(guard.press(5000)).toBe(false);
    expect(guard.press(5900)).toBe(true);
    expect(guard.press(6000)).toBe(false); // that was used up
    expect(guard.press(7500)).toBe(false); // too late
    expect(shown).toEqual([true, false, true, true]);
    guard.reset();
    guard.reset();
    expect(shown).toEqual([true, false, true, true, false]);
    vi.useRealTimers();
  });
});

describe("the browser tab", () => {
  it("says how the drawing is going", () => {
    expect(tabTitle("thinking", null, "runner")).toBe("Drawing… · Easel");
    expect(tabTitle("done", "House on a Hill", "runner")).toBe("House on a Hill · Easel");
    expect(tabTitle("done", null, "runner")).toBe("Finished · Easel");
    expect(tabTitle("idle", null, "runner")).toBe("Easel");
  });

  it("only says you are waited for when you are", () => {
    expect(tabTitle("waiting", null, "runner")).toBe("Waiting for you · Easel");
    expect(tabTitle("waiting", null, "mcp")).toBe("Drawing… · Easel");
  });

  it("keeps one icon while the artist works, and changes it when it is done", () => {
    expect(tabIcon("thinking")).toBe(tabIcon("drawing"));
    expect(tabIcon("done")).not.toBe(tabIcon("drawing"));
    expect(tabIcon("done")).toMatch(/^data:image\/svg\+xml,/);
  });
});

describe("day and night", () => {
  it("remembers a theme only when it differs from the system's", () => {
    expect(nextChoice("light", "light")).toBe("dark");
    expect(nextChoice("dark", "light")).toBeNull();
    expect(nextChoice("light", "dark")).toBeNull();
    expect(nextChoice("dark", "dark")).toBe("light");
  });
});

describe("the start form", () => {
  const model = (id: string, usable?: boolean) => ({ id, label: id, provider: "claude", usable }) as RunnerChoices["models"][number];
  const choices = { models: [model("a"), model("b"), model("broken", false)], providers: [], defaultModel: "a", defaultEffort: "high" } as unknown as RunnerChoices;

  it("shows what was picked, then the last one used, then the server's", () => {
    expect(chooseModel(choices, "b", { model: "a", serverModel: "a" }, null)).toBe("b");
    expect(chooseModel(choices, null, { model: "b", serverModel: "a" }, null)).toBe("b");
    expect(chooseModel(choices, null, {}, "b")).toBe("a");
  });

  it("follows a server that was started with another model", () => {
    expect(chooseModel(choices, null, { model: "b", serverModel: "c" }, null)).toBe("a");
  });

  it("puts out the last paper, unless the server was started with another", () => {
    const usual = { width: 1024, height: 768, paper: "#fbf8f1" };
    const special = { width: 768, height: 1024, paper: "#223344" };
    const last = { canvas: "square", paper: "#1f2a44", serverSheet: sheetKey(usual) };
    expect(chooseSheet(usual, {})).toEqual({ canvas: "landscape", paper: "#fbf8f1" });
    expect(chooseSheet(usual, last)).toEqual({ canvas: "square", paper: "#1f2a44" });
    expect(chooseSheet(special, last)).toEqual({ canvas: "portrait", paper: "#223344" });
    expect(chooseSheet(special, {})).toEqual({ canvas: "portrait", paper: "#223344" });
    expect(chooseSheet(undefined, last)).toEqual({ canvas: "square", paper: "#1f2a44" });
  });

  it("never shows a model that is gone or can't draw", () => {
    expect(chooseModel(choices, "gone", { model: "broken", serverModel: "a" }, null)).toBe("a");
    expect(chooseModel({ ...choices, defaultModel: "broken" }, null, {}, null)).toBe("a");
    expect(chooseModel({ ...choices, models: [] }, "b", {}, null)).toBe("");
  });

  it("has ideas with short names, each only once", () => {
    for (const list of [IDEAS, CARRY_ON]) {
      expect(new Set(list.map((i) => i.label)).size).toBe(list.length);
      expect(new Set(list.map((i) => i.prompt)).size).toBe(list.length);
      for (const { label } of list) expect(label.length).toBeLessThanOrEqual(20);
    }
  });

  it("offers different ideas, not the ones just shown", () => {
    const first = pick(IDEAS, 3);
    const next = pick(IDEAS, 3, first);
    expect(new Set([...first, ...next]).size).toBe(6);
    expect(pick([1, 2], 2, [1])).toHaveLength(2); // nothing else left: rather again than too few
  });

  it("knows its papers by name", () => {
    for (const { name, color } of PAPERS) expect(paperName(color.toUpperCase())).toBe(name);
    expect(paperName("#123456")).toBe("Your own color");
  });
});

describe("quick messages", () => {
  it("offers what fits, and nothing when nobody would read it", () => {
    expect(quickMessages("idle", "runner", false)).toEqual([]);
    expect(quickMessages("drawing", "runner", true).length).toBeGreaterThan(0);
    expect(quickMessages("waiting", "runner", true)[0]!.label).toBe("Go on");
    expect(quickMessages("waiting", "mcp", true)).toBe(quickMessages("drawing", "mcp", true));
    expect(quickMessages("done", "runner", true).length).toBeGreaterThan(0);
    expect(quickMessages("done", "mcp", true)).toEqual([]);
    expect(quickMessages("error", "runner", true)).toEqual([]);
  });
});

describe("the layers button", () => {
  it("says what is hidden", () => {
    expect(hiddenNote(new Set())).toBe("");
    expect(hiddenNote(new Set(["sketch"]))).toBe("Sketch hidden");
    expect(hiddenNote(new Set(LAYERS))).toBe(`${LAYERS.length} layers hidden`);
  });
});
