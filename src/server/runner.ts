// The built-in runner: a streaming agent loop whose only tools are Easel's. Each model
// backend lives in providers/; the runner owns the conversation, retries, the studio log
// and live ink, whichever backend answers.
//
// History is append-only: earlier messages are never edited, which keeps the prompt
// cache valid and the conversation's thinking blocks usable. (A provider may send a
// trimmed copy, as Ollama does to fit a small context.) The person's nudges ride along
// at the end of tool results, or start a new turn when the artist is idle.

import type {
  BetaContentBlockParam,
  BetaMessageParam,
  BetaToolResultBlockParam,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { RunnerChoices } from "../shared/protocol.js";
import { LiveInk } from "./live-ink.js";
import type { PenDriver } from "./pen.js";
import { artistBriefing, CRITIC_BRIEFING, critiqueRequest } from "./prompts.js";
import { ProviderError, type Turn, type TurnEvents } from "./providers/common.js";
import type { Providers, ProviderSession } from "./providers/index.js";
import { StoppedError, type Studio } from "./studio.js";
import { runTool, type CritiqueRequest, type ToolEnv, type ToolResult } from "./tools.js";

const MAX_STREAM_RETRIES = 2;

export interface RunnerConfig {
  /** used when a drawing asks for no model, or one no provider serves */
  model: string;
  effort: string;
  maxTurns: number;
  liveInk: boolean;
}

export class Runner {
  private messages: BetaMessageParam[] = [];
  private pending: BetaContentBlockParam[] = [];
  private running = false;
  private abort: AbortController | null = null;
  private live: LiveInk;
  private active = false;
  /** turns in a row that the session sent the artist back to the paper */
  private idleTurns = 0;
  private prompt = "";
  private session: ProviderSession | null = null;
  model: string;
  effort: string;

  constructor(
    private readonly studio: Studio,
    pen: PenDriver,
    private readonly env: ToolEnv,
    private readonly providers: Providers,
    private readonly cfg: RunnerConfig,
  ) {
    this.model = cfg.model;
    this.effort = cfg.effort;
    this.live = new LiveInk(studio, pen);
    if (cfg.liveInk) env.claimLiveInk = (id) => this.live.claim(id);
    env.critic = (req) => this.critique(req);
  }

  /** Ask the providers which models are available. Cheap; called whenever a viewer connects. */
  refreshModels(): Promise<void> {
    return this.providers.refresh();
  }

  /** The models and settings the viewer's start form offers. */
  choices(): RunnerChoices {
    return this.providers.choices(this.cfg.model, this.cfg.effort);
  }

  /**
   * The review before signing: the same model looks at the canvas with fresh eyes, without
   * the drawing's history, and lists what to fix. Returns null if it has nothing to say.
   */
  async critique(req: CritiqueRequest): Promise<string | null> {
    if (!this.session) return null;
    const st = this.studio;
    this.abort = new AbortController();
    const res = await this.session.critique({
      system: CRITIC_BRIEFING,
      text: critiqueRequest({ prompt: this.prompt, title: req.title, statement: req.statement, width: st.width, height: st.height }),
      image: req.image,
      signal: this.abort.signal,
    });
    st.addTokens(res.usage);
    return res.text;
  }

  /** The model and effort a drawing asking for these would get. */
  resolve(model?: string, effort?: string): { model: string; effort: string } {
    const m = this.providers.resolveModel(model, this.cfg.model);
    return { model: m, effort: this.providers.resolveEffort(m, effort, this.cfg.effort) };
  }

  /** Begin a new drawing. The studio must already be reset for it. */
  begin(prompt: string, model?: string, effort?: string): void {
    this.halt();
    ({ model: this.model, effort: this.effort } = this.resolve(model, effort));
    this.session = this.providers.for(this.model)!.open(this.model, this.effort);
    this.messages = [];
    this.idleTurns = 0;
    this.prompt = prompt;
    this.pending = [
      {
        type: "text",
        text: `Please draw: ${prompt}\n\nYour sheet is ${this.studio.width}×${this.studio.height} px on ${this.studio.paper} paper, and it is blank.`,
      },
    ];
    this.active = true;
    this.studio.setStatus({ model: this.model, state: "thinking" });
    void this.loop();
  }

  /** A message from the person watching. */
  nudge(text: string): void {
    this.studio.nudge(text);
    if (this.active && !this.running && !this.studio.stopped) void this.loop();
  }

  /** Carry on after the person pressed stop and then resume. */
  resume(): void {
    if (this.active || !this.messages.length) return;
    this.active = true;
    void this.loop();
  }

  /** Stop drawing now (the person pressed stop). */
  halt(): void {
    this.active = false;
    this.abort?.abort();
  }

  private get who(): string {
    return this.session?.who ?? this.model;
  }

  private async loop(): Promise<void> {
    if (this.running || !this.session) return;
    this.running = true;
    const st = this.studio;
    const session = this.session;
    try {
      while (this.active) {
        await st.waitWhilePaused();
        for (const n of st.takeNudges()) this.pending.push({ type: "text", text: `Message from the person watching: ${n}` });
        if (this.pending.length) {
          this.messages.push({ role: "user", content: this.pending });
          this.pending = [];
        }
        if (this.messages[this.messages.length - 1]?.role !== "user") break;
        if (st.status.turn >= this.cfg.maxTurns + 3) {
          st.addFeed("error", `Stopped after ${st.status.turn} turns, the limit for one session.`);
          st.setStatus({ state: "stopped" });
          break;
        }

        st.setStatus({ state: "thinking", turn: st.status.turn + 1 });
        const message = await this.request(session);
        if (!message) break;
        this.messages.push({ role: "assistant", content: message.content });

        if (message.stopReason === "refusal") {
          const undone = await this.live.rollback();
          const why = message.explanation ? `: ${message.explanation}` : "";
          st.addFeed("error", `${this.who} declined to continue${why}.${undone ? ` Took back ${undone} strokes from that turn.` : ""}`);
          st.setStatus({ state: "waiting" });
          // a refused turn cannot be continued as is; the person can start over or nudge
          this.messages.pop();
          break;
        }

        const toolUses = message.content.filter((b) => b.type === "tool_use");
        const canAutoContinue = this.idleTurns < session.autoContinue;
        if (message.stopReason === "max_tokens" && !toolUses.length && canAutoContinue) {
          // a local model ran away (usually a tool call that never closed): drop it and ask again
          this.idleTurns++;
          this.messages.pop();
          await this.live.rollback();
          st.addFeed("system", `${this.who}'s reply ran past the output limit and was dropped; asking for a shorter one.`);
          this.retryWithHint("Your last reply ran too long and was cut off. Keep each draw call short: a few strokes with 2–15 points each.");
          continue;
        }
        if (message.stopReason === "max_tokens") {
          await this.live.rollback();
          if (toolUses.length) {
            st.addFeed("error", `${this.who} ran out of output space in the middle of a tool call. Send a message to let it try again.`);
            this.messages.pop();
            st.setStatus({ state: "waiting" });
            break;
          }
        }

        if (!toolUses.length) {
          if (st.nudges.length) continue;
          // small local models often stop to talk; send them back to the paper a couple of times
          if (canAutoContinue) {
            this.idleTurns++;
            this.pending.push({ type: "text", text: "Keep drawing: make your next marks with the tools (draw, fill, look...). When the picture is complete, call finish with a title." });
            continue;
          }
          const why = message.stopReason === "max_tokens" ? " It ran out of output space before calling a tool." : "";
          st.addFeed("system", `${this.who} has stopped and is waiting.${why} Send a message to continue.`);
          st.setStatus({ state: "waiting" });
          break;
        }
        this.idleTurns = 0;

        const results: BetaToolResultBlockParam[] = [];
        let finished = false;
        for (const tu of toolUses) {
          if (tu.type !== "tool_use") continue;
          const r = await runTool(tu.name, tu.input, this.env, tu.id);
          results.push(toResultBlock(tu.id, r));
          if (r.finished) finished = true;
        }
        await this.live.rollback(); // anything live ink queued that no tool call claimed
        this.pending.push(...results);
        if (st.status.turn === this.cfg.maxTurns) {
          this.pending.push({ type: "text", text: "You have used your turns for this session. Finish the piece now and call finish." });
        }
        if (finished) {
          st.setStatus({ state: "done" });
          break; // the results stay pending, so a later nudge continues the conversation
        }
        if (st.stopped) break;
      }
    } catch (err) {
      if (err instanceof StoppedError || st.stopped) {
        await this.live.rollback().catch(() => 0);
      } else {
        console.error("[easel] runner failed:", err);
        st.addFeed("error", `The runner failed: ${(err as Error).message}`);
        st.setStatus({ state: "error" });
      }
    } finally {
      this.running = false;
    }
  }

  /** Re-send the last user message with a hint added, in place of the reply that was dropped. */
  private retryWithHint(text: string): void {
    const hint = { type: "text" as const, text };
    const last = this.messages[this.messages.length - 1];
    if (last?.role === "user" && Array.isArray(last.content)) {
      this.messages.pop();
      this.pending = [...(last.content as BetaContentBlockParam[]), hint, ...this.pending];
    } else this.pending.push(hint);
  }

  /** One streamed turn, retried when the stream breaks. Returns null if it was aborted or failed for good. */
  private async request(session: ProviderSession): Promise<Turn | null> {
    const st = this.studio;
    const system = artistBriefing(st.width, st.height, "runner");
    for (let attempt = 0; ; attempt++) {
      this.abort = new AbortController();
      const signal = this.abort.signal;
      this.live.beginMessage();
      try {
        const turn = await session.turn({ system, messages: this.messages, signal }, this.turnEvents());
        st.addTokens(turn.usage);
        return turn;
      } catch (err) {
        await this.live.rollback().catch(() => 0);
        if (st.stopped || !this.active || signal.aborted) return null;
        // anything that isn't a ProviderError is a dropped connection or a broken stream: ask again
        const retryable = !(err instanceof ProviderError) || err.retryable;
        if (!retryable || attempt >= MAX_STREAM_RETRIES) {
          st.addFeed("error", err instanceof ProviderError ? err.message : `Lost the stream from ${this.who}: ${(err as Error).message}`);
          st.setStatus({ state: "error" });
          return null;
        }
        st.addFeed("system", `That reply failed (${(err as Error).message}); asking again.`);
      }
    }
  }

  /** Streams a turn into the studio log, the status line and live ink. */
  private turnEvents(): TurnEvents {
    const st = this.studio;
    const liveInk = this.cfg.liveInk;
    let feedId: number | null = null;
    let feedKind: "thinking" | "say" | null = null;
    const write = (kind: "thinking" | "say", text: string) => {
      if (!text) return;
      if (feedId === null || feedKind !== kind) {
        feedId = st.addFeed(kind, text);
        feedKind = kind;
      } else st.appendFeed(feedId, text);
    };
    return {
      thinking: (d) => write("thinking", d),
      text: (d) => write("say", d),
      blockStart: (block) => {
        feedId = null;
        if (block.type === "tool_use") st.setStatus({ state: block.name?.startsWith("look") ? "looking" : "drawing" });
        if (liveInk) this.live.blockStart(block);
      },
      blockDone: (block) => {
        if (liveInk) this.live.blockDone(block);
      },
      inputSnapshot: (snapshot) => {
        if (liveInk) this.live.inputSnapshot(snapshot);
      },
      note: (text) => st.addFeed("system", text),
    };
  }
}

function toResultBlock(id: string, r: ToolResult): BetaToolResultBlockParam {
  return {
    type: "tool_result",
    tool_use_id: id,
    is_error: r.isError || undefined,
    content: r.content.map((c) =>
      c.type === "text"
        ? { type: "text" as const, text: c.text }
        : {
            type: "image" as const,
            source: { type: "base64" as const, media_type: c.mediaType as "image/png" | "image/webp" | "image/jpeg", data: c.data },
          },
    ),
  };
}
