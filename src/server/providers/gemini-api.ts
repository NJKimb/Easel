// The Google Gemini REST client (the wire format; the runner-facing side is gemini.ts).
//
// Easel talks directly to the Gemini v1beta REST API with fetch and SSE streaming so there
// are no extra dependencies and full control over Gemini 3/4 thought parts, thought
// signatures, and multimodal function responses.
//
// The runner keeps one Anthropic-shaped history for every model. Because Gemini 3 and 4
// require exact `thought` parts and `thoughtSignature` values echoed back on multi-turn
// tool calls, the Gemini session stores each assistant turn's raw `GeminiPart[]` in a
// WeakMap keyed by that message's content array.

import type { BetaContentBlockParam, BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { KeyRefusedError, messageBlocks, ProviderError, streamLines, type ToolCallBlock } from "./common.js";

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";
const EXCLUDED_MODEL_PARTS = ["embedding", "imagen", "veo", "aqa", "tts", "audio", "robotics"];
const STRIPPED_SCHEMA_KEYS = new Set(["$schema", "additionalProperties", "propertyNames"]);
const THINKING_BUDGETS: Record<string, number> = {
  minimal: 0,
  low: 1024,
  medium: 8192,
  high: 24576,
  xhigh: 24576,
};
const DEFAULT_MAX_OUTPUT_TOKENS = 16384;

export const GEMINI_PREFIX = "gemini:";
export const GEMINI_MODELS = [
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-4-argon",
  "gemini-4-hydrogen",
  "gemini-helium",
  "gemini-3.8-flash",
  "gemini-3.5-flash",
  "gemini-3.1-pro",
];
export const GEMINI_EFFORTS = ["minimal", "low", "medium", "high", "xhigh"];

export const isGeminiModel = (id: string) => id.startsWith(GEMINI_PREFIX);
export const geminiName = (id: string) => id.slice(GEMINI_PREFIX.length);

export function geminiApiKey(): string | null {
  return (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim() || null;
}

export interface GeminiInlineData {
  mimeType: string;
  data: string;
}

export interface GeminiFunctionCall {
  name: string;
  args: Record<string, unknown>;
}

export interface GeminiFunctionResponse {
  name: string;
  response: Record<string, unknown>;
  parts?: { inlineData: GeminiInlineData }[];
}

export interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: GeminiInlineData;
  functionCall?: GeminiFunctionCall;
  functionResponse?: GeminiFunctionResponse;
}

export interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

export interface GeminiFunctionDeclaration {
  name: string;
  description: string;
  parameters?: unknown;
}

export interface GeminiTool {
  functionDeclarations: GeminiFunctionDeclaration[];
}

export interface GeminiTurn {
  content: BetaContentBlockParam[];
  rawParts: GeminiPart[];
  stopReason: string | null;
  /** why Google refused, if it did */
  explanation?: string;
  usage: { input: number; output: number; cacheRead: number };
}

export interface GeminiChatOptions {
  apiKey: string;
  model: string;
  system: string;
  contents: GeminiContent[];
  tools: GeminiTool[];
  thinkingLevel?: string;
  maxOutputTokens?: number;
  signal: AbortSignal;
  onThinking(delta: string): void;
  onText(delta: string): void;
  onToolCall(block: ToolCallBlock): void;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isLegacyGemini = (modelName: string) => modelName.startsWith("gemini-1.") || modelName.startsWith("gemini-2.");

/** Discover available Gemini content-generation models, falling back to `GEMINI_MODELS`. */
export async function discoverGemini(apiKey?: string | null, timeoutMs = 2000): Promise<string[]> {
  const key = apiKey?.trim();
  if (!key) return [...GEMINI_MODELS];
  try {
    const res = await fetch(`${GEMINI_API_BASE}/models?pageSize=100`, {
      method: "GET",
      headers: { "x-goog-api-key": key },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return [...GEMINI_MODELS];
    const data = (await res.json()) as {
      models?: { name?: string; supportedGenerationMethods?: string[] }[];
    };
    const found = new Set<string>();
    for (const m of data.models ?? []) {
      if (!Array.isArray(m.supportedGenerationMethods) || !m.supportedGenerationMethods.includes("generateContent")) continue;
      if (typeof m.name !== "string") continue;
      const name = m.name.replace(/^models\//, "");
      const lower = name.toLowerCase();
      if (!name.startsWith("gemini-")) continue;
      if (EXCLUDED_MODEL_PARTS.some((part) => lower.includes(part))) continue;
      found.add(name);
    }
    if (!found.size) return [...GEMINI_MODELS];
    const rank = new Map(GEMINI_MODELS.map((id, i) => [id, i]));
    return [...found].sort((a, b) => {
      const ra = rank.get(a);
      const rb = rank.get(b);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return a.localeCompare(b);
    });
  } catch {
    return [...GEMINI_MODELS];
  }
}

// ---- schema sanitization -----------------------------------------------------------------

/** Recursively strip keys Gemini's FunctionDeclaration schema rejects and normalize JSON Schema quirks. */
export function sanitizeSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeSchema);
  if (!isRecord(schema)) return schema;

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (STRIPPED_SCHEMA_KEYS.has(key)) continue;
    if (key === "properties" && isRecord(value)) {
      const props: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        props[propName] = sanitizeSchema(propSchema);
      }
      out.properties = props;
    } else if (key === "type" && Array.isArray(value)) {
      const types = value.filter((t): t is string => typeof t === "string");
      const nonNull = types.filter((t) => t !== "null");
      if (types.includes("null")) out.nullable = true;
      if (nonNull.length === 1) {
        out.type = nonNull[0];
      } else if (nonNull.length > 1) {
        out.anyOf = nonNull.map((t) => ({ type: t }));
      } else if (types.length === 1) {
        out.type = types[0];
      }
    } else if (key === "const") {
      out.enum = [value];
    } else if (key === "anyOf" || key === "oneOf" || key === "allOf") {
      if (Array.isArray(value)) out[key] = value.map(sanitizeSchema);
    } else if (key === "items") {
      out.items = sanitizeSchema(value);
    } else if (key === "enum") {
      if (Array.isArray(value)) out.enum = value;
    } else {
      out[key] = sanitizeSchema(value);
    }
  }

  if (Array.isArray(out.required) && isRecord(out.properties)) {
    const props = out.properties;
    const req = out.required.filter((k): k is string => typeof k === "string" && k in props);
    if (req.length) out.required = req;
    else delete out.required;
  }

  return out;
}

export function toGeminiTools(tools: { name: string; description: string; parameters: unknown }[]): GeminiTool[] {
  if (!tools.length) return [];
  return [
    {
      functionDeclarations: tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: sanitizeSchema(t.parameters),
      })),
    },
  ];
}

// ---- history -> Gemini contents ----------------------------------------------------------

function appendContent(contents: GeminiContent[], role: "user" | "model", parts: GeminiPart[]): void {
  if (!parts.length) return;
  const prev = contents[contents.length - 1];
  if (prev && prev.role === role) {
    prev.parts = [...prev.parts, ...parts];
  } else {
    contents.push({ role, parts });
  }
}

/**
 * Convert the runner's Anthropic-shaped message history into Gemini `contents`.
 * Preserves exact raw `GeminiPart[]` (including `thought` and `thoughtSignature`) for
 * assistant messages produced by Gemini.
 */
export function buildGeminiContents(
  messages: BetaMessageParam[],
  rawPartsByAssistantContent: WeakMap<BetaContentBlockParam[], GeminiPart[]>,
  modelName: string,
): GeminiContent[] {
  const legacy = isLegacyGemini(modelName);
  const toolUseIdToName = new Map<string, string>();
  const contents: GeminiContent[] = [];

  for (const m of messages) {
    const blocks = messageBlocks(m);
    if (m.role === "assistant") {
      for (const b of blocks) {
        if (b.type === "tool_use") toolUseIdToName.set(b.id, b.name);
      }
      const raw = Array.isArray(m.content) ? rawPartsByAssistantContent.get(m.content as BetaContentBlockParam[]) : undefined;
      if (raw) {
        appendContent(contents, "model", raw);
        continue;
      }
      const parts: GeminiPart[] = [];
      for (const b of blocks) {
        if (b.type === "thinking" && b.thinking) {
          parts.push({ thought: true, text: b.thinking });
        } else if (b.type === "text" && b.text) {
          parts.push({ text: b.text });
        } else if (b.type === "tool_use") {
          parts.push({ functionCall: { name: b.name, args: isRecord(b.input) ? b.input : {} } });
        }
      }
      appendContent(contents, "model", parts);
      continue;
    }

    const parts: GeminiPart[] = [];
    for (const b of blocks) {
      if (b.type === "text") {
        if (b.text) parts.push({ text: b.text });
      } else if (b.type === "image" && b.source.type === "base64") {
        parts.push({ inlineData: { mimeType: b.source.media_type, data: b.source.data } });
      } else if (b.type === "tool_result") {
        const name = toolUseIdToName.get(b.tool_use_id) ?? "tool";
        const sub = typeof b.content === "string" ? [{ type: "text" as const, text: b.content }] : (b.content ?? []);
        const text: string[] = [];
        const imgs: { inlineData: GeminiInlineData }[] = [];
        for (const p of sub) {
          if (p.type === "text") text.push(p.text);
          else if (p.type === "image" && p.source.type === "base64") {
            imgs.push({ inlineData: { mimeType: p.source.media_type, data: p.source.data } });
          }
        }
        const response: Record<string, unknown> = { output: text.join("\n") };
        if (b.is_error) response.isError = true;
        if (!legacy && imgs.length) {
          parts.push({ functionResponse: { name, response, parts: imgs } });
        } else {
          parts.push({ functionResponse: { name, response } });
          for (const img of imgs) parts.push(img);
        }
      }
    }
    appendContent(contents, "user", parts);
  }

  return contents;
}

// ---- one streamed chat turn --------------------------------------------------------------

interface GeminiStreamChunk {
  error?: { code?: number; message?: string; status?: string };
  candidates?: {
    content?: { parts?: GeminiPart[] };
    finishReason?: string;
  }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    cachedContentTokenCount?: number;
  };
}

function buildThinkingConfig(model: string, thinkingLevel?: string): Record<string, unknown> | undefined {
  if (!thinkingLevel) return undefined;
  if (model.startsWith("gemini-2.5-")) {
    const least = model.startsWith("gemini-2.5-pro") ? 128 : 0; // Pro can't stop thinking altogether
    const budget = Math.max(least, THINKING_BUDGETS[thinkingLevel] ?? THINKING_BUDGETS.medium!);
    return budget > 0 ? { thinkingBudget: budget, includeThoughts: true } : { thinkingBudget: 0 };
  }
  return { thinkingLevel, includeThoughts: true };
}

function mapFinishReason(reason: string | null, hasToolCalls: boolean): string | null {
  if (reason === "MAX_TOKENS") return "max_tokens";
  if (reason === "SAFETY" || reason === "RECITATION" || reason === "BLOCKLIST" || reason === "PROHIBITED_CONTENT" || reason === "SPII") {
    return "refusal";
  }
  if (hasToolCalls) return "tool_use";
  if (reason === "STOP") return "end_turn";
  return reason ? reason.toLowerCase() : null;
}

function pushRawPart(rawParts: GeminiPart[], part: GeminiPart): void {
  if (part.functionCall) {
    rawParts.push({
      functionCall: {
        name: part.functionCall.name,
        args: isRecord(part.functionCall.args) ? part.functionCall.args : {},
      },
      ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
    });
    return;
  }
  if (part.text !== undefined) {
    const prev = rawParts[rawParts.length - 1];
    if (
      prev &&
      prev.text !== undefined &&
      !prev.functionCall &&
      !prev.inlineData &&
      !prev.functionResponse &&
      !prev.thoughtSignature &&
      Boolean(prev.thought) === Boolean(part.thought)
    ) {
      prev.text += part.text;
      if (part.thoughtSignature) prev.thoughtSignature = part.thoughtSignature;
      return;
    }
    rawParts.push({
      ...(part.thought ? { thought: true } : {}),
      text: part.text,
      ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
    });
    return;
  }
  rawParts.push({ ...part });
}

function extractApiError(body: string, fallback: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string }; message?: string };
    return parsed.error?.message || parsed.message || body || fallback;
  } catch {
    return body || fallback;
  }
}

/** How long Google asks to wait after a 429, which it says in the body ("retryDelay": "17s"). */
export function parseRetryDelayMs(body: string): number | undefined {
  const seconds = Number(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(body)?.[1]);
  return seconds > 0 ? Math.min(60_000, Math.ceil(seconds * 1000)) : undefined;
}

/** Finish reasons that mean the model fumbled a tool call. Asked again, it usually gets it right. */
const FUMBLED = new Set(["MALFORMED_FUNCTION_CALL", "UNEXPECTED_TOOL_CALL", "MALFORMED_RESPONSE"]);

let callSeq = 0;

export async function chatGemini(opts: GeminiChatOptions): Promise<GeminiTurn> {
  const url = `${GEMINI_API_BASE}/models/${encodeURIComponent(opts.model)}:streamGenerateContent?alt=sse`;
  const thinkingConfig = buildThinkingConfig(opts.model, opts.thinkingLevel);
  const body: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: opts.system }] },
    contents: opts.contents,
    generationConfig: {
      maxOutputTokens: opts.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      ...(thinkingConfig ? { thinkingConfig } : {}),
    },
  };
  if (opts.tools.length) body.tools = opts.tools;

  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      // in a header, as addresses end up in logs
      headers: { "Content-Type": "application/json", "x-goog-api-key": opts.apiKey },
      redirect: "error",
      body: JSON.stringify(body),
      signal: opts.signal,
    });
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    throw new ProviderError(`Gemini could not be reached: ${(err as Error).message}`, true);
  }

  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    const msg = extractApiError(text, res.statusText);
    if (res.status === 401 || (res.status === 400 && text.includes("API_KEY_INVALID"))) {
      throw new KeyRefusedError(`Invalid or missing Gemini API key (${res.status}): ${msg}`, false);
    }
    if (res.status === 403) {
      throw new ProviderError(`Invalid or missing Gemini API key (${res.status}): ${msg}`, false);
    }
    if (res.status === 429 || res.status >= 500) {
      throw new ProviderError(`Gemini returned HTTP ${res.status}: ${msg}`, true, parseRetryDelayMs(text));
    }
    throw new ProviderError(`Gemini returned HTTP ${res.status}: ${msg}`, false);
  }

  const rawParts: GeminiPart[] = [];
  const content: BetaContentBlockParam[] = [];
  let pendingThinking = "";
  let pendingText = "";
  let hasToolCalls = false;
  let finishReason: string | null = null;
  let blocked = "";
  const usage = { input: 0, output: 0, cacheRead: 0 };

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
    const chunk = JSON.parse(payload) as GeminiStreamChunk;
    if (chunk.error) {
      const code = chunk.error.code ?? 0;
      const retryable = code === 429 || code >= 500;
      throw new ProviderError(`Gemini: ${chunk.error.message ?? chunk.error.status ?? "stream error"}`, retryable);
    }
    if (chunk.usageMetadata) {
      const u = chunk.usageMetadata;
      usage.cacheRead = u.cachedContentTokenCount ?? usage.cacheRead;
      if (u.promptTokenCount !== undefined) usage.input = Math.max(0, u.promptTokenCount - usage.cacheRead); // it counts the cached ones too
      usage.output = (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) || usage.output;
    }
    if (chunk.promptFeedback?.blockReason) blocked = chunk.promptFeedback.blockReason;
    const candidate = chunk.candidates?.[0];
    if (candidate?.finishReason) finishReason = candidate.finishReason;
    for (const part of candidate?.content?.parts ?? []) {
      pushRawPart(rawParts, part);
      if (part.thought === true && part.text) {
        flushText();
        pendingThinking += part.text;
        opts.onThinking(part.text);
      } else if (!part.thought && part.text) {
        flushThinking();
        pendingText += part.text;
        opts.onText(part.text);
      }
      if (part.functionCall) {
        flushThinking();
        flushText();
        const block = {
          type: "tool_use" as const,
          id: `gemini_${++callSeq}`,
          name: part.functionCall.name,
          input: isRecord(part.functionCall.args) ? part.functionCall.args : {},
        };
        hasToolCalls = true;
        content.push(block);
        opts.onToolCall(block);
      }
    }
  };

  for await (const line of streamLines(res.body)) {
    if (line.startsWith("data:")) handleData(line.slice(5).trimStart());
  }

  flushThinking();
  flushText();

  if (blocked) {
    return { content, rawParts, stopReason: "refusal", explanation: `Google's filter blocked the request (${blocked.toLowerCase().replaceAll("_", " ")})`, usage };
  }
  if (!finishReason) {
    throw new ProviderError("The stream from Gemini ended early.", true);
  }
  if (FUMBLED.has(finishReason) && !hasToolCalls) {
    throw new ProviderError("Gemini garbled a tool call.", true);
  }

  return {
    content,
    rawParts,
    stopReason: mapFinishReason(finishReason, hasToolCalls),
    usage,
  };
}
