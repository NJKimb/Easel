// Every model backend the runner can drive. To add one, implement Provider (see common.ts)
// and list it here; the runner, the CLI and the viewer's start form pick it up from this list.

import type { RunnerChoices } from "../../shared/protocol.js";
import { ClaudeProvider } from "./claude.js";
import { ClaudeCodeProvider } from "./claude-code.js";
import { CodexCliProvider } from "./codex-cli.js";
import { CodexProvider } from "./codex.js";
import { pickEffort, type KeySource, type Provider } from "./common.js";
import { GeminiProvider } from "./gemini.js";
import { AntigravityProvider, GeminiCliProvider } from "./google-cli.js";
import { OllamaProvider, type OllamaOptions } from "./ollama.js";

export { CLAUDE_EFFORTS, CLAUDE_MODELS } from "./claude.js";
export { CLAUDE_CODE_EFFORTS, CLAUDE_CODE_PREFIX } from "./claude-code.js";
export { CODEX_CLI_EFFORTS, CODEX_CLI_PREFIX } from "./codex-cli.js";
export { CODEX_EFFORTS, CODEX_PREFIX } from "./codex.js";
export type { AgentSession, KeySource, Provider, ProviderSession, ToolEndpoint, TurnSession } from "./common.js";
export { GEMINI_EFFORTS, GEMINI_PREFIX } from "./gemini.js";
export { ANTIGRAVITY_EFFORTS, ANTIGRAVITY_PREFIX, GEMINI_CLI_EFFORTS, GEMINI_CLI_PREFIX } from "./google-cli.js";
export { ollamaUrl } from "./ollama-api.js";
export { OLLAMA_EFFORTS, OLLAMA_PREFIX } from "./ollama.js";

export const DEFAULT_MODEL = "claude-opus-5-6";
export const DEFAULT_EFFORT = "high";

export interface ProviderOptions {
  ollama: OllamaOptions;
}

/** The services a user of a hosted Easel links with an API key of their own. */
export const LINKABLE = ["claude", "codex", "gemini"] as const;
export type Linkable = (typeof LINKABLE)[number];

/** The backends of a hosted Easel: only the APIs, each with the user's own key. No command-line tools, and nothing of the server's. */
export const linkedProviders = (keys: Record<Linkable, KeySource>): Providers =>
  new Providers([new ClaudeProvider(keys.claude), new CodexProvider(keys.codex), new GeminiProvider(keys.gemini)]);

export class Providers {
  readonly list: readonly Provider[];

  /** The backends of this computer, or the ones given. */
  constructor(opts: ProviderOptions | readonly Provider[]) {
    if (!("ollama" in opts)) {
      this.list = opts;
      return;
    }
    // in the order the start form lists them
    this.list = [
      new ClaudeProvider(),
      new ClaudeCodeProvider(),
      new CodexCliProvider(),
      new CodexProvider(),
      new AntigravityProvider(),
      new GeminiCliProvider(),
      new GeminiProvider(),
      new OllamaProvider(opts.ollama),
    ];
  }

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
