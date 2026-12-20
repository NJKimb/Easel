import { afterEach, describe, expect, it, vi } from "vitest";
import { chooseEffort } from "../src/shared/effort.js";
import { GeminiProvider } from "../src/server/providers/gemini.js";
import {
  formatGeminiLabel,
  groupGeminiModels,
  resolveGeminiVariant,
  splitEffortVariant,
} from "../src/server/providers/gemini-models.js";
import { AntigravityProvider } from "../src/server/providers/google-cli.js";
import { Providers } from "../src/server/providers/index.js";

describe("gemini model naming and effort grouping", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("splits effort suffixes only when a real base model remains", () => {
    expect(splitEffortVariant("auto")).toEqual({ base: "auto", effort: null });
    expect(splitEffortVariant("gemini-4-neon-xhigh")).toEqual({ base: "gemini-4-neon", effort: "xhigh" });
    expect(splitEffortVariant("gemini-4-argon-low")).toEqual({ base: "gemini-4-argon", effort: "low" });
    expect(splitEffortVariant("gemini-helium-medium")).toEqual({ base: "gemini-helium", effort: "medium" });
    expect(splitEffortVariant("gemini-4-carbon-High")).toEqual({ base: "gemini-4-carbon", effort: "high" });
    expect(splitEffortVariant("gemini-high")).toEqual({ base: "gemini-high", effort: null });
    expect(splitEffortVariant("gemini-4-neon")).toEqual({ base: "gemini-4-neon", effort: null });
  });

  it("formats element, orchestrator, and versioned Gemini model names cleanly", () => {
    expect(formatGeminiLabel("auto")).toBe("Auto (Google AI Pro default)");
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
    expect(formatGeminiLabel("claude-sonnet-5-5")).toBe("Claude Sonnet 5.5");
    expect(formatGeminiLabel("custom-model-1")).toBe("custom-model-1");
  });

  it("groups effort variants, keeps auto first, and disambiguates label collisions", () => {
    const groups = groupGeminiModels([
      "gemini-4-neon-xhigh",
      "gemini-4-neon-low",
      "gemini-4-neon-high",
      "gemini-4-neon-medium",
      "gemini-4-carbon-high",
      "gemini-4-carbon-low",
      "gemini-4-carbon-medium",
      "gemini-helium",
      "auto",
    ]);

    expect(groups.map((g) => ({ id: g.id, label: g.label, efforts: g.efforts, hasBase: g.hasBase }))).toEqual([
      { id: "auto", label: "Auto (Google AI Pro default)", efforts: undefined, hasBase: true },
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

  it("keeps ultra as a tier, formats Claude labels, and picks nearest lower effort", () => {
    expect(splitEffortVariant("gemini-4-ultra")).toEqual({ base: "gemini-4-ultra", effort: null });
    expect(formatGeminiLabel("gemini-4-ultra")).toBe("Gemini 4 Ultra");
    expect(formatGeminiLabel("claude-opus-5-5")).toBe("Claude Opus 5.5");
    expect(formatGeminiLabel("claude-sonnet-5-5")).toBe("Claude Sonnet 5.5");
    expect(formatGeminiLabel("claude-fable-5-2")).toBe("Claude Fable 5.2");
    expect(formatGeminiLabel("claude-haiku-5-5")).toBe("Claude Haiku 5.5");

    const groups = groupGeminiModels(["gemini-4-argon-low", "gemini-4-argon-medium"]);
    expect(resolveGeminiVariant(groups, "gemini-4-argon", "xhigh")).toEqual({
      model: "gemini-4-argon-medium",
      effort: "medium",
    });
  });

  it("exposes grouped clean models in AntigravityProvider, GeminiProvider, and Providers.resolveEffort", async () => {
    const agy = new AntigravityProvider();
    (agy as unknown as { status: { installed: boolean; signedIn: boolean; models: string[] } }).status = {
      installed: true,
      signedIn: true,
      models: ["auto", "gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-argon-low", "gemini-4-argon-high"],
    };

    const agyModels = agy.models("claude-opus-5-5");
    expect(agyModels.map((m) => ({ id: m.id, label: m.label, efforts: m.efforts }))).toEqual([
      { id: "antigravity:auto", label: "Auto (Google AI Pro default)", efforts: undefined },
      { id: "antigravity:gemini-4-neon", label: "Gemini Neon", efforts: ["low", "medium", "high", "xhigh"] },
      { id: "antigravity:gemini-4-argon", label: "Gemini Argon", efforts: ["low", "high"] },
    ]);
    expect(agy.effortsFor("antigravity:gemini-4-neon")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(agy.effortsFor("antigravity:gemini-4-argon")).toEqual(["low", "high"]);

    // Explicit suffixed defaultModel is treated as covered and not duplicated
    const agyWithSuffixedDefault = agy.models("antigravity:gemini-4-neon-xhigh");
    expect(agyWithSuffixedDefault.map((m) => m.id)).toEqual([
      "antigravity:auto",
      "antigravity:gemini-4-neon",
      "antigravity:gemini-4-argon",
    ]);

    const gem = new GeminiProvider();
    const gemModels = gem.models("claude-opus-5-5");
    expect(gemModels.find((m) => m.id === "gemini:gemini-4-neon")?.label).toBe("Gemini Neon");
    expect(gemModels.find((m) => m.id === "gemini:gemini-4-argon")?.label).toBe("Gemini Argon");
    expect(gemModels.find((m) => m.id === "gemini:gemini-3.8-flash")?.label).toBe("Gemini 3.8 Flash");

    const providers = new Providers({ ollama: { url: "http://127.0.0.1:11434", context: 16384 } });
    const innerAgy = providers.list.find((p) => p.id === "antigravity") as AntigravityProvider;
    (innerAgy as unknown as { status: { installed: boolean; signedIn: boolean; models: string[] } }).status = {
      installed: true,
      signedIn: true,
      models: ["gemini-4-argon-low", "gemini-4-argon-medium"],
    };
    expect(providers.resolveEffort("antigravity:gemini-4-argon", "xhigh", "high")).toBe("medium");
    expect(providers.resolveEffort("antigravity:gemini-4-argon", "medium", "high")).toBe("medium");

    // H4: suffixed default model is normalized to base model + effort so viewer keeps it selected
    (innerAgy as unknown as { status: { installed: boolean; signedIn: boolean; models: string[] } }).status = {
      installed: true,
      signedIn: true,
      models: ["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh"],
    };
    expect(providers.normalize("antigravity:gemini-4-neon-xhigh", undefined, "claude-opus-5-5", "high")).toEqual({
      model: "antigravity:gemini-4-neon",
      effort: "xhigh",
    });
    const choices = providers.choices("antigravity:gemini-4-neon-xhigh", "high");
    expect(choices.defaultModel).toBe("antigravity:gemini-4-neon");
    expect(choices.defaultEffort).toBe("high");
    expect(choices.models.some((m) => m.id === choices.defaultModel)).toBe(true);

    // N4: undiscovered suffixed model is left untouched instead of stripping suffix
    expect(providers.normalize("antigravity:gemini-9-xenon-high", undefined, "claude-opus-5-5", "high")).toEqual({
      model: "antigravity:gemini-9-xenon-high",
      effort: "high",
    });

    // N7: viewer and server share chooseEffort (picks nearest lower ordered effort)
    expect(chooseEffort(["low", "medium"], "low", "high", "high")).toBe("medium");
  });
});
