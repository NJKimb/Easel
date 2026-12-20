// The built-in runner: a streaming agent loop whose only tools are Easel's. Each model
// backend lives in providers/; the runner owns the conversation, retries, the studio log
// and live ink, whichever backend answers.
//
// Most backends answer a turn at a time (turnLoop). Agent backends, such as the Google AI
// Pro CLIs, run their own loop and call Easel's tools over the local MCP endpoint; for
// those the runner only starts them and passes on the person's messages (agentLoop).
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
import { ProviderError, type AgentEvents, type Turn, type TurnEvents } from "./providers/common.js";
import type { AgentSession, Providers, ProviderSession, ToolEndpoint, TurnSession } from "./providers/index.js";
import { StoppedError, type Studio } from "./studio.js";
import { runTool, type CritiqueRequest, type ToolEnv, type ToolResult } from "./tools.js";
import type { VisionImage } from "./vision.js";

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
  private reference: VisionImage | null = null;
  private session: ProviderSession | null = null;
  /** where agent backends reach Easel's tools */
  private toolEndpoint: ToolEndpoint | null = null;
  /** agent sessions: whether the agent has been given the request, and whether it signed the piece */
  private agentStarted = false;
  private agentFinished = false;
  /** turn sessions: whether the artist already called finish successfully */
  private turnFinished = false;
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
    studio.on((e) => {
      if (e.type === "finished") this.agentFinished = true;
    });
  }

  /** Where agent backends (which call Easel's tools over MCP) find the tools. */
  setToolEndpoint(endpoint: ToolEndpoint): void {
    this.toolEndpoint = endpoint;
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
    // agents review their own work: the finish tool asks them to look once more
    if (this.session?.kind !== "turns") return null;
    const st = this.studio;
    const reference = req.reference ?? this.reference ?? undefined;
    this.abort = new AbortController();
    const res = await this.session.critique({
      system: CRITIC_BRIEFING,
      text: critiqueRequest({
        prompt: this.prompt,
        title: req.title,
        statement: req.statement,
        width: st.width,
        height: st.height,
        hasReference: Boolean(reference),
      }),
      image: req.image,
      reference,
      signal: this.abort.signal,
    });
    st.addTokens(res.usage);
    return res.text;
  }

  /** The model and effort a drawing asking for these would get. */
  resolve(model?: string, effort?: string): { model: string; effort: string } {
    return this.providers.normalize(model, effort, this.cfg.model, this.cfg.effort);
  }

  /** Begin a new drawing. The studio must already be reset for it. */
  begin(prompt: string, model?: string, effort?: string, reference?: VisionImage | null): void {
    this.halt();
    ({ model: this.model, effort: this.effort } = this.resolve(model, effort));
    this.session = this.providers.for(this.model)!.open(this.model, this.effort);
    this.messages = [];
    this.idleTurns = 0;
    this.agentStarted = false;
    this.agentFinished = false;
    this.turnFinished = false;
    this.prompt = prompt;
    this.reference = reference ?? null;
    this.studio.setReference(this.reference);
    this.pending = [];
    if (this.reference) {
      this.pending.push({
        type: "image",
        source: {
          type: "base64",
          media_type: this.reference.mediaType as "image/png" | "image/webp" | "image/jpeg",
          data: this.reference.data,
        },
      });
    }
    const refNote = this.reference
      ? `\n\nA reference image (${this.reference.width}×${this.reference.height} px) is attached above. You can view it again anytime with look_reference.`
      : "";
    this.pending.push({
      type: "text",
      text: `Please draw: ${prompt}${refNote}\n\nYour sheet is ${this.studio.width}×${this.studio.height} px on ${this.studio.paper} paper, and it is blank.`,
    });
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
    if (this.active || !this.session || (this.session.kind === "turns" && !this.messages.length)) return;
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
    try {
      if (this.session.kind === "turns") await this.turnLoop(this.session);
      else await this.agentLoop(this.session);
    } finally {
      this.running = false;
    }
  }

  private async turnLoop(session: TurnSession): Promise<void> {
    const st = this.studio;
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
        const canAutoContinue = !this.turnFinished && this.idleTurns < session.autoContinue;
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
          this.turnFinished = true;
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
    }
  }

  /** An agent draws on its own; start it, then wake it again for each of the person's messages. */
  private async agentLoop(session: AgentSession): Promise<void> {
    const st = this.studio;
    if (!this.toolEndpoint) {
      st.addFeed("error", "The local MCP endpoint is not ready for CLI drawing.");
      st.setStatus({ state: "error" });
      return;
    }
    const system = `${artistBriefing(st.width, st.height, "runner")}\n\nUse ONLY the easel MCP tools. Never run shell commands, write code, or read/write files.`;
    try {
      while (this.active) {
        await st.waitWhilePaused();
        const nudges = st.takeNudges().map((n) => `Message from the person watching: ${n}`);
        let message: string;
        let runReference: VisionImage | undefined;
        if (!this.agentStarted) {
          this.agentStarted = true;
          runReference = this.reference ?? undefined;
          const refNote = this.reference
            ? `A reference image (${this.reference.width}×${this.reference.height} px) has been provided. Call look_reference (or inspect the attached image) before you begin drawing, and refer back to it as needed.`
            : "";
          message = [
            `Please draw: ${this.prompt}`,
            ...(refNote ? ["", refNote] : []),
            "",
            `Your sheet is ${st.width}×${st.height} px on ${st.paper} paper, and it is blank.`,
            "Make every mark strictly using the easel MCP tools (look, look_closer, look_reference, measure, preview, draw, fill, undo, clear_layer, set_paper, finish). Do not use shell, file, or code tools. When the drawing is complete, call finish with a title.",
            ...nudges.map((n) => `\n${n}`),
          ].join("\n");
        } else if (nudges.length) {
          message = nudges.join("\n");
        } else if (session.resumable && !this.agentFinished) {
          message = "Continue the drawing using the easel MCP tools, and call finish when complete.";
        } else break;

        this.abort = new AbortController();
        st.setStatus({ state: "thinking" });
        const outcome = await session.run({ message, system, tools: this.toolEndpoint, reference: runReference, signal: this.abort.signal }, this.agentEvents());
        if (st.stopped || !this.active) break;
        if (outcome.error) {
          st.addFeed("error", outcome.error);
          st.setStatus({ state: "error" });
          break;
        }
        if (this.agentFinished) {
          st.setStatus({ state: "done" });
          break;
        }
        if (st.nudges.length) continue;
        st.addFeed("system", `${this.who} has finished its turn and is waiting. Send a message to continue.`);
        st.setStatus({ state: "waiting" });
        break;
      }
    } catch (err) {
      if (!(err instanceof StoppedError || st.stopped || (err as Error).name === "AbortError")) {
        console.error(`[easel] ${this.who} failed:`, err);
        st.addFeed("error", `The ${this.who} runner failed: ${(err as Error).message}`);
        st.setStatus({ state: "error" });
      }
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
  private async request(session: TurnSession): Promise<Turn | null> {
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
        const delayMs = err instanceof ProviderError && err.retryAfterMs ? err.retryAfterMs : 1000 * (attempt + 1);
        st.addFeed("system", `That reply failed (${(err as Error).message}); asking again.`);
        await sleepAbortable(delayMs, signal);
        if (st.stopped || !this.active || signal.aborted) return null;
      }
    }
  }

  /** Streams a turn into the studio log, the status line and live ink. */
  private turnEvents(): TurnEvents {
    const st = this.studio;
    const liveInk = this.cfg.liveInk;
    const feed = this.feedWriter();
    return {
      thinking: feed.thinking,
      text: feed.text,
      blockStart: (block) => {
        feed.next();
        if (block.type === "tool_use") this.showToolUse(block.name ?? "");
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

  /** Streams an agent's run into the studio log and the status line. */
  private agentEvents(): AgentEvents {
    const st = this.studio;
    const feed = this.feedWriter();
    return {
      thinking: feed.thinking,
      text: feed.text,
      toolUse: (name) => {
        feed.next();
        this.showToolUse(name);
      },
      error: (msg) => st.addFeed("error", `${this.who}: ${msg}`),
      usage: (u) => st.addTokens(u),
    };
  }

  /** Writes streamed thinking and speech into the log, one item per run of the same kind. */
  private feedWriter() {
    const st = this.studio;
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
      thinking: (d: string) => write("thinking", d),
      text: (d: string) => write("say", d),
      /** start a new log item for whatever comes next */
      next: () => {
        feedId = null;
      },
    };
  }

  /** Show on the status line what a tool call is doing. Agents' tool names may carry a server prefix. */
  private showToolUse(name: string): void {
    this.studio.setStatus({ state: name.includes("look") ? "looking" : "drawing" });
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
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
