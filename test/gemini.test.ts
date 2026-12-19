import type { BetaContentBlockParam, BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildGeminiContents,
  chatGemini,
  discoverGemini,
  GEMINI_MODELS,
  geminiName,
  isGeminiModel,
  sanitizeSchema,
  toGeminiTools,
  type GeminiPart,
} from "../src/server/providers/gemini-api.js";

describe("gemini client helpers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("identifies gemini model prefixes", () => {
    expect(isGeminiModel("gemini:gemini-4-hydrogen")).toBe(true);
    expect(isGeminiModel("claude-opus-5-5")).toBe(false);
    expect(geminiName("gemini:gemini-4-hydrogen")).toBe("gemini-4-hydrogen");
  });

  it("sanitizes JSON schemas for Gemini function declarations", () => {
    const cleaned = sanitizeSchema({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      additionalProperties: false,
      properties: {
        tool: { type: "string", enum: ["ink", "brush"] },
        note: { type: ["string", "null"] },
        mode: { const: "linear" },
      },
      required: ["tool", "ghost"],
    }) as Record<string, unknown>;

    expect(cleaned).not.toHaveProperty("$schema");
    expect(cleaned).not.toHaveProperty("additionalProperties");
    expect(cleaned.required).toEqual(["tool"]);
    const props = cleaned.properties as Record<string, Record<string, unknown>>;
    expect(props.note).toEqual({ nullable: true, type: "string" });
    expect(props.mode).toEqual({ enum: ["linear"] });

    const tools = toGeminiTools([{ name: "draw", description: "Draw", parameters: cleaned }]);
    expect(tools).toHaveLength(1);
    expect(tools[0]!.functionDeclarations[0]!.name).toBe("draw");
  });

  it("preserves raw thought parts and thoughtSignature in multi-turn history", () => {
    const assistantContent: BetaContentBlockParam[] = [
      { type: "thinking", thinking: "plan", signature: "" },
      { type: "tool_use", id: "g1", name: "look", input: { grid: true } },
    ];
    const rawParts: GeminiPart[] = [
      { thought: true, text: "plan" },
      { functionCall: { name: "look", args: { grid: true } }, thoughtSignature: "SIG_123" },
    ];
    const rawMap = new WeakMap<BetaContentBlockParam[], GeminiPart[]>();
    rawMap.set(assistantContent, rawParts);

    const messages: BetaMessageParam[] = [
      { role: "user", content: [{ type: "text", text: "Draw a mountain." }] },
      { role: "assistant", content: assistantContent },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "g1",
            content: [
              { type: "text", text: "Whole canvas" },
              { type: "image", source: { type: "base64", media_type: "image/png", data: "IMGDATA" } } as never,
            ],
          },
        ],
      },
    ];

    const modern = buildGeminiContents(messages, rawMap, "gemini-4-hydrogen");
    expect(modern).toHaveLength(3);
    expect(modern[1]!.parts).toEqual(rawParts);
    expect(modern[2]!.parts[0]).toEqual({
      functionResponse: {
        name: "look",
        response: { output: "Whole canvas" },
        parts: [{ inlineData: { mimeType: "image/png", data: "IMGDATA" } }],
      },
    });

    // Legacy Gemini 2.x puts images as sibling inlineData parts instead of functionResponse.parts
    const legacy = buildGeminiContents(messages, rawMap, "gemini-2.5-pro");
    expect(legacy[2]!.parts).toEqual([
      { functionResponse: { name: "look", response: { output: "Whole canvas" } } },
      { inlineData: { mimeType: "image/png", data: "IMGDATA" } },
    ]);
  });

  it("discovers models and falls back cleanly without a key", async () => {
    expect(await discoverGemini(null)).toEqual(GEMINI_MODELS);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            models: [
              { name: "models/gemini-3.5-flash", supportedGenerationMethods: ["generateContent"] },
              { name: "models/gemini-embedding-001", supportedGenerationMethods: ["embedContent"] },
              { name: "models/gemini-4-hydrogen", supportedGenerationMethods: ["generateContent"] },
              { name: "models/imagen-4.0", supportedGenerationMethods: ["generateImages"] },
            ],
          }),
          { status: 200 },
        ),
      ),
    );

    const discovered = await discoverGemini("fake-key");
    expect(discovered).toEqual(["gemini-4-hydrogen", "gemini-3.5-flash"]);
  });

  it("streams SSE thoughts, text, tool calls, and usage from chatGemini", async () => {
    const encoder = new TextEncoder();
    const sse = [
      'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"Sketching first"}]}}]}\n\n',
      'data: {"candidates":[{"content":{"parts":[{"text":"Starting now."},{"functionCall":{"name":"look","args":{"grid":true}},"thoughtSignature":"SIG_ABC"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":120,"candidatesTokenCount":45,"thoughtsTokenCount":15}}\n\n',
    ];
    const body = new ReadableStream({
      start(controller) {
        for (const chunk of sse) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200 })));

    const thoughts: string[] = [];
    const texts: string[] = [];
    const calls: string[] = [];
    const turn = await chatGemini({
      apiKey: "fake-key",
      model: "gemini-4-hydrogen",
      system: "system",
      contents: [{ role: "user", parts: [{ text: "Draw" }] }],
      tools: [],
      thinkingLevel: "high",
      signal: new AbortController().signal,
      onThinking: (d) => thoughts.push(d),
      onText: (d) => texts.push(d),
      onToolCall: (b) => calls.push(b.name),
    });

    expect(thoughts.join("")).toBe("Sketching first");
    expect(texts.join("")).toBe("Starting now.");
    expect(calls).toEqual(["look"]);
    expect(turn.stopReason).toBe("tool_use");
    expect(turn.usage).toEqual({ input: 120, output: 60, cacheRead: 0 });
    expect(turn.rawParts.some((p) => p.thoughtSignature === "SIG_ABC")).toBe(true);
  });
});
