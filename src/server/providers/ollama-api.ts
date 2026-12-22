// The Ollama client (the wire format; the runner-facing side is ollama.ts).
//
// Easel talks to Ollama's native /api/chat rather than its Anthropic-compatible endpoint,
// because only the native API lets a request set the context size (Ollama's default is
// 4096 tokens, too small for one look at the canvas) and switch thinking off.
//
// The runner keeps one Anthropic-shaped history for every model. This module turns it
// into Ollama messages. Only the newest images are sent (older ones become a short
// note), because images are the slowest part of a prompt to read on a local machine and
// would fill a small context within a few looks. When the text history itself gets too
// long, whole early turns are dropped in one large step, so the prompt prefix stays the
// same for many turns afterwards and Ollama can reuse its cache.

import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { BetaContentBlockParam, BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { messageBlocks, ProviderError, streamLines, type ToolCallBlock } from "./common.js";

export const OLLAMA_PREFIX = "ollama:";
export const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";

export interface OllamaModel {
  name: string;
  vision: boolean;
  tools: boolean;
  thinking: boolean;
}

export interface OllamaStatus {
  url: string;
  reachable: boolean;
  models: OllamaModel[];
}

export interface NativeTool {
  type: "function";
  function: { name: string; description: string; parameters: unknown };
}

export interface NativeMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  images?: string[];
  tool_calls?: { function: { name: string; arguments: unknown } }[];
  tool_name?: string;
}

/** Normalize an Ollama address the way OLLAMA_HOST is written ("0.0.0.0", "host:port", a URL). */
export function ollamaUrl(raw: string | undefined): string {
  let s = (raw ?? "").trim();
  if (!s) return DEFAULT_OLLAMA_URL;
  if (!/^https?:\/\//.test(s)) s = `http://${s}`;
  const u = new URL(s);
  if (u.hostname === "0.0.0.0" || u.hostname === "::") u.hostname = "127.0.0.1";
  if (!u.port && u.protocol === "http:") u.port = "11434";
  return u.origin;
}

export const isOllamaModel = (id: string) => id.startsWith(OLLAMA_PREFIX);
export const ollamaName = (id: string) => id.slice(OLLAMA_PREFIX.length);

/**
 * The models Ollama has pulled, with what each can do. A model it doesn't answer for in time
 * (it may be busy) keeps what is `known` about it, or is taken to be able to draw.
 */
export async function discoverOllama(url: string, known: ReadonlyMap<string, OllamaModel> = new Map(), timeoutMs = 4000): Promise<OllamaStatus> {
  const get = async (path: string, body?: unknown) => {
    const res = await fetch(url + path, {
      method: body ? "POST" : "GET",
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new ProviderError(`${path}: HTTP ${res.status}`);
    return res.json() as Promise<Record<string, unknown>>;
  };
  try {
    const tags = (await get("/api/tags")) as { models?: { name: string }[] };
    const models = await Promise.all(
      (tags.models ?? []).map(async ({ name }) => {
        const info = (await get("/api/show", { model: name }).catch(() => null)) as { capabilities?: string[] } | null;
        if (!info) return known.get(name) ?? { name, vision: true, tools: true, thinking: false };
        const caps = new Set(info.capabilities ?? ["completion"]);
        return caps.has("completion") ? { name, vision: caps.has("vision"), tools: caps.has("tools"), thinking: caps.has("thinking") } : null;
      }),
    );
    return {
      url,
      reachable: true,
      models: models
        .filter((m) => m !== null)
        .sort((a, b) => Number(b.tools && b.vision) - Number(a.tools && a.vision) || a.name.localeCompare(b.name)),
    };
  } catch {
    return { url, reachable: false, models: [] };
  }
}

// ---- history → Ollama messages, with trimming -------------------------------------------

/** Where the trimmed history starts. Only ever moves forward, in large steps. */
export interface ContextWindow {
  /** Index of the first message kept after the opening prompt (1 = nothing dropped). */
  start: number;
}

const TRIM_AT = 0.8; // trim when the estimate passes this share of the context
const TRIM_TO = 0.5; // and drop enough to get under this share
/** How many of the most recent messages with images keep them. */
export const KEEP_IMAGE_MESSAGES = 1;
const TRIMMED_NOTE = "\n\n(Earlier turns were trimmed to fit your context. Use look to see where the drawing stands.)";

type ImageBlock = { type: "image"; source: { type: "base64"; data: string }; width?: number; height?: number };

function imageTokens(img: ImageBlock): number {
  // vision encoders spend roughly one token per 28×28 patch; unknown sizes count as a full look
  const px = img.width && img.height ? img.width * img.height : 1024 * 768;
  return Math.ceil(px / 784) + 16;
}

const textTokens = (s: string) => Math.ceil(s.length / 3.2);

/** Convert one stored message. Images are dropped (with a note) when `images` is false. */
function convert(m: BetaMessageParam, images: boolean, toolNames: Map<string, string>): { msgs: NativeMessage[]; tokens: number } {
  const out: NativeMessage[] = [];
  let tokens = 0;
  if (m.role === "assistant") {
    const text: string[] = [];
    const calls: NativeMessage["tool_calls"] = [];
    for (const b of messageBlocks(m)) {
      if (b.type === "text") text.push(b.text);
      else if (b.type === "tool_use") {
        toolNames.set(b.id, b.name);
        calls.push({ function: { name: b.name, arguments: b.input } });
      }
      // thinking is not sent back: chat templates drop it, and it would only cost context
    }
    const msg: NativeMessage = { role: "assistant", content: text.join("\n") };
    if (calls.length) msg.tool_calls = calls;
    tokens += textTokens(msg.content) + textTokens(JSON.stringify(calls)) + 8;
    out.push(msg);
    return { msgs: out, tokens };
  }
  const userText: string[] = [];
  const userImages: string[] = [];
  for (const b of messageBlocks(m)) {
    if (b.type === "tool_result") {
      const parts = typeof b.content === "string" ? [{ type: "text" as const, text: b.content }] : (b.content ?? []);
      const text: string[] = [];
      const imgs: string[] = [];
      for (const p of parts) {
        if (p.type === "text") text.push(p.text);
        else if (p.type === "image" && p.source.type === "base64") {
          if (images) {
            imgs.push(p.source.data);
            tokens += imageTokens(p as unknown as ImageBlock);
          } else text.push("(This image is no longer shown.)");
        }
      }
      const msg: NativeMessage = { role: "tool", tool_name: toolNames.get(b.tool_use_id) ?? "tool", content: (b.is_error ? "Error: " : "") + text.join("\n") };
      if (imgs.length) msg.images = imgs;
      tokens += textTokens(msg.content) + 8;
      out.push(msg);
    } else if (b.type === "text") userText.push(b.text);
    else if (b.type === "image" && b.source.type === "base64") {
      if (images) {
        userImages.push(b.source.data);
        tokens += imageTokens(b as unknown as ImageBlock);
      } else {
        userText.push("(This image is no longer shown; call look_reference if you need to see it again.)");
      }
    }
  }
  if (userText.length || userImages.length) {
    const msg: NativeMessage = { role: "user", content: userText.join("\n\n") };
    if (userImages.length) msg.images = userImages;
    tokens += textTokens(msg.content) + 8;
    out.push(msg);
  }
  return { msgs: out, tokens };
}

const hasImages = (m: BetaMessageParam) =>
  messageBlocks(m).some((b) => b.type === "image" || (b.type === "tool_result" && Array.isArray(b.content) && b.content.some((p) => p.type === "image")));

/**
 * Build the Ollama message list for this turn. Moves `win` forward (in place) when the
 * estimate passes 80% of the context, and reports whether it did.
 */
export function buildMessages(
  system: string,
  tools: NativeTool[],
  history: BetaMessageParam[],
  win: ContextWindow,
  numCtx: number,
  keepImages = KEEP_IMAGE_MESSAGES,
): { messages: NativeMessage[]; estimate: number; trimmed: boolean } {
  const withImages = history.map((m, i) => (hasImages(m) ? i : -1)).filter((i) => i >= 0);
  const imageFloor = withImages.length > keepImages ? withImages[withImages.length - keepImages]! : 0;
  const fixed = textTokens(system) + textTokens(JSON.stringify(tools)) + 64;
  const cost = (i: number) => convert(history[i]!, i >= imageFloor, new Map()).tokens;
  const total = () => {
    let t = fixed + cost(0);
    for (let i = win.start; i < history.length; i++) t += cost(i);
    return t;
  };

  const before = win.start;
  if (total() > numCtx * TRIM_AT) {
    // drop whole early turns, starting each time at an assistant message
    let lastStart = Math.max(1, history.length - 4); // always keep the last two exchanges
    while (lastStart > 1 && history[lastStart]!.role !== "assistant") lastStart--; // whole ones: a result needs its call
    while (total() > numCtx * TRIM_TO && win.start < lastStart) {
      let next = win.start + 1;
      while (next < lastStart && history[next]!.role !== "assistant") next++;
      win.start = next;
    }
  }

  const names = new Map<string, string>();
  // tool names come from the assistant messages that made the calls, even dropped ones
  for (const m of history) if (m.role === "assistant") for (const b of messageBlocks(m)) if (b.type === "tool_use") names.set(b.id, b.name);
  const messages: NativeMessage[] = [{ role: "system", content: system }];
  const first = convert(history[0]!, imageFloor <= 0, names).msgs;
  if (win.start > 1 && first.length) first[first.length - 1]!.content += TRIMMED_NOTE;
  messages.push(...first);
  for (let i = win.start; i < history.length; i++) messages.push(...convert(history[i]!, i >= imageFloor, names).msgs);
  return { messages, estimate: total(), trimmed: win.start !== before };
}

// ---- one streamed chat turn ---------------------------------------------------------------

export interface OllamaTurn {
  content: BetaContentBlockParam[];
  stopReason: "end_turn" | "tool_use" | "max_tokens";
  usage: { input: number; output: number };
}

export interface ChatOptions {
  url: string;
  model: string;
  messages: NativeMessage[];
  tools: NativeTool[];
  think: boolean | undefined;
  numCtx: number;
  numPredict: number;
  signal: AbortSignal;
  onThinking(delta: string): void;
  onText(delta: string): void;
  /** A complete tool call arrived (Ollama sends each one whole). */
  onToolCall(block: ToolCallBlock): void;
}

/**
 * POST with no time limit. fetch gives up after five minutes without a byte, and a model on a
 * slow machine can take longer than that to read the pictures, or to write a long tool call.
 */
function post(url: string, body: unknown, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = url.startsWith("https:") ? httpsRequest : httpRequest;
    const req = request(url, { method: "POST", headers: { "Content-Type": "application/json" }, agent: false, signal }, resolve);
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

/** Errors that mean nobody is listening there, so asking again is no use. */
const NOBODY_THERE = new Set(["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN"]);

let callSeq = 0;

export async function chat(o: ChatOptions): Promise<OllamaTurn> {
  let res: IncomingMessage;
  try {
    res = await post(
      `${o.url}/api/chat`,
      {
        model: o.model,
        messages: o.messages,
        tools: o.tools,
        stream: true,
        ...(o.think === undefined ? {} : { think: o.think }),
        options: { num_ctx: o.numCtx, num_predict: o.numPredict },
      },
      o.signal,
    );
  } catch (err) {
    const { name, code = "", message } = err as NodeJS.ErrnoException;
    if (name === "AbortError") throw err;
    if (NOBODY_THERE.has(code)) throw new ProviderError(`Ollama isn't reachable at ${o.url}. Is it running?`);
    throw new ProviderError(`The connection to Ollama broke: ${message}`, true);
  }
  const status = res.statusCode ?? 0;
  if (status < 200 || status > 299) {
    let body = "";
    for await (const line of streamLines(res)) body += line;
    let msg = body;
    try {
      msg = (JSON.parse(body) as { error?: string }).error ?? body;
    } catch {}
    throw new ProviderError(`Ollama returned HTTP ${status}: ${msg || res.statusMessage}`, status >= 500);
  }

  let thinking = "";
  let text = "";
  const calls: ToolCallBlock[] = [];
  let doneReason = "";
  const usage = { input: 0, output: 0 };
  const handle = (line: string) => {
    if (!line.trim()) return;
    const j = JSON.parse(line) as {
      error?: string;
      message?: { thinking?: string; content?: string; tool_calls?: { id?: string; function: { name: string; arguments: unknown } }[] };
      done?: boolean;
      done_reason?: string;
      prompt_eval_count?: number;
      eval_count?: number;
    };
    if (j.error) throw new ProviderError(`Ollama: ${j.error}`, true);
    const m = j.message;
    if (m?.thinking) {
      thinking += m.thinking;
      o.onThinking(m.thinking);
    }
    if (m?.content) {
      text += m.content;
      o.onText(m.content);
    }
    for (const tc of m?.tool_calls ?? []) {
      let input = tc.function.arguments;
      if (typeof input === "string") {
        try {
          input = JSON.parse(input);
        } catch {}
      }
      const block = { type: "tool_use" as const, id: tc.id || `ollama_${++callSeq}`, name: tc.function.name, input: input ?? {} };
      calls.push(block);
      o.onToolCall(block);
    }
    if (j.done) {
      doneReason = j.done_reason ?? "stop";
      usage.input = j.prompt_eval_count ?? 0;
      usage.output = j.eval_count ?? 0;
    }
  };
  for await (const line of streamLines(res)) handle(line);
  if (!doneReason) throw new ProviderError("The stream from Ollama ended early.", true);

  const content: BetaContentBlockParam[] = [];
  if (thinking) content.push({ type: "thinking", thinking, signature: "" });
  if (text.trim()) content.push({ type: "text", text });
  for (const c of calls) content.push({ type: "tool_use", id: c.id, name: c.name, input: c.input });
  const stopReason = calls.length ? "tool_use" : doneReason === "length" ? "max_tokens" : "end_turn";
  return { content, stopReason, usage };
}
