// Claude through the Anthropic API, streamed with the official SDK.

import Anthropic from "@anthropic-ai/sdk";
import type { BetaContentBlockParam, BetaTool } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelChoice, ProviderInfo, TokenUsage } from "../../shared/protocol.js";
import {
  ProviderError,
  replyText,
  toolSpecs,
  type CritiqueTurnRequest,
  type KeySource,
  type Provider,
  type ProviderSession,
  type TurnSession,
  type Turn,
  type TurnEvents,
  type TurnRequest,
} from "./common.js";

export const CLAUDE_MODELS = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2", "claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5-5"];
export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** Models that accept the server-side refusal fallback in its "default" form. */
const FALLBACK_MODELS = new Set(["claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-5-5", "claude-opus-5", "claude-fable-5-2", "claude-fable-5-1", "claude-sonnet-5-5"]);
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const MAX_TOKENS = 64000;
const CRITIQUE_MAX_TOKENS = 16000; // thinking counts too, and must leave room for the notes
/** The review doesn't need the artist's deepest effort. */
const CRITIQUE_MAX_EFFORT = "high";

export function hasClaudeCredentials(): boolean {
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_PROFILE) return true;
  return existsSync(claudeConfigDir());
}

/** Where `ant auth login` keeps what it was given, the way the SDK looks for it. */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.ANTHROPIC_CONFIG_DIR) return env.ANTHROPIC_CONFIG_DIR;
  if (platform === "win32") return join(env.APPDATA || join(homedir(), "AppData", "Roaming"), "Anthropic");
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "anthropic");
}

export class ClaudeProvider implements Provider {
  readonly id = "claude" as const;
  readonly efforts = CLAUDE_EFFORTS;
  readonly defaultEffort = "high";
  private client: Anthropic | null = null;
  private clientKey: string | null = null;
  private readonly tools: BetaTool[] = toolSpecs().map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters as BetaTool["input_schema"],
    eager_input_streaming: true,
  }));

  /** With no key source, the credentials are this computer's own: the environment, or `ant auth login`. */
  constructor(private readonly keys?: KeySource) {}

  owns(model: string): boolean {
    return CLAUDE_MODELS.includes(model);
  }

  info(): ProviderInfo {
    return {
      id: this.id,
      label: "Claude (API)",
      effortLabel: "Effort",
      efforts: CLAUDE_EFFORTS,
      defaultEffort: this.defaultEffort,
      setupHint: this.keys
        ? this.keys.key() ? undefined : this.keys.hint
        : hasClaudeCredentials()
        ? undefined
        : "No Claude credentials found. In a terminal run <code>ant auth login</code> (or set <code>ANTHROPIC_API_KEY</code>), then restart Easel. On a Claude Pro or Max plan, pick <strong>Claude Pro / Max (Claude Code CLI)</strong> instead.",
    };
  }

  models(): ModelChoice[] {
    return CLAUDE_MODELS.map((id) => ({ id, label: id, provider: this.id }));
  }

  open(model: string, effort: string): ProviderSession {
    return new ClaudeSession(() => this.connect(), this.tools, model, effort as Effort, this.keys?.missing);
  }

  private connect(): Anthropic {
    if (!this.keys) return (this.client ??= new Anthropic());
    const key = this.keys.key();
    if (!key) throw new ProviderError(this.keys.missing);
    if (!this.client || this.clientKey !== key) {
      // the address too, or the SDK takes it from the environment
      this.client = new Anthropic({ apiKey: key, baseURL: "https://api.anthropic.com" });
      this.clientKey = key;
    }
    return this.client;
  }
}

class ClaudeSession implements TurnSession {
  readonly kind = "turns" as const;
  readonly who = "Claude";
  readonly autoContinue = 0;
  private readonly fallback: { betas: string[]; fallbacks: "default" } | object;

  constructor(
    private readonly client: () => Anthropic,
    private readonly tools: BetaTool[],
    private readonly model: string,
    private readonly effort: Effort,
    /** what to say when the credentials are refused */
    private readonly refused?: string,
  ) {
    this.fallback = FALLBACK_MODELS.has(model) ? { betas: [FALLBACK_BETA], fallbacks: "default" as const } : {};
  }

  async turn(req: TurnRequest, on: TurnEvents): Promise<Turn> {
    const stream = this.client().beta.messages.stream(
      {
        model: this.model,
        max_tokens: MAX_TOKENS,
        system: req.system,
        thinking: { type: "adaptive", display: "summarized" },
        output_config: { effort: this.effort },
        cache_control: { type: "ephemeral" },
        tools: this.tools,
        messages: req.messages,
        ...this.fallback,
      },
      { signal: req.signal },
    );
    stream.on("streamEvent", (event, snapshot) => {
      if (event.type === "content_block_start") {
        on.blockStart(event.content_block as { type: string; id?: string; name?: string });
      } else if (event.type === "content_block_stop") {
        const block = snapshot.content[event.index];
        if (block) on.blockDone(block as { type: string; id?: string; input?: unknown });
      }
    });
    stream.on("thinking", (delta) => on.thinking(delta));
    stream.on("text", (delta) => on.text(delta));
    stream.on("inputJson", (_delta, snapshot) => on.inputSnapshot(snapshot));

    const message = await stream.finalMessage().catch((err: unknown) => rethrowKnown(err, this.refused));
    if (message.model && message.model !== this.model) on.note(`This turn was answered by ${message.model}.`);
    return {
      content: message.content as BetaContentBlockParam[],
      stopReason: message.stop_reason,
      explanation: message.stop_details?.explanation ?? undefined,
      usage: usageOf(message.usage),
    };
  }

  async critique(req: CritiqueTurnRequest): Promise<{ text: string | null; usage: Partial<TokenUsage> }> {
    const effort = CLAUDE_EFFORTS.indexOf(this.effort) > CLAUDE_EFFORTS.indexOf(CRITIQUE_MAX_EFFORT) ? CRITIQUE_MAX_EFFORT : this.effort;
    const msg = await this.client().beta.messages
      .create(
        {
          model: this.model,
          max_tokens: CRITIQUE_MAX_TOKENS,
          system: req.system,
          thinking: { type: "adaptive" },
          output_config: { effort: effort as Effort },
          messages: [
            {
              role: "user",
              content: [
                ...(req.reference
                  ? [{ type: "image" as const, source: { type: "base64" as const, media_type: req.reference.mediaType as ImageMediaType, data: req.reference.data } }]
                  : []),
                { type: "image", source: { type: "base64", media_type: req.image.mediaType as ImageMediaType, data: req.image.data } },
                { type: "text", text: req.text },
              ],
            },
          ],
          ...this.fallback,
        },
        { signal: req.signal },
      )
      .catch((err: unknown) => rethrowKnown(err, this.refused));
    const usage = usageOf(msg.usage);
    return { text: msg.stop_reason === "refusal" ? null : replyText(msg.content), usage };
  }
}

type ImageMediaType = "image/png" | "image/webp" | "image/jpeg";

function usageOf(u: { input_tokens?: number | null; output_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }): Partial<TokenUsage> {
  return { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 };
}

/**
 * Turn API errors into ProviderErrors that say whether asking again may work: it may after a
 * rate limit, a server error, or a connection or stream that broke (those have no status).
 */
function rethrowKnown(err: unknown, refused = "Claude could not be reached: no valid credentials. Run `ant auth login` (or set ANTHROPIC_API_KEY) in a terminal, restart Easel, and try again."): never {
  if (err instanceof Anthropic.APIUserAbortError) throw err;
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError || err instanceof Anthropic.CredentialsError) {
    throw new ProviderError(refused);
  }
  if (err instanceof Anthropic.APIError) {
    const status = err.status as number | undefined;
    const retryable = status === undefined || status === 408 || status === 409 || status === 429 || status >= 500;
    const wait = Number(err.headers?.get("retry-after"));
    const what = status === undefined ? "The connection to the Claude API broke" : `The Claude API returned an error (${status})`;
    throw new ProviderError(`${what}: ${err.message}`, retryable, wait > 0 ? Math.min(wait, 120) * 1000 : undefined);
  }
  throw err;
}
