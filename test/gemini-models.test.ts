import { afterEach, describe, expect, it, vi } from "vitest";
import { chooseEffort } from "../src/shared/effort.js";
import { GeminiProvider } from "../src/server/providers/gemini.js";
import {
  formatGeminiLabel,
  groupGeminiModels,
  resolveGeminiVariant,
  splitEffortVariant,
} from "../src/server/providers/gemini-models.js";
import { Providers } from "../src/server/providers/index.js";

describe("gemini model naming and effort grouping", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("splits effort suffixes only when a real base model remains", () => {
    expect(splitEffortVariant("gemini-4-neon-xhigh")).toEqual({ base: "gemini-4-neon", effort: "xhigh" });
    expect(splitEffortVariant("gemini-4-argon-low")).toEqual({ base: "gemini-4-argon", effort: "low" });
    expect(splitEffortVariant("gemini-helium-medium")).toEqual({ base: "gemini-helium", effort: "medium" });
    expect(splitEffortVariant("gemini-4-carbon-High")).toEqual({ base: "gemini-4-carbon", effort: "high" });
    expect(splitEffortVariant("gemini-high")).toEqual({ base: "gemini-high", effort: null });
    expect(splitEffortVariant("gemini-4-neon")).toEqual({ base: "gemini-4-neon", effort: null });
  });

  it("formats element, orchestrator, and versioned Gemini model names cleanly", () => {
    expect(formatGeminiLabel("gemini-4-neon")).toBe("Gemini Neon");
    expect(formatGeminiLabel("gemini-4-carbon")).toBe("Gemini Carbon");
    expect(formatGeminiLabel("gemini-4-argon")).toBe("Gemini Argon");
    expect(formatGeminiLabel("gemini-4-hydrogen")).toBe("Gemini Hydrogen");
    expect(formatGeminiLabel("gemini-helium")).toBe("Gemini Helium");
    expect(formatGeminiLabel("gemini-4-neon-lite")).toBe("Gemini Neon Lite");
    expect(formatGeminiLabel("gemini-4-neon-preview")).toBe("Gemini Neon (Preview)");
    expect(formatGeminiLabel("gemini-pro-orchestrator-neon")).toBe("Orchestrator (Neon)");
    expect(formatGeminiLabel("gemini-pro-orchestrator")).toBe("Orchestrator");
    expect(formatGeminiLabel("gemini-3.8-flash")).toBe("Gemini 3.8 Flash");
    expect(formatGeminiLabel("gemini-3.1-pro-preview")).toBe("Gemini 3.1 Pro (Preview)");
    expect(formatGeminiLabel("gemini-2.5-pro-preview-06-05")).toBe("Gemini 2.5 Pro (Preview 06-05)");
    expect(formatGeminiLabel("custom-model-1")).toBe("custom-model-1");
  });

  it("groups effort variants and disambiguates label collisions", () => {
    const groups = groupGeminiModels([
      "gemini-4-neon-xhigh",
      "gemini-4-neon-low",
      "gemini-4-neon-high",
      "gemini-4-neon-medium",
      "gemini-4-carbon-high",
      "gemini-4-carbon-low",
      "gemini-4-carbon-medium",
      "gemini-helium",
    ]);

    expect(groups.map((g) => ({ id: g.id, label: g.label, efforts: g.efforts, hasBase: g.hasBase }))).toEqual([
      {
        id: "gemini-4-neon",
        label: "Gemini Neon",
        efforts: ["low", "medium", "high", "xhigh"],
        hasBase: false,
      },
      {
        id: "gemini-4-carbon",
        label: "Gemini Carbon",
        efforts: ["low", "medium", "high"],
        hasBase: false,
      },
      { id: "gemini-helium", label: "Gemini Helium", efforts: undefined, hasBase: true },
    ]);

    const colliding = groupGeminiModels(["gemini-4-neon", "gemini-pro-neon"]);
    expect(colliding.map((g) => g.label)).toEqual([
      "Gemini Neon (gemini-4-neon)",
      "Gemini Neon (gemini-pro-neon)",
    ]);
  });

  it("resolves base models back to effort-suffixed variants and preserves explicit overrides", () => {
    const groups = groupGeminiModels([
      "gemini-4-neon-low",
      "gemini-4-neon-medium",
      "gemini-4-neon-high",
      "gemini-4-neon-xhigh",
      "gemini-4-carbon-low",
      "gemini-4-carbon-medium",
      "gemini-helium",
    ]);

    expect(resolveGeminiVariant(groups, "gemini-4-neon", "xhigh")).toEqual({
      model: "gemini-4-neon-xhigh",
      effort: "xhigh",
    });
    expect(resolveGeminiVariant(groups, "gemini-4-carbon", "max")).toEqual({
      model: "gemini-4-carbon-medium",
      effort: "medium",
    });
    expect(resolveGeminiVariant(groups, "gemini-helium", "high")).toEqual({
      model: "gemini-helium",
      effort: "high",
    });
    expect(resolveGeminiVariant(groups, "gemini-4-neon-xhigh", "low")).toEqual({
      model: "gemini-4-neon-xhigh",
      effort: "low",
    });
  });

  it("keeps ultra as a tier, and picks nearest lower effort", () => {
    expect(splitEffortVariant("gemini-4-ultra")).toEqual({ base: "gemini-4-ultra", effort: null });
    expect(formatGeminiLabel("gemini-4-ultra")).toBe("Gemini 4 Ultra");

    const groups = groupGeminiModels(["gemini-4-argon-low", "gemini-4-argon-medium"]);
    expect(resolveGeminiVariant(groups, "gemini-4-argon", "xhigh")).toEqual({
      model: "gemini-4-argon-medium",
      effort: "medium",
    });
  });

  it("offers grouped models, with the efforts each of them has", () => {
    const gemini = new GeminiProvider({ key: () => null, hint: "", missing: "" });
    const find = (ids: string[]) => void ((gemini as unknown as { available: string[] }).available = ids);
    const providers = new Providers([gemini]);
    const fallback = "gemini:gemini-4-carbon";
    expect(gemini.models(fallback).find((m) => m.id === "gemini:gemini-4-neon")?.label).toBe("Gemini Neon");
    expect(gemini.models(fallback).find((m) => m.id === "gemini:gemini-3.8-flash")?.label).toBe("Gemini 3.8 Flash");

    find(["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-argon-low", "gemini-4-argon-medium"]);
    const offered = [
      { id: "gemini:gemini-4-neon", label: "Gemini Neon", provider: "gemini", efforts: ["low", "medium", "high", "xhigh"] },
      { id: "gemini:gemini-4-argon", label: "Gemini Argon", provider: "gemini", efforts: ["low", "medium"] },
    ];
    // a default with an effort in its name is covered by its group
    expect(gemini.models("gemini:gemini-4-neon-xhigh")).toEqual(offered);
    expect(providers.resolveEffort("gemini:gemini-4-argon", "xhigh", "high")).toBe("medium");
    expect(providers.normalize("gemini:gemini-4-neon-xhigh", undefined, fallback, "high")).toEqual({ model: "gemini:gemini-4-neon", effort: "xhigh" });
    expect(providers.choices("gemini:gemini-4-neon-xhigh", "high")).toMatchObject({ defaultModel: "gemini:gemini-4-neon", defaultEffort: "high", models: offered });
    // one that hasn't been found is left as it is
    expect(providers.normalize("gemini:gemini-9-xenon-high", undefined, fallback, "high")).toEqual({ model: "gemini:gemini-9-xenon-high", effort: "high" });
  });

  it("shares its choice of effort with the viewer", () => {
    expect(chooseEffort(["low", "medium"], "low", "high", "high")).toBe("medium");
  });
});
