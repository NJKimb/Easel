// The built-in runner: a streaming agent loop whose only tools are Easel's. It drives
// Claude through the Anthropic API, or a local model through Ollama (see ollama.ts).
//
// History is append-only: earlier messages are never edited, which keeps the prompt
// cache valid and the conversation's thinking blocks usable. (For Ollama, ollama.ts trims
// a copy of it to fit the model's context.) The person's nudges ride along at the end of
// tool results, or start a new turn when the artist is idle.

import Anthropic from "@anthropic-ai/sdk";
import type {
  BetaContentBlockParam,
  BetaMessageParam,
  BetaTool,
  BetaToolResultBlockParam,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelChoice, RunnerChoices } from "../shared/protocol.js";
import {
  buildGeminiContents,
  chatGemini,
  discoverGemini,
  GEMINI_EFFORTS,
  GEMINI_MODELS,
  GEMINI_PREFIX,
  geminiApiKey,
  GeminiError,
  geminiName,
  hasGeminiCredentials,
  isGeminiModel,
  toGeminiTools,
  type GeminiPart,
  type GeminiTool,
} from "./gemini.js";
import {
  ANTIGRAVITY_EFFORTS,
  ANTIGRAVITY_MODELS,
  ANTIGRAVITY_PREFIX,
  antigravityName,
  discoverAntigravity,
  discoverGeminiCli,
  GEMINI_CLI_EFFORTS,
  GEMINI_CLI_MODELS,
  GEMINI_CLI_PREFIX,
  geminiCliName,
  isAntigravityModel,
  isGeminiCliModel,
  isGoogleCliModel,
  runGoogleCli,
  type AntigravityStatus,
  type GeminiCliStatus,
} from "./google-cli.js";
import { LiveInk } from "./live-ink.js";
import {
  buildMessages,
  chat,
  discoverOllama,
  isOllamaModel,
  OLLAMA_PREFIX,
  OllamaError,
  ollamaName,
  type ContextWindow,
  type NativeTool,
  type OllamaStatus,
} from "./ollama.js";
import type { PenDriver } from "./pen.js";
import { artistBriefing, CRITIC_BRIEFING, critiqueRequest } from "./prompts.js";
import { StoppedError, type Studio } from "./studio.js";
import { runTool, TOOLS, type CritiqueRequest, type ToolEnv, type ToolResult } from "./tools.js";
import { jsonSchema } from "./validate.js";

export const MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-haiku-5-5"];
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
/** For Ollama models the effort control switches thinking off or on. */
export const OLLAMA_EFFORTS = ["off", "on"];
export const DEFAULT_MODEL = "claude-opus-5-5";
export const DEFAULT_EFFORT = "high";

/** Models that accept the server-side refusal fallback in its "default" form. */
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-opus-5", "claude-fable-5-2", "claude-fable-5-1", "claude-sonnet-5-5"]);
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const MAX_TOKENS = 64000;
/** Output caps for local models: a real draw call fits easily; a looping one is cut short. */
const OLLAMA_MAX_TOKENS = 2048;
const OLLAMA_MAX_TOKENS_THINKING = 6144;
const MAX_STREAM_RETRIES = 2;
/** Times a local model that stopped without a tool call is told to carry on. */
const OLLAMA_AUTO_CONTINUE = 2;

export interface RunnerConfig {
  model: string;
  effort: string;
  maxTurns: number;
  liveInk: boolean;
  ollamaUrl: string;
  /** Context size Easel asks Ollama for, in tokens. */
  ollamaContext: number;
}

/** What one turn produced, whichever backend answered it. */
interface Turn {
  content: BetaContentBlockParam[];
  stop_reason: string | null;
  explanation?: string;
}

export function hasCredentials(): boolean {
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_PROFILE) return true;
  const base = process.env.ANTHROPIC_CONFIG_DIR || join(homedir(), ".config", "anthropic");
  return existsSync(base);
}


export class Runner {
  private client: Anthropic | null = null;
  private messages: BetaMessageParam[] = [];
  private pending: BetaContentBlockParam[] = [];
  private running = false;
  private abort: AbortController | null = null;
  private live: LiveInk;
  private tools: BetaTool[];
  private nativeTools: NativeTool[];
  private geminiTools: GeminiTool[];
  private active = false;
  private ollama: OllamaStatus;
  private antigravity: AntigravityStatus = { installed: false, signedIn: false, models: [...ANTIGRAVITY_MODELS] };
  private geminiCli: GeminiCliStatus = { installed: false };
  private mcpEndpoint: { url: string; token: string } | null = null;
  private cliSessionId: string | null = null;
  private cliFinished = false;
  private cliStarted = false;
  private geminiModels: string[] = [...GEMINI_MODELS];
  private geminiRawParts = new WeakMap<BetaContentBlockParam[], GeminiPart[]>();
  private window: ContextWindow = { start: 1 };
  private idleTurns = 0;
  private prompt = "";
  model: string;
  effort: string;

  constructor(
    private readonly studio: Studio,
    private readonly pen: PenDriver,
    private readonly env: ToolEnv,
    private readonly cfg: RunnerConfig,
  ) {
    this.model = cfg.model;
    this.effort = cfg.effort;
    this.live = new LiveInk(studio, pen);
    if (cfg.liveInk) env.claimLiveInk = (id) => this.live.claim(id);
    env.critic = (req) => this.critique(req);
    this.tools = TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: jsonSchema(t.schema) as BetaTool["input_schema"],
      eager_input_streaming: true,
    }));
    this.nativeTools = TOOLS.map((t) => ({
      type: "function" as const,
      function: { name: t.name, description: t.description, parameters: jsonSchema(t.schema) },
    }));
    this.geminiTools = toGeminiTools(
      TOOLS.map((t) => ({ name: t.name, description: t.description, parameters: jsonSchema(t.schema) })),
    );
    this.ollama = { url: cfg.ollamaUrl, reachable: false, models: [] };
  }

  /** Configure the local Streamable HTTP MCP endpoint used by Google AI Pro CLI runners. */
  setMcpEndpoint(url: string, token: string): void {
    this.mcpEndpoint = { url, token };
  }

  /** Called by the MCP server when the CLI artist signs the piece via `finish`. */
  markCliFinished(): void {
    this.cliFinished = true;
  }

  /** Ask Ollama, Gemini, and local Google CLIs which models are available. Called whenever a viewer connects. */
  async refreshModels(): Promise<void> {
    const [ollama, gemini, antigravity, geminiCli] = await Promise.all([
      discoverOllama(this.cfg.ollamaUrl),
      discoverGemini(geminiApiKey()),
      discoverAntigravity(),
      discoverGeminiCli(),
    ]);
    this.ollama = ollama;
    this.geminiModels = gemini;
    this.antigravity = antigravity;
    this.geminiCli = geminiCli;
  }

  /** The models and settings the viewer's start form offers. */
  choices(): RunnerChoices {
    const models: ModelChoice[] = MODELS.map((id) => ({ id, label: id, provider: "claude" as const }));
    const def = this.cfg.model;
    for (const name of this.antigravity.models) {
      models.push({
        id: ANTIGRAVITY_PREFIX + name,
        label: name === "auto" ? "Auto (Google AI Pro default)" : name,
        provider: "antigravity",
        usable: this.antigravity.installed,
        note: !this.antigravity.installed ? "agy CLI not installed" : !this.antigravity.signedIn ? "run agy login" : undefined,
        thinking: true,
      });
    }
    if (isAntigravityModel(def) && !models.some((m) => m.id === def)) {
      models.push({ id: def, label: antigravityName(def), provider: "antigravity", usable: this.antigravity.installed, thinking: true });
    }
    for (const name of GEMINI_CLI_MODELS) {
      models.push({
        id: GEMINI_CLI_PREFIX + name,
        label: name === "auto" ? "Auto (Google AI Pro default)" : name,
        provider: "gemini-cli",
        usable: this.geminiCli.installed,
        note: !this.geminiCli.installed ? "gemini CLI not installed" : undefined,
      });
    }
    if (isGeminiCliModel(def) && !models.some((m) => m.id === def)) {
      models.push({ id: def, label: geminiCliName(def), provider: "gemini-cli", usable: this.geminiCli.installed });
    }
    for (const name of this.geminiModels) {
      models.push({ id: GEMINI_PREFIX + name, label: name, provider: "gemini", thinking: true });
    }
    if (isGeminiModel(def) && !models.some((m) => m.id === def)) {
      models.push({ id: def, label: geminiName(def), provider: "gemini", thinking: true });
    }
    for (const m of this.ollama.models) {
      const note = !m.tools ? "no tool calling" : !m.vision ? "no vision: draws blind" : undefined;
      models.push({ id: OLLAMA_PREFIX + m.name, label: m.name, provider: "ollama", note, usable: m.tools, thinking: m.thinking });
    }
    if (isOllamaModel(def) && !models.some((m) => m.id === def)) {
      models.push({ id: def, label: ollamaName(def), provider: "ollama", note: "not found in Ollama" });
    }
    return {
      models,
      efforts: {
        claude: EFFORTS,
        antigravity: ANTIGRAVITY_EFFORTS,
        geminiCli: GEMINI_CLI_EFFORTS,
        gemini: GEMINI_EFFORTS,
        ollama: OLLAMA_EFFORTS,
      },
      defaultModel: def,
      defaultEffort: this.cfg.effort,
      credentials: hasCredentials(),
      geminiCredentials: hasGeminiCredentials(),
      antigravity: { installed: this.antigravity.installed, signedIn: this.antigravity.signedIn },
      geminiCli: { installed: this.geminiCli.installed },
      ollama: { url: this.ollama.url, reachable: this.ollama.reachable },
    };
  }

  /**
   * The review before signing: the same model looks at the canvas with fresh eyes, without
   * the drawing's history, and lists what to fix. Returns null if it has nothing to say.
   */
  async critique(req: CritiqueRequest): Promise<string | null> {
    if (isGoogleCliModel(this.model)) return null;
    const st = this.studio;
    const ask = critiqueRequest({ prompt: this.prompt, title: req.title, statement: req.statement, width: st.width, height: st.height });
    this.abort = new AbortController();
    const signal = this.abort.signal;
    if (isGeminiModel(this.model)) {
      const apiKey = geminiApiKey();
      if (!apiKey) return null;
      const turn = await chatGemini({
        apiKey,
        model: geminiName(this.model),
        system: CRITIC_BRIEFING,
        contents: [
          {
            role: "user",
            parts: [
              { inlineData: { mimeType: req.image.mediaType, data: req.image.data } },
              { text: ask },
            ],
          },
        ],
        tools: [],
        thinkingLevel: GEMINI_EFFORTS.includes(this.effort) ? (this.effort === "xhigh" ? "high" : this.effort) : "medium",
        maxOutputTokens: 2048,
        signal,
        onThinking: () => {},
        onText: () => {},
        onToolCall: () => {},
      });
      st.addTokens({ input: turn.usage.input, output: turn.usage.output, cacheRead: turn.usage.cacheRead, cacheWrite: 0 });
      return turn.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim() || null;
    }
    if (isOllamaModel(this.model)) {
      const name = ollamaName(this.model);
      const info = this.ollama.models.find((m) => m.name === name);
      const turn = await chat({
        url: this.cfg.ollamaUrl,
        model: name,
        messages: [
          { role: "system", content: CRITIC_BRIEFING },
          { role: "user", content: ask, images: [req.image.data] },
        ],
        tools: [],
        think: info?.thinking ? false : undefined,
        numCtx: this.cfg.ollamaContext,
        numPredict: 1024,
        signal,
        onThinking: () => {},
        onText: () => {},
        onToolCall: () => {},
      });
      st.addTokens({ input: turn.usage.input, output: turn.usage.output, cacheRead: 0, cacheWrite: 0 });
      return turn.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim() || null;
    }
    if (!this.client) this.client = new Anthropic();
    const effort = EFFORTS.indexOf(this.effort) > EFFORTS.indexOf("high") ? "high" : this.effort;
    const fallback = FALLBACK_MODELS.has(this.model);
    const msg = await this.client.beta.messages.create(
      {
        model: this.model,
        max_tokens: 8000,
        system: CRITIC_BRIEFING,
        thinking: { type: "adaptive" },
        output_config: { effort: effort as "low" | "medium" | "high" },
        messages: [
          {
            role: "user",
            content: [
              { type: "image", source: { type: "base64", media_type: req.image.mediaType as "image/png" | "image/webp" | "image/jpeg", data: req.image.data } },
              { type: "text", text: ask },
            ],
          },
        ],
        ...(fallback ? { betas: [FALLBACK_BETA], fallbacks: "default" as const } : {}),
      },
      { signal },
    );
    const u = msg.usage;
    st.addTokens({ input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 });
    if (msg.stop_reason === "refusal") return null;
    return msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim() || null;
  }

  /** "Claude", or the Google AI Pro / Gemini / local model's name, for messages in the studio log. */
  private get who(): string {
    if (isAntigravityModel(this.model)) return `Antigravity (${antigravityName(this.model)})`;
    if (isGeminiCliModel(this.model)) return `Gemini CLI (${geminiCliName(this.model)})`;
    if (isGeminiModel(this.model)) return geminiName(this.model);
    return isOllamaModel(this.model) ? ollamaName(this.model) : "Claude";
  }

  /** Begin a new drawing. The studio must already be reset for it. */
  begin(prompt: string, model: string, effort: string): void {
    this.halt();
    this.model =
      MODELS.includes(model) || isGoogleCliModel(model) || isGeminiModel(model) || isOllamaModel(model) ? model : this.cfg.model;
    const efforts = isAntigravityModel(this.model)
      ? ANTIGRAVITY_EFFORTS
      : isGeminiCliModel(this.model)
        ? GEMINI_CLI_EFFORTS
        : isGeminiModel(this.model)
          ? GEMINI_EFFORTS
          : isOllamaModel(this.model)
            ? OLLAMA_EFFORTS
            : EFFORTS;
    const fallbackEffort = isGeminiCliModel(this.model) ? "default" : isOllamaModel(this.model) ? "off" : "high";
    this.effort = efforts.includes(effort) ? effort : efforts.includes(this.cfg.effort) ? this.cfg.effort : fallbackEffort;
    this.messages = [];
    this.geminiRawParts = new WeakMap();
    this.cliSessionId = null;
    this.cliFinished = false;
    this.cliStarted = false;
    this.window = { start: 1 };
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
    if (this.active || (!this.messages.length && !this.cliSessionId && !this.prompt)) return;
    this.active = true;
    void this.loop();
  }

  /** Stop drawing now (the person pressed stop). */
  halt(): void {
    this.active = false;
    this.abort?.abort();
  }

  private async loop(): Promise<void> {
    if (this.running) return;
    if (isGoogleCliModel(this.model)) {
      await this.runCliLoop();
      return;
    }
    this.running = true;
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
        const message = await this.request();
        if (!message) break;
        this.messages.push({ role: "assistant", content: message.content as BetaContentBlockParam[] });

        if (message.stop_reason === "refusal") {
          const undone = await this.live.rollback();
          const why = message.explanation ? `: ${message.explanation}` : "";
          st.addFeed("error", `${this.who} declined to continue${why}.${undone ? ` Took back ${undone} strokes from that turn.` : ""}`);
          st.setStatus({ state: "waiting" });
          // a refused turn cannot be continued as is; the person can start over or nudge
          this.messages.pop();
          break;
        }

        const toolUses = message.content.filter((b) => b.type === "tool_use");
        if (message.stop_reason === "max_tokens" && !toolUses.length && isOllamaModel(this.model) && this.idleTurns < OLLAMA_AUTO_CONTINUE) {
          // a local model ran away (usually a tool call that never closed): drop it and ask again
          this.idleTurns++;
          this.messages.pop();
          await this.live.rollback();
          st.addFeed("system", `${this.who}'s reply ran past the output limit and was dropped; asking for a shorter one.`);
          const last = this.messages[this.messages.length - 1];
          const hint = { type: "text" as const, text: "Your last reply ran too long and was cut off. Keep each draw call short: a few strokes with 2–15 points each." };
          if (last?.role === "user" && Array.isArray(last.content)) {
            this.messages.pop();
            this.pending = [...(last.content as BetaContentBlockParam[]), hint, ...this.pending];
          } else this.pending.push(hint);
          continue;
        }
        if (message.stop_reason === "max_tokens") {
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
          if (isOllamaModel(this.model) && this.idleTurns < OLLAMA_AUTO_CONTINUE) {
            this.idleTurns++;
            this.pending.push({ type: "text", text: "Keep drawing: make your next marks with the tools (draw, fill, look...). When the picture is complete, call finish with a title." });
            continue;
          }
          const why = message.stop_reason === "max_tokens" ? " It ran out of output space before calling a tool." : "";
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

  private async runCliLoop(): Promise<void> {
    this.running = true;
    const st = this.studio;
    const kind = isAntigravityModel(this.model) ? "antigravity" : "gemini-cli";
    const modelName = kind === "antigravity" ? antigravityName(this.model) : geminiCliName(this.model);
    const systemRules = `${artistBriefing(st.width, st.height, "runner")}\n\nUse ONLY the easel MCP tools. Never run shell commands, write code, or read/write files.`;

    try {
      if (!this.mcpEndpoint) {
        st.addFeed("error", "The local MCP endpoint is not ready for CLI drawing.");
        st.setStatus({ state: "error" });
        return;
      }

      while (this.active) {
        await st.waitWhilePaused();
        const nudges = st.takeNudges();
        let prompt: string;
        if (!this.cliStarted) {
          this.cliStarted = true;
          prompt = [
            `Please draw: ${this.prompt}`,
            "",
            `Your sheet is ${st.width}×${st.height} px on ${st.paper} paper, and it is blank.`,
            "Make every mark strictly using the easel MCP tools (look, look_closer, measure, preview, draw, fill, undo, clear_layer, set_paper, finish). Do not use shell, file, or code tools. When the drawing is complete, call finish with a title.",
            ...(nudges.length ? nudges.map((n) => `\nMessage from the person watching: ${n}`) : []),
          ].join("\n");
        } else if (nudges.length) {
          prompt = nudges.map((n) => `Message from the person watching: ${n}`).join("\n");
        } else if (this.cliSessionId && !this.cliFinished) {
          prompt = "Continue the drawing using the easel MCP tools, and call finish when complete.";
        } else {
          break;
        }

        this.pending = [];
        this.abort = new AbortController();
        st.setStatus({ state: "thinking" });

        let feedId: number | null = null;
        let feedKind: "thinking" | "say" | null = null;
        const write = (k: "thinking" | "say", text: string) => {
          if (!text) return;
          if (feedId === null || feedKind !== k) {
            feedId = st.addFeed(k, text);
            feedKind = k;
          } else st.appendFeed(feedId, text);
        };

        const result = await runGoogleCli({
          kind,
          model: modelName,
          effort: this.effort,
          prompt,
          systemRules,
          mcpUrl: this.mcpEndpoint.url,
          mcpToken: this.mcpEndpoint.token,
          resumeId: this.cliSessionId,
          signal: this.abort.signal,
          onSessionId: (id) => {
            this.cliSessionId = id;
          },
          onThinking: (d) => write("thinking", d),
          onText: (d) => write("say", d),
          onToolUse: (name) => {
            feedId = null;
            st.setStatus({ state: name.includes("look") ? "looking" : "drawing" });
          },
          onError: (msg) => st.addFeed("error", `${this.who}: ${msg}`),
          onUsage: (u) => st.addTokens({ input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: 0 }),
        });

        if (result.sessionId) this.cliSessionId = result.sessionId;
        if (st.stopped || !this.active) break;

        if (result.exitCode !== 0) {
          const detail = result.stderr || `exit code ${result.exitCode ?? "unknown"}`;
          if (/sign\s*in|not signed in|login|auth/i.test(detail)) {
            st.addFeed(
              "error",
              kind === "antigravity"
                ? "Run 'agy login' in a terminal to sign in with your Google AI Pro account, then try again."
                : "Run 'gemini' in a terminal to sign in with your Google AI Pro account, then try again.",
            );
          } else {
            st.addFeed("error", `${this.who} exited with an error: ${detail}`);
          }
          st.setStatus({ state: "error" });
          break;
        }

        if (this.cliFinished) {
          st.setStatus({ state: "done" });
          break;
        }
        if (st.nudges.length) continue;
        st.addFeed("system", `${this.who} has finished its turn and is waiting. Send a message to continue.`);
        st.setStatus({ state: "waiting" });
        break;
      }
    } catch (err) {
      if (err instanceof StoppedError || st.stopped || (err as Error).name === "AbortError") {
        // stopped cleanly
      } else {
        console.error("[easel] Google CLI runner failed:", err);
        st.addFeed("error", `The ${this.who} runner failed: ${(err as Error).message}`);
        st.setStatus({ state: "error" });
      }
    } finally {
      this.running = false;
    }
  }

  /** One streamed request. Returns null if it was aborted or failed for good. */
  private request(): Promise<Turn | null> {
    if (isGeminiModel(this.model)) return this.requestGemini();
    return isOllamaModel(this.model) ? this.requestOllama() : this.requestClaude();
  }

  private async requestClaude(): Promise<Turn | null> {
    const st = this.studio;
    if (!this.client) this.client = new Anthropic();
    for (let attempt = 0; ; attempt++) {
      this.abort = new AbortController();
      this.live.beginMessage();
      let feedId: number | null = null;
      let feedKind: "thinking" | "say" | null = null;
      const write = (kind: "thinking" | "say", text: string) => {
        if (!text) return;
        if (feedId === null || feedKind !== kind) {
          feedId = st.addFeed(kind, text);
          feedKind = kind;
        } else st.appendFeed(feedId, text);
      };
      try {
        const fallback = FALLBACK_MODELS.has(this.model);
        const stream = this.client.beta.messages.stream(
          {
            model: this.model,
            max_tokens: MAX_TOKENS,
            system: artistBriefing(st.width, st.height, "runner"),
            thinking: { type: "adaptive", display: "summarized" },
            output_config: { effort: this.effort as "low" | "medium" | "high" | "xhigh" | "max" },
            cache_control: { type: "ephemeral" },
            tools: this.tools,
            messages: this.messages,
            ...(fallback ? { betas: [FALLBACK_BETA], fallbacks: "default" as const } : {}),
          },
          { signal: this.abort.signal },
        );
        stream.on("streamEvent", (event, snapshot) => {
          if (event.type === "content_block_start") {
            feedId = null;
            this.live.blockStart(event.content_block as { type: string; id?: string; name?: string });
            if (event.content_block.type === "tool_use") st.setStatus({ state: event.content_block.name.startsWith("look") ? "looking" : "drawing" });
          } else if (event.type === "content_block_stop") {
            const block = snapshot.content[event.index];
            if (block) this.live.blockDone(block as { type: string; id?: string; input?: unknown });
          }
        });
        stream.on("thinking", (delta) => write("thinking", delta));
        stream.on("text", (delta) => write("say", delta));
        if (this.cfg.liveInk) stream.on("inputJson", (_d, snapshot) => this.live.inputSnapshot(snapshot));

        const message = await stream.finalMessage();
        const u = message.usage;
        st.addTokens({
          input: u.input_tokens ?? 0,
          output: u.output_tokens ?? 0,
          cacheRead: u.cache_read_input_tokens ?? 0,
          cacheWrite: u.cache_creation_input_tokens ?? 0,
        });
        if (message.model && message.model !== this.model) st.addFeed("system", `This turn was answered by ${message.model}.`);
        return { content: message.content as BetaContentBlockParam[], stop_reason: message.stop_reason, explanation: message.stop_details?.explanation ?? undefined };
      } catch (err) {
        await this.live.rollback().catch(() => 0);
        if (st.stopped || !this.active || err instanceof Anthropic.APIUserAbortError) return null;
        if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
          st.addFeed("error", "Claude could not be reached: no valid credentials. Run `ant auth login` (or set ANTHROPIC_API_KEY) in a terminal, restart Easel, and try again.");
          st.setStatus({ state: "error" });
          return null;
        }
        if (err instanceof Anthropic.APIError) {
          st.addFeed("error", `The Claude API returned an error (${err.status ?? "?"}): ${err.message}`);
          st.setStatus({ state: "error" });
          return null;
        }
        // an unparseable tool input or a dropped connection: re-issue the turn
        if (attempt >= MAX_STREAM_RETRIES) {
          st.addFeed("error", `Lost the stream from Claude: ${(err as Error).message}`);
          st.setStatus({ state: "error" });
          return null;
        }
        st.addFeed("system", "The response was cut off; asking again.");
      }
    }
  }

  private async requestOllama(): Promise<Turn | null> {
    const st = this.studio;
    const name = ollamaName(this.model);
    const info = this.ollama.models.find((m) => m.name === name);
    const system = artistBriefing(st.width, st.height, "runner");
    for (let attempt = 0; ; attempt++) {
      this.abort = new AbortController();
      this.live.beginMessage();
      let feedId: number | null = null;
      let feedKind: "thinking" | "say" | null = null;
      const write = (kind: "thinking" | "say", text: string) => {
        if (!text) return;
        if (feedId === null || feedKind !== kind) {
          feedId = st.addFeed(kind, text);
          feedKind = kind;
        } else st.appendFeed(feedId, text);
      };
      const built = buildMessages(system, this.nativeTools, this.messages, this.window, this.cfg.ollamaContext);
      if (built.trimmed) st.addFeed("system", `Dropped the earliest turns so the conversation fits the ${this.cfg.ollamaContext}-token context.`);
      const think = info?.thinking ? this.effort === "on" : undefined;
      try {
        const turn = await chat({
          url: this.cfg.ollamaUrl,
          model: name,
          messages: built.messages,
          tools: this.nativeTools,
          think,
          numCtx: this.cfg.ollamaContext,
          numPredict: think === false || !info?.thinking ? OLLAMA_MAX_TOKENS : OLLAMA_MAX_TOKENS_THINKING,
          signal: this.abort.signal,
          onThinking: (d) => write("thinking", d),
          onText: (d) => write("say", d),
          onToolCall: (block) => {
            feedId = null;
            st.setStatus({ state: block.name.startsWith("look") ? "looking" : "drawing" });
            if (this.cfg.liveInk) {
              this.live.blockStart(block);
              this.live.blockDone(block);
            }
          },
        });
        st.addTokens({ input: turn.usage.input, output: turn.usage.output, cacheRead: 0, cacheWrite: 0 });
        return { content: turn.content, stop_reason: turn.stopReason };
      } catch (err) {
        await this.live.rollback().catch(() => 0);
        if (st.stopped || !this.active || (err as Error).name === "AbortError") return null;
        const retryable = !(err instanceof OllamaError) || err.retryable;
        if (!retryable || attempt >= MAX_STREAM_RETRIES) {
          st.addFeed("error", err instanceof OllamaError ? err.message : `Lost the stream from Ollama: ${(err as Error).message}`);
          st.setStatus({ state: "error" });
          return null;
        }
        st.addFeed("system", `That reply failed (${(err as Error).message}); asking again.`);
      }
    }
  }

  private async requestGemini(): Promise<Turn | null> {
    const st = this.studio;
    const apiKey = geminiApiKey();
    if (!apiKey) {
      st.addFeed("error", "Gemini could not be reached: no API key found. Set GEMINI_API_KEY (or GOOGLE_API_KEY) in a terminal, restart Easel, and try again.");
      st.setStatus({ state: "error" });
      return null;
    }
    const modelName = geminiName(this.model);
    const system = artistBriefing(st.width, st.height, "runner");
    const thinkingLevel = GEMINI_EFFORTS.includes(this.effort) ? this.effort : "high";
    for (let attempt = 0; ; attempt++) {
      this.abort = new AbortController();
      this.live.beginMessage();
      let feedId: number | null = null;
      let feedKind: "thinking" | "say" | null = null;
      const write = (kind: "thinking" | "say", text: string) => {
        if (!text) return;
        if (feedId === null || feedKind !== kind) {
          feedId = st.addFeed(kind, text);
          feedKind = kind;
        } else st.appendFeed(feedId, text);
      };
      try {
        const contents = buildGeminiContents(this.messages, this.geminiRawParts, modelName);
        const turn = await chatGemini({
          apiKey,
          model: modelName,
          system,
          contents,
          tools: this.geminiTools,
          thinkingLevel,
          signal: this.abort.signal,
          onThinking: (d) => write("thinking", d),
          onText: (d) => write("say", d),
          onToolCall: (block) => {
            feedId = null;
            st.setStatus({ state: block.name.startsWith("look") ? "looking" : "drawing" });
            if (this.cfg.liveInk) {
              this.live.blockStart(block);
              this.live.blockDone(block);
            }
          },
        });
        this.geminiRawParts.set(turn.content, turn.rawParts);
        st.addTokens({ input: turn.usage.input, output: turn.usage.output, cacheRead: turn.usage.cacheRead, cacheWrite: 0 });
        return { content: turn.content, stop_reason: turn.stopReason };
      } catch (err) {
        await this.live.rollback().catch(() => 0);
        if (st.stopped || !this.active || (err as Error).name === "AbortError") return null;
        const retryable = !(err instanceof GeminiError) || err.retryable;
        if (!retryable || attempt >= MAX_STREAM_RETRIES) {
          st.addFeed("error", err instanceof GeminiError ? err.message : `Lost the stream from Gemini: ${(err as Error).message}`);
          st.setStatus({ state: "error" });
          return null;
        }
        st.addFeed("system", `That reply failed (${(err as Error).message}); asking again.`);
      }
    }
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
