// Every model backend the runner can drive. To add one, implement Provider (see common.ts)
// and list it here; the runner and the viewer's start form pick it up from this list. A
// service that users link a key for also needs an entry in site/links.ts.

import type { RunnerChoices } from "../../shared/protocol.js";
import { ClaudeProvider } from "./claude.js";
import { CodexProvider } from "./codex.js";
import { pickEffort, type KeySource, type Provider } from "./common.js";
import { GeminiProvider } from "./gemini.js";

export type { KeySource, Provider, TurnSession } from "./common.js";

export const DEFAULT_MODEL = "claude-opus-5-6";
export const DEFAULT_EFFORT = "high";

/** The services a user links with an API key of their own. */
export const LINKABLE = ["claude", "codex", "gemini"] as const;
export type Linkable = (typeof LINKABLE)[number];

/** A user's backends, each with the user's own key, in the order the start form lists them. Nothing of the server's. */
export const linkedProviders = (keyFor: (service: Linkable) => KeySource): Providers =>
  new Providers([new ClaudeProvider(keyFor("claude")), new CodexProvider(keyFor("codex")), new GeminiProvider(keyFor("gemini"))]);

export class Providers {
  constructor(readonly list: readonly Provider[]) {}

  /** The provider that serves a model id, if any does. */
  for(model: string | undefined): Provider | undefined {
    return model ? this.list.find((p) => p.owns(model)) : undefined;
  }

  /** `model` if some provider serves it, otherwise `fallback`. */
  resolveModel(model: string | undefined, fallback: string): string {
    return this.for(model) ? model! : fallback;
  }

  /** An effort the model's provider takes: `effort` if it fits, else `fallback`, else the provider's default. */
  resolveEffort(model: string, effort: string | undefined, fallback?: string): string {
    const p = this.for(model);
    if (!p) return effort ?? fallback ?? DEFAULT_EFFORT;
    const efforts = p.effortsFor?.(model) ?? p.efforts;
    const defaultEffort = efforts.includes(p.defaultEffort) ? p.defaultEffort : (efforts[0] ?? p.defaultEffort);
    return pickEffort({ efforts, defaultEffort }, effort, fallback);
  }

  /** Normalize a model/effort pair into the canonical base model ID and valid effort. */
  normalize(
    model: string | undefined,
    effort: string | undefined,
    fallbackModel: string,
    fallbackEffort = DEFAULT_EFFORT,
  ): { model: string; effort: string } {
    const chosen = this.resolveModel(model, fallbackModel);
    const p = this.for(chosen);
    const norm = p?.normalize ? p.normalize(chosen, effort) : { model: chosen, effort };
    return { model: norm.model, effort: this.resolveEffort(norm.model, norm.effort, fallbackEffort) };
  }

  /** Ask the providers that discover models what is available now. `heard` is called after each answer. */
  async refresh(heard?: () => void): Promise<void> {
    await Promise.all(
      this.list.map(async (p) => {
        await p.refresh?.();
        heard?.();
      }),
    );
  }

  /** What the viewer's start form offers. */
  choices(defaultModel: string, defaultEffort: string): RunnerChoices {
    const norm = this.normalize(defaultModel, defaultEffort, defaultModel, defaultEffort);
    return {
      models: this.list.flatMap((p) => p.models(norm.model)),
      providers: this.list.map((p) => p.info()),
      defaultModel: norm.model,
      defaultEffort: norm.effort,
    };
  }
}
