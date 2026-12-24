// OpenAI Responses API client (the wire format; the runner-facing side is codex.ts).
//
// Talks directly to POST /responses with fetch and SSE streaming so there are no extra
// dependencies and full control over reasoning summaries, encrypted reasoning items in
// stateless mode (store: false), and multimodal function_call_output images.

import type { BetaContentBlockParam, BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { KeyRefusedError, messageBlocks, ProviderError, streamLines, type ToolCallBlock } from "./common.js";

export const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const EXCLUDED_MODEL_PARTS = [
  "audio",
  "realtime",
  "transcribe",
  "tts",
  "whisper",
  "dall-e",
  "image",
  "embedding",
  "moderation",
  "search",
  "instruct",
  "sora",
  "computer-use",
  "diarize",
  "chat",
  "deep-research",
];
const INCLUDED_MODEL_RE = /^(?:gpt-6|gpt-5|gpt-4\.1|gpt-4o|o3|o4|codex)/i;
const DEFAULT_GPT4O_MAX_OUTPUT_TOKENS = 16384;
const DEFAULT_MAX_OUTPUT_TOKENS = 32768;
const DEFAULT_REASONING_MAX_OUTPUT_TOKENS = 65536;

export const CODEX_PREFIX = "codex:";
export const CODEX_EFFORTS = ["low", "medium", "high", "xhigh"];
export const CODEX_MODELS = [
  "gpt-5.4",
  "gpt-5.3-codex",
  "gpt-5.2-codex",
  "gpt-5.1-codex",
  "gpt-5-codex",
  "gpt-5",
  "o3",
  "o4-mini",
  "gpt-4.1",
];

export const isCodexModel = (id: string) => id.startsWith(CODEX_PREFIX);
export const codexName = (id: string) => id.slice(CODEX_PREFIX.length);

export function codexApiKey(): string | null {
  return (process.env.OPENAI_API_KEY || "").trim() || null;
}

export function codexBaseUrl(): string {
  return (process.env.OPENAI_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
}

export function isReasoningModel(model: string): boolean {
  if (/(?:^|-)chat(?:-|$)/i.test(model)) return false;
  return /^(?:gpt-5|gpt-6|o1|o3|o4|codex)/i.test(model) || model.toLowerCase().includes("codex");
}

export function codexModelEfforts(model: string): string[] {
  if (!isReasoningModel(model)) return ["default"];
  const lower = model.toLowerCase();
  if (/^(?:gpt-5-pro|o1-pro)(?:-|$)/.test(lower)) return ["high"];
  if (/^(?:gpt-5\.[2-9]|gpt-6).*?(?:^|-)pro(?:-|$)/.test(lower)) return ["medium", "high", "xhigh"];
  if (/^o3-pro(?:-|$)/.test(lower)) return ["low", "medium", "high"];
  if (lower.startsWith("gpt-5.1-codex-max")) return ["low", "medium", "high", "xhigh"];
  if (
    lower.startsWith("gpt-6") ||
    lower.startsWith("gpt-5.2") ||
    lower.startsWith("gpt-5.3") ||
    lower.startsWith("gpt-5.4") ||
    lower.startsWith("gpt-5.5") ||
    lower.startsWith("gpt-5.6")
  ) {
    return ["low", "medium", "high", "xhigh"];
  }
  return ["low", "medium", "high"];
}

export interface CodexTool {
  type: "function";
  name: string;
  description: string;
  parameters: unknown;
  strict: false;
}

export type CodexInputItem = Record<string, unknown>;

export interface CodexTurn {
  content: BetaContentBlockParam[];
  rawItems: CodexInputItem[];
  stopReason: string | null;
  explanation?: string;
  usage: { input: number; output: number; cacheRead: number };
}

export interface CodexChatOptions {
  apiKey: string;
  baseUrl?: string;
  model: string;
  system: string;
  input: CodexInputItem[];
  tools: CodexTool[];
  effort?: string;
  includeSummary?: boolean;
  maxOutputTokens?: number;
  signal: AbortSignal;
  onThinking(delta: string): void;
  onText(delta: string): void;
  onBlockStart(block: { type: string; id?: string; name?: string }): void;
  onBlockDone(block: ToolCallBlock): void;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Discover available OpenAI/Codex models, falling back to `CODEX_MODELS`. */
export async function discoverCodex(apiKey?: string | null, baseUrl = codexBaseUrl(), timeoutMs = 2000): Promise<string[]> {
  const key = apiKey?.trim();
  if (!key) return [...CODEX_MODELS];
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return [...CODEX_MODELS];
    const data = (await res.json()) as { data?: { id?: string }[] };
    const found = new Set<string>();
    for (const m of data.data ?? []) {
      if (typeof m?.id !== "string") continue;
      const lower = m.id.toLowerCase();
      if (!INCLUDED_MODEL_RE.test(m.id)) continue;
      if (EXCLUDED_MODEL_PARTS.some((part) => lower.includes(part))) continue;
      found.add(m.id);
    }
    if (!found.size) return [...CODEX_MODELS];
    const rank = new Map(CODEX_MODELS.map((id, i) => [id, i]));
    return [...found].sort((a, b) => {
      const ra = rank.get(a);
      const rb = rank.get(b);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return a.localeCompare(b);
    });
  } catch {
    return [...CODEX_MODELS];
  }
}

function stripSchemaKeys(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(stripSchemaKeys);
  if (!isRecord(schema)) return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "$schema") continue;
    out[k] = stripSchemaKeys(v);
  }
  return out;
}

export function toCodexTools(tools: { name: string; description: string; parameters: unknown }[]): CodexTool[] {
  return tools.map((t) => ({
    type: "function",
    name: t.name,
    description: t.description,
    parameters: stripSchemaKeys(t.parameters),
    strict: false,
  }));
}

/**
 * Keep only valid stateless Responses API assistant items: strip server `id`/`status`
 * from `message` and `function_call` items, and keep `reasoning` items only when they
 * carry `encrypted_content` and are followed by an output `message` or `function_call`.
 */
function sanitizeAssistantItems(items: readonly CodexInputItem[]): CodexInputItem[] {
  const kept: CodexInputItem[] = [];
  let seenOutput = false;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.type === "message" || item.type === "function_call") {
      seenOutput = true;
      const copy: CodexInputItem = { ...item };
      delete copy.id;
      delete copy.status;
      kept.push(copy);
    } else if (item.type === "reasoning") {
      if (seenOutput && typeof item.encrypted_content === "string" && item.encrypted_content) {
        kept.push(item);
      }
    }
  }
  return kept.reverse();
}

/** Convert Easel's Anthropic-shaped message history into OpenAI Responses API `input` items. */
export function buildCodexInput(
  messages: BetaMessageParam[],
  rawItemsByAssistantContent: WeakMap<BetaContentBlockParam[], CodexInputItem[]>,
): CodexInputItem[] {
  const input: CodexInputItem[] = [];

  for (const m of messages) {
    const blocks = messageBlocks(m);
    if (m.role === "assistant") {
      const raw = Array.isArray(m.content) ? rawItemsByAssistantContent.get(m.content as BetaContentBlockParam[]) : undefined;
      if (raw) {
        input.push(...sanitizeAssistantItems(raw));
        continue;
      }
      for (const b of blocks) {
        if (b.type === "text" && b.text) {
          input.push({
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: b.text }],
          });
        } else if (b.type === "tool_use") {
          input.push({
            type: "function_call",
            call_id: b.id,
            name: b.name,
            arguments: JSON.stringify(b.input ?? {}),
          });
        }
      }
      continue;
    }

    const toolOutputs: CodexInputItem[] = [];
    const userContent: Record<string, unknown>[] = [];
    for (const b of blocks) {
      if (b.type === "tool_result") {
        const sub = typeof b.content === "string" ? [{ type: "text" as const, text: b.content }] : (b.content ?? []);
        const text: string[] = [];
        const imgs: Record<string, unknown>[] = [];
        for (const p of sub) {
          if (p.type === "text" && p.text) text.push(p.text);
          else if (p.type === "image" && p.source.type === "base64") {
            imgs.push({
              type: "input_image",
              detail: "high",
              image_url: `data:${p.source.media_type};base64,${p.source.data}`,
            });
          }
        }
        const joined = (b.is_error ? "Error: " : "") + text.join("\n");
        if (imgs.length) {
          const output: Record<string, unknown>[] = [];
          if (joined) output.push({ type: "input_text", text: joined });
          output.push(...imgs);
          toolOutputs.push({ type: "function_call_output", call_id: b.tool_use_id, output });
        } else {
          toolOutputs.push({ type: "function_call_output", call_id: b.tool_use_id, output: joined });
        }
      } else if (b.type === "text" && b.text) {
        userContent.push({ type: "input_text", text: b.text });
      } else if (b.type === "image" && b.source.type === "base64") {
        userContent.push({
          type: "input_image",
          detail: "high",
          image_url: `data:${b.source.media_type};base64,${b.source.data}`,
        });
      }
    }
    input.push(...toolOutputs);
    if (userContent.length) {
      input.push({ type: "message", role: "user", content: userContent });
    }
  }

  return input;
}

function extractApiErrorDetails(body: string, fallback: string): { message: string; code: string } {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string; code?: string }; message?: string; code?: string };
    return {
      message: parsed.error?.message || parsed.message || body || fallback,
      code: parsed.error?.code || parsed.code || "",
    };
  } catch {
    return { message: body || fallback, code: "" };
  }
}

/** Parse an HTTP Retry-After header (seconds or HTTP date) into ms, clamped to 500–30000 ms. */
export function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const ms = Math.round(Number(trimmed) * 1000);
    return Number.isFinite(ms) ? Math.min(30_000, Math.max(500, ms)) : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    return Math.min(30_000, Math.max(500, delta));
  }
  return undefined;
}

/** Whether a failure the stream reports may go away by asking again. One without a code is a hiccup on their side. */
const mayPass = (code: string) => !code || /rate_limit|server_error|overloaded|timeout|unavailable/i.test(code);

interface ResponsesApiResponse {
  status?: string;
  incomplete_details?: { reason?: string } | null;
  error?: { code?: string; message?: string } | null;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    input_tokens_details?: { cached_tokens?: number };
  };
}

let callSeq = 0;

export async function chatCodex(opts: CodexChatOptions): Promise<CodexTurn> {
  const baseUrl = (opts.baseUrl ?? codexBaseUrl()).replace(/\/+$/, "");
  const reasoning = isReasoningModel(opts.model);
  const defaultMax = reasoning
    ? DEFAULT_REASONING_MAX_OUTPUT_TOKENS
    : /^gpt-4o/i.test(opts.model)
      ? DEFAULT_GPT4O_MAX_OUTPUT_TOKENS
      : DEFAULT_MAX_OUTPUT_TOKENS;
  const body: Record<string, unknown> = {
    model: opts.model,
    instructions: opts.system,
    input: opts.input,
    stream: true,
    store: false,
    max_output_tokens: opts.maxOutputTokens ?? defaultMax,
  };
  if (opts.tools.length) body.tools = opts.tools;
  if (reasoning) {
    const r: Record<string, unknown> = {};
    if (opts.effort && opts.effort !== "default") r.effort = opts.effort;
    if (opts.includeSummary !== false) r.summary = "auto";
    if (Object.keys(r).length) body.reasoning = r;
    body.include = ["reasoning.encrypted_content"];
  }

  let res: Response;
  try {
    res = await fetch(`${baseUrl}/responses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${opts.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    throw new ProviderError(`Codex/OpenAI could not be reached: ${(err as Error).message}`, true);
  }

  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    const { message: msg, code } = extractApiErrorDetails(text, res.statusText);
    if (res.status === 401 || res.status === 403) {
      // a 403 is about what the key may do, and says so
      throw new (res.status === 401 ? KeyRefusedError : ProviderError)(`Invalid or missing OpenAI API key (${res.status}): ${msg}`, false);
    }
    if (res.status === 429) {
      if (code === "insufficient_quota" || /insufficient_quota|exceeded your current quota/i.test(msg)) {
        throw new ProviderError(`OpenAI quota exceeded (429): ${msg}`, false);
      }
      throw new ProviderError(`OpenAI returned HTTP 429: ${msg}`, true, parseRetryAfterMs(res.headers.get("retry-after")));
    }
    if (res.status >= 500 || res.status === 408 || res.status === 409) {
      throw new ProviderError(`OpenAI returned HTTP ${res.status}: ${msg}`, true, parseRetryAfterMs(res.headers.get("retry-after")));
    }
    throw new ProviderError(`OpenAI returned HTTP ${res.status}: ${msg}`, false);
  }

  const content: BetaContentBlockParam[] = [];
  const rawItems: CodexInputItem[] = [];
  const startedCalls = new Set<string>();
  let pendingThinking = "";
  let pendingText = "";
  let refusalText = "";
  let hasToolCalls = false;
  const finalState: { response: ResponsesApiResponse | null } = { response: null };
  let terminalEvent = "";

  const flushThinking = () => {
    if (!pendingThinking) return;
    content.push({ type: "thinking", thinking: pendingThinking, signature: "" });
    pendingThinking = "";
  };
  const flushText = () => {
    if (!pendingText.trim()) {
      pendingText = "";
      return;
    }
    content.push({ type: "text", text: pendingText });
    pendingText = "";
  };

  const handleData = (payload: string) => {
    if (!payload || payload === "[DONE]") return;
    const ev = JSON.parse(payload) as Record<string, unknown>;
    const type = typeof ev.type === "string" ? ev.type : "";

    if (type === "response.output_item.added") {
      const item = isRecord(ev.item) ? ev.item : null;
      if (!item) return;
      if (item.type === "function_call") {
        const callId = typeof item.call_id === "string" && item.call_id ? item.call_id : typeof item.id === "string" ? item.id : "";
        const name = typeof item.name === "string" ? item.name : "";
        if (callId) startedCalls.add(callId);
        opts.onBlockStart({ type: "tool_use", id: callId || undefined, name });
      } else if (item.type === "message") {
        opts.onBlockStart({ type: "text" });
      }
    } else if (type === "response.reasoning_summary_text.delta") {
      if (typeof ev.delta === "string" && ev.delta) {
        pendingThinking += ev.delta;
        opts.onThinking(ev.delta);
      }
    } else if (type === "response.reasoning_summary_part.done") {
      if (pendingThinking && !pendingThinking.endsWith("\n")) {
        pendingThinking += "\n";
        opts.onThinking("\n");
      }
    } else if (type === "response.output_text.delta") {
      if (typeof ev.delta === "string" && ev.delta) {
        pendingText += ev.delta;
        opts.onText(ev.delta);
      }
    } else if (type === "response.refusal.delta") {
      if (typeof ev.delta === "string" && ev.delta) {
        refusalText += ev.delta;
      }
    } else if (type === "response.output_item.done") {
      const item = isRecord(ev.item) ? ev.item : null;
      if (!item) return;
      if (item.type === "reasoning") {
        flushThinking();
        if (typeof item.encrypted_content === "string" && item.encrypted_content) {
          const saved: CodexInputItem = {
            type: "reasoning",
            encrypted_content: item.encrypted_content,
            ...(typeof item.id === "string" ? { id: item.id } : {}),
            ...(Array.isArray(item.summary) ? { summary: item.summary } : {}),
          };
          rawItems.push(saved);
        }
      } else if (item.type === "message") {
        flushThinking();
        const parts = Array.isArray(item.content) ? item.content : [];
        let extractedText = "";
        let extractedRefusal = "";
        for (const p of parts) {
          if (!isRecord(p)) continue;
          if (p.type === "output_text" && typeof p.text === "string") extractedText += p.text;
          else if (p.type === "refusal" && typeof p.refusal === "string") extractedRefusal += p.refusal;
        }
        if (!refusalText && extractedRefusal) refusalText = extractedRefusal;
        const finalText = pendingText || extractedText;
        if (!pendingText && extractedText) opts.onText(extractedText);
        if (finalText.trim()) {
          content.push({ type: "text", text: finalText });
          rawItems.push({
            type: "message",
            role: "assistant",
            ...(typeof item.phase === "string" ? { phase: item.phase } : {}),
            content: [{ type: "output_text", text: finalText }],
          });
        }
        pendingText = "";
      } else if (item.type === "function_call") {
        flushThinking();
        flushText();
        const callId =
          typeof item.call_id === "string" && item.call_id
            ? item.call_id
            : typeof item.id === "string" && item.id
              ? item.id
              : `codex_${++callSeq}`;
        const name = typeof item.name === "string" ? item.name : "";
        let parsedInput: unknown = {};
        const rawArgs = typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {});
        if (rawArgs.trim()) {
          try {
            parsedInput = JSON.parse(rawArgs);
          } catch {
            parsedInput = {};
          }
        }
        if (!startedCalls.has(callId)) {
          startedCalls.add(callId);
          opts.onBlockStart({ type: "tool_use", id: callId, name });
        }
        const block: ToolCallBlock = { type: "tool_use", id: callId, name, input: parsedInput };
        hasToolCalls = true;
        content.push(block);
        opts.onBlockDone(block);
        rawItems.push({
          type: "function_call",
          call_id: callId,
          name,
          arguments: rawArgs,
        });
      }
    } else if (type === "response.completed" || type === "response.incomplete" || type === "response.failed") {
      terminalEvent = type;
      if (isRecord(ev.response)) finalState.response = ev.response as ResponsesApiResponse;
    } else if (type === "error") {
      const errObj = isRecord(ev.error) ? ev.error : ev;
      const msg = typeof errObj.message === "string" ? errObj.message : "stream error";
      const code = typeof errObj.code === "string" ? errObj.code : "";
      throw new ProviderError(`OpenAI: ${msg}`, mayPass(code));
    }
  };

  for await (const line of streamLines(res.body)) {
    if (line.startsWith("data:")) handleData(line.slice(5).trimStart());
  }

  flushThinking();
  flushText();

  if (!terminalEvent) {
    throw new ProviderError("The stream from OpenAI ended early.", true);
  }
  const resp = finalState.response;
  if (terminalEvent === "response.failed") {
    const code = resp?.error?.code ?? "";
    const msg = resp?.error?.message ?? "response failed";
    throw new ProviderError(`OpenAI: ${msg}`, mayPass(code));
  }

  const rawInput = resp?.usage?.input_tokens ?? 0;
  const cached = resp?.usage?.input_tokens_details?.cached_tokens ?? 0;
  const output = resp?.usage?.output_tokens ?? 0;
  const usage = {
    input: Math.max(0, rawInput - cached),
    output,
    cacheRead: cached,
  };

  let stopReason: string | null;
  let explanation: string | undefined;
  if (refusalText.trim() && !hasToolCalls) {
    stopReason = "refusal";
    explanation = refusalText.trim();
  } else if (resp?.status === "incomplete" && resp.incomplete_details?.reason === "max_output_tokens") {
    stopReason = "max_tokens";
  } else if (resp?.status === "incomplete" && resp.incomplete_details?.reason === "content_filter") {
    stopReason = "refusal";
    explanation = "OpenAI's content filter stopped the reply";
  } else if (hasToolCalls) {
    stopReason = "tool_use";
  } else {
    stopReason = "end_turn";
  }

  return {
    content,
    rawItems: sanitizeAssistantItems(rawItems),
    stopReason,
    ...(explanation ? { explanation } : {}),
    usage,
  };
}
