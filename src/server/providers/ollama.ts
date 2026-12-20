// Local models through Ollama, using the client in ollama-api.ts.

import type { ModelChoice, ProviderInfo, TokenUsage } from "../../shared/protocol.js";
import {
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
  buildMessages,
  chat,
  discoverOllama,
  isOllamaModel,
  OLLAMA_PREFIX,
  ollamaName,
  type ContextWindow,
  type NativeTool,
  type OllamaModel,
  type OllamaStatus,
} from "./ollama-api.js";

export { OLLAMA_PREFIX };
/** For Ollama models the effort control switches thinking off or on. */
export const OLLAMA_EFFORTS = ["off", "on"];

/** Output caps for local models: a real draw call fits easily; a looping one is cut short. */
const MAX_TOKENS = 2048;
const MAX_TOKENS_THINKING = 6144;
const CRITIQUE_MAX_TOKENS = 1024;
/** Times a local model that stopped without a tool call is told to carry on. */
const AUTO_CONTINUE = 2;

export interface OllamaOptions {
  url: string;
  /** Context size Easel asks Ollama for, in tokens. */
  context: number;
}

export class OllamaProvider implements Provider {
  readonly id = "ollama" as const;
  readonly efforts = OLLAMA_EFFORTS;
  readonly defaultEffort = "off";
  private status: OllamaStatus;
  private readonly tools: NativeTool[] = toolSpecs().map((t) => ({ type: "function" as const, function: t }));

  constructor(private readonly opts: OllamaOptions) {
    this.status = { url: opts.url, reachable: false, models: [] };
  }

  owns(model: string): boolean {
    return isOllamaModel(model);
  }

  effortsFor(model: string): readonly string[] | undefined {
    const info = this.modelInfo(ollamaName(model));
    return info && !info.thinking ? ["off"] : undefined;
  }

  async refresh(): Promise<void> {
    this.status = await discoverOllama(this.opts.url);
  }

  info(): ProviderInfo {
    const { url, reachable, models } = this.status;
    return {
      id: this.id,
      label: "Ollama (local)",
      effortLabel: "Thinking",
      efforts: OLLAMA_EFFORTS,
      defaultEffort: this.defaultEffort,
      setupHint: !reachable
        ? `Local models: Ollama isn't running at <code>${url}</code>. Start it and reload to see them here.`
        : !models.length
          ? "Ollama is running but has no models yet. Try <code>ollama pull qwen3-vl:8b</code>, then reload."
          : undefined,
    };
  }

  models(defaultModel: string): ModelChoice[] {
    const models: ModelChoice[] = this.status.models.map((m) => ({
      id: OLLAMA_PREFIX + m.name,
      label: m.name,
      provider: this.id,
      note: !m.tools ? "no tool calling" : !m.vision ? "no vision: draws blind" : undefined,
      usable: m.tools,
      efforts: m.thinking ? undefined : ["off"],
    }));
    if (this.owns(defaultModel) && !models.some((m) => m.id === defaultModel)) {
      models.push({ id: defaultModel, label: ollamaName(defaultModel), provider: this.id, note: "not found in Ollama" });
    }
    return models;
  }

  /** What Ollama said this model can do; looked up each turn, since a viewer connecting refreshes the list. */
  modelInfo(name: string): OllamaModel | undefined {
    return this.status.models.find((m) => m.name === name);
  }

  open(model: string, effort: string): ProviderSession {
    return new OllamaSession(this, this.opts, this.tools, ollamaName(model), effort === "on");
  }
}

class OllamaSession implements TurnSession {
  readonly kind = "turns" as const;
  readonly autoContinue = AUTO_CONTINUE;
  /** where the trimmed history starts; only moves forward */
  private readonly window: ContextWindow = { start: 1 };

  constructor(
    private readonly provider: OllamaProvider,
    private readonly opts: OllamaOptions,
    private readonly tools: NativeTool[],
    private readonly model: string,
    private readonly wantsThinking: boolean,
  ) {}

  get who(): string {
    return this.model;
  }

  async turn(req: TurnRequest, on: TurnEvents): Promise<Turn> {
    const canThink = this.provider.modelInfo(this.model)?.thinking ?? false;
    const built = buildMessages(req.system, this.tools, req.messages, this.window, this.opts.context);
    if (built.trimmed) on.note(`Dropped the earliest turns so the conversation fits the ${this.opts.context}-token context.`);
    const think = canThink ? this.wantsThinking : undefined;
    const turn = await chat({
      url: this.opts.url,
      model: this.model,
      messages: built.messages,
      tools: this.tools,
      think,
      numCtx: this.opts.context,
      numPredict: think ? MAX_TOKENS_THINKING : MAX_TOKENS,
      signal: req.signal,
      onThinking: on.thinking,
      onText: on.text,
      onToolCall: (block) => {
        on.blockStart(block);
        on.blockDone(block);
      },
    });
    return { content: turn.content, stopReason: turn.stopReason, usage: turn.usage };
  }

  async critique(req: CritiqueTurnRequest): Promise<{ text: string | null; usage: Partial<TokenUsage> }> {
    const canThink = this.provider.modelInfo(this.model)?.thinking ?? false;
    const turn = await chat({
      url: this.opts.url,
      model: this.model,
      messages: [
        { role: "system", content: req.system },
        { role: "user", content: req.text, images: [...(req.reference ? [req.reference.data] : []), req.image.data] },
      ],
      tools: [],
      think: canThink ? false : undefined,
      numCtx: this.opts.context,
      numPredict: CRITIQUE_MAX_TOKENS,
      signal: req.signal,
      onThinking: () => {},
      onText: () => {},
      onToolCall: () => {},
    });
    return { text: replyText(turn.content), usage: turn.usage };
  }
}
