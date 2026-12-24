// OpenAI Codex / GPT models through the Responses API client in codex-api.ts.

import type { BetaContentBlockParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { ModelChoice, ProviderInfo, TokenUsage } from "../../shared/protocol.js";
import { nearestEffort } from "../../shared/effort.js";
import {
  buildCodexInput,
  chatCodex,
  CODEX_EFFORTS,
  CODEX_MODELS,
  CODEX_PREFIX,
  codexModelEfforts,
  codexName,
  discoverCodex,
  isCodexModel,
  toCodexTools,
  type CodexInputItem,
  type CodexTool,
} from "./codex-api.js";
import {
  explainRefusal,
  Lookout,
  ProviderError,
  replyText,
  toolSpecs,
  type CritiqueTurnRequest,
  type KeySource,
  type Provider,
  type Turn,
  type TurnEvents,
  type TurnRequest,
  type TurnSession,
} from "./common.js";

export { CODEX_EFFORTS, CODEX_PREFIX };

const CRITIQUE_MAX_TOKENS = 8192;

export class CodexProvider implements Provider {
  readonly id = "codex" as const;
  readonly efforts = CODEX_EFFORTS;
  readonly defaultEffort = "high";
  private available: string[] = [...CODEX_MODELS];
  /** the key the models were last looked up with */
  private lookedWith: string | null | undefined;
  private readonly lookout = new Lookout(async () => {
    this.lookedWith = this.keys.key();
    this.available = await discoverCodex(this.lookedWith);
  });
  private readonly tools = toCodexTools(toolSpecs());

  constructor(private readonly keys: KeySource) {}

  owns(model: string): boolean {
    return isCodexModel(model);
  }

  effortsFor(model: string): readonly string[] | undefined {
    return codexModelEfforts(codexName(model));
  }

  refresh(): Promise<void> {
    if (this.lookedWith !== undefined && this.lookedWith !== this.keys.key()) this.lookout.forget();
    return this.lookout.refresh();
  }

  info(): ProviderInfo {
    return {
      id: this.id,
      label: "Codex / OpenAI (API key)",
      effortLabel: "Effort",
      efforts: CODEX_EFFORTS,
      defaultEffort: this.defaultEffort,
      setupHint: this.keys.key() ? undefined : this.keys.hint,
    };
  }

  models(defaultModel: string): ModelChoice[] {
    const models: ModelChoice[] = this.available.map((name) => ({
      id: CODEX_PREFIX + name,
      label: name,
      provider: this.id,
      efforts: codexModelEfforts(name),
    }));
    if (this.owns(defaultModel) && !models.some((m) => m.id === defaultModel)) {
      const name = codexName(defaultModel);
      models.push({ id: defaultModel, label: name, provider: this.id, efforts: codexModelEfforts(name) });
    }
    return models;
  }

  open(model: string, effort: string): TurnSession {
    return new CodexSession(this.keys, this.tools, codexName(model), effort);
  }
}

class CodexSession implements TurnSession {
  readonly who: string;
  readonly autoContinue = 1;
  /** Keep encrypted reasoning items alongside each assistant message for stateless multi-turn continuity. */
  private readonly rawItems = new WeakMap<BetaContentBlockParam[], CodexInputItem[]>();
  /** Automatically disabled if the org is not verified for reasoning summaries. */
  private includeSummary = true;

  constructor(
    private readonly keys: KeySource,
    private readonly tools: CodexTool[],
    private readonly model: string,
    private readonly effort: string,
  ) {
    this.who = model;
  }

  async turn(req: TurnRequest, on: TurnEvents): Promise<Turn> {
    const run = () =>
      chatCodex({
        apiKey: this.requireKey(),
        model: this.model,
        system: req.system,
        input: buildCodexInput(req.messages, this.rawItems),
        tools: this.tools,
        effort: this.effort,
        includeSummary: this.includeSummary,
        signal: req.signal,
        onThinking: on.thinking,
        onText: on.text,
        onBlockStart: on.blockStart,
        onBlockDone: on.blockDone,
      });

    let turn;
    try {
      turn = await run();
    } catch (err) {
      if (err instanceof ProviderError && !err.retryable && this.includeSummary && /summary|verified/i.test(err.message)) {
        this.includeSummary = false;
        turn = await run().catch((again: unknown) => explainRefusal(again, this.keys));
      } else {
        explainRefusal(err, this.keys);
      }
    }
    this.rawItems.set(turn.content, turn.rawItems);
    return {
      content: turn.content,
      stopReason: turn.stopReason,
      ...(turn.explanation ? { explanation: turn.explanation } : {}),
      usage: turn.usage,
    };
  }

  async critique(req: CritiqueTurnRequest): Promise<{ text: string | null; usage: Partial<TokenUsage> }> {
    const apiKey = this.keys.key();
    if (!apiKey) return { text: null, usage: {} };
    const content: Record<string, unknown>[] = [];
    if (req.reference) {
      content.push({
        type: "input_image",
        detail: "high",
        image_url: `data:${req.reference.mediaType};base64,${req.reference.data}`,
      });
    }
    content.push({
      type: "input_image",
      detail: "high",
      image_url: `data:${req.image.mediaType};base64,${req.image.data}`,
    });
    content.push({ type: "input_text", text: req.text });

    const turn = await chatCodex({
      apiKey,
      model: this.model,
      system: req.system,
      input: [{ type: "message", role: "user", content }],
      tools: [],
      effort: nearestEffort(codexModelEfforts(this.model), "low"),
      includeSummary: false,
      maxOutputTokens: CRITIQUE_MAX_TOKENS,
      signal: req.signal,
      onThinking: () => {},
      onText: () => {},
      onBlockStart: () => {},
      onBlockDone: () => {},
    }).catch((err: unknown) => explainRefusal(err, this.keys));
    return { text: turn.stopReason === "refusal" ? null : replyText(turn.content), usage: turn.usage };
  }

  private requireKey(): string {
    const key = this.keys.key();
    if (!key) throw new ProviderError(this.keys.missing);
    return key;
  }
}
