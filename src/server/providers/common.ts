// What every model backend gives the runner, and the helpers they share.
//
// The runner keeps one Anthropic-shaped history for every model (BetaMessageParam[]). A
// provider turns that history into its own wire format, streams one turn back, and reports
// what happened through TurnEvents. Retrying, the studio log and live ink are the runner's
// job, so a provider only has to speak its API.

import type { BetaContentBlockParam, BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { ModelChoice, ProviderId, ProviderInfo, TokenUsage } from "../../shared/protocol.js";
import { chooseEffort } from "../../shared/effort.js";
import { TOOLS } from "../tools.js";
import { jsonSchema } from "../validate.js";
import type { VisionImage } from "../vision.js";

export type { ProviderId };

/** A complete tool call, as backends that send calls whole report them. */
export interface ToolCallBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
}

/** What one turn produced, whichever backend answered it. */
export interface Turn {
  content: BetaContentBlockParam[];
  /** end_turn, tool_use, max_tokens, refusal, … */
  stopReason: string | null;
  /** why the model declined, if it said */
  explanation?: string;
  usage: Partial<TokenUsage>;
}

/** How a provider reports a turn while it streams in. */
export interface TurnEvents {
  thinking(delta: string): void;
  text(delta: string): void;
  /** A content block began. Backends that send tool calls whole call blockStart, then blockDone. */
  blockStart(block: { type: string; id?: string; name?: string }): void;
  /** A content block is complete; for a tool call, its input is final. */
  blockDone(block: { type: string; id?: string; input?: unknown }): void;
  /** The partial input of the current tool call grew (streaming backends only). */
  inputSnapshot(snapshot: unknown): void;
  /** Something the person watching should know, e.g. which model actually answered. */
  note(text: string): void;
}

export interface TurnRequest {
  system: string;
  messages: BetaMessageParam[];
  signal: AbortSignal;
}

export interface CritiqueTurnRequest {
  system: string;
  text: string;
  image: VisionImage;
  reference?: VisionImage;
  signal: AbortSignal;
}

/**
 * One drawing's conversation with one model, a turn at a time: the runner sends the
 * history, runs the tool calls that come back, and asks again. Holds whatever the backend
 * must remember between turns.
 */
export interface TurnSession {
  readonly kind: "turns";
  /** "Claude", or the model's name, for messages in the studio log */
  readonly who: string;
  /** Times a model that stops without a tool call, or runs past its output limit, is sent back to the paper. */
  readonly autoContinue: number;
  turn(req: TurnRequest, on: TurnEvents): Promise<Turn>;
  /** A fresh-eyes review of the finished canvas, without the drawing's history. */
  critique(req: CritiqueTurnRequest): Promise<{ text: string | null; usage: Partial<TokenUsage> }>;
}

/** Where an agent reaches Easel's tools: the local Streamable HTTP MCP endpoint and its bearer token. */
export interface ToolEndpoint {
  url: string;
  token: string;
}

export interface AgentRunRequest {
  /** what to say to the agent this time: the drawing request, the person's messages, or "continue" */
  message: string;
  system: string;
  tools: ToolEndpoint;
  reference?: VisionImage;
  signal: AbortSignal;
}

/** How an agent reports a run while it works. Its tool calls arrive through MCP, not here. */
export interface AgentEvents {
  thinking(delta: string): void;
  text(delta: string): void;
  /** the agent called a tool (the name may carry a server prefix) */
  toolUse(name: string): void;
  /** a problem the agent reported but kept going after */
  error(message: string): void;
  usage(u: Partial<TokenUsage>): void;
}

/**
 * A drawing driven by an agent that runs its own loop, such as a coding CLI, calling
 * Easel's tools over MCP. The runner starts it with the request, then again with each of
 * the person's messages.
 */
export interface AgentSession {
  readonly kind: "agent";
  readonly who: string;
  /** whether a later run carries on the same conversation (so "continue" makes sense) */
  readonly resumable: boolean;
  /** Run the agent until it stops. Returns an error message for the person if it failed. */
  run(req: AgentRunRequest, on: AgentEvents): Promise<{ error?: string }>;
}

export type ProviderSession = TurnSession | AgentSession;

export interface Provider {
  readonly id: ProviderId;
  readonly efforts: readonly string[];
  /** The effort used when neither the request nor the configured default fits this provider. */
  readonly defaultEffort: string;
  /** Whether a model id belongs to this provider. */
  owns(model: string): boolean;
  /** Normalize a legacy or effort-suffixed model ID into its canonical base model and effort. */
  normalize?(model: string, effort?: string): { model: string; effort?: string };
  /** Effort levels for a specific model, when they differ from the provider's list. */
  effortsFor?(model: string): readonly string[] | undefined;
  /** Look for newly available models. Called whenever a viewer connects; a Lookout keeps it from piling up. */
  refresh?(): Promise<void>;
  /** How the viewer's start form should present this provider. Until it has looked, it gives no setup hint. */
  info(): ProviderInfo;
  /** The models the viewer offers. `defaultModel` is listed even if discovery did not find it. */
  models(defaultModel: string): ModelChoice[];
  open(model: string, effort: string): ProviderSession;
}

/** A failure a provider understands. Anything else thrown from a turn is treated as a dropped stream. */
export class ProviderError extends Error {
  constructor(
    message: string,
    /** True when asking again may well work (rate limit, server error, broken stream). */
    readonly retryable = false,
    /** Optional delay requested by the server (e.g. HTTP Retry-After) before retrying. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

/** The service turned the API key down. */
export class KeyRefusedError extends ProviderError {}

/** For a user's key, say what they can do about it. What the service said is for whoever set up this computer. */
export function explainRefusal(err: unknown, keys: Pick<KeySource, "missing"> | undefined): never {
  throw err instanceof KeyRefusedError && keys ? new ProviderError(keys.missing) : err;
}

/**
 * Where a provider gets its API key when it isn't this computer's own: on a hosted Easel every
 * user brings a key. It is asked for each time it is needed, so an unlinked key stops working at
 * once. A provider that is given a source never looks at the environment.
 */
export interface KeySource {
  key(): string | null;
  /** what the start form says while there is no key (HTML, like every setup hint) */
  hint: string;
  /** what the studio log says when a turn can't be asked for without one, or the key is refused */
  missing: string;
}

/** How long after a look at a backend there is no point in looking again. */
const JUST_LOOKED_MS = 5000;

/**
 * Looks for a provider's models without making anyone wait: finding out can take seconds (CLIs
 * have to start), so it happens in the background, one look at a time. Until the first one is
 * over, `done` is false and what the provider says about itself is only an assumption.
 */
export class Lookout {
  done = false;
  private looking: Promise<void> | null = null;
  private lookedAt = 0;
  /** what the look under way finds is out of date already */
  private stale = false;

  constructor(private readonly look: () => Promise<void>) {}

  /** Look again, unless a look is under way or has only just finished. */
  refresh(): Promise<void> {
    if (this.looking) return this.looking;
    if (this.done && Date.now() - this.lookedAt < JUST_LOOKED_MS) return Promise.resolve();
    this.looking = this.lookUntilFresh().then(() => {
      this.done = true;
      this.lookedAt = Date.now();
      this.looking = null;
    });
    return this.looking;
  }

  private async lookUntilFresh(): Promise<void> {
    do {
      this.stale = false;
      await this.look().catch((err: unknown) => console.error("[easel] looking for models failed:", err));
    } while (this.stale);
  }

  /** What was found no longer counts (the key has changed), so the next refresh really looks, and a look under way starts over. */
  forget(): void {
    this.done = false;
    this.stale = true;
  }

  /** Wait for the first look, so a drawing started right away still gets settings its model takes. */
  ready(): Promise<void> {
    return this.done ? Promise.resolve() : this.refresh();
  }
}

/** The tool definitions in a neutral shape (name, description, JSON Schema) for providers to wrap. */
export function toolSpecs(): { name: string; description: string; parameters: Record<string, unknown> }[] {
  return TOOLS.map((t) => ({ name: t.name, description: t.description, parameters: jsonSchema(t.schema) }));
}

/** A stored message's content as a list of blocks. */
export function messageBlocks(m: BetaMessageParam): BetaContentBlockParam[] {
  return typeof m.content === "string" ? [{ type: "text", text: m.content }] : ((m.content ?? []) as BetaContentBlockParam[]);
}

/** The text blocks of a reply joined together, or null if there are none. */
export function replyText(content: readonly { type: string; text?: string }[]): string | null {
  return content.flatMap((b) => (b.type === "text" && b.text ? [b.text] : [])).join("\n").trim() || null;
}

/** The lines of a streamed HTTP body (SSE and NDJSON alike), without their line endings. */
export async function* streamLines(body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      yield trimCr(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  }
  buf += decoder.decode();
  if (buf) yield trimCr(buf);
}

const trimCr = (line: string) => (line.endsWith("\r") ? line.slice(0, -1) : line);

/** Pick `wanted` (or nearest lower ordered effort) if compatible, else `fallback`, else the provider's default. */
export function pickEffort(p: Pick<Provider, "efforts" | "defaultEffort">, wanted: string | undefined, fallback?: string): string {
  return chooseEffort(p.efforts, p.defaultEffort, wanted, fallback);
}
