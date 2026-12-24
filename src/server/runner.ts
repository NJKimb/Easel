// The built-in runner: a streaming agent loop whose only tools are Easel's. Each model
// backend lives in providers/; the runner owns the conversation, retries, the studio log
// and live ink, whichever backend answers.
//
// History is append-only: earlier messages are never edited, which keeps the prompt
// cache valid and the conversation's thinking blocks usable. The person's nudges ride along at the end
// of tool results, or start a new turn when the artist is idle.

import type {
  BetaContentBlockParam,
  BetaMessageParam,
  BetaToolResultBlockParam,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { RunnerChoices } from "../shared/protocol.js";
import { LiveInk } from "./live-ink.js";
import type { PenDriver } from "./pen.js";
import { artistBriefing, CRITIC_BRIEFING, critiqueRequest } from "./prompts.js";
import { ProviderError, type Turn, type TurnEvents, type TurnSession } from "./providers/common.js";
import type { Providers } from "./providers/index.js";
import { StoppedError, type Studio } from "./studio.js";
import { runTool, type CritiqueRequest, type ToolEnv, type ToolResult } from "./tools.js";
import type { VisionImage } from "./vision.js";

/** How often a turn that failed is asked for again, and how long to wait before each: 1, 3, 9, then 27 seconds. */
const MAX_RETRIES = 4;
const retryDelay = (attempt: number) => 1000 * 3 ** attempt;

/** What the artist hears when its turns run out, and how much longer it may take to round off the piece. */
const FINISH_NOW = "You have used your turns for this session. Finish the piece now and call finish.";
const EXTRA_TURNS = 3;

/** The answer to a call that was still to come when the artist was stopped. */
const NOT_RUN: ToolResult = { content: [{ type: "text", text: "Not done: you were stopped before this." }], isError: true };

const CARRY_ON =
  "The person watching had stopped you and now lets you carry on. Your last reply may have been cut off halfway, so call look first to see where the drawing stands, then go on.";

export interface RunnerConfig {
  /** used when a drawing asks for no model, or one no provider serves */
  model: string;
  effort: string;
  maxTurns: number;
  liveInk: boolean;
}

/** What a drawing starts from. */
export interface DrawingRequest {
  prompt: string;
  model?: string;
  effort?: string;
  reference?: VisionImage | null;
  /** the sheet already holds a drawing to carry on with */
  onSheet?: { title: string | null; prompt: string | null } | null;
}

/**
 * One drawing's conversation. Each drawing has its own, and a loop only ever works on the
 * one it was started for, so a loop still winding down can't write into the next drawing.
 */
interface Drawing {
  readonly prompt: string;
  readonly reference: VisionImage | null;
  readonly onSheet: DrawingRequest["onSheet"];
  readonly session: TurnSession;
  readonly live: LiveInk;
  messages: BetaMessageParam[];
  pending: BetaContentBlockParam[];
  /** turns in a row that the session sent the artist back to the paper */
  idleTurns: number;
  /** whether the artist signed the piece */
  finished: boolean;
  /** whether there is something left to do: it isn't signed yet, or the person has asked for more since */
  open: boolean;
  /** the loop at work on it, if any */
  loop: Loop | null;
}

/** One run of the drawing loop. Halting it is final; carrying on later takes a new one. */
interface Loop {
  readonly abort: AbortController;
  /** settles once it has wound down */
  done: Promise<void>;
}

const halted = (loop: Loop) => loop.abort.signal.aborted;

export class Runner {
  private drawing: Drawing | null = null;
  model: string;
  effort: string;

  constructor(
    private readonly studio: Studio,
    private readonly pen: PenDriver,
    private readonly env: ToolEnv,
    private readonly providers: Providers,
    private readonly cfg: RunnerConfig,
  ) {
    this.model = cfg.model;
    this.effort = cfg.effort;
    if (cfg.liveInk) {
      env.claimLiveInk = (id) => this.drawing?.live.claim(id) ?? null;
      env.liveMarks = (id) => this.drawing?.live.landed(id) ?? 0;
    }
    env.critic = (req) => this.critique(req);
    studio.on((e) => {
      if (e.type === "finished" && this.drawing) {
        this.drawing.finished = true;
        this.drawing.open = false;
      }
    });
  }

  /** Ask the providers which models are available, whenever a viewer connects. `heard` is called as the answers come in. */
  refreshModels(heard?: () => void): Promise<void> {
    return this.providers.refresh(heard);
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
    const d = this.drawing;
    if (!d) return null;
    const st = this.studio;
    const { epoch } = st;
    const reference = req.reference ?? d.reference ?? undefined;
    const res = await d.session.critique({
      system: CRITIC_BRIEFING,
      text: critiqueRequest({
        prompt: d.prompt,
        title: req.title,
        statement: req.statement,
        width: st.width,
        height: st.height,
        hasReference: Boolean(reference),
        measured: req.measured,
      }),
      image: req.image,
      reference,
      signal: d.loop?.abort.signal ?? new AbortController().signal,
    });
    if (st.epoch === epoch) st.addTokens(res.usage);
    return res.text;
  }

  /** The model and effort a drawing asking for these would get. */
  resolve(model?: string, effort?: string): { model: string; effort: string } {
    return this.providers.normalize(model, effort, this.cfg.model, this.cfg.effort);
  }

  /** Begin a new drawing. The studio must already have its sheet ready. */
  begin(req: DrawingRequest): void {
    this.halt();
    const st = this.studio;
    ({ model: this.model, effort: this.effort } = this.resolve(req.model, req.effort));
    const reference = req.reference ?? null;
    st.setReference(reference);
    const d: Drawing = {
      prompt: req.prompt,
      reference,
      onSheet: req.onSheet ?? null,
      session: this.providers.for(this.model)!.open(this.model, this.effort),
      live: new LiveInk(st, this.pen),
      messages: [],
      pending: [],
      idleTurns: 0,
      finished: false,
      open: true,
      loop: null,
    };
    if (reference) {
      d.pending.push({
        type: "image",
        source: {
          type: "base64",
          media_type: reference.mediaType as "image/png" | "image/webp" | "image/jpeg",
          data: reference.data,
        },
      });
    }
    const refNote = reference
      ? `\n\nA reference image (${reference.width}×${reference.height} px) is attached above. look_reference shows it again, fitted onto your sheet with rulers, and compare holds your canvas up against it.`
      : "";
    d.pending.push({ type: "text", text: `${this.request(d)}${refNote}\n\n${this.sheetNote(d)}` });
    this.drawing = d;
    st.setStatus({ model: this.model, state: "thinking" });
    this.start(d);
  }

  /** Halt whoever is drawing now, and wait until they have let go. Somebody else may have begun by then. */
  async letGo(): Promise<void> {
    this.halt();
    await this.drawing?.loop?.done;
  }

  /** Send the artist home, unless one is at work: a message or Resume no longer sets anybody to work on that drawing. */
  dismiss(): boolean {
    if (this.drawing?.loop) return false;
    this.drawing = null;
    return true;
  }

  /** What the artist is asked to do. */
  private request(d: Drawing): string {
    return d.onSheet ? `Please carry on with the drawing that is already on your sheet: ${d.prompt}` : `Please draw: ${d.prompt}`;
  }

  /** What the artist finds on the easel. */
  private sheetNote(d: Drawing): string {
    const st = this.studio;
    const sheet = `Your sheet is ${st.width}×${st.height} px on ${st.paper} paper`;
    if (!d.onSheet) return `${sheet}, and it is blank.`;
    const { title, prompt } = d.onSheet;
    const about = [title ? `it was signed "${title}"` : "", prompt ? `the original request was: ${prompt}` : ""].filter(Boolean).join("; ");
    return `${sheet}. It already holds an earlier drawing${about ? ` (${about})` : ""}. Look at it before you make a mark, keep what works, and build on it. The marks that were there when you started can be painted over or erased, but not undone.`;
  }

  /** A message from the person watching. */
  nudge(text: string): void {
    this.studio.nudge(text);
    const d = this.drawing;
    if (d && (!d.loop || halted(d.loop)) && !this.studio.stopped) this.start(d);
  }

  /** Carry on after the person pressed stop and then resume. */
  resume(): void {
    const d = this.drawing;
    if (!d || (d.loop && !halted(d.loop))) return;
    this.start(d, true);
  }

  /** Stop drawing now (the person pressed stop). */
  halt(): void {
    this.drawing?.loop?.abort.abort();
  }

  /** Resolves when nothing is being drawn: the artist signed, stopped to wait, or gave up. */
  async settled(): Promise<void> {
    while (this.drawing?.loop) await this.drawing.loop.done;
  }

  private who(d: Drawing): string {
    return d.session.who;
  }

  /** Put a loop to work on a drawing, once the one before it (if it was just halted) has wound down. */
  private start(d: Drawing, resumed = false): void {
    const before = d.loop?.done;
    const loop: Loop = { abort: new AbortController(), done: Promise.resolve() };
    d.loop = loop;
    loop.done = (async () => {
      try {
        if (before) await before;
        if (halted(loop)) return;
        if (resumed && !this.pickUp(d)) return;
        await this.turnLoop(d, loop);
      } finally {
        if (d.loop === loop) d.loop = null;
      }
    })();
  }

  /** Get going again after a stop. False if there is nothing to do: a signed piece stays signed until the person asks for more. */
  private pickUp(d: Drawing): boolean {
    if (!d.open && !this.studio.nudges.length) {
      this.studio.setStatus({ state: "done" });
      return false;
    }
    d.pending.push({ type: "text", text: CARRY_ON });
    return true;
  }

  /** What the person said since the last time, as the artist gets to hear it. */
  private takeMessages(d: Drawing): string[] {
    const nudges = this.studio.takeNudges();
    if (nudges.length) d.open = true;
    return nudges.map((n) => `Message from the person watching: ${n}`);
  }

  private async turnLoop(d: Drawing, loop: Loop): Promise<void> {
    const st = this.studio;
    try {
      while (!halted(loop)) {
        await st.waitWhilePaused();
        for (const text of this.takeMessages(d)) d.pending.push({ type: "text", text });
        if (d.pending.length) {
          d.messages.push({ role: "user", content: d.pending });
          d.pending = [];
        }
        if (d.messages[d.messages.length - 1]?.role !== "user") break;
        if (st.status.turn >= this.cfg.maxTurns + EXTRA_TURNS) {
          st.addFeed("error", `Stopped after ${st.status.turn} turns, the limit for one session.`);
          st.setStatus({ state: "stopped" });
          break;
        }

        st.setStatus({ state: "thinking", turn: st.status.turn + 1 });
        const message = await this.ask(d, loop);
        if (!message) break;

        if (message.stopReason === "refusal") {
          // a refused turn cannot be continued as is; the person can start over or nudge
          const undone = await d.live.rollback();
          if (halted(loop)) break;
          const why = message.explanation ? `: ${message.explanation.replace(/\.$/, "")}` : "";
          st.addFeed("error", `${this.who(d)} declined to continue${why}.${undone ? ` Took back ${undone} strokes from that turn.` : ""}`);
          st.setStatus({ state: "waiting" });
          break;
        }

        const toolUses = message.content.filter((b) => b.type === "tool_use");
        const canAutoContinue = !d.finished && d.idleTurns < d.session.autoContinue;
        if (message.stopReason === "max_tokens" && !toolUses.length && canAutoContinue) {
          // the model ran away (usually a tool call that never closed): drop it and ask again
          d.idleTurns++;
          await d.live.rollback();
          if (halted(loop)) break;
          st.addFeed("system", `${this.who(d)}'s reply ran past the output limit and was dropped; asking for a shorter one.`);
          this.retryWithHint(d, "Your last reply ran too long and was cut off. Keep each draw call short: a few strokes with 2–15 points each.");
          continue;
        }
        if (message.stopReason === "max_tokens") {
          await d.live.rollback();
          if (halted(loop)) break;
          if (toolUses.length) {
            st.addFeed("error", `${this.who(d)} ran out of output space in the middle of a tool call. Send a message to let it try again.`);
            st.setStatus({ state: "waiting" });
            break;
          }
        }

        // a reply of nothing, or of thoughts only, can't be part of the history: the next request would be refused
        if (message.content.some((b) => b.type !== "thinking" && b.type !== "redacted_thinking")) {
          d.messages.push({ role: "assistant", content: message.content });
        }

        if (!toolUses.length) {
          if (st.nudges.length) continue;
          // some models stop to talk; send them back to the paper
          if (canAutoContinue) {
            d.idleTurns++;
            d.pending.push({ type: "text", text: "Keep drawing: make your next marks with the tools (draw, fill, look...). When the picture is complete, call finish with a title." });
            continue;
          }
          const why = message.stopReason === "max_tokens" ? " It ran out of output space before calling a tool." : "";
          st.addFeed("system", `${this.who(d)} has stopped and is waiting.${why} Send a message to continue.`);
          st.setStatus({ state: "waiting" });
          break;
        }
        d.idleTurns = 0;

        const results: BetaToolResultBlockParam[] = [];
        let finished = false;
        for (const tu of toolUses) {
          if (tu.type !== "tool_use") continue;
          // halted halfway: by now the paper may belong to another drawing, so the rest of the calls are only answered
          const r = halted(loop) ? NOT_RUN : await runTool(tu.name, tu.input, this.env, tu.id);
          results.push(toResultBlock(tu.id, r));
          if (r.finished) finished = true;
        }
        d.pending.push(...results); // before anything else can go wrong: a call without its result spoils the history
        await d.live.rollback(); // anything live ink queued that no tool call claimed
        if (st.stopped || halted(loop)) break;
        if (st.status.turn === this.cfg.maxTurns) d.pending.push({ type: "text", text: FINISH_NOW });
        if (finished && !st.nudges.length) {
          st.setStatus({ state: "done" });
          break; // the results stay pending, so a later nudge continues the conversation
        }
      }
    } catch (err) {
      if (err instanceof StoppedError || st.stopped || halted(loop)) {
        await d.live.rollback().catch(() => 0);
      } else {
        console.error("[easel] runner failed:", err);
        st.addFeed("error", `The runner failed: ${(err as Error).message}`);
        st.setStatus({ state: "error" });
      }
    }
  }

  /** Re-send the last user message with a hint added, in place of the reply that was dropped. */
  private retryWithHint(d: Drawing, text: string): void {
    const hint = { type: "text" as const, text };
    const last = d.messages[d.messages.length - 1];
    if (last?.role === "user" && Array.isArray(last.content)) {
      d.messages.pop();
      d.pending = [...(last.content as BetaContentBlockParam[]), hint, ...d.pending];
    } else d.pending.push(hint);
  }

  /** One streamed turn, retried when the stream breaks. Returns null if it was aborted or failed for good. */
  private async ask(d: Drawing, loop: Loop): Promise<Turn | null> {
    const st = this.studio;
    const system = artistBriefing(st.width, st.height, "runner", Boolean(d.reference));
    const { signal } = loop.abort;
    for (let attempt = 0; ; attempt++) {
      d.live.beginMessage();
      try {
        const turn = await d.session.turn({ system, messages: d.messages, signal }, this.turnEvents(d, loop));
        if (halted(loop)) {
          await d.live.rollback().catch(() => 0);
          return null;
        }
        st.addTokens(turn.usage);
        return turn;
      } catch (err) {
        await d.live.rollback().catch(() => 0);
        if (st.stopped || signal.aborted) return null;
        // anything that isn't a ProviderError is a dropped connection or a broken stream: ask again
        const retryable = !(err instanceof ProviderError) || err.retryable;
        if (!retryable || attempt >= MAX_RETRIES) {
          st.addFeed("error", err instanceof ProviderError ? err.message : `Lost the stream from ${this.who(d)}: ${(err as Error).message}`);
          st.setStatus({ state: "error" });
          return null;
        }
        const delayMs = err instanceof ProviderError && err.retryAfterMs ? err.retryAfterMs : retryDelay(attempt);
        st.addFeed("system", `That reply failed (${(err as Error).message}); asking again.`);
        await sleepAbortable(delayMs, signal);
        if (st.stopped || signal.aborted) return null;
      }
    }
  }

  /** Streams a turn into the studio log, the status line and live ink. */
  private turnEvents(d: Drawing, loop: Loop): TurnEvents {
    const st = this.studio;
    const liveInk = this.cfg.liveInk;
    const feed = this.feedWriter(loop);
    return {
      thinking: feed.thinking,
      text: feed.text,
      blockStart: (block) => {
        if (halted(loop)) return;
        feed.next();
        if (block.type === "tool_use") this.showToolUse(block.name ?? "");
        if (liveInk) d.live.blockStart(block);
      },
      blockDone: (block) => {
        if (liveInk) d.live.blockDone(block);
      },
      inputSnapshot: (snapshot) => {
        if (liveInk) d.live.inputSnapshot(snapshot);
      },
      note: (text) => {
        if (!halted(loop)) st.addFeed("system", text);
      },
    };
  }

  /** Writes streamed thinking and speech into the log, one item per run of the same kind. */
  private feedWriter(loop: Loop) {
    const st = this.studio;
    let feedId: number | null = null;
    let feedKind: "thinking" | "say" | null = null;
    const write = (kind: "thinking" | "say", text: string) => {
      if (!text || halted(loop)) return;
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

  /** Show on the status line what a tool call is doing. */
  private showToolUse(name: string): void {
    this.studio.setStatus({ state: /look|compare|measure|preview|sample/.test(name) ? "looking" : "drawing" });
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
