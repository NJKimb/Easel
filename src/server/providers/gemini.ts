// Google Gemini models, through the REST client in gemini-api.ts.

import type { BetaContentBlockParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { ModelChoice, ProviderInfo, TokenUsage } from "../../shared/protocol.js";
import {
  ProviderError,
  replyText,
  toolSpecs,
  type CritiqueTurnRequest,
  type Provider,
  type ProviderSession,
  type TurnSession,
  type Turn,
  type TurnEvents,
  type TurnRequest,
} from "./common.js";
import {
  buildGeminiContents,
  chatGemini,
  discoverGemini,
  GEMINI_EFFORTS,
  GEMINI_MODELS,
  GEMINI_PREFIX,
  geminiApiKey,
  geminiName,
  isGeminiModel,
  toGeminiTools,
  type GeminiPart,
  type GeminiTool,
} from "./gemini-api.js";

export { GEMINI_EFFORTS, GEMINI_PREFIX };

const CRITIQUE_MAX_TOKENS = 2048;

export class GeminiProvider implements Provider {
  readonly id = "gemini" as const;
  readonly efforts = GEMINI_EFFORTS;
  readonly defaultEffort = "high";
  private available: string[] = [...GEMINI_MODELS];
  private readonly tools = toGeminiTools(toolSpecs());

  owns(model: string): boolean {
    return isGeminiModel(model);
  }

  async refresh(): Promise<void> {
    this.available = await discoverGemini(geminiApiKey());
  }

  info(): ProviderInfo {
    return {
      id: this.id,
      label: "Gemini API (API key)",
      effortLabel: "Thinking",
      efforts: GEMINI_EFFORTS,
      defaultEffort: this.defaultEffort,
      setupHint: geminiApiKey()
        ? undefined
        : "No Gemini API key found. Set <code>GEMINI_API_KEY</code> (or <code>GOOGLE_API_KEY</code>) in your terminal, then restart Easel. On a Google AI Pro plan, pick <strong>Google AI Pro (Antigravity CLI)</strong> or <strong>Google AI Pro (Gemini CLI)</strong> instead.",
    };
  }

  models(defaultModel: string): ModelChoice[] {
    const models: ModelChoice[] = this.available.map((name) => ({ id: GEMINI_PREFIX + name, label: name, provider: this.id }));
    if (this.owns(defaultModel) && !models.some((m) => m.id === defaultModel)) {
      models.push({ id: defaultModel, label: geminiName(defaultModel), provider: this.id });
    }
    return models;
  }

  open(model: string, effort: string): ProviderSession {
    return new GeminiSession(this.tools, geminiName(model), effort);
  }
}

class GeminiSession implements TurnSession {
  readonly kind = "turns" as const;
  readonly who: string;
  readonly autoContinue = 0;
  /** Gemini wants its own parts (thoughts and their signatures) echoed back exactly. */
  private readonly rawParts = new WeakMap<BetaContentBlockParam[], GeminiPart[]>();

  constructor(
    private readonly tools: GeminiTool[],
    private readonly model: string,
    private readonly thinkingLevel: string,
  ) {
    this.who = model;
  }

  async turn(req: TurnRequest, on: TurnEvents): Promise<Turn> {
    const turn = await chatGemini({
      apiKey: requireKey(),
      model: this.model,
      system: req.system,
      contents: buildGeminiContents(req.messages, this.rawParts, this.model),
      tools: this.tools,
      thinkingLevel: this.thinkingLevel,
      signal: req.signal,
      onThinking: on.thinking,
      onText: on.text,
      onToolCall: (block) => {
        on.blockStart(block);
        on.blockDone(block);
      },
    });
    this.rawParts.set(turn.content, turn.rawParts);
    return { content: turn.content, stopReason: turn.stopReason, usage: turn.usage };
  }

  async critique(req: CritiqueTurnRequest): Promise<{ text: string | null; usage: Partial<TokenUsage> }> {
    const apiKey = geminiApiKey();
    if (!apiKey) return { text: null, usage: {} };
    const turn = await chatGemini({
      apiKey,
      model: this.model,
      system: req.system,
      contents: [{ role: "user", parts: [{ inlineData: { mimeType: req.image.mediaType, data: req.image.data } }, { text: req.text }] }],
      tools: [],
      thinkingLevel: this.thinkingLevel === "xhigh" ? "high" : this.thinkingLevel,
      maxOutputTokens: CRITIQUE_MAX_TOKENS,
      signal: req.signal,
      onThinking: () => {},
      onText: () => {},
      onToolCall: () => {},
    });
    return { text: replyText(turn.content), usage: turn.usage };
  }
}

function requireKey(): string {
  const key = geminiApiKey();
  if (!key) throw new ProviderError("Gemini could not be reached: no API key found. Set GEMINI_API_KEY (or GOOGLE_API_KEY) in a terminal, restart Easel, and try again.");
  return key;
}
