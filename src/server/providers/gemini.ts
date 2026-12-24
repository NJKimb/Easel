// Google Gemini models, through the REST client in gemini-api.ts.

import type { BetaContentBlockParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { ModelChoice, ProviderInfo, TokenUsage } from "../../shared/protocol.js";
import {
  explainRefusal,
  Lookout,
  ProviderError,
  replyText,
  toolSpecs,
  type CritiqueTurnRequest,
  type KeySource,
  type Provider,
  type TurnSession,
  type Turn,
  type TurnEvents,
  type TurnRequest,
} from "./common.js";
import { formatGeminiLabel, groupGeminiModels, resolveGeminiVariant, splitEffortVariant, type GeminiModelGroup } from "./gemini-models.js";
import {
  buildGeminiContents,
  chatGemini,
  discoverGemini,
  GEMINI_EFFORTS,
  GEMINI_MODELS,
  GEMINI_PREFIX,
  geminiName,
  isGeminiModel,
  toGeminiTools,
  type GeminiPart,
  type GeminiTool,
} from "./gemini-api.js";

export { GEMINI_EFFORTS, GEMINI_PREFIX };

const CRITIQUE_MAX_TOKENS = 8192; // thinking counts too, and must leave room for the notes

export class GeminiProvider implements Provider {
  readonly id = "gemini" as const;
  readonly efforts = GEMINI_EFFORTS;
  readonly defaultEffort = "high";
  private available: string[] = [...GEMINI_MODELS];
  /** the key the models were last looked up with */
  private lookedWith: string | null | undefined;
  private readonly lookout = new Lookout(async () => {
    this.lookedWith = this.keys.key();
    this.available = await discoverGemini(this.lookedWith);
  });
  private readonly tools = toGeminiTools(toolSpecs());

  private groups(): GeminiModelGroup[] {
    return groupGeminiModels(this.available);
  }

  constructor(private readonly keys: KeySource) {}

  owns(model: string): boolean {
    return isGeminiModel(model);
  }

  normalize(model: string, effort?: string): { model: string; effort?: string } {
    const { base, effort: suffixed } = splitEffortVariant(geminiName(model));
    if (suffixed && this.groups().some((g) => g.id === base)) {
      return { model: GEMINI_PREFIX + base, effort: effort ?? suffixed };
    }
    return { model, effort };
  }

  effortsFor(model: string): readonly string[] | undefined {
    const name = geminiName(model);
    return this.groups().find((g) => g.id === name)?.efforts;
  }

  refresh(): Promise<void> {
    if (this.lookedWith !== undefined && this.lookedWith !== this.keys.key()) this.lookout.forget();
    return this.lookout.refresh();
  }

  info(): ProviderInfo {
    return {
      id: this.id,
      label: "Gemini API (API key)",
      effortLabel: "Thinking",
      efforts: GEMINI_EFFORTS,
      defaultEffort: this.defaultEffort,
      setupHint: this.keys.key() ? undefined : this.keys.hint,
    };
  }

  models(defaultModel: string): ModelChoice[] {
    const groups = this.groups();
    const models: ModelChoice[] = groups.map((g) => ({
      id: GEMINI_PREFIX + g.id,
      label: g.label,
      provider: this.id,
      efforts: g.efforts,
    }));
    if (this.owns(defaultModel)) {
      const name = geminiName(defaultModel);
      const covered = groups.some((g) => g.id === name || Object.values(g.variants).includes(name));
      if (!covered) {
        models.push({ id: defaultModel, label: formatGeminiLabel(name), provider: this.id });
      }
    }
    return models;
  }

  open(model: string, effort: string): TurnSession {
    const name = geminiName(model);
    // a model that only exists with an effort in its name is known once Google has listed its models
    const settle = async () => {
      if (this.keys.key()) await this.lookout.ready();
      return resolveGeminiVariant(this.groups(), name, effort);
    };
    return new GeminiSession(this.keys, this.tools, name, settle);
  }
}

class GeminiSession implements TurnSession {
  readonly who: string;
  readonly autoContinue = 0;
  /** Gemini wants its own parts (thoughts and their signatures) echoed back exactly. */
  private readonly rawParts = new WeakMap<BetaContentBlockParam[], GeminiPart[]>();

  constructor(
    private readonly keys: KeySource,
    private readonly tools: GeminiTool[],
    private readonly name: string,
    /** the model and thinking level to ask Google for */
    private readonly settle: () => Promise<{ model: string; effort: string }>,
  ) {
    this.who = name;
  }

  async turn(req: TurnRequest, on: TurnEvents): Promise<Turn> {
    const apiKey = this.requireKey();
    const { model, effort } = await this.settle();
    const turn = await chatGemini({
      apiKey,
      model,
      system: req.system,
      contents: buildGeminiContents(req.messages, this.rawParts, model),
      tools: this.tools,
      thinkingLevel: effort,
      signal: req.signal,
      onThinking: on.thinking,
      onText: on.text,
      onToolCall: (block) => {
        on.blockStart(block);
        on.blockDone(block);
      },
    }).catch((err: unknown) => explainRefusal(err, this.keys));
    this.rawParts.set(turn.content, turn.rawParts);
    return { content: turn.content, stopReason: turn.stopReason, explanation: turn.explanation, usage: turn.usage };
  }

  async critique(req: CritiqueTurnRequest): Promise<{ text: string | null; usage: Partial<TokenUsage> }> {
    const apiKey = this.keys.key();
    if (!apiKey) return { text: null, usage: {} };
    const { model, effort } = await this.settle();
    const turn = await chatGemini({
      apiKey,
      model,
      system: req.system,
      contents: [
        {
          role: "user",
          parts: [
            ...(req.reference ? [{ inlineData: { mimeType: req.reference.mediaType, data: req.reference.data } }] : []),
            { inlineData: { mimeType: req.image.mediaType, data: req.image.data } },
            { text: req.text },
          ],
        },
      ],
      tools: [],
      // the review needs little thought; a model with its effort in its name keeps that
      thinkingLevel: model === this.name ? "low" : effort,
      maxOutputTokens: CRITIQUE_MAX_TOKENS,
      signal: req.signal,
      onThinking: () => {},
      onText: () => {},
      onToolCall: () => {},
    }).catch((err: unknown) => explainRefusal(err, this.keys));
    return { text: replyText(turn.content), usage: turn.usage };
  }

  private requireKey(): string {
    const key = this.keys.key();
    if (!key) throw new ProviderError(this.keys.missing);
    return key;
  }
}
